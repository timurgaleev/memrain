/**
 * Collections: named sets of sources that credentials and groups are granted,
 * instead of per-credential source lists (migration 218).
 *
 *   source ──(0..1)──► collection ◄── collection_grants ── group | credential
 *   credential ── credential_scopes: all_open (every open collection, now and later) | selected
 *
 * A credential reads scope ∩ ceiling. Its scope is every open collection (mode
 * all_open) plus the collections granted to it; its ceiling is what its
 * member may read: the owner (or an unbound credential) every collection but
 * the other members' personal ones (those too while
 * access.owner_reads_members is on), a member the collections granted to its
 * groups and its own personal collection. Member isolation, owner-only,
 * transcript and folder rules still apply after this, unchanged.
 *
 * Nothing reads these tables while access_state.model is 'legacy', and every
 * writer here refuses to apply then (access_model_legacy): collections are
 * created by the switch, never before it. A dry run works in either mode.
 *
 * Every change is the same contract as opening a source (core/unread-sources.ts
 * grantSource): a preview of exactly who gains and loses which sources, then an
 * apply that names the revision the preview showed (a moved one refuses with
 * nothing written), a fresh step-up when anything widens (the local CLI is the
 * operator and needs none), and one collection_audit row. The writers check
 * the member rules first with readable refusals; the triggers of migration 218
 * are the backstop.
 */
import type { Engine } from "./engine/interface.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import type { GrantActor } from "./oauth-provider.ts";
import { shareRefusal, UNSHARED_SOURCE_KINDS } from "./groups.ts";
import { OWNER_MEMBER_KEY } from "./brain-owner.ts";
import { OWNER_READS_MEMBERS_KEY } from "./member-isolation.ts";
import {
  ensurePersonalCollection,
  personalCollectionId,
  readAccessState,
  writeCollectionAudit,
  type CollectionActor,
} from "./collection-holders.ts";
import { collectionCeiling, collectionReadSet, collectionSources, grantKey, memberAppCollections, type CollectionRows } from "./collection-access.ts";

export { ensurePersonalCollection, readAccessState, settleHeldSource } from "./collection-holders.ts";

/**
 * Every table whose rows decide what a credential reads through collections.
 * Each carries a revision-bump trigger (migration 218); a test holds the two
 * together, so a resolver that reads a new table adds it here and to a migration.
 */
export const ACCESS_INPUT_TABLES: readonly string[] = [
  "collections", "collection_grants", "credential_scopes", "group_members", "member_sources", "members",
  "member_handovers", "sources", "access_tokens", "oauth_clients", "oauth_enrollments", "config",
];

export type Visibility = "open" | "restricted";
export type ScopeMode = "all_open" | "selected";
export type ScopedCredentialKind = "token" | "client" | "enrollment";
export type Grantee = { kind: "group" | ScopedCredentialKind; id: string };

/** A credential as collections name it: a token by name, a client by client_id, an enrollment by id. */
export interface ScopedCredential {
  kind: ScopedCredentialKind;
  id: string;
}

export interface WideningOpts {
  dryRun: boolean;
  who: GrantActor;
  /** A fresh step-up on the admin session; an admin apply that widens anything is refused without it. */
  stepUpFresh?: boolean;
  /** The revision the preview returned; required to apply. */
  expectedRevision?: number;
}

/** One reader that gains or loses sources: a credential, or a member's own app session and chat. */
export interface ReaderRef {
  kind: ScopedCredentialKind | "member";
  id: string;
  member: string | null;
  sources: string[];
}

export interface AccessDiff {
  /** access_state.revision: the one to send back with an apply after a preview, the new one after an apply. */
  revision: number;
  /** False when the readers could not be worked out; such a preview is never applied. */
  known: boolean;
  /** Present (true) when the change widens by intent, so its apply needs a step-up even with nobody in `gain`. */
  widens?: true;
  gain: ReaderRef[];
  lose: ReaderRef[];
}

export interface CollectionRecord {
  id: string;
  display_name: string;
  visibility: Visibility;
  personal_member_id: string | null;
  sources: string[];
  grants: Grantee[];
}

export type CollectionErrorCode =
  | "access_model_legacy"
  | "invalid"
  | "not_found"
  | "exists"
  | "refused"
  | "reauth_required"
  | "revision_required"
  | "revision_conflict"
  | "preview_unknown"
  | "collection_required";

export class CollectionError extends Error {
  constructor(readonly code: CollectionErrorCode, message: string) {
    super(message);
    this.name = "CollectionError";
  }
}

const COLLECTION_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CREDENTIAL_KINDS: readonly string[] = ["token", "client", "enrollment"];

function actorOf(who: GrantActor): CollectionActor {
  return { actor: who.actor, via: who.via };
}

