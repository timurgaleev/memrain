/**
 * Members: the people of a team brain.
 *
 * A member is a named person (`alice`). Personal access tokens, OAuth clients
 * and enrollment grants may be bound to one member. The token verifier asks
 * `memberAccess` for every credential that names a member, so one disabled or
 * removed member stops all of that person's keys in one place, on /mcp and
 * /ingest alike, while everyone else keeps working. A brain with no members
 * never reaches that query: unbound credentials verify exactly as before.
 *
 *   enabled ──disable──► disabled ──enable──► enabled
 *      │                    │
 *      └──────remove────────┴──► removed   (tombstone: email cleared, the id is
 *                                          never reused, never enabled again)
 *
 * `invited` is not stored: it is an enabled member that has not signed in yet
 * (no passkey, no web session, no credential ever used). It holds a seat all
 * the same. Disabling or removing a member ends its web sessions and unused
 * invites at once and, on a team brain, pauses the connector accounts of the
 * sources it holds and those it connected itself; enabling it again resumes
 * only the accounts the disable paused.
 *
 * A credential bound to a removed member stays bound: unbinding or rebinding
 * it would turn a key the operator meant to kill back into a working one, so
 * both are refused and the credential has to be revoked instead.
 *
 * Every change writes one member_audit row. The email is personal data: the
 * audit records that one was set, never the address.
 */
import { assertProvenanceForTeam, ProvenanceRequiredError } from "./member-isolation.ts";
import { forgetRepoLists } from "./connectors/repo-list-cache.ts";
import type { Engine } from "./engine/interface.ts";
import { settleHeldSource } from "./collection-holders.ts";
import { scopeIfNone } from "./collections.ts";
import { forgetAdvice } from "./digest/daemon.ts";
import { heldSources } from "./member-sources.ts";
import { forgetWebhookHashes } from "./webhooks/tokens.ts";

export const MEMBER_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

/** The group id the team surfaces name as the whole team. */
export const TEAM_GROUP = "team";

/**
 * MEMRAIN_REQUIRE_MEMBER: refuse every credential (on /mcp and /ingest) that is
 * not bound to a member. Environment-only, so the database cannot loosen it.
 */
