/**
 * source-health.ts — brain-level operational health metrics.
 *
 * memrain is single-holder / effectively single-source, so these are reported at
 * the brain level rather than per-source (a per-source breakdown collapses to
 * one row here). They answer "is the brain ingesting + embedding
 * its data, and is the job queue healthy?":
 *
 *   - embed_coverage_pct : of the chunks that SHOULD carry a vector (markdown /
 *     non-code — code chunks, `kind:'code'`, fill through `memrain embed
 *     --code` and are counted apart — and not
 *     under an `embed_skip` page, which the embed paths never touch), how many
 *     actually have an embeddings row. A low value means the vector arm of
 *     hybrid search can't see those chunks (keyword/FTS still can).
 *   - lag_seconds        : wall-clock staleness = now − newest document update.
 *   - queue_depth        : pending jobs waiting to run.
 *   - failed_jobs_24h    : jobs that FAILED in the last 24h — the one
 *     unambiguous "something broke" signal.
 *
 * Pure read-only aggregation. No Bedrock, no writes. Cheap enough for a doctor
 * probe.
 */
import type { Engine } from "./engine/interface.ts";
import { nonDiaryPageSql } from "./bounded-read.ts";
import { embeddableChunkFragment } from "./embed-skip.ts";
import { andFolderDoc } from "./folder-access.ts";
import { andMemberLineage } from "./member-isolation.ts";
import { mirrorPageSlugSql } from "./model-read-opt-out.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";

export interface BrainHealthMetrics {
  /** Chunks expected to carry a vector (non-code, not under an embed-skip page). */
  embeddable_chunks: number;
  /** Of the embeddable chunks, how many have an embeddings row. */
  embedded_chunks: number;
  /** embedded / embeddable, in [0,1]. 1.0 when there is nothing to embed. */
  embed_coverage_pct: number;
  /** Code chunks (`kind:'code'`) — embedded by `memrain embed --code`, excluded from coverage. */
  code_chunks: number;
  /** now − newest document update, in seconds. null when no documents. */
  lag_seconds: number | null;
  /** Pending jobs waiting to run. */
  queue_depth: number;
  /** Jobs that failed in the last 24h. */
  failed_jobs_24h: number;
}

function toInt(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toNumOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

// Soft-deleted and archived documents are on their way out; counting them would
// report stale coverage and lag for content no reader can reach.
const LIVE_DOC = (alias: string): string => `${alias}.deleted_at IS NULL AND NOT ${alias}.archived`;

/**
 * Compute the brain-level health metrics in a handful of cheap aggregate
 * queries. Code chunks (`documents.frontmatter->>'kind' = 'code'`) are excluded
 * from the embedding-coverage denominator because the automatic fills never
 * embed them (the code indexer and `memrain embed --code` do), and chunks under
 * an `embed_skip` page are excluded because the embed paths never touch them —
 * counting either would pin coverage below 100% with no way to converge.
 */
export async function brainHealthMetrics(
  engine: Engine,
): Promise<BrainHealthMetrics> {
  // One row per chunk: the embedding check is an EXISTS rather than a join, so
  // a chunk is counted once however many embedding rows it has, and the
  // embeddable test runs once per chunk instead of once per FILTER.
  const chunkRow = await engine.query<{
    embeddable: number | string;
    embedded: number | string;
    code: number | string;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE x.embeddable)::int AS embeddable,
       COUNT(*) FILTER (WHERE x.embeddable AND x.embedded)::int AS embedded,
       COUNT(*) FILTER (WHERE x.code)::int AS code
     FROM (
       SELECT (${embeddableChunkFragment("d", "c")}) AS embeddable,
              EXISTS (SELECT 1 FROM embeddings em WHERE em.chunk_id = c.id) AS embedded,
              COALESCE(d.frontmatter->>'kind','') = 'code' AS code
         FROM chunks c
         JOIN documents d ON d.id = c.document_id
        WHERE ${LIVE_DOC("d")}
     ) x`,
  );
  const embeddable = toInt(chunkRow.rows[0]?.embeddable);
  const embedded = toInt(chunkRow.rows[0]?.embedded);
  const code = toInt(chunkRow.rows[0]?.code);

  return {
    embeddable_chunks: embeddable,
    embedded_chunks: embedded,
    embed_coverage_pct: embeddable > 0 ? embedded / embeddable : 1,
    code_chunks: code,
    ...(await operationalHealth(engine)),
  };
}

/** The half of the metrics that never scans the chunks: ingest lag and the job queue. */
export async function operationalHealth(
  engine: Engine,
): Promise<Pick<BrainHealthMetrics, "lag_seconds" | "queue_depth" | "failed_jobs_24h">> {
  const lagRow = await engine.query<{ lag: number | string | null }>(
    `SELECT EXTRACT(EPOCH FROM (NOW() - MAX(updated_at)))::bigint AS lag FROM documents d WHERE ${LIVE_DOC("d")}`,
  );

  const jobRow = await engine.query<{ queue_depth: number | string; failed_24h: number | string }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'pending')::int AS queue_depth,
       COUNT(*) FILTER (
         WHERE status = 'failed'
           AND (finished_at IS NULL OR finished_at >= NOW() - INTERVAL '24 hours')
       )::int AS failed_24h
     FROM jobs`,
  );
  return {
    lag_seconds: toNumOrNull(lagRow.rows[0]?.lag),
    queue_depth: toInt(jobRow.rows[0]?.queue_depth),
    failed_jobs_24h: toInt(jobRow.rows[0]?.failed_24h),
  };
}

