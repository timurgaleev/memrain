/**
 * One mailbox, two sources: it is connected into source A and synced, then
 * connected into source B of the same kind. Pages never change source, so B's
 * sync must store B's own pages, under slugs of their own, and never touch,
 * move or read A's. The same holds when both accounts exist before either one
 * has stored a page.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fixtureMessages, gmailFetch, type GmailWorld } from "./helpers/gmail-fake.ts";
import { GOOGLE_ACCESS_TOKEN } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, freeCollidingRef, getAccount, setAccountEnabled, setAccountStatus, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { renderContact } from "../src/core/connectors/render.ts";
import { GOOGLE_GMAIL_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const ADDRESS = "shared@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

const world = (): GmailWorld => ({ messages: fixtureMessages(), profile: "profile", history: () => "historyEmpty", calls: [] });

async function connect(storage: Storage, sourceId: string): Promise<string> {
  const e = storage.engine();
  await registerSource(e, { id: sourceId, kind: "mailbox", pathPrefix: `tenant:${sourceId}` });
  const account = await createAccount(e, { sourceId, provider: "google", services: ["gmail"], principalRef: "admin:operator", accountLabel: ADDRESS });
  await storeCredential(e, kek, account, { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "1//test-refresh" }, {
    scopes: ["email", GOOGLE_GMAIL_READONLY, "openid"], expiresAt: new Date(T0 + 3_000_000),
  });
  await setAccountEnabled(e, account.id, true);
  return account.id;
}

async function sync(storage: Storage, accountId: string) {
  const rt = connectorRuntime(storage, {
    kek, providers: (() => { const r = new ProviderRegistry(); r.register(googleProvider()); return r; })(),
    fetch: gmailFetch(world()), env: ENV, now: () => T0, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
  });
  const account = (await rt.loadAccount(accountId))!;
  return runConnectorSync(storage, account, rt.depsFor(account));
}

const mailPages = async (e: Engine, sourceId: string) =>
  (await e.query<{ slug: string; markdown_body: string }>(
    `SELECT slug, markdown_body FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'mail/%' ORDER BY slug`, [sourceId])).rows;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`an address connected into a second source (${name})`, () => {
  // Value: protects=a mailbox connected into a second source stores its mail there;
  // fails_when=B's pages take the slugs A's pages hold, so every write is refused as owned by another source.
  it("stores B's pages under B's own slugs and leaves A's pages where they are", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await connect(db.storage, "m-a-mailbox");
      expect((await sync(db.storage, a)).status).toBe("success");
      const before = await mailPages(e, "m-a-mailbox");
      expect(before.length).toBeGreaterThan(0);
      await setAccountStatus(e, a, "revoked");

      const b = await connect(db.storage, "m-b-mailbox");
      const result = await sync(db.storage, b);
      expect(result.status).toBe("success");
      const mine = await mailPages(e, "m-b-mailbox");
      expect(mine).toHaveLength(before.length);
      // A's pages are untouched and still A's: no slug of B's is one of A's.
      expect(await mailPages(e, "m-a-mailbox")).toEqual(before);
      const theirs = new Set(before.map(p => p.slug));
      expect(mine.some(p => theirs.has(p.slug))).toBe(false);
      expect(mine.every(p => !p.slug.includes(accountRef(ADDRESS, "google")))).toBe(true);

      // B's account row goes and B connects again into the same source: the new account keeps the same ref, so it
      // writes the pages B already has, not copies.
      const scoped = (await getAccount(e, b))!.config.ref_scope;
      expect(scoped).toBe("m-b-mailbox");
      await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [b]);
      const again = await createAccount(e, { sourceId: "m-b-mailbox", provider: "google", services: ["gmail"], principalRef: "admin:operator", accountLabel: ADDRESS });
      expect(again.config).toEqual({ ref_scope: scoped });
    } finally { await db.close(); }
  });

  // Value: protects=every account that synced before the fix keeps its slugs; fails_when=a fresh address gets a
  // source-distinct ref, moving pages nobody shares.
  it("keeps the plain ref for an address nobody else holds pages of", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await connect(db.storage, "m-a-mailbox");
      expect((await getAccount(e, a))!.config).toEqual({});
      expect((await sync(db.storage, a)).status).toBe("success");
      const pages = await mailPages(e, "m-a-mailbox");
      expect(pages.every(p => p.slug.startsWith(`mail/${accountRef(ADDRESS, "google")}/`))).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=two sources that read one address each get their mail; fails_when=only stored pages count as a
  // taken ref, so the account that syncs second has every page refused as owned by the other source.
  it("gives the second account a ref of its own when both connect before either syncs", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await connect(db.storage, "m-a-mailbox");
      const b = await connect(db.storage, "m-b-mailbox");
      expect((await getAccount(e, a))!.config).toEqual({});
      expect((await getAccount(e, b))!.config).toEqual({ ref_scope: "m-b-mailbox" });
      expect((await sync(db.storage, a)).status).toBe("success");
      expect((await sync(db.storage, b)).status).toBe("success");
      const [hers, his] = [await mailPages(e, "m-a-mailbox"), await mailPages(e, "m-b-mailbox")];
      expect(hers.length).toBeGreaterThan(0);
      expect(his).toHaveLength(hers.length);
    } finally { await db.close(); }
  });

  it("gives only one of two simultaneous connects the plain ref", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await Promise.all(["m-a-mailbox", "m-b-mailbox"].map((id) => registerSource(e, { id, kind: "mailbox", pathPrefix: `tenant:${id}` })));
      const made = await Promise.all(["m-a-mailbox", "m-b-mailbox"].map((sourceId) => e.transaction(async (tx) => {
        const account = await createAccount(tx, { sourceId, provider: "google", services: ["gmail"], principalRef: "admin:operator", accountLabel: ADDRESS });
        // The other connect asks for the ref before this one commits.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return account;
      })));
      expect(made.filter((a) => a.config.ref_scope === undefined)).toHaveLength(1);
    } finally { await db.close(); }
  });

  // One address read into sources of two kinds writes two kinds of slug, and an account with a ref of its own leaves the plain one free.
  it("keeps the plain ref beside an account of another kind of source or with a ref of its own", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "days", kind: "calendar", pathPrefix: "tenant:days" });
      await createAccount(e, { sourceId: "days", provider: "google", services: ["google_calendar"], principalRef: "admin:operator", accountLabel: ADDRESS });
      const a = await connect(db.storage, "m-a-mailbox");
      expect((await getAccount(e, a))!.config).toEqual({});
      await e.query(`UPDATE connector_accounts SET config = '{"ref_scope":"m-a-mailbox"}' WHERE id = $1`, [a]);
      expect((await getAccount(e, await connect(db.storage, "m-b-mailbox")))!.config).toEqual({});
    } finally { await db.close(); }
  });

  // Value: protects=a reconnect repairs an account that collides since before the fix, and never moves a page;
  // fails_when=the reconnect leaves the ref, or changes it under an account that has pages.
  it("gives a colliding account its own ref on reconnect only while no page sits under the old one", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await connect(db.storage, "m-a-mailbox");
      const b = await connect(db.storage, "m-b-mailbox");
      await e.query(`UPDATE connector_accounts SET config = config - 'ref_scope'`);
      const reconnect = (id: string) => e.transaction((tx) => freeCollidingRef(tx, id, new Date(T0)));
      const scope = async (id: string) => (await getAccount(e, id))!.config.ref_scope;

      expect((await sync(db.storage, a)).status).toBe("success");
      const before = await mailPages(e, "m-a-mailbox");
      expect((await sync(db.storage, b)).counts).toMatchObject({ pages_written: 0, items_held: before.length });
      expect(await mailPages(e, "m-b-mailbox")).toEqual([]);

      // A has pages under the plain ref: it keeps it, a deleted page included.
      await reconnect(a);
      await e.query(`UPDATE pages SET deleted_at = NOW() WHERE source_id = 'm-a-mailbox'`);
      await reconnect(a);
      expect(await scope(a)).toBeUndefined();
      await e.query(`UPDATE pages SET deleted_at = NULL WHERE source_id = 'm-a-mailbox'`);

      await reconnect(b);
      expect(await scope(b)).toBe("m-b-mailbox");
      expect((await sync(db.storage, b)).counts).toMatchObject({ pages_written: before.length, items_held: 0 });
      expect(await mailPages(e, "m-b-mailbox")).toHaveLength(before.length);
      expect(await mailPages(e, "m-a-mailbox")).toEqual(before);
    } finally { await db.close(); }
  });

  // A contact page's slug holds no ref of its own (`people/contact-<hash>`); only its truth names the account.
  it("keeps the ref of a colliding contacts account that has pages", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const ids: string[] = [];
      for (const sourceId of ["m-a-contacts", "m-b-contacts"]) {
        await registerSource(e, { id: sourceId, kind: "contacts", pathPrefix: `tenant:${sourceId}` });
        ids.push((await createAccount(e, { sourceId, provider: "google", services: ["google_contacts"], principalRef: "admin:operator", accountLabel: ADDRESS })).id);
      }
      await e.query(`UPDATE connector_accounts SET config = config - 'ref_scope'`);
      const contact = renderContact({ service: "google_contacts", accountLabel: ADDRESS }, {
        id: "people/c1", displayName: "Ada", emails: ["ada@example.test"], phones: [], organization: null, title: null, updatedAt: null,
      }, new Date(T0).toISOString());
      await e.query(`INSERT INTO pages (slug, source_id, type, title, markdown_body, content_hash, compiled_truth) VALUES ($1, 'm-a-contacts', $2, $3, $4, 'h', $5::text::jsonb)`,
        [contact.slug, contact.type, contact.title, contact.body, JSON.stringify(contact.truth)]);
      for (const id of ids) await e.transaction((tx) => freeCollidingRef(tx, id, new Date(T0)));
      expect((await getAccount(e, ids[0]!))!.config).toEqual({});
      expect((await getAccount(e, ids[1]!))!.config).toEqual({ ref_scope: "m-b-contacts" });
    } finally { await db.close(); }
  });
});