const LEGACY_REFUSAL = "the brain still reads through per-credential source lists (access model legacy); collections apply only after `memrain collections switch`";

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listCollections(engine: Pick<Engine, "query">): Promise<CollectionRecord[]> {
  const r = await engine.query<{ id: string; display_name: string; visibility: Visibility; personal_member_id: string | null; sources: string[] | null; grants: string[] | null }>(
    // scope: operator-only the collections and their members, never a source's content
    `SELECT c.id, c.display_name, c.visibility, c.personal_member_id,
            ARRAY(SELECT s.id FROM sources s WHERE s.collection_id = c.id ORDER BY s.id) AS sources,
            ARRAY(SELECT g.grantee_kind || ':' || g.grantee_id FROM collection_grants g WHERE g.collection_id = c.id
                   ORDER BY g.grantee_kind, g.grantee_id) AS grants
       FROM collections c ORDER BY c.id`,
  );
  return r.rows.map((row) => ({
    id: row.id,
    display_name: row.display_name,
    visibility: row.visibility,
    personal_member_id: row.personal_member_id,
    sources: row.sources ?? [],
    grants: (row.grants ?? []).map((g) => {
      const at = g.indexOf(":");
      return { kind: g.slice(0, at) as Grantee["kind"], id: g.slice(at + 1) };
    }),
  }));
}

export async function getCollection(engine: Pick<Engine, "query">, id: string): Promise<CollectionRecord | null> {
  return (await listCollections(engine)).find((c) => c.id === id) ?? null;
}

// ---------------------------------------------------------------------------
// The rule, over an in-memory snapshot
// ---------------------------------------------------------------------------

interface Snapshot extends CollectionRows {
  collections: Map<string, { visibility: Visibility; personal: string | null }>;
  placement: Map<string, string>;
  grants: Set<string>;
  scopes: Map<string, ScopeMode>;
  /** `${kind}:${id}` → live credential and the member it is bound to */
  credentials: Map<string, { kind: ScopedCredentialKind; id: string; member: string | null }>;
  /** Every live holder of each named credential: a token name can sit on rows bound to different members, each reading with its own. */
  holders: Array<{ kind: ScopedCredentialKind; id: string; member: string | null }>;
  enabled: Set<string>;
}

const credKey = (c: ScopedCredential) => `${c.kind}:${c.id}`;

async function readSnapshot(tx: Pick<Engine, "query">, extra: readonly ScopedCredential[] = []): Promise<Snapshot> {
  const collections = await tx.query<{ id: string; visibility: Visibility; personal_member_id: string | null }>(
    `SELECT id, visibility, personal_member_id FROM collections`);
  const placed = await tx.query<{ id: string; collection_id: string }>(
    // scope: operator-only which collection each source sits in, never its content
    `SELECT id, collection_id FROM sources WHERE collection_id IS NOT NULL`);
  const grants = await tx.query<{ collection_id: string; grantee_kind: Grantee["kind"]; grantee_id: string }>(
    `SELECT collection_id, grantee_kind, grantee_id FROM collection_grants`);
  const scopes = await tx.query<{ credential_kind: ScopedCredentialKind; credential_id: string; mode: ScopeMode }>(
    `SELECT credential_kind, credential_id, mode FROM credential_scopes`);
  const members = await tx.query<{ id: string; status: string; groups: string[] | null }>(
    `SELECT m.id, m.status, ARRAY(SELECT gm.group_id FROM group_members gm WHERE gm.member_id = m.id ORDER BY gm.group_id) AS groups
       FROM members m`);
  const config = await tx.query<{ key: string; value: string }>(
    `SELECT key, value FROM config WHERE key = ANY($1::text[])`, [[OWNER_MEMBER_KEY, OWNER_READS_MEMBERS_KEY]]);
  const named: ScopedCredential[] = [
    ...scopes.rows.map((s) => ({ kind: s.credential_kind, id: s.credential_id })),
    ...grants.rows.filter((g) => g.grantee_kind !== "group").map((g) => ({ kind: g.grantee_kind as ScopedCredentialKind, id: g.grantee_id })),
    ...extra,
  ];
  const ids = (k: ScopedCredentialKind) => [...new Set(named.filter((c) => c.kind === k).map((c) => c.id))];
  const live = await tx.query<{ kind: ScopedCredentialKind; id: string; member_id: string | null }>(
    // scope: operator-only which live credentials the collections name, and their member
    `SELECT 'token' AS kind, name AS id, member_id FROM access_tokens WHERE name = ANY($1::text[]) AND revoked_at IS NULL
     UNION ALL
     SELECT 'client', client_id, member_id FROM oauth_clients WHERE client_id = ANY($2::text[]) AND deleted_at IS NULL AND tenant_mode = 'client'
     UNION ALL
     SELECT 'enrollment', id, member_id FROM oauth_enrollments WHERE id = ANY($3::text[]) AND revoked_at IS NULL`,
    [ids("token"), ids("client"), ids("enrollment")],
  );
  const credentials = new Map<string, { kind: ScopedCredentialKind; id: string; member: string | null }>();
  for (const c of live.rows) {
    // A token name whose live rows are bound to different members reads as the stricter one: a member, not the owner.
    const prev = credentials.get(credKey(c));
    if (!prev || prev.member === null) credentials.set(credKey(c), { kind: c.kind, id: c.id, member: c.member_id });
  }
  const cfg = new Map(config.rows.map((r) => [r.key, r.value.trim()]));
  return {
    collections: new Map(collections.rows.map((c) => [c.id, { visibility: c.visibility, personal: c.personal_member_id }])),
    placement: new Map(placed.rows.map((s) => [s.id, s.collection_id])),
    grants: new Set(grants.rows.map((g) => grantKey(g.collection_id, { kind: g.grantee_kind, id: g.grantee_id }))),
    scopes: new Map(scopes.rows.map((s) => [`${s.credential_kind}:${s.credential_id}`, s.mode])),
    credentials,
    holders: [...new Map(live.rows.map((c) => [`${credKey(c)}\0${c.member_id ?? ""}`, { kind: c.kind, id: c.id, member: c.member_id }])).values()],
    enabled: new Set(members.rows.filter((m) => m.status === "enabled").map((m) => m.id)),
    memberGroups: new Map(members.rows.map((m) => [m.id, m.groups ?? []])),
    owner: cfg.get(OWNER_MEMBER_KEY) || null,
    ownerReadsMembers: cfg.get(OWNER_READS_MEMBERS_KEY) === "1",
  };
}