/** How long one computed result answers every interactive reader of an engine. */
export const SHARED_HEALTH_MS = 60_000;
/** How long a failed scan is not started again: a scan that hits the statement timeout costs the most. */
export const SHARED_HEALTH_COOLDOWN_MS = 5 * 60_000;

const sharedHealth = new WeakMap<Engine, { value: Promise<BrainHealthMetrics>; until: number }>();

/**
 * `brainHealthMetrics` for polled and interactive readers: callers share one
 * scan while it runs, its result for a minute, and its failure for the cooldown
 * (the promise then rejects at once, without a query). A check that must see
 * the brain as it is now (the doctor command) calls `brainHealthMetrics` itself.
 */
export function sharedBrainHealth(engine: Engine): Promise<BrainHealthMetrics> {
  const hit = sharedHealth.get(engine);
  if (hit && Date.now() < hit.until) return hit.value;
  const entry = { value: brainHealthMetrics(engine), until: Infinity };
  sharedHealth.set(engine, entry);
  entry.value.then(
    () => { entry.until = Date.now() + SHARED_HEALTH_MS; },
    () => { entry.until = Date.now() + SHARED_HEALTH_COOLDOWN_MS; },
  );
  return entry.value;
}

/**
 * Per-source (per-tenant) health row. The same data/embedding signals the
 * brain-level metric computes, but sliced by `documents.source_id` so a
 * multi-tenant deploy can answer "which source is broken?" instead of hiding
 * one stalled tenant inside the whole-brain average. Queue/failed-jobs are
 * intentionally absent: jobs carry no source_id, so those stay brain-level.
 */
export interface PerSourceHealth {
  /** `documents.source_id`, or `'(unclassified)'` for the NULL-source bucket. */
  source_id: string;
  /** Documents attributed to this source. */
  document_count: number;
  /** Chunks under this source's documents (all kinds). */
  chunk_count: number;
  /** Chunks expected to carry a vector (non-code, not under an embed-skip page). */
  embeddable_chunks: number;
  /** Of the embeddable chunks, how many have an embeddings row. */
  embedded_chunks: number;
  /** embedded / embeddable, in [0,1]. 1.0 when there is nothing to embed. */
  embed_coverage_pct: number;
  /** Code chunks (`kind:'code'`) — embedded by `memrain embed --code`, excluded from coverage. */
  code_chunks: number;
  /** now − newest document update for this source, in seconds. */
  lag_seconds: number | null;
}

export const UNCLASSIFIED_BUCKET = "(unclassified)";

/**
 * Per-source breakdown of the brain-level health signals. Groups by
 * `documents.source_id`, folding NULL into a visible `'(unclassified)'` bucket
 * so unattributed docs are surfaced, not hidden.
 *
 * `sourceIds` scopes the result to a caller's grant: when provided, only rows
 * for those source_ids are returned. A NULL source_id matches no grant, so the
 * `'(unclassified)'` bucket is visible ONLY to an unscoped caller (local CLI /
 * internal token, `sourceIds` undefined) — a scoped tenant never sees it.
 *
 * A page's mirror counts only for a caller who may read the page: the member
 * lineage rule of the request in progress and, for a `remote` reader, the diary
 * and owner-only ones. None adds a term for the local CLI.
 *
 * Additive and read-only: the whole-brain `brainHealthMetrics` is unchanged.
 */
