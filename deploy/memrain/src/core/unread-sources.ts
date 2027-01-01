/**
 * Sources that hold live pages no live credential can read, and the explicit
 * step that opens one to the credentials the owner picks.
 *
 * A new source enters no credential's read set on its own, and nothing here
 * changes that: the owner is told and asked, never widened for. "Readable"
 * means what the verifier would hand a call today:
 *   - an active token, as `resolvePrincipal` resolves it (a token scoped to
 *     sources reads its collections; a disabled member's token reads nothing);
 *   - a live OAuth client in client tenant mode, through its own row, as
 *     `liveClientReadSources` reads it;
 *   - a redeemed, unrevoked enrollment of a live enrollment-mode client,
 *     through the enrollment's grant. An enrollment-mode client's own row
 *     grants nothing, since its sessions take the tenant from the enrollment.
 * A grant that names no source reads the default and the federated sources.
 *
 * The code corpus is left out (code tools read it by name), and so is a source
 * the owner marked private. That mark is a config row (`sources.private_ok.<id>`),
 * since sources has no settings column.
 *
 * Only credentials the owner holds are offered: unbound ones and the owner
 * member's. A member's credential is never offered, and a source a member
 * holds is never offered to the owner's credentials.
 */
import type { Engine } from "./engine/interface.ts";
import { effectiveReadSourceIds } from "./auth-info.ts";
import { readBrainAccess } from "./caller-access.ts";
import { legacyGrantFromRow, OAuthProvider, patGrantView, patSelect, type GrantActor, type VerifierColumns } from "./oauth-provider.ts";
import { clientGrant } from "./read-shared.ts";
import { MEMBER_ROWS_SELECT, memberAccessFrom, memberRequired, throughMember, type MemberRow } from "./members.ts";
import { federatedScopeFrom } from "./sources.ts";
import { heldByMember } from "./member-sources.ts";
import { assertLegacyListsWritable } from "./collection-holders.ts";
import { COLLECTION_ROWS_JSON, collectionReadSet, collectionRowsFrom, withCollectionReads } from "./collection-access.ts";

export const PRIVATE_OK_PREFIX = "sources.private_ok.";

export interface UnreadSource {
  id: string;
  kind: string;
  pages: number;
  /**
   * Collections mode only: the collection the source sits in, or null for none
   * (then no scoped credential reads it, whoever else might). Absent in legacy mode.
   */
  collection_id?: string | null;
}

/** One live credential and what it reads; `reads` undefined for a grant that names no source. */
export interface CredentialReads {
  kind: "token" | "client" | "enrollment";
  id: string;
  /** The member it acts as; null for one bound to nobody. */
  member: string | null;
  reads: string[] | undefined;
}

/**
 * What the schema holds, read from the catalog so no statement has to fail to
 * find out. The token columns are the verifier's own `VerifierColumns`, with
 * the fallback it takes when a column is missing; `permissions` is its
 * pre-`permissions` fallback. Null when a table or column the readership needs
 * and the verifier has no fallback for is missing (collections included): the
 * answer is unknown.
 */
interface ReadershipSchema {
  token: VerifierColumns;
  permissions: boolean;
  clientMember: boolean;
  enrollmentMember: boolean;
}

async function readershipSchema(engine: Pick<Engine, "query">): Promise<ReadershipSchema | null> {
  const r = await engine.query<{ c: string }>(
    `SELECT table_name || '.' || column_name AS c FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name IN ('access_tokens', 'oauth_clients', 'oauth_enrollments', 'members', 'sources', 'pages', 'access_state')`,
  );
  const has = new Set(r.rows.map((row) => row.c));
  const table = (t: string) => [...has].some((c) => c.startsWith(`${t}.`));
  const needed = ["access_tokens.revoked_at", "oauth_clients.tenant_mode", "oauth_clients.deleted_at", "oauth_enrollments.used_at",
    "oauth_enrollments.revoked_at", "sources.archived", "sources.federated", "pages.deleted_at", "access_state.model", "sources.collection_id"];
  if (!needed.every((c) => has.has(c))) return null;
  const members = has.has("access_tokens.member_id") || has.has("oauth_clients.member_id") || has.has("oauth_enrollments.member_id");
  if (members && !table("members")) return null;
  return {
    token: {
      members: has.has("access_tokens.member_id"),
      surface: has.has("access_tokens.tool_surface"),
      floor: has.has("access_tokens.min_trust"),
      // Expiry is the verifier's own check; the readership counts every live row as it did.
      expiry: false,
      access: false,
      // Which tools an app is shown first says nothing about what it reads.
      list: false,
    },
    permissions: has.has("access_tokens.permissions"),
    clientMember: has.has("oauth_clients.member_id"),
    enrollmentMember: has.has("oauth_enrollments.member_id"),
  };
}