function cloneSnapshot(s: Snapshot): Snapshot {
  return {
    ...s,
    collections: new Map(s.collections),
    placement: new Map(s.placement),
    grants: new Set(s.grants),
    scopes: new Map(s.scopes),
  };
}

/** Every reader the collection layer decides for, with what it reads. Disabled or removed members read nothing. */
function readers(s: Snapshot): Map<string, { ref: Omit<ReaderRef, "sources">; reads: Set<string> }> {
  const out = new Map<string, { ref: Omit<ReaderRef, "sources">; reads: Set<string> }>();
  for (const c of s.holders) {
    if (c.member !== null && !s.enabled.has(c.member)) continue;
    // One reader per holder; the key sorts like the credential's own key, so previews keep their order.
    out.set(`${credKey(c)}\0${c.member ?? ""}`, { ref: { kind: c.kind, id: c.id, member: c.member }, reads: new Set(collectionReadSet(s, c)) });
  }
  for (const m of s.enabled) {
    out.set(`member:${m}`, { ref: { kind: "member", id: m, member: m }, reads: new Set(collectionSources(s, memberAppCollections(s, m))) });
  }
  return out;
}

function diffOf(before: Snapshot, after: Snapshot, revision: number): AccessDiff {
  const a = readers(before);
  const b = readers(after);
  const gain: ReaderRef[] = [];
  const lose: ReaderRef[] = [];
  for (const key of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const was = a.get(key)?.reads ?? new Set<string>();
    const now = b.get(key)?.reads ?? new Set<string>();
    const ref = (b.get(key) ?? a.get(key))!.ref;
    const plus = [...now].filter((x) => !was.has(x)).sort();
    const minus = [...was].filter((x) => !now.has(x)).sort();
    if (plus.length > 0) gain.push({ ...ref, sources: plus });
    if (minus.length > 0) lose.push({ ...ref, sources: minus });
  }
  return { revision, known: true, gain, lose };
}

// ---------------------------------------------------------------------------
// The one change path
// ---------------------------------------------------------------------------

interface Change {
  /** The snapshot as it would be after the change. */
  after: Snapshot;
  write: (tx: Engine) => Promise<void>;
  audit: Parameters<typeof writeCollectionAudit>[2];
  /**
   * A grant, an opening or a wider scope: it needs a fresh step-up even when
   * nobody gains today (a disabled member's credential, a group of disabled
   * members), since it widens the moment that reader comes back.
   */
  widens?: boolean;
}

async function change(
  engine: Engine,
  opts: WideningOpts,
  extra: readonly ScopedCredential[],
  plan: (tx: Engine, s: Snapshot) => Promise<Change>,
): Promise<AccessDiff> {
  return deadlockSafeTransaction(engine, (tx) => changeIn(tx, opts, extra, plan));
}

/** `change` inside the caller's transaction, so a change can land with other writes (a connect's account) or not at all. */
async function changeIn(
  tx: Engine,
  opts: WideningOpts,
  extra: readonly ScopedCredential[],
  plan: (tx: Engine, s: Snapshot) => Promise<Change>,
): Promise<AccessDiff> {
  const state = await readAccessState(tx, !opts.dryRun);
  if (!opts.dryRun) {
    if (state.model !== "collections") throw new CollectionError("access_model_legacy", LEGACY_REFUSAL);
    if (opts.expectedRevision === undefined) throw new CollectionError("revision_required", "an apply needs the revision its preview returned (--expected-revision)");
    if (opts.expectedRevision !== state.revision) {
      throw new CollectionError("revision_conflict", `access changed since the preview (revision ${opts.expectedRevision}, now ${state.revision}); preview again`);
    }
  }
  const before = await readSnapshot(tx, extra);
  const planned = await plan(tx, before);
  const diff = diffOf(before, planned.after, state.revision);
  if (opts.dryRun) return planned.widens === true ? { ...diff, widens: true } : diff;
  if (!diff.known) throw new CollectionError("preview_unknown", "who this change reaches could not be worked out, so it is not applied");
  if ((diff.gain.length > 0 || planned.widens === true) && opts.who.via !== "cli" && opts.stepUpFresh !== true) {
    throw new CollectionError("reauth_required", "this change widens what someone reads and needs a fresh step-up");
  }
  await planned.write(tx);
  await writeCollectionAudit(tx, actorOf(opts.who), { ...planned.audit, after: { ...(planned.audit.after as object), gain: diff.gain, lose: diff.lose } });
  // The triggers bump at commit; bump now (still once) so the revision returned is the one the commit leaves.
  await tx.query(`SELECT memrain_access_bump_once()`);
  return { ...diff, revision: (await readAccessState(tx)).revision };
}

