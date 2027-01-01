/**
 * think persistence — `think --save` / `--take` core. The CLI/MCP flags live
 * with their own surfaces; these are the functions they call:
 *
 *   persistThinkSynthesis  write the synthesis as a real `synthesis/<slug>`
 *                          page (putPage, idempotent) + one synthesis_evidence
 *                          row per validated citation (migration 075), so a
 *                          think answer stops evaporating with the process.
 *   saveThinkTake          queue the answer's headline claim as a synth_takes
 *                          row pinned to an anchor page, entering the normal
 *                          propose→grade→calibrate loop.
 *   renderAnswerWithGaps   the one renderer every think surface (page, CLI,
 *                          auto-think draft) goes through, so gaps render once.
 *
 * Both refuse empty input and never throw for a per-row failure (warnings
 * carry the misses). No LLM calls — persistence is free.
 */
import { unverifiedQuotesFrontmatter } from "./quote-verify.ts";
import type { Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import { putPage } from "../pages.ts";
import { pageSourcePath, pageTruthSourcePath } from "../page-index.ts";
import { contentHash16 } from "./atoms.ts";
import { takeKey } from "./takes.ts";
import { flagRowAt, holdIfQuarantined, type RowHeld } from "../write-gate-rows.ts";
import { stripGapsSection, type ThinkOptions, type ThinkResult } from "./think.ts";
import { MODEL_DERIVED_TIER, evidenceTier, lowerPageTier, type DerivationEvidence } from "../trust-derived.ts";
import { lowerTier, principalTier, type TrustTier } from "../trust-tier.ts";
import { narrowOwnerOnlyScope, recordDerivationOrigins } from "../owner-only.ts";
import { readByOthers } from "../source-readers.ts";
import { readBrainAccess } from "../caller-access.ts";
import { ownerSourceSql } from "./enrich-thin.ts";
import { isolationFor, narrowMemberScope, readMemberSources } from "../member-isolation.ts";
import { recordLineageRefs } from "../folder-rules.ts";
import { verifySynthesisText } from "./synthesis-verify.ts";

/** Prompt-version marker for operator-committed think takes. */
export const THINK_TAKE_PROMPT_VERSION = "think-take-v1";

export interface PersistSynthesisResult {
  /** The saved page slug; "" when nothing was persisted. */
  slug: string;
  evidenceInserted: number;
  pagesHeld: number;
  warnings: string[];
}

/**
 * Render a think answer with its gaps appended exactly once.
 *
 * Gaps live in the structured `gaps` array and every surface prints that array
 * itself; a model that also leaves a "## Gaps" section in the prose would make
 * them show up twice. The strip belongs here rather than at each call site —
 * the saved page, the CLI and the auto-think draft all render through this, so
 * a new surface cannot reintroduce the double render by forgetting it.
 *
 * `heading`/`bullet` carry the caller's format (markdown page vs. console).
 */
export function renderAnswerWithGaps(
  answer: string,
  gaps: readonly string[],
  opts: { heading?: string; bullet?: string } = {},
): string {
  const body = stripGapsSection(answer ?? "");
  if (gaps.length === 0) return body;
  const heading = opts.heading ?? "## Gaps";
  const bullet = opts.bullet ?? "- ";
  return `${body}\n\n${heading}\n${gaps.map((g) => `${bullet}${g}`).join("\n")}`;
}

/** Deterministic synthesis page slug: synthesis/<question-slug>-<date>. */
export function synthesisSlugFor(question: string, date: Date = new Date()): string {
  const day = date.toISOString().slice(0, 10);
  const safe =
    question
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60)
      // Measured linear through synthesisSlugFor: 0.19 ms on a 256 K question
      // of dashes, 1.6 ms on a 256 K `a ` run ending in dashes, ratio 2.0 on a
      // doubling. The `.slice(0, 60)` on the line above is the whole argument —
      // this quantifier never sees more than 60 characters.
      // eslint-disable-next-line regexp/no-super-linear-move
      .replace(/-+$/g, "") || "untitled";
  return `synthesis/${safe}-${day}`;
}

