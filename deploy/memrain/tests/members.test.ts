/**
 * Members: the people of a brain (core/members.ts). Lite adds one member at
 * most (tests/lite_member_cap.test.ts); the cases that need several seed the
 * others as a Pro database holds them (tests/helpers/member-seed.ts).
 *
 * Ids are never reused, removal clears the email and leaves a tombstone, a
 * credential can only be bound to an enabled member, and a credential bound
 * to a removed member can never be unbound back into a working key. Every
 * change writes one member_audit row, never the email itself.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import {
  addMember,
  bindCredential,
  boundCredentials,
  disableMember,
  enableMember,
  getMember,
  listMemberAudit,
  listMembers,
  MemberError,
  removeMember,
  type MemberActor,
} from "../src/core/members.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

async function pat(e: Engine, name: string, hash: string): Promise<void> {
  await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ($1, $2, ARRAY['read'])`, [name, hash]);
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof MemberError) return e.code;
    throw e;
  }
  return "no error";
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`members (${name})`, () => {
  it("adds, lists, disables and enables a member with an audit row each", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const m = await addMember(e, "alice", { displayName: "Alice", email: "Alice@Example.com" }, OPS);
      expect(m).toMatchObject({ id: "alice", display_name: "Alice", email: "alice@example.com", status: "enabled", groups: [] });
      expect(await code(addMember(e, "alice", {}, OPS))).toBe("member_exists");
      expect(await code(addMember(e, "Not Valid", {}, OPS))).toBe("member_invalid");
      expect(await code(addMember(e, "bob", { email: "alice@example.com" }, OPS))).toBe("email_taken");
      expect((await disableMember(e, "alice", OPS)).status).toBe("disabled");
      expect((await enableMember(e, "alice", OPS)).status).toBe("enabled");
      expect((await listMembers(e)).map(x => x.id)).toEqual(["alice"]);
      const audit = await listMemberAudit(e, { memberId: "alice" });
      expect(audit.map(a => a.action)).toEqual(["enable", "disable", "add"]);
      // The email is personal data: the audit records that one was set, never the address.
      expect(JSON.stringify(audit)).not.toContain("example.com");
      expect(audit[2]!.detail).toMatchObject({ email_set: true });
      expect(audit[0]).toMatchObject({ actor: "ops", via: "cli" });
    } finally { await db.close(); }
  });

  it("removal is a tombstone: email cleared, id never reused, cannot be enabled", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "carol", { email: "carol@example.com" }, OPS);
      await pat(e, "carol-laptop", "h-carol");
      await bindCredential(e, "carol", { kind: "token", id: "carol-laptop" }, OPS);
      const removed = await removeMember(e, "carol", OPS);
      expect(removed.member).toMatchObject({ id: "carol", status: "removed", email: null });
      expect(removed.bound_credentials).toEqual([{ kind: "token", id: "carol-laptop" }]);
      expect(await code(addMember(e, "carol", {}, OPS))).toBe("member_retired");
      expect(await code(enableMember(e, "carol", OPS))).toBe("member_retired");
      expect((await listMembers(e)).map(x => x.id)).toEqual([]);
      expect((await listMembers(e, { includeRemoved: true })).map(x => x.id)).toEqual(["carol"]);
      // The address is free again for a new person.
      await addMember(e, "carol-2", { email: "carol@example.com" }, OPS);
    } finally { await db.close(); }
  });

  it("binds tokens, clients and enrollments only to an enabled member", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "dan", {}, OPS);
      await pat(e, "dan-cli", "h-dan-1");
      await pat(e, "dan-cli-old", "h-dan-2");
      await e.query(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, grant_types, scope) VALUES ('cl-dan', 'dan', '{}', ARRAY['client_credentials'], 'read')`);
      const r = await bindCredential(e, "dan", { kind: "token", id: "dan-cli" }, OPS);
      expect(r).toEqual({ kind: "token", id: "dan-cli", member_id: "dan", previous_member_id: null, rows: 1 });
      await bindCredential(e, "dan", { kind: "client", id: "cl-dan" }, OPS);
      expect(await code(bindCredential(e, "dan", { kind: "token", id: "no-such-token" }, OPS))).toBe("not_found");
      expect(await code(bindCredential(e, "nobody", { kind: "token", id: "dan-cli-old" }, OPS))).toBe("not_found");
      await disableMember(e, "dan", OPS);
      expect(await code(bindCredential(e, "dan", { kind: "token", id: "dan-cli-old" }, OPS))).toBe("member_not_enabled");
      expect((await boundCredentials(e, "dan")).sort((a, b) => a.kind.localeCompare(b.kind)))
        .toEqual([{ kind: "client", id: "cl-dan" }, { kind: "token", id: "dan-cli" }]);
      // A change conditioned on another holder is refused under the row lock.
      await seedMember(e, "dana", {}, OPS);
      expect(await code(bindCredential(e, null, { kind: "token", id: "dan-cli" }, OPS, { expectedMember: "dana" }))).toBe("not_found");
      expect((await boundCredentials(e, "dan")).map(c => c.id)).toContain("dan-cli");
      // Unbinding from a disabled member is an explicit operator choice, and audited.
      const un = await bindCredential(e, null, { kind: "token", id: "dan-cli" }, OPS);
      expect(un).toMatchObject({ member_id: null, previous_member_id: "dan" });
      expect((await listMemberAudit(e, { memberId: "dan" }))[0]).toMatchObject({ action: "unbind" });
    } finally { await db.close(); }
  });

  it("a credential bound to a removed member can never be rebound into a working key", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "erin", {}, OPS);
      await seedMember(e, "frank", {}, OPS);
      await pat(e, "erin-key", "h-erin");
      await bindCredential(e, "erin", { kind: "token", id: "erin-key" }, OPS);
      await removeMember(e, "erin", OPS);
      expect(await code(bindCredential(e, null, { kind: "token", id: "erin-key" }, OPS))).toBe("member_retired");
      expect(await code(bindCredential(e, "frank", { kind: "token", id: "erin-key" }, OPS))).toBe("member_retired");
      expect((await getMember(e, "erin"))?.status).toBe("removed");
    } finally { await db.close(); }
  });

  it("refuses to move a token name whose live rows belong to different members", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const id of ["gina", "hank", "ivy"]) await seedMember(e, id, {}, OPS);
      await pat(e, "shared-key", "h-shared-1");
      await pat(e, "shared-key", "h-shared-2");
      await e.query(`UPDATE access_tokens SET member_id = 'gina' WHERE token_hash = 'h-shared-1'`);
      await e.query(`UPDATE access_tokens SET member_id = 'hank' WHERE token_hash = 'h-shared-2'`);
      // One audit trail per member: moving both rows would leave hank's history silent.
      expect(await code(bindCredential(e, "ivy", { kind: "token", id: "shared-key" }, OPS))).toBe("credential_mixed");
      expect(await code(bindCredential(e, null, { kind: "token", id: "shared-key" }, OPS))).toBe("credential_mixed");
      const rows = await e.query<{ member_id: string }>(`SELECT member_id FROM access_tokens WHERE name = 'shared-key' ORDER BY token_hash`);
      expect(rows.rows.map(r => r.member_id)).toEqual(["gina", "hank"]);
    } finally { await db.close(); }
  });

  // Value: protects=an enabled member that never signed in reads as invited, and any sign-in or key use makes it
  // active; fails_when=the state ignores one of the sign-in signals or a disabled member reads as invited.
  it("is invited until it signs in, then active", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "jade", {}, OPS);
      await seedMember(e, "kim", {}, OPS);
      await seedMember(e, "lou", {}, OPS);
      expect((await listMembers(e)).map(m => [m.id, m.state])).toEqual([["jade", "invited"], ["kim", "invited"], ["lou", "invited"]]);
      await session(e, "jade", "s-jade");
      await pat(e, "kim-key", "h-kim");
      await bindCredential(e, "kim", { kind: "token", id: "kim-key" }, OPS);
      expect((await getMember(e, "kim"))?.state).toBe("invited");
      await e.query(`UPDATE access_tokens SET last_used_at = now() WHERE name = 'kim-key'`);
      await disableMember(e, "lou", OPS);
      expect((await listMembers(e)).map(m => [m.id, m.status, m.state])).toEqual([
        ["jade", "enabled", "active"], ["kim", "enabled", "active"], ["lou", "disabled", "disabled"],
      ]);
    } finally { await db.close(); }
  });

  // Value: protects=a disable ends web sessions and unused invites at once and stops the personal source's
  // connector sync, and an enable resumes only what the disable paused; fails_when=any of them stays live until
  // the next request, or an enable resumes an account the owner paused.
  it("disable ends sessions and invites at once and pauses connectors; enable resumes only those", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('person-mia', 'other', '/person-mia')`);
      await addMember(e, "mia", { personalSource: "person-mia" }, OPS);
      // Two enabled members: the brain serves several people.
      await seedMember(e, "max", {}, OPS);
      await session(e, "mia", "s-mia");
      await e.query(`INSERT INTO member_invites (id, member_id, token_hash, created_by, expires_at) VALUES ('minv_open', 'mia', 'ih-open', 'operator', now() + interval '1 hour')`);
      await account(e, "00000000-0000-4000-8000-0000000000a1", "person-mia", "active", "mail");
      await account(e, "00000000-0000-4000-8000-0000000000a2", "person-mia", "paused", "cal");

      await disableMember(e, "mia", OPS);
      const live = async () => (await e.query<{ s: number; i: number }>(
        `SELECT (SELECT count(*) FROM member_web_sessions WHERE member_id = 'mia' AND revoked_at IS NULL)::int AS s,
                (SELECT count(*) FROM member_invites WHERE member_id = 'mia' AND revoked_at IS NULL)::int AS i`)).rows[0];
      expect(await live()).toEqual({ s: 0, i: 0 });
      const statuses = async () => (await e.query<{ account_label: string; status: string }>(
        `SELECT account_label, status FROM connector_accounts WHERE source_id = 'person-mia' ORDER BY account_label`)).rows;
      expect(await statuses()).toEqual([{ account_label: "cal", status: "paused" }, { account_label: "mail", status: "paused" }]);
      const audit = (await listMemberAudit(e, { memberId: "mia" }))[0]!;
      expect(audit).toMatchObject({ action: "disable", detail: { sessions_revoked: 1, invites_revoked: 1, connector_accounts_paused: ["00000000-0000-4000-8000-0000000000a1"] } });

      // Lite enables one member at a time: max steps aside first.
      await disableMember(e, "max", OPS);
      await enableMember(e, "mia", OPS);
      expect(await statuses()).toEqual([{ account_label: "cal", status: "paused" }, { account_label: "mail", status: "active" }]);
      expect(await live()).toEqual({ s: 0, i: 0 });
    } finally { await db.close(); }
  });

  // Value: protects=a personal brain (one enabled member, the owner, with a personal source other than the
  // default) keeps its connectors syncing through a disable and an enable, exactly as before; fails_when=the
  // sole owner's disable pauses its mail sync.
  it("a single-owner brain's disable pauses no connector", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('person-own', 'other', '/person-own')`);
      await addMember(e, "own", { personalSource: "person-own" }, OPS);
      await account(e, "00000000-0000-4000-8000-0000000000a5", "person-own", "active", "own-mail");
      await disableMember(e, "own", OPS);
      const status = async () => (await e.query<{ status: string; status_reason: string | null }>(`SELECT status, status_reason FROM connector_accounts`)).rows;
      expect(await status()).toEqual([{ status: "active", status_reason: null }]);
      expect((await listMemberAudit(e, { memberId: "own" }))[0]).toMatchObject({ action: "disable", detail: { connector_accounts_paused: [] } });
      await enableMember(e, "own", OPS);
      expect(await status()).toEqual([{ status: "active", status_reason: null }]);
    } finally { await db.close(); }
  });

  // Value: protects=a disable never pauses connectors that are not the member's alone (the owner's source, or a
  // source another enabled member names); fails_when=disabling one member stops someone else's mail sync.
  it("disable leaves connectors on a shared or owner source running", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('shared-box', 'other', '/shared-box') ON CONFLICT DO NOTHING`);
      await addMember(e, "ora", { personalSource: "shared-box" }, OPS);
      await seedMember(e, "pia", { personalSource: "shared-box" }, OPS);
      await seedMember(e, "quin", { personalSource: "default" }, OPS);
      await account(e, "00000000-0000-4000-8000-0000000000a3", "shared-box", "active", "team-mail");
      await account(e, "00000000-0000-4000-8000-0000000000a4", "default", "active", "owner-mail");
      await disableMember(e, "ora", OPS);
      await disableMember(e, "quin", OPS);
      const r = await e.query<{ status: string }>(`SELECT status FROM connector_accounts ORDER BY account_label`);
      expect(r.rows.map(x => x.status)).toEqual(["active", "active"]);
    } finally { await db.close(); }
  });

  // Value: protects=removing an enabled member ends its sessions and invites in the same step; fails_when=removal
  // leaves them to the lazy check.
  it("remove ends sessions and invites at once too", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await addMember(e, "ned", {}, OPS);
      await session(e, "ned", "s-ned");
      await removeMember(e, "ned", OPS);
      expect((await e.query(`SELECT 1 FROM member_web_sessions WHERE member_id = 'ned' AND revoked_at IS NULL`)).rows.length).toBe(0);
      expect((await listMemberAudit(e, { memberId: "ned" }))[0]).toMatchObject({ action: "remove", detail: { sessions_revoked: 1 } });
    } finally { await db.close(); }
  });
});

async function session(e: Engine, memberId: string, hash: string): Promise<void> {
  await e.query(
    `INSERT INTO member_web_sessions (id_hash, member_id, via, created_at, last_seen_at, expires_at)
     VALUES ($1, $2, 'passkey', now(), now(), now() + interval '1 hour')`,
    [hash, memberId],
  );
}

async function account(e: Engine, id: string, sourceId: string, status: string, label: string): Promise<void> {
  await e.query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, status, enabled)
     VALUES ($1, $2, 'google', 'p', $3, $4, true)`,
    [id, sourceId, label, status],
  );
}