function existing(s: Snapshot, id: string): { visibility: Visibility; personal: string | null } {
  const c = s.collections.get(id);
  if (!c) throw new CollectionError("not_found", `no collection "${id}" (list them with: memrain collections list)`);
  return c;
}

function groupGranted(s: Snapshot, collection: string): boolean {
  for (const k of s.grants) if (k.startsWith(`${collection}\0group\0`)) return true;
  return false;
}

async function holdersOf(tx: Pick<Engine, "query">, sourceId: string): Promise<string[]> {
  const r = await tx.query<{ holders: string[] | null }>(`SELECT memrain_source_holders($1) AS holders`, [sourceId]);
  return r.rows[0]?.holders ?? [];
}

/** Why `sourceId` may not sit in `collection`, or null. */
async function placementRefusal(tx: Engine, s: Snapshot, sourceId: string, collection: string): Promise<string | null> {
  const col = existing(s, collection);
  const holders = await holdersOf(tx, sourceId);
  if (holders.length > 0) {
    return holders.length === 1 && col.personal === holders[0]
      ? null
      : `source "${sourceId}" is held by member ${holders.join(", ")}, so it sits only in that member's personal collection`;
  }
  if (col.personal !== null) return `collection "${collection}" is personal to member ${col.personal}; only that member's own sources sit in it`;
  if (groupGranted(s, collection)) {
    const why = await shareRefusal(tx, sourceId);
    if (why !== null) return `${why}, and "${collection}" is granted to a group`;
  }
  if (col.visibility === "open") {
    const kind = (await tx.query<{ kind: string }>(`SELECT kind FROM sources WHERE id = $1`, [sourceId])).rows[0]?.kind ?? "";
    if (UNSHARED_SOURCE_KINDS.includes(kind)) return `source "${sourceId}" holds call transcripts (kind ${kind}) and never sits in an open collection`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

/** A new, empty collection. Refused before the switch, and for ids of the reserved personal-<member> shape. */
export async function createCollection(
  engine: Engine,
  input: { id: string; displayName: string; visibility: Visibility },
  who: GrantActor,
): Promise<CollectionRecord> {
  if (!COLLECTION_ID_RE.test(input.id) || input.id.startsWith("personal-")) {
    throw new CollectionError("invalid", `collection id "${input.id}" must be lowercase letters, digits and dashes (at most 63), and not start with "personal-"`);
  }
  const name = input.displayName.trim();
  if (name.length < 1 || name.length > 80) throw new CollectionError("invalid", "a collection name is 1 to 80 characters");
  if (input.visibility !== "open" && input.visibility !== "restricted") throw new CollectionError("invalid", "visibility is open or restricted");
  await engine.transaction(async (tx) => {
    const state = await readAccessState(tx, true);
    if (state.model !== "collections") throw new CollectionError("access_model_legacy", LEGACY_REFUSAL);
    const added = await tx.query(
      `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
      [input.id, name, input.visibility, who.actor, who.via],
    );
    if (added.rows.length === 0) throw new CollectionError("exists", `collection "${input.id}" already exists`);
    await writeCollectionAudit(tx, actorOf(who), { action: "create", collection: input.id, after: { display_name: name, visibility: input.visibility } });
  });
  return (await getCollection(engine, input.id))!;
}

/** Put a source into a collection, or take it out of every one (`null`: unplaced, read by no credential). */
export async function placeSource(engine: Engine, sourceId: string, collectionId: string | null, opts: WideningOpts): Promise<AccessDiff> {
  return deadlockSafeTransaction(engine, (tx) => placeSourceIn(tx, sourceId, collectionId, opts));
}

/** `placeSource` inside the caller's transaction. */
export async function placeSourceIn(tx: Engine, sourceId: string, collectionId: string | null, opts: WideningOpts): Promise<AccessDiff> {
  return changeIn(tx, opts, [], async (tx, s) => {
    // scope: operator-only locks the one source being placed, reads nothing
    const src = await tx.query<{ collection_id: string | null }>(`SELECT collection_id FROM sources WHERE id = $1 FOR UPDATE`, [sourceId]);
    if (src.rows.length === 0) throw new CollectionError("not_found", `unknown source "${sourceId}" (list them with: memrain sources list)`);
    if (collectionId !== null) {
      const why = await placementRefusal(tx, s, sourceId, collectionId);
      if (why !== null) throw new CollectionError("refused", why);
    }
    const after = cloneSnapshot(s);
    if (collectionId === null) after.placement.delete(sourceId);
    else after.placement.set(sourceId, collectionId);
    return {
      after,
      write: async (w) => { await w.query(`UPDATE sources SET collection_id = $2 WHERE id = $1`, [sourceId, collectionId]); },
      audit: { action: "place", collection: collectionId, source: sourceId, before: { collection: src.rows[0]!.collection_id }, after: {} },
    };
  });
}

/** Open (every all-open credential reads it) or restricted (only grants). A personal collection stays restricted. */
export async function setCollectionVisibility(engine: Engine, id: string, visibility: Visibility, opts: WideningOpts): Promise<AccessDiff> {
  if (visibility !== "open" && visibility !== "restricted") throw new CollectionError("invalid", "visibility is open or restricted");
  return change(engine, opts, [], async (tx, s) => {
    const col = existing(s, id);
    if (visibility === "open") {
      if (col.personal !== null) throw new CollectionError("refused", `collection "${id}" is personal to member ${col.personal} and never open`);
      const calls = (await tx.query<{ id: string }>(
        // scope: operator-only the transcript sources in one collection, never their content
        `SELECT id FROM sources WHERE collection_id = $1 AND kind = ANY($2::text[]) ORDER BY id`, [id, UNSHARED_SOURCE_KINDS])).rows;
      if (calls.length > 0) {
        throw new CollectionError("refused", `collection "${id}" holds call transcripts (${calls.map((r) => r.id).join(", ")}), so it is never open`);
      }
    }
    const after = cloneSnapshot(s);
    after.collections.set(id, { ...col, visibility });
    return {
      after,
      write: async (w) => { await w.query(`UPDATE collections SET visibility = $2, revision = revision + 1 WHERE id = $1`, [id, visibility]); },
      audit: { action: "visibility", collection: id, before: { visibility: col.visibility }, after: { visibility } },
      widens: visibility === "open" && col.visibility !== "open",
    };
  });
}

/** Grant a collection to a group (raises its members' ceiling) or to one credential (its scope). */
export async function grantCollection(engine: Engine, collectionId: string, grantee: Grantee, opts: WideningOpts): Promise<AccessDiff> {
  assertGrantee(grantee);
  const extra = grantee.kind === "group" ? [] : [grantee as ScopedCredential];
  return change(engine, opts, extra, async (tx, s) => {
    const col = existing(s, collectionId);
    if (grantee.kind === "group") {
      const g = await tx.query(`SELECT 1 FROM groups WHERE id = $1`, [grantee.id]);
      if (g.rows.length === 0) throw new CollectionError("not_found", `no group "${grantee.id}" (list them with: memrain group list)`);
      if (col.personal !== null) throw new CollectionError("refused", `collection "${collectionId}" is personal to member ${col.personal} and is never granted to a group`);
      for (const [src, c] of s.placement) {
        if (c !== collectionId) continue;
        const why = await shareRefusal(tx, src);
        if (why !== null) throw new CollectionError("refused", `${why}, so "${collectionId}" is not granted to a group`);
      }
    } else {
      assertCredentialGrant(s, collectionId, grantee as ScopedCredential);
    }
    const after = cloneSnapshot(s);
    after.grants.add(grantKey(collectionId, grantee));
    return {
      after,
      write: async (w) => {
        await w.query(
          `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [collectionId, grantee.kind, grantee.id, opts.who.actor, opts.who.via],
        );
      },
      audit: { action: "grant", collection: collectionId, grantee, after: {} },
      widens: !s.grants.has(grantKey(collectionId, grantee)),
    };
  });
}