export function memberRequired(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const v = env["MEMRAIN_REQUIRE_MEMBER"]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

export type MemberStatus = "enabled" | "disabled" | "removed";

/** The status as people see it: an enabled member that never signed in is `invited`. */
export type MemberState = "invited" | "active" | "disabled" | "removed";

export interface MemberRecord {
  id: string;
  display_name: string | null;
  email: string | null;
  status: MemberStatus;
  state: MemberState;
  personal_source_id: string | null;
  groups: string[];
  created_at: string | null;
  removed_at: string | null;
}

/** Who changed a member or a group, recorded as data only; it authorizes nothing. */
export interface MemberActor {
  actor: string;
  /** `app`: the member acting on its own credentials, on its own session. */
  via: "cli" | "admin_api" | "app";
}

export type MemberErrorCode =
  | "member_invalid"
  | "member_exists"
  | "member_retired"
  | "member_not_enabled"
  | "email_taken"
  | "credential_mixed"
  | "not_found"
  | "owner_source"
  | "provenance_required"
  | "source_shared"
  | "export_mismatch"
  | "connector_account_elsewhere"
  | "source_exists"
  | "credential_bound"
  | "credential_self_minted"
  | "owner_set"
  | "lite_single_member";

/** A refused member or group change; `code` maps to an HTTP status in the admin routes. */
export class MemberError extends Error {
  constructor(readonly code: MemberErrorCode, message: string) {
    super(message);
    this.name = "MemberError";
  }
}

export type CredentialKind = "token" | "client" | "enrollment";

export interface CredentialRef {
  kind: CredentialKind;
  /** A token's name, a client's client_id, an enrollment's id. */
  id: string;
}

/** A member or group id, validated. */
export function assertMemberId(raw: unknown, what: "member" | "group" = "member"): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (MEMBER_ID_RE.test(id)) return id;
  throw new MemberError(
    "member_invalid",
    `"${String(raw ?? "")}" is not a valid ${what} id: use 2-63 lower-case letters, digits or '-', starting with a letter or digit`,
  );
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+$/;

function assertEmail(raw: unknown): string {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const printable = [...email].every((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7F);
  if (email.length <= 254 && EMAIL_RE.test(email) && printable) return email;
  throw new MemberError("member_invalid", "not a valid email address (one @, no spaces, at most 254 characters)");
}

function iso(v: unknown): string | null {
  if (v == null) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function toRecord(row: Record<string, unknown>): MemberRecord {
  return {
    id: String(row.id),
    display_name: (row.display_name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    status: row.status as MemberStatus,
    state: row.state as MemberState,
    personal_source_id: (row.personal_source_id as string | null) ?? null,
    groups: Array.isArray(row.groups) ? (row.groups as string[]) : [],
    created_at: iso(row.created_at),
    removed_at: iso(row.removed_at),
  };
}

// scope: operator-only lists members; the state only asks whether each one ever signed in
const MEMBER_SELECT = `SELECT m.id, m.display_name, m.email, m.status, m.personal_source_id, m.created_at, m.removed_at,
  COALESCE((SELECT array_agg(gm.group_id ORDER BY gm.group_id) FROM group_members gm WHERE gm.member_id = m.id), '{}') AS groups,
  CASE WHEN m.status <> 'enabled' THEN m.status
       WHEN EXISTS (SELECT 1 FROM member_passkeys p WHERE p.member_id = m.id)
         OR EXISTS (SELECT 1 FROM member_web_sessions s WHERE s.member_id = m.id)
         OR EXISTS (SELECT 1 FROM access_tokens a WHERE a.member_id = m.id AND a.last_used_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_enrollments e ON t.grant_bound AND e.id = t.grant_id WHERE e.member_id = m.id)
         OR EXISTS (SELECT 1 FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id WHERE c.member_id = m.id)
       THEN 'active' ELSE 'invited' END AS state
  FROM members m`;

export async function getMember(engine: Engine, id: string): Promise<MemberRecord | null> {
  const r = await engine.query<Record<string, unknown>>(`${MEMBER_SELECT} WHERE m.id = $1`, [id]);
  return r.rows[0] ? toRecord(r.rows[0]) : null;
}

export async function listMembers(engine: Engine, opts: { includeRemoved?: boolean } = {}): Promise<MemberRecord[]> {
  const r = await engine.query<Record<string, unknown>>(
    `${MEMBER_SELECT}${opts.includeRemoved ? "" : " WHERE m.status <> 'removed'"} ORDER BY m.id`,
  );
  return r.rows.map(toRecord);
}

export interface MemberPage {
  members: MemberRecord[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  next_cursor: string | null;
}

/**
 * One page of members in id order, for the admin panel. `query` keeps the
 * members whose id, display name or email contains it, case-insensitively.
 * `cursor` is the last id of the previous page; anything else starts over.
 */
export async function listMembersPage(
  engine: Engine,
  opts: { includeRemoved?: boolean; limit: number; cursor?: string | null; query?: string | null },
): Promise<MemberPage> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit), 500));
  const cursor = opts.cursor && MEMBER_ID_RE.test(opts.cursor) ? opts.cursor : null;
  const q = opts.query?.trim() ?? "";
  const like = q === "" ? null : `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
  const r = await engine.query<Record<string, unknown>>(
    `${MEMBER_SELECT}
      WHERE ($1::boolean OR m.status <> 'removed') AND ($2::text IS NULL OR m.id > $2)
        AND ($3::text IS NULL OR m.id LIKE $3 OR lower(COALESCE(m.display_name, '')) LIKE $3 OR lower(COALESCE(m.email, '')) LIKE $3)
      ORDER BY m.id LIMIT $4`,
    [opts.includeRemoved === true, cursor, like, limit + 1],
  );
  const members = r.rows.slice(0, limit).map(toRecord);
  return { members, next_cursor: r.rows.length > limit ? members.at(-1)!.id : null };
}

export async function existingMember(engine: Engine, raw: unknown): Promise<MemberRecord> {
  const id = assertMemberId(raw);
  const member = await getMember(engine, id);
  if (!member) throw new MemberError("not_found", `no member "${id}" (list them with: memrain member list)`);
  return member;
}

export async function writeMemberAudit(
  engine: Engine,
  who: MemberActor,
  entry: { memberId?: string; groupId?: string; action: string; detail?: Record<string, unknown> },
): Promise<void> {
  await engine.query(
    `INSERT INTO member_audit (member_id, group_id, action, actor, via, detail) VALUES ($1, $2, $3, $4, $5, $6::text::jsonb)`,
    [entry.memberId ?? null, entry.groupId ?? null, entry.action, who.actor, who.via, JSON.stringify(entry.detail ?? {})],
  );
}

async function assertEmailFree(engine: Engine, email: string, memberId: string): Promise<void> {
  const r = await engine.query<{ id: string }>(
    `SELECT id FROM members WHERE lower(email) = $1 AND status <> 'removed' AND id <> $2`,
    [email, memberId],
  );
  if (r.rows[0]) throw new MemberError("email_taken", `member "${r.rows[0].id}" already declares that email`);
}

/** The personal source `addMember` creates on request: `person-<member>`, as hosting provisions the owner's. */
export function newPersonalSourceId(memberId: string): string {
  return `person-${memberId}`;
}

// The source id shape the daemon controls accept (core/daemons/status.ts).
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Runs inside the transaction that adds or enables a member, after the lock
 * below: it sees the enabled members every concurrent add and enable left, and
 * throws to refuse the change.
 */
export type MemberChangeGate = (tx: Engine) => Promise<void>;

/** Serializes every change that can add an enabled member, so a gate never reads a count another one is about to raise. */
async function lockEnabledMembers(tx: Pick<Engine, "query">): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('memrain:enabled-members'))`);
}

