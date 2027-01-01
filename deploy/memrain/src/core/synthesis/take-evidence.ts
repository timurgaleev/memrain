/**
 * What the judge of a take reads: text from the take's own source that may say
 * how the claim turned out. Each item carries its date and whether that is
 * before or after the claim was made, because a claim can only be judged by
 * what happened after it. The document a claim was drawn from and the page it
 * stands on are left out: a claim is no evidence for itself.
 */
import type { Engine } from "../engine/interface.ts";
import { docOptOutSql, dropOptedOutHits } from "../model-read-opt-out.ts";
import { hybridSearch } from "../search/hybrid.ts";
import { classifyIntentZeroLlm } from "../search/intent.ts";
import { Storage } from "../storage.ts";

/** Where a take comes from: a page (row_num set) or a document. */
export interface TakeOrigin {
  source_ref: string;
  row_num: number | null;
  /** The path of the document it was drawn from: a page is stored under two. */
  source_path?: string | null;
}

interface EvidenceItem {
  path: string;
  text: string;
  /** The day the text dates from, YYYY-MM-DD. */
  date: string | null;
  /** The day is only when the text was last changed: what it tells may be older. */
  changed?: boolean;
}

const MAX_ITEMS = 5;
const ITEM_CHARS = 500;
/** The most evidence one judge call carries; the price of a run is worked out from it. */
export const EVIDENCE_MAX_CHARS = 4_000;
/** The most of a claim one search asks with. */
export const EVIDENCE_QUERY_CHARS = 300;

const RANK = { after: 0, uncertain: 1, before: 2 };
const LABEL = {
  after: " (dated after the claim)",
  uncertain: " (may be older than the claim: evidence only if the text itself says that it happened after it)",
  before: " (dated BEFORE the claim: context only, not evidence of the outcome)",
};

/** Before or after the claim, only when that is sure: the same day, month or year as the claim can be either. */
function whenDated(i: EvidenceItem, madeOn: string | undefined): keyof typeof RANK {
  if (i.date === null || !madeOn) return "uncertain";
  const n = Math.min(i.date.length, madeOn.length);
  const [text, claim] = [i.date.slice(0, n), madeOn.slice(0, n)];
  return text < claim ? "before" : text > claim && !i.changed ? "after" : "uncertain";
}

/** The evidence as the judge reads it: what is dated after the claim first. */
export function formatEvidence(items: readonly EvidenceItem[], madeOn?: string): string {
  const lines = [...items]
    .map((i) => ({ ...i, text: i.text.replace(/\s+/g, " ").trim().slice(0, ITEM_CHARS), when: whenDated(i, madeOn) }))
    .filter((i) => i.text !== "")
    .sort((a, b) => RANK[a.when] - RANK[b.when])
    .slice(0, MAX_ITEMS)
    .map((i) => `- [${i.path} • ${i.date === null ? "undated" : i.changed ? `last changed ${i.date}` : i.date}]${LABEL[i.when]}\n  ${i.text}`);
  if (lines.length === 0) return "Nothing was found about this claim. Answer 'unresolvable'; do not make up an outcome.";
  return lines.join("\n").slice(0, EVIDENCE_MAX_CHARS);
}

/** The page a path is a copy of. */
const pageOf = (path: string | null | undefined): string | undefined => /^page(?:-truth)?:\/\/(.+)$/.exec(path ?? "")?.[1];

/** Whether a document is the take's own: the one it was drawn from, or a copy of its page. */
function isOwn(doc: { id: string; path: string }, own: TakeOrigin | undefined, sourceId: string | undefined): boolean {
  if (!own) return false;
  if (own.row_num === null && doc.id === own.source_ref) return true;
  const page = pageOf(doc.path);
  if (own.row_num === null) return page !== undefined && page === pageOf(own.source_path);
  return page !== undefined && (page === own.source_ref || (sourceId !== undefined && page === `${sourceId}/${own.source_ref}`));
}

