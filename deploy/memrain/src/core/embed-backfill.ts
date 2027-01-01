/**
 * Embedding backfill — (re)embed chunks that are missing an `embeddings` row.
 *
 * The markdown indexer embeds every chunk it writes, but a brain can still
 * accumulate non-code chunks with NO embedding: rows indexed before embedding
 * was wired, a dropped embedding-dimension migration, or transient Bedrock
 * failures mid-index. Those chunks are invisible to the VECTOR arm of hybrid
 * search — only the keyword arm can reach them — so a real retrieval hole
 * opens silently. This walks the missing chunks and computes their Titan
 * vectors so the vector arm sees the whole corpus again.
 *
 * The default candidate set is `source-health`'s `embeddable` definition, the
 * same SQL (`embeddableChunkFragment`), which leaves code out. A code run
 * (`kind: "code"`, `memrain embed --code`) walks code chunks instead
 * (`codeEmbeddableChunkFragment`), embeds the input the code indexer would
 * (`codeEmbeddingInput`), and is usually held to a dollar cap (`maxUsd`).
 *
 * Provenance auto-invalidation (migration 066, OPT-IN): when
 * `reembedOnSignatureChange` (env `MEMRAIN_REEMBED_ON_SIGNATURE_CHANGE=1`) is set,
 * any embedding whose stored `embedding_signature` differs from the CURRENT one
 * (a model or dimension swap) is deleted before candidate selection so it
 * re-embeds this same run. A NULL signature (legacy, pre-066 rows) is treated
 * as "unknown" and never touched, so enabling this never forces a full re-embed
 * of the existing corpus — only rows written with a now-stale signature are
 * re-embedded. It is opt-in, not default: a stray `--model` on a routine
 * backfill must never silently wipe the vector arm; the operator turns it on
 * deliberately for a model swap.
 *
 * Concurrency: embeds run through a bounded worker pool (default 8, config
 * `MEMRAIN_EMBED_CONCURRENCY`) so a full backfill is ~pool-size faster than the
 * old strictly-sequential loop. Titan has no batch API, so each call is still
 * one InvokeModel — the pool just keeps N in flight at once, with 429 /
 * throttle backoff so a burst never aborts the run. Behaviour-neutral: same
 * rows, same idempotent `ON CONFLICT (chunk_id) DO NOTHING` insert.
 *
 * Idempotent: a chunk that already has an embeddings row is never a candidate,
 * and the INSERT is `ON CONFLICT (chunk_id) DO NOTHING`, so a re-run after a
 * partial pass only embeds what is still missing. A per-chunk embed failure is
 * caught and counted, never aborting the whole run — one bad row or a transient
 * Bedrock error does not strand the rest.
 *
 * Memory + resumability: candidates are NOT loaded in one query. The run walks
 * them keyset-paginated by `chunk_id` (`WHERE c.id COLLATE "C" > $cursor ORDER
 * BY c.id COLLATE "C" LIMIT pageSize`), embedding one page at a time, so a
 * multi-million-chunk backfill has a peak footprint of one page, not the whole
 * missing set. The keyset cursor only ever moves forward by id, and every page
 * still filters `em.chunk_id IS NULL`, so rows embedded earlier this run (all
 * with id <= cursor) never reappear — safe under the concurrent per-page
 * inserts. `result.lastId` returns the last processed id; a caller can pass it
 * back as `startAfterId` to RESUME a capped or interrupted run from where it
 * stopped, and the `IS NULL` predicate makes a plain re-run resumable too.
 *
 * Contextual-retrieval parity (migration 057): a chunk marked
 * `chunks.contextual_embedded` had its CURRENT vector computed under the
 * `<context>title\nsynopsis</context>` prefix (`search/contextual-embed.ts`).
 * Every re-embed here — gap-fill, signature-stale, `forceReembed` — rebuilds
 * that same prefix (document title + first-two-sentence synopsis of the opening
 * chunk) and embeds the wrapped text, so a backfill never silently downgrades a
 * contextual vector to a raw one and the marker stays truthful on every path.
 * Unmarked chunks embed raw content, unchanged.
 */
import { classifyBedrockError, runInBatchScope } from "./llm/bedrock-errors.ts";
import { withLongHold } from "./pool-budget.ts";
import { BudgetExhausted, costUsd, isBudgetRefusal, worstCaseUsd } from "./budget.ts";
import {
  CODE_EMBED_MAX_BYTES,
  codeEmbeddingInput,
  EmbedSpendCap,
  hnswIndexMb,
  readVectorIndexBudget,
  vectorIndexFullReason,
  type VectorIndexBudget,
} from "./code-embed.ts";
import type { Engine } from "./engine/interface.ts";
import { embedText, DEFAULT_MODEL_ID, embeddingSignature } from "./embedding.ts";
import { embeddingInputHash } from "./embedding-input-hash.ts";
import { embeddingCast } from "./embedding-column.ts";
import { codeEmbeddableChunkFragment, embeddableChunkFragment } from "./embed-skip.ts";
import {
  buildContextualPrefix,
  wrapChunkForEmbedding,
  extractFirstTwoSentences,
} from "./search/contextual-embed.ts";
import { bumpDocumentClock } from "./generation.ts";
import { clearCache } from "./search/query-cache.ts";
import { withRetry, BULK_RETRY_OPTS } from "./retry.ts";