const LITE_SINGLE_MEMBER = "Lite holds one member, the owner; teams need Memrain Pro";

/**
 * Lite serves one person. An add is refused while any member that is not
 * removed exists, and an enable while another member is enabled; members a
 * Pro database already holds stay as they are. Callers run it under
 * lockEnabledMembers, so two concurrent adds cannot both pass.
 */
async function assertSingleMember(tx: Pick<Engine, "query">, change: { add: true } | { enable: string }): Promise<void> {
  const r = "add" in change
    ? await tx.query<{ id: string }>(`SELECT id FROM members WHERE status <> 'removed' ORDER BY id LIMIT 1`)
    : await tx.query<{ id: string }>(`SELECT id FROM members WHERE status = 'enabled' AND id <> $1 ORDER BY id LIMIT 1`, [change.enable]);
  const other = r.rows[0]?.id;
  if (other === undefined) return;
  const what = "add" in change ? `member "${other}" already exists` : `member "${other}" is enabled`;
  throw new MemberError("lite_single_member", `${LITE_SINGLE_MEMBER}: ${what}. To replace it, remove it first.`);
}

export async function addMember(
  engine: Engine,
  rawId: unknown,
  opts: { displayName?: string; email?: string; personalSource?: string; createPersonalSource?: boolean; gate?: MemberChangeGate },
  who: MemberActor,
): Promise<MemberRecord> {
  const id = assertMemberId(rawId);
  const email = opts.email === undefined ? null : assertEmail(opts.email);
  if (opts.createPersonalSource && opts.personalSource !== undefined) {
    throw new MemberError("member_invalid", "name an existing personal source or create a new one, not both");
  }
  const created = opts.createPersonalSource ? newPersonalSourceId(id) : null;
  if (created !== null && !SOURCE_ID_RE.test(created)) {
    throw new MemberError("member_invalid", `member id "${id}" is too long for a personal source id (${created}); choose a shorter id`);
  }
  const existing = await getMember(engine, id);
  if (existing?.status === "removed") {
    throw new MemberError("member_retired", `member id "${id}" was removed and can never be reused; choose a new id`);
  }
  if (existing) throw new MemberError("member_exists", `member "${id}" already exists (${existing.status})`);
  if (email !== null) await assertEmailFree(engine, email, id);
  if (opts.personalSource !== undefined) {
    const src = await engine.query<{ connector: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = s.id) AS connector FROM sources s WHERE s.id = $1`,
      [opts.personalSource],
    );
    if (src.rows.length === 0) throw new MemberError("not_found", `unknown source "${opts.personalSource}"`);
    if (src.rows[0]!.connector) {
      throw new MemberError("source_shared", `source "${opts.personalSource}" is a member's connector source, so it is nobody's personal source`);
    }
  }
  if (created !== null && (await engine.query(`SELECT 1 FROM sources WHERE id = $1`, [created])).rows.length > 0) {
    throw new MemberError("source_exists", `source "${created}" already exists and is never taken over as a new member's personal source`);
  }
  // Checked before the team checks too, so a second person gets this answer rather than a provenance one.
  await assertSingleMember(engine, { add: true });
  await assertTeamReady(engine);
  const personalSource = created ?? opts.personalSource ?? null;
  await engine.transaction(async (tx) => {
    await lockEnabledMembers(tx);
    await assertSingleMember(tx, { add: true });
    await opts.gate?.(tx);
    if (created !== null) {
      // Not registerSource: its upsert would rewrite a source registered with this id since the check above.
      const inserted = await tx.query(
        `INSERT INTO sources (id, kind, path_prefix, sync_policy, indexed_policy, rate_limit_per_minute, respect_quiet_hours, boost_weight, federated)
         VALUES ($1, 'other', $2, 'synced', 'verbatim', 60, FALSE, 1.0, TRUE)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [created, `tenant:${created}`],
      );
      if (inserted.rows.length === 0) {
        throw new MemberError("source_exists", `source "${created}" already exists and is never taken over as a new member's personal source`);
      }
    }
    await tx.query(
      `INSERT INTO members (id, display_name, email, personal_source_id) VALUES ($1, $2, $3, $4)`,
      [id, opts.displayName ?? null, email, personalSource],
    );
    await writeMemberAudit(tx, who, {
      memberId: id,
      action: "add",
      detail: { email_set: email !== null, personal_source_id: personalSource, ...(created !== null ? { personal_source_created: true } : {}) },
    });
    if (personalSource !== null) await settleHeldSource(tx, personalSource, who);
  });
  return (await getMember(engine, id))!;
}