export async function collectPerSourceHealth(
  engine: Engine,
  sourceIds?: string[],
  opts: { remote?: boolean } = {},
): Promise<PerSourceHealth[]> {
  const scoped = sourceIds !== undefined && sourceIds.length > 0;
  // An empty grant (`[]`) means "no sources visible" → no rows.
  if (sourceIds !== undefined && sourceIds.length === 0) return [];
  const params: unknown[] = scoped ? [sourceIds] : [];
  const lineage = andMemberLineage("page", "mp.slug") + (opts.remote ? ` AND ${nonDiaryPageSql("mp")} AND ${ownerOnlyLineageSql("page", "mp.slug")}` : "");
  const readable = (d: string) => lineage === "" ? "" :
    ` AND (${d}.source_path !~ '^page(-truth)?://' OR EXISTS (
      SELECT 1 FROM (SELECT m.slug, (SELECT p.type FROM pages p WHERE p.slug = m.slug AND p.source_id = COALESCE(${d}.source_id, 'default')) AS type
                       FROM (SELECT ${mirrorPageSlugSql(d)} AS slug) m) mp WHERE TRUE${lineage}))`;
  // Under folder rules the counts and the lag leave out what the rules close to the caller.
  const docWhere = `WHERE ${LIVE_DOC("documents")}${scoped ? " AND source_id = ANY($1)" : ""}${andFolderDoc("documents")}${readable("documents")}`;
  const chunkWhere = `WHERE ${LIVE_DOC("d")}${scoped ? " AND d.source_id = ANY($1)" : ""}${andFolderDoc("d")}${readable("d")}`;

  const docRows = await engine.query<{
    source_id: string;
    document_count: number | string;
    lag: number | string | null;
  }>(
    `SELECT COALESCE(source_id, '${UNCLASSIFIED_BUCKET}') AS source_id,
            COUNT(*)::int AS document_count,
            EXTRACT(EPOCH FROM (NOW() - MAX(updated_at)))::bigint AS lag
     FROM documents ${docWhere}
     GROUP BY COALESCE(source_id, '${UNCLASSIFIED_BUCKET}')`,
    params,
  );

  const chunkRows = await engine.query<{
    source_id: string;
    chunk_count: number | string;
    embeddable: number | string;
    embedded: number | string;
    code: number | string;
  }>(
    `SELECT x.source_id,
            COUNT(*)::int AS chunk_count,
            COUNT(*) FILTER (WHERE x.embeddable)::int AS embeddable,
            COUNT(*) FILTER (WHERE x.embeddable AND x.embedded)::int AS embedded,
            COUNT(*) FILTER (WHERE x.code)::int AS code
     FROM (
       SELECT COALESCE(d.source_id, '${UNCLASSIFIED_BUCKET}') AS source_id,
              (${embeddableChunkFragment("d", "c")}) AS embeddable,
              EXISTS (SELECT 1 FROM embeddings em WHERE em.chunk_id = c.id) AS embedded,
              COALESCE(d.frontmatter->>'kind','') = 'code' AS code
         FROM chunks c
         JOIN documents d ON d.id = c.document_id
         ${chunkWhere}
     ) x
     GROUP BY x.source_id`,
    params,
  );

  // Merge on source_id. Documents are the spine (a source with docs but no
  // chunks still shows a row); chunk aggregates layer on where present.
  const byId = new Map<string, PerSourceHealth>();
  for (const r of docRows.rows) {
    byId.set(r.source_id, {
      source_id: r.source_id,
      document_count: toInt(r.document_count),
      chunk_count: 0,
      embeddable_chunks: 0,
      embedded_chunks: 0,
      embed_coverage_pct: 1,
      code_chunks: 0,
      lag_seconds: toNumOrNull(r.lag),
    });
  }
  for (const r of chunkRows.rows) {
    const row = byId.get(r.source_id) ?? {
      source_id: r.source_id,
      document_count: 0,
      chunk_count: 0,
      embeddable_chunks: 0,
      embedded_chunks: 0,
      embed_coverage_pct: 1,
      code_chunks: 0,
      lag_seconds: null,
    };
    const embeddable = toInt(r.embeddable);
    const embedded = toInt(r.embedded);
    row.chunk_count = toInt(r.chunk_count);
    row.embeddable_chunks = embeddable;
    row.embedded_chunks = embedded;
    row.code_chunks = toInt(r.code);
    row.embed_coverage_pct = embeddable > 0 ? embedded / embeddable : 1;
    byId.set(r.source_id, row);
  }
  return [...byId.values()].sort((a, b) =>
    a.source_id.localeCompare(b.source_id),
  );
}