/** Default in-flight embed calls when `MEMRAIN_EMBED_CONCURRENCY` is unset. */
const DEFAULT_CONCURRENCY = 8;
/** Default keyset page size — chunks pulled from the DB per round-trip. */
const DEFAULT_PAGE_SIZE = 500;
/**
 * Max extra retries for a throttled (429) embed call before it counts as
 * failed. Kept small because the Bedrock client already retries a throttle up
 * to 4 times itself: a throttle that reaches this loop is one the SDK gave up
 * on, and each retry here is another 4 sends. This loop only adds a longer
 * pause; the row is picked up again by the next backfill run either way.
 */
const MAX_THROTTLE_RETRIES = 2;
/** Requests in a row without an answer after which a run stops. */
const MAX_UNANSWERED = 2;
/** Base backoff (ms) for the first throttle retry; doubles each attempt. */
const THROTTLE_BASE_DELAY_MS = 250;
/**
 * Fixed header characters a code embedding input adds around the path and the
 * symbol names: the bracketed language label, spaces, ` (in )`, and the blank
 * line and newline around the doc comment. A bound, not an exact count.
 */
const CODE_HEADER_FIXED_BYTES = 32;

export interface EmbedBackfillOptions {
  /** Max chunks to embed this run. Default: no cap (all candidates). */
  limit?: number;
  /**
   * Leave out chunks whose embed has failed this many times for a reason
   * that does not pass on its own (migration 140). Default: try every chunk.
   */
  maxFailures?: number;
  /** Checked before each page: an aborted run throws the signal's reason. */
  signal?: AbortSignal;
  /** Count candidates only — never write. */
  dryRun?: boolean;
  /** Embedding model id recorded on each row. */
  model?: string;
  /**
   * Embedder injection seam — tests pass a deterministic fn; production uses
   * the real Titan `embedText`. Mirrors hybrid.ts's `embedQuery` seam.
   */
  embed?: (text: string) => Promise<number[]>;
  /** Progress callback, fired every `batch` successful embeds. */
  onProgress?: (done: number, total: number) => void;
  /** Progress cadence. Default 50. */
  batch?: number;
  /**
   * Max concurrent embed calls. Default `MEMRAIN_EMBED_CONCURRENCY` or 8. Clamped
   * to at least 1 (0/negative/garbage → 1, i.e. sequential).
   */
  concurrency?: number;
  /**
   * When set, delete embeddings whose stored signature differs from the current
   * one before selecting candidates, so a model/dim swap re-embeds this run.
   * Default `MEMRAIN_REEMBED_ON_SIGNATURE_CHANGE=1`, else off. Opt-in by design
   * (see module docs) — never fires on a routine backfill.
   */
  reembedOnSignatureChange?: boolean;
  /**
   * Keyset page size — chunks loaded per DB round-trip. Default 500. Bounds
   * peak memory: the run never materializes the whole candidate set, only one
   * page at a time. Clamped to at least 1.
   */
  pageSize?: number;
  /**
   * Resume cursor: only consider chunks whose id sorts strictly after this one
   * (`c.id COLLATE "C" > startAfterId`). Pass a prior run's `result.lastId` to
   * continue a capped or interrupted backfill from where it stopped. Default:
   * from the start of the id order.
   */
  startAfterId?: string;
  /**
   * Restrict candidates to documents owned by this source (`memrain embed
   * --source <id>`). Combines with `slugs`.
   */
  sourceId?: string;
  /**
   * Restrict candidates to documents denoted by these slugs/paths — the raw
   * source_path, the page:// / page-truth:// mirror forms (any tenant), or the
   * `<slug>.md` file twin (`memrain embed <slug>` / `--slugs a,b`).
   */
  slugs?: string[];
  /**
   * Delete the existing embeddings inside the scope FIRST so every scoped
   * chunk re-embeds this run — the surgical `memrain embed <slug>` / the
   * whole-corpus `--all`. Off by default: a routine backfill only fills gaps.
   */
  forceReembed?: boolean;
  /**
   * `"code"`: embed the chunks of code documents (`memrain embed --code`)
   * instead of the prose corpus. Never combined with `forceReembed` or a
   * signature swap: a code run only fills code chunks that have no vector.
   */
  kind?: "code";
  /**
   * Dollar cap for this run: each embed call reserves its worst case first and
   * the run stops cleanly (`capReached`) at the first one that would cross it.
   */
  maxUsd?: number;
}

