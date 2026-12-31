/**
 * The admin Collections page, the credential page's "Reads" section and the
 * "Who can read" drawer (core/collections.ts, core/collection-access.ts).
 *
 *   GET  /admin/api/collections                       collections × visibility × sources × groups × reading chats,
 *                                                     every scoped credential with its mode, grants and ceiling
 *   POST /admin/api/collections                       {id, display_name, visibility}  a new, empty collection
 *   POST /admin/api/collections/:id/visibility        {visibility, dry_run?, expected_revision?}
 *   POST /admin/api/collections/:id/grant             {grantee: {kind: token | client | enrollment, id}, dry_run?, expected_revision?}
 *   POST /admin/api/collections/:id/revoke            {grantee: {kind: group | token | client | enrollment, id}, dry_run?, expected_revision?}
 *   POST /admin/api/credentials/:kind/:id/mode        {mode, collections?, dry_run?, expected_revision?}
 *   GET  /admin/api/sources/:id/who-can-read          the members and chats that read one source
 *
 * Lite grants no group (400): a grant a Pro database holds to a group is still
 * read and listed, and may be revoked, which only narrows. Behind handleAdminApi's admin session, same-origin and
 * cooldown gates. Every change is the writers' contract: a dry run names
 * who gains and loses which sources, an apply needs the revision that preview
 * returned (409 when it moved) and, when anyone gains, a fresh step-up (403
 * reauth_required). Each apply writes its collection_audit row. Before the
 * switch the GETs answer read-only and every write refuses (409
 * access_model_legacy), as the writers do.
 */
import type { Engine } from "../core/engine/interface.ts";
import { readBrainAccess, type BrainAccess } from "../core/caller-access.ts";
import { listGroups } from "../core/groups.ts";
import { memberRequired } from "../core/members.ts";
import { isolationFor, narrowMemberScope, readMemberSources, type MemberSources } from "../core/member-isolation.ts";
import { narrowOwnerOnlyScope } from "../core/owner-only.ts";
import { narrowGroupOnlyScope } from "../core/read-shared.ts";
import { tenantFailClosedEnabled } from "../core/auth-info.ts";
import { readAccessState } from "../core/collection-holders.ts";
import {
  collectionCeiling,
  grantKey,
  memberAppSources,
  readCollectionRows,
  whoCanRead,
  type CollectionRows,
  type CredentialAsMember,
} from "../core/collection-access.ts";
import {
  CollectionError,
  createCollection,
  grantCollection,
  listCollections,
  revokeCollection,
  setCollectionVisibility,
  setCredentialReads,
  type Grantee,
  type ScopedCredentialKind,
  type ScopeMode,
  type WideningOpts,
} from "../core/collections.ts";
import { collectionErrorResponse } from "./admin-unread-sources.ts";

const COLLECTIONS = "/admin/api/collections";
const COLLECTION_RE = /^\/admin\/api\/collections\/([^/]+)\/(visibility|grant|revoke)$/;
const MODE_RE = /^\/admin\/api\/credentials\/(token|client|enrollment)\/([^/]+)\/mode$/;
const WHO_RE = /^\/admin\/api\/sources\/([^/]+)\/who-can-read$/;
const MAX_COLLECTIONS = 500;
const ADMIN = { actor: "admin", via: "admin_api" } as const;

export function isAdminCollectionsPath(p: string): boolean {
  return p === COLLECTIONS || COLLECTION_RE.test(p) || MODE_RE.test(p) || WHO_RE.test(p);
}

