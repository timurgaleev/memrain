/**
 * What a person purged on purpose stays out: its own text (pages.ts compares
 * the content hash) and whatever its source sends at that address later, so a
 * mail thread, file or chat purged once does not come back with its next
 * change. "Allow again" ends that for one item.
 */
import type { Engine } from "./engine/interface.ts";
import { READ_AGAIN, READ_UNSETTLED } from "./connectors/sync-store.ts";
import { andFolderSlug } from "./folder-access.ts";
import { PURGED_ITEM_ROOT_SQL } from "./purged-root.ts";
import { deadlockSafeTransaction } from "./retry.ts";

export interface PurgedItem { source_id: string; slug: string; purged_at: string }
export const PURGED_PAGE = 50;

/** The purged items of `sources`, the last purged first; a document in parts is one item. `has_more`: ask again with the next `offset`. */
export async function listPurged(engine: Engine, sources: readonly string[], offset = 0): Promise<{ items: PurgedItem[]; has_more: boolean }> {
  const r = await engine.query<PurgedItem>(
    `SELECT g.source_id, ${PURGED_ITEM_ROOT_SQL} AS slug, MAX(g.purged_at)::text AS purged_at FROM page_purges g
      WHERE g.source_id = ANY($1::text[])${andFolderSlug("g.source_id", "g.slug")} GROUP BY 1, 2 ORDER BY MAX(g.purged_at) DESC, 1, 2 LIMIT $2 OFFSET $3`,
    [[...sources], PURGED_PAGE + 1, offset],
  );
  return { items: r.rows.slice(0, PURGED_PAGE).map((i) => ({ ...i, purged_at: new Date(i.purged_at).toISOString() })), has_more: r.rows.length > PURGED_PAGE };
}

/** The purged addresses of `sourceId` where no page stands now. */
export async function purgedSlugs(engine: Engine, sourceId: string): Promise<Set<string>> {
  const r = await engine.query<{ slug: string }>(
    `SELECT DISTINCT g.slug FROM page_purges g
      WHERE g.source_id = $1 AND NOT EXISTS (SELECT 1 FROM pages live WHERE live.slug = g.slug AND live.deleted_at IS NULL)`,
    [sourceId],
  );
  return new Set(r.rows.map((row) => row.slug));
}

/**
 * Let a purged item in again: its marks go, and its source reads it again with
 * the next run. A chat import has no source to ask, so it comes back with its
 * next upload. Returns how many marks went; 0 when it is not purged.
 */
export async function allowAgain(engine: Engine, sourceId: string, slug: string, now: Date = new Date()): Promise<number> {
  return deadlockSafeTransaction(engine, async (tx) => {
    const gone = await tx.query<{ slug: string }>(
      `DELETE FROM page_purges g WHERE g.source_id = $1 AND ($2 = g.slug OR $2 = ${PURGED_ITEM_ROOT_SQL})${andFolderSlug("g.source_id", "g.slug")} RETURNING g.slug`,
      [sourceId, slug],
    );
    if (gone.rows.length === 0) return 0;
    await tx.query(
      `UPDATE connector_items SET held_reason = '${READ_AGAIN}', held_until = $3, ${READ_UNSETTLED}, last_error = NULL
        WHERE page_slug = $2 AND deleted_upstream_at IS NULL AND account_id IN (SELECT id FROM connector_accounts WHERE source_id = $1)`,
      [sourceId, slug, now.toISOString()],
    );
    await tx.query(`UPDATE folder_files SET sha256 = NULL, status = 'failed', retryable = TRUE WHERE source_id = $1 AND slug = $2`, [sourceId, slug]);
    return gone.rows.length;
  });
}