interface ReadershipRows {
  tokens: Array<Record<string, unknown> & { id: number | string; member_id?: string | null }>;
  clients: Array<{ client_id: string; source_id: string | null; federated_read: string[] | null; member_id: string | null }>;
  enrollments: Array<{ id: string; source_id: string; federated_read: string[] | null; member_id: string | null; client_member_id: string | null }>;
  members: MemberRow[];
  sources: Array<{ id: string; federated: boolean }>;
  pages: UnreadSource[];
  collections: ReturnType<typeof collectionRowsFrom>;
}

const json = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;

/**
 * Every row the readership needs, in ONE statement, so it is one snapshot under
 * any isolation level and inside a caller's transaction alike (the health check
 * runs in the notifications sync's): a token revoked mid-read cannot count.
 * The column lists are the verifier's (`patSelect`, `MEMBER_ROWS_SELECT`), so
 * it reads what the verifier reads.
 */
async function readershipRows(engine: Pick<Engine, "query">, schema: ReadershipSchema): Promise<ReadershipRows> {
  const tok = schema.permissions ? patSelect(schema.token) : "id, name";
  const tokMember = schema.permissions && schema.token.members ? "member_id" : "NULL::text";
  const clientMember = (c: string) => (schema.clientMember ? `${c}.member_id` : "NULL::text");
  const r = await engine.query<Record<string, unknown>>(
    // scope: operator-only reads every live credential's grant and every source's page count, never content
    `WITH tok AS (SELECT ${tok}, ${tokMember} AS bound_member FROM access_tokens WHERE revoked_at IS NULL),
          cli AS (SELECT c.client_id, c.source_id, c.federated_read, ${clientMember("c")} AS member_id
                    FROM oauth_clients c WHERE c.deleted_at IS NULL AND c.tenant_mode = 'client'),
          enr AS (SELECT e.id, e.source_id, e.federated_read, ${schema.enrollmentMember ? "e.member_id" : "NULL::text"} AS member_id,
                         ${clientMember("c")} AS client_member_id
                    FROM oauth_enrollments e LEFT JOIN oauth_clients c ON c.client_id = e.client_id
                   WHERE e.revoked_at IS NULL AND e.used_at IS NOT NULL
                     AND EXISTS (SELECT 1 FROM oauth_clients ec
                                  WHERE ec.deleted_at IS NULL AND ec.tenant_mode = 'enrollment'
                                    AND (e.client_id IS NULL OR ec.client_id = e.client_id))),
          bound AS (SELECT bound_member AS id FROM tok UNION SELECT member_id FROM cli
                    UNION SELECT member_id FROM enr UNION SELECT client_member_id FROM enr)
     SELECT (SELECT COALESCE(json_agg(tok ORDER BY tok.id), '[]'::json) FROM tok) AS tokens,
            (SELECT COALESCE(json_agg(cli ORDER BY cli.client_id), '[]'::json) FROM cli) AS clients,
            (SELECT COALESCE(json_agg(enr ORDER BY enr.id), '[]'::json) FROM enr) AS enrollments,
            ${schema.token.members || schema.clientMember || schema.enrollmentMember
              ? `(SELECT COALESCE(json_agg(m), '[]'::json) FROM (${MEMBER_ROWS_SELECT} WHERE m.id IN (SELECT id FROM bound WHERE id IS NOT NULL)) m)`
              : "'[]'::json"} AS members,
            (SELECT COALESCE(json_agg(json_build_object('id', id, 'federated', federated)), '[]'::json) FROM sources) AS sources,
            (SELECT COALESCE(json_agg(p ORDER BY p.id), '[]'::json) FROM (
               SELECT s.id, s.kind, count(*)::int AS pages
                 FROM sources s JOIN pages pg ON pg.source_id = s.id AND pg.deleted_at IS NULL
                WHERE s.kind <> 'code' AND s.archived IS NOT TRUE
                  AND NOT EXISTS (SELECT 1 FROM config c WHERE c.key = $1 || s.id AND btrim(c.value) = '1')
                GROUP BY s.id, s.kind) p) AS pages,
            ${COLLECTION_ROWS_JSON} AS collections`,
    [PRIVATE_OK_PREFIX],
  );
  const row = r.rows[0] ?? {};
  return {
    tokens: json(row.tokens),
    clients: json(row.clients),
    enrollments: json(row.enrollments),
    members: json(row.members),
    sources: json(row.sources),
    pages: json<UnreadSource[]>(row.pages).map((p) => ({ id: p.id, kind: p.kind, pages: Number(p.pages) })),
    collections: collectionRowsFrom(row.collections),
  };
}

