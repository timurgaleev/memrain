/**
 * Facts follow their page to another slug: the one step a merge
 * (entity-merge.ts) and a rename (pages.ts) share.
 *
 * Three columns name a page: the entity a fact is about, the page whose fence
 * holds it (source_markdown_slug) and the page it was extracted from
 * (source_slug), which can differ from the entity. A slug left behind hides
 * the fact once the old page is deleted, or keeps it alive when the new page
 * is purged.
 */
import type { Engine } from "./engine/interface.ts";

/**
 * Re-key every fact that names `fromSlug` to `toSlug`, inside the caller's
 * transaction and under its page locks. Open dimensional facts are unique per
 * (source, entity, dimension, value, source page) (migration 097), so facts
 * that would share a key once both slugs moved are retired first, superseded
 * by the one that already stood on `toSlug`, or by the oldest. `sourceId`
 * null takes every source (slugs are brain-global). Returns the rows whose
 * entity moved and the rows retired.
 */
export async function rekeyFacts(
  tx: Pick<Engine, "query">, fromSlug: string, toSlug: string, sourceId: string | null, reason: string,
): Promise<{ moved: number; retired: number }> {
  const at = [fromSlug, toSlug, sourceId];
  const retired = await tx.query(
    // scope: upstream the caller judged both pages and names the source its rows are confined to
    `WITH projected AS (
       SELECT f.id, first_value(f.id) OVER (
                PARTITION BY f.source_id, CASE WHEN f.entity_slug = $1 THEN $2 ELSE f.entity_slug END, f.dimension, f.value_hash,
                             CASE WHEN f.source_slug = $1 THEN $2 ELSE f.source_slug END
                ORDER BY f.entity_slug = $1, f.source_slug IS NOT DISTINCT FROM $1, f.id) AS kept
         FROM entity_facts f
        WHERE f.dimension IS NOT NULL AND f.valid_until IS NULL AND f.forgotten_at IS NULL
          AND ($3::text IS NULL OR f.source_id = $3)
          AND (f.entity_slug IN ($1, $2) OR f.source_slug IN ($1, $2)))
     UPDATE entity_facts s
        SET forgotten_at = NOW(), forgotten_cause = 'supersede', forgotten_reason = $4, superseded_by = p.kept
       FROM projected p
      WHERE s.id = p.id AND p.kept <> p.id
     RETURNING s.id`,
    [...at, reason],
  );
  const moved = await tx.query(
    `UPDATE entity_facts SET entity_slug = $2 WHERE entity_slug = $1 AND ($3::text IS NULL OR source_id = $3) RETURNING 1 AS one`, at);
  await tx.query(`UPDATE entity_facts SET source_markdown_slug = $2 WHERE source_markdown_slug = $1 AND ($3::text IS NULL OR source_id = $3)`, at);
  await tx.query(`UPDATE entity_facts SET source_slug = $2 WHERE source_slug = $1 AND ($3::text IS NULL OR source_id = $3)`, at);
  return { moved: moved.rows.length, retired: retired.rows.length };
}
