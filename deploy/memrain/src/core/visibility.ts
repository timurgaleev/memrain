/**
 * Search visibility filter — the single source of truth for which documents
 * are eligible to appear in search results.
 *
 * A document is hidden when it is soft-deleted, archived, or quarantined.
 * The fragment is spliced
 * (with a leading `AND`) into every ranking SQL (keyword + vector arms) so the
 * exclusion can never be bypassed by a detail/verbosity flag — it sits in the
 * WHERE, not the post-processing.
 *
 *   * deleted_at IS NOT NULL        → soft-deleted (awaiting 72h hard purge)
 *   * archived = true               → source archived (awaiting expiry)
 *   * frontmatter ? 'quarantine'    → high-confidence junk marker (no column)
 *   * a folder rule the caller does not pass (core/folder-access.ts); no term
 *     at all for a caller no folder rule restricts
 */
import { quarantineFilterFragment, assertSqlAlias } from "./quarantine.ts";
import { andFolderDoc, folderDocWhere } from "./folder-access.ts";

/**
 * Returns a SQL boolean expression (NO leading `AND`) that is true only for
 * VISIBLE documents. Caller passes the alias of the `documents` row in scope.
 */
export function visibilityClause(docAlias = "d"): string {
  return visibleBeforeFolderRules(docAlias) + andFolderDoc(docAlias);
}

/**
 * visibilityClause without the folder rules, for a ranking read that tests them
 * on its ranked rows instead ({@link rankedThenReadable}). Never on its own.
 */
export function visibleBeforeFolderRules(docAlias = "d"): string {
  assertSqlAlias(docAlias);
  return (
    `${docAlias}.deleted_at IS NULL ` +
    `AND NOT ${docAlias}.archived ` +
    `AND ${quarantineFilterFragment(docAlias)}`
  );
}

/**
 * The first `limit` rows of `ranked` the caller's folder rules let through. In
 * a WHERE the rule test runs on every row the query matches; over the ranked
 * rows it stops at the limit, with the same rows as the answer. `ranked` puts the
 * document's place columns it is given in its select list and ends in its own
 * ORDER BY, which `order` repeats over the alias `r`. A caller no folder rule restricts
 * gets `ranked` with a LIMIT. A list of pages passes its own test and the
 * columns its order needs in place of the document's.
 */
export function rankedThenReadable(
  ranked: (place: string) => string, columns: string, order: string, limit: string,
  open: string | null = folderDocWhere("r"), place = ", d.source_id, d.source_path",
): string {
  if (open === null) return `${ranked("")}\n       LIMIT ${limit}`;
  // OFFSET 0 keeps the planner from moving the rule test back below the sort.
  return `SELECT ${columns} FROM (${ranked(place)} OFFSET 0) r
       WHERE ${open} ORDER BY ${order} LIMIT ${limit}`;
}