export interface EmbedBackfillResult {
  /** Chunks missing an embedding in the run's corpus (capped by `limit`). */
  candidates: number;
  /** Rows successfully embedded + inserted. */
  embedded: number;
  /** Rows whose embed call threw (skipped, not fatal). */
  failed: number;
  /** Rows whose chunk text changed (a re-index) while the vector was being
   *  computed — not written, since the vector describes text no longer there. */
  stale: number;
  /**
   * Embeddings deleted because their stored signature differed from the current
   * one (migration 066). In a dry run this is the count that WOULD be deleted.
   */
  signatureStale: number;
  /**
   * Embeddings deleted by `forceReembed` so their chunks re-embed this run.
   * In a dry run this is the count that WOULD be deleted.
   */
  forceCleared: number;
  dryRun: boolean;
  /**
   * Last chunk id processed this run — the keyset cursor to resume from. Pass
   * it back as `startAfterId` to continue a capped/interrupted backfill. null
   * when no candidate was processed (dry run, or nothing left to embed).
   */
  lastId: string | null;
  /** `maxUsd` runs: the cap stopped the run before every candidate was embedded. */
  capReached?: boolean;
  /** `maxUsd` runs: worst-case dollars reserved by the calls made. */
  reservedUsd?: number;
  /**
   * Code dry runs: UTF-8 bytes of the embedding inputs, a typical cost
   * (bytes / 4 tokens) and the worst-case bound the cap is checked against.
   */
  bytes?: number;
  estimatedUsd?: number;
  costUpperBoundUsd?: number;
  /**
   * Code runs: the embeddings index now and after this run's candidates are
   * embedded (HNSW estimate, MB), and the database cache it must fit (null on
   * PGLite, where no cache bound applies).
   */
  vectorIndex?: { rows: number; indexMb: number; projectedMb: number; sharedBuffersMb: number | null; fits: boolean };
  /** Code runs: refused before any call because the projected index would not fit the database cache. */
  indexFull?: string;
}

/** The run's own dollar cap stopped it (not a wallet or client cap). */
class EmbedCapReached extends BudgetExhausted {
  constructor(reason: string) {
    super("cost", reason);
  }
}

interface CandidateRow {
  id: string;
  content: string;
  /** What a code chunk's embedding input is built from besides its text. */
  source_path: string;
  language: string | null;
  symbol_name: string | null;
  symbol_type: string | null;
  parent_symbol_path: string[] | null;
  doc_comment: string | null;
  /** Migration 057 marker — this chunk's vector carries the contextual prefix. */
  contextual_embedded: boolean;
  /** Document title — the contextual prefix's first line (marked chunks). */
  title: string | null;
  /** Document's opening chunk — synopsis source. NULL for unmarked rows. */
  opening_content: string | null;
}

/** Escape LIKE metacharacters so a slug's `_`/`%` stays literal in patterns. */
function escapeLike(s: string): string {
  return s.replace(/([\\%_])/g, "\\$1");
}

/** Document scope for a targeted run (`--source` / slug list). */
export interface EmbedScope {
  sourceId?: string;
  slugs?: string[];
  /** Candidates only: chunks below this many counted embed failures. */
  maxFailures?: number;
  /** Candidates only: code chunks instead of the prose corpus. */
  code?: boolean;
}

/**
 * Append the document-scope predicates (no leading `AND` on the fragment
 * boundaries; each clause carries its own). A slug matches its raw
 * source_path, the page:// / page-truth:// mirror forms for any tenant, or
 * the `<slug>.md` file twin — the same shapes page-slug.ts derives.
 */
function scopeFragment(params: unknown[], scope?: EmbedScope): string {
  let sql = "";
  if (scope?.sourceId) {
    params.push(scope.sourceId);
    sql += `\n        AND d.source_id = $${params.length}`;
  }
  if (scope?.slugs && scope.slugs.length > 0) {
    const ors: string[] = [];
    for (const slug of scope.slugs) {
      params.push(slug);
      const p = `$${params.length}`;
      params.push(escapeLike(slug));
      const pl = `$${params.length}`;
      ors.push(
        `d.source_path = ${p}` +
          ` OR d.source_path = 'page://' || ${p}` +
          ` OR d.source_path = 'page-truth://' || ${p}` +
          ` OR d.source_path LIKE 'page://%/' || ${pl} ESCAPE '\\'` +
          ` OR d.source_path LIKE 'page-truth://%/' || ${pl} ESCAPE '\\'` +
          ` OR d.source_path = ${p} || '.md'` +
          ` OR d.source_path LIKE '%/' || ${pl} || '.md' ESCAPE '\\'`,
      );
    }
    sql += `\n        AND (${ors.join("\n         OR ")})`;
  }
  return sql;
}

/**
 * The candidate predicate (a boolean SQL expression, no leading `AND`): a
 * non-code, non-embed-skip chunk with non-empty content and no embeddings row,
 * optionally scoped to a source and/or slug list, optionally keyset-bounded.
 * Shared verbatim by the count and page-fetch queries so the two never drift.
 */
function buildCandidateWhere(
  cursor: string | undefined,
  scope: EmbedScope | undefined,
): { where: string; params: unknown[] } {
  const params: unknown[] = [];
  const corpus = scope?.code ? codeEmbeddableChunkFragment("d", "c") : embeddableChunkFragment("d", "c");
  let where = `em.chunk_id IS NULL
        AND ${corpus}`;
  where += scopeFragment(params, scope);
  if (scope?.maxFailures !== undefined) {
    params.push(scope.maxFailures);
    where += `\n        AND c.embed_failures < $${params.length}`;
  }
  if (cursor !== undefined) {
    params.push(cursor);
    where += `\n        AND c.id COLLATE "C" > $${params.length}`;
  }
  return { where, params };
}

/**
 * One keyset page of candidates after `cursor` (exclusive), id-ordered under
 * the same `COLLATE "C"` the cursor comparison uses. At most `pageLimit` rows.
 */