/**
 * Before a member is added or enabled: when the brain then serves several
 * people (one more enabled member reaches two, or access.serves = several),
 * every derived row's origin must be recorded, or the change is refused
 * (core/member-isolation.ts assertProvenanceForTeam).
 */
async function assertTeamReady(engine: Engine): Promise<void> {
  const r = await engine.query<{ team: boolean }>(
    `SELECT ((SELECT count(*) FROM members WHERE status = 'enabled') + 1 >= 2 OR memrain_brain_serves_several()) AS team`);
  if (r.rows[0]?.team !== true) return;
  try {
    await assertProvenanceForTeam(engine);
  } catch (e) {
    if (e instanceof ProvenanceRequiredError) throw new MemberError("provenance_required", e.message);
    throw e;
  }
}

/** The owner's own source (groups.ts OWNER_SOURCE_ID, which imports this module). */
const OWNER_SOURCE = "default";

/** Why a connector account was paused by a member change; an enable resumes only `member_disabled`. */
const PAUSED_BY_DISABLE = "member_disabled";
const PAUSED_BY_REMOVE = "member_removed";

/**
 * Whether a member change pauses connectors: only on a brain that serves
 * several people (two or more enabled members, or access.serves = several,
 * read before the change). A personal brain keeps its connectors syncing
 * exactly as before.
 */
async function pausesConnectors(tx: Pick<Engine, "query">): Promise<boolean> {
  const r = await tx.query<{ several: boolean }>(`SELECT memrain_brain_serves_several() AS several`);
  return r.rows[0]?.several === true;
}

/**
 * Lock the member row as every member change does first: a write of the
 * member's own in flight holds it shared (core/member-write-guard.ts), so the
 * change waits for that write, and a later one sees the new status.
 */
export async function lockMemberRow(tx: Pick<Engine, "query">, memberId: string): Promise<void> {
  await tx.query(`SELECT id FROM members WHERE id = $1 FOR UPDATE`, [memberId]);
}

/**
 * What a disable or a removal ends at once rather than on the member's next
 * request: its web sessions, its unused invites, and, on a team brain, the
 * sync of the connector accounts on the sources it holds or that it connected
 * (paused, so an enable can resume them). Credentials stay as they are: the verifier refuses them
 * while the member is not enabled. Returns what it ended, for the audit row.
 */
