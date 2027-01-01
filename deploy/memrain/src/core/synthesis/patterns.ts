/**
 * Patterns phase — cross-session theme detection.
 *
 * Reads recent "reflection" pages (slug prefix, within a lookback window), runs
 * ONE Sonnet call to surface themes that recur across >= min_evidence distinct
 * conversations (reflections drawn from one conversation count once), and writes one `patterns/<topic-slug>` page per theme (idempotent
 * via putPage).
 *
 * DELIBERATE design choices:
 *   - Single Sonnet call returning structured JSON, then memrain writes the pages
 *     directly — no minion/subagent tool loop, no reverse-write to a filesystem
 *     mirror (memrain is DB-canonical).
 *   - Reflection source is a configurable slug prefix (memrain has no fixed
 *     `wiki/personal/reflections/` convention).
 *
 * ARCHITECTURE NOTE: this is the ONE synthesis phase that writes real `pages`
 * (every other synth_* phase writes only the synth_* namespace, mig 045). The
 * operator explicitly authorized this behavior. Reads and
 * writes are pinned to a single source_id so one tenant's reflections can never
 * be mined into another tenant's pattern page.
 *
 * Paid Sonnet slice, default-OFF (MEMRAIN_PATTERNS). Injected `sonnetFn` bypasses
 * the flag for hermetic tests (no live Bedrock).
 *
 * Run gates, before any spend. Each completed run records itself in the config
 * row `patterns.last_run.<source>` (`{at, evidence_at, cost_usd, reflections,
 * budget_skips}`). The next run makes no model call when no reflection in the
 * window was added or changed since `evidence_at`, or when the last run ended
 * under MIN_INTERVAL_HOURS ago (the cycle runs every few hours, and every
 * reflections pass writes new evidence). It then sizes itself from the
 * recorded cost: n = budget headroom / (cost per reflection x 1.25), the newest
 * n reflections, one of each conversation first; when n is below min_evidence it skips as
 * `insufficient_cycle_budget` and counts the skip. Three skips in a row, or a
 * record older than a week, probe at min_evidence instead, so it cannot skip
 * forever. Deleting the row resets all of it.
 */

import type { Engine } from "./../engine/interface.ts";
import type { Storage } from "../storage.ts";
import { putPage } from "../pages.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { verifyQuotes, unverifiedQuotesFrontmatter } from "./quote-verify.ts";
import { resolveSonnetFn, resolveFactsModel, type SonnetFn, type SonnetUsage } from "../llm/sonnet.ts";
import { sanitizeForPrompt } from "../llm/sanitize.ts";
import { BudgetTracker, BudgetExhausted } from "../budget.ts";
import { slugInSource } from "./over-sources.ts";
import { callWithTruncationRetry } from "../llm/truncation.ts";
import { parseModelJson } from "../llm/json-output.ts";
import { reflectionsSourceId } from "./reflections.ts";
import { phaseFenceCheck } from "../cycle/phase-context.ts";

export interface PatternsPhaseResult {
  ran: boolean;
  reason?: string;
  reflectionsConsidered: number;
  patternsWritten: number;
  spentUsd: number;
  budgetExhausted: boolean;
  pagesHeld: number;
  errors: string[];
}

export interface PatternsPhaseOptions {
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Single tenant to read reflections from + write patterns under. Default "default". */
  sourceId?: string;
  /** Slug prefix identifying reflection pages. Default from env or "reflections/". */
  reflectionPrefix?: string;
  lookbackDays?: number;
  minEvidence?: number;
  /** Max reflections fed to the model (bounds spend). Default 100. */
  maxReflections?: number;
  budget?: BudgetTracker;
}

interface ReflectionRef {
  slug: string;
  title: string;
  excerpt: string;
  updatedAtMs: number;
  /** The conversations it was drawn from. */
  from: string[];
}

/** What the last completed run cost and consumed (config `patterns.last_run.<source>`). */
interface PatternsLastRun {
  /** ISO time the run ended. */
  at: string;
  /** ISO updated_at of the newest reflection it read: the evidence watermark. */
  evidence_at: string;
  cost_usd: number;
  /** Reflections the model was given. */
  reflections: number;
  /** Runs skipped for budget since this one. */
  budget_skips: number;
}