export interface EvidenceOptions {
  sourceId?: string;
  /** The day, month or year the claim was made (YYYY, YYYY-MM or YYYY-MM-DD). */
  since?: string;
  own?: TakeOrigin;
  /** Pay for the vector of the question and nothing else: no rewriting, no reordering. Its price is then known (EVIDENCE_QUERY_CHARS). */
  plain?: boolean;
  /** Test seam: deterministic query embedder (no Bedrock). */
  embedQuery?: (text: string) => Promise<number[]>;
}

/**
 * Hybrid search for the claim in the take's own source. Bypasses the query
 * cache (each question is asked once) and throws on failure, so the caller can
 * fall back to the keyword scan.
 */
export async function hybridEvidence(storage: Storage, claim: string, opts: EvidenceOptions = {}): Promise<string> {
  const asked = claim.slice(0, EVIDENCE_QUERY_CHARS);
  const hits = await hybridSearch(storage, asked, {
    // Wide enough that text about the outcome still has room beside older text.
    k: MAX_ITEMS * 4,
    noCache: true,
    // Every date. Without it, a date named in the claim would narrow the search to that time.
    since: "1900-01-01",
    ...(opts.sourceId ? { sourceIds: [opts.sourceId] } : {}),
    ...(opts.plain ? { intent: classifyIntentZeroLlm(asked), noExpansion: true, rerank: false, graphRerank: false } : {}),
    ...(opts.embedQuery ? { embedQuery: opts.embedQuery } : {}),
  });
  // A page that opts out of model reads is left out: the evidence goes to a model.
  const readable = (await dropOptedOutHits(storage.engine(), hits))
    .filter((h) => !isOwn({ id: h.documentId, path: h.sourcePath }, opts.own, opts.sourceId));
  if (readable.length === 0) return formatEvidence([]);
  const { rows } = await storage.engine().query<{ id: string; date: string | null; changed: boolean }>(
    // scope: upstream dates of the hits above, found under the take's source
    "SELECT id, COALESCE(effective_date, updated_at)::date::text AS date, effective_date IS NULL AS changed FROM documents WHERE id = ANY($1::text[])",
    [[...new Set(readable.map((h) => h.documentId))]],
  );
  const dated = new Map(rows.map(({ id, ...d }) => [id, d]));
  return formatEvidence(readable.map((h) => ({ path: h.sourcePath, text: h.content, ...(dated.get(h.documentId) ?? { date: null }) })), opts.since);
}

/**
 * Keyword scan under the hybrid search: a brain whose search errors still
 * judges against something. Without an LLM or Bedrock; never throws.
 */
async function keywordEvidence(engine: Engine, claim: string, opts: EvidenceOptions): Promise<string> {
  try {
    // Escape LIKE wildcards so a `%`/`_` in the claim cannot match everything.
    const params: unknown[] = [claim.slice(0, 60).replace(/[\\%_]/g, "\\$&")];
    // A take is never judged against another tenant's text.
    const scope = opts.sourceId ? ` AND d.source_id = $${params.push(opts.sourceId)}` : "";
    const { rows } = await engine.query<{ id: string; path: string; text: string; date: string | null; changed: boolean }>(
      // scope: upstream the take's own source, when it is known
      `SELECT d.id, d.source_path AS path, c.content AS text, COALESCE(d.effective_date, d.updated_at)::date::text AS date, d.effective_date IS NULL AS changed
         FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.content ILIKE '%' || $1 || '%' ESCAPE '\\' AND d.deleted_at IS NULL AND NOT ${docOptOutSql("d")}${scope}
        ORDER BY length(c.content) ASC
        LIMIT ${MAX_ITEMS * 4}`,
      params,
    );
    return formatEvidence(rows.filter((r) => !isOwn(r, opts.own, opts.sourceId)), opts.since);
  } catch {
    return formatEvidence([]);
  }
}

/** Hybrid search, with the keyword scan when it fails. */
export async function defaultEvidence(engine: Engine, claim: string, opts: EvidenceOptions): Promise<string> {
  try {
    return await hybridEvidence(new Storage(engine), claim, opts);
  } catch {
    return keywordEvidence(engine, claim, opts);
  }
}
