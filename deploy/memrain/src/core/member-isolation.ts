/**
 * Private member data on a team brain.
 *
 * A brain is a team brain while it serves several people (two or more enabled
 * members, or config `access.serves = several`; core/caller-access.ts).
 * On a team brain every member's personal source is that
 * member's alone: it is taken out of every other caller's read set, the
 * owner's credential, an unbound key, the public ingress, the admin panel and
 * the member app included. So is every source the member holds for its own
 * connectors (core/member-sources.ts). A source a handover transferred to a
 * member counts as that member's. The owner's own brain (`default`) is not a
 * member source: who reads it stays the groups' business (core/groups.ts).
 *
 * What was derived from a member's source and stored elsewhere (a fact on a
 * shared person page, a timeline row, a take, a concept page) follows its
 * lineage: its origins are in derived_origins (migration 181), and the read
 * paths hide a row with an origin outside the caller's read set through
 * `memrain_origin_unreadable` (migration 198). An origin whose source no
 * longer exists is outside every read set, so its rows stay hidden (fail
 * closed); a transferred source still exists and is its recipient's.
 *
 * A page or take written from something a caller bound to no member could not
 * read (a private fact, a take of another holder than "world", a diary page)
 * also carries a private origin (privateOrigin), stored with it and copied to
 * whatever is derived from it. It names no source, so it closes the row to
 * everybody but the owner, and for a private fact the member whose own source
 * holds it, whatever later happens to the input. A row read out of a page (a
 * fact, a timeline row, a take) is closed while that page is.
 *
 * A remote member reads the `private` facts of its own personal source and of
 * its connector sources, and of no other. `access.owner_reads_members = 1`
 * (set only by the local CLI; the admin panel may only clear it) lets the
 * owner's credentials and the admin panel read every member's personal source
 * and its private facts; while it
 * is on, every member's whoami and /app say so. The operator CLI on the brain host reads everything, always.
 *
 * On a brain that is not a team brain none of this applies: no read set
 * changes and no predicate is added to any statement.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Engine } from "./engine/interface.ts";
import type { DerivedRowKind } from "./owner-only.ts";
import { andFolderLinkEnds, andFolderRow, folderClosedPageSlugs, folderClosedPlaces, type FolderAccess } from "./folder-access.ts";
import { assertSqlAlias } from "./quarantine.ts";
import { OperationError } from "./operation-error.ts";

export const OWNER_READS_MEMBERS_KEY = "access.owner_reads_members";

/** The owner's own brain: never a member's private source (core/groups.ts OWNER_SOURCE_ID). */
export const OWNER_BRAIN_SOURCE = "default";

export const OWNER_READS_MEMBERS_NOTE =
  "The brain owner's credentials and the admin panel read every member's personal source on this brain, this " +
  "connection's member included, with its private facts. The brain operator set this (config access.owner_reads_members).";

/** Who holds which private source on a team brain. */
export interface MemberSources {
  /** The brain is a team brain (serves several people). */
  team: boolean;
  /** Private source id → the one member it belongs to. */
  holders: ReadonlyMap<string, string>;
  /** Member id → its personal source. */
  personal: ReadonlyMap<string, string>;
  /**
   * Member id → the sources whose private facts it reads: its personal source,
   * then its connector sources. Not a transferred source: a handover gives its
   * recipient the source, not the leaver's private facts.
   */
  own: ReadonlyMap<string, readonly string[]>;
  ownerReadsMembers: boolean;
  /** Every derived row's origin is recorded (provenance backfill applied, or nothing to record). */
  provenanceRecorded: boolean;
}

/** Set by `memrain sources provenance --apply` (core/owner-only.ts PROVENANCE_BACKFILLED_KEY). */
const PROVENANCE_BACKFILLED = "access.provenance_backfilled_at";
/** Set when a brain became a team brain with no derived row left to record. */
export const PROVENANCE_COMPLETE_KEY = "access.provenance_complete_at";