const MIN_INTERVAL_HOURS = 6;
/** Margin over the recorded cost per reflection. */
const COST_MARGIN = 1.25;
/** Consecutive budget skips after which the next run probes at min_evidence. */
const PROBE_AFTER_SKIPS = 3;
/** A record older than this no longer predicts cost; the next run probes. */
const STALE_MS = 7 * 86_400_000;

export function patternsStateKey(sourceId: string): string {
  return `patterns.last_run.${sourceId}`;
}

/** The recorded last run, or null when unset or unreadable (every gate then fails open). */
async function readLastRun(engine: Engine, sourceId: string): Promise<PatternsLastRun | null> {
  try {
    const r = await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [patternsStateKey(sourceId)]);
    const v = JSON.parse(r.rows[0]?.value ?? "") as Partial<PatternsLastRun>;
    if (typeof v.at !== "string" || typeof v.evidence_at !== "string") return null;
    return {
      at: v.at,
      evidence_at: v.evidence_at,
      cost_usd: typeof v.cost_usd === "number" && v.cost_usd >= 0 ? v.cost_usd : 0,
      reflections: typeof v.reflections === "number" && v.reflections > 0 ? v.reflections : 0,
      budget_skips: Number(v.budget_skips) || 0,
    };
  } catch {
    return null;
  }
}