/** Refuses a credential grant its member may not hold: another member's personal collection, or one outside its member's reach. */
function assertCredentialGrant(s: Snapshot, collectionId: string, grantee: ScopedCredential): void {
  const col = existing(s, collectionId);
  const cred = s.credentials.get(credKey(grantee));
  if (!cred) throw new CollectionError("not_found", `no live ${grantee.kind} "${grantee.id}"`);
  const asOwner = cred.member === null || cred.member === s.owner;
  if (col.personal !== null && col.personal !== cred.member && !(asOwner && s.ownerReadsMembers)) {
    throw new CollectionError("refused", `collection "${collectionId}" is personal to member ${col.personal}; ${grantee.kind} "${grantee.id}" is not that member's`);
  }
  if (!asOwner && !collectionCeiling(s, cred.member).has(collectionId)) {
    throw new CollectionError("refused", `"${collectionId}" is outside member ${cred.member}'s reach: grant it to one of the member's groups first`);
  }
}

export async function revokeCollection(engine: Engine, collectionId: string, grantee: Grantee, opts: WideningOpts): Promise<AccessDiff> {
  assertGrantee(grantee);
  return change(engine, opts, grantee.kind === "group" ? [] : [grantee as ScopedCredential], async (_tx, s) => {
    existing(s, collectionId);
    const after = cloneSnapshot(s);
    after.grants.delete(grantKey(collectionId, grantee));
    return {
      after,
      write: async (w) => {
        await w.query(`DELETE FROM collection_grants WHERE collection_id = $1 AND grantee_kind = $2 AND grantee_id = $3`, [collectionId, grantee.kind, grantee.id]);
      },
      audit: { action: "revoke", collection: collectionId, grantee, after: {} },
    };
  });
}