async function fetchCandidatePage(
  engine: Engine,
  cursor: string | undefined,
  pageLimit: number,
  scope?: EmbedScope,
): Promise<CandidateRow[]> {
  const { where, params } = buildCandidateWhere(cursor, scope);
  // The opening-chunk subquery only runs for marked rows — it feeds the
  // contextual prefix's synopsis, exactly the source `reindex --contextual`
  // uses, so a backfilled vector matches what that command would produce.
  const r = await engine.query<CandidateRow>(
    `SELECT c.id, c.content, c.contextual_embedded, d.title, d.source_path,
            c.language, c.symbol_name, c.symbol_type, c.parent_symbol_path, c.doc_comment,
            CASE WHEN c.contextual_embedded THEN (
              SELECT c2.content FROM chunks c2
               WHERE c2.document_id = c.document_id
               ORDER BY c2.chunk_index ASC LIMIT 1
            ) END AS opening_content
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       LEFT JOIN embeddings em ON em.chunk_id = c.id
      WHERE ${where}
      ORDER BY c.id COLLATE "C" ASC
      LIMIT ${Math.max(1, Math.floor(pageLimit))}`,
    params,
  );
  return r.rows;
}

/**
 * Count candidates (after `cursor`), capped by `limit` — a cheap index-only
 * pass that never materializes the rows, used for the dry-run total and the
 * progress denominator.
 */
async function countCandidates(
  engine: Engine,
  cursor: string | undefined,
  limit?: number,
  scope?: EmbedScope,
): Promise<number> {
  const { where, params } = buildCandidateWhere(cursor, scope);
  const r = await engine.query<{ n: number | string }>(
    `SELECT count(*)::int AS n
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       LEFT JOIN embeddings em ON em.chunk_id = c.id
      WHERE ${where}`,
    params,
  );
  const raw = r.rows[0]?.n;
  const n = typeof raw === "number" ? raw : Number(raw) || 0;
  return limit !== undefined && limit > 0 ? Math.min(n, Math.floor(limit)) : n;
}

/**
 * Price a code run before it is paid for: the candidates' embedding-input
 * bytes, a typical cost at four bytes a token, and the worst case the cap
 * reserves (a token per byte plus per-call framing — `worstCaseUsd` summed).
 * The bytes bound each input from above: the stored text, the doc comment, the
 * full source path and the symbol names, plus the header's fixed characters,
 * capped at CODE_EMBED_MAX_BYTES. With `limit`, only the chunks that run would
 * take: the first `limit` in the walk's id order.
 */
async function priceCodeCandidates(
  engine: Engine,
  model: string,
  cursor: string | undefined,
  scope: EmbedScope,
  limit: number | undefined,
): Promise<{ bytes: number; estimatedUsd: number; costUpperBoundUsd: number }> {
  const { where, params } = buildCandidateWhere(cursor, scope);
  params.push(CODE_EMBED_MAX_BYTES);
  const cut = `$${params.length}::int`;
  const bounded = limit !== undefined && limit > 0 ? `LIMIT ${Math.floor(limit)}` : "";
  // scope: operator-only the operator prices a code backfill from the local CLI
  const r = await engine.query<{ n: number | string; bytes: number | string | null }>(
    `SELECT count(*)::int AS n, COALESCE(sum(s.b), 0)::bigint AS bytes
       FROM (SELECT LEAST(octet_length(c.content) + COALESCE(octet_length(c.doc_comment), 0)
                          + octet_length(d.source_path) + COALESCE(octet_length(c.symbol_type), 0)
                          + COALESCE(octet_length(c.symbol_name), 0)
                          + COALESCE(octet_length(array_to_string(c.parent_symbol_path, '.')), 0)
                          + ${CODE_HEADER_FIXED_BYTES}, ${cut}) AS b
               FROM chunks c
               JOIN documents d ON d.id = c.document_id
               LEFT JOIN embeddings em ON em.chunk_id = c.id
              WHERE ${where}
              ORDER BY c.id COLLATE "C" ASC
              ${bounded}) s`,
    params,
  );
  const n = Number(r.rows[0]?.n ?? 0);
  const bytes = Number(r.rows[0]?.bytes ?? 0);
  // One empty-input call prices the per-call framing the worst case adds.
  const perCall = worstCaseUsd({ operation: "embedding", model, worstCase: { input: "", maxOutputTokens: 0 } }) ?? 0;
  return {
    bytes,
    estimatedUsd: costUsd(model, { inputTokens: bytes / 4, outputTokens: 0 }),
    costUpperBoundUsd: costUsd(model, { inputTokens: bytes, outputTokens: 0 }) + n * perCall,
  };
}

/**
 * The scoped embeddable-embeddings selector for `forceReembed`: every
 * embeddings row whose chunk the backfill WOULD consider (non-code, not
 * embed-skipped) inside the scope. Deleting these turns the scoped chunks
 * back into candidates for this same run.
 */
function scopedEmbeddingsSelector(scope?: EmbedScope): {
  where: string;
  params: unknown[];
} {
  const params: unknown[] = [];
  const where = `em.chunk_id IN (
      SELECT c.id
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
       WHERE ${embeddableChunkFragment("d", "c")}${scopeFragment(params, scope)}
    )`;
  return { where, params };
}

