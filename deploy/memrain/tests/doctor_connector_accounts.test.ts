import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { createAccount, markNeedsReconnect, storeCredential } from "../src/core/connectors/accounts.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { checkConnectorAccounts } from "../src/core/connectors/doctor.ts";
import type { MemberActor } from "../src/core/members.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

const keyBytes = randomBytes(32);
const kek = kekFromBytes(keyBytes);
const ON = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_CONNECTOR_KEK: keyBytes.toString("base64") };
const OPS: MemberActor = { actor: "ops", via: "cli" };

/** alice's own mailbox account, connected through her connector source. */
async function aliceMailbox(e: Engine): Promise<string> {
  await seedMember(e, "alice", {}, OPS);
  const source = await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"));
  const acct = await createAccount(e, { sourceId: source, provider: "test", services: ["mail"], principalRef: "member:alice", accountLabel: "alice@example.test" });
  await e.query(`UPDATE connector_accounts SET member_id = 'alice' WHERE id = $1`, [acct.id]);
  return acct.id;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`doctor connector-accounts (${name})`, () => {
  it("is ok and says why when connectors are off with no accounts", async () => {
    const db = await open();
    try {
      const r = await checkConnectorAccounts(db.storage.engine(), {});
      expect(r).toEqual({ ok: true, status: "ok", detail: expect.stringContaining("MEMRAIN_CONNECTORS_ENABLED") });
      const noKey = await checkConnectorAccounts(db.storage.engine(), { MEMRAIN_CONNECTORS_ENABLED: "1" });
      expect(noKey.status).toBe("warn");
      expect(noKey.detail).toContain("MEMRAIN_CONNECTOR_KEK");
    } finally { await db.close(); }
  });

  it("warns about a stored OAuth client sealed by another key even with no account", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await setOAuthClient(e, kek, "test", "client-id", "client-secret");
      expect((await checkConnectorAccounts(e, ON)).status).toBe("ok");
      const otherKey = { ...ON, MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64") };
      const r = await checkConnectorAccounts(e, otherKey);
      expect(r.status).toBe("warn");
      expect(r.detail).toContain("1 oauth client(s) sealed by another key");
    } finally { await db.close(); }
  });

  // Value: protects=the owner sees how many Google accounts still lack Google's user id, which keeps refused grants
  // unrevoked; fails_when=the count is missing or names an address; why_new=Google sub backfill
  it("counts live Google accounts that have no provider user id yet", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "/cal" });
      const old = await createAccount(e, { sourceId: "cal", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: "old@example.test" });
      await createAccount(e, { sourceId: "cal", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: "new@example.test", config: { provider_user_id: "1234" } });
      const r = await checkConnectorAccounts(e, ON);
      expect(r.status).toBe("warn");
      expect(r.detail).toContain("1 google account(s) have no provider user id yet");
      expect(r.detail).not.toContain("old@example.test");
      await e.query(`UPDATE connector_accounts SET status = 'revoked' WHERE id = $1`, [old.id]);
      expect((await checkConnectorAccounts(e, ON)).detail).not.toContain("provider user id");
    } finally { await db.close(); }
  });

  it("warns about accounts that cannot sync, by provider and id, never by token", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "/inbox" });
      const acct = await createAccount(e, { sourceId: "inbox", provider: "test", services: ["mail"], principalRef: "admin:operator", accountLabel: "a@example.test" });
      await storeCredential(e, kek, acct, { access_token: "doctor-live-token" }, { scopes: ["read"], expiresAt: null });
      expect(await checkConnectorAccounts(e, ON)).toEqual({ ok: true, status: "ok", detail: "1 connector account(s), all active" });

      const off = await checkConnectorAccounts(e, {});
      expect(off.status).toBe("warn");
      expect(off.detail).toContain("1 connector account(s) cannot sync");

      await markNeedsReconnect(e, acct.id, "invalid_grant");
      const parked = await checkConnectorAccounts(e, ON);
      expect(parked.status).toBe("warn");
      expect(parked.detail).toContain(`test/${acct.id.slice(0, 8)}: needs_reconnect (invalid_grant)`);
      expect(parked.detail).not.toContain("doctor-live-token");
      expect(parked.detail).not.toContain("a@example.test");

      const otherKey = { ...ON, MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64") };
      const mismatch = await checkConnectorAccounts(e, otherKey);
      expect(mismatch.detail).toContain("1 credential(s) sealed by another key");
    } finally { await db.close(); }
  });

  // Value: protects=an account a disabled or removed member connected is reported while it still syncs;
  // fails_when=the doctor stays ok, or warns about a paused one.
  it("warns about an active account of a member who is not enabled", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const id = await aliceMailbox(e);
      expect((await checkConnectorAccounts(e, ON)).status).toBe("ok");
      await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'alice'`);
      const r = await checkConnectorAccounts(e, ON);
      expect(r.status).toBe("warn");
      expect(r.detail).toContain(`test/${id.slice(0, 8)} of member alice (disabled) still active`);
      expect(r.detail).not.toContain("alice@example.test");
      await e.query(`UPDATE connector_accounts SET status = 'paused', status_reason = 'member_disabled' WHERE id = $1`, [id]);
      expect((await checkConnectorAccounts(e, ON)).detail).not.toContain("still active");
    } finally { await db.close(); }
  });

  // Value: protects=a member's account sits on one of that member's own connector sources;
  // fails_when=an account owned by a member but feeding another source passes unnoticed.
  it("warns about a member's account on a source that is not that member's", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const id = await aliceMailbox(e);
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "/inbox" });
      await e.query(`UPDATE connector_accounts SET source_id = 'inbox' WHERE id = $1`, [id]);
      const r = await checkConnectorAccounts(e, ON);
      expect(r.status).toBe("warn");
      expect(r.detail).toContain(`test/${id.slice(0, 8)} of member alice not on that member's own source`);
    } finally { await db.close(); }
  });

  // Value: protects=a member connector source row never outlives its source unnoticed (the foreign key cascades,
  // so only a hand edit gets there); fails_when=the doctor stays ok with such a row.
  it("warns about a member connector source whose source is missing", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seedMember(e, "alice", {}, OPS);
      await e.transaction((tx) => ensureMemberSource(tx, "alice", "drive"));
      expect((await checkConnectorAccounts(e, ON)).status).toBe("ok");
      await e.query(`ALTER TABLE member_sources DROP CONSTRAINT member_sources_source_id_fkey`);
      await e.query(`DELETE FROM sources WHERE id = 'm-alice-drive'`);
      const r = await checkConnectorAccounts(e, ON);
      expect(r).toEqual({ ok: true, status: "warn", detail: "member connector source(s) missing: m-alice-drive (member alice)" });
    } finally { await db.close(); }
  });
});