/**
 * Every live credential the verifier accepts, with its effective read set,
 * computed from one statement's rows (`readershipRows`) by the verifier's own
 * pure steps: `legacyGrantFromRow` and `clientGrant` for the grant,
 * `memberAccessFrom` and `throughMember` for the member refusals, and a scoped
 * grant reads exactly its collections (core/collection-access.ts). A token
 * answers what `resolvePrincipal` would, a client or an enrollment what
 * `liveClientReadSources` would; one they refuse is left out. Null when the
 * access state is not collections (the verifier then refuses every request).
 */
function readSetsFrom(rows: ReadershipRows): CredentialReads[] | null {
  const coll = rows.collections;
  if (coll.state?.model !== "collections") return null;
  const members = new Map(rows.members.map((m) => [m.id, m]));
  const required = memberRequired();
  const out: CredentialReads[] = [];
  const add = (kind: CredentialReads["kind"], id: string, cred: string, grant: { sourceId?: string; allowedSources?: string[] }, memberIds: unknown[]) => {
    const access = memberAccessFrom(memberIds, members);
    if ("refused" in throughMember(grant, access, required)) return;
    const reads = effectiveReadSourceIds(grant) === undefined
      ? undefined
      : effectiveReadSourceIds(withCollectionReads(grant, collectionReadSet(coll, { kind, id: cred, member: access?.memberId ?? null })));
    out.push({ kind, id, member: access?.memberId ?? null, reads });
  };
  for (const t of rows.tokens) add("token", String(t.id), String(t.name), legacyGrantFromRow(t), [t.member_id ?? null]);
  for (const c of rows.clients) add("client", c.client_id, c.client_id, clientGrant(c), [null, c.member_id ?? null]);
  for (const e of rows.enrollments) add("enrollment", e.id, e.id, clientGrant(e), [e.member_id ?? null, e.client_member_id ?? null]);
  return out;
}

/** Every live credential's read set, as the verifier decides it; null when the schema or the access state is one it cannot read. */
export async function credentialReadSets(engine: Pick<Engine, "query">): Promise<CredentialReads[] | null> {
  const schema = await readershipSchema(engine);
  return schema === null ? null : readSetsFrom(await readershipRows(engine, schema));
}

/**
 * Every live credential's read set now, and as it would be with one source's
 * federated or owner-only flag changed, from one snapshot; null when the
 * schema or the access state is one it cannot read.
 */
export async function credentialReadSetsAround(
  engine: Pick<Engine, "query">,
  sourceId: string,
  change: { federated?: boolean; owner_only?: boolean },
): Promise<{ before: CredentialReads[]; after: CredentialReads[] } | null> {
  const schema = await readershipSchema(engine);
  if (schema === null) return null;
  const rows = await readershipRows(engine, schema);
  const patch = <T extends Record<string, unknown>>(xs: T[]): T[] => xs.map((x) => (String(x.id) === sourceId ? { ...x, ...change } : x));
  const before = readSetsFrom(rows);
  const after = readSetsFrom({ ...rows, sources: patch(rows.sources) });
  return before === null || after === null ? null : { before, after };
}

/**
 * Sources holding at least one live page that no live credential reads; null
 * when the schema is not one the readership can be read from (unknown, so no
 * warning). Two statements, however many credentials and members there are.
 *
 * Once the brain reads through collections, a source in no collection is
 * listed whoever reads it (an unscoped credential may, no chat does: placing
 * it or marking it private is the owner's decision), and each listed source
 * names its collection, so a placed one is shown as "in X, but no chat holds X".
 */
export async function unreadSources(engine: Pick<Engine, "query">): Promise<UnreadSource[] | null> {
  const schema = await readershipSchema(engine);
  if (schema === null) return null;
  const rows = await readershipRows(engine, schema);
  const left = new Set(rows.pages.map((s) => s.id));
  if (left.size === 0) return [];
  const sets = readSetsFrom(rows);
  if (sets === null) return null;
  const coll = rows.collections;
  const unplaced = (id: string) => !coll.placement.has(id);
  const unscoped = federatedScopeFrom(rows.sources, undefined);
  for (const c of sets) {
    const reads = c.reads ?? unscoped;
    if (reads === undefined) {
      left.forEach((id) => { if (!unplaced(id)) left.delete(id); });
      continue;
    }
    for (const s of reads) if (!unplaced(s)) left.delete(s);
  }
  // A member's personal collection is read by that member's own app and chat, never granted on: not a stranded source.
  const found = rows.pages.filter((s) => left.has(s.id) && coll.collections.get(coll.placement.get(s.id) ?? "")?.personal == null);
  return found.map((s) => ({ ...s, collection_id: coll.placement.get(s.id) ?? null }));
}