async function endLiveAccess(
  tx: Pick<Engine, "query">,
  member: MemberRecord,
  reason: typeof PAUSED_BY_DISABLE | typeof PAUSED_BY_REMOVE,
  pause: boolean,
): Promise<Record<string, unknown>> {
  const sessions = await tx.query(
    `UPDATE member_web_sessions SET revoked_at = now() WHERE member_id = $1 AND revoked_at IS NULL RETURNING id_hash`,
    [member.id],
  );
  const invites = await tx.query(
    `UPDATE member_invites SET revoked_at = now() WHERE member_id = $1 AND used_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [member.id],
  );
  // Her Telegram chats and unused link codes go: after an enable she links and confirms a chat again herself.
  await tx.query(`DELETE FROM telegram_chats WHERE member_id = $1`, [member.id]);
  await tx.query(`DELETE FROM telegram_link_codes WHERE member_id = $1`, [member.id]);
  await forgetAdvice(tx, member.id);
  // The owner's source, or one another enabled member also names, is not this member's alone to pause.
  const paused = !pause ? [] : (await tx.query<{ id: string }>(
    // scope: operator-only pauses the connector accounts of the one member being disabled
    `UPDATE connector_accounts a SET status = 'paused', status_reason = $2, updated_at = now()
      WHERE (a.member_id = $1 OR a.source_id = ANY($3::text[])) AND a.source_id <> $4 AND a.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM members o WHERE o.personal_source_id = a.source_id AND o.id <> $1 AND o.status = 'enabled')
      RETURNING a.id`,
    [member.id, reason, await heldSources(tx, member.id), OWNER_SOURCE],
  )).rows.map((r) => String(r.id)).sort();
  forgetRepoLists(paused);
  return { sessions_revoked: sessions.rows.length, invites_revoked: invites.rows.length, connector_accounts_paused: paused };
}

async function setStatus(engine: Engine, rawId: unknown, status: "enabled" | "disabled", who: MemberActor, gate?: MemberChangeGate): Promise<MemberRecord> {
  const member = await existingMember(engine, rawId);
  if (member.status === "removed") {
    throw new MemberError("member_retired", `member "${member.id}" was removed; add a new member id instead`);
  }
  if (member.status === status) return member;
  if (status === "enabled") {
    await assertSingleMember(engine, { enable: member.id });
    await assertTeamReady(engine);
  }
  await engine.transaction(async (tx) => {
    if (status === "enabled") {
      await lockEnabledMembers(tx);
      await assertSingleMember(tx, { enable: member.id });
      await gate?.(tx);
    }
    await lockMemberRow(tx, member.id);
    const pause = status === "disabled" && await pausesConnectors(tx);
    await tx.query(`UPDATE members SET status = $2, updated_at = now() WHERE id = $1 AND status <> 'removed'`, [member.id, status]);
    if (status === "disabled") {
      await writeMemberAudit(tx, who, { memberId: member.id, action: "disable", detail: await endLiveAccess(tx, member, PAUSED_BY_DISABLE, pause) });
      return;
    }
    // Only what a disable paused is resumed, so a personal brain (which pauses nothing) is unchanged.
    const resumed = (await tx.query<{ id: string }>(
      // scope: operator-only resumes the accounts the disable of this one member paused
      `UPDATE connector_accounts SET status = 'active', status_reason = NULL, updated_at = now()
        WHERE (member_id = $1 OR source_id = ANY($2::text[])) AND status = 'paused' AND status_reason = $3 RETURNING id`,
      [member.id, await heldSources(tx, member.id), PAUSED_BY_DISABLE],
    )).rows.map((r) => String(r.id)).sort();
    await writeMemberAudit(tx, who, { memberId: member.id, action: "enable", ...(resumed.length > 0 ? { detail: { connector_accounts_resumed: resumed } } : {}) });
  });
  // Her webhook URLs are live again (or no longer): the hook's in-memory copy of the live hashes is stale.
  forgetWebhookHashes(engine);
  return (await getMember(engine, member.id))!;
}

export const disableMember = (engine: Engine, id: unknown, who: MemberActor) => setStatus(engine, id, "disabled", who);
export const enableMember = (engine: Engine, id: unknown, who: MemberActor, gate?: MemberChangeGate) => setStatus(engine, id, "enabled", who, gate);

/** Live credentials bound to `memberId`: tokens by name, clients and enrollments by id. */
export async function boundCredentials(engine: Engine, memberId: string): Promise<CredentialRef[]> {
  const r = await engine.query<{ kind: CredentialKind; id: string }>(
    // scope: operator-only lists the credentials of one member for the operator
    `SELECT DISTINCT 'token' AS kind, name AS id FROM access_tokens WHERE member_id = $1 AND revoked_at IS NULL
     UNION ALL
     SELECT 'client' AS kind, client_id AS id FROM oauth_clients WHERE member_id = $1 AND deleted_at IS NULL
     UNION ALL
     SELECT 'enrollment' AS kind, id FROM oauth_enrollments WHERE member_id = $1 AND revoked_at IS NULL
     ORDER BY 1, 2`,
    [memberId],
  );
  return r.rows.map((x) => ({ kind: x.kind, id: x.id }));
}

export interface MemberRemoval {
  member: MemberRecord;
  /** Credentials that stay bound to the tombstone and are refused from now on. */
  bound_credentials: CredentialRef[];
}

export async function removeMember(engine: Engine, rawId: unknown, who: MemberActor): Promise<MemberRemoval> {
  const member = await existingMember(engine, rawId);
  const bound = await boundCredentials(engine, member.id);
  if (member.status === "removed") return { member, bound_credentials: bound };
  await engine.transaction(async (tx) => {
    await lockMemberRow(tx, member.id);
    const pause = await pausesConnectors(tx);
    await tx.query(
      `UPDATE members SET status = 'removed', removed_at = now(), email = NULL, updated_at = now() WHERE id = $1`,
      [member.id],
    );
    await tx.query(`DELETE FROM group_members WHERE member_id = $1`, [member.id]);
    const ended = await endLiveAccess(tx, member, PAUSED_BY_REMOVE, pause);
    await writeMemberAudit(tx, who, {
      memberId: member.id,
      action: "remove",
      detail: { groups: member.groups, bound_credentials: bound, ...ended },
    });
  });
  return { member: (await getMember(engine, member.id))!, bound_credentials: bound };
}

const CREDENTIAL_TABLE: Record<CredentialKind, { table: string; key: string; live: string }> = {
  token: { table: "access_tokens", key: "name", live: "revoked_at IS NULL" },
  client: { table: "oauth_clients", key: "client_id", live: "deleted_at IS NULL" },
  enrollment: { table: "oauth_enrollments", key: "id", live: "revoked_at IS NULL" },
};

export interface BindResult {
  kind: CredentialKind;
  id: string;
  member_id: string | null;
  previous_member_id: string | null;
  /** Live rows changed: a token name may cover several. */
  rows: number;
}

/** A key or enrollment a member made for itself in Memrain Pro's member app (recorded with via='app'). */
async function mintedInApp(tx: Pick<Engine, "query">, target: CredentialRef): Promise<boolean> {
  const r = await tx.query(
    `SELECT 1 FROM member_audit
      WHERE via = 'app' AND action = 'bind' AND detail->'credential'->>'kind' = $1 AND detail->'credential'->>'id' = $2 LIMIT 1`,
    [target.kind, target.id],
  );
  return r.rows.length > 0;
}

/**
 * Bind one credential to `memberId`, or unbind it with null. The member must
 * be enabled. A credential already bound to a removed member is never moved:
 * that would revive a key its removal was meant to kill, nor is a key a member
 * made in /app taken from her. `expectedMember`
 * makes the change apply only while the credential is still bound to that
 * member (null: to nobody), checked under the row lock, so a stale caller
 * cannot undo a rebind or move a key someone else holds by now.
 */
export async function bindCredential(
  engine: Engine,
  memberId: string | null,
  target: CredentialRef,
  who: MemberActor,
  opts: { expectedMember?: string | null } = {},
): Promise<BindResult> {
  const spec = CREDENTIAL_TABLE[target.kind];
  if (!spec) throw new MemberError("member_invalid", `unknown credential kind "${String(target.kind)}"`);
  if (memberId !== null) {
    const member = await existingMember(engine, memberId);
    if (member.status !== "enabled") {
      throw new MemberError("member_not_enabled", `member "${member.id}" is ${member.status}; only an enabled member can be bound`);
    }
  }
  return engine.transaction((tx) => bindCredentialIn(tx, memberId, target, who, opts));
}

/** `bindCredential` inside the caller's transaction, for a credential made in it. */
export async function bindCredentialIn(
  tx: Engine,
  memberId: string | null,
  target: CredentialRef,
  who: MemberActor,
  opts: { expectedMember?: string | null } = {},
): Promise<BindResult> {
  const spec = CREDENTIAL_TABLE[target.kind];
  if (memberId !== null) {
    // Checked again under the member's lock: a disable may have ended the member meanwhile.
    const now = (await tx.query<{ status: MemberStatus }>(`SELECT status FROM members WHERE id = $1 FOR SHARE`, [memberId])).rows[0]?.status;
    if (now !== "enabled") throw new MemberError("member_not_enabled", `member "${memberId}" is ${now ?? "gone"}; only an enabled member can be bound`);
  }
  const locked = await tx.query<{ member_id: string | null; status: MemberStatus | null }>(
    // scope: operator-only binds a credential the operator names
    `SELECT c.member_id, m.status FROM ${spec.table} c LEFT JOIN members m ON m.id = c.member_id
      WHERE c.${spec.key} = $1 AND c.${spec.live} FOR UPDATE OF c`,
    [target.id],
  );
  if (locked.rows.length === 0) throw new MemberError("not_found", `no live ${target.kind} "${target.id}"`);
  // Each member's audit names the one previous holder; live rows of one
  // token name held by two people would leave the second history silent.
  if (new Set(locked.rows.map((r) => r.member_id).filter((m) => m !== null)).size > 1) {
    throw new MemberError(
      "credential_mixed",
      `the live rows of ${target.kind} "${target.id}" are bound to different members; revoke the extra ones first`,
    );
  }
  const previous = locked.rows.find((r) => r.member_id !== null)?.member_id ?? null;
  if (opts.expectedMember === null && previous !== null) {
    throw new MemberError("credential_bound", `${target.kind} "${target.id}" is bound to a member since the list was read; nothing changed`);
  }
  if (typeof opts.expectedMember === "string" && locked.rows.some((r) => r.member_id !== opts.expectedMember)) {
    throw new MemberError("not_found", `${target.kind} "${target.id}" is not bound to member "${opts.expectedMember}"`);
  }
  if (previous !== null && memberId !== previous && await mintedInApp(tx, target)) {
    throw new MemberError(
      "credential_self_minted",
      `${target.kind} "${target.id}" was made by member "${previous}" in /app and stays that member's; revoke it, or offboard the member, instead`,
    );
  }
  if (locked.rows.some((r) => r.status === "removed") && memberId !== previous) {
    throw new MemberError(
      "member_retired",
      `${target.kind} "${target.id}" belongs to a removed member; revoke it instead of moving it`,
    );
  }
  const changed = await tx.query<{ n: number }>(
    // scope: operator-only binds a credential the operator names
    `WITH u AS (UPDATE ${spec.table} SET member_id = $2 WHERE ${spec.key} = $1 AND ${spec.live} RETURNING 1)
     SELECT count(*)::int AS n FROM u`,
    [target.id, memberId],
  );
  const auditMember = memberId ?? previous;
  if (auditMember !== null && memberId !== previous) {
    await writeMemberAudit(tx, who, {
      memberId: auditMember,
      action: memberId === null ? "unbind" : "bind",
      detail: { credential: { kind: target.kind, id: target.id }, previous_member_id: previous },
    });
    if (memberId !== null && previous !== null) {
      await writeMemberAudit(tx, who, {
        memberId: previous,
        action: "unbind",
        detail: { credential: { kind: target.kind, id: target.id }, next_member_id: memberId },
      });
    }
  }
  // An app or a code may have no scope yet, and would read nothing for its person either.
  if (memberId !== null && target.kind !== "token") await scopeIfNone(tx, target, who);
  return {
    kind: target.kind,
    id: target.id,
    member_id: memberId,
    previous_member_id: previous,
    rows: Number(changed.rows[0]?.n ?? 0),
  };
}