/** How one caller reads on a team brain. */
export interface MemberIsolation {
  /** Sources this caller never reads: the other members' private sources. */
  closed: readonly string[];
  /** A remote member's own sources (MemberSources.own): the sources whose private facts it reads (empty for the owner and unbound callers). */
  ownSources: readonly string[];
  /** Every source the caller may read; a derived row with an origin outside it is hidden. */
  readSet: readonly string[];
  /** The caller reads as the owner (its credential or the admin panel). */
  owner?: boolean;
  /** On a one-person brain: the caller is that person's own tool, so rows with a private origin stay open to it. */
  onePerson?: boolean;
  /**
   * Older derived rows may have no recorded origin yet: a derived row with none
   * is hidden (fail closed) until `memrain sources provenance --apply` ran.
   */
  unrecorded?: boolean;
}

async function ownerReadsMembersValue(engine: Pick<Engine, "query">): Promise<boolean> {
  const r = await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [OWNER_READS_MEMBERS_KEY]);
  return r.rows[0]?.value?.trim() === "1";
}

/** Is the owner opt-in on? Unset, anything but '1', or unreadable is off. */
export async function ownerReadsMembersOn(engine: Pick<Engine, "query">): Promise<boolean> {
  try {
    return await ownerReadsMembersValue(engine);
  } catch {
    return false;
  }
}

/** Turns the owner opt-in on or off. Only the local CLI turns it on; the admin panel may only turn it off. */
export async function setOwnerReadsMembers(engine: Pick<Engine, "query">, on: boolean): Promise<boolean> {
  if (on) {
    await engine.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, '1', now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [OWNER_READS_MEMBERS_KEY],
    );
  } else {
    await engine.query(`DELETE FROM config WHERE key = $1`, [OWNER_READS_MEMBERS_KEY]);
  }
  return ownerReadsMembersValue(engine);
}

/**
 * The database's own rule, which since migration 208 also counts a member
 * holding a connector source: the brain stays a team brain while one does,
 * however many members are left enabled.
 */
async function servesSeveralInDb(engine: Pick<Engine, "query">): Promise<boolean> {
  const r = await engine.query<{ several: boolean }>(`SELECT memrain_brain_serves_several() AS several`);
  return r.rows[0]?.several === true;
}

interface HeldRow { member_id: string; source_id: string; kind: string }

/**
 * The brain's member sources. `servesSeveral` is the caller's already-read
 * policy (core/caller-access.ts); a brain it calls personal is a team brain
 * still while a member holds a connector source.
 */
export async function readMemberSources(engine: Pick<Engine, "query">, servesSeveral: boolean): Promise<MemberSources> {
  const team = servesSeveral || (await servesSeveralInDb(engine));
  if (!team) return { team: false, holders: new Map(), personal: new Map(), own: new Map(), ownerReadsMembers: false, provenanceRecorded: true };
  // A transfer comes after the personal sources, so it decides who holds a source a member still names. A connector
  // source comes last: a source that is somehow also someone's personal source stays its connector holder's alone.
  // One statement per request: who holds what, whether provenance is recorded, and the owner opt-in.
  const r = await engine.query<{ held: HeldRow[] | string | null; recorded: boolean; owner_reads: string | null }>(
    // scope: operator-only reads which member holds which source, never content
    `SELECT COALESCE((SELECT json_agg(json_build_object('member_id', member_id, 'source_id', source_id, 'kind', kind)
                                      ORDER BY (kind = 'connector'), (kind = 'transfer'), member_id, source_id)
                        FROM (SELECT id AS member_id, personal_source_id AS source_id, 'personal' AS kind
                                FROM members WHERE personal_source_id IS NOT NULL
                              UNION ALL
                              SELECT member_id, source_id, 'connector' FROM member_sources
                              UNION ALL
                              SELECT recipient_member_id, personal_source_id, 'transfer'
                                FROM member_handovers WHERE policy = 'transfer' AND state = 'applied') held), '[]'::json) AS held,
            EXISTS (SELECT 1 FROM config WHERE key = ANY($1::text[])) AS recorded,
            (SELECT value FROM config WHERE key = $2) AS owner_reads`,
    [[PROVENANCE_BACKFILLED, PROVENANCE_COMPLETE_KEY], OWNER_READS_MEMBERS_KEY],
  );
  const row = r.rows[0];
  const held: HeldRow[] = typeof row?.held === "string" ? JSON.parse(row.held) as HeldRow[] : row?.held ?? [];
  const holders = new Map<string, string>();
  const personal = new Map<string, string>();
  // The members naming each source as their personal one, so a later row takes it from them without a scan.
  const personalOf = new Map<string, string[]>();
  const connector: Array<{ member_id: string; source_id: string }> = [];
  for (const row of held) {
    if (row.source_id === OWNER_BRAIN_SOURCE) continue;
    holders.set(row.source_id, row.member_id);
    if (row.kind === "personal") {
      personal.set(row.member_id, row.source_id);
      personalOf.set(row.source_id, [...(personalOf.get(row.source_id) ?? []), row.member_id]);
      continue;
    }
    if (row.kind === "connector") connector.push(row);
    for (const member of personalOf.get(row.source_id) ?? []) {
      if (member !== row.member_id && personal.get(member) === row.source_id) personal.delete(member);
    }
  }
  const own = new Map<string, string[]>([...personal].map(([member, src]) => [member, [src]]));
  for (const row of connector) {
    if (holders.get(row.source_id) !== row.member_id) continue;
    const list = own.get(row.member_id);
    if (list === undefined) own.set(row.member_id, [row.source_id]);
    else if (!list.includes(row.source_id)) list.push(row.source_id);
  }
  return { team, holders, personal, own, ownerReadsMembers: row?.owner_reads?.trim() === "1", provenanceRecorded: row?.recorded === true };
}