/** The one page a standing question keeps: synthesis/<question-slug>, rewritten on each run. */
export function standingSynthesisSlug(question: string): string {
  return synthesisSlugFor(question).replace(/-\d{4}-\d{2}-\d{2}$/, "");
}


/**
 * How a scheduled run reads for a page it stores in `sourceId`. The page is
 * read by whoever reads that source: while that is the owner alone it may draw
 * on everything. Otherwise the model gets what a caller bound to no member
 * gets: world facts and takes, no diary, no owner-only or member's private
 * source.
 */
export async function readsForPageIn(
  engine: Engine, sourceId: string,
): Promise<Pick<ThinkOptions, "sourceIds" | "fenceOwnerOnly" | "fenceDiary" | "takesHolders">> {
  if (!(await readByOthers(engine, sourceId))) return { fenceOwnerOnly: false };
  const brain = await readBrainAccess(engine);
  const anyone = isolationFor(await readMemberSources(engine, brain.serves.several), { member: null, owner: false }, undefined, brain.allSources);
  const sourceIds = narrowOwnerOnlyScope(narrowMemberScope(undefined, anyone, brain.allSources), brain, true);
  return { fenceOwnerOnly: true, fenceDiary: true, takesHolders: ["world"], ...(sourceIds !== undefined ? { sourceIds } : {}) };
}

/**
 * The same for an answer of the owner's, from the brain's own sources: what a
 * member keeps in a source of theirs is no part of it, also while nobody but
 * the owner reads the page.
 */
export async function ownerReadsForPageIn(engine: Engine, sourceId: string): ReturnType<typeof readsForPageIn> {
  const reads = await readsForPageIn(engine, sourceId);
  // scope: operator-only the names of the brain's own sources, no content
  const own = await engine.query<{ id: string }>(`SELECT s.id FROM sources s WHERE s.archived IS NOT TRUE AND ${ownerSourceSql("s.id")} ORDER BY s.id`);
  return { ...reads, sourceIds: own.rows.map((r) => r.id).filter((id) => reads.sourceIds?.includes(id) ?? true) };
}

/**
 * Whether a scheduled answer rests on nothing (no page but its own earlier text,
 * no take, fact or timeline row read; what it cites is among those) while a page
 * already stands at `slug`: that page then stays.
 */
export async function keepsStandingPage(engine: Engine, slug: string, sourceId: string, result: ThinkResult): Promise<boolean> {
  const { pages, takes, facts, events } = result.evidence ?? { pages: [], takes: [], facts: [], events: [] };
  const own = [pageSourcePath(slug, sourceId), pageTruthSourcePath(slug, sourceId)];
  if ([pages.filter((p) => !own.includes(p)), takes, facts, events].some((read) => read.length > 0)) return false;
  const r = await engine.query(`SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`, [slug, sourceId]);
  return r.rows.length > 0;
}

/**
 * What a page a model wrote carries from its inputs, stored in the page's own
 * transaction (putPage withinWrite): the page never exists without it.
 */
export async function recordPageDerivation(tx: Engine, slug: string, sourceId: string, evidence: DerivationEvidence | undefined): Promise<void> {
  // Model output, so at most an agent's, and no more trusted than what the model read.
  await lowerPageTier(tx, slug, sourceId, await derivedTier(tx, evidence));
  if (!evidence) return;
  // It also carries where its inputs came from, so an answer built on an
  // owner-only source stays closed with it.
  await recordDerivationOrigins(tx, "page", slug, sourceId, evidence);
  // And what it read, so it follows the folder rules of its inputs (core/folder-rules.ts).
  await recordLineageRefs(tx, "page", slug, evidence);
}

/**
 * Persist a think result as a synthesis page + citation evidence rows.
 * An empty/missing answer is never persisted (returns slug="" + warning).
 */
