/**
 * What a credential reads under the collections model (migration 218): the
 * one rule, used by the token verifier, the batched readership and the
 * collection writers' previews.
 *
 *   ceiling(member) = owner or unbound → every collection but other members' personal ones
 *                                        (those too while access.owner_reads_members is on)
 *                     member M         → M's personal collection ∪ collections granted to M's groups
 *   scope(cred)     = (all_open ? every open collection : ∅) ∪ collections granted to cred
 *   reads(cred)     = sources placed in scope(cred) ∩ ceiling(member(cred))
 *
 * Groups raise only the ceiling: a credential still needs its own scope to read
 * a collection. A credential with no credential_scopes row reads nothing here,
 * whatever it is granted.
 * Owner-only, member isolation, transcript and folder rules still run after
 * this, unchanged.
 *
 * The rule exists twice on purpose: `collectionReadSet` over rows already read
 * (previews, readership, tests) and `readCredentialCollections`, one indexed
 * statement for the verifier's hot path. A test holds the two equal.
 *
 * The verifier caches a credential's read set against access_state.revision,
 * which every access-relevant write moves in its own transaction (the 218
 * triggers), and which the verifier reads in the same statement as the token
 * row. A hit therefore never outlives the change it depends on, and each
 * process (server, workers) can keep its own cache.
 */
import type { Engine } from "./engine/interface.ts";
import { NO_SOURCE_SENTINEL } from "./auth-info.ts";
import type { ScopeMode, ScopedCredential, Visibility } from "./collections.ts";

export interface CollectionRows {
  collections: ReadonlyMap<string, { visibility: Visibility; personal: string | null }>;
  /** source → collection, placed sources only */
  placement: ReadonlyMap<string, string>;
  /** `grantKey(collection, grantee)` */
  grants: ReadonlySet<string>;
  /** `${kind}:${id}` → mode */
  scopes: ReadonlyMap<string, ScopeMode>;
  memberGroups: ReadonlyMap<string, readonly string[]>;
  owner: string | null;
  ownerReadsMembers: boolean;
}

/** A credential and the member it reads as (null: unbound, which reads as the owner). */
export interface CredentialAsMember extends ScopedCredential {
  member: string | null;
}

export const grantKey = (collection: string, g: { kind: string; id: string }): string => `${collection}\0${g.kind}\0${g.id}`;

export function collectionCeiling(rows: CollectionRows, member: string | null): Set<string> {
  const out = new Set<string>();
  const asOwner = member === null || member === rows.owner;
  const groups = member === null ? [] : rows.memberGroups.get(member) ?? [];
  // A group never carries a personal collection (the 218 guard refuses the grant); a forged row is ignored here too.
  for (const [id, c] of rows.collections) {
    if (asOwner) {
      if (c.personal === null || c.personal === member || rows.ownerReadsMembers) out.add(id);
    } else if (c.personal === member || (c.personal === null && groups.some((g) => rows.grants.has(grantKey(id, { kind: "group", id: g }))))) {
      out.add(id);
    }
  }
  return out;
}

export function collectionSources(rows: CollectionRows, collections: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const [src, c] of rows.placement) if (collections.has(c)) out.push(src);
  return out.sort();
}

/** The sources `cred` reads through collections, sorted. */
export function collectionReadSet(rows: CollectionRows, cred: CredentialAsMember): string[] {
  const mode = rows.scopes.get(`${cred.kind}:${cred.id}`);
  if (mode === undefined) return [];
  const allOpen = mode === "all_open";
  const cap = collectionCeiling(rows, cred.member);
  const scope = new Set<string>();
  for (const [id, c] of rows.collections) {
    if (!cap.has(id)) continue;
    if ((allOpen && c.visibility === "open") || rows.grants.has(grantKey(id, cred))) scope.add(id);
  }
  return collectionSources(rows, scope);
}

/**
 * The grant a scoped credential reads with in collections mode: exactly `reads`,
 * never its write source on its own (an empty set reads nothing).
 */
export function withCollectionReads<G extends { allowedSources?: string[] }>(grant: G, reads: readonly string[]): G & { collectionScoped: true } {
  return { ...grant, allowedSources: reads.length > 0 ? [...reads] : [NO_SOURCE_SENTINEL], collectionScoped: true };
}

/** `model:revision` as the verifier reads it with the token row; null when absent or unreadable. */
export function parseAccessState(raw: unknown): { model: "legacy" | "collections"; revision: number } | null {
  if (typeof raw !== "string") return null;
  const m = /^(legacy|collections):(\d+)$/.exec(raw);
  return m ? { model: m[1] as "legacy" | "collections", revision: Number(m[2]) } : null;
}

