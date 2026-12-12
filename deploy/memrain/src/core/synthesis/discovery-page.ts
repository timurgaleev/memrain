/**
 * Keyset paging for synthesis discovery: live documents newest first, one page
 * of ids per statement, then chunk text for that page only. Aggregating chunk
 * text before the limit read the whole brain on every run and ran into the
 * statement timeout on a large brain.
 */
import type { Engine } from "../engine/interface.ts";

export const DISCOVERY_PAGE = 100;

export interface DiscoveryCursor {
  at: string;
  id: string;
}

/**
 * One page of document ids, newest first. `whereSql` filters documents under
 * the alias `d` and must not use bind parameters ($1/$2 are the cursor).
 * `next` is null on the last page.
 */
export async function discoveryIdPage(
  engine: Engine,
  whereSql: string,
  cursor: DiscoveryCursor | null,
): Promise<{ ids: string[]; next: DiscoveryCursor | null }> {
  // The cursor's updated_at travels as full-microsecond text and is cast in
  // SQL: a bare timestamptz parameter goes through the postgres-js Date
  // serializer, which drops the microseconds and would skip or repeat rows.
  const { rows } = await engine.query<{ id: string; cursor_at: string }>(
    `SELECT d.id,
            to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
       FROM documents d
      WHERE ${whereSql}
        AND ($1::text IS NULL OR (d.updated_at, d.id) < ($1::text::timestamptz, $2::text))
      ORDER BY d.updated_at DESC, d.id DESC
      LIMIT ${DISCOVERY_PAGE}`,
    [cursor?.at ?? null, cursor?.id ?? null],
  );
  const last = rows[rows.length - 1];
  return {
    ids: rows.map((r) => r.id),
    next: rows.length === DISCOVERY_PAGE && last ? { at: last.cursor_at, id: last.id } : null,
  };
}
