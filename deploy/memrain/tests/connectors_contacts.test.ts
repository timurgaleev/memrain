/**
 * Google and Outlook contacts as an owner-only `contacts` source, against
 * recorded People API and Graph answers (helpers/contacts-fakes.ts), on both
 * engines: the source is owner-only whatever is asked; nothing syncs before
 * the dry run was confirmed with its plan hash; the dry run counts what the
 * first sync would create and link and writes nothing; a contact links to a
 * person page only on one exact email or phone match, two matches wait for
 * the owner, a name never links; a deleted contact retires its page and its
 * review; an expired sync token (410, or 400 EXPIRED_SYNC_TOKEN) lists again
 * and deletes what the listing lacks; Outlook lists at most every six hours.
 *
 * Value: protects=owner-only contacts, exact-only identity links and the
 * preview-first gate; fails_when=a contacts source can be opened, a sync runs
 * before confirmation, a name or a shared address links a person, an expired
 * token keeps a deleted contact, or a deletion keeps its link or review;
 * why_new=new connector; seam=none.
 * no_claim=People API and Graph are recorded fakes shaped after the docs; live
 * consent screens, quotas and Graph's real paging are not exercised.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { collect } from "./helpers/collections.ts";
import { EXPIRED_400, EXPIRED_410, graphContact, graphContactsFetch, peopleFetch, person, type GraphContactsWorld, type PeopleWorld } from "./helpers/contacts-fakes.ts";
import { GOOGLE_ACCESS_TOKEN } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, renewCredential, setAccountEnabled, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { completeConnect, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { readCursor, RunEnded, writeCursor } from "../src/core/connectors/sync-store.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { googleProvider } from "../src/core/connectors/google/provider.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { GOOGLE_CONTACTS_READONLY } from "../src/core/connectors/google/contacts.ts";
import { MICROSOFT_CONTACTS_READ } from "../src/core/connectors/microsoft/contacts.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import { runConnectorsContacts } from "../src/commands/connectors-contacts.ts";
import { identityCandidates, resettleContactIdentities } from "../src/core/connectors/contacts.ts";
import { previewContacts } from "../src/core/connectors/contacts-preview.ts";
import type { SyncAccount, SyncAdapter } from "../src/core/connectors/sync-engine.ts";
import type { ConnectorClient } from "../src/core/connectors/client.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const SESSION = `admin-session-id-${"c".repeat(24)}`;
const SOURCE = "contacts";
const T0 = new Date("2026-12-10T10:00:00Z").getTime();
const HOUR = 3_600_000;
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};

const ANA = person({ id: "c1", name: "Ana Lee", emails: ["Ana@Example.net"] });
const BOB = person({ id: "c2", name: "Bob Stone", phones: ["+1 (555) 010-2000"] });
const CY = person({ id: "c3", name: "Cy Hale", emails: ["cy@example.org"], linkedEmail: "dana@example.net" });
const DESK = person({ id: "c4", name: "Front desk", emails: ["info@example.net"] });

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

const rows = async <T>(e: Engine, sql: string, params: unknown[] = []) => (await e.query<T & Record<string, unknown>>(sql, params)).rows;

describe("contacts providers", () => {
  it("ask for read-only contacts scopes only when the owner connects contacts", () => {
    const google = builtinProviders().get("google")!;
    expect(google.services.contacts).toEqual({
      scopes: [GOOGLE_CONTACTS_READONLY], sourceKinds: ["contacts"], apiOrigin: "https://people.googleapis.com", history: "all", explicitOnly: true,
      noLink: "Google gives apps no link to a single contact.",
    });
    const ms = builtinProviders().get("microsoft")!;
    expect(ms.services.outlook_contacts).toEqual({
      scopes: [MICROSOFT_CONTACTS_READ], sourceKinds: ["contacts"], history: "all", explicitOnly: true,
      noLink: "Microsoft gives apps no link to a single contact.",
    });
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`contacts sync (${name})`, () => {
  async function seedPeople(storage: Storage) {
    // The brain's own people: one exact email holder, two pages sharing a phone, a namesake with no key.
    await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana.", compiled_truth: { aliases: ["ana@example.net"] } });
    await putPage(storage, { slug: "people/bob-stone", type: "person", title: "Bob Stone", markdown_body: "Bob.", compiled_truth: { phones: ["+15550102000"] } });
    await putPage(storage, { slug: "people/robert-stone", type: "person", title: "Robert Stone", markdown_body: "Robert.", compiled_truth: { phone: "+1 555 010 2000" } });
    await putPage(storage, { slug: "people/cy-hale", type: "person", title: "Cy Hale", markdown_body: "Cy." });
    await putPage(storage, { slug: "people/dana", type: "person", title: "Dana", markdown_body: "Dana.", compiled_truth: { email: "dana@example.net" } });
  }

  async function connect(storage: Storage, provider: "google" | "microsoft", fetch: ConnectDeps["fetch"]): Promise<ConnectorAccount> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "contacts", pathPrefix: "people/" });
    await collect(e, "personal", [SOURCE]);
    const r = new ProviderRegistry();
    r.register(provider === "google" ? googleProvider() : microsoftProvider());
    const deps: ConnectDeps = { engine: e, kek, providers: r, fetch, env: ENV, now: () => T0 };
    const started = await startConnect(deps, {
      provider, sourceId: SOURCE, services: [provider === "google" ? "contacts" : "outlook_contacts"], principalRef: "admin:operator",
      session: { kind: "admin", id: SESSION }, redirectUri: connectorCallbackUri("https://brain.example.test", provider),
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state")!;
    const { account } = await completeConnect(deps, { provider, state, code: "test-auth-code", session: { kind: "admin", id: SESSION } });
    await setAccountEnabled(e, account.id, true);
    return (await getAccount(e, account.id))!;
  }

  function runtime(storage: Storage, fetch: ConnectDeps["fetch"], at: number, env: NodeJS.ProcessEnv = ENV) {
    const r = new ProviderRegistry();
    r.register(googleProvider());
    r.register(microsoftProvider());
    return { providers: r, rt: connectorRuntime(storage, { kek, providers: r, fetch, env, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t) }) };
  }

  async function run(storage: Storage, fetch: ConnectDeps["fetch"], accountId: string, at = T0, env: NodeJS.ProcessEnv = ENV) {
    const { rt } = runtime(storage, fetch, at, env);
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  async function dryRun(storage: Storage, fetch: ConnectDeps["fetch"], accountId: string, extra: { apply?: boolean; planHash?: string } = {}) {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (s: unknown) => { lines.push(String(s)); };
    try {
      const code = await runConnectorsContacts({ accountId, json: true, storage, fetch, env: ENV, kek, providers: runtime(storage, fetch, T0).providers, now: () => T0, ...extra });
      return { code, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
    } finally {
      console.log = orig;
    }
  }

  const contactPages = (e: Engine) => rows<{ slug: string; title: string; deleted: boolean }>(e,
    `SELECT slug, title, deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id = $1 ORDER BY title`, [SOURCE]);
  const sameAs = (e: Engine) => rows<{ source_slug: string; target_slug: string }>(e,
    `SELECT l.source_slug, l.target_slug FROM links l JOIN pages p ON p.slug = l.source_slug AND p.deleted_at IS NULL
      WHERE l.link_source = 'contacts' AND l.type = 'same_as' ORDER BY l.target_slug`);
  const reviews = (e: Engine) => rows<{ contact_slug: string; candidates: string[] }>(e,
    `SELECT contact_slug, candidates FROM contact_identity_reviews WHERE source_id = $1 ORDER BY contact_slug`, [SOURCE]);
  const slugOf = async (e: Engine, title: string) => (await contactPages(e)).find((p) => p.title === title)!.slug;

  it("keeps a contacts source owner-only, whatever is asked", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "contacts", pathPrefix: "people/" });
      const ownerOnly = async () => (await rows<{ owner_only: boolean }>(e, `SELECT owner_only FROM sources WHERE id = $1`, [SOURCE]))[0]!.owner_only;
      expect(await ownerOnly()).toBe(true);
      await expect(setSourceOwnerOnly(e, SOURCE, false)).rejects.toThrow(/is an address book/);
      expect(await ownerOnly()).toBe(true);
    } finally {
      await db.close();
    }
  });

  it("Google: waits for the confirmed dry run, links only exact unique matches, retires deletions, relists on an expired token", async () => {
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      await seedPeople(storage);
      let book: { full: () => { status: number; body: Record<string, unknown> }; delta: (token: string) => { status: number; body: Record<string, unknown> } } = {
        full: () => ({ status: 200, body: { connections: [ANA, BOB, CY, DESK], nextSyncToken: "sync-1", totalPeople: 4 } }),
        delta: () => ({ status: 200, body: { connections: [], nextSyncToken: "sync-1" } }),
      };
      const world: PeopleWorld = {
        calls: [],
        grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: (q) => (q.get("syncToken") ? book.delta(q.get("syncToken")!) : book.full()),
      };
      const fetch = peopleFetch(world);
      const account = await connect(storage, "google", fetch);
      expect(account.services).toEqual(["contacts"]);

      // Before the dry run is confirmed the account syncs nothing and asks Google nothing.
      await run(storage, fetch, account.id);
      expect(world.calls).toHaveLength(0);
      expect(await contactPages(e)).toEqual([]);

      const dry = await dryRun(storage, fetch, account.id);
      expect(dry.code).toBe(0);
      expect(dry.out).toMatchObject({ dry_run: true, confirmed: false, contacts: 4, would_create: 4, would_update: 0, would_link: 1, ambiguous: 1, no_match: 1, no_keys: 1, truncated: false });
      expect(await contactPages(e)).toEqual([]);
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: "0000000000000000" })).code).toBe(1);
      expect((await getAccount(e, account.id))!.config["contacts_confirmed"]).toBeUndefined();
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: String(dry.out.plan_hash) })).code).toBe(0);

      await run(storage, fetch, account.id);
      const pages = await contactPages(e);
      expect(pages.map((p) => [p.title, p.deleted])).toEqual([["Ana Lee", false], ["Bob Stone", false], ["Cy Hale", false], ["Front desk", false]]);
      for (const p of pages) expect(p.slug).toMatch(/^people\/contact-[0-9a-f]{16}$/);
      // Ana: one page declares her address. Cy: a namesake page, and an address only a linked profile lends: no link.
      expect(await sameAs(e)).toEqual([{ source_slug: await slugOf(e, "Ana Lee"), target_slug: "people/ana-lee" }]);
      expect(await reviews(e)).toEqual([{ contact_slug: await slugOf(e, "Bob Stone"), candidates: ["people/bob-stone", "people/robert-stone"] }]);
      const ana = (await rows<{ compiled_truth: Record<string, unknown>; trust_tier: string }>(e, `SELECT compiled_truth, trust_tier FROM pages WHERE slug = $1`, [await slugOf(e, "Ana Lee")]))[0]!;
      expect(ana.compiled_truth["aliases"]).toEqual(["ana@example.net"]);
      expect(ana.compiled_truth["emails"]).toEqual(["ana@example.net"]);
      expect(ana.trust_tier).toBe("external");

      // A person page that stops declaring the address loses the link at the next run, the contact unchanged.
      await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana.", compiled_truth: {} });
      await run(storage, fetch, account.id, T0 + HOUR / 2);
      expect(await sameAs(e)).toEqual([]);
      await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana.", compiled_truth: { aliases: ["ana@example.net"] } });
      // A person page in another contacts source is never a candidate, whatever it declares.
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('other-contacts', 'contacts', '/other-contacts/')`);
      await putPage(storage, { slug: "people/cy-card", type: "person", title: "Cy", markdown_body: "Cy.", compiled_truth: { aliases: ["cy@example.org"] }, source_id: "other-contacts" });
      expect(await identityCandidates(e, { emails: ["cy@example.org"], phones: [] })).toEqual([]);

      // A contact Google gives a new resource name keeps one live page: the old one goes, the new one links.
      const anaOld = await slugOf(e, "Ana Lee");
      const renamed = person({ id: "c9", name: "Ana Lee", emails: ["ana@example.net"] });
      (renamed.metadata as Record<string, unknown>).previousResourceNames = ["people/c1"];
      book = { ...book, delta: () => ({ status: 200, body: { connections: [renamed], nextSyncToken: "sync-1b" } }) };
      await run(storage, fetch, account.id, T0 + 0.75 * HOUR);
      expect((await contactPages(e)).filter((p) => p.title === "Ana Lee").map((p) => [p.slug === anaOld, p.deleted])).toEqual([[true, true], [false, false]]);
      expect((await sameAs(e)).map((l) => l.target_slug)).toEqual(["people/ana-lee"]);
      book = { ...book, delta: () => ({ status: 200, body: { connections: [], nextSyncToken: "sync-1b" } }) };
      const ANA_NOW = renamed;

      // A deleted contact retires its page, its link and its review.
      const bob = await slugOf(e, "Bob Stone");
      // Both go in the page's own transaction, before its last check: a run that lost the account takes nothing from the next.
      const { rt } = runtime(storage, fetch, T0 + HOUR);
      let left = -1;
      await expect(rt.depsFor((await rt.loadAccount(account.id))!).onUpstreamDelete!(storage, { accountId: account.id, sourceId: SOURCE, externalId: "c2", pageSlug: bob }, async (tx) => {
        left = (await reviews(tx)).length;
        throw new Error("run ended");
      })).rejects.toThrow("run ended");
      expect(left).toBe(0);
      expect((await reviews(e)).map((r) => r.contact_slug)).toEqual([bob]);
      expect((await contactPages(e)).find((p) => p.slug === bob)!.deleted).toBe(false);
      book = { ...book, delta: () => ({ status: 200, body: { connections: [person({ id: "c2", deleted: true })], nextSyncToken: "sync-2" } }) };
      await run(storage, fetch, account.id, T0 + HOUR);
      expect((await contactPages(e)).find((p) => p.slug === bob)!.deleted).toBe(true);
      expect(await reviews(e)).toEqual([]);

      // An expired token (400 EXPIRED_SYNC_TOKEN) lists everything again; what the listing lacks is deleted.
      book = { full: () => ({ status: 200, body: { connections: [ANA_NOW, DESK], nextSyncToken: "sync-3" } }), delta: () => EXPIRED_400 };
      await run(storage, fetch, account.id, T0 + 2 * HOUR);
      const after = await contactPages(e);
      expect(after.filter((p) => !p.deleted).map((p) => p.title)).toEqual(["Ana Lee", "Front desk"]);
      expect((await sameAs(e)).map((l) => l.target_slug)).toEqual(["people/ana-lee"]);
      // A relisting that meets an entry it cannot name deletes nothing, and a dry run then refuses to confirm.
      book = { full: () => ({ status: 200, body: { connections: [DESK, { resourceName: "bogus id" }], nextSyncToken: "sync-3b" } }), delta: () => EXPIRED_410 };
      await run(storage, fetch, account.id, T0 + 2.5 * HOUR);
      expect((await contactPages(e)).filter((p) => !p.deleted).map((p) => p.title)).toEqual(["Ana Lee", "Front desk"]);
      const short = await dryRun(storage, fetch, account.id);
      expect(short.out).toMatchObject({ incomplete: true });
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: String(short.out.plan_hash) })).code).toBe(1);
      // And a 410 does the same.
      book = { full: () => ({ status: 200, body: { connections: [DESK], nextSyncToken: "sync-4" } }), delta: () => EXPIRED_410 };
      await run(storage, fetch, account.id, T0 + 3 * HOUR);
      expect((await contactPages(e)).filter((p) => !p.deleted).map((p) => p.title)).toEqual(["Front desk"]);
      expect(await sameAs(e)).toEqual([]);
      // Deleted contacts take their links along, not only out of the live-page view above.
      expect(await rows(e, `SELECT 1 FROM links WHERE link_source = 'contacts'`)).toEqual([]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=the admin's first look at contacts passes the command line's checks, and one request confirms it and
  // switches the account on; fails_when=a GET lists or renews, a malformed, stale or missing value confirms, a change to
  // the account between the look and the confirmation is overwritten, a repeat logs twice, or a member's or a mail
  // account answers; why_new=the confirmation and the switch were two requests on an unlocked snapshot; seam=none
  it("the admin sees what the first sync would do, and one request confirms it and switches the account on", async () => {
    const db = await open();
    const { storage } = db;
    const e = storage.engine();
    try {
      await seedPeople(storage);
      let connections = [ANA, BOB, CY, DESK];
      let onList: () => Promise<void> = async () => {};
      const world: PeopleWorld = {
        calls: [], grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: () => ({ status: 200, body: { connections, nextSyncToken: "sync-1", totalPeople: connections.length } }),
      };
      const people = peopleFetch(world);
      const fetch: typeof people = async (...args) => {
        const res = await people(...args);
        if (String(args[0]).includes("/connections")) await onList();
        return res;
      };
      const account = await connect(storage, "google", fetch);
      await setAccountEnabled(e, account.id, false);
      const deps: AdminConnectorDeps = {
        storage, adminSessionId: () => SESSION, status: () => ({ enabled: true, kekId: kek.id, reason: null }), kek: () => kek,
        providers: runtime(storage, fetch, T0).providers, fetch, env: ENV,
      };
      const ask = async (path: string, body?: unknown) => {
        const url = new URL(`https://brain.example.test/admin/api/connectors${path}`);
        const res = await handleAdminConnectors(new Request(url.href, body === undefined ? {} : {
          method: "POST", headers: { origin: url.origin, "content-type": "application/json" }, body: JSON.stringify(body),
        }), url, deps);
        return res === null ? { status: 404, body: {} as Record<string, any> } : { status: res.status, body: await res.json() as Record<string, any> };
      };
      const path = `/accounts/${account.id}/contacts`;
      const stored = async () => {
        const a = (await getAccount(e, account.id))!;
        return [a.config["contacts_confirmed"] ?? null, a.enabled];
      };
      const audits = () => rows(e, `SELECT actor FROM connector_audit WHERE action = 'contacts_confirmed' AND account_id = $1`, [account.id]);

      expect((await ask("")).body).toMatchObject({ attention_total: 1, accounts: [{ id: account.id, contacts_confirmed: false }] });
      // Looking can renew the account's credential, so a plain GET never does it.
      const quiet = world.calls.length;
      expect((await ask(path)).status).toBe(404);
      expect(world.calls.length).toBe(quiet);

      const look = await ask(`${path}/preview`, {});
      expect(look).toMatchObject({ status: 200, body: { ok: true, preview: { confirmed: false, contacts: 4, would_create: 4, would_link: 1, ambiguous: 1 } } });
      expect(await contactPages(e)).toEqual([]);
      const shown = (l: typeof look) => ({ plan_hash: l.body.preview.plan_hash, revision: l.body.revision });

      // A value no preview could have shown is refused before the provider is asked anything.
      const before = world.calls.length;
      for (const bad of [{}, { ...shown(look), plan_hash: "nope" }, { ...shown(look), revision: 7 }, { plan_hash: shown(look).plan_hash }]) {
        expect((await ask(path, bad)).status).toBe(400);
      }
      expect(world.calls.length).toBe(before);

      // The address book changed after the look: the old value no longer confirms, and nothing starts.
      connections = [ANA, BOB, CY];
      expect(await ask(path, shown(look))).toMatchObject({ status: 409, body: { error: "stale_plan", preview: { contacts: 3 } } });
      expect(await stored()).toEqual([null, false]);

      // The account changed after the look, and once more while the confirmation was listing: 409, nothing written.
      const again = await ask(`${path}/preview`, {});
      await e.query(`UPDATE connector_accounts SET status = 'paused' WHERE id = $1`, [account.id]);
      expect((await ask(path, shown(again))).status).toBe(409);
      await e.query(`UPDATE connector_accounts SET status = 'active' WHERE id = $1`, [account.id]);
      onList = async () => { await e.query(`UPDATE connector_accounts SET status = 'revoked' WHERE id = $1`, [account.id]); };
      expect(await ask(path, shown(again))).toMatchObject({ status: 409, body: { error: "account_changed" } });
      expect(await stored()).toEqual([null, false]);
      expect(await audits()).toEqual([]);
      onList = async () => {};
      await e.query(`UPDATE connector_accounts SET status = 'active' WHERE id = $1`, [account.id]);

      // One request confirms and switches on; the same one again changes nothing and logs nothing.
      expect(await ask(path, shown(again))).toMatchObject({ status: 200, body: { ok: true, enabled: true } });
      expect(await stored()).toEqual([true, true]);
      expect(await ask(path, shown(again))).toMatchObject({ status: 200, body: { ok: true, enabled: true } });
      expect(await audits()).toEqual([{ actor: "admin" }]);
      expect((await ask("")).body).toMatchObject({ attention_total: 0, accounts: [{ contacts_confirmed: true, enabled: true }] });

      await e.query(`UPDATE connector_accounts SET services = '{gmail}' WHERE id = $1`, [account.id]);
      expect(await ask(`${path}/preview`, {})).toMatchObject({ status: 400, body: { error: "no_contacts" } });
      await e.query(`INSERT INTO members (id, display_name) VALUES ('anna', 'Anna')`);
      await e.query(`UPDATE connector_accounts SET member_id = 'anna' WHERE id = $1`, [account.id]);
      expect(await ask(`${path}/preview`, {})).toMatchObject({ status: 409, body: { error: "member_source" } });
    } finally {
      await db.close();
    }
  });

  it("a look made before a reconnect confirms nothing after it, and a renewed token changes nothing", async () => {
    // Value: protects=sync starts only for the access the owner looked at; fails_when=a reconnect that keeps every other
    // value of the account passes for the same account, or a renewal asks for a new look; why_new=the check above
    // changes the account row, which a reconnect may leave as it was; seam=none
    const db = await open();
    const { storage } = db;
    const e = storage.engine();
    try {
      let onList: () => Promise<void> = async () => {};
      const world: PeopleWorld = {
        calls: [], grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: () => ({ status: 200, body: { connections: [ANA, BOB], nextSyncToken: "sync-1", totalPeople: 2 } }),
      };
      const people = peopleFetch(world);
      const fetch: typeof people = async (...args) => {
        const res = await people(...args);
        if (String(args[0]).includes("/connections")) await onList();
        return res;
      };
      const account = await connect(storage, "google", fetch);
      await setAccountEnabled(e, account.id, false);
      const deps: AdminConnectorDeps = {
        storage, adminSessionId: () => SESSION, status: () => ({ enabled: true, kekId: kek.id, reason: null }), kek: () => kek,
        providers: runtime(storage, fetch, T0).providers, fetch, env: ENV,
      };
      const ask = async (path: string, body: unknown) => {
        const url = new URL(`https://brain.example.test/admin/api/connectors/accounts/${account.id}/contacts${path}`);
        const res = (await handleAdminConnectors(new Request(url.href, {
          method: "POST", headers: { origin: url.origin, "content-type": "application/json" }, body: JSON.stringify(body),
        }), url, deps))!;
        return { status: res.status, body: await res.json() as Record<string, any> };
      };
      const shown = (l: Awaited<ReturnType<typeof ask>>) => ({ plan_hash: l.body.preview.plan_hash, revision: l.body.revision });
      const tokens = { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "test-refresh-2" };
      const later = new Date(Date.now() + HOUR);
      const reconnect = () => storeCredential(e, kek, account, tokens, { scopes: [GOOGLE_CONTACTS_READONLY], expiresAt: later });

      // Reconnected after the look: refused before anything is listed.
      const old = await ask("/preview", {});
      await reconnect();
      const before = world.calls.length;
      expect(await ask("", shown(old))).toMatchObject({ status: 409, body: { error: "account_changed" } });
      expect(world.calls.length).toBe(before);

      // Reconnected while the confirmation lists. A look asked for after that does not join the older listing.
      const look = await ask("/preview", {});
      let after: ReturnType<typeof ask> | undefined;
      let listings = 0;
      onList = async () => {
        if (++listings > 1) return;
        await reconnect();
        after = ask("/preview", {});
        // Joined to this listing, it would wait for itself.
        await Promise.race([after, new Promise((r) => setTimeout(r, 1000))]);
      };
      expect(await ask("", shown(look))).toMatchObject({ status: 409, body: { error: "account_changed" } });
      expect(listings).toBe(2);
      expect((await getAccount(e, account.id))!.enabled).toBe(false);
      expect(await rows(e, `SELECT 1 FROM connector_audit WHERE action = 'contacts_confirmed'`)).toEqual([]);

      // A renewal is the same access: before the confirmation, and while it lists.
      onList = async () => { expect(await renewCredential(e, kek, account, tokens, { expiresAt: later })).toBe(true); };
      expect(await renewCredential(e, kek, account, tokens, { expiresAt: later })).toBe(true);
      expect(await ask("", shown(await after!))).toMatchObject({ status: 200, body: { ok: true, enabled: true } });
    } finally {
      await db.close();
    }
  });

  it("two looks at one account at once list its address book once", async () => {
    // Value: protects=a second click or tab does not list the same address book again; fails_when=each request starts
    // its own listing; why_new=nothing covered two requests at once; seam=none
    const db = await open();
    const { storage } = db;
    try {
      const world: PeopleWorld = {
        calls: [], grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: () => ({ status: 200, body: { connections: [ANA, BOB], nextSyncToken: "sync-1", totalPeople: 2 } }),
      };
      const fetch = peopleFetch(world);
      const account = await connect(storage, "google", fetch);
      const deps: AdminConnectorDeps = {
        storage, adminSessionId: () => SESSION, status: () => ({ enabled: true, kekId: kek.id, reason: null }), kek: () => kek,
        providers: runtime(storage, fetch, T0).providers, fetch, env: ENV,
      };
      const look = async () => {
        const url = new URL(`https://brain.example.test/admin/api/connectors/accounts/${account.id}/contacts/preview`);
        return (await handleAdminConnectors(new Request(url.href, { method: "POST", headers: { origin: url.origin }, body: "{}" }), url, deps))!.status;
      };
      const before = world.calls.length;
      expect(await Promise.all([look(), look(), look()])).toEqual([200, 200, 200]);
      expect(world.calls.length - before).toBe(1);
    } finally {
      await db.close();
    }
  });

  it("counts 5,000 contacts in a fixed number of statements, by the same rule as one contact", async () => {
    // Value: protects=the preview of a full address book stays cheap and says what the sync would do; fails_when=a
    // statement runs per contact, or the batched match differs from the single one; why_new=the other tests preview
    // four contacts; seam=none
    const db = await open();
    try {
      await registerSource(db.storage.engine(), { id: SOURCE, kind: "contacts", pathPrefix: "people/" });
      await seedPeople(db.storage);
      const truths = [
        { emails: ["ana@example.net"], phones: [] }, { emails: [], phones: ["+1 555 010 2000"] },
        { emails: ["dana@example.net", "ana@example.net"], phones: [] }, { emails: ["nobody@example.org"], phones: [] }, { emails: ["info@example.net"], phones: [] },
      ];
      const items = Array.from({ length: 5000 }, (_, i) => ({
        slug: `people/contact-${i.toString(16).padStart(16, "0")}`, title: `Contact ${i}`, body: "x", truth: truths[i % truths.length]!,
      }));
      await putPage(db.storage, { slug: items[0]!.slug, type: "person", title: "Contact 0", markdown_body: "x", source_id: SOURCE });
      const adapter = {
        page: async ({ page }: { page: number }) => ({ ok: true, items: items.slice(page * 1000, (page + 1) * 1000), checkpoint: null, done: page === 4 }),
      } as unknown as SyncAdapter;
      let statements = 0;
      const e = db.storage.engine();
      const counted = new Proxy(e, {
        get(t, k) {
          const v = Reflect.get(t, k) as unknown;
          if (k === "query") return (...args: Parameters<Engine["query"]>) => { statements++; return t.query(...args); };
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      const p = await previewContacts(counted, adapter, {} as ConnectorClient, { id: "a", sourceId: SOURCE } as SyncAccount);
      expect(p).toMatchObject({ contacts: 5000, would_create: 4999, would_update: 1, would_link: 1000, ambiguous: 2000, no_match: 1000, no_keys: 1000, truncated: false });
      expect(statements).toBeLessThanOrEqual(21);
    } finally {
      await db.close();
    }
  });

  it("a contact page gone without its cleanup loses its link and review at the next resettle", async () => {
    // Value: protects=no same_as link or owner review outlives its contact page; fails_when=cleanup runs only in the
    // upstream-delete hook, so a crash after the soft delete (or a purge) leaves both; why_new=the sync tests delete
    // through the hook only; seam=none
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "contacts", pathPrefix: "people/" });
      await putPage(db.storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana." });
      await putPage(db.storage, { slug: "people/contact-0123456789abcdef", type: "person", title: "Ana", markdown_body: "Ana.", source_id: SOURCE });
      await e.query(
        `INSERT INTO links (source_slug, target_slug, type, inferred_confidence, link_kind, origin_slug, origin_field, resolution_type, link_source, source_id)
         VALUES ('people/contact-0123456789abcdef', 'people/ana-lee', 'same_as', 1.0, 'plain', 'people/contact-0123456789abcdef', 'emails_phones', 'qualified', 'contacts', $1)`,
        [SOURCE],
      );
      await e.query(`INSERT INTO contact_identity_reviews (source_id, contact_slug, candidates) VALUES ($1, 'people/contact-0123456789abcdef', $2)`, [SOURCE, ["people/a", "people/b"]]);
      await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = 'people/contact-0123456789abcdef'`);
      await resettleContactIdentities(e, SOURCE);
      expect(await rows(e, `SELECT 1 FROM links WHERE link_source = 'contacts'`)).toEqual([]);
      expect(await rows(e, `SELECT 1 FROM contact_identity_reviews`)).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("contacts are matched again when a person page's addresses change or it is purged, not on every edit of one", async () => {
    // Value: protects=a sync every few minutes re-reads the address book only when an answer can change; fails_when=any
    // edit of a person page starts a pass, or a page purged outright leaves its link until the next edit; seam=none
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "contacts", pathPrefix: "people/" });
      const person = (slug: string, body: string, email: string) => putPage(db.storage, { slug, type: "person", markdown_body: body, compiled_truth: { email } });
      await person("people/ana-lee", "Ana.", "ana@example.net");
      await putPage(db.storage, { slug: "people/contact-0123456789abcdef", type: "person", title: "Ana", markdown_body: "Ana.", source_id: SOURCE, compiled_truth: { emails: ["ana@example.net"], phones: [] } });
      const linked = async () => (await rows<{ target_slug: string }>(e, `SELECT target_slug FROM links WHERE link_source = 'contacts'`)).map((r) => r.target_slug);
      expect(await resettleContactIdentities(e, SOURCE)).toBe(1);
      expect(await linked()).toEqual(["people/ana-lee"]);
      await person("people/ana-lee", "Ana moved to another team.", "ana@example.net");
      expect(await resettleContactIdentities(e, SOURCE)).toBe(0);
      // The older of two holders purged outright: no date moves.
      await person("people/ana-other", "Another Ana.", "ana@example.net");
      expect(await resettleContactIdentities(e, SOURCE)).toBe(1);
      expect(await linked()).toEqual([]);
      await e.query(`DELETE FROM pages WHERE slug = 'people/ana-lee'`);
      expect(await resettleContactIdentities(e, SOURCE)).toBe(1);
      expect(await linked()).toEqual(["people/ana-other"]);
    } finally {
      await db.close();
    }
  });

  it("a run that ends while contacts are linked again writes nothing more, and the next one finishes the pass", async () => {
    // Value: protects=a paused, disconnected or superseded run changes no contact link, and the contacts it did not reach
    // are still rechecked; fails_when=a write skips the run's fence, RunEnded fails the job, or the stopped pass counts as
    // done; why_new=the retention sweep's fence is tested, not the contacts step after it; seam=none
    const db = await open();
    const { storage } = db;
    const e = storage.engine();
    try {
      await seedPeople(storage);
      const fetch = peopleFetch({
        calls: [], grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: () => ({ status: 200, body: { connections: [ANA, BOB, CY, DESK], nextSyncToken: "sync-1" } }),
      });
      const account = await connect(storage, "google", fetch);
      const dry = await dryRun(storage, fetch, account.id);
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: String(dry.out.plan_hash) })).code).toBe(0);
      await run(storage, fetch, account.id);
      const { rt } = runtime(storage, fetch, T0);
      const sweep = rt.depsFor((await rt.loadAccount(account.id))!).sweepRetention!;
      const written = async () => ({
        links: (await rows<{ person: string }>(e, `SELECT target_slug AS person FROM links WHERE link_source = 'contacts' ORDER BY 1`)).map((r) => r.person),
        config: await rows(e, `SELECT key, value FROM config WHERE key LIKE 'contacts.resettle%' ORDER BY key`),
      });
      const declare = async (ana: boolean) => {
        await putPage(storage, { slug: "people/ana-lee", type: "person", title: "Ana Lee", markdown_body: "Ana.", compiled_truth: ana ? { email: "ana@example.net" } : { email: "ana@example.org" } });
        await putPage(storage, { slug: "people/cy-hale", type: "person", title: "Cy Hale", markdown_body: "Cy.", compiled_truth: ana ? {} : { email: "cy@example.org" } });
      };
      // The run ends at its first check, at its second, and so on until a pass gets through.
      let finished = false;
      for (let checks = 0; !finished; checks++) {
        expect(checks).toBeLessThan(20);
        const ana = checks % 2 === 1;
        await declare(ana);
        const before = await written();
        let left = checks;
        finished = true;
        expect(await sweep(storage, async () => {
          if (left-- <= 0) { finished = false; throw new RunEnded(); }
        })).toBe(0);
        // The retention sweep checks once itself: a run that ended there, or right after it, leaves everything as it was.
        if (checks <= 1) expect([checks, await written()]).toEqual([checks, before]);
        await sweep(storage, async () => {});
        // Whatever the cut pass reached, the next one leaves every contact as the person pages say.
        expect([checks, (await written()).links]).toEqual([checks, [ana ? "people/ana-lee" : "people/cy-hale"]]);
      }
    } finally {
      await db.close();
    }
  });

  it("Google: a page token refused in the middle of a changes pass starts that pass over", async () => {
    // Value: protects=a contacts account keeps syncing after Google refuses a page token mid-pass; fails_when=only
    // a full listing restarts on a refused page token, so the stored cursor fails every run; why_new=the other
    // tests refuse sync tokens, never a page token of a changes pass; seam=none
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      let refused = 0;
      const world: PeopleWorld = {
        calls: [],
        grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
        connections: (q) => {
          if (!q.get("syncToken")) return { status: 200, body: { connections: [ANA], nextSyncToken: "sync-1" } };
          if (q.get("pageToken") === "stale") {
            refused++;
            return { status: 400, body: { error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } } };
          }
          return refused === 0
            ? { status: 200, body: { connections: [BOB], nextPageToken: "stale" } }
            : { status: 200, body: { connections: [BOB, DESK], nextSyncToken: "sync-2" } };
        },
      };
      const fetch = peopleFetch(world);
      const account = await connect(storage, "google", fetch);
      const dry = await dryRun(storage, fetch, account.id);
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: String(dry.out.plan_hash) })).code).toBe(0);
      await run(storage, fetch, account.id);
      await run(storage, fetch, account.id, T0 + HOUR);
      expect(refused).toBe(1);
      expect((await contactPages(e)).filter((p) => !p.deleted).map((p) => p.title)).toEqual(["Ana Lee", "Bob Stone", "Front desk"]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a contact added while a first listing or a relisting takes several runs has its page after the next
  // run, with the day's history allowance used up, and the listing still ends whole; fails_when=it waits for the
  // listing's end, or a refused query or a cursor from before stops the listing. why_new=no other test splits a listing.
  for (const provider of ["google", "microsoft"] as const) it(`${provider}: reads new contacts first in every run of a listing that takes several`, async () => {
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      const card = (n: number, at = T0 - 30 * 24 * HOUR) => provider === "google"
        ? person({ id: `p${n}`, name: `P${n}`, updated: new Date(at).toISOString() })
        : { ...graphContact({ id: `P${n}`, name: `P${n}` }), lastModifiedDateTime: new Date(at).toISOString() };
      let book = [1, 2, 3].map((n) => card(n));
      let added: ReturnType<typeof card>[] = [];
      let refused = false;
      let asked = 0;
      const live = (): { status: number; body: Record<string, unknown> } => {
        asked++;
        return refused ? { status: 400, body: { error: { code: 400, message: "not supported" } } } : { status: 200, body: provider === "google" ? { connections: [...added, ...book] } : { value: added } };
      };
      const fetch = provider === "google"
        ? peopleFetch({
          calls: [], grantedScope: `openid https://www.googleapis.com/auth/userinfo.email ${GOOGLE_CONTACTS_READONLY}`,
          connections: (q) => {
            if (q.get("syncToken")) return { status: 200, body: { connections: [], nextSyncToken: "sync-1" } };
            if (q.get("sortOrder") !== null) return live();
            const at = Number(q.get("pageToken") ?? 0);
            return { status: 200, body: { connections: book.slice(at, at + 1), ...(at + 1 < book.length ? { nextPageToken: String(at + 1) } : { nextSyncToken: "sync-1" }) } };
          },
        })
        : graphContactsFetch({
          calls: [], grantedScope: `${MICROSOFT_CONTACTS_READ} User.Read profile openid email`,
          contacts: (q) => {
            if (q.get("$filter") !== null) return live();
            const at = Number(q.get("$skip") ?? 0);
            return { status: 200, body: { value: book.slice(at, at + 1), ...(at + 1 < book.length ? { "@odata.nextLink": `https://graph.microsoft.com/v1.0/me/contacts?$skip=${at + 1}` } : {}) } };
          },
        });
      const account = await connect(storage, provider, fetch);
      await e.query(`UPDATE connector_accounts SET config = config || '{"contacts_confirmed":true}'::jsonb WHERE id = $1`, [account.id]);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "1", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "1" };
      const titles = async () => (await contactPages(e)).filter((p) => !p.deleted).map((p) => p.title);
      await run(storage, fetch, account.id, T0, env);
      expect(await titles()).toEqual(["P1"]);
      expect(asked).toBe(0);

      added = [card(7, T0 + HOUR / 2)];
      await run(storage, fetch, account.id, T0 + HOUR, env);
      expect(await titles()).toEqual(["P1", "P7"]);
      expect(asked).toBe(1);
      // A listing begun before the changes were kept.
      const st = JSON.parse((await readCursor(e, account.id, "contacts"))!);
      delete st.live;
      await writeCursor(e, account.id, "contacts", JSON.stringify(st));
      added = [card(8, T0 + 1.5 * HOUR), card(7, T0 + HOUR / 2)];
      await run(storage, fetch, account.id, T0 + 2 * HOUR, env);
      expect(await titles()).toEqual(["P1", "P7", "P8"]);
      refused = true;
      book = [...book, ...added];
      for (let day = 1; day < 5; day++) await run(storage, fetch, account.id, T0 + day * 24 * HOUR, env);
      expect(await titles()).toEqual(["P1", "P2", "P3", "P7", "P8"]);
      const rest = (await readCursor(e, account.id, "contacts"))!;
      expect(JSON.parse(rest)).toMatchObject(provider === "google" ? { mode: "sync", token: "sync-1" } : { link: null, incomplete: false });
      expect(rest).not.toContain("live");
    } finally {
      await db.close();
    }
  });

  it("Outlook: confirmed dry run, then a listing at most every six hours that retires what it lacks", async () => {
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      await seedPeople(storage);
      let contacts = [
        graphContact({ id: "AAMk1", name: "Ana Lee", emails: ["ana@example.net"] }),
        graphContact({ id: "AAMk2", name: "Bob Stone", mobile: "+1 555 010 2000" }),
        graphContact({ id: "AAMk3", name: "Cy Hale" }),
      ];
      const world: GraphContactsWorld = {
        calls: [],
        grantedScope: `${MICROSOFT_CONTACTS_READ} User.Read profile openid email`,
        contacts: (q) => q.get("$skip") === null
          ? { status: 200, body: { value: contacts.slice(0, 2), "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/contacts?$skip=2" } }
          : { status: 200, body: { value: contacts.slice(2) } },
      };
      const fetch = graphContactsFetch(world);
      const account = await connect(storage, "microsoft", fetch);
      await run(storage, fetch, account.id);
      expect(world.calls).toHaveLength(0);

      const dry = await dryRun(storage, fetch, account.id);
      expect(dry.out).toMatchObject({ contacts: 3, would_create: 3, would_link: 1, ambiguous: 1, no_match: 0, no_keys: 1 });
      expect((await dryRun(storage, fetch, account.id, { apply: true, planHash: String(dry.out.plan_hash) })).code).toBe(0);
      const before = world.calls.length;
      await run(storage, fetch, account.id);
      expect(world.calls.length - before).toBe(2);
      expect((await contactPages(e)).map((p) => p.title)).toEqual(["Ana Lee", "Bob Stone", "Cy Hale"]);
      expect(await sameAs(e)).toEqual([{ source_slug: await slugOf(e, "Ana Lee"), target_slug: "people/ana-lee" }]);

      // Within six hours nothing is asked; after them, a listing without Cy retires Cy's page.
      contacts = contacts.filter((c) => c.id !== "AAMk3");
      const mid = world.calls.length;
      await run(storage, fetch, account.id, T0 + HOUR);
      expect(world.calls.length).toBe(mid);
      await run(storage, fetch, account.id, T0 + 7 * HOUR);
      expect((await contactPages(e)).filter((p) => !p.deleted).map((p) => p.title)).toEqual(["Ana Lee", "Bob Stone"]);
    } finally {
      await db.close();
    }
  });
});
