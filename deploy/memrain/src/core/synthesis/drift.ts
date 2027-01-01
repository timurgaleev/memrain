/**
 * Drift phase — flags takes whose underlying evidence has SHIFTED since the take
 * was made, so a stale opinion doesn't quietly keep its weight after the source
 * it rested on changed.
 *
 * Detection (deterministic, no LLM): a take in use and without a result is a
 * candidate when something new stands against it. For one drawn from a document
 * that is the document re-ingested (documents.updated_at) AFTER the take was
 * generated; for one written on a page, what the page's timeline says happened
 * since. Only soft-band takes (weight 0.3..0.85) are considered — hard facts
 * (>0.85) don't drift and very-low hunches (<0.3) aren't actionable yet. Every
 * candidate is scoped to its owning source (takes-owner.ts).
 *
 * Each take is asked about once for the same claim, evidence and model: what the
 * judge answered is remembered in synth_failures (phase `drift`), so the next
 * run goes on with the takes behind it. One the answer left out waits its backoff.
 *
 * Judge (ONE Sonnet call — a single-LLM judge):
 * the current source text for each candidate is gathered and a single batched
 * call decides, per take, whether the claim STILL HOLDS. Drifted takes (claim no
 * longer supported) are written into one `drift-reports/<date>` page for operator
 * review — this phase never mutates a take's weight itself.
 *
 * DELIBERATE: memrain has no minion runtime, so the
 * per-take judge fan-out becomes one batched Sonnet call.
 *
 * Anti-loop: the report is written with the ad-hoc page type "drift-report" (not
 * in EXTRACTION_ELIGIBLE_TYPES) under the `drift-reports/` prefix, so the paid
 * facts backfill and the reflections/patterns miners never re-ingest it.
 *
 * Paid Sonnet slice, default-OFF (MEMRAIN_DRIFT). Injected `sonnetFn` bypasses the
 * flag for hermetic tests (no live Bedrock).
 */

import { resolveModel } from "../llm/resolve-model.ts";
import type { Engine } from "./../engine/interface.ts";
import type { Storage } from "../storage.ts";
import { putPage } from "../pages.ts";
import { resolveSonnetFn, type SonnetFn, type SonnetUsage } from "../llm/sonnet.ts";
import { sanitizeForPrompt } from "../llm/sanitize.ts";
import { BudgetTracker, BudgetExhausted } from "../budget.ts";
import { slugInSource } from "./over-sources.ts";
import { callWithTruncationRetry } from "../llm/truncation.ts";
import { parseModelJson } from "../llm/json-output.ts";
import { takeSourceOptOutSql } from "../model-read-opt-out.ts";
import { recordDerivationOrigins } from "../owner-only.ts";
import { phaseFenceCheck } from "../cycle/phase-context.ts";
import { recordSynthFailure, recordSynthSkip } from "./synth-failures.ts";
import { countedTakeSql, takeOwnerFilterSql, takeUnansweredSql } from "./takes-owner.ts";

export interface DriftPhaseResult {
  ran: boolean;
  reason?: string;
  candidatesConsidered: number;
  driftedFlagged: number;
  reportSlug?: string;
  spentUsd: number;
  budgetExhausted: boolean;
  pagesHeld: number;
  errors: string[];
}

export interface DriftPhaseOptions {
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Single tenant to scan takes for + write the report under. Default "default". */
  sourceId?: string;
  /** Max drift candidates judged per tick (bounds spend). Default 12. */
  maxCandidates?: number;
  budget?: BudgetTracker;
  /** Hours to wait between paid runs per tenant (default 12; env
   *  MEMRAIN_DRIFT_COOLDOWN_HOURS). Stops re-judging + re-paying the same shifted
   *  takes every cycle tick until their evidence resolves. */
  cooldownHours?: number;
}

/** Default cooldown between paid drift runs per tenant. */
const DEFAULT_DRIFT_COOLDOWN_HOURS = 12;
function resolveDriftCooldownHours(v: number | undefined): number {
  if (typeof v === "number" && v >= 0) return v;
  const raw = (process.env.MEMRAIN_DRIFT_COOLDOWN_HOURS ?? "").trim();
  if (raw === "") return DEFAULT_DRIFT_COOLDOWN_HOURS;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DRIFT_COOLDOWN_HOURS;
}

/** Newest drift-report write time for this tenant, or null when none. */
async function lastDriftReportAt(
  engine: Engine,
  sourceId: string,
): Promise<number | null> {
  const { rows } = await engine.query<{ updated_at: string }>(
    `SELECT updated_at FROM pages
      WHERE deleted_at IS NULL AND source_id = $1 AND slug LIKE 'drift-reports/%'
      ORDER BY updated_at DESC LIMIT 1`,
    [sourceId],
  );
  const first = rows[0];
  if (!first) return null;
  const t = Date.parse(first.updated_at);
  return Number.isFinite(t) ? t : null;
}