export interface MemberAuditRow {
  id: number;
  member_id: string | null;
  group_id: string | null;
  action: string;
  actor: string;
  via: string;
  detail: Record<string, unknown>;
  created_at: string | null;
}

export async function listMemberAudit(
  engine: Engine,
  opts: { memberId?: string; groupId?: string; limit?: number } = {},
): Promise<MemberAuditRow[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.memberId !== undefined) {
    params.push(opts.memberId);
    where.push(`member_id = $${params.length}`);
  }
  if (opts.groupId !== undefined) {
    params.push(opts.groupId);
    where.push(`group_id = $${params.length}`);
  }
  params.push(Math.min(Math.max(opts.limit ?? 100, 1), 1000));
  const r = await engine.query<Record<string, unknown>>(
    `SELECT id, member_id, group_id, action, actor, via, detail, created_at FROM member_audit
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT $${params.length}`,
    params,
  );
  return r.rows.map((row) => ({
    id: Number(row.id),
    member_id: (row.member_id as string | null) ?? null,
    group_id: (row.group_id as string | null) ?? null,
    action: String(row.action),
    actor: String(row.actor),
    via: String(row.via),
    detail: (typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail ?? {}) as Record<string, unknown>,
    created_at: iso(row.created_at),
  }));
}

export interface MemberAccess {
  /** The member the credential acts as. */
  memberId: string;
  /** Set when any member the credential names may not use it. */
  refused: { memberId: string; reason: "disabled" | "removed" | "missing" | "malformed" } | null;
}

