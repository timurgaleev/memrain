/**
 * Folder rules at read time: who the caller is to a rule, and the SQL terms
 * every read path adds (core/folder-rules.ts holds the rules themselves).
 *
 * A caller passes a rule when one of the rule's readers names it: its member
 * (`member:<id>`) or a group it belongs to (`group:<id>`). An unbound key and
 * the public ingress name nobody, so a slug any rule covers is closed to them.
 * The owner's credential and the admin panel read as the owner member and
 * pass only the rules that name it, unless `access.owner_reads_restricted = 1`
 * (set by the local CLI); even then a member's personal source stays closed
 * (core/member-isolation.ts decides that, not this module). The operator CLI
 * on the brain host reads everything: it gets no folder access at all.
 *
 * The access is resolved once per request (dispatch, the member app, the
 * admin routes, chat) and kept with the request's member isolation. With no
 * access (the operator, rules switched off, or no rule) every builder below
 * returns "" or null, so the statements are exactly what they were. With one,
 * each term is guarded by `(SELECT memrain_folder_rules_active())`, an
 * InitPlan the planner runs once per statement, and tests the row where it
 * lives: a page or document by its source and slug, a derived row (fact,
 * timeline row, take, atom, model-written page) by everything it came from.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { currentFolderAccess } from "./member-isolation.ts";
import { OperationError } from "./operation-error.ts";
import { assertSqlAlias } from "./quarantine.ts";

export const FOLDER_RULES_FLAG_KEY = "access.folder_rules_enabled";
export const OWNER_READS_RESTRICTED_KEY = "access.owner_reads_restricted";

/** How one caller reads while folder rules are enforced. */
export interface FolderAccess {
  /** The `member:<id>` and `group:<id>` entries the caller passes rules with; empty for an unbound caller. */
  identity: readonly string[];
  /** The applied rule revision when the request started. */
  revision: number;
}

/** A reader entry: a member or a group id, as members.ts and groups.ts allow them. */
export const READER_RE = /^(member|group):[a-z0-9][a-z0-9-]{1,62}$/;

export type FolderRowKind = "fact" | "timeline" | "take" | "atom" | "page";

/**
 * The folder access of one caller, or null when nothing restricts it: rules
 * are off or there is none, or the caller is the owner and the owner opt-in
 * is on. `member` is the member the caller reads as (null for an unbound key
 * or the public ingress).
 */
export async function resolveFolderAccess(
  engine: Pick<Engine, "query">,
  caller: { member: string | null; owner: boolean },
): Promise<FolderAccess | null> {
  const r = await engine.query<{ active: boolean; revision: string; owner_reads: boolean; groups: string[] | null }>(
    // scope: operator-only reads the rule switch and the caller's groups, never content
    `SELECT memrain_folder_rules_active() AS active, memrain_folder_rules_revision()::text AS revision,
            COALESCE((SELECT btrim(c.value) = '1' FROM config c WHERE c.key = $1), false) AS owner_reads,
            COALESCE((SELECT array_agg(gm.group_id ORDER BY gm.group_id) FROM group_members gm WHERE gm.member_id = $2), '{}') AS groups`,
    [OWNER_READS_RESTRICTED_KEY, caller.member],
  );
  const row = r.rows[0];
  if (row?.active !== true) return null;
  if (caller.owner && row.owner_reads === true) return null;
  const identity = caller.member === null
    ? []
    : [`member:${caller.member}`, ...(row.groups ?? []).map((g) => `group:${g}`)].filter((e) => READER_RE.test(e)).sort();
  return { identity, revision: Number(row.revision) };
}

function identityLiteral(identity: readonly string[]): string {
  for (const entry of identity) {
    if (!READER_RE.test(entry)) throw new Error(`unsafe folder identity entry: ${JSON.stringify(entry)}`);
  }
  return identity.length === 0 ? `'{}'::text[]` : `ARRAY[${identity.map((e) => `'${e}'`).join(", ")}]::text[]`;
}

/** `alias.column` (or a bare column) from code, never caller input. */
function assertColumn(expr: string): void {
  for (const part of expr.split(".")) assertSqlAlias(part);
}

function guarded(test: (identity: string) => string): string | null {
  const access = currentFolderAccess();
  if (access === null) return null;
  return `NOT ((SELECT memrain_folder_rules_active()) AND ${test(identityLiteral(access.identity))})`;
}

const and = (term: string | null): string => (term === null ? "" : ` AND ${term}`);

/** The term for a row that carries its own source and slug (a page, an open loop), or null. */
export function folderSlugWhere(sourceExpr: string, slugExpr: string): string | null {
  assertColumn(sourceExpr);
  assertColumn(slugExpr);
  return guarded((id) => `memrain_slug_denied(${sourceExpr}, ${slugExpr}, ${id})`);
}

/** ` AND` the row's source and slug pass every rule; "" with no folder access. */
export function andFolderSlug(sourceExpr: string, slugExpr: string): string {
  return and(folderSlugWhere(sourceExpr, slugExpr));
}

/** The term for a page slug or document id with no source of its own (tags, versions, link ends), or null. */
export function folderRefWhere(refExpr: string): string | null {
  assertColumn(refExpr);
  return guarded((id) => `memrain_ref_denied(${refExpr}, ${id})`);
}

export function andFolderRef(refExpr: string): string {
  return and(folderRefWhere(refExpr));
}

/**
 * The term for a documents row aliased `alias`: its place (the page it
 * mirrors, or its file path under its source) and, for a page's mirror,
 * everything that page was built from.
 */
export function folderDocWhere(alias: string): string | null {
  assertSqlAlias(alias);
  return guarded((id) => `memrain_doc_denied(${alias}.source_id, ${alias}.source_path, ${id})`);
}

