/**
 * Mail tiers, end to end: a recorded Gmail mailbox and a recorded Outlook
 * mailbox go through the real connector sync (adapter, renderer, runtime) on
 * both engines, then through the selection the paid connector-facts phase
 * reads. A bulk thread the owner never wrote in is stored as a `record` page
 * (kept, searchable, `facts_extraction: false`) and is never selected; the
 * same kind of thread with an owner reply stays full and is selected; a thread
 * with a sender on MEMRAIN_CONNECTOR_PRIVATE_SENDERS is stored as `private`
 * and never selected; an ordinary human thread is selected.
 *
 * Value: protects=paid connector fact extraction never reads newsletters, notices and receipts the owner never
 * answered, nor mail from the owner's private senders, while every such page is still stored; fails_when=the
 * renderer stops stamping the tier, the facts selection stops honouring the page's truth, or an owner reply no longer
 * lifts the stamp; why_new=connector_facts_phase.test.ts seeds pages by hand and no connector set
 * facts_extraction before; seam=none (real sync with recorded fakes, real eligibleConnectorPages query);
 * no_claim=Gmail and Graph are recorded in-process fakes, real provider bulk classification (Gmail categories,
 * Outlook focused/other) is not exercised, and no model is called.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { gmailFetch, plainMessage, type GmailWorld, type RawMessage } from "./helpers/gmail-fake.ts";
import { GOOGLE_ACCESS_TOKEN } from "./helpers/google-calendar-fake.ts";
import { addMessage, FOLDERS, GRAPH_ACCESS_TOKEN, GRAPH_REFRESH_TOKEN, outlookFetch, outlookTestProvider, outlookWorld, type GraphMessage } from "./helpers/outlook-mail-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { GOOGLE_GMAIL_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { OUTLOOK_MAIL_SERVICE } from "../src/core/connectors/microsoft/mail.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { classifyMailTier, isPrivateParticipant, parsePrivateSenders } from "../src/core/connectors/mail-tiers.ts";
import { parseAddress, parseAddressList } from "../src/core/connectors/google/gmail-mime.ts";
import { eligibleConnectorPages } from "../src/core/cycle/connector-facts.ts";
import { applyTierRestamp, mailAddresses, previewTierRestamp } from "../src/core/mail-tier-restamp.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const OWNER = "owner@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const DAY = 86_400_000;
const HAIKU = "eu.anthropic.claude-haiku-5-5";

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

function gmailMailbox(): RawMessage[] {
  return [
    plainMessage("n1", "tn", T0 - 3 * DAY, { "From": "Shop Weekly <weekly@shop.example>", "To": OWNER, "Subject": "This week", "List-Unsubscribe": "<https://shop.example/u>" },
      "Top deals this month. Did you see our new arrivals in the spring collection?"),
    plainMessage("w1", "tw", T0 - 4 * DAY, { "From": "Club News <news@club.example>", "To": OWNER, "Subject": "Club news", "List-Unsubscribe": "<https://club.example/u>" },
      "The spring tournament opens on 3 April; members sign up by replying."),
    plainMessage("w2", "tw", T0 - 3 * DAY, { From: `Owner <${OWNER}>`, To: "Club News <news@club.example>", Subject: "Re: Club news" },
      "Please sign me up for the spring tournament.", ["SENT"]),
    plainMessage("p1", "tp", T0 - 2 * DAY, { From: "Dr Lee <dr.lee@clinic.example>", To: OWNER, Subject: "Results" },
      "Your test results are ready; we will go through them on Monday at nine."),
    plainMessage("h1", "th", T0 - 2 * DAY, { From: "Carol Diaz <carol@example.com>", To: OWNER, Subject: "Venue" },
      "Can you confirm the venue for the offsite by Friday? Lisbon or Porto both work."),
  ];
}

/** thread/conversation id → its page's truth. */
async function truthByThread(e: Engine, accountId: string): Promise<Map<string, Record<string, unknown>>> {
  const rows = (await e.query<{ external_id: string; compiled_truth: Record<string, unknown> }>(
    `SELECT ci.external_id, p.compiled_truth FROM connector_items ci
       JOIN pages p ON p.slug = ci.page_slug AND p.deleted_at IS NULL
      WHERE ci.account_id = $1`, [accountId])).rows;
  return new Map(rows.map(r => [r.external_id, r.compiled_truth]));
}

