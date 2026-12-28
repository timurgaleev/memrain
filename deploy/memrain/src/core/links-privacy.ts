import { andFolderChunk } from "./folder-access.ts";
import { andMemberLinkEnds, memberLineageWhere } from "./member-isolation.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";

/**
 * The privacy fence of an edge read: no end on a diary page or on a page
 * derived from an owner-only source for a remote caller, and on a team brain no end on another member's personal source or
 * on a page derived from a source the caller cannot read (core/member-isolation.ts).
 */
export function linkDiarySql(alias: string, excluded: boolean | undefined, params: unknown[]): string {
  if (!/^[a-z_]\w*$/i.test(alias)) throw new Error("Invalid link SQL alias");
  const member = andMemberLinkEnds(alias);
  if (!excluded) return member;
  params.push(" \t\n\r\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF");
  return ` AND ${alias}.source_slug NOT LIKE 'life/diary/%' AND ${alias}.target_slug NOT LIKE 'life/diary/%'
    AND NOT EXISTS (SELECT 1 FROM pages dp WHERE dp.slug IN (${alias}.source_slug, ${alias}.target_slug)
      AND lower(btrim(dp.type, $${params.length})) IN ('diary', 'journal'))
    AND ${ownerOnlyLineageSql("page", `${alias}.source_slug`)} AND ${ownerOnlyLineageSql("page", `${alias}.target_slug`)}${member}`;
}

/**
 * The term for a page row the caller may see, judged by its place and by
 * everything it was read out of (closedPageSlugs in SQL); a remote caller
 * reads no diary page either. Null when nothing narrows the caller, so its
 * statement stays as it was.
 */
export function openPageWhere(slugExpr: string, remote: boolean | undefined): string | null {
  const member = memberLineageWhere("page", slugExpr);
  const terms = remote ? [`${slugExpr} NOT LIKE 'life/diary/%'`, ownerOnlyLineageSql("page", slugExpr)] : [];
  if (member !== null) terms.push(member);
  return terms.length === 0 ? null : terms.join(" AND ");
}

/** ` AND` {@link openPageWhere}; "" when nothing narrows the caller. */
export function andOpenPage(slugExpr: string, remote: boolean | undefined): string {
  const open = openPageWhere(slugExpr, remote);
  return open === null ? "" : ` AND ${open}`;
}

/** ` AND` the chunk an edge was read from, when it names one, passes the caller's folder rules; "" when none restricts it. */
export function andOpenChunk(chunkExpr: string): string {
  const chunk = andFolderChunk(chunkExpr);
  return chunk === "" ? "" : ` AND (${chunkExpr} IS NULL OR (TRUE${chunk}))`;
}

/**
 * For a count over the whole link graph. `links` names the edges with both ends
 * on live pages the caller may see, `page` keeps such a page `p`, and `cte`
 * defines both: each page and each edge is judged once, not once per direction.
 * With nothing narrowing the caller it is the plain table. `scope` is the
 * source test over `op`.
 */
export function openPagesOnly(remote: boolean | undefined, scope: string): { cte: string; links: string; page: string } {
  if (openPageWhere("op.slug", remote) === null) return { cte: "", links: "links", page: "" };
  const among = "IN (SELECT slug FROM open_pages)";
  return {
    // scope: upstream the caller's own source scope is in `scope`, and the edges' own is tested where they are counted
    cte: `open_pages AS MATERIALIZED (SELECT op.slug FROM pages op WHERE op.deleted_at IS NULL${scope}${andOpenPage("op.slug", remote)}),
     open_links AS MATERIALIZED (SELECT l.source_slug, l.target_slug, l.source_id FROM links l
       WHERE l.source_slug ${among} AND l.target_slug ${among}${andOpenChunk("l.source_chunk_id")}),
     `,
    links: "open_links",
    page: ` AND p.slug ${among}`,
  };
}