export async function persistThinkSynthesis(
  storage: Storage,
  opts: {
    question: string;
    result: ThinkResult;
    /** Owning tenant for the saved page. Default "default". */
    sourceId?: string;
    /** Page slug. Default: a dated one (synthesisSlugFor). */
    slug?: string;
    /** A check run in the page's write transaction; throwing rolls the write back (pages.ts withinWrite). */
    withinWrite?: (tx: Engine) => Promise<void>;
  },
): Promise<PersistSynthesisResult> {
  const s = opts.result.synthesis;
  if (!s || s.answer.trim().length === 0) {
    return { slug: "", evidenceInserted: 0, pagesHeld: 0, warnings: ["SYNTHESIS_EMPTY_NOT_PERSISTED"] };
  }
  const warnings: string[] = [];
  const slug = opts.slug ?? synthesisSlugFor(opts.question);
  // Before it is stored: inline citations naming nothing the answer was written
  // from go, and relative dates are anchored to the day it was written.
  const check = {
    pageRefs: [...(opts.result.evidence?.pages ?? []), ...s.citations.filter((c) => c.kind === "page").map((c) => c.ref)],
    takeRefs: [...(opts.result.evidence?.takes ?? []), ...s.citations.filter((c) => c.kind === "take").map((c) => c.ref)],
    writtenOn: opts.result.temporal?.reference_date ?? new Date().toISOString().slice(0, 10),
  };
  // The citations hold every page the answer names; a page only another round read is not among them.
  const cited = new Set([...s.citations.map((c) => c.ref), ...check.takeRefs]);
  const answer = verifySynthesisText(s.answer, { ...check, cited });
  const gaps = s.gaps.map((g) => verifySynthesisText(g, check));
  const removed = answer.citationsRemoved + gaps.reduce((n, g) => n + g.citationsRemoved, 0);
  const anchored = answer.datesAnchored + gaps.reduce((n, g) => n + g.datesAnchored, 0);
  if (removed > 0) warnings.push(`SYNTHESIS_UNRESOLVED_CITATIONS_REMOVED:${removed}`);
  if (anchored > 0) warnings.push(`SYNTHESIS_RELATIVE_DATES_ANCHORED:${anchored}`);
  // `s.answer` is the quote-checked text; quotes found in no evidence are
  // listed in frontmatter so a reviewer can find them without rereading.
  const body = `${unverifiedQuotesFrontmatter(opts.result.unverified_quotes)}# ${opts.question}\n${renderAnswerWithGaps(answer.text, gaps.map((g) => g.text))}`;

  const sourceId = opts.sourceId ?? "default";
  const pageWrite = await putPage(storage, {
    slug,
    type: "synthesis",
    allowAdHocType: true,
    title: opts.question.slice(0, 200),
    markdown_body: body,
    source_id: sourceId,
    written_by: "think",
        written_by_principal: "operator",
    onlyOverwriteWriter: "think",
    withinWrite: async (tx, written) => {
      await opts.withinWrite?.(tx);
      if (!written.held) await recordPageDerivation(tx, slug, sourceId, opts.result.evidence);
    },
  });

  if (pageWrite.held) {
    return { slug: "", evidenceInserted: 0, pagesHeld: 1, warnings: ["SYNTHESIS_AUTHORED_EDIT_HELD"] };
  }

  const engine = storage.engine();
  let inserted = 0;
  for (let i = 0; i < s.citations.length; i++) {
    const c = s.citations[i]!;
    try {
      const { rows } = await engine.query<{ id: number }>(
        `INSERT INTO synthesis_evidence (synthesis_slug, ref, kind, citation_index)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (synthesis_slug, kind, ref) DO NOTHING
         RETURNING id`,
        [slug, c.ref, c.kind, i],
      );
      if (rows.length > 0) inserted += 1;
    } catch (e) {
      warnings.push(`evidence ${c.kind}:${c.ref}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { slug, evidenceInserted: inserted, pagesHeld: 0, warnings };
}

export interface SaveThinkTakeResult {
  take_key: string;
  /** false = an identical take already existed (idempotent no-op), or it was held. */
  inserted: boolean;
  /** Set when the write gate held the take for the owner. */
  held?: RowHeld;
}

/**
 * Queue a take distilled from a think run, pinned to an anchor page slug.
 * Enters the synth_takes review queue as status 'queued' — it is graded and
 * calibrated like any proposed take, never auto-accepted.
 */
export async function saveThinkTake(
  engine: Engine,
  opts: {
    claim: string;
    /** The anchor/synthesis page slug the take is provenanced to. */
    anchorSlug: string;
    /** Conviction weight 0..1. Default 0.6. */
    weight?: number;
    domain?: string;
    /** Provenance model id (the think run's model). Default "operator". */
    modelId?: string;
    /** The credential that asked for the take; the operator when absent. */
    principal?: string | null;
    /** What the think run read; the take is no more trusted than the least trusted of it. */
    evidence?: DerivationEvidence;
  },
): Promise<SaveThinkTakeResult> {
  const claim = (opts.claim ?? "").trim();
  if (!claim) throw new Error("saveThinkTake: claim must be non-empty");
  if (!opts.anchorSlug || opts.anchorSlug.trim().length === 0) {
    throw new Error("saveThinkTake: anchorSlug must be non-empty");
  }
  const weight = Math.max(0, Math.min(1, opts.weight ?? 0.6));
  const sourceHash = contentHash16(claim);
  const key = takeKey(opts.anchorSlug, sourceHash, THINK_TAKE_PROMPT_VERSION, claim);
  // The take is model output drawn from the evidence: its tier, and the tier
  // the gate assesses it at, is the lowest of the writer, what it read, and an agent's.
  const tier = lowerTier(principalTier(opts.principal ?? null), await derivedTier(engine, opts.evidence));
  const origin = { page: opts.anchorSlug, principal: opts.principal ?? null, floor: tier };
  const held = await holdIfQuarantined(engine, {
    table: "synth_takes",
    fields: [{ field: "claim", text: claim.slice(0, 500) }],
    slug: opts.anchorSlug,
    payload: {
      take_key: key, source_ref: opts.anchorSlug, source_hash: sourceHash, prompt_version: THINK_TAKE_PROMPT_VERSION,
      claim_text: claim.slice(0, 500), kind: "judgment", weight, domain: opts.domain ?? null, status: "queued",
      model_id: opts.modelId ?? "operator",
    },
  }, origin);
  if (held !== null) return { take_key: key, inserted: false, held };
  const { rows } = await engine.query<{ id: number }>(
    `INSERT INTO synth_takes
       (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, domain, status, model_id, trust_tier)
     VALUES ($1, $2, $3, $4, $5, 'judgment', $6, $7, 'queued', $8, $9)
     ON CONFLICT (take_key) DO NOTHING
     RETURNING id`,
    [
      key,
      opts.anchorSlug,
      sourceHash,
      THINK_TAKE_PROMPT_VERSION,
      claim.slice(0, 500),
      weight,
      opts.domain ?? null,
      opts.modelId ?? "operator",
      tier,
    ],
  );
  if (rows.length > 0) {
    if (opts.evidence) {
      await recordDerivationOrigins(engine, "take", String(rows[0]!.id), null, opts.evidence);
      await recordLineageRefs(engine, "take", String(rows[0]!.id), opts.evidence);
    }
    await flagRowAt(engine, { table: "synth_takes", targetId: key, fields: [{ field: "claim", text: claim.slice(0, 500) }] }, origin);
  }
  return { take_key: key, inserted: rows.length > 0 };
}

/** A model-derived row's ceiling: an agent's, lowered to the least trusted of what it read. */
async function derivedTier(engine: Engine, evidence: DerivationEvidence | undefined): Promise<TrustTier> {
  const read = evidence ? await evidenceTier(engine, evidence) : undefined;
  return read ? lowerTier(MODEL_DERIVED_TIER, read) : MODEL_DERIVED_TIER;
}