export function andFolderDoc(alias: string): string {
  return and(folderDocWhere(alias));
}

/** The term for a chunk key (a chunk id, or a meeting or body projection key). */
export function andFolderChunk(chunkExpr: string): string {
  assertColumn(chunkExpr);
  return and(guarded((id) => `memrain_chunk_denied(${chunkExpr}, ${id})`));
}

/** The term for a derived row, by everything it came from; null with no folder access. */
export function folderRowWhere(kind: FolderRowKind, idExpr: string): string | null {
  assertColumn(idExpr);
  return guarded((id) => `memrain_folder_row_denied('${kind}', (${idExpr})::text, ${id})`);
}

export function andFolderRow(kind: FolderRowKind, idExpr: string): string {
  return and(folderRowWhere(kind, idExpr));
}

/**
 * ` AND` both ends of the edge aliased `alias` (pages, by everything they
 * were built from) and the chunk it was read from pass the rules: an edge
 * restates both of its ends.
 */
export function andFolderLinkEnds(alias: string): string {
  assertSqlAlias(alias);
  return and(guarded((id) => `(memrain_folder_row_denied('page', ${alias}.source_slug, ${id})
      OR memrain_folder_row_denied('page', ${alias}.target_slug, ${id}) OR memrain_chunk_denied(${alias}.source_chunk_id, ${id}))`));
}

/**
 * ` AND NOT` a test built from code (never caller input) over the caller's
 * identity literal, for rows whose shape the builders above do not cover.
 */
export function andFolderTest(build: (identity: string) => string): string {
  return and(guarded(build));
}

/** ` AND` the page named by `slugExpr` passes the rules, by its place and everything it was built from. */
export function andFolderPage(slugExpr: string): string {
  return andFolderRow("page", slugExpr);
}

/**
 * Of these refs (page slugs or document ids), the ones the caller may not see
 * as `kind` rows: a page by its place and everything it was built from.
 */
export async function folderClosedRows(engine: Pick<Engine, "query">, kind: FolderRowKind, ids: readonly string[]): Promise<Set<string>> {
  const access = currentFolderAccess();
  const unique = [...new Set(ids.filter((s) => typeof s === "string" && s.length > 0))];
  if (access === null || unique.length === 0) return new Set();
  const r = await engine.query<{ id: string }>(
    // scope: operator-only folder test over ids the caller's read already returned
    `SELECT s.id FROM unnest($1::text[]) AS s(id)
      WHERE (SELECT memrain_folder_rules_active()) AND memrain_folder_row_denied($2, s.id, $3::text[])`,
    [unique, kind, [...access.identity]],
  );
  return new Set(r.rows.map((x) => x.id));
}

/** Of these page slugs, the ones closed to the caller by a folder rule. */
export function folderClosedPageSlugs(engine: Pick<Engine, "query">, slugs: readonly string[]): Promise<Set<string>> {
  return folderClosedRows(engine, "page", slugs);
}

/**
 * Of these addresses, the ones a folder rule closes to the caller by place
 * alone, whether or not a page is there: the write side's test, so refusing a
 * write says nothing about what exists. `sourceId` is where a new page would
 * land; a page already there is judged in its own source too.
 */
export async function folderClosedPlaces(engine: Pick<Engine, "query">, slugs: readonly string[], sourceId?: string): Promise<Set<string>> {
  const access = currentFolderAccess();
  if (access === null || slugs.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(
    // scope: operator-only folder test over the addresses the caller named; it returns those alone
    `SELECT s.slug FROM unnest($1::text[]) AS s(slug) LEFT JOIN pages p ON p.slug = s.slug
      WHERE (SELECT memrain_folder_rules_active())
        AND (memrain_slug_denied(COALESCE($2, p.source_id, 'default'), s.slug, $3::text[])
          OR (p.slug IS NOT NULL AND memrain_slug_denied(p.source_id, s.slug, $3::text[])))`,
    [[...slugs], sourceId ?? null, [...access.identity]],
  );
  return new Set(r.rows.map((x) => x.slug));
}

/** The refusal of a write to an address that is closed, or held by another source: the same words whether or not a page is there. */
export function closedPlaceError(slug: string): OperationError {
  return new OperationError(
    "permission_denied",
    `slug '${slug}' is not open to this credential`,
    "A folder rule may close it, or a page of another source may hold the name. Use another slug in a folder you can read, or ask the brain owner for access.",
  );
}

/** Of these document source paths in `source`, the ones closed to the caller. */
export async function folderClosedDocPaths(engine: Pick<Engine, "query">, paths: ReadonlyArray<{ source: string | null; path: string }>): Promise<Set<string>> {
  const access = currentFolderAccess();
  if (access === null || paths.length === 0) return new Set();
  const r = await engine.query<{ path: string }>(
    // scope: operator-only folder test over paths the caller's read already returned
    `SELECT x.path FROM unnest($1::text[], $2::text[]) AS x(src, path)
      WHERE (SELECT memrain_folder_rules_active()) AND memrain_doc_denied(x.src, x.path, $3::text[])`,
    [paths.map((p) => p.source ?? "default"), paths.map((p) => p.path), [...access.identity]],
  );
  return new Set(r.rows.map((x) => x.path));
}

/**
 * What the query cache key adds for a restricted caller: the rule revision
 * and the caller's identity, so an answer computed under other rules or for
 * another reader is never served. "" with no folder access.
 */
export function folderCacheKeyPart(): string {
  const access = currentFolderAccess();
  if (access === null) return "";
  const who = createHash("sha256").update(JSON.stringify(access.identity)).digest("hex").slice(0, 16);
  return `|folder:${access.revision}:${who}`;
}

/** True while the request reads under folder rules. */
export function folderRestricted(): boolean {
  return currentFolderAccess() !== null;
}