async function countScopedEmbeddings(engine: Engine, scope?: EmbedScope): Promise<number> {
  const { where, params } = scopedEmbeddingsSelector(scope);
  const r = await engine.query<{ n: number | string }>(
    `SELECT count(*)::int AS n FROM embeddings em WHERE ${where}`,
    params,
  );
  const n = r.rows[0]?.n;
  return typeof n === "number" ? n : Number(n) || 0;
}

async function deleteScopedEmbeddings(engine: Engine, scope?: EmbedScope): Promise<number> {
  const { where, params } = scopedEmbeddingsSelector(scope);
  const r = await engine.query<{ n: number | string }>(
    `WITH del AS (
       DELETE FROM embeddings em WHERE ${where} RETURNING 1
     ) SELECT count(*)::int AS n FROM del`,
    params,
  );
  const n = r.rows[0]?.n;
  return typeof n === "number" ? n : Number(n) || 0;
}

/**
 * The embeddable-chunk universe whose stored signature is stale (non-NULL and
 * different from the current one). Scoped to exactly the chunks `findCandidates`
 * would re-embed (non-code, not embed-skipped), so a deleted row is always
 * re-embeddable this run and never stranded without a vector. Legacy NULL
 * signatures are excluded — they are never auto-invalidated.
 */
function staleSignatureSelector(currentSig: string): { where: string; params: [string] } {
  const where = `em.chunk_id IN (
      SELECT c.id
        FROM chunks c
        JOIN documents d ON d.id = c.document_id
       WHERE ${embeddableChunkFragment("d", "c")}
    )
    AND em.embedding_signature IS NOT NULL
    AND em.embedding_signature <> $1`;
  return { where, params: [currentSig] };
}

/** Count embeddable embeddings whose stored signature is stale. */
async function countStaleSignatures(engine: Engine, currentSig: string): Promise<number> {
  const { where, params } = staleSignatureSelector(currentSig);
  const r = await engine.query<{ n: number | string }>(
    `SELECT count(*)::int AS n FROM embeddings em WHERE ${where}`,
    params,
  );
  const n = r.rows[0]?.n;
  return typeof n === "number" ? n : Number(n) || 0;
}

/**
 * Delete embeddable embeddings whose stored signature is stale so they re-embed
 * this run. Returns the number removed. NULL (legacy) signatures are left
 * untouched — see module docs.
 */
async function invalidateStaleSignatures(engine: Engine, currentSig: string): Promise<number> {
  const { where, params } = staleSignatureSelector(currentSig);
  const r = await engine.query<{ n: number | string }>(
    `WITH d AS (
       DELETE FROM embeddings em WHERE ${where} RETURNING 1
     ) SELECT count(*)::int AS n FROM d`,
    params,
  );
  const n = r.rows[0]?.n;
  return typeof n === "number" ? n : Number(n) || 0;
}

/** True for a Bedrock throttling / 429 error worth retrying with backoff. */
function isThrottle(err: unknown): boolean {
  return classifyBedrockError(err) === "throttle";
}

/**
 * Embed with bounded exponential backoff on throttle (429) errors only. A
 * non-throttle error rethrows immediately (the caller counts it as failed);
 * throttles retry up to `MAX_THROTTLE_RETRIES` with jittered backoff.
 */