/** The SQL expression the verifier selects next to a token row. */
export const ACCESS_STATE_COLUMN = `(SELECT model || ':' || revision FROM access_state WHERE id = 1) AS access_state`;

/**
 * Member `$1`'s groups and the sources it reads through them: each source in a
 * (non-personal) collection granted to one of its groups, as
 * `group_id, display_name, source_id`. The caller adds its own `AND` and `ORDER BY`.
 */
export const GROUP_COLLECTION_SOURCES_SQL = `SELECT gm.group_id, g.display_name, s.id AS source_id
       FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
       JOIN collection_grants cg ON cg.grantee_kind = 'group' AND cg.grantee_id = gm.group_id
       JOIN collections c ON c.id = cg.collection_id AND c.personal_member_id IS NULL
       JOIN sources s ON s.collection_id = cg.collection_id
      WHERE gm.member_id = $1`;

// ---------------------------------------------------------------------------
// The hot path: one statement per credential
// ---------------------------------------------------------------------------

const CREDENTIAL_READS_SQL = `
WITH who AS (
  SELECT $3::text AS member,
         ($3::text IS NULL OR $3::text IS NOT DISTINCT FROM
            (SELECT NULLIF(btrim(value), '') FROM config WHERE key = 'access.owner_member')) AS as_owner,
         COALESCE((SELECT btrim(value) = '1' FROM config WHERE key = 'access.owner_reads_members'), false) AS owner_reads),
ceil AS (
  SELECT c.id FROM collections c, who
   WHERE CASE WHEN who.as_owner THEN c.personal_member_id IS NULL OR c.personal_member_id = who.member OR who.owner_reads
              ELSE c.personal_member_id = who.member END
  UNION
  SELECT c.id FROM who
    JOIN group_members gm ON gm.member_id = who.member
    JOIN collection_grants g ON g.grantee_kind = 'group' AND g.grantee_id = gm.group_id
    JOIN collections c ON c.id = g.collection_id AND c.personal_member_id IS NULL
   WHERE NOT who.as_owner),
scope AS (
  SELECT c.id FROM collections c
   WHERE c.visibility = 'open'
     AND EXISTS (SELECT 1 FROM credential_scopes cs
                  WHERE cs.credential_kind = $1 AND cs.credential_id = $2 AND cs.mode = 'all_open')
  UNION
  SELECT g.collection_id FROM collection_grants g
   WHERE g.grantee_kind = $1 AND g.grantee_id = $2
     AND EXISTS (SELECT 1 FROM credential_scopes cs WHERE cs.credential_kind = $1 AND cs.credential_id = $2))
SELECT (SELECT revision::text FROM access_state WHERE id = 1) AS revision,
       ARRAY(SELECT s.id FROM sources s
              WHERE s.collection_id IN (SELECT id FROM scope) AND s.collection_id IN (SELECT id FROM ceil)) AS reads`;

// scope: upstream the sources one member's own app session and chat may read, ids only
const MEMBER_APP_SQL = `
WITH app AS (
  SELECT c.id FROM collections c WHERE c.personal_member_id = $1::text
  UNION
  SELECT c.id FROM group_members gm
    JOIN collection_grants g ON g.grantee_kind = 'group' AND g.grantee_id = gm.group_id
    JOIN collections c ON c.id = g.collection_id AND c.personal_member_id IS NULL
   WHERE gm.member_id = $1::text),
own AS (
  SELECT m.personal_source_id AS id FROM members m
   WHERE m.id = $1::text AND m.personal_source_id IS NOT NULL
  UNION
  SELECT ms.source_id FROM member_sources ms WHERE ms.member_id = $1::text)
SELECT ARRAY(SELECT s.id FROM sources s WHERE s.collection_id IN (SELECT id FROM app)
             UNION
             SELECT o.id FROM own o
              WHERE $1::text IS NOT DISTINCT FROM (SELECT NULLIF(btrim(value), '') FROM config WHERE key = 'access.owner_member')) AS reads`;

/**
 * The collections member `member`'s own /app session and member chat read in
 * collections mode (I9): its personal collection and the collections granted
 * to its groups. The owner member's too: the owner's wider reach belongs to its
 * credentials and the admin panel, never to an app session (which an invite
 * link alone can open). Pure.
 */
export function memberAppCollections(rows: CollectionRows, member: string): Set<string> {
  const groups = rows.memberGroups.get(member) ?? [];
  const out = new Set<string>();
  for (const [id, c] of rows.collections) {
    if (c.personal === member || (c.personal === null && groups.some((g) => rows.grants.has(grantKey(id, { kind: "group", id: g }))))) out.add(id);
  }
  return out;
}

/**
 * What member `member`'s app session and chat read, from one statement: the
 * sources of `memberAppCollections`, and for the owner member also its own
 * personal and connector sources, which no personal collection holds (the
 * owner holds nothing as a member) and which it read before the switch.
 */