/** The thread ids the connector-facts phase would read next for this account. */
async function selected(e: Engine, accountId: string, sourceId: string): Promise<string[]> {
  const slugs = new Set((await eligibleConnectorPages(e, { id: accountId, source_id: sourceId, source_kind: "mailbox" }, HAIKU, 50)).map(p => p.slug));
  const rows = (await e.query<{ external_id: string; page_slug: string }>(
    `SELECT external_id, page_slug FROM connector_items WHERE account_id = $1`, [accountId])).rows;
  return rows.filter(r => slugs.has(r.page_slug)).map(r => r.external_id).sort();
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`mail tiers (${name})`, () => {
  it("gmail: a newsletter and a private sender's mail are stored but never selected for facts; an answered newsletter and a human thread are", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const source = "mail";
      await registerSource(e, { id: source, kind: "mailbox", pathPrefix: "mail/" });
      const account = await createAccount(e, { sourceId: source, provider: "google", services: ["gmail"], principalRef: "admin:operator", accountLabel: OWNER });
      await storeCredential(e, kek, account, { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "1//test-refresh" }, {
        scopes: ["email", GOOGLE_GMAIL_READONLY, "openid"], expiresAt: new Date(T0 + 3_000_000),
      });
      await setAccountEnabled(e, account.id, true);
      const providers = new ProviderRegistry();
      providers.register(googleProvider());
      const w: GmailWorld = { messages: gmailMailbox(), profile: "profile", history: () => "historyEmpty", calls: [] };
      const env: NodeJS.ProcessEnv = {
        MEMRAIN_CONNECTORS_ENABLED: "1",
        MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
        MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
        MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@clinic.example, someone@else.example",
      };
      const rt = connectorRuntime(db.storage, {
        kek, providers, fetch: gmailFetch(w), env, now: () => T0, sleep: async () => {},
        embedFn: async (t: string) => deterministicEmbed(t),
      });
      const loaded = (await rt.loadAccount(account.id))!;
      expect((await runConnectorSync(db.storage, loaded, rt.depsFor(loaded))).status).toBe("success");

      const truth = await truthByThread(e, account.id);
      expect([...truth.keys()].sort()).toEqual(["th", "tn", "tp", "tw"]);
      expect(truth.get("tn")).toMatchObject({ ingest_tier: "record", facts_extraction: false });
      expect(truth.get("tp")).toMatchObject({ ingest_tier: "private", facts_extraction: false });
      for (const full of ["tw", "th"]) {
        expect(truth.get(full)!["facts_extraction"]).toBeUndefined();
        expect(truth.get(full)!["ingest_tier"]).toBeUndefined();
      }
      expect(await selected(e, account.id, source)).toEqual(["th", "tw"]);
    } finally { await db.close(); }
  });

  it("outlook: a bulk conversation is a record page until the owner replies; a private sender's conversation is never selected", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const source = "outlook";
      await registerSource(e, { id: source, kind: "mailbox", pathPrefix: "mail/" });
      const account = await createAccount(e, { sourceId: source, provider: "microsoft", services: [OUTLOOK_MAIL_SERVICE], principalRef: "admin:operator", accountLabel: OWNER });
      await storeCredential(e, kek, account, { access_token: GRAPH_ACCESS_TOKEN, refresh_token: GRAPH_REFRESH_TOKEN }, {
        scopes: ["Mail.Read", "User.Read", "email", "offline_access", "openid"], expiresAt: new Date(T0 + 3_000_000),
      });
      await setAccountEnabled(e, account.id, true);
      const providers = new ProviderRegistry();
      providers.register(outlookTestProvider());
      const world = outlookWorld();
      const env: NodeJS.ProcessEnv = {
        MEMRAIN_CONNECTORS_ENABLED: "1",
        MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-0000-0000-00000000c0de",
        MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-client-secret-value",
        MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "# the owner's private contacts\ncarol@example.com",
      };
      const sync = async (at: number) => {
        const rt = connectorRuntime(db.storage, {
          kek, providers, fetch: outlookFetch(world), env, now: () => at, sleep: async () => {},
          embedFn: async (t: string) => deterministicEmbed(t),
        });
        const loaded = (await rt.loadAccount(account.id))!;
        expect((await runConnectorSync(db.storage, loaded, rt.depsFor(loaded))).status).toBe("success");
      };
      await sync(T0);

      let truth = await truthByThread(e, account.id);
      // conv-B: the List-Unsubscribe / List-Id / Precedence: bulk newsletter.
      expect(truth.get("conv-B")).toMatchObject({ ingest_tier: "record", facts_extraction: false });
      expect(truth.get("conv-E")).toMatchObject({ ingest_tier: "private", facts_extraction: false });
      expect(truth.get("conv-A")!["facts_extraction"]).toBeUndefined();
      let picked = await selected(e, account.id, source);
      expect(picked).toContain("conv-A");
      for (const skipped of ["conv-B", "conv-E"]) expect(picked).not.toContain(skipped);

      // The owner answers the newsletter: the updated conversation is full again and is read.
      const b1 = world.messages.find(m => m.id === "b1")!;
      addMessage(world, {
        ...structuredClone(b1), id: "b2", parentFolderId: FOLDERS.sentitems!, changeKey: "CQAAABYAAAb2",
        receivedDateTime: new Date(T0 - DAY).toISOString(), sentDateTime: new Date(T0 - DAY).toISOString(),
        subject: "RE: This week", internetMessageId: "<b2@example.test>", internetMessageHeaders: [],
        from: { emailAddress: { name: "Owner", address: OWNER } }, sender: { emailAddress: { name: "Owner", address: OWNER } },
        toRecipients: [{ emailAddress: { name: "Shop Weekly", address: "weekly@shop.example" } }],
        body: { contentType: "text", content: "Please hold the blue jacket in size M for me until Saturday." },
      } as GraphMessage);
      await sync(T0 + 3_600_000);

      truth = await truthByThread(e, account.id);
      expect(truth.get("conv-B")!["facts_extraction"]).toBeUndefined();
      expect(truth.get("conv-B")!["ingest_tier"]).toBeUndefined();
      picked = await selected(e, account.id, source);
      expect(picked).toContain("conv-B");
      expect(picked).not.toContain("conv-E");
    } finally { await db.close(); }
  });
});