/** The newest timeline entries of a page that one check reads. */
const PAGE_EVENTS = 12;
/** How much of the evidence the judge is shown. A change further down is not seen, so it is not asked about either. */
const EVIDENCE_CHARS = 1_200;
/** More than enough pieces of a document for that much text. */
const EVIDENCE_CHUNKS = 40;

function driftEnabled(): boolean {
  const v = (process.env.MEMRAIN_DRIFT ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function defaultBudget(): number {
  const raw = (process.env.MEMRAIN_DRIFT_BUDGET_USD ?? "").trim();
  const n = Number.parseFloat(raw);
  // An explicit 0 is a real cap ("spend nothing"), not a fallback to the default.
  return Number.isFinite(n) && n >= 0 ? n : 1.0;
}

function resolveIntConfig(v: number | undefined, envKey: string, def: number): number {
  // An explicit 0 means none, not the default.
  if (typeof v === "number" && v >= 0) return Math.floor(v);
  const n = Number.parseInt((process.env[envKey] ?? "").trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function estimateUsage(chars: number, maxOutputTokens: number): SonnetUsage {
  return { inputTokens: Math.ceil(chars / 4), outputTokens: maxOutputTokens };
}

interface DriftCandidate {
  takeId: number;
  /** The claim and the evidence this run read: the same pair is not asked about twice. */
  signature: string;
  takeKey: string;
  claim: string;
  weight: number;
  sourceRef: string;
  sourcePath: string;
  evidence: string;
  /** The timeline entries the evidence quotes, for a take on a page. */
  eventIds: number[];
}

async function gatherCandidates(
  engine: Engine,
  sourceId: string,
  model: string,
  limit: number,
): Promise<DriftCandidate[]> {
  const params: unknown[] = [];
  const owned = takeOwnerFilterSql("t", params, { sourceIds: [sourceId] });
  const { rows } = await engine.query<{
    take_id: number;
    take_key: string;
    claim_text: string;
    weight: number;
    source_ref: string;
    source_path: string;
    evidence: string;
    event_ids: string[] | null;
    signature: string;
  }>(
    // scope: upstream takeOwnerFilterSql holds the take, and with it the document or page read here, to this source
    `SELECT c.*
       FROM (
         SELECT t.id AS take_id, t.take_key, t.claim_text, t.weight, t.source_ref, e.source_path, e.evidence, e.event_ids,
                left(encode(sha256(convert_to(t.claim_text || chr(10) || t.weight || chr(10) || e.evidence, 'UTF8')), 'hex'), 16) AS signature
           FROM synth_takes t
           CROSS JOIN LATERAL (
             SELECT d.source_path, NULL::text[] AS event_ids,
                    (SELECT left(string_agg(ch.content, chr(10) ORDER BY ch.chunk_index), ${EVIDENCE_CHARS})
                       FROM (SELECT content, chunk_index FROM chunks WHERE document_id = d.id ORDER BY chunk_index LIMIT ${EVIDENCE_CHUNKS}) ch) AS evidence
               FROM documents d
              WHERE t.row_num IS NULL AND d.id = t.source_ref AND d.updated_at > t.generated_at
             UNION ALL
             SELECT t.source_ref, array_agg(ev.id::text),
                    left(string_agg('- ' || ev.occurred_at::date || ' ' || ev.event, chr(10) ORDER BY ev.occurred_at DESC, ev.id DESC), ${EVIDENCE_CHARS})
               FROM (SELECT te.id, te.occurred_at, te.event FROM timeline_events te
                      WHERE t.row_num IS NOT NULL AND te.slug = t.source_ref AND te.source_id = $${params.push(sourceId)}
                        AND te.occurred_at > t.generated_at AND te.occurred_at <= now()
                      ORDER BY te.occurred_at DESC, te.id DESC LIMIT ${PAGE_EVENTS}) ev
             HAVING count(*) > 0
           ) e
          WHERE ${countedTakeSql("t")} AND ${takeUnansweredSql("t")}
            AND t.weight >= 0.3 AND t.weight <= 0.85
            AND btrim(COALESCE(e.evidence, '')) <> ''
            AND NOT ${takeSourceOptOutSql("t")}${owned}
       ) c
      WHERE NOT EXISTS (
        SELECT 1 FROM synth_failures f
         WHERE f.phase = 'drift' AND f.doc_id = 'take:' || c.take_id AND f.model = $${params.push(model)}
           AND f.content_hash = c.signature AND f.next_eligible_at > now())
      ORDER BY c.weight DESC, c.take_id ASC
      LIMIT $${params.push(limit)}`,
    params,
  );
  return rows.map((r) => ({
    takeId: Number(r.take_id),
    signature: r.signature,
    takeKey: r.take_key,
    claim: String(r.claim_text),
    weight: Number(r.weight),
    sourceRef: String(r.source_ref),
    sourcePath: String(r.source_path),
    evidence: r.evidence,
    eventIds: (r.event_ids ?? []).map(Number),
  }));
}

function buildPrompt(candidates: DriftCandidate[]): string {
  const blocks = candidates
    .map(
      (c) =>
        `### take ${c.takeId} (weight ${c.weight})\nClaim: ${sanitizeForPrompt(c.claim, 400).text}\nCurrent source evidence:\n${sanitizeForPrompt(c.evidence, EVIDENCE_CHARS).text}`,
    )
    .join("\n\n---\n\n");
  return `You audit opinionated CLAIMS ("takes") against the CURRENT text of the
source each was drawn from, or against what the timeline of its page says
happened since. Something changed after the take was made — your
job is to decide, per take, whether the claim STILL HOLDS given the current
evidence, or whether the evidence has DRIFTED away from it.

Return ONLY a JSON array (no prose), one item per take:
{
  "take_id": <number>,
  "holds": true | false,          // false = the current evidence no longer supports the claim
  "reason": "one sentence grounded in the current evidence"
}
Judge only from the evidence shown. If the evidence is silent on the claim,
treat it as still holding (holds=true) — absence is not contradiction.

TAKES
${blocks}`;
}

interface Verdict {
  takeId: number;
  holds: boolean;
  reason: string;
}

function parseVerdicts(text: string, validIds: Set<number>): Verdict[] {
  const arr = parseModelJson(text, "[");
  if (!Array.isArray(arr)) return [];
  const out = new Map<number, Verdict | null>();
  for (const it of arr) {
    if (typeof it !== "object" || it === null) continue;
    const o = it as Record<string, unknown>;
    const takeId = typeof o.take_id === "number" ? o.take_id : Number(o.take_id);
    if (!Number.isFinite(takeId) || !validIds.has(takeId)) continue;
    const holds = o.holds === true || o.holds === "true" ? true : o.holds === false || o.holds === "false" ? false : null;
    // No answer, or two that contradict each other, is none: it is asked again later, never reported.
    const other = out.get(takeId);
    if (holds === null || other === null || (other !== undefined && other.holds !== holds)) {
      out.set(takeId, null);
      continue;
    }
    const reason = typeof o.reason === "string" ? o.reason.trim() : "";
    out.set(takeId, { takeId, holds, reason });
  }
  return [...out.values()].filter((v) => v !== null);
}

/** One report a run: a second one on the same day carries its time after the date. */
async function reportSlugFor(engine: Engine, sourceId: string): Promise<string> {
  const now = new Date().toISOString();
  const slug = slugInSource(`drift-reports/${now.slice(0, 10)}`, sourceId);
  const taken = await engine.query("SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2", [slug, sourceId]);
  return taken.rows.length === 0 ? slug : `${slug}-${now.slice(11, 23).replace(/\D/g, "")}`;
}

function renderReport(
  drifted: Array<{ candidate: DriftCandidate; reason: string }>,
): string {
  const rows = drifted
    .map(
      ({ candidate, reason }) =>
        `### \`${candidate.sourcePath}\` (${Math.round(candidate.weight * 100)}% sure)\n${candidate.claim.replace(/\r\n?/g, "\n").split("\n").map(line => `> ${line}`).join("\n")}\n\n${reason || "What is written now no longer supports this."}`,
    )
    .join("\n\n");
  return `> Memrain compared these opinions and predictions with what was written since,
> and they may no longer hold. Nothing was changed. Correct them on their page,
> or say on the Predictions page how they turned out.

## May no longer hold (${drifted.length})
${rows}
`;
}

/**
 * Run the drift phase. Injected `sonnetFn` (tests) bypasses the flag gate.
 */
export async function driftPhase(
  storage: Storage,
  opts: DriftPhaseOptions = {},
): Promise<DriftPhaseResult> {
  const base: DriftPhaseResult = {
    ran: false,
    candidatesConsidered: 0,
    driftedFlagged: 0,
    spentUsd: 0,
    budgetExhausted: false,
    pagesHeld: 0,
    errors: [],
  };

  if (!opts.sonnetFn && !driftEnabled()) {
    return { ...base, reason: "MEMRAIN_DRIFT disabled" };
  }

  const engine = storage.engine();
  const sourceId = opts.sourceId ?? "default";
  const maxCandidates = resolveIntConfig(opts.maxCandidates, "MEMRAIN_DRIFT_MAX_CANDIDATES", 12);
  if (maxCandidates === 0) return { ...base, reason: "the most opinions a run may check is set to 0" };

  // Cooldown gate: don't re-judge (and re-pay for) the same shifted takes every
  // tick. Bypassed when a sonnetFn is injected (hermetic tests).
  const cooldownHours = resolveDriftCooldownHours(opts.cooldownHours);
  if (!opts.sonnetFn && cooldownHours > 0) {
    const last = await lastDriftReportAt(engine, sourceId);
    if (last !== null && Date.now() - last < cooldownHours * 3_600_000) {
      return { ...base, reason: `cooldown active (${cooldownHours}h)` };
    }
  }

  const model = resolveModel("reasoning", opts.modelId, "drift");
  let candidates: DriftCandidate[];
  try {
    candidates = await gatherCandidates(engine, sourceId, model, maxCandidates);
  } catch (e) {
    return { ...base, reason: "gather failed", errors: [String(e instanceof Error ? e.message : e)] };
  }
  base.candidatesConsidered = candidates.length;

  if (candidates.length === 0) {
    return { ...base, reason: "no takes with shifted evidence in scope" };
  }

  const budget = opts.budget ?? new BudgetTracker(defaultBudget(), "drift");
  const sonnetFn = resolveSonnetFn(opts.sonnetFn, { modelId: model });
  const maxTokens = 1200;

  const prompt = buildPrompt(candidates);
  const hold = budget.reserve(model, estimateUsage(prompt.length, maxTokens));
  if (hold === null) {
    return { ...base, reason: "budget exhausted before judging", budgetExhausted: true };
  }

  const asked = (c: DriftCandidate) => ({ docId: `take:${c.takeId}`, phase: "drift" as const, contentHash: c.signature, model });
  let verdicts: Verdict[];
  try {
    const call = await budget.track(hold, () => callWithTruncationRetry(
      "drift",
      maxTokens,
      (cap) =>
        sonnetFn({
          system: "Return only the requested JSON array.",
          user: prompt,
          maxTokens: cap,
          temperature: 0,
        }),
      (projected) => budget.widen(hold, model, projected),
    ));
    const resp = call.resp;
    try {
      budget.settle(hold, resp.modelId, call.usage);
    } catch (e) {
      if (e instanceof BudgetExhausted) base.budgetExhausted = true;
      else throw e;
    }
    base.spentUsd = budget.totalSpent();
    verdicts = parseVerdicts(resp.text, new Set(candidates.map((c) => c.takeId)));
  } catch (e) {
    budget.release(hold);
    if (!(e instanceof BudgetExhausted)) {
      for (const c of candidates) await recordSynthFailure(engine, { ...asked(c), kind: "llm_error" });
    }
    return { ...base, ran: true, spentUsd: budget.totalSpent(), errors: [String(e instanceof Error ? e.message : e)] };
  }

  const byId = new Map(candidates.map((c) => [c.takeId, c]));
  const answers = new Map(verdicts.map((v) => [v.takeId, v]));
  const drifted = verdicts
    .filter((v) => !v.holds)
    .map((v) => ({ candidate: byId.get(v.takeId)!, reason: v.reason }))
    .filter((d) => d.candidate !== undefined);
  base.driftedFlagged = drifted.length;
  // What holds is remembered before the report, so that a stop while it is written does not pay for it again.
  for (const c of candidates) {
    const answer = answers.get(c.takeId);
    if (answer === undefined) await recordSynthFailure(engine, { ...asked(c), kind: "unparseable" });
    else if (answer.holds) await recordSynthSkip(engine, asked(c));
  }

  if (drifted.length > 0) {
    await phaseFenceCheck();
    const slug = await reportSlugFor(engine, sourceId);
    try {
      const pageWrite = await putPage(storage, {
        slug,
        type: "drift-report",
        title: `Opinions that may no longer hold, ${new Date().toISOString().slice(0, 10)}`,
        markdown_body: renderReport(drifted),
        source_id: sourceId,
        written_by: "drift",
        onlyOverwriteWriter: "drift",
        allowAdHocType: true,
        withinWrite: async (tx, written) => {
          // With the page or not at all.
          for (const d of drifted) await recordSynthSkip(tx, asked(d.candidate));
          if (written.held) return;
          await recordDerivationOrigins(tx, "page", slug, sourceId, {
            pages: candidates.map((c) => c.sourceRef), takes: candidates.map((c) => c.takeKey), facts: [], events: candidates.flatMap((c) => c.eventIds),
          });
        },
      });
      if (pageWrite.held) base.pagesHeld += 1;
      else base.reportSlug = slug;
    } catch (e) {
      base.errors.push(`${slug}: ${String(e instanceof Error ? e.message : e)}`);
      for (const d of drifted) await recordSynthFailure(engine, { ...asked(d.candidate), kind: "llm_error" });
    }
  }

  return { ...base, ran: true };
}
