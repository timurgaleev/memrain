/**
 * The actions on one account
 * (http/connector-account-actions.ts, connector-drive-pickers.ts,
 * connector-mail-settings.ts): what the owner's changes leave in
 * connector_audit, held deletions settled only as they were shown, and
 * nothing written once the account is no longer the caller's. Both engines:
 * only Postgres refuses a nested transaction.
 */
import { describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { collect } from "./helpers/collections.ts";
import { changedBefore } from "./helpers/changed-before.ts";
import { fakeProvider, TEST_ACCESS_TOKEN, TEST_REFRESH_TOKEN, testProvider } from "./helpers/connector-test-provider.ts";
import { goneUpstream } from "./helpers/held-deletes.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { createAccount, getAccount, setAccountConfig, setAccountStatus, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { changeDriveScope } from "../src/core/connectors/google/drive.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { MASS_DELETE, openNotice, scopeHeldPreview } from "../src/core/connectors/sync-store.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { addMember } from "../src/core/members.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource, type SourceKind } from "../src/core/sources.ts";
import type { Storage } from "../src/core/storage.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import { bringBack, confirmDeletions, deleteAccountData, keepDeletions, retryHeld, type AccountActor } from "../src/http/connector-account-actions.ts";
import { confirmDriveScope, saveDriveFolders, sharedDrivePicker } from "../src/http/connector-drive-pickers.ts";
import { saveMailTiers } from "../src/http/connector-mail-settings.ts";

const ORIGIN = "https://brain.example.test";
const OWNER = "owner@example.test";
const kek = kekFromBytes(randomBytes(32));

function deps(storage: Storage, providers?: ProviderRegistry): AdminConnectorDeps {
  const own = new ProviderRegistry();
  own.register(testProvider("test"));
  return {
    storage, publicUrl: ORIGIN, adminSessionId: () => "sess-1",
    status: () => ({ enabled: true, kekId: kek.id, reason: null }), kek: () => kek, providers: providers ?? own, fetch: fakeProvider().fetch,
    env: { MEMRAIN_TEST_OAUTH_CLIENT_ID: "env-client", MEMRAIN_TEST_OAUTH_CLIENT_SECRET: "env-secret" },
  };
}

async function account(e: Engine, provider = "test", services = ["mail"]): Promise<ConnectorAccount> {
  await registerSource(e, { id: "inbox", kind: provider === "google" ? "drive" : "mailbox", pathPrefix: "mail/" });
  await collect(e, "personal", ["inbox"]);
  const a = await createAccount(e, { sourceId: "inbox", provider, services, principalRef: "admin:operator", accountLabel: OWNER });
  await storeCredential(e, kek, a, { access_token: TEST_ACCESS_TOKEN, refresh_token: TEST_REFRESH_TOKEN }, { scopes: ["mail.read"], expiresAt: null });
  return a;
}

/** One item held for failing and two deletions waiting for the owner. */
async function hold(e: Engine, id: string): Promise<void> {
  await e.query(
    `INSERT INTO connector_items (account_id, external_id, page_slug, fail_count, held_reason) VALUES
       ($1, 'a', 'mail/a', 3, 'item_error'), ($1, 'b', 'mail/b', 0, $2), ($1, 'c', 'mail/c', 0, $2)`,
    [id, MASS_DELETE],
  );
  await openNotice(e, id, "mass_delete_held", "run deletes 2 of 3 items");
}

const items = async (e: Engine) => (await e.query<{ held_reason: string | null }>(`SELECT held_reason FROM connector_items ORDER BY external_id`)).rows.map((r) => r.held_reason);
const openNotices = async (e: Engine) => (await e.query(`SELECT 1 FROM connector_notices WHERE resolved_at IS NULL`)).rows.length;
const audit = async (e: Engine) =>
  (await e.query<{ actor: string; account_id: string; action: string; detail: Record<string, unknown> }>(`SELECT actor, account_id::text AS account_id, action, detail FROM connector_audit ORDER BY id`)).rows;