/** all_open: every open collection, the ones opened later included; selected: only what is granted to it. */
export async function setCredentialMode(engine: Engine, cred: ScopedCredential, mode: ScopeMode, opts: WideningOpts): Promise<AccessDiff> {
  assertGrantee(cred);
  if (mode !== "all_open" && mode !== "selected") throw new CollectionError("invalid", "mode is all_open or selected");
  return change(engine, opts, [cred], async (_tx, s) => {
    if (!s.credentials.has(credKey(cred))) throw new CollectionError("not_found", `no live ${cred.kind} "${cred.id}"`);
    const after = cloneSnapshot(s);
    after.scopes.set(credKey(cred), mode);
    return {
      after,
      write: async (w) => { await writeScope(w, cred, mode, opts.who); },
      audit: { action: "mode", grantee: cred, before: { mode: s.scopes.get(credKey(cred)) ?? null }, after: { mode } },
      // No scope row reads nothing, whatever it is granted: any mode switches its grants on.
      widens: (mode === "all_open" && s.scopes.get(credKey(cred)) !== "all_open")
        || (!s.scopes.has(credKey(cred)) && [...s.collections.keys()].some((c) => s.grants.has(grantKey(c, cred)))),
    };
  });
}

/**
 * A credential's whole scope in one change, one preview and one revision: its
 * mode, and (when `collections` is given) exactly the collections granted to it.
 * What the admin credential page saves; each added grant is checked as
 * `grantCollection` checks it.
 */
