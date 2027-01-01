/** SQL about page_purges shared by the page writer and every importer; it imports nothing, so anyone may use it. */

/** The item a purge row `g` belongs to: a part names its document, a part of a chat import its conversation. */
export const PURGED_ITEM_ROOT_SQL = `CASE WHEN g.slug LIKE 'transcripts/%' THEN regexp_replace(g.slug, '-p[0-9]+$', '') ELSE regexp_replace(g.slug, '/part-[0-9]+$', '') END`;

/**
 * The first of `roots` (a text[] expression) that a person purged from
 * `source`, as a whole or a part of it, or NULL. A live page at the purged
 * address ends it: somebody wrote there since.
 */
export const purgedRootSql = (roots: string, source: string): string =>
  `(SELECT r.slug FROM unnest(${roots}) AS r(slug)
      JOIN page_purges g ON g.source_id = ${source} AND (g.slug = r.slug OR ${PURGED_ITEM_ROOT_SQL} = r.slug)
     WHERE NOT EXISTS (SELECT 1 FROM pages live WHERE live.slug = g.slug AND live.deleted_at IS NULL) LIMIT 1)`;