/**
 * The isolation of one caller, or null when nothing narrows it (not a team
 * brain). `member` is the member the caller reads as (null for an unbound key
 * or the public ingress); `owner` marks the owner's credential and the admin
 * panel, which the opt-in widens. `granted` is the read set before this rule
 * (undefined: every source).
 */
export function isolationFor(
  ms: MemberSources,
  caller: { member: string | null; owner: boolean },
  granted: readonly string[] | undefined,
  allSources: readonly string[],
): MemberIsolation | null {
  if (!ms.team) return null;
  const widened = caller.owner && ms.ownerReadsMembers;
  const closed = widened ? [] : [...ms.holders].filter(([, holder]) => holder !== caller.member).map(([src]) => src).sort();
  const shut = new Set(closed);
  const readSet = [...new Set(granted ?? allSources)].filter((s) => !shut.has(s)).sort();
  // The owner reads private facts already; only a member's world floor is widened by its own sources.
  const ownSources = caller.member === null || caller.owner ? [] : ms.own.get(caller.member) ?? [];
  return { closed, ownSources, readSet, owner: caller.owner, unrecorded: !ms.provenanceRecorded };
}

/** The read set without the closed sources. Undefined stays undefined only when nothing is closed. */
export function narrowMemberScope(
  scope: string[] | undefined,
  isolation: MemberIsolation | null,
  allSources: readonly string[],
): string[] | undefined {
  if (isolation === null) return scope;
  if (scope === undefined && isolation.closed.length === 0) return scope;
  const shut = new Set(isolation.closed);
  return (scope ?? [...allSources]).filter((s) => !shut.has(s));
}

// One holder per request (dispatch, a member app request, an admin route): the
// isolation and the folder access (core/folder-access.ts) are set once the
// caller is known, and the SQL builders read them.
const scope = new AsyncLocalStorage<{ current: MemberIsolation | null; folder: FolderAccess | null; write: MemberWriteFence | null }>();

/** Runs `fn` with a fresh, empty holder; nested calls get their own. */
export function withIsolationScope<T>(fn: () => T): T {
  return scope.run({ current: null, folder: null, write: null }, fn);
}

/** Runs `fn` reading as `isolation`, under `folder` (null: no folder rule restricts it). The write fence carries over. */
export function runWithIsolation<T>(isolation: MemberIsolation | null, folder: FolderAccess | null, fn: () => T): T {
  return scope.run({ current: isolation, folder, write: scope.getStore()?.write ?? null }, fn);
}

/**
 * What a remote caller may write on a team brain: a page in a member's private
 * source (MemberSources.holders, disabled members included) only when it is
 * bound to that member. A caller that names a write source is fenced by it
 * already; this also holds one that names none (an unbound key, the owner's
 * unscoped key, the public bearer), which would otherwise write unscoped.
 */
export interface MemberWriteFence {
  /** The member the caller is bound to; null for an unbound key or the public ingress. */
  member: string | null;
  holders: ReadonlyMap<string, string>;
}