async function owner(d: AdminConnectorDeps, id: string, action: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(`${ORIGIN}/admin/api/connectors/accounts/${id}/${action}`);
  const res = await handleAdminConnectors(new Request(url.href, action === "preview" || action === "deletions" ? {} : {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  }), url, d);
  return { status: res!.status, body: await res!.json() as Record<string, unknown> };
}

/** What the page sends back about one kind: the count and digest it was shown. */
const shown = async (d: AdminConnectorDeps, id: string, kind: string) => ({ kind, ...(await owner(d, id, "deletions")).body[kind] as { count: number; digest: string } });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`actions on one connector account (${name})`, () => {
  // Value: protects=the owner's changes to an account can be read back; fails_when=one leaves no row, a row that names
  // the wrong change, or one that carries the account's address; why_new=these actions left no trace; seam=none
  it("records the owner's retry, confirm, reject, switch, disconnect and delete, naming no address", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      await hold(e, a.id);
      await putPage(db.storage, {
        slug: "mail/a", type: "email", allowAdHocType: true, title: "a", markdown_body: "Body.", written_by: "connector-test", source_id: "inbox", outsideText: true,
        compiled_truth: { origin: "connector", account: accountRef(OWNER, "test"), kind: "mail" },
      });

      expect(await owner(d, a.id, "enable")).toEqual({ status: 200, body: { ok: true, enabled: true } });
      expect(await owner(d, a.id, "disable")).toEqual({ status: 200, body: { ok: true, enabled: false } });
      expect(await owner(d, a.id, "retry-held")).toEqual({ status: 200, body: { ok: true, retried: 1 } });
      expect(await owner(d, a.id, "deletions/confirm", await shown(d, a.id, "checking"))).toEqual({ status: 200, body: { ok: true, confirmed: 2 } });
      expect(await owner(d, a.id, "deletions/reject", await shown(d, a.id, "lost"))).toEqual({ status: 200, body: { ok: true, kept: 0 } });
      // Refused, so nothing changed and nothing is recorded.
      expect((await owner(d, a.id, "disconnect", { confirm_label: "someone else" })).status).toBe(400);
      expect((await owner(d, a.id, "disconnect", { confirm_label: OWNER })).status).toBe(200);
      const plan = (await owner(d, a.id, "preview")).body;
      expect((await owner(d, a.id, "delete-data", { confirm_label: OWNER, plan_hash: "0".repeat(16) })).status).toBe(409);
      expect(await owner(d, a.id, "delete-data", { confirm_label: OWNER, plan_hash: plan.plan_hash })).toEqual({ status: 200, body: { ok: true, deleted: 1, changed: 0 } });

      const rows = await audit(e);
      expect(rows.map((r) => [r.action, r.detail])).toEqual([
        ["account_sync", { from: false, to: true }],
        ["account_sync", { from: true, to: false }],
        ["account_retry_held", { retried: 1 }],
        ["account_deletions_confirmed", { kind: "checking", confirmed: 2 }],
        ["account_deletions_kept", { kind: "lost", kept: 0 }],
        ["account_disconnect", { provider: "test", revoked: true, credential_kept: false }],
        ["account_delete_data", { step: "started", pages: 1 }],
        ["account_delete_data", { step: "finished", deleted: 1, changed: 0 }],
      ]);
      expect(rows.every((r) => r.actor === "admin" && r.account_id === a.id)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(OWNER);
    } finally { await db.close(); }
  });

  // Value: protects=no deletion is settled that the person was not shown; fails_when=another number, other items of the
  // same number, another kind's set or a body that cannot be read settles some, closes the notice or leaves an audit row;
  // why_new=the answer took one number for every kind; seam=none
  it("settles the held deletions of one kind only as the page showed them", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      await hold(e, a.id);
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, held_reason, proof_state) VALUES
           ($1, 'd', 'mail/d', $2, 'access_lost'), ($1, 'e', 'mail/e', 'retention_held', NULL)`, [a.id, MASS_DELETE]);
      const checking = await shown(d, a.id, "checking");
      const lost = await shown(d, a.id, "lost");
      expect([checking.count, lost.count]).toEqual([2, 1]);
      for (const action of ["deletions/confirm", "deletions/reject"]) {
        for (const body of [{ ...checking, count: 1 }, { ...checking, count: 3 }, { ...checking, digest: lost.digest }]) {
          expect(await owner(d, a.id, action, body)).toMatchObject({ status: 409, body: { error: "stale_preview", count: 2 } });
        }
        expect(await owner(d, a.id, action, { ...checking, kind: "lost" })).toMatchObject({ status: 409, body: { error: "stale_preview", count: 1 } });
        const unreadable = ["", "{\"count\": 2", "[2]", JSON.stringify({ ...checking, pad: "x".repeat(17_000) }), {}, { count: 2 },
          { ...checking, kind: "scope" }, { ...checking, kind: "toString" }, { ...checking, count: "2" }, { ...checking, count: 2.5 }, { ...checking, digest: "x" }];
        for (const body of unreadable) expect(await owner(d, a.id, action, body)).toMatchObject({ status: 400, body: { error: "invalid_body" } });
      }
      // As many as before, but not the same ones.
      await e.query(`UPDATE connector_items SET external_id = 'z' WHERE external_id = 'c'`);
      expect(await owner(d, a.id, "deletions/confirm", checking)).toMatchObject({ status: 409, body: { error: "stale_preview", count: 2 } });
      expect(await items(e)).toEqual(["item_error", MASS_DELETE, MASS_DELETE, "retention_held", MASS_DELETE]);
      expect(await openNotices(e)).toBe(1);
      expect(await audit(e)).toEqual([]);

      // Each answer settles its own kind; the notice closes with the last that waits for a person.
      expect(await owner(d, a.id, "deletions/reject", lost)).toEqual({ status: 200, body: { ok: true, kept: 1 } });
      expect(await openNotices(e)).toBe(1);
      expect(await owner(d, a.id, "deletions/confirm", await shown(d, a.id, "aged"))).toEqual({ status: 200, body: { ok: true, confirmed: 1 } });
      expect(await openNotices(e)).toBe(0);
      expect(await items(e)).toEqual(["item_error", MASS_DELETE, MASS_DELETE, "retention_confirmed", MASS_DELETE]);
      expect(await shown(d, a.id, "checking")).toMatchObject({ count: 2 });
    } finally { await db.close(); }
  });

  // Value: protects=the number of pages that can still be restored, and until when; fails_when=it is missing, counts a
  // page a person removed, or shows once nothing can be restored; why_new=the answer is new; seam=none
  it("says how many pages went because they were deleted at the service, and until when they can be restored", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      expect((await owner(d, a.id, "deletions")).body).toMatchObject({ checking: { count: 0 }, lost: { count: 0 }, scope: { count: 0 }, aged: { count: 0 }, removed: null });
      const at = new Date(Date.now() - 24 * 3_600_000);
      await goneUpstream(db.storage, a.id, "inbox", ["mail/gone"], at);
      const until = new Date(at.getTime() + 30 * 24 * 3_600_000).toISOString();
      expect((await owner(d, a.id, "deletions")).body.removed).toEqual({ count: 1, digest: createHash("sha256").update("mail/gone").digest("hex"), until });
    } finally { await db.close(); }
  });

  // Value: protects=a restore of exactly the pages the owner was shown, on record; fails_when=another set, a body that
  // cannot be read or an account that is no longer the caller's restores some, or a restored page is still counted;
  // why_new=the route is new; seam=none
  it("brings back the pages that went because they were deleted at the service, only as the page showed them", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      await goneUpstream(db.storage, a.id, "inbox", ["mail/one", "mail/two"]);
      const live = async () => (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE deleted_at IS NULL ORDER BY slug`)).rows.map((r) => r.slug);
      const { count, digest } = (await owner(d, a.id, "deletions")).body.removed as { count: number; digest: string };
      for (const body of [{ count: 1, digest }, { count, digest: "0".repeat(64) }]) {
        expect(await owner(d, a.id, "deletions/restore", body)).toMatchObject({ status: 409, body: { error: "stale_preview", count: 2 } });
      }
      for (const body of ["", {}, { count }, { count: "2", digest }, { count, digest: "x" }]) expect(await owner(d, a.id, "deletions/restore", body)).toMatchObject({ status: 400, body: { error: "invalid_body" } });
      const gone: AccountActor = { fresh: true, lock: async () => null, audit: async () => { throw new Error("an audit row for a change that was refused"); } };
      expect((await bringBack(a, d, { count, digest }, gone)).status).toBe(404);
      expect(await live()).toEqual([]);
      expect(await audit(e)).toEqual([]);

      // Disconnected meanwhile: what is stored here comes back all the same.
      await setAccountStatus(e, a.id, "revoked");
      expect(await owner(d, a.id, "deletions/restore", { count, digest })).toMatchObject({ status: 200, body: { ok: true, restored: 2, remaining: 0 } });
      expect(await live()).toEqual(["mail/one", "mail/two"]);
      // Nothing embeds here, so search refused both: a job tries each again.
      expect((await e.query<{ slug: string }>(`SELECT payload->>'slug' AS slug FROM jobs WHERE kind = 'page_mirror' ORDER BY 1`)).rows.map((r) => r.slug)).toEqual(["mail/one", "mail/two"]);
      expect((await owner(d, a.id, "deletions")).body).toMatchObject({ checking: { count: 0 }, lost: { count: 0 }, removed: null });
      expect((await audit(e)).map((r) => [r.action, r.detail])).toEqual([["account_deletions_restored", { restored: 2, remaining: 0 }]]);
    } finally { await db.close(); }
  });

  // Value: protects=an account that stopped being the caller's between the check and the write; fails_when=an action
  // writes without its lock's yes; why_new=the check under the lock is new; seam=none
  it("writes nothing once the lock says the account is not the caller's any more", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e, "google", ["gmail", "drive"]);
      const d = deps(db.storage, builtinProviders());
      await hold(e, a.id);
      const revision = (await changeDriveScope(e, a.id, ["folder-one"], new Date()))!;
      const scope = await scopeHeldPreview(e, a.id, revision);
      const held = await shown(d, a.id, "checking");
      let locks = 0;
      const gone: AccountActor = {
        fresh: true,
        lock: async () => { locks++; return null; },
        audit: async () => { throw new Error("an audit row for a change that was refused"); },
      };
      const state = async () => JSON.stringify([(await e.query(`SELECT * FROM connector_items ORDER BY external_id`)).rows, (await getAccount(e, a.id))!.config]);
      const before = await state();
      const calls = [
        retryHeld(a, d, gone),
        confirmDeletions(a, d, held, gone),
        keepDeletions(a, d, held, gone),
        saveMailTiers(a, d, { mail_tiers: "none" }, gone),
        saveDriveFolders(a, d, { folders: ["folder-two"] }, gone),
        confirmDriveScope(a, d, { revision, count: scope.held, digest: scope.digest }, gone),
      ];
      for (const res of await Promise.all(calls)) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "account_not_found" });
      }
      await setAccountStatus(e, a.id, "revoked");
      const plan = (await owner(d, a.id, "preview")).body;
      const off = (await getAccount(e, a.id))!;
      expect((await deleteAccountData(off, d, { confirm_label: OWNER, plan_hash: plan.plan_hash }, gone)).status).toBe(404);
      expect(locks).toBe(calls.length + 1);
      expect(await state()).toBe(before);
    } finally { await db.close(); }
  });

  // Value: protects=a drive choice saved while another save of the same account was open; fails_when=what is kept, or
  // whether anything changed, comes from the row read before the lock; why_new=these saves now take a lock; seam=none
  it("decides a Drive save on the account as it is under the lock, and records what the owner confirmed", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const read = await account(e, "google", ["drive"]);
      const d = deps(db.storage, builtinProviders());
      d.env = { MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client", MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-secret" };
      d.fetch = async () => Response.json({ drives: [{ id: "listed", name: "Listed" }] });
      const details: Record<string, unknown>[] = [];
      const by: AccountActor = { fresh: true, lock: (tx) => getAccount(tx, read.id), audit: async (_tx, detail) => { details.push(detail); } };

      // `read` knows neither the unlisted drive nor the folder.
      await setAccountConfig(e, read.id, { shared_drives: ["unlisted"] });
      const drives = await sharedDrivePicker(read, d, { body: { drives: ["listed"] }, by });
      expect(await drives.json()).toEqual({ ok: true, all: false, drives: ["listed", "unlisted"] });
      const revision = (await changeDriveScope(e, read.id, ["folder-one"], new Date()))!;
      const same = await saveDriveFolders(read, d, { folders: ["folder-one"] }, by);
      expect(await same.json()).toEqual({ ok: true, folders: ["folder-one"], revision, changed: false });
      expect(details).toEqual([{ from: 1, to: 2 }]);

      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, held_reason, scope_revision) VALUES ($1, 'x', 'drive/x', $2, $3)`, [read.id, MASS_DELETE, revision]);
      const shown = await scopeHeldPreview(e, read.id, revision);
      expect(await owner(d, read.id, "drive-scope/confirm", { revision, count: 1, digest: shown.digest })).toEqual({ status: 200, body: { ok: true, confirmed: 1 } });
      expect((await audit(e)).map((r) => [r.action, r.detail])).toEqual([["account_scope_deletions_confirmed", { revision, confirmed: 1 }]]);
    } finally { await db.close(); }
  });

  // Value: protects=the data of an account reconnected while its delete was asked for; fails_when=the locked row's
  // status is not looked at again; why_new=the check ran only on the row read first; seam=none
  it("refuses to delete the data of an account reconnected since it was read", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      await hold(e, a.id);
      await setAccountStatus(e, a.id, "revoked");
      const read = (await getAccount(e, a.id))!;
      const plan = (await owner(d, a.id, "preview")).body;
      await setAccountStatus(e, a.id, "active");
      const res = await deleteAccountData(read, d, { confirm_label: OWNER, plan_hash: plan.plan_hash }, {
        fresh: true, lock: (tx) => getAccount(tx, a.id), audit: async () => {},
      });
      expect([res.status, (await res.json() as { error: string }).error]).toEqual([409, "still_connected"]);
      expect(await items(e)).toHaveLength(3);
    } finally { await db.close(); }
  });

  // Value: protects=the account's data when another account that writes under the same name was connected after the
  // check; fails_when=the pages of both are deleted; why_new=the check ran only before the lock; seam=none
  it("refuses to delete once another account shares the pages' name", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(db.storage);
      await hold(e, a.id);
      await setAccountStatus(e, a.id, "revoked");
      const plan = (await owner(d, a.id, "preview")).body;
      const twin = (tx: Engine) => createAccount(tx, { sourceId: "inbox", provider: "test", services: ["mail"], principalRef: "admin:operator", accountLabel: OWNER.toUpperCase() });
      const res = await owner({ ...d, storage: changedBefore(db.storage, twin) }, a.id, "delete-data", { confirm_label: OWNER, plan_hash: plan.plan_hash });
      expect(res).toMatchObject({ status: 409, body: { error: "shared_owner" } });
      expect(await items(e)).toHaveLength(3);
      expect(await audit(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a disconnect during the owner's click on "sync on"; fails_when=an account without a credential is
  // switched on because it still had one when it was read; why_new=the check ran only before the lock; seam=none
  it("switches no sync on for an account disconnected since it was read", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      const d = deps(changedBefore(db.storage, (x) => setAccountStatus(x, a.id, "revoked")));
      expect(await owner(d, a.id, "enable")).toMatchObject({ status: 409, body: { error: "not_connected" } });
      expect((await getAccount(e, a.id))!.enabled).toBe(false);
      expect(await audit(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the answer to a disconnect that happened; fails_when=an audit row that cannot be written reads as a
  // failed disconnect, so the owner does not learn whether the provider ended the access; why_new=it was a 500; seam=none
  it("answers how a disconnect went when its audit row cannot be written", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e);
      await e.query(`ALTER TABLE connector_audit ADD CONSTRAINT refuses_all CHECK (action = 'none')`);
      expect(await owner(deps(db.storage), a.id, "disconnect", { confirm_label: OWNER })).toMatchObject({ status: 200, body: { ok: true, revoked: true, credential_kept: false } });
      expect((await getAccount(e, a.id))!.status).toBe("revoked");
    } finally { await db.close(); }
  });

  const SITE = (n: number) => `contoso.sharepoint.com,11111111-1111-4111-8111-aaaaaaaaaaa${n},22222222-2222-4222-8222-bbbbbbbbbbb${n}`;
  /** One saved choice of what an account reads: what is stored first, what the provider lists, what the owner sends. */
  const CHOICES: Array<{ route: string; provider: string; service: string; kind: SourceKind; stored: Record<string, unknown>; lists?: unknown; body: unknown; row: [string, Record<string, unknown>] }> = [
    { route: "calendars", provider: "google", service: "calendar", kind: "calendar", stored: { calendars: ["cal-a", "cal-b"] }, body: { calendars: ["cal-a"], untick: ["cal-b"] },
      lists: { items: [{ id: OWNER, summary: "Mine", primary: true, accessRole: "owner" }, { id: "cal-a", summary: "Secret plan", accessRole: "reader" }] },
      row: ["account_calendars", { setting: "calendars", from: 2, to: 1 }] },
    { route: "channels", provider: "slack", service: "slack", kind: "chat", stored: {}, body: { channels: ["C0SECRET01"] },
      lists: { ok: true, channels: [{ id: "C0SECRET01", name: "secret-plan", is_channel: true, is_member: true }] },
      row: ["account_channels", { setting: "channels", from: 0, to: 1 }] },
    { route: "channels", provider: "slack", service: "slack_user", kind: "chat", stored: { exclude_channels: ["C0SECRET01"] }, body: { exclude: [] },
      lists: { ok: true, channels: [{ id: "C0SECRET01", name: "secret-plan", is_channel: true, is_member: true }] },
      row: ["account_channels", { setting: "exclude_channels", from: 1, to: 0 }] },
    { route: "sharepoint-sites", provider: "microsoft", service: "sharepoint", kind: "drive", stored: { sharepoint_sites: [SITE(2)] }, body: { sites: [SITE(1)] },
      lists: { value: [{ id: SITE(1), displayName: "Secret plan", webUrl: "https://contoso.sharepoint.com/sites/Secret" }] },
      row: ["account_sharepoint_sites", { setting: "sharepoint_sites", from: 1, to: 2 }] },
    { route: "repos", provider: "github", service: "github", kind: "github", stored: {}, body: { repos: ["acme/secret-plan"] },
      lists: [{ full_name: "acme/secret-plan", private: true }], row: ["account_repos", { setting: "repos", from: 0, to: 1 }] },
    { route: "shared-drives", provider: "google", service: "drive", kind: "drive", stored: {}, body: { drives: ["drive-a"] },
      lists: { drives: [{ id: "drive-a", name: "Secret plan" }] }, row: ["account_shared_drives", { from: null, to: 1 }] },
    { route: "drive-folders", provider: "google", service: "drive", kind: "drive", stored: {}, body: { folders: ["folder-a", "folder-b"] },
      row: ["account_drive_folders", { from: 0, to: 2, revision: 1 }] },
    { route: "mail-folders", provider: "microsoft", service: "outlook_mail", kind: "mailbox", stored: {}, body: { folders: [], left_out: "remove" },
      lists: { id: "secret-folder", displayName: "Secret plan", parentFolderId: "root" }, row: ["account_mail_folders", { from: 1, to: 0, dropped: 1, taken_back: 0, left_out: "remove" }] },
    { route: "mail-tiers", provider: "google", service: "gmail", kind: "mailbox", stored: {}, body: { mail_tiers: "none" }, row: ["account_mail_tiers", { from: "record", to: "none" }] },
    { route: "history", provider: "google", service: "calendar", kind: "calendar", stored: {}, body: { days: 90 }, row: ["account_history", expect.objectContaining({ days: 90 })] },
  ];

  // Value: protects=what an account reads, when it became a member's while the owner's save was under way, and a record
  // of each change; fails_when=a save writes without checking the locked row, leaves no row, or names what was picked;
  // why_new=the pickers took no lock and left no row, and the owner's lock did not ask whose the account is; seam=none
  for (const c of CHOICES) it(`saves ${c.route} (${c.service}) under the lock, records counts only, and leaves a member's account alone`, async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "src", kind: c.kind, pathPrefix: "src/" });
      await collect(e, "personal", ["src"]);
      const a = await createAccount(e, { sourceId: "src", provider: c.provider, services: [c.service], principalRef: "admin:operator", accountLabel: OWNER });
      await storeCredential(e, kek, a, { access_token: "at", refresh_token: "rt" }, { scopes: [], expiresAt: null });
      await setAccountConfig(e, a.id, c.stored);
      const d = deps(db.storage, builtinProviders());
      d.fetch = async () => Response.json(c.lists ?? {});
      for (const p of ["GOOGLE", "MICROSOFT", "SLACK"]) Object.assign(d.env!, { [`MEMRAIN_${p}_OAUTH_CLIENT_ID`]: "env-client", [`MEMRAIN_${p}_OAUTH_CLIENT_SECRET`]: "env-secret" });

      await registerSource(e, { id: "person-ann", kind: "other", pathPrefix: "person-ann/" });
      await addMember(e, "ann", { personalSource: "person-ann" }, { actor: "ops", via: "cli" });
      const taken = changedBefore(db.storage, (x) => x.query(`UPDATE connector_accounts SET member_id = 'ann' WHERE id = $1`, [a.id]));
      expect(await owner({ ...d, storage: taken }, a.id, c.route, c.body)).toEqual({ status: 404, body: { error: "account_not_found" } });
      expect((await getAccount(e, a.id))!.config).toEqual(c.stored);
      expect(await audit(e)).toEqual([]);
      // What its sync holds stays the owner's to settle.
      expect((await owner(d, a.id, "retry-held")).status).toBe(200);

      await e.query(`UPDATE connector_accounts SET member_id = NULL WHERE id = $1`, [a.id]);
      expect(await owner(d, a.id, c.route, c.body)).toMatchObject({ status: 200, body: { ok: true } });
      const rows = (await audit(e)).filter((r) => r.action !== "account_retry_held");
      expect(rows.map((r) => [r.action, r.detail])).toEqual([c.row]);
      expect(JSON.stringify(rows)).not.toMatch(/secret|cal-|folder-|drive-a|contoso|example/i);
    } finally { await db.close(); }
  });

  // Value: protects=a saved site the current listing does not show; fails_when=two saves at once drop it because what is
  // kept comes from the row read first; why_new=the sites were saved without a lock; seam=none
  it("keeps an unlisted SharePoint site saved since the account was read", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await account(e, "microsoft", ["sharepoint"]);
      const d = deps(changedBefore(db.storage, (x) => setAccountConfig(x, a.id, { sharepoint_sites: [SITE(2)] })), builtinProviders());
      Object.assign(d.env!, { MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "env-client", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-secret" });
      d.fetch = async () => Response.json({ value: [{ id: SITE(1), displayName: "One", webUrl: "https://contoso.sharepoint.com/sites/One" }] });
      expect(await owner(d, a.id, "sharepoint-sites", { sites: [SITE(1)] })).toEqual({ status: 200, body: { ok: true, sites: [SITE(1), SITE(2)] } });
    } finally { await db.close(); }
  });
});