/**
 * The verify join. `bound` lists the member ids a credential names, most
 * specific first (an enrollment's member, then its client's); null entries
 * are unbound. Returns null when nothing is bound, without a query, so a
 * brain with no members verifies exactly as before. Any named member that is
 * not enabled refuses the credential; the first one is the member it acts as.
 * What it reads comes from its collections (core/collection-access.ts).
 */
export async function memberAccess(engine: Pick<Engine, "query">, bound: readonly unknown[]): Promise<MemberAccess | null> {
  const named = bound.filter((id) => id !== null && id !== undefined);
  if (named.length === 0) return null;
  if (named.some((id) => typeof id !== "string" || !MEMBER_ID_RE.test(id))) return memberAccessFrom(bound, new Map());
  return memberAccessFrom(bound, await readMemberRows(engine, named as string[]));
}

/** What the verify join reads of a member: its status. */
export interface MemberRow {
  id: string;
  status: MemberStatus;
}

/** The member columns the verify join reads, as a SELECT over `members m` that the caller ends with its own WHERE. */
// scope: upstream the verifier resolves the grant of the credential being verified
export const MEMBER_ROWS_SELECT = `SELECT m.id, m.status FROM members m`;

/** The member rows for `ids`, in one statement, for `memberAccessFrom`. */
export async function readMemberRows(engine: Pick<Engine, "query">, ids: readonly string[]): Promise<Map<string, MemberRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const r = await engine.query<MemberRow>(
    // scope: upstream the verifier resolves the grant of the credential being verified
    `${MEMBER_ROWS_SELECT} WHERE m.id = ANY($1::text[])`,
    [unique],
  );
  return new Map(r.rows.map((row) => [row.id, row]));
}

