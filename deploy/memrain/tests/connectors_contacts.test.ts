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
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { completeConnect, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { googleProvider } from "../src/core/connectors/google/provider.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { GOOGLE_CONTACTS_READONLY } from "../src/core/connectors/google/contacts.ts";
import { MICROSOFT_CONTACTS_READ } from "../src/core/connectors/microsoft/contacts.ts";
import { runConnectorsContacts } from "../src/commands/connectors-contacts.ts";
import { identityCandidates, resettleContactIdentities } from "../src/core/connectors/contacts.ts";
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
      scopes: [GOOGLE_CONTACTS_READONLY], sourceKinds: ["contacts"], apiOrigin: "https://people.googleapis.com", explicitOnly: true,
    });
    const ms = builtinProviders().get("microsoft")!;
    expect(ms.services.outlook_contacts).toEqual({ scopes: [MICROSOFT_CONTACTS_READ], sourceKinds: ["contacts"], explicitOnly: true });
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

  function runtime(storage: Storage, fetch: ConnectDeps["fetch"], at: number) {
    const r = new ProviderRegistry();
    r.register(googleProvider());
    r.register(microsoftProvider());
    return { providers: r, rt: connectorRuntime(storage, { kek, providers: r, fetch, env: ENV, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t) }) };
  }

  async function run(storage: Storage, fetch: ConnectDeps["fetch"], accountId: string, at = T0) {
    const { rt } = runtime(storage, fetch, at);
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
      expect((await rows<{ owner_only: boolean }>(e, `SELECT owner_only FROM sources WHERE id = $1`, [SOURCE]))[0]!.owner_only).toBe(true);
      expect((await setSourceOwnerOnly(e, SOURCE, false)).owner_only).toBe(true);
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