async function embedWithRetry(
  embed: (text: string) => Promise<number[]>,
  text: string,
): Promise<number[]> {
  let attempt = 0;
  for (;;) {
    try {
      return await embed(text);
    } catch (err) {
      if (!isThrottle(err) || attempt >= MAX_THROTTLE_RETRIES) throw err;
      const delay = THROTTLE_BASE_DELAY_MS * 2 ** attempt + Math.floor(Math.random() * 100);
      attempt++;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** Resolve the worker-pool width: option wins, else env, else default; min 1. */
function resolveConcurrency(opt?: number): number {
  const raw = opt ?? Number(process.env.MEMRAIN_EMBED_CONCURRENCY);
  const n = Number.isFinite(raw) ? Math.floor(raw as number) : DEFAULT_CONCURRENCY;
  return n >= 1 ? n : 1;
}

/** Resolve the keyset page size: option wins, else default; min 1. */
function resolvePageSize(opt?: number): number {
  const n = Number.isFinite(opt) ? Math.floor(opt as number) : DEFAULT_PAGE_SIZE;
  return n >= 1 ? n : 1;
}

/**
 * The text handed to the embedder for a candidate. A chunk marked
 * `contextual_embedded` re-wraps under the deterministic contextual prefix
 * (document title + first-two-sentence synopsis of the opening chunk) so its
 * replacement vector keeps the prefix its marker promises; anything else
 * embeds the raw content. A code run embeds what the code indexer would
 * (`codeEmbeddingInput`), so the stored input hash matches a later re-index.
 */
function embedInput(row: CandidateRow, code: boolean): string {
  if (code) {
    return codeEmbeddingInput({
      text: row.content,
      sourcePath: row.source_path,
      language: row.language,
      symbolName: row.symbol_name,
      symbolType: row.symbol_type,
      parentSymbolPath: row.parent_symbol_path,
      docComment: row.doc_comment,
    });
  }
  if (!row.contextual_embedded) return row.content;
  const prefix = buildContextualPrefix(
    row.title,
    extractFirstTwoSentences(row.opening_content ?? ""),
    { isCode: false },
  );
  return wrapChunkForEmbedding(row.content, prefix, { isCode: false });
}

/**
 * Embed one keyset page through the bounded worker pool. Each real insert calls
 * `onEmbedded`, each per-chunk embed failure `onFailed`; neither aborts the
 * page (one bad row never strands the rest). A failure every row would share
 * (a budget refusal, credentials, access, model config, the database) does:
 * the run throws it (`stops`). Mirrors the prior single-pass pool, now
 * scoped to a page so peak memory stays at one page.
 */
async function embedPage(
  engine: Engine,
  page: CandidateRow[],
  model: string,
  embed: (text: string) => Promise<number[]>,
  concurrency: number,
  onEmbedded: () => void,
  onFailed: () => void,
  onStale: () => void,
  code: boolean,
  stops: (err: unknown) => boolean,
): Promise<void> {
  let next = 0;
  const total = page.length;
  const vectorCast = await embeddingCast(engine);
  // A failure no other row would escape (a spent budget, broken credentials,
  // the database): the pool stops taking rows and the run fails with it.
  let fatal: { err: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (fatal) return;
      const i = next++;
      if (i >= total) return;
      const row = page[i]!;
      let vec: number[];
      try {
        vec = await embedWithRetry(embed, embedInput(row, code));
      } catch (err) {
        if (stops(err)) {
          fatal ??= { err };
          return;
        }
        onFailed();
        if (isContentRejection(err)) await countFailure(engine, row);
        console.error(
          `embed-backfill: chunk ${row.id} failed:`,
          err instanceof Error ? err.message : err,
        );
        continue;
      }
      try {
        // Connection-retry the DB insert (transient RDS socket reset) — distinct
        // from embedWithRetry (Bedrock 429), which already ran. Idempotent
        // (ON CONFLICT DO NOTHING + RETURNING), so a replay after a drop still
        // counts a real insert exactly once.
        const ins = await withRetry(
          () =>
            // The vector and the tier it was produced under land together: this
            // path wraps with the deterministic prefix at most, so a chunk that
            // was on the LLM tier must not keep claiming it.
            // Chunk ids are positional (`<doc>_c<i>`), so a re-index during the
            // embed call can leave this id holding different text: the insert
            // only lands while the chunk still holds the text that was embedded
            // (FOR SHARE: a concurrent re-index's delete is waited for, not
            // raced). A code input is also built from the doc comment and the
            // symbol, which change without the body (a reworded comment, a
            // renamed class), so they must still match too.
            engine.query<{ fresh: number; inserted: number }>(
              `WITH cur AS (
                 SELECT id FROM chunks
                  WHERE id = $1 AND content = $6
                    AND ($8::boolean IS NOT TRUE OR (
                      doc_comment IS NOT DISTINCT FROM $9
                      AND symbol_name IS NOT DISTINCT FROM $10
                      AND symbol_type IS NOT DISTINCT FROM $11
                      AND parent_symbol_path IS NOT DISTINCT FROM $12::text[]))
                  FOR SHARE
               ), ins AS (
                 INSERT INTO embeddings (chunk_id, vector, model, embedding_signature, input_hash)
                 SELECT cur.id, $2${vectorCast}, $3, $4, $7 FROM cur
                 ON CONFLICT (chunk_id) DO NOTHING
                 RETURNING chunk_id
               ), upd AS (
                 UPDATE chunks c SET contextual_tier = $5, embed_failures = 0
                   FROM ins WHERE c.id = ins.chunk_id
                 RETURNING c.id
               )
               SELECT (SELECT count(*) FROM cur)::int AS fresh,
                      (SELECT count(*) FROM upd)::int AS inserted`,
              [
                row.id,
                JSON.stringify(vec),
                model,
                embeddingSignature(model, vec.length),
                row.contextual_embedded && !code ? "deterministic" : "none",
                row.content,
                embeddingInputHash({
                  model,
                  dimensions: vec.length,
                  tier: row.contextual_embedded && !code ? "deterministic" : "none",
                  input: embedInput(row, code),
                }),
                code,
                row.doc_comment,
                row.symbol_name,
                row.symbol_type,
                row.parent_symbol_path,
              ],
            ),
          BULK_RETRY_OPTS,
        );
        // Count only a REAL insert: a concurrent indexer may have written the
        // row first, in which case ON CONFLICT no-ops and we added nothing.
        const outcome = ins.rows[0];
        if (Number(outcome?.fresh ?? 0) === 0) onStale();
        else if (Number(outcome?.inserted ?? 0) > 0) onEmbedded();
      } catch (err) {
        fatal ??= { err };
        return;
      }
    }
  };
  const pool = Array.from({ length: Math.min(concurrency, total) }, () => worker());
  await Promise.all(pool);
  if (fatal) throw fatal.err;
}

/** The embeddings index now and once `newRows` more vectors land, for the code dry run. */
function indexProjection(budget: VectorIndexBudget, newRows: number): NonNullable<EmbedBackfillResult["vectorIndex"]> {
  return {
    rows: budget.rows,
    indexMb: hnswIndexMb(budget.rows, budget.vectorBytes),
    projectedMb: hnswIndexMb(budget.rows + newRows, budget.vectorBytes),
    sharedBuffersMb: budget.cacheBytes === null ? null : Math.floor(budget.cacheBytes / (1024 * 1024)),
    fits: budget.headroomRows === null || newRows <= budget.headroomRows,
  };
}

/** An embed failure every later row would hit too: a budget refusal, or a
 *  credential, access or model config the operator has to fix. */
export function stopsTheRun(err: unknown): boolean {
  if (isBudgetRefusal(err)) return true;
  const cls = classifyBedrockError(err);
  return cls === "credential" || cls === "access" || cls === "model_not_found";
}

/** The model refused this text itself: the only failure counted against a chunk. */
export function isContentRejection(err: unknown): boolean {
  const cls = classifyBedrockError(err);
  if (cls === "input_too_long") return true;
  return cls === "other" && (err as { name?: unknown } | null)?.name === "ValidationException";
}

/**
 * Count a failure that will not pass on its own against the chunk, only while
 * it still holds the text that failed: a re-index starts its new text at zero.
 * Best effort; a lost count only costs one more try.
 */
async function countFailure(engine: Engine, row: CandidateRow): Promise<void> {
  try {
    await engine.query(
      `UPDATE chunks SET embed_failures = embed_failures + 1 WHERE id = $1 AND content = $2`,
      [row.id, row.content],
    );
  } catch (err) {
    console.error(
      `embed-backfill: chunk ${row.id} failure count not recorded:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Runs as a batch: a failure that would only repeat stops the run early. */
export async function runEmbedBackfill(
  engine: Engine,
  opts: EmbedBackfillOptions = {},
): Promise<EmbedBackfillResult> {
  return withLongHold(() => runInBatchScope({ stopped: false, circuit: true }, () => runEmbedBackfillBody(engine, opts)));
}

async function runEmbedBackfillBody(
  engine: Engine,
  opts: EmbedBackfillOptions = {},
): Promise<EmbedBackfillResult> {
  // Record the same model id the embedder actually uses, so a backfilled row's
  // recorded model matches the embedder that produced it (no drift).
  const model = opts.model ?? DEFAULT_MODEL_ID;
  const code = opts.kind === "code";
  if (code && (opts.forceReembed || opts.reembedOnSignatureChange)) {
    throw new Error("embed backfill: a code run only fills missing vectors (no forceReembed or signature swap)");
  }
  // The run's own cap, reserved synchronously before each call (throttle
  // retries included: each attempt may bill), so concurrent workers cannot
  // pass the same headroom. A capped call is sent once by the wallet, so one
  // reservation covers one request; embedWithRetry's throttle retries reserve
  // again.
  // A code run also stops before the vector index outgrows the database cache.
  const budget = code ? await readVectorIndexBudget(engine) : null;
  const headroom = budget?.headroomRows ?? null;
  const cap = opts.maxUsd !== undefined || headroom !== null
    ? new EmbedSpendCap(opts.maxUsd ?? Number.POSITIVE_INFINITY, headroom === null ? {} : {
        maxCalls: headroom,
        callsReason: vectorIndexFullReason(budget!, headroom + 1),
      })
    : null;
  const rawEmbed = opts.embed ??
    ((t: string) => embedText(t, { modelId: model, ...(cap ? { maxAttempts: 1 } : {}) }));
  const capped = cap
    ? (t: string): Promise<number[]> => {
        if (!cap.tryReserve(model, t)) throw new EmbedCapReached(cap.stopReason ?? "embedding cap reached");
        return rawEmbed(t);
      }
    : rawEmbed;
  // A model that takes requests and never answers would cost every chunk the
  // whole wait, so the run stops after a few in a row; any answer, an error
  // included, starts the count again. A later run goes on from what is missing.
  let unanswered = 0;
  const embed = async (t: string): Promise<number[]> => {
    try {
      const vec = await capped(t);
      unanswered = 0;
      return vec;
    } catch (err) {
      unanswered = classifyBedrockError(err) === "timeout" ? unanswered + 1 : 0;
      throw err;
    }
  };
  const stops = (err: unknown): boolean => stopsTheRun(err) || unanswered >= MAX_UNANSWERED;
  const currentSig = embeddingSignature(model);
  const batch = opts.batch && opts.batch > 0 ? opts.batch : 50;
  const concurrency = resolveConcurrency(opts.concurrency);
  const pageSize = resolvePageSize(opts.pageSize);
  // A code run never swaps signatures: the prose-wide selector would delete
  // prose vectors the code run then never re-embeds.
  const reembedOnSig = !code && (
    opts.reembedOnSignatureChange ??
    process.env.MEMRAIN_REEMBED_ON_SIGNATURE_CHANGE === "1");
  const scope: EmbedScope | undefined =
    opts.sourceId || (opts.slugs && opts.slugs.length > 0)
      ? {
          ...(opts.sourceId ? { sourceId: opts.sourceId } : {}),
          ...(opts.slugs && opts.slugs.length > 0 ? { slugs: opts.slugs } : {}),
        }
      : undefined;
  // Candidates only: the forceReembed and signature selectors share EmbedScope
  // through scopeFragment, which never reads it.
  const candidateScope: EmbedScope | undefined =
    opts.maxFailures !== undefined || code
      ? { ...scope, ...(opts.maxFailures !== undefined ? { maxFailures: opts.maxFailures } : {}), ...(code ? { code: true } : {}) }
      : scope;

  // Provenance auto-invalidation (migration 066), opt-in. Count always (so a
  // dry run reports it); delete only on a real run so the freed rows become
  // candidates below.
  let signatureStale = 0;
  if (reembedOnSig) {
    signatureStale = opts.dryRun
      ? await countStaleSignatures(engine, currentSig)
      : await invalidateStaleSignatures(engine, currentSig);
  }

  // Targeted re-embed (`memrain embed <slug>` / `--all`): drop the scoped
  // embeddings first so their chunks become candidates for this same run.
  let forceCleared = 0;
  if (opts.forceReembed) {
    forceCleared = opts.dryRun
      ? await countScopedEmbeddings(engine, scope)
      : await deleteScopedEmbeddings(engine, scope);
  }

  // Total up front via a cheap count (index-only, no rows materialized). Used
  // for the dry-run result and as the progress denominator.
  const total = await countCandidates(engine, opts.startAfterId, opts.limit, candidateScope);

  if (opts.dryRun) {
    return {
      // A dry-run count can't see the rows forceReembed would free up —
      // surface both numbers so the operator can add them up.
      candidates: opts.forceReembed ? total + forceCleared : total,
      embedded: 0,
      failed: 0,
      stale: 0,
      signatureStale,
      forceCleared,
      dryRun: true,
      lastId: null,
      ...(code ? await priceCodeCandidates(engine, model, opts.startAfterId, candidateScope!, opts.limit) : {}),
      ...(budget ? { vectorIndex: indexProjection(budget, total) } : {}),
    };
  }

  // A code run the cache cannot hold is refused whole, before any call: one
  // that stopped at the cache's edge would leave the index filling it.
  if (budget && headroom !== null && total > headroom) {
    return {
      candidates: 0,
      embedded: 0,
      failed: 0,
      stale: 0,
      signatureStale,
      forceCleared,
      dryRun: false,
      lastId: null,
      vectorIndex: indexProjection(budget, total),
      indexFull: vectorIndexFullReason(budget, total),
    };
  }

  let embedded = 0;
  let failed = 0;
  let stale = 0;
  let processed = 0;
  let cursor = opts.startAfterId;
  let lastId: string | null = null;

  const onEmbedded = (): void => {
    embedded++;
    if (opts.onProgress && embedded % batch === 0) opts.onProgress(embedded, total);
  };
  const onFailed = (): void => {
    failed++;
  };
  const onStale = (): void => {
    stale++;
  };

  // Keyset walk: one page at a time, advancing the cursor by the last id seen.
  // The cap (`opts.limit`) bounds the total rows processed across pages; the
  // `em.chunk_id IS NULL` predicate + forward-only cursor keep it re-entrant.
  let capReached = false;
  let stopped: { err: unknown } | undefined;
  for (;;) {
    opts.signal?.throwIfAborted();
    if (opts.limit !== undefined && opts.limit > 0 && processed >= opts.limit) break;
    const remaining =
      opts.limit !== undefined && opts.limit > 0 ? opts.limit - processed : undefined;
    const pageLimit = remaining !== undefined ? Math.min(pageSize, remaining) : pageSize;

    const page = await fetchCandidatePage(engine, cursor, pageLimit, candidateScope);
    if (page.length === 0) break;

    try {
      await embedPage(engine, page, model, embed, concurrency, onEmbedded, onFailed, onStale, code, stops);
    } catch (err) {
      // What landed stays, so the cache is still cleared below, and a re-run
      // continues from the remaining gaps. The run's own cap is a clean stop.
      if (err instanceof EmbedCapReached) capReached = true;
      else stopped = { err };
      break;
    }

    processed += page.length;
    cursor = page[page.length - 1]!.id;
    lastId = cursor;

    // A short page means the candidate set is exhausted — no further round-trip.
    if (page.length < pageLimit) break;
  }

  // Repairing the vector arm changes what hybrid search returns, so the
  // query cache must be invalidated — otherwise a ranking cached BEFORE the
  // backfill keeps being served, bypassing the freshly-embedded chunks. The
  // clock bump retires every row by itself; the clear also frees the space. Fire
  // when vectors were inserted OR a stale signature swap deleted rows (both
  // change what the vector arm returns).
  if (embedded > 0 || signatureStale > 0 || forceCleared > 0) {
    await bumpDocumentClock(engine);
    await clearCache(engine);
  }
  if (stopped) {
    if (unanswered >= MAX_UNANSWERED) console.error(`embed-backfill: the model did not answer ${unanswered} requests in a row; stopped with ${embedded} of ${total} embedded. Run it again later for the rest.`);
    throw stopped.err;
  }

  return {
    candidates: processed,
    embedded,
    failed,
    stale,
    signatureStale,
    forceCleared,
    dryRun: false,
    lastId,
    ...(cap ? { capReached, reservedUsd: cap.reservedUsd } : {}),
  };
}