export async function memberAppSources(engine: Pick<Engine, "query">, member: string): Promise<string[]> {
  const r = await engine.query<{ reads: string[] | null }>(
    // scope: upstream the sources one member's own session may read, ids only
    MEMBER_APP_SQL,
    [member],
  );
  return [...(r.rows[0]?.reads ?? [])].sort();
}

/** `cred`'s read set and the revision it is valid for, from one snapshot. */
export async function readCredentialCollections(
  engine: Pick<Engine, "query">,
  cred: CredentialAsMember,
): Promise<{ revision: number; reads: string[] }> {
  const r = await engine.query<{ revision: string | null; reads: string[] | null }>(
    // scope: upstream the verifier resolves the read set of the credential being verified
    CREDENTIAL_READS_SQL,
    [cred.kind, cred.id, cred.member],
  );
  const row = r.rows[0];
  if (!row?.revision) throw new Error("access_state has no row");
  return { revision: Number(row.revision), reads: [...(row.reads ?? [])].sort() };
}

// ---------------------------------------------------------------------------
// Batched callers: every row the rule reads, as one JSON value
// ---------------------------------------------------------------------------

/** One JSON value with everything `collectionReadSet` needs, for embedding in a caller's single statement. */
export const COLLECTION_ROWS_JSON = `json_build_object(
  'state', (SELECT model || ':' || revision FROM access_state WHERE id = 1),
  'collections', COALESCE((SELECT json_agg(json_build_object('id', id, 'visibility', visibility, 'personal', personal_member_id)) FROM collections), '[]'::json),
  'placement', COALESCE((SELECT json_agg(json_build_object('s', id, 'c', collection_id)) FROM sources WHERE collection_id IS NOT NULL), '[]'::json),
  'grants', COALESCE((SELECT json_agg(json_build_object('c', collection_id, 'k', grantee_kind, 'g', grantee_id)) FROM collection_grants), '[]'::json),
  'scopes', COALESCE((SELECT json_agg(json_build_object('k', credential_kind, 'g', credential_id, 'm', mode)) FROM credential_scopes), '[]'::json),
  'groups', COALESCE((SELECT json_agg(json_build_object('m', member_id, 'g', group_id)) FROM group_members), '[]'::json),
  'owner', (SELECT NULLIF(btrim(value), '') FROM config WHERE key = 'access.owner_member'),
  'owner_reads', COALESCE((SELECT btrim(value) = '1' FROM config WHERE key = 'access.owner_reads_members'), false))`;

interface RawCollectionRows {
  state: string | null;
  collections: Array<{ id: string; visibility: Visibility; personal: string | null }>;
  placement: Array<{ s: string; c: string }>;
  grants: Array<{ c: string; k: string; g: string }>;
  scopes: Array<{ k: string; g: string; m: ScopeMode }>;
  groups: Array<{ m: string; g: string }>;
  owner: string | null;
  owner_reads: boolean;
}

export function collectionRowsFrom(raw: unknown): CollectionRows & { state: ReturnType<typeof parseAccessState> } {
  const r = (typeof raw === "string" ? JSON.parse(raw) : raw) as RawCollectionRows;
  const memberGroups = new Map<string, string[]>();
  for (const g of r.groups) memberGroups.set(g.m, [...(memberGroups.get(g.m) ?? []), g.g]);
  return {
    state: parseAccessState(r.state),
    collections: new Map(r.collections.map((c) => [c.id, { visibility: c.visibility, personal: c.personal }])),
    placement: new Map(r.placement.map((p) => [p.s, p.c])),
    grants: new Set(r.grants.map((g) => grantKey(g.c, { kind: g.k, id: g.g }))),
    scopes: new Map(r.scopes.map((s) => [`${s.k}:${s.g}`, s.m])),
    memberGroups,
    owner: r.owner,
    ownerReadsMembers: r.owner_reads === true,
  };
}

export async function readCollectionRows(engine: Pick<Engine, "query">): Promise<ReturnType<typeof collectionRowsFrom>> {
  const r = await engine.query<{ rows: unknown }>(
    // scope: operator-only which collection each source sits in and who is granted it, never content
    `SELECT ${COLLECTION_ROWS_JSON} AS rows`,
  );
  return collectionRowsFrom(r.rows[0]!.rows);
}

// ---------------------------------------------------------------------------
// Who can read one source
// ---------------------------------------------------------------------------

export interface WhoCanReadSource {
  /** False when the collection rows could not be read: the lists are then empty, not "nobody". */
  known: boolean;
  /** The collection the source sits in; null while unplaced (read by no credential). */
  collection: string | null;
  members: Array<{ id: string; via: "personal" | "group" }>;
  credentials: Array<{ kind: ScopedCredential["kind"]; id: string; member: string | null; via: "open" | "grant" }>;
}

