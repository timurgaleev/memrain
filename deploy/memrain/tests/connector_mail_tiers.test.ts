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
import { eligibleConnectorPages } from "../src/core/cycle/connector-facts.ts";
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
