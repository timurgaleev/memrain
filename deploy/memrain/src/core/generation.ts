/**
 * Generation counters — cache-invalidation substrate.
 *
 * memrain uses no DB triggers; callers bump the counters inside their own
 * write transaction: `bumpPageGeneration` when a page's content changes,
 * `bumpDocumentClock` when what search reads changes. The single-row page clock
 * of migration 022 is no longer written: nothing read it, and every page save
 * waited for its row.
 */
import type { Engine } from "./engine/interface.ts";

/** Bump one page's generation within `tx`. Matches no row once the page is gone. */
export async function bumpPageGeneration(
  tx: Engine,
  slug: string,
): Promise<void> {
  await tx.query(
    `UPDATE pages SET generation = generation + 1 WHERE slug = $1`,
    [slug],
  );
}

// ---------------------------------------------------------------------------
// Live model (documents/chunks) — migration 025.
// The query cache (forthcoming) keys off this corpus-level clock; bumped on
// every document write from the indexer transaction.
// ---------------------------------------------------------------------------

/**
 * Bump the live-model (documents) generation clock, within `tx`. Call it as the
 * last write: the row stays locked until the commit, and every writer needs it.
 */
export async function bumpDocumentClock(tx: Engine): Promise<void> {
  await tx.query(
    `UPDATE document_generation_clock SET value = value + 1 WHERE id = 1`,
  );
}

/** Current live-model (documents) clock value (0 if unset). */
export async function currentDocumentClock(engine: Engine): Promise<number> {
  const r = await engine.query<{ value: number }>(
    `SELECT value FROM document_generation_clock WHERE id = 1`,
  );
  return Number(r.rows[0]?.value ?? 0);
}