/** Sets the write fence of the request in progress (inside withIsolationScope). */
export function setWriteFence(fence: MemberWriteFence | null): void {
  const holder = scope.getStore();
  if (holder) holder.write = fence;
}

export function currentWriteFence(): MemberWriteFence | null {
  return scope.getStore()?.write ?? null;
}

/** Refuses a write to `slug`, stored in `sourceId`, that the fence does not allow; nothing happens without one. */
export function assertMemberWritable(fence: MemberWriteFence | null, slug: string, sourceId: string | undefined): void {
  if (fence === null || sourceId === undefined) return;
  const holder = fence.holders.get(sourceId);
  if (holder === undefined || holder === fence.member) return;
  throw new OperationError(
    "permission_denied",
    `page '${slug}' is owned by another source`,
    "Use a slug within your own source, or request access.",
  );
}

/** Sets the isolation of the request in progress (inside withIsolationScope). */
export function setIsolation(isolation: MemberIsolation | null): void {
  const holder = scope.getStore();
  if (holder) holder.current = isolation;
}

/** Sets the folder access of the request in progress (inside withIsolationScope). */
export function setFolderAccess(folder: FolderAccess | null): void {
  const holder = scope.getStore();
  if (holder) holder.folder = folder;
}

export function currentIsolation(): MemberIsolation | null {
  return scope.getStore()?.current ?? null;
}

export function currentFolderAccess(): FolderAccess | null {
  return scope.getStore()?.folder ?? null;
}

export function sourceIdsLiteral(ids: readonly string[]): string {
  return sourceArrayLiteral(ids);
}

/** A SQL string literal (standard_conforming_strings: only the quote is special). */
function sourceLiteral(id: string): string {
  return `'${id.replaceAll("'", "''")}'`;
}

function sourceArrayLiteral(ids: readonly string[]): string {
  return `ARRAY[${ids.map(sourceLiteral).join(", ")}]::text[]`;
}

/**
 * ` AND NOT (lineage outside the read set)` for one derived row, and ` AND`
 * it passes the folder rules of everything it came from
 * (core/folder-access.ts); "" when neither applies (the statement is then
 * unchanged). `idExpr` is an `alias.column` literal from code, never caller
 * input.
 */
export function andMemberLineage(kind: DerivedRowKind, idExpr: string): string {
  const folder = andFolderRow(kind, idExpr);
  const iso = currentIsolation();
  if (iso === null) return folder;
  for (const part of idExpr.split(".")) assertSqlAlias(part);
  return ` AND NOT memrain_origin_unreadable('${kind}', (${idExpr})::text, ${sourceArrayLiteral(originReadSet(iso))})${closedPageRowSql(iso, kind, idExpr)}${unrecordedSql(iso, kind, `(${idExpr})::text`)}${folder}`;
}

/** The start of every private origin; registerSource refuses a source id that has it. */
const PRIVATE_ORIGIN = "private:";

/** The origin of a row built from the private facts of `source`; of a restricted take or a diary page, with none. */
export function privateOrigin(source = ""): string {
  return `${PRIVATE_ORIGIN}${source}`;
}

/** Every origin the caller may read: its sources, and the private origins open to it. */
function originReadSet(iso: MemberIsolation): string[] {
  const own = iso.owner === true || iso.onePerson === true ? ["", ...iso.readSet] : iso.ownSources;
  return [...iso.readSet, ...own.map((s) => privateOrigin(s))];
}

/** The slugs of the pages the rows of `kind` matching `where` (over the alias `drow`) were read out of; null for a kind that records none. */
export function rowPagesSql(kind: DerivedRowKind, where: string): string | null {
  // scope: upstream names the pages behind rows the caller's scoped read already selected
  if (kind === "fact") return `SELECT x.slug FROM entity_facts drow CROSS JOIN LATERAL (SELECT memrain_ref_pages(drow.source_slug)
      UNION ALL SELECT memrain_ref_pages(drow.source_markdown_slug) UNION ALL SELECT memrain_chunk_pages(drow.source_chunk_id)) AS x(slug) WHERE ${where}`;
  // scope: upstream names the pages behind rows the caller's scoped read already selected
  if (kind === "timeline") return `SELECT x.slug FROM timeline_events drow CROSS JOIN LATERAL (SELECT memrain_ref_pages(drow.event_slug)
      UNION ALL SELECT memrain_chunk_pages(drow.source_chunk_id)) AS x(slug) WHERE ${where}`;
  // scope: upstream names the pages behind rows the caller's scoped read already selected
  if (kind === "take") return `SELECT x.slug FROM synth_takes drow CROSS JOIN LATERAL memrain_ref_pages(drow.source_ref) AS x(slug) WHERE ${where}`;
  return null;
}