/** `memberAccess` over member rows already read (`readMemberRows` for every id `bound` names). Pure. */
export function memberAccessFrom(bound: readonly unknown[], byId: ReadonlyMap<string, MemberRow>): MemberAccess | null {
  const named = bound.filter((id) => id !== null && id !== undefined);
  if (named.length === 0) return null;
  const effective = String(named[0]);
  const malformed = named.find((id) => typeof id !== "string" || !MEMBER_ID_RE.test(id));
  if (malformed !== undefined) return { memberId: effective, refused: { memberId: String(malformed), reason: "malformed" } };
  for (const id of new Set(named as string[])) {
    const row = byId.get(id);
    if (!row) return { memberId: effective, refused: { memberId: id, reason: "missing" } };
    if (row.status !== "enabled") return { memberId: effective, refused: { memberId: id, reason: row.status } };
  }
  return { memberId: effective, refused: null };
}

/**
 * `memberAccess` and `throughMember` as one SQL condition, for a count over many
 * credentials: false for one the verifier refuses. `bound` lists the SQL
 * expressions that hold the member ids a credential names.
 */
export function membersAllow(...bound: string[]): string {
  const ids = `unnest(ARRAY[${bound.join(", ")}]) AS named(id)`;
  return `(NOT EXISTS (SELECT 1 FROM ${ids} JOIN members m ON m.id = named.id WHERE m.status <> 'enabled')` +
    (memberRequired() ? ` AND EXISTS (SELECT 1 FROM ${ids} WHERE named.id IS NOT NULL))` : ")");
}

/**
 * The verifier's member step over a resolved access, pure: why the credential
 * is refused (it names no member where one is required, or a member it names
 * may not use it), or its grant with the member it acts as. The grant's reads
 * are not changed here.
 */
export function throughMember<G extends { sourceId?: string; allowedSources?: string[] }>(
  grant: G,
  access: MemberAccess | null,
  required: boolean,
): { refused: string } | { grant: G & { memberId?: string } } {
  if (access === null && required) return { refused: "member_required: this brain accepts only credentials that belong to a member" };
  if (access?.refused) {
    return {
      refused: `member_disabled: this credential belongs to member "${access.refused.memberId}", which is ${access.refused.reason}; ` +
        "ask the brain operator to enable the member or rebind the credential",
    };
  }
  if (access === null) return { grant };
  return { grant: { ...grant, memberId: access.memberId } };
}