export async function setCredentialReads(
  engine: Engine,
  cred: ScopedCredential,
  reads: { mode: ScopeMode; collections?: readonly string[] },
  opts: WideningOpts,
): Promise<AccessDiff> {
  assertGrantee(cred);
  if (reads.mode !== "all_open" && reads.mode !== "selected") throw new CollectionError("invalid", "mode is all_open or selected");
  const wanted = reads.collections === undefined ? undefined : [...new Set(reads.collections)].sort();
  return change(engine, opts, [cred], async (_tx, s) => {
    if (!s.credentials.has(credKey(cred))) throw new CollectionError("not_found", `no live ${cred.kind} "${cred.id}"`);
    const held = [...s.collections.keys()].filter((c) => s.grants.has(grantKey(c, cred))).sort();
    const add = wanted === undefined ? [] : wanted.filter((c) => !held.includes(c));
    const drop = wanted === undefined ? [] : held.filter((c) => !wanted.includes(c));
    for (const c of add) assertCredentialGrant(s, c, cred);
    const after = cloneSnapshot(s);
    after.scopes.set(credKey(cred), reads.mode);
    for (const c of add) after.grants.add(grantKey(c, cred));
    for (const c of drop) after.grants.delete(grantKey(c, cred));
    return {
      after,
      write: async (w) => {
        await writeScope(w, cred, reads.mode, opts.who);
        for (const c of drop) {
          await w.query(`DELETE FROM collection_grants WHERE collection_id = $1 AND grantee_kind = $2 AND grantee_id = $3`, [c, cred.kind, cred.id]);
        }
        for (const c of add) {
          await w.query(
            `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [c, cred.kind, cred.id, opts.who.actor, opts.who.via],
          );
        }
      },
      audit: { action: "reads", grantee: cred, before: { mode: s.scopes.get(credKey(cred)) ?? null, grants: held }, after: { mode: reads.mode, grants: wanted ?? held } },
      // No scope row reads nothing, whatever it is granted: any mode switches the kept grants on.
      widens: add.length > 0 || (reads.mode === "all_open" && s.scopes.get(credKey(cred)) !== "all_open")
        || (!s.scopes.has(credKey(cred)) && held.some((c) => !drop.includes(c))),
    };
  });
}

function assertGrantee(g: Grantee): void {
  if (g.kind !== "group" && !CREDENTIAL_KINDS.includes(g.kind)) throw new CollectionError("invalid", `grantee kind is group, token, client or enrollment, not "${String(g.kind)}"`);
  if (typeof g.id !== "string" || g.id.length < 1 || g.id.length > 200) throw new CollectionError("invalid", "grantee id is 1 to 200 characters");
}

async function writeScope(tx: Pick<Engine, "query">, cred: ScopedCredential, mode: ScopeMode, who: CollectionActor): Promise<void> {
  await tx.query(
    `INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (credential_kind, credential_id) DO UPDATE SET mode = EXCLUDED.mode, actor = EXCLUDED.actor, via = EXCLUDED.via, updated_at = now()`,
    [cred.kind, cred.id, mode, who.actor, who.via],
  );
}

// ---------------------------------------------------------------------------
// A new credential's scope (the creation flows ask; D3)
// ---------------------------------------------------------------------------

/** What a new credential reads: every open collection, its member's own personal collection, or nothing (asked for). */
export type CreationReads = "all_open" | "personal" | "none";

/** `all-open` | `personal` | `none` from a flag or a request body; undefined stays undefined (the default applies). */
export function parseCreationReads(raw: unknown): CreationReads | undefined {
  if (raw === undefined) return undefined;
  const v = typeof raw === "string" ? raw.trim().toLowerCase().replace("-", "_") : "";
  if (v === "all_open" || v === "personal" || v === "none") return v;
  throw new CollectionError("invalid", "reads is all-open, personal or none");
}

/** Refuses, before anything is minted, a choice the credential's member cannot have: the owner has no personal collection. */
export async function assertCreationReadsFit(engine: Pick<Engine, "query">, member: string | null, reads: CreationReads | undefined): Promise<void> {
  if (reads !== "personal") return;
  const owner = (await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [OWNER_MEMBER_KEY])).rows[0]?.value.trim() || null;
  if (member === null || member === owner) throw new CollectionError("invalid", "the owner's credentials have no personal collection; choose all-open or none");
}

export type CreationScope = { applied: false; model: "legacy" } | { applied: true; mode: ScopeMode; grants: string[] };

/**
 * The scope a credential is born with, in the transaction that creates (or
 * binds) it. Before the switch it records nothing: the switch gives every
 * credential the scope its legacy list proves. After it, `reads` (default: the
 * owner's credentials all open collections, a member's its own personal
 * collection) replaces whatever an earlier credential of the same name left,
 * so a re-minted name never inherits grants. Creating the credential is the
 * authorization; this widens nothing beyond what its creator chose.
 */
export async function applyCreationScope(
  tx: Engine,
  cred: ScopedCredential,
  reads: CreationReads | undefined,
  who: CollectionActor,
): Promise<CreationScope> {
  // Read unlocked first: before the switch a credential mint takes no lock here.
  if ((await readAccessState(tx)).model !== "collections") return { applied: false, model: "legacy" };
  await readAccessState(tx, true);
  const s = await readSnapshot(tx, [cred]);
  const live = s.credentials.get(credKey(cred));
  if (!live) throw new CollectionError("not_found", `no live ${cred.kind} "${cred.id}"`);
  const asOwner = live.member === null || live.member === s.owner;
  const choice = reads ?? (asOwner ? "all_open" : "personal");
  if (choice === "personal" && asOwner) throw new CollectionError("invalid", "the owner's credentials have no personal collection; choose all-open or none");
  await tx.query(`DELETE FROM collection_grants WHERE grantee_kind = $1 AND grantee_id = $2`, [cred.kind, cred.id]);
  const mode: ScopeMode = choice === "all_open" ? "all_open" : "selected";
  await writeScope(tx, cred, mode, who);
  const grants: string[] = [];
  if (choice === "personal") {
    const personal = await ensurePersonalCollection(tx, live.member!, who);
    await tx.query(
      `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, $4, $5)`,
      [personal, cred.kind, cred.id, who.actor, who.via],
    );
    grants.push(personal);
  }
  await writeCollectionAudit(tx, who, { action: "credential_created", grantee: cred, after: { reads: choice, mode, grants } });
  return { applied: true, mode, grants };
}

const hasScope = async (tx: Pick<Engine, "query">, cred: ScopedCredential): Promise<boolean> =>
  (await tx.query(`SELECT 1 FROM credential_scopes WHERE credential_kind = $1 AND credential_id = $2`, [cred.kind, cred.id])).rows.length > 0;

/** The default scope for a credential nobody chose one for yet; one that has a scope, an empty one too, keeps it. */
export async function scopeIfNone(tx: Engine, cred: ScopedCredential, who: CollectionActor): Promise<void> {
  if ((await readAccessState(tx)).model !== "collections") return;
  // Under the lock a choice takes, so one saved meanwhile is seen and kept.
  await readAccessState(tx, true);
  if (!(await hasScope(tx, cred))) await applyCreationScope(tx, cred, undefined, who);
}

/** `to` reads what `from` reads, unless somebody chose for `to` already: a new code for the same person. */
export async function inheritScope(tx: Engine, from: ScopedCredential, to: ScopedCredential, who: CollectionActor): Promise<void> {
  if ((await readAccessState(tx)).model !== "collections") return;
  await readAccessState(tx, true);
  const mode = (await tx.query<{ mode: ScopeMode }>(
    `SELECT mode FROM credential_scopes WHERE credential_kind = $1 AND credential_id = $2`, [from.kind, from.id])).rows[0]?.mode;
  if (mode === undefined || await hasScope(tx, to)) return;
  await writeScope(tx, to, mode, who);
  const grants = await tx.query<{ collection_id: string }>(
    `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via)
     SELECT collection_id, $3, $4, $5, $6 FROM collection_grants WHERE grantee_kind = $1 AND grantee_id = $2
     ON CONFLICT DO NOTHING RETURNING collection_id`,
    [from.kind, from.id, to.kind, to.id, who.actor, who.via],
  );
  await writeCollectionAudit(tx, who, { action: "credential_created", grantee: to, after: { from: from.id, mode, grants: grants.rows.map((g) => g.collection_id) } });
}

// ---------------------------------------------------------------------------
// A connect into a source that sits in no collection (F2)
// ---------------------------------------------------------------------------

/** What the owner chose at connect: a collection, or null to keep the source private. */
export interface ConnectPlacement {
  collection: string | null;
  /** The revision the placement's preview showed. */
  expectedRevision?: number;
  /** Whether the admin session held a fresh step-up when the connect started. */
  stepUpFresh?: boolean;
}

/**
 * A choice approved at the start of a connect, applied where the account is
 * created: a collection (placed only at `expectedRevision`), or null to keep
 * the source private (the source must still sit in no collection then).
 */
export interface ApprovedPlacement {
  collection: string | null;
  expectedRevision: number;
  stepUpFresh: boolean;
}

/**
 * The placement an owner's connect into `sourceId` carries, checked before
 * anything is stored or sent to the provider. Null when nothing is asked: the
 * brain still reads through legacy lists (any choice sent is ignored), or the
 * source already sits in a collection. In collections mode a source in no
 * collection needs a choice (`collection_required`): keeping it private is
 * recorded too, so the account never lands in a source someone placed
 * meanwhile; a collection needs the revision its preview showed, still
 * current, and a fresh step-up when someone gains a read. The same preview
 * (`placeSource` dry run) is what the owner was shown.
 */
export async function approveConnectPlacement(
  engine: Engine,
  sourceId: string,
  choice: ConnectPlacement | undefined,
  who: GrantActor,
): Promise<ApprovedPlacement | null> {
  if ((await readAccessState(engine)).model !== "collections") return null;
  const src = await engine.query<{ collection_id: string | null }>(`SELECT collection_id FROM sources WHERE id = $1`, [sourceId]);
  if (src.rows.length === 0) return null;
  const placed = src.rows[0]!.collection_id;
  if (placed !== null) {
    // A choice made while the source sat in no collection does not carry over to the one it was placed in since.
    if (choice !== undefined && choice.collection !== placed) {
      throw new CollectionError("revision_conflict", `source "${sourceId}" was placed in "${placed}" after you chose where it goes; reload and check again`);
    }
    return null;
  }
  if (choice === undefined) {
    throw new CollectionError("collection_required", `source "${sourceId}" sits in no collection: choose one, or keep it private, before connecting`);
  }
  if (choice.collection === null) return { collection: null, expectedRevision: (await readAccessState(engine)).revision, stepUpFresh: false };
  if (choice.expectedRevision === undefined) throw new CollectionError("revision_required", "placing the source needs the revision its preview returned");
  const diff = await placeSource(engine, sourceId, choice.collection, { dryRun: true, who });
  if (diff.revision !== choice.expectedRevision) {
    throw new CollectionError("revision_conflict", `access changed since the preview (revision ${choice.expectedRevision}, now ${diff.revision}); preview again`);
  }
  if (!diff.known) throw new CollectionError("preview_unknown", "who this placement reaches could not be worked out, so it is not applied");
  const stepUpFresh = choice.stepUpFresh === true;
  if (diff.gain.length > 0 && who.via !== "cli" && !stepUpFresh) {
    throw new CollectionError("reauth_required", "placing this source widens what someone reads and needs a fresh step-up");
  }
  return { collection: choice.collection, expectedRevision: choice.expectedRevision, stepUpFresh };
}

/**
 * Applies an approved connect choice inside the transaction that creates the
 * account, before anything else is written there: a collection is placed only
 * at the approved revision (and step-up); "keep private" holds only while the
 * source still sits in no collection. Anything else refuses (revision_conflict).
 */
export async function applyConnectPlacement(tx: Engine, sourceId: string, approved: ApprovedPlacement, who: GrantActor): Promise<void> {
  if (approved.collection !== null) {
    await placeSourceIn(tx, sourceId, approved.collection, { dryRun: false, who, expectedRevision: approved.expectedRevision, stepUpFresh: approved.stepUpFresh });
    return;
  }
  // scope: operator-only locks the one source a connect writes into and reads where it sits
  const r = await tx.query<{ collection_id: string | null }>(`SELECT collection_id FROM sources WHERE id = $1 FOR UPDATE`, [sourceId]);
  if (r.rows[0]?.collection_id != null) {
    throw new CollectionError("revision_conflict", `source "${sourceId}" was placed in "${r.rows[0].collection_id}" after you chose to keep it private; check again`);
  }
}

export { personalCollectionId };