/**
 * ` AND` no page the row was read out of is closed to the caller: the row
 * holds that page's text. Whether any page is closed to it is asked once per
 * statement, so a brain with none pays nothing per row.
 */
function closedPageRowSql(iso: MemberIsolation, kind: DerivedRowKind, idExpr: string): string {
  const pages = rowPagesSql(kind, `drow.id = ${idExpr}`);
  if (pages === null) return "";
  const set = sourceArrayLiteral(originReadSet(iso));
  return ` AND NOT ((SELECT EXISTS (SELECT 1 FROM derived_origins dany WHERE dany.row_kind = 'page' AND NOT (dany.origin_source_id = ANY(${set}))))
      AND EXISTS (SELECT 1 FROM (${pages}) AS dpage(slug) WHERE memrain_origin_unreadable('page', dpage.slug, ${set})))`;
}

/**
 * While older origins are unrecorded on a team brain, a derived row with no
 * recorded origin is hidden: facts, timeline rows, takes and atoms, and the
 * concept pages built from atoms. "" once provenance is recorded.
 */
function unrecordedSql(iso: MemberIsolation, kind: DerivedRowKind, idText: string): string {
  if (iso.unrecorded !== true) return "";
  const recorded = `EXISTS (SELECT 1 FROM derived_origins u WHERE u.row_kind = '${kind}' AND u.row_id = ${idText})`;
  return kind === "page" ? ` AND (${idText} NOT LIKE 'concepts/%' OR ${recorded})` : ` AND ${recorded}`;
}

/**
 * ` AND` neither end of the edge aliased `alias` lies on a closed source or on
 * a page derived from a source the caller cannot read; "" with no isolation.
 */
export function andMemberLinkEnds(alias: string): string {
  assertSqlAlias(alias);
  const folder = andFolderLinkEnds(alias);
  const iso = currentIsolation();
  if (iso === null) return folder;
  const closed = iso.closed.length === 0 ? "" : `mp.source_id = ANY(${sourceArrayLiteral(iso.closed)}) OR `;
  // scope: upstream a fence over the ends of edges the caller's scoped read already selected
  return ` AND NOT EXISTS (SELECT 1 FROM pages mp WHERE mp.slug IN (${alias}.source_slug, ${alias}.target_slug)
      AND (${closed}memrain_origin_unreadable('page', mp.slug, ${sourceArrayLiteral(originReadSet(iso))})))${folder}`;
}

/** The same test as a WHERE term, or null when no isolation applies. */
export function memberLineageWhere(kind: DerivedRowKind, idExpr: string): string | null {
  const and = andMemberLineage(kind, idExpr);
  return and === "" ? null : and.slice(" AND ".length);
}

/**
 * The world-visibility test of a remote fact read: on a team brain a member
 * also reads the private facts of its own sources.
 */
export function worldOrOwnSql(alias?: string): string {
  if (alias !== undefined) assertSqlAlias(alias);
  const col = (c: string) => (alias === undefined ? c : `${alias}.${c}`);
  const own = currentIsolation()?.ownSources ?? [];
  if (own.length === 0) return `${col("visibility")} = 'world'`;
  const mine = own.length === 1 ? `= ${sourceLiteral(own[0]!)}` : `= ANY(${sourceArrayLiteral(own)})`;
  return `(${col("visibility")} = 'world' OR ${col("source_id")} ${mine})`;
}