export async function markSourcePrivate(engine: Pick<Engine, "query">, sourceId: string): Promise<void> {
  await engine.query(
    `INSERT INTO config (key, value) VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE SET value = '1', updated_at = now()`,
    [PRIVATE_OK_PREFIX + sourceId],
  );
}

/** Take back a private mark: the source is flagged again while no credential reads it. */
export async function unmarkSourcePrivate(engine: Pick<Engine, "query">, sourceId: string): Promise<boolean> {
  const r = await engine.query(`DELETE FROM config WHERE key = $1 RETURNING key`, [PRIVATE_OK_PREFIX + sourceId]);
  return r.rows.length > 0;
}

/** Sources marked private, with their kind. */
export async function privateSources(engine: Pick<Engine, "query">): Promise<Array<{ id: string; kind: string }>> {
  const r = await engine.query<{ id: string; kind: string }>(
    // scope: operator-only lists the sources the owner marked private, ids only
    `SELECT s.id, s.kind FROM sources s JOIN config c ON c.key = $1 || s.id AND btrim(c.value) = '1' ORDER BY s.id`,
    [PRIVATE_OK_PREFIX],
  );
  return r.rows;
}

export interface GrantCandidate {
  kind: "token" | "oauth";
  id: string;
  name: string;
  read_sources: string[];
}

export interface SourceCandidates {
  /** A member other than the owner holds the source (`heldByMember`): then nothing is offered. */
  held: boolean;
  /** That member, when the source names one directly (a member source or a personal source); null for a transfer. */
  member: string | null;
  candidates: GrantCandidate[];
}

/** The owner's live credentials that could be opened to `sourceId`. */
export async function grantCandidates(engine: Pick<Engine, "query">, sourceId: string): Promise<SourceCandidates> {
  const owner = (await readBrainAccess(engine)).ownerMember;
  const held = await engine.query<{ member_id: string }>(
    // scope: operator-only who holds one source
    `SELECT member_id FROM member_sources WHERE source_id = $1
     UNION SELECT id FROM members WHERE personal_source_id = $1`,
    [sourceId],
  );
  if (await heldByMember(engine, sourceId)) {
    return { held: true, member: held.rows.map((r) => r.member_id).find((m) => m !== owner) ?? null, candidates: [] };
  }
  const tokens = await engine.query<{ id: number | string; name: string; permissions: unknown; scopes: unknown }>(
    // scope: operator-only lists the owner's tokens and their grants
    `SELECT id, COALESCE(display_name, name) AS name, permissions, scopes FROM access_tokens
      WHERE revoked_at IS NULL AND (member_id IS NULL OR member_id = $1) ORDER BY 2, id`,
    [owner],
  );
  const clients = await engine.query<{ client_id: string; client_name: string | null; source_id: string | null; federated_read: string[] | null }>(
    // scope: operator-only lists the owner's client-mode OAuth clients and their grants
    `SELECT client_id, client_name, source_id, federated_read FROM oauth_clients
      WHERE deleted_at IS NULL AND tenant_mode = 'client' AND (member_id IS NULL OR member_id = $1)
      ORDER BY client_name, client_id`,
    [owner],
  );
  return {
    held: false,
    member: null,
    candidates: [
      ...tokens.rows.map((t): GrantCandidate => ({ kind: "token", id: String(t.id), name: t.name, read_sources: patGrantView(t).read_sources })),
      ...clients.rows.map((c): GrantCandidate => ({
        kind: "oauth",
        id: c.client_id,
        name: c.client_name ?? c.client_id,
        read_sources: c.federated_read && c.federated_read.length > 0 ? c.federated_read : c.source_id ? [c.source_id] : [],
      })),
    ],
  };
}

export class GrantSourceError extends Error {
  constructor(readonly code: "not_candidate" | "no_signer" | "reauth_required" | "revision_required", message: string) {
    super(message);
  }
}

/** A credential the owner picked, with the grant revision its preview showed (required to apply). */
export interface GrantChoice {
  kind: string;
  id: string;
  expected_revision?: number;
}

export interface GrantDiff {
  kind: "token" | "oauth";
  id: string;
  name: string;
  /** The grant revision now: the one to send back with an apply after a preview, the new one after an apply. */
  revision: number;
  before: string[];
  after: string[];
}