// Value: protects=mail of a listed domain is private also when its address cannot be read as one; fails_when=an adapter
// or the page drops such an address, so its domain is lost; why_new=every other address in these tests parses;
// seam=none (the adapters' own parsers)
describe("an address that does not parse", () => {
  const { list } = parsePrivateSenders("@clinic.example, kim@club.example");
  const odd = ["\"a b\"@clinic.example", "lee@clinic.example (Lee)", "a@b@clinic.example", "'lee@clinic.example'", "lee@clinic.example.", "\"kim\"@club.example", "kim@club.example (Kim)"];

  it("still counts by its domain, and by itself where it can be read", () => {
    for (const raw of odd) {
      const [bare, named] = [parseAddress(raw)!, parseAddress(`Someone <${raw}>`)!];
      expect([raw, isPrivateParticipant(bare, list), isPrivateParticipant(named, list), named.name]).toEqual([raw, true, true, "Someone"]);
    }
    expect(parseAddressList(`${odd[0]}, "Doe, Jane" <jane@example.com>`)).toHaveLength(2);
    for (const raw of ["\"a b\"@else.example", "a b@notclinic.example", "lee@clinic.example.else", "a@clinic.examplé", "no address"]) {
      expect([raw, isPrivateParticipant(parseAddress(raw) ?? { name: null, email: null }, list)]).toEqual([raw, false]);
    }
  });

  it("makes new mail private, and is told apart on the stored page", () => {
    const m = { id: "m", messageIdHeader: null, subject: "s", from: parseAddress(odd[0]!)!, to: [], cc: [], date: "2026-11-16T10:00:00Z", bodyText: "t", bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [] };
    expect(classifyMailTier({ service: "gmail", accountLabel: OWNER, privateSenders: list }, [m], [false], () => false)).toBe("private");
    const page = (from: string) => mailAddresses(`## Message 1\n\nFrom: ${from}\nDate: x\n`);
    expect(page("\"a b\"@clinic.example")).toEqual({ senders: [], all: [], unread: ["clinic.example"] });
    expect(page("Kim <kim@club.example>")).toEqual({ senders: ["kim@club.example"], all: ["kim@club.example"], unread: [] });
  });
});

const CLINIC = "lee@clinic.example";
const ODD = "\"a b\"@clinic.example";
interface Mail { thread: string; from: string; text?: string }

/** One mailbox at each provider: the same mail, served by its fake. */
const PROVIDERS = {
  gmail: (mail: readonly Mail[]): FetchFn => gmailFetch({
    messages: mail.map((m, i) => plainMessage(`m${i}`, m.thread, T0 - 2 * DAY + i, {
      From: m.from, To: OWNER, Subject: `About ${m.thread}`,
    }, m.text ?? "We will go through it together on Monday.")),
    profile: "profile", history: () => "historyEmpty", calls: [],
  }),
  outlook: (mail: readonly Mail[]): FetchFn => {
    const who = (address: string) => ({ emailAddress: { name: address, address } });
    return outlookFetch(outlookWorld({
      messages: mail.map((m, i): GraphMessage => {
        const at = new Date(T0 - 2 * DAY + i * 1000).toISOString();
        return {
          "id": `m${i}`, "conversationId": m.thread, "parentFolderId": FOLDERS.inbox!, "changeKey": `ck${i}`, "receivedDateTime": at, "sentDateTime": at,
          "internetMessageId": `<m${i}@example.net>`, "from": who(m.from), "toRecipients": [who(OWNER)], "ccRecipients": [], "categories": [],
          "internetMessageHeaders": [],
          "subject": `About ${m.thread}`, "body": { contentType: "text", content: m.text ?? "We will go through it together on Monday." },
        };
      }),
    }));
  },
};
type ProviderName = keyof typeof PROVIDERS;