export interface AdminCollectionsDeps {
  sessionFresh?: (req: Request) => Promise<boolean>;
  /** The server has a shared public bearer (PUBLIC_AUTH_MODE and its token): a reader without a name of its own. */
  publicBearer?: boolean;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (message: string) => json({ error: "invalid", message }, 400);

/** One live credential the collections model may name, with what the page shows about it. */
interface LiveCredential extends CredentialAsMember {
  name: string;
  /** Its grant names no source: outside the model, it reads everything (operator CLI keys and the like). */
  unscoped: boolean;
}

/** Live credentials whose member is enabled (or that are bound to none); a disabled member's read nothing. */
async function liveCredentials(engine: Pick<Engine, "query">): Promise<LiveCredential[]> {
  const r = await engine.query<{ kind: ScopedCredentialKind; id: string; name: string; member_id: string | null; scoped: boolean }>(
    // scope: operator-only every live credential's name and member for the admin panel, never a token value or hash
    `WITH live AS (SELECT id FROM members WHERE status = 'enabled')
     SELECT 'token' AS kind, t.name AS id, COALESCE(max(t.display_name), t.name) AS name, t.member_id,
            bool_and(COALESCE(NULLIF(t.permissions->>'source_id', ''), '[]') <> '[]') AS scoped
       FROM access_tokens t
      WHERE t.revoked_at IS NULL AND (t.member_id IS NULL OR t.member_id IN (SELECT id FROM live)) GROUP BY t.name, t.member_id
     UNION ALL
     SELECT 'client', c.client_id, COALESCE(c.client_name, c.client_id), c.member_id, true
       FROM oauth_clients c
      WHERE c.deleted_at IS NULL AND c.tenant_mode = 'client' AND (c.member_id IS NULL OR c.member_id IN (SELECT id FROM live))
     UNION ALL
     SELECT 'enrollment', x.id, COALESCE(x.label, x.id), x.member_id, true
       FROM oauth_enrollments x
      WHERE x.revoked_at IS NULL AND x.used_at IS NOT NULL AND (x.member_id IS NULL OR x.member_id IN (SELECT id FROM live))
      ORDER BY 1, 3, 2`,
  );
  // Token names are not unique: each live row reads with its own holder, so a name bound to two holders is listed once per holder.
  return r.rows.map((c) => ({ kind: c.kind, id: c.id, name: c.name, member: c.member_id, unscoped: c.scoped === false }));
}

async function enabledMembers(engine: Pick<Engine, "query">): Promise<Array<{ id: string; display_name: string | null }>> {
  // scope: operator-only the enabled members' ids and names for the admin panel's member filter
  const r = await engine.query<{ id: string; display_name: string | null }>(`SELECT id, display_name FROM members WHERE status = 'enabled' ORDER BY id`);
  return r.rows;
}

/** What `cred` reads through collections, collection by collection, and why: an open collection (all open) or a grant. */
function credentialView(rows: CollectionRows, c: LiveCredential) {
  const mode = rows.scopes.get(`${c.kind}:${c.id}`) ?? null;
  const ceiling = collectionCeiling(rows, c.member);
  const grants = [...rows.collections.keys()].filter((id) => rows.grants.has(grantKey(id, c))).sort();
  const reads: Array<{ collection: string; via: "open" | "grant" }> = [];
  if (mode !== null) {
    for (const [id, col] of rows.collections) {
      if (!ceiling.has(id)) continue;
      if (grants.includes(id)) reads.push({ collection: id, via: "grant" });
      else if (mode === "all_open" && col.visibility === "open") reads.push({ collection: id, via: "open" });
    }
  }
  reads.sort((a, b) => a.collection.localeCompare(b.collection));
  return { kind: c.kind, id: c.id, name: c.name, member: c.member, unscoped: c.unscoped, mode, grants, ceiling: [...ceiling].sort(), reads };
}

/** A key no collection holds back, and whose it is; `bearer` is the server's shared access key. */
interface FreeReader { kind: ScopedCredentialKind | "bearer"; id: string; name: string; member: string | null }

/**
 * Which sources each key without limits may read, by the rules a call of its
 * own goes through (mcp/dispatch.ts): refused while the brain serves several
 * people unless it is bound to one, then without the owner-only sources, the
 * mail, drive and chat it does not hold, and other members' private spaces.
 */
async function freeReaders(
  engine: Engine, brain: BrainAccess, held: MemberSources, creds: LiveCredential[], publicBearer: boolean,
): Promise<Map<string, FreeReader[]>> {
  const out = new Map<string, FreeReader[]>();
  // Fail-closed mode refuses a key without a list; the shared access key carries no grant to check, so it stays.
  const free: FreeReader[] = (tenantFailClosedEnabled() ? [] : creds.filter((c) => c.unscoped)).map((c) => ({ kind: c.kind, id: c.id, name: c.name, member: c.member }));
  if (publicBearer) free.push({ kind: "bearer", id: "public", name: "public bearer", member: null });
  const reach = new Map<string | null, readonly string[]>();
  for (const f of free) {
    if (f.member === null && (brain.serves.several || (f.kind !== "bearer" && memberRequired()))) continue;
    let sources = reach.get(f.member);
    if (sources === undefined) {
      const owner = f.member !== null && f.member === brain.ownerMember;
      const granted = owner ? undefined : (await narrowGroupOnlyScope(engine, narrowOwnerOnlyScope(undefined, brain, true), f.member)).scope;
      const isolation = isolationFor(held, { member: f.member, owner }, granted, brain.allSources);
      sources = narrowMemberScope(granted, isolation, brain.allSources) ?? brain.allSources;
      reach.set(f.member, sources);
    }
    for (const id of sources) {
      const at = out.get(id);
      if (at === undefined) out.set(id, [f]); else at.push(f);
    }
  }
  return out;
}

async function overview(engine: Engine, publicBearer: boolean): Promise<Record<string, unknown>> {
  const state = await readAccessState(engine);
  let rows: CollectionRows;
  try {
    rows = await readCollectionRows(engine);
  } catch (err) {
    console.error(`[collections] overview: rows not read: ${err instanceof Error ? err.message : String(err)}`);
    return { model: state.model, revision: state.revision, known: false, reason: "The collection tables could not be read, so nothing here can be changed." };
  }
  const records = await listCollections(engine);
  const sources = await engine.query<{ id: string; kind: string; collection_id: string | null }>(
    // scope: operator-only every source's id, kind and collection for the admin panel, never content
    `SELECT id, kind, collection_id FROM sources ORDER BY id`,
  );
  const kinds = new Map(sources.rows.map((s) => [s.id, s.kind]));
  const live = await liveCredentials(engine);
  const creds = live.map((c) => credentialView(rows, c));
  const brain = await readBrainAccess(engine);
  const held = await readMemberSources(engine, brain.serves.several);
  const free = await freeReaders(engine, brain, held, live, publicBearer);
  const readers = new Map<string, Array<{ kind: string; id: string; name: string; member: string | null; via: "open" | "grant" }>>();
  for (const c of creds) {
    for (const r of c.reads) readers.set(r.collection, [...(readers.get(r.collection) ?? []), { kind: c.kind, id: c.id, name: c.name, member: c.member, via: r.via }]);
  }
  return {
    model: state.model,
    revision: state.revision,
    known: true,
    owner: rows.owner,
    // Nothing is kept from the owner while the brain is one person's.
    owner_reads_members: !held.team || held.ownerReadsMembers,
    collections: records.map((c) => ({
      id: c.id,
      display_name: c.display_name,
      visibility: c.visibility,
      personal_member_id: c.personal_member_id,
      sources: c.sources.map((id) => ({ id, kind: kinds.get(id) ?? "" })),
      groups: c.grants.filter((g) => g.kind === "group").map((g) => g.id),
      readers: readers.get(c.id) ?? [],
    })),
    sources: sources.rows.map((s) => ({ ...s, also: free.get(s.id) ?? [] })),
    groups: (await listGroups(engine)).map((g) => ({ id: g.id, display_name: g.display_name ?? null })),
    members: await enabledMembers(engine),
    credentials: creds,
    // Who changed access last, for "Changed by X at T. Reload." after a 409.
    last_change: (await engine.query<{ actor: string; via: string; action: string; at: string }>(
      `SELECT actor, via, action, created_at::text AS at FROM collection_audit WHERE action <> 'pages_download' ORDER BY id DESC LIMIT 1`,
    )).rows[0] ?? null,
  };
}

async function whoReads(engine: Engine, sourceId: string): Promise<Response> {
  const src = await engine.query<{ id: string }>(`SELECT id FROM sources WHERE id = $1`, [sourceId]);
  if (src.rows.length === 0) return json({ error: "not_found", message: `unknown source "${sourceId}"` }, 404);
  const state = await readAccessState(engine);
  if (state.model !== "collections") {
    return json({ source_id: sourceId, model: state.model, known: false, reason: "Memrain still reads through per-credential lists until the switch." });
  }
  let rows: CollectionRows | null = null;
  try {
    rows = await readCollectionRows(engine);
  } catch (err) {
    console.error(`[collections] who-can-read ${sourceId}: rows not read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const creds = await liveCredentials(engine);
  const enabled = (await enabledMembers(engine)).map((m) => m.id);
  const scoped = creds.filter((c) => !c.unscoped);
  const who = whoCanRead(rows, sourceId, scoped, enabled);
  const name = new Map(creds.map((c) => [`${c.kind}:${c.id}`, c.name]));
  const groupsVia = (m: string) => (rows ? (rows.memberGroups.get(m) ?? []).filter((g) => rows!.grants.has(grantKey(who.collection!, { kind: "group", id: g }))) : []);
  const members: Array<{ id: string; via: "owner" | "personal" | "group"; groups: string[] }> =
    who.members.map((m) => ({ ...m, groups: m.via === "group" ? groupsVia(m.id) : [] }));
  // The owner reads a placed source inside its ceiling through the admin panel even when no chat of its own does,
  // and its own app reads its own personal and connector sources wherever they sit (memberAppSources).
  const owner = rows?.owner ?? null;
  const ownerReads = rows && owner !== null && enabled.includes(owner)
    && ((who.collection !== null && collectionCeiling(rows, owner).has(who.collection)) || (await memberAppSources(engine, owner)).includes(sourceId));
  if (ownerReads && !members.some((m) => m.id === owner)) members.unshift({ id: owner!, via: "owner", groups: [] });
  const out = {
    source_id: sourceId,
    model: state.model,
    known: who.known,
    collection: who.collection,
    members,
    credentials: who.credentials.map((c) => ({ ...c, name: name.get(`${c.kind}:${c.id}`) ?? c.id })),
    // Keys whose grant names no source are outside collections and may read every source, placed or not.
    unscoped: creds.filter((c) => c.unscoped).map((c) => c.name),
  };
  return json(out);
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await req.json();
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The dry_run / expected_revision part every change takes, or a 400 message. */
async function wideningOpts(req: Request, b: Record<string, unknown>, deps: AdminCollectionsDeps): Promise<WideningOpts | string> {
  if (b.dry_run !== undefined && typeof b.dry_run !== "boolean") return "dry_run must be a boolean";
  const rev = b.expected_revision;
  if (rev !== undefined && (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)) return "expected_revision must be a non-negative integer";
  const dryRun = b.dry_run === true;
  return {
    dryRun,
    who: ADMIN,
    ...(dryRun ? {} : { stepUpFresh: (await deps.sessionFresh?.(req)) ?? false }),
    ...(rev === undefined ? {} : { expectedRevision: rev as number }),
  };
}

function grantee(raw: unknown, allowGroup: boolean): Grantee | null {
  const g = (raw ?? {}) as { kind?: unknown; id?: unknown };
  const kinds = allowGroup ? ["group", "token", "client", "enrollment"] : ["token", "client", "enrollment"];
  if (!kinds.includes(String(g.kind)) || typeof g.id !== "string" || g.id.length === 0 || g.id.length > 200) return null;
  return { kind: g.kind as Grantee["kind"], id: g.id };
}

function segment(m: RegExpExecArray, i: number): string {
  return decodeURIComponent(m[i]!);
}

async function change(req: Request, p: string, engine: Engine, deps: AdminCollectionsDeps): Promise<Response | null> {
  const b = await readBody(req);
  if (!b) return bad("invalid JSON body");
  if (p === COLLECTIONS) {
    const { id, display_name: name, visibility } = b;
    if (typeof id !== "string" || typeof name !== "string" || (visibility !== "open" && visibility !== "restricted")) {
      return bad("body must be {id, display_name, visibility: open | restricted}");
    }
    return json({ collection: await createCollection(engine, { id, displayName: name, visibility }, ADMIN) }, 201);
  }
  const opts = await wideningOpts(req, b, deps);
  if (typeof opts === "string") return bad(opts);
  const col = COLLECTION_RE.exec(p);
  if (col) {
    const id = segment(col, 1);
    if (col[2] === "visibility") {
      if (b.visibility !== "open" && b.visibility !== "restricted") return bad("visibility is open or restricted");
      return json({ ok: true, dry_run: opts.dryRun, diff: await setCollectionVisibility(engine, id, b.visibility, opts) });
    }
    // Revoking a group's grant only narrows, so it stays open; granting one is refused.
    const g = grantee(b.grantee, col[2] === "revoke");
    if (!g) return bad(col[2] === "revoke" ? "grantee must be {kind: group | token | client | enrollment, id}" : "grantee must be {kind: token | client | enrollment, id}");
    const diff = col[2] === "grant" ? await grantCollection(engine, id, g, opts) : await revokeCollection(engine, id, g, opts);
    return json({ ok: true, dry_run: opts.dryRun, diff });
  }
  const mode = MODE_RE.exec(p);
  if (mode) {
    if (b.mode !== "all_open" && b.mode !== "selected") return bad("mode is all_open or selected");
    const list = b.collections;
    if (list !== undefined && (!Array.isArray(list) || list.length > MAX_COLLECTIONS || list.some((c) => typeof c !== "string" || c.length === 0 || c.length > 63))) {
      return bad(`collections must be an array of at most ${MAX_COLLECTIONS} collection ids`);
    }
    const cred = { kind: mode[1] as ScopedCredentialKind, id: segment(mode, 2) };
    const reads = { mode: b.mode as ScopeMode, ...(list === undefined ? {} : { collections: list as string[] }) };
    return json({ ok: true, dry_run: opts.dryRun, diff: await setCredentialReads(engine, cred, reads, opts) });
  }
  return null;
}

export async function handleAdminCollections(req: Request, url: URL, engine: Engine, deps: AdminCollectionsDeps): Promise<Response | null> {
  const p = url.pathname;
  try {
    if (p === COLLECTIONS && req.method === "GET") return json(await overview(engine, deps.publicBearer === true));
    const who = WHO_RE.exec(p);
    if (who) return req.method === "GET" ? await whoReads(engine, segment(who, 1)) : null;
    if (req.method !== "POST") return null;
    return await change(req, p, engine, deps);
  } catch (e) {
    if (e instanceof CollectionError) return collectionErrorResponse(e);
    if (e instanceof URIError) return bad("malformed path segment");
    throw e;
  }
}