/**
 * Who reads `sourceId` through collections: the members whose app session
 * and chat read its collection (`memberAppCollections`), and the credentials whose
 * scope ∩ ceiling does. `members` lists the enabled members to weigh, the
 * owner included; `creds` the live scoped credentials with their member.
 * Downstream filters (owner-only, member isolation, folder rules) can narrow
 * further; they never widen. Pure.
 */
export function whoCanRead(
  rows: CollectionRows | null,
  sourceId: string,
  creds: readonly CredentialAsMember[],
  members: readonly string[] = [],
): WhoCanReadSource {
  if (rows === null) return { known: false, collection: null, members: [], credentials: [] };
  const collection = rows.placement.get(sourceId) ?? null;
  if (collection === null) return { known: true, collection, members: [], credentials: [] };
  const c = rows.collections.get(collection);
  const outMembers: WhoCanReadSource["members"] = [];
  for (const m of [...new Set(members)].sort()) {
    if (!memberAppCollections(rows, m).has(collection)) continue;
    const via = c?.personal === m ? "personal" : "group";
    outMembers.push({ id: m, via });
  }
  const outCreds: WhoCanReadSource["credentials"] = [];
  for (const cred of creds) {
    if (!collectionReadSet(rows, cred).includes(sourceId)) continue;
    const via = rows.grants.has(grantKey(collection, cred)) ? "grant" : "open";
    outCreds.push({ kind: cred.kind, id: cred.id, member: cred.member, via });
  }
  outCreds.sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return { known: true, collection, members: outMembers, credentials: outCreds };
}

// ---------------------------------------------------------------------------
// Unbound scoped credentials (D2): a warning per credential, at most every 10 minutes
// ---------------------------------------------------------------------------

const UNBOUND_WARN_EVERY_MS = 10 * 60_000;
/** Entries kept per brain, here and in the read cache below. */
const CACHE_CAP = 2000;
// Per engine, like the read cache: one brain's warnings never silence another's.
const unboundWarned = new WeakMap<object, Map<string, number>>();

/** Whether to log the unbound warning for `key` now; at most once per credential per 10 minutes, 2,000 keys kept per brain. */
export function unboundWarningDue(engine: object, key: string, nowMs: number = Date.now()): boolean {
  let seen = unboundWarned.get(engine);
  if (!seen) {
    seen = new Map();
    unboundWarned.set(engine, seen);
  }
  const last = seen.get(key);
  if (last !== undefined && nowMs - last < UNBOUND_WARN_EVERY_MS) return false;
  seen.delete(key);
  seen.set(key, nowMs);
  if (seen.size > CACHE_CAP) seen.delete(seen.keys().next().value!);
  return true;
}

// ---------------------------------------------------------------------------
// The revision-checked cache
// ---------------------------------------------------------------------------

/** Read sets by `kind:id:member`, each valid for exactly one access_state revision. */
export class CollectionReadCache {
  private readonly entries = new Map<string, { revision: number; reads: string[] }>();

  constructor(private readonly cap = CACHE_CAP) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string, revision: number): string[] | undefined {
    const hit = this.entries.get(key);
    return hit?.revision === revision ? hit.reads : undefined;
  }

  set(key: string, revision: number, reads: string[]): void {
    this.entries.delete(key);
    this.entries.set(key, { revision, reads });
    // Map keeps insertion order, so the first key is the oldest write.
    if (this.entries.size > this.cap) this.entries.delete(this.entries.keys().next().value!);
  }

  clear(): void {
    this.entries.clear();
  }
}

// One cache per engine: a process that serves several brains never answers one brain from another's entries.
const caches = new WeakMap<object, CollectionReadCache>();

export function collectionReadCacheFor(engine: object): CollectionReadCache {
  let cache = caches.get(engine);
  if (!cache) {
    cache = new CollectionReadCache();
    caches.set(engine, cache);
  }
  return cache;
}

/**
 * `cred`'s read set at `revision` (the one read with its token row): from the
 * cache when it holds that revision, else from one statement. Throws when the
 * statement fails; the verifier refuses the request then.
 */
export async function collectionReads(engine: Pick<Engine, "query">, cred: CredentialAsMember, revision: number): Promise<string[]> {
  const key = `${cred.kind}:${cred.id}:${cred.member ?? ""}`;
  const cache = collectionReadCacheFor(engine);
  const hit = cache.get(key, revision);
  if (hit) return hit;
  const fresh = await readCredentialCollections(engine, cred);
  cache.set(key, fresh.revision, fresh.reads);
  return fresh.reads;
}