export interface GrantSourceOptions {
  dryRun: boolean;
  who: GrantActor;
  /** Whether the session holds a fresh step-up; an apply without one is refused. */
  stepUpFresh?: boolean;
  signPlan?: (canonical: string) => string;
}

const DIGITS = /^\d{1,18}$/;

/**
 * Append `sourceId` to each chosen credential's read set, all in one
 * transaction: every credential changes or none does. The source row and the
 * chosen credential rows are locked first, and the owner check
 * (`grantCandidates`) runs against what is locked, so a credential rebound to
 * a member or a source handed to one since the preview is refused. Tokens are
 * changed by id (`setPatReadSourcesById`), clients through `rescopeClientIn`.
 * An apply needs each credential's `expected_revision` from the preview; a
 * moved grant fails with `grant_conflict` and nothing is written.
 */
export async function grantSource(
  engine: Engine,
  sourceId: string,
  credentials: readonly GrantChoice[],
  opts: GrantSourceOptions,
): Promise<GrantDiff[]> {
  if (!opts.dryRun) {
    if (opts.stepUpFresh !== true) throw new GrantSourceError("reauth_required", "opening a source widens a grant and needs a fresh step-up");
    if (credentials.some((c) => c.expected_revision === undefined)) {
      throw new GrantSourceError("revision_required", "each credential needs the expected_revision its preview returned");
    }
    if (!opts.signPlan && credentials.some((c) => c.kind === "oauth")) throw new GrantSourceError("no_signer", "grant plan signing is not configured");
  }
  const notOffered = (c: { kind: string; id: string }) =>
    new GrantSourceError("not_candidate", `${c.kind} ${c.id} is not one of the owner's live credentials offered for this source`);
  const tokenIds = credentials.filter((c) => c.kind === "token").map((c) => c.id);
  const bad = credentials.find((c) => c.kind === "token" && !DIGITS.test(c.id));
  if (bad) throw notOffered(bad);
  const provider = new OAuthProvider({ engine });
  return engine.transaction(async (tx) => {
    await assertLegacyListsWritable(tx);
    // A member source or personal source names this row by foreign key, so the lock also holds off a new holder.
    await tx.query(`SELECT id FROM sources WHERE id = $1 FOR UPDATE`, [sourceId]);
    await tx.query(`SELECT id FROM access_tokens WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`, [tokenIds]);
    await tx.query(
      // scope: operator-only locks the clients the owner picked, by id
      `SELECT client_id FROM oauth_clients WHERE client_id = ANY($1::text[]) ORDER BY client_id FOR UPDATE`,
      [credentials.filter((c) => c.kind === "oauth").map((c) => c.id)],
    );
    const offered = (await grantCandidates(tx, sourceId)).candidates;
    const chosen = credentials.map((c) => {
      const hit = offered.find((o) => o.kind === c.kind && o.id === c.id);
      if (!hit) throw notOffered(c);
      return { ...hit, expected: c.expected_revision };
    });
    const out: GrantDiff[] = [];
    for (const c of chosen) {
      const read = c.read_sources.includes(sourceId) ? c.read_sources : [...c.read_sources, sourceId];
      if (c.kind === "token") {
        const changed = await provider.setPatReadSourcesById(tx, c.id, read, opts.who, {
          dryRun: opts.dryRun, ...(c.expected === undefined ? {} : { expectedRevision: c.expected }),
        });
        if (!changed) throw notOffered(c);
        const after = patGrantView({ permissions: { source_id: changed.after.source_id }, scopes: null }).read_sources;
        out.push({ kind: "token", id: c.id, name: c.name, revision: changed.revision, before: c.read_sources, after });
        continue;
      }
      const who = { actor: opts.who.actor, via: opts.who.via };
      const preview = await provider.rescopeClientIn(tx, c.id, { federatedRead: read }, {
        ...who, dryRun: true, ...(c.expected === undefined ? {} : { expectedRevision: c.expected }), ...(opts.signPlan ? { signPlan: opts.signPlan } : {}),
      });
      const result = opts.dryRun ? preview : await provider.rescopeClientIn(tx, c.id, { federatedRead: read }, {
        ...who, expectedRevision: preview.revision, signPlan: opts.signPlan!, expectedPlanHash: preview.planHash!, stepUpFresh: opts.stepUpFresh,
      });
      const after = result.after.federated_read ?? (result.after.source_id ? [result.after.source_id] : []);
      out.push({ kind: "oauth", id: c.id, name: c.name, revision: result.revision, before: c.read_sources, after });
    }
    return out;
  });
}