async function writeLastRun(engine: Engine, sourceId: string, run: PatternsLastRun): Promise<void> {
  try {
    await engine.query(
      `INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [patternsStateKey(sourceId), JSON.stringify(run)],
    );
  } catch (e) {
    console.warn(`[patterns] could not record the run: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Pure. How many of the newest reflections the headroom fits at the recorded
 * cost, or null when there is no usable record (the call is then held to the
 * budget preflight alone, as before).
 */
export function planPatternsRun(input: { lastRun: PatternsLastRun | null; headroomUsd: number; reflections: number; minEvidence: number; nowMs: number }): number | null {
  const { lastRun, reflections, minEvidence } = input;
  if (lastRun === null || lastRun.reflections <= 0 || lastRun.cost_usd <= 0) return null;
  const age = input.nowMs - Date.parse(lastRun.at);
  if (lastRun.budget_skips >= PROBE_AFTER_SKIPS || !(age <= STALE_MS)) return Math.min(reflections, minEvidence);
  const perReflection = (lastRun.cost_usd / lastRun.reflections) * COST_MARGIN;
  return Math.min(reflections, Math.floor(input.headroomUsd / perReflection));
}

interface PatternDraft {
  topic_slug: string;
  title: string;
  body: string;
  evidence: string[];
}

/** The conversations a reflection was drawn from (its Sources list); one a person wrote is a conversation of its own. */
function conversationsOf(slug: string, body: string): string[] {
  const at = body.lastIndexOf("\n## Sources\n");
  const from = at < 0 ? [] : [...body.slice(at).matchAll(/^- \[\[([^\]|#]{1,300})/gm)].map((m) => m[1]!);
  return from.length > 0 ? [...new Set(from)] : [slug];
}

const conversations = (reflections: readonly ReflectionRef[]): Set<string> => new Set(reflections.flatMap((r) => r.from));

/** The newest `n`, each conversation's newest first, so a trimmed run does not read one long conversation only. */
function trimTo(reflections: readonly ReflectionRef[], n: number): ReflectionRef[] {
  const seen = new Set<string>();
  const first = new Set(reflections.filter((r) => {
    const fresh = r.from.some((c) => !seen.has(c));
    for (const c of r.from) seen.add(c);
    return fresh;
  }));
  const picked = new Set([...first, ...reflections.filter((r) => !first.has(r))].slice(0, n));
  return reflections.filter((r) => picked.has(r));
}

const SLUG_SEG = /^[a-z0-9][a-z0-9-]*$/;

function patternsEnabled(): boolean {
  const v = (process.env.MEMRAIN_PATTERNS ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function defaultBudget(): number {
  const raw = (process.env.MEMRAIN_PATTERNS_BUDGET_USD ?? "").trim();
  const n = Number.parseFloat(raw);
  // An explicit 0 is a real cap ("spend nothing"), not a fallback to the default.
  return Number.isFinite(n) && n >= 0 ? n : 1.0;
}

function resolvePrefix(opt: string | undefined): string {
  const p = (opt ?? process.env.MEMRAIN_PATTERNS_REFLECTION_PREFIX ?? "reflections/").trim();
  return p.length > 0 ? p : "reflections/";
}

function resolveIntConfig(v: number | undefined, envKey: string, def: number): number {
  if (typeof v === "number" && v > 0) return Math.floor(v);
  const n = Number.parseInt((process.env[envKey] ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function estimateUsage(chars: number, maxOutputTokens: number): SonnetUsage {
  return { inputTokens: Math.ceil(chars / 4), outputTokens: maxOutputTokens };
}

async function gatherReflections(
  engine: Engine,
  prefix: string,
  lookbackDays: number,
  sourceId: string,
  limit: number,
): Promise<ReflectionRef[]> {
  const since = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const { rows } = await engine.query<{ slug: string; title: string | null; markdown_body: string | null; updated_at: string | Date }>(
    `SELECT slug, title, markdown_body, updated_at
       FROM pages
      WHERE slug LIKE $1
        AND deleted_at IS NULL
        AND source_id = $2
        AND updated_at >= $3::timestamptz
        AND ${modelReadablePageSql("pages")}
      ORDER BY updated_at DESC
      LIMIT $4`,
    [prefix.replace(/([%_])/g, "\\$1") + "%", sourceId, since, limit],
  );
  return rows.map((r) => ({
    slug: r.slug,
    title: r.title ?? r.slug,
    excerpt: (r.markdown_body ?? "").slice(0, 600),
    from: conversationsOf(r.slug, r.markdown_body ?? ""),
    updatedAtMs: new Date(r.updated_at).getTime(),
  }));
}

async function gatherExistingPatterns(engine: Engine, sourceId: string): Promise<Array<{ topic: string; title: string }>> {
  const { rows } = await engine.query<{ slug: string; title: string | null }>(
    `SELECT slug, title FROM pages
      WHERE slug LIKE 'patterns/%' AND deleted_at IS NULL AND source_id = $1
      ORDER BY updated_at DESC
      LIMIT 100`,
    [sourceId],
  );
  return rows.map((r) => ({ topic: r.slug.slice("patterns/".length), title: r.title ?? r.slug }));
}

function buildPrompt(reflections: ReflectionRef[], minEvidence: number, existing: Array<{ topic: string; title: string }> = []): string {
  const today = new Date().toISOString().slice(0, 10);
  // Without the known pages the model names the same theme anew each night, and every name becomes a new page.
  const known = existing.length === 0
    ? ""
    : `\nEXISTING PATTERN PAGES (topic_slug — title)
${existing.map((p) => `- ${p.topic} — ${sanitizeForPrompt(p.title, 120).text}`).join("\n")}

When a theme is one of these, reuse its topic_slug exactly: the page is rewritten with
the new evidence. Never give a theme that already has a page a new topic_slug.
`;
  const number = new Map([...conversations(reflections)].map((c, i) => [c, i + 1]));
  const corpus = reflections
    .map((r, i) => `### ${i + 1}. [[${r.slug}]] — ${sanitizeForPrompt(r.title, 120).text} (conversation ${r.from.map((c) => number.get(c)).join(", ")})\n${sanitizeForPrompt(r.excerpt, 600).text}`)
    .join("\n\n---\n\n");
  return `You surface recurring THEMES across a person's recent reflections.

A "pattern" is a recurring theme, anxiety, decision pattern, relationship dynamic,
or self-knowledge motif that appears in at least ${minEvidence} DISTINCT reflections
from at least ${minEvidence} DISTINCT conversations. Reflections with the same conversation number are one piece of evidence.
NOT a single insight. NOT a list of unrelated topics. NOT a daily digest.

Return ONLY a JSON array (no prose), each item:
{
  "topic_slug": "kebab-case-topic",        // lowercase a-z0-9 + hyphens only
  "title": "Human-readable pattern title",
  "body": "1-3 short paragraphs of markdown; cite the reflections as [[<slug>]] wikilinks",
  "evidence": ["<reflection slug>", "..."] // >= ${minEvidence} distinct reflection slugs
}
Emit [] if no theme has >= ${minEvidence} distinct reflections and conversations. Never invent a slug
that is not in the reflections below.

Today: ${today}. Reflections in scope: ${reflections.length}.
${known}
REFLECTIONS
${corpus}`;
}

function parsePatterns(text: string, reflections: readonly ReflectionRef[], minEvidence: number): PatternDraft[] {
  const arr = parseModelJson(text, "[");
  if (!Array.isArray(arr)) return [];
  const out: PatternDraft[] = [];
  const validSlugs = new Set(reflections.map((r) => r.slug));
  for (const it of arr) {
    if (typeof it !== "object" || it === null) continue;
    const o = it as Record<string, unknown>;
    const topic = typeof o.topic_slug === "string" ? o.topic_slug.trim().toLowerCase() : "";
    const title = typeof o.title === "string" ? o.title.trim() : "";
    const body = typeof o.body === "string" ? o.body.trim() : "";
    const evidence = Array.isArray(o.evidence)
      ? Array.from(new Set(o.evidence.filter((s): s is string => typeof s === "string" && validSlugs.has(s))))
      : [];
    if (!SLUG_SEG.test(topic) || title.length === 0 || body.length === 0) continue;
    if (evidence.length < minEvidence || conversations(reflections.filter((r) => evidence.includes(r.slug))).size < minEvidence) continue;
    out.push({ topic_slug: topic, title, body, evidence });
  }
  return out;
}

/**
 * Run the patterns phase. Injected `sonnetFn` (tests) bypasses the flag gate.
 */
export async function patternsPhase(
  storage: Storage,
  opts: PatternsPhaseOptions = {},
): Promise<PatternsPhaseResult> {
  const base: PatternsPhaseResult = {
    ran: false,
    reflectionsConsidered: 0,
    patternsWritten: 0,
    spentUsd: 0,
    budgetExhausted: false,
    pagesHeld: 0,
    errors: [],
  };

  if (!opts.sonnetFn && !patternsEnabled()) {
    return { ...base, reason: "MEMRAIN_PATTERNS disabled" };
  }

  const engine = storage.engine();
  const sourceId = opts.sourceId ?? reflectionsSourceId();
  const prefix = resolvePrefix(opts.reflectionPrefix);
  const lookbackDays = resolveIntConfig(opts.lookbackDays, "MEMRAIN_PATTERNS_LOOKBACK_DAYS", 30);
  const minEvidence = resolveIntConfig(opts.minEvidence, "MEMRAIN_PATTERNS_MIN_EVIDENCE", 3);
  const maxReflections = resolveIntConfig(opts.maxReflections, "MEMRAIN_PATTERNS_MAX_REFLECTIONS", 100);

  let reflections: ReflectionRef[];
  try {
    reflections = await gatherReflections(engine, prefix, lookbackDays, sourceId, maxReflections);
  } catch (e) {
    return { ...base, reason: "gather failed", errors: [String(e instanceof Error ? e.message : e)] };
  }
  base.reflectionsConsidered = reflections.length;

  if (reflections.length < minEvidence) {
    return { ...base, reason: `only ${reflections.length} reflections (need >= ${minEvidence})` };
  }
  const talks = conversations(reflections).size;
  if (talks < minEvidence) {
    return { ...base, reason: `${reflections.length} reflections from only ${talks} conversation(s) (need >= ${minEvidence})` };
  }

  // Rows come newest first, so [0] is the evidence high-water mark.
  const newestEvidenceMs = reflections[0]!.updatedAtMs;
  const lastRun = await readLastRun(engine, sourceId);
  const nowMs = Date.now();
  if (lastRun !== null) {
    const stampMs = Date.parse(lastRun.evidence_at);
    if (Number.isFinite(stampMs) && newestEvidenceMs <= stampMs) {
      return { ...base, reason: `no new evidence: no reflection added or changed since the last run (${lastRun.evidence_at})` };
    }
    const lastMs = Date.parse(lastRun.at);
    if (Number.isFinite(lastMs) && nowMs - lastMs < MIN_INTERVAL_HOURS * 3_600_000) {
      return { ...base, reason: `min interval: the last run ended at ${lastRun.at}; runs wait ${MIN_INTERVAL_HOURS}h` };
    }
  }

  const budget = opts.budget ?? new BudgetTracker(defaultBudget(), "patterns");
  const fit = planPatternsRun({ lastRun, headroomUsd: budget.headroomUsd(), reflections: reflections.length, minEvidence, nowMs });
  if (fit !== null && fit < minEvidence) {
    await writeLastRun(engine, sourceId, { ...lastRun!, budget_skips: lastRun!.budget_skips + 1 });
    return {
      ...base,
      reason: `insufficient_cycle_budget: the budget fits ${fit} of ${reflections.length} reflections at the last run's cost (need >= ${minEvidence}); nothing was spent`,
      budgetExhausted: true,
    };
  }
  // A trimmed run read only the newest reflections: it keeps the old evidence mark, so the next run reads them all.
  const trimmed = fit !== null && fit < reflections.length;
  if (fit !== null) reflections = trimTo(reflections, fit);
  const model = resolveFactsModel(opts.modelId);
  const sonnetFn = resolveSonnetFn(opts.sonnetFn, { modelId: model });
  const maxTokens = 1500;

  let existing: Array<{ topic: string; title: string }> = [];
  try {
    existing = await gatherExistingPatterns(engine, sourceId);
  } catch (e) {
    base.errors.push(`existing patterns: ${String(e instanceof Error ? e.message : e)}`);
  }
  const prompt = buildPrompt(reflections, minEvidence, existing);
  // Budget preflight — hold the estimate, or skip the call when the cap leaves no room.
  const hold = budget.reserve(model, estimateUsage(prompt.length, maxTokens));
  if (hold === null) {
    return { ...base, reason: "budget exhausted before mining", budgetExhausted: true };
  }

  let drafts: PatternDraft[];
  const spentBefore = budget.totalSpent();
  try {
    const call = await budget.track(hold, () => callWithTruncationRetry(
      "patterns",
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
    drafts = parsePatterns(resp.text, reflections, minEvidence);
  } catch (e) {
    budget.release(hold);
    return { ...base, ran: true, spentUsd: budget.totalSpent(), errors: [String(e instanceof Error ? e.message : e)] };
  }

  let written = 0;
  for (const d of drafts) {
    const slug = slugInSource(`patterns/${d.topic_slug}`, sourceId, reflectionsSourceId());
    const evidenceMd = d.evidence.map((s) => `- [[${s}]]`).join("\n");
    const quotes = verifyQuotes(d.body, reflections.filter(r => d.evidence.includes(r.slug)).map(r => r.excerpt));
    const body = `${unverifiedQuotesFrontmatter(quotes.unverified_quotes)}${quotes.answer}\n\n## Evidence\n${evidenceMd}\n`;
    await phaseFenceCheck();
    try {
      const pageWrite = await putPage(storage, {
        slug,
        type: "note",
        title: d.title,
        markdown_body: body,
        source_id: sourceId,
        written_by: "patterns",
        written_by_principal: "operator",
        onlyOverwriteWriter: "patterns",
      });
      if (pageWrite.held) base.pagesHeld += 1;
      else written += 1;
    } catch (e) {
      base.errors.push(`${slug}: ${String(e instanceof Error ? e.message : e)}`);
    }
  }

  // The evidence mark moves only once every page is written, so a failed write is retried after the min interval.
  const keepMark = trimmed || base.errors.length > 0;
  await phaseFenceCheck();
  await writeLastRun(engine, sourceId, {
    at: new Date().toISOString(),
    evidence_at: keepMark ? lastRun?.evidence_at ?? new Date(0).toISOString() : new Date(newestEvidenceMs).toISOString(),
    cost_usd: budget.totalSpent() - spentBefore,
    reflections: reflections.length,
    budget_skips: 0,
  });
  return { ...base, ran: true, patternsWritten: written };
}