/** Of these page slugs, the ones the caller may not see because of where they were derived from, or by a folder rule. */
export async function lineageClosedPageSlugs(engine: Pick<Engine, "query">, slugs: readonly string[]): Promise<Set<string>> {
  const folder = await folderClosedPageSlugs(engine, slugs);
  const iso = currentIsolation();
  const unique = [...new Set(slugs.filter((s) => typeof s === "string" && s.length > 0))];
  if (iso === null || unique.length === 0) return folder;
  const r = await engine.query<{ slug: string }>(
    // scope: operator-only lineage test over slugs the caller's read already returned
    `SELECT s.slug FROM unnest($1::text[]) AS s(slug)
      WHERE memrain_origin_unreadable('page', s.slug, $2::text[])${iso.unrecorded === true ? ` OR NOT (TRUE${unrecordedSql(iso, "page", "s.slug")})` : ""}`,
    [unique, originReadSet(iso)],
  );
  return new Set([...folder, ...r.rows.map((x) => x.slug)]);
}

/**
 * Of these addresses, the ones the caller may not write to: closed by place
 * (page or not), or holding a page the caller may not see or that sits in
 * another member's source (MemberWriteFence). A closed page answers a write as
 * a missing one does.
 */
export async function closedWriteSlugs(engine: Pick<Engine, "query">, slugs: readonly string[], sourceId?: string): Promise<Set<string>> {
  return new Set([
    ...await folderClosedPlaces(engine, slugs, sourceId), ...await lineageClosedPageSlugs(engine, slugs), ...await foreignMemberPages(engine, slugs),
  ]);
}

/** Of these page slugs, the ones in a private source of a member the caller is not bound to. */
async function foreignMemberPages(engine: Pick<Engine, "query">, slugs: readonly string[]): Promise<string[]> {
  const fence = currentWriteFence();
  if (fence === null || slugs.length === 0) return [];
  const foreign = [...fence.holders].filter(([, holder]) => holder !== fence.member).map(([source]) => source);
  // scope: upstream the member write fence reads only which of the named pages sit in a member source
  const r = await engine.query<{ slug: string }>(`SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND source_id = ANY($2::text[])`, [[...slugs], foreign]);
  return r.rows.map((x) => x.slug);
}

/** Whether what this caller may see or write is narrowed; the operator's own runs are not. */
export function writerRestricted(): boolean {
  return currentFolderAccess() !== null || currentIsolation() !== null || currentWriteFence() !== null;
}

/** What whoami and /app add for a member while the owner opt-in is on. */
export function ownerReadsMembersNotice(ms: MemberSources | null): { owner_reads_members?: true; owner_reads_members_note?: string } {
  return ms?.team === true && ms.ownerReadsMembers ? { owner_reads_members: true, owner_reads_members_note: OWNER_READS_MEMBERS_NOTE } : {};
}

/**
 * Refuses to let a brain become a team brain while derived rows have no
 * recorded origin: lineage could not keep one member's data from another.
 * With nothing to record it notes so (PROVENANCE_COMPLETE_KEY) and allows it.
 */
export async function assertProvenanceForTeam(engine: Parameters<typeof import("./owner-only.ts").provenanceBackfill>[0]): Promise<void> {
  const r = await engine.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM config WHERE key = ANY($1::text[])) AS ok`, [[PROVENANCE_BACKFILLED, PROVENANCE_COMPLETE_KEY]]);
  if (r.rows[0]?.ok === true) return;
  const { provenanceBackfill } = await import("./owner-only.ts");
  const dry = await provenanceBackfill(engine, { apply: false });
  const missing = Object.values(dry.kinds).reduce((n, k) => n + k.missing, 0);
  if (missing > 0) {
    throw new ProvenanceRequiredError(
      `this brain would serve several people, but ${missing} derived row(s) have no recorded origin, so one member's data ` +
        "could reach another. Run memrain sources provenance (dry run), then memrain sources provenance --apply, and try again",
    );
  }
  await engine.query(
    `INSERT INTO config (key, value, updated_at) VALUES ($1, now()::text, now()) ON CONFLICT (key) DO NOTHING`,
    [PROVENANCE_COMPLETE_KEY],
  );
}

export class ProvenanceRequiredError extends Error {
  readonly code = "provenance_required";
  constructor(message: string) {
    super(message);
    this.name = "ProvenanceRequiredError";
  }
}

/** Every member's private source on a team brain, for background work that must not mix them into shared output. */
export async function memberPrivateSources(engine: Pick<Engine, "query">): Promise<string[]> {
  const r = await engine.query<{ several: boolean }>(`SELECT memrain_brain_serves_several() AS several`);
  const ms = await readMemberSources(engine, r.rows[0]?.several === true);
  return [...ms.holders.keys()].sort();
}