async function connectMailbox(e: Engine, provider: ProviderName): Promise<string> {
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
  const gmail = provider === "gmail";
  const account = await createAccount(e, {
    sourceId: "mail", provider: gmail ? "google" : "microsoft", services: [gmail ? "gmail" : OUTLOOK_MAIL_SERVICE], principalRef: "admin:operator", accountLabel: OWNER,
  });
  await storeCredential(e, kek, account, gmail ? { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: "1//test-refresh" } : { access_token: GRAPH_ACCESS_TOKEN, refresh_token: GRAPH_REFRESH_TOKEN }, {
    scopes: gmail ? ["email", GOOGLE_GMAIL_READONLY, "openid"] : ["Mail.Read", "User.Read", "email", "offline_access", "openid"], expiresAt: new Date(T0 + 3_000_000),
  });
  await setAccountEnabled(e, account.id, true);
  return account.id;
}

const LISTED = { MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@clinic.example" };
const OTHERS = { MEMRAIN_CONNECTOR_PRIVATE_SENDERS: "@other.example" };

async function syncMail(storage: Storage, accountId: string, fetch: FetchFn, maxPartBytes?: number) {
  const providers = new ProviderRegistry();
  providers.register(googleProvider());
  providers.register(outlookTestProvider());
  const rt = connectorRuntime(storage, {
    kek, providers, fetch, now: () => T0, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t), ...(maxPartBytes ? { maxPartBytes } : {}),
    env: {
      MEMRAIN_CONNECTORS_ENABLED: "1",
      MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com", MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
      MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-0000-0000-00000000c0de", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-client-secret-value",
      ...LISTED,
    },
  });
  const loaded = (await rt.loadAccount(accountId))!;
  return runConnectorSync(storage, loaded, rt.depsFor(loaded));
}

/** Every stored mail page's part and tier. */
const tiersOf = async (e: Engine): Promise<string[]> => (await e.query<{ t: string }>(
  `SELECT coalesce(compiled_truth->>'part', 'whole') || ' ' || coalesce(compiled_truth->>'ingest_tier', 'full') || ' ' || coalesce(compiled_truth->>'facts_extraction', '-') AS t
     FROM pages WHERE source_id = 'mail' AND deleted_at IS NULL ORDER BY 1`)).rows.map(r => r.t);
/** Re-marks the stored mail by the list in `env`: how many pages changed. */
const restamp = async (e: Engine, env: NodeJS.ProcessEnv): Promise<number> => (await applyTierRestamp(e, (await previewTierRestamp(e, env)).plan_hash, env)).applied;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) for (const provider of Object.keys(PROVIDERS) as ProviderName[]) describe(`private ${provider} mail (${name})`, () => {
  // Value: protects=no page of a long private thread is read by a model, whichever page the address is on;
  // fails_when=only the contents page is marked, new or re-marked, or a part keeps its mark when the thread is lifted;
  // why_new=every other mail test stores one page per thread; seam=none
  it("a thread stored as several pages is marked as a whole, when new and when the list changes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connectMailbox(e, provider);
      // The listed person is in the first message only, so the later parts do not name them.
      const long = ["one", "two", "three", "four"].map((n, i): Mail => ({ thread: "long", from: i === 0 ? CLINIC : "erin@example.com", text: `Part ${n} of the plan. ${"Some more of the plan. ".repeat(25)}` }));
      const all = (tier: string) => ["1", "2", "3", "4", "whole"].map(p => `${p} ${tier}`);
      expect((await syncMail(db.storage, id, PROVIDERS[provider](long), 800)).status).toBe("success");
      expect(await tiersOf(e)).toEqual(all("private false"));
      expect(await restamp(e, OTHERS)).toBe(5);
      expect(await tiersOf(e)).toEqual(all("full -"));
      expect(await restamp(e, LISTED)).toBe(5);
      expect(await tiersOf(e)).toEqual(all("private false"));
    } finally { await db.close(); }
  });

  // Value: protects=mail whose sender's address does not parse is private by its domain, and is never lifted;
  // fails_when=the adapter drops the address or the restamp reads the page as naming no one listed; why_new=as above
  it("an address that does not parse marks new mail by its domain and never lifts stored mail", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connectMailbox(e, provider);
      await syncMail(db.storage, id, PROVIDERS[provider]([{ thread: "odd", from: ODD }]));
      expect(await tiersOf(e)).toEqual(["whole private false"]);
      expect(await restamp(e, LISTED)).toBe(0);
      // Nobody lists the domain any more, but who wrote it is still not known.
      expect(await restamp(e, OTHERS)).toBe(0);
      expect(await tiersOf(e)).toEqual(["whole private false"]);
    } finally { await db.close(); }
  });
});
