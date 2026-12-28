/**
 * The Outlook mail adapter against a recorded Graph mailbox
 * (tests/fixtures/connectors/microsoft-outlook-mail.json), through the real
 * connector runtime and sync engine, on both engines:
 *
 *   - the first sync resolves Inbox and Sent Items by their well-known names,
 *     runs one delta round per folder over the history window
 *     (`receivedDateTime ge`), selects only what grouping needs, never touches
 *     Junk or Deleted Items, and stores one page per conversation with drafts
 *     and junk left out, bodies as text and attachments as receipts;
 *   - a round cut short resumes from its stored @odata.nextLink, without
 *     duplicates; the next round starts from the stored @odata.deltaLink;
 *   - an `@removed` message re-renders its conversation, or, when nothing of
 *     the conversation is left, soft-deletes its page through the upstream
 *     deletion path and its mass-delete guard;
 *   - a lost sync state (410 syncStateNotFound) re-lists the window, writing
 *     nothing twice; a longer history chosen later is loaded beside the live
 *     rounds, resumes, and never deletes; a 429 past the wait cap stops the run with its cursor
 *     kept; a refused refresh parks the account for a reconnect.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import {
  addMessage, conversationCalls, deltaCalls, FOLDERS, GRAPH_ACCESS_TOKEN, GRAPH_REFRESH_TOKEN, markRead, moveMessage,
  OUTLOOK_FIXTURES, outlookFetch, outlookTestProvider, outlookWorld, purgeMessage, type GraphMessage, type OutlookWorld,
} from "./helpers/outlook-mail-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, setAccountConfig, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { olderStream } from "../src/core/connectors/older.ts";
import { accountRef, shortHash } from "../src/core/connectors/model.ts";
import { OUTLOOK_MAIL_MAX_CONVERSATION_BYTES, OUTLOOK_MAIL_SERVICE, outlookMailStream, parseOutlookMailCursor } from "../src/core/connectors/microsoft/mail.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const SOURCE = "outlook";
const OWNER = "owner@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const DAY = 86_400_000;
/** A Graph date literal, as the adapter writes one: whole seconds, UTC. */
const gd = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-0000-0000-00000000c0de",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const INBOX = outlookMailStream("inbox");
const SENT = outlookMailStream("sentitems");
const STORED = ["conv-A", "conv-B", "conv-E", "conv-I", "conv-O", "conv-R"];

const slugOf = (conv: string, firstAt: number) =>
  `mail/${accountRef(OWNER, "microsoft")}/${new Date(firstAt).toISOString().slice(0, 7)}/${shortHash(`thread:${conv}`)}`;
const SLUG_A = slugOf("conv-A", T0 - 10 * DAY);
const SLUG_B = slugOf("conv-B", T0 - 20 * DAY);
const SLUG_E = slugOf("conv-E", T0 - 5 * DAY);

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`outlook mail sync (${name})`, () => {
  function providers(): ProviderRegistry {
    const r = new ProviderRegistry();
    r.register(outlookTestProvider());
    return r;
  }

  async function connected(storage: Storage, config: Record<string, unknown> = {}): Promise<string> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "mailbox", pathPrefix: "mail/" });
    const account = await createAccount(e, { sourceId: SOURCE, provider: "microsoft", services: [OUTLOOK_MAIL_SERVICE], principalRef: "admin:operator", accountLabel: OWNER });
    await storeCredential(e, kek, account, { access_token: GRAPH_ACCESS_TOKEN, refresh_token: GRAPH_REFRESH_TOKEN }, {
      scopes: ["Mail.Read", "User.Read", "email", "offline_access", "openid"], expiresAt: new Date(T0 + 3_000_000),
    });
    if (Object.keys(config).length > 0) await setAccountConfig(e, account.id, config);
    await setAccountEnabled(e, account.id, true);
    return account.id;
  }

  async function run(storage: Storage, w: OutlookWorld, accountId: string, env: NodeJS.ProcessEnv = ENV, at = T0) {
    const rt = connectorRuntime(storage, {
      kek, providers: providers(), fetch: outlookFetch(w), env, now: () => at, sleep: async () => {},
      embedFn: async (t: string) => deterministicEmbed(t),
    });
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  const cursorOf = async (e: Engine, id: string, stream = INBOX) => parseOutlookMailCursor(await readCursor(e, id, stream));
  const livePages = async (e: Engine) =>
    (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'mail/%' ORDER BY slug`, [SOURCE])).rows.map(r => r.slug);
  const items = async (e: Engine, id: string) =>
    (await e.query<{ external_id: string }>(`SELECT external_id FROM connector_items WHERE account_id = $1 AND deleted_upstream_at IS NULL ORDER BY external_id`, [id])).rows.map(r => r.external_id);

  const linksOf = async (e: Engine) => new Map((await e.query<{ id: string; url: string | null }>(`SELECT external_id AS id, source_url AS url FROM connector_items ORDER BY external_id`)).rows.map(r => [r.id, r.url]));
  const listCalls = (w: OutlookWorld) => w.calls.filter(c => c.url.pathname === "/v1.0/me/messages" && !c.url.searchParams.has("$filter"));
  const webLink = (id: string) => `https://outlook.office365.com/owa/?ItemID=${encodeURIComponent(id)}&exvsurl=1&viewmodel=ReadMessageItem`;
  const withLinks = (w: OutlookWorld): OutlookWorld => {
    for (const m of w.messages) m.webLink = webLink(m.id);
    return w;
  };
  const newestKept = (w: OutlookWorld, conv: string) => w.messages
    .filter(m => m.conversationId === conv && m.isDraft !== true && ![FOLDERS.junkemail, FOLDERS.deleteditems, FOLDERS.drafts].includes(m.parentFolderId))
    .sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime))[0]!;

  it("keeps the newest message's own link beside the conversation, never in its page, and none from another host", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = withLinks(outlookWorld());
      newestKept(w, "conv-B").webLink = "https://outlook.example.test/owa/?ItemID=x";
      expect((await run(db.storage, w, id)).status).toBe("success");
      const links = await linksOf(e);
      expect(links.get("conv-A")).toBe(webLink(newestKept(w, "conv-A").id));
      expect(links.get("conv-B")).toBe("");
      // Every item has an answer, so nothing is listed for the fill.
      expect(listCalls(w)).toEqual([]);
      expect(JSON.stringify((await e.query(`SELECT markdown_body, compiled_truth FROM pages`)).rows)).not.toContain("ItemID=");
    } finally {
      await db.close();
    }
  });

  it("gives items stored before links were kept theirs, a page of the listing a run: resumed, stopped by a throttle, no conversation read again, no page written", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = withLinks(outlookWorld());
      await run(db.storage, w, id);
      await e.query(`UPDATE connector_items SET source_url = NULL`);
      // A conversation the mailbox does not list any more must not keep the fill running.
      await e.query(`UPDATE connector_items SET external_id = 'conv-gone' WHERE external_id = 'conv-R'`);
      const pages = async () => (await e.query(`SELECT p.slug, p.updated_at::text AS at, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions FROM pages p ORDER BY p.slug`)).rows;
      const before = await pages();
      w.calls.length = 0;
      w.listPage = 4;
      const total = Math.ceil(w.messages.length / 4);
      expect(total).toBeGreaterThan(2);

      w.list = () => ({ status: 429, body: {}, retryAfter: "3600" });
      expect((await run(db.storage, w, id)).status).toBe("nothing_new");
      expect(listCalls(w)).toHaveLength(1);
      expect([...(await linksOf(e)).values()].every(v => v === null)).toBe(true);
      _resetLimitersForTesting();

      w.list = undefined;
      w.calls.length = 0;
      await run(db.storage, w, id, ENV, T0 + 3_700_000);
      expect(listCalls(w)).toHaveLength(1);
      const first = await linksOf(e);
      expect([...first.values()].some(v => v !== null)).toBe(true);
      expect(first.get("conv-gone")).toBeNull();

      // The stored place no longer holds: the next run begins again.
      w.list = () => ({ status: 410, body: {} });
      await run(db.storage, w, id, ENV, T0 + 3_800_000);
      w.list = undefined;
      w.calls.length = 0;
      for (let i = 0; i < total; i++) await run(db.storage, w, id, ENV, T0 + 3_900_000 + i * 1000);
      expect(listCalls(w).map(c => Number(c.url.searchParams.get("$skip") ?? "0"))).toEqual(Array.from({ length: total }, (_, i) => i * 4));
      const links = await linksOf(e);
      for (const conv of ["conv-A", "conv-E", "conv-I", "conv-O"]) expect(links.get(conv)).toContain("https://outlook.office365.com/owa/?ItemID=");
      expect(links.get("conv-gone")).toBe("");

      w.calls.length = 0;
      await run(db.storage, w, id, ENV, T0 + 3_990_000);
      expect(listCalls(w)).toEqual([]);
      expect(conversationCalls(w)).toEqual([]);
      expect(await pages()).toEqual(before);
    } finally {
      await db.close();
    }
  });

  it("first sync: one delta round per folder over the window, Junk and Deleted Items untouched, one page per conversation", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      const result = await run(db.storage, w, id);
      expect(result.status).toBe("success");
      expect((await getAccount(e, id))!.last_success_at).not.toBeNull();

      const deltas = deltaCalls(w);
      expect(deltas.map(u => u.pathname)).toEqual(["/v1.0/me/mailFolders/inbox/messages/delta", "/v1.0/me/mailFolders/sentitems/messages/delta"]);
      for (const u of deltas) {
        expect(u.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(T0 - 90 * DAY)}`);
        // Grouping needs only these; bodies are read per conversation.
        expect(u.searchParams.get("$select")!.split(",").sort()).toEqual(["conversationId", "parentFolderId", "receivedDateTime"]);
      }
      expect(w.calls.every(c => !/junkemail|deleteditems|drafts/i.test(c.url.pathname))).toBe(true);
      // Every Graph request asks for immutable ids, so a moved message keeps its id.
      expect(w.calls.filter(c => c.url.origin === "https://graph.microsoft.com").every(c => c.prefer?.includes('IdType="ImmutableId"'))).toBe(true);
      const conv = w.calls.find(c => c.url.pathname === "/v1.0/me/messages")!;
      expect(conv.prefer).toContain('outlook.body-content-type="text"');
      expect(conv.url.searchParams.get("$expand")).toBe("attachments($select=name,contentType,size,isInline)");

      expect(await items(e, id)).toEqual(STORED);
      expect(await livePages(e)).toHaveLength(STORED.length);

      const a = (await e.query<{ markdown_body: string; compiled_truth: Record<string, unknown> }>(
        `SELECT markdown_body, compiled_truth FROM pages WHERE slug = $1 AND source_id = $2`, [SLUG_A, SOURCE])).rows[0]!;
      expect(a.compiled_truth).toMatchObject({ origin: "connector", connector: "outlook_mail", trust: "untrusted", external_id: "conv-A", messages: 2 });
      expect(a.compiled_truth.labels).toEqual(["red category"]);
      expect(a.markdown_body).toContain("Can you send the Q4 budget by Friday?");
      expect(a.markdown_body).toContain("Attached is the budget.");
      expect(a.markdown_body.match(/Q4 budget by Friday/g)).toHaveLength(1);
      expect(a.markdown_body).not.toContain("unsent draft text");
      expect(a.markdown_body).toContain("budget-q4.xlsx (application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, 18432 bytes)");
      expect(a.markdown_body).not.toContain("image001.png");
      expect(a.markdown_body).toContain("Cc: Stone, Bob <bob@example.org>");
      expect(a.markdown_body).toContain("From: Ana Lee <ana@example.net>");
      // Receipts only: no attachment content is ever fetched.
      expect(w.calls.some(c => c.url.pathname.includes("/attachments") || c.url.search.includes("contentBytes"))).toBe(false);

      const eBody = (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [SLUG_E])).rows[0]!.markdown_body;
      expect(eBody).toContain("Can you confirm the venue by Friday?");
      expect(eBody).not.toContain("junk reply text");
      expect(JSON.stringify(await e.query(`SELECT markdown_body FROM pages WHERE source_id = $1`, [SOURCE]))).not.toContain("Claim your prize");
      expect(JSON.stringify(await e.query(`SELECT markdown_body FROM pages WHERE source_id = $1`, [SOURCE]))).not.toContain("From long ago");

      for (const stream of [INBOX, SENT]) {
        const cur = (await cursorOf(e, id, stream))!;
        expect(cur.link).toContain("$deltatoken=");
        expect(cur.linkKind).toBe("delta");
        expect(cur.pending).toBeNull();
      }
      expect(JSON.stringify(result)).not.toContain(OWNER);
      expect(JSON.stringify(result)).not.toContain(GRAPH_ACCESS_TOKEN);
    } finally { await db.close(); }
  });

  it("a first sync past Graph's cap on a filtered delta still stores every conversation in the window", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      // Graph's filtered delta stops at 5,000 messages; here at 3, which leaves the inbox's oldest conversations out.
      const w = outlookWorld({ filteredDeltaCap: 3 });
      expect(w.messages.filter(m => m.parentFolderId === FOLDERS.inbox && Date.parse(m.receivedDateTime) >= T0 - 90 * DAY).length).toBeGreaterThan(3);
      const result = await run(db.storage, w, id);
      expect(result.status).toBe("success");
      expect(await items(e, id)).toEqual(STORED);
      expect(await livePages(e)).toHaveLength(STORED.length);
      // The backfill lists message and conversation ids only, over the first round's floor, and is not repeated once through.
      const lists = w.calls.filter(c => c.url.pathname === "/v1.0/me/mailFolders/inbox/messages");
      expect(lists).toHaveLength(1);
      expect(lists[0]!.url.searchParams.get("$select")).toBe("id,conversationId");
      expect(lists[0]!.url.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(T0 - 90 * DAY)}`);
      const cur = (await cursorOf(e, id))!;
      expect(cur).toMatchObject({ linkKind: "delta", pending: null });
      expect(cur.backfill).toBeUndefined();
      expect(cur.firstRound).toBeUndefined();
      w.calls.length = 0;
      expect((await run(db.storage, w, id)).status).toBe("nothing_new");
      expect(w.calls.some(c => c.url.pathname.endsWith("/messages") && c.url.pathname.includes("mailFolders"))).toBe(false);
    } finally { await db.close(); }
  });

  it("a round cut short resumes from its stored nextLink on the next run, without duplicates", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      const first = await run(db.storage, w, id, env);
      expect(first.status).toBe("partial");
      expect(first.stop_reason).toBe("item_cap_reached");
      const mid = (await cursorOf(e, id))!;
      const stored = mid.pending?.link ?? mid.link;
      expect(stored).toContain("$skiptoken=");

      w.calls.length = 0;
      for (let i = 0; i < 8; i++) {
        const r = await run(db.storage, w, id, env);
        if (r.status === "success" || r.status === "nothing_new") break;
      }
      // Backfill turns rotate across runs, so the inbox need not go first: its own first request resumes the link.
      const resumed = new URL(`https://graph.microsoft.com${stored}`);
      expect(deltaCalls(w).find((c) => c.pathname === resumed.pathname)!.search).toBe(resumed.search);
      expect(await items(e, id)).toEqual(STORED);
      expect(await livePages(e)).toHaveLength(STORED.length);
      expect((await cursorOf(e, id))!.linkKind).toBe("delta");
    } finally { await db.close(); }
  });

  // Value: protects=mail that arrives while a folder's first listing, or one after a lost sync state, takes several runs
  // is stored by the next run, in every folder and with the day's history allowance used up, and the listing still ends
  // whole with nothing written twice; fails_when=it waits for the listing's end, or a refused query or a cursor from
  // before stops the listing. why_new=the test above adds no mail between the runs.
  it("reads new mail first in every run of a listing that takes several", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "4" };
      const HOUR = DAY / 24;
      const arrive = (conv: string, at: number, folder: string) =>
        addMessage(w, { ...(OUTLOOK_FIXTURES.newMail as GraphMessage), id: `m-${conv}`, conversationId: conv, receivedDateTime: gd(at), sentDateTime: gd(at), parentFolderId: FOLDERS[folder]! });
      const has = async (...convs: string[]) => expect((await items(e, id)).filter(c => convs.includes(c))).toEqual(convs);

      // Two runs, so that both folders are part-way through their listing.
      await run(db.storage, w, id, env);
      await run(db.storage, w, id, env);
      const first = await items(e, id);
      expect(first).toHaveLength(4);
      for (const stream of [INBOX, SENT]) expect(await cursorOf(e, id, stream)).toMatchObject({ live: T0 - 300_000 });
      arrive("conv-X1", T0 + HOUR / 2, "inbox");
      arrive("conv-X2", T0 + HOUR / 2, "sentitems");
      w.calls.length = 0;
      await run(db.storage, w, id, env, T0 + HOUR);
      expect(await items(e, id)).toEqual([...first, "conv-X1", "conv-X2"].sort());
      expect(conversationCalls(w).sort()).toEqual(["conv-X1", "conv-X2"]);
      // A round begun before the new mail was read apart.
      for (const stream of [INBOX, SENT]) {
        const st = JSON.parse((await readCursor(e, id, stream))!);
        delete st.live;
        await writeCursor(e, id, stream, JSON.stringify(st));
      }
      arrive("conv-X3", T0 + 1.5 * HOUR, "inbox");
      w.calls.length = 0;
      await run(db.storage, w, id, env, T0 + 2 * HOUR);
      await has("conv-X1", "conv-X2", "conv-X3");
      // What is stored already is not read again.
      expect(conversationCalls(w)).toEqual(["conv-X3"]);

      for (let day = 1; day < 6; day++) await run(db.storage, w, id, env, T0 + day * DAY);
      expect(await items(e, id)).toEqual([...STORED, "conv-X1", "conv-X2", "conv-X3"].sort());
      for (const stream of [INBOX, SENT]) {
        expect(await cursorOf(e, id, stream)).toMatchObject({ linkKind: "delta", pending: null });
        expect(await readCursor(e, id, stream)).not.toContain("live");
      }

      // The same once Graph has lost the state, read in that very run; a refused query leaves the mail to the round.
      let lost = true;
      w.delta = url => (lost && url.searchParams.has("$deltatoken") ? { status: 410, body: OUTLOOK_FIXTURES.error410SyncState } : undefined);
      const small = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "1" };
      arrive("conv-X4", T0 + 5.5 * DAY, "inbox");
      await run(db.storage, w, id, small, T0 + 6 * DAY);
      await has("conv-X4");
      lost = false;
      expect((await e.query<{ n: number }>(`SELECT max(n)::int AS n FROM (SELECT count(*) AS n FROM page_versions GROUP BY slug) v`)).rows[0]!.n).toBe(1);
      const list = w.messages;
      for (let i = 1; i < 12; i++) await run(db.storage, w, id, small, T0 + 6 * DAY + i * HOUR);
      expect(w.messages).toBe(list);
      expect(await items(e, id)).toEqual([...STORED, "conv-X1", "conv-X2", "conv-X3", "conv-X4"].sort());
      expect(await cursorOf(e, id)).toMatchObject({ linkKind: "delta", pending: null });
    } finally { await db.close(); }
  });

  it("the next round starts from the deltaLink: new mail comes in, a read flag alone reads nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      const deltaLink = (await cursorOf(e, id))!.link!;
      addMessage(w, OUTLOOK_FIXTURES.newMail as GraphMessage);
      w.calls.length = 0;
      expect((await run(db.storage, w, id, ENV, T0 + DAY)).status).toBe("success");
      expect(deltaCalls(w)[0]!.pathname + deltaCalls(w)[0]!.search).toBe(deltaLink);
      expect(conversationCalls(w)).toEqual(["conv-N"]);
      expect(await livePages(e)).toContain(slugOf("conv-N", T0 + DAY / 2));

      // A delta entry that carries no conversation (Graph reports only what changed) reads no conversation.
      w.delta = url => (url.searchParams.has("$deltatoken")
        ? { status: 200, body: { value: [{ "@odata.type": "#microsoft.graph.message", "id": "e1", "isRead": true }], "@odata.deltaLink": `https://graph.microsoft.com${(new URL(`https://graph.microsoft.com${deltaLink}`)).pathname}?$deltatoken=after-read` } }
        : undefined);
      markRead(w, "e1");
      w.calls.length = 0;
      expect((await run(db.storage, w, id, ENV, T0 + 2 * DAY)).status).toBe("nothing_new");
      expect(conversationCalls(w)).toEqual([]);
    } finally { await db.close(); }
  });

  it("@removed re-renders the conversation, or soft-deletes its page when nothing of it is left", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      // The reply is deleted (to Deleted Items); the newsletter is purged; Carol's mail goes to Junk.
      moveMessage(w, "a2", "deleteditems");
      purgeMessage(w, "b1");
      moveMessage(w, "e1", "junkemail");
      const result = await run(db.storage, w, id, ENV, T0 + DAY);
      expect(result.status).toBe("success");
      expect(result.counts.deletions_applied).toBe(2);
      const deleted = (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL ORDER BY slug`, [SOURCE])).rows.map(r => r.slug);
      expect(deleted.sort()).toEqual([SLUG_B, SLUG_E].sort());
      const a = (await e.query<{ markdown_body: string; deleted_at: unknown }>(`SELECT markdown_body, deleted_at FROM pages WHERE slug = $1`, [SLUG_A])).rows[0]!;
      expect(a.deleted_at).toBeNull();
      expect(a.markdown_body).not.toContain("Attached is the budget.");
      expect(a.markdown_body).toContain("Can you send the Q4 budget by Friday?");
    } finally { await db.close(); }
  });

  it("a purged reply, which Graph can no longer look up, still re-renders its conversation without it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      purgeMessage(w, "a2");
      w.calls.length = 0;
      expect((await run(db.storage, w, id, ENV, T0 + DAY)).status).toBe("success");
      // The stored conversation names the purged message, so its page is found without Graph.
      expect(conversationCalls(w)).toEqual(["conv-A"]);
      const a = (await e.query<{ markdown_body: string; deleted_at: unknown }>(`SELECT markdown_body, deleted_at FROM pages WHERE slug = $1`, [SLUG_A])).rows[0]!;
      expect(a.deleted_at).toBeNull();
      expect(a.markdown_body).not.toContain("Attached is the budget.");
    } finally { await db.close(); }
  });

  it("past the mass-delete guard deletes only what the mailbox shows to be deleted", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      // One of them lies in Junk: still in the mailbox, so its page stays and nobody is asked about it.
      for (const m of ["b1", "i1", "r1"]) moveMessage(w, m, "deleteditems");
      moveMessage(w, "e1", "junkemail");
      const env = { ...ENV, MEMRAIN_CONNECTOR_MASS_DELETE_MIN: "2", MEMRAIN_CONNECTOR_MASS_DELETE_PCT: "10" };
      const result = await run(db.storage, w, id, env, T0 + DAY);
      const { deletions_seen, deletions_applied } = result.counts;
      expect(deletions_applied).toBe(deletions_seen - 1);
      expect(deletions_applied).toBeGreaterThan(0);
      const left = await livePages(e);
      expect(left).toHaveLength(STORED.length - deletions_applied);
      expect(left).toContain(SLUG_E);
      expect(left).not.toContain(SLUG_B);
      expect(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL`, [id])).rows[0]!.n)).toBe(0);
    } finally { await db.close(); }
  });

  it("re-lists the window when Graph has lost the sync state, writing nothing twice", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      w.delta = url => (url.searchParams.has("$deltatoken") ? { status: 410, body: OUTLOOK_FIXTURES.error410SyncState } : undefined);
      w.calls.length = 0;
      const result = await run(db.storage, w, id, ENV, T0 + DAY);
      expect(result.status === "success" || result.status === "nothing_new").toBe(true);
      const relist = deltaCalls(w).filter(u => u.searchParams.has("$filter"));
      expect(relist.map(u => u.pathname)).toEqual(["/v1.0/me/mailFolders/inbox/messages/delta", "/v1.0/me/mailFolders/sentitems/messages/delta"]);
      expect(relist[0]!.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(T0 + DAY - 90 * DAY)}`);
      // The backfill after the re-listed round lists that same window, not the first sync's older floor.
      const lists = w.calls.filter(c => c.url.pathname === "/v1.0/me/mailFolders/inbox/messages" && !c.url.searchParams.has("$orderby"));
      expect(lists.map(c => c.url.searchParams.get("$filter"))).toEqual([`receivedDateTime ge ${gd(T0 + DAY - 90 * DAY)}`]);
      expect(await items(e, id)).toEqual(STORED);
      expect(await livePages(e)).toHaveLength(STORED.length);
      expect(result.counts.pages_written).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=mail deleted while Graph had lost the sync state leaves the brain once the mailbox shows it gone, and a
  // conversation filed elsewhere stays; fails_when=the round that starts over never asks about what it did not name.
  it("asks about the stored conversations a round after a lost sync state did not name", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      // Graph never reports either change: the delta that would is lost.
      w.messages = w.messages.filter(m => m.id !== "b1").map(m => (m.id === "e1" ? { ...m, parentFolderId: FOLDERS.archive! } : m));
      w.delta = url => (url.searchParams.has("$deltatoken") ? { status: 410, body: OUTLOOK_FIXTURES.error410SyncState } : undefined);
      await run(db.storage, w, id, ENV, T0 + DAY);
      const live = await livePages(e);
      expect(live).not.toContain(SLUG_B);
      expect(live).toContain(SLUG_E);
      expect(live).toHaveLength(STORED.length - 1);
      expect(parseOutlookMailCursor(await readCursor(e, id, outlookMailStream("inbox")))!.relist).toBeUndefined();
    } finally { await db.close(); }
  });

  it("stops on a rate limit past the wait cap with its cursor kept, and finishes on the next run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld({ delta: () => ({ status: 429, body: OUTLOOK_FIXTURES.error429, retryAfter: "3600" }) });
      const first = await run(db.storage, w, id);
      expect(first.status).toBe("partial");
      expect(first.error_class).toBe("rate_limited");
      expect(await readCursor(e, id, INBOX)).toBeNull();
      w.delta = undefined;
      expect((await run(db.storage, w, id)).status).toBe("success");
      expect(await items(e, id)).toEqual(STORED);
    } finally { await db.close(); }
  });

  it("parks the account for a reconnect when Microsoft refuses the refresh, keeping the cursor", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      const before = await readCursor(e, id, INBOX);
      w.expired = true;
      w.refuseRefresh = true;
      const result = await run(db.storage, w, id, ENV, T0 + DAY);
      expect(result.status).toBe("auth_required");
      expect(result.stop_reason).toBe("needs_reconnect");
      expect((await getAccount(e, id))!.status).toBe("needs_reconnect");
      expect(await readCursor(e, id, INBOX)).toBe(before);
      expect(JSON.stringify(result)).not.toContain(GRAPH_REFRESH_TOKEN);
    } finally { await db.close(); }
  });

  it("holds a conversation past the size bound with its reason and moves on", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld({
        conversation: c => (c === "conv-B" ? { status: 200, body: { value: [{ id: "b1", body: { contentType: "text", content: "x".repeat(OUTLOOK_MAIL_MAX_CONVERSATION_BYTES + 10) } }] } } : undefined),
      });
      const result = await run(db.storage, w, id);
      expect(result.counts.items_held).toBe(1);
      const held = (await e.query<{ held_reason: string | null; last_error: string | null }>(`SELECT held_reason, last_error FROM connector_items WHERE account_id = $1 AND external_id = 'conv-B'`, [id])).rows[0]!;
      expect(`${held.held_reason} ${held.last_error}`).toContain("too_large");
      expect(await livePages(e)).not.toContain(SLUG_B);
      expect(await livePages(e)).toContain(SLUG_A);
    } finally { await db.close(); }
  });

  /** A message of an invented conversation, received `days` before T0. */
  const mail = (id: string, conv: string, days: number, text: string, folder = "inbox"): GraphMessage => ({
    ...structuredClone(OUTLOOK_FIXTURES.newMail as GraphMessage), id, "conversationId": conv, "parentFolderId": FOLDERS[folder]!,
    "receivedDateTime": gd(T0 - days * DAY), "sentDateTime": gd(T0 - days * DAY), "internetMessageId": `<${id}@example.net>`, "changeKey": `ck-${id}`,
    "subject": `Subject ${conv}`, "body": { contentType: "text", content: text },
  });
  /** A chosen start, with a keep time past it. */
  const back = (days: number) => ({ history_from: new Date(T0 - days * DAY).toISOString(), retention_days: days + 30 });
  const olderCursor = async (e: Engine, id: string) => JSON.parse((await readCursor(e, id, olderStream(INBOX)))!) as { covered: number; range: unknown };
  const bodyOf = async (e: Engine, conv: string) =>
    (await e.query<{ markdown_body: string }>(`SELECT p.markdown_body FROM pages p JOIN connector_items i ON i.page_slug = p.slug WHERE i.external_id = $1 AND p.deleted_at IS NULL`, [conv])).rows[0]?.markdown_body ?? null;

  it("a longer history chosen later loads the older conversations beside the live rounds, and deletes nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      w.messages.push(mail("p1", "conv-P", 200, "Older inbox text."), mail("q1", "conv-Q", 300, "Older sent text.", "sentitems"), mail("z1", "conv-Z", 400, "Before the chosen start."));
      await run(db.storage, w, id);
      expect(await items(e, id)).toEqual(STORED);
      const live = [await readCursor(e, id, INBOX), await readCursor(e, id, SENT)];

      await setAccountConfig(e, id, back(365));
      const result = await run(db.storage, w, id);
      expect(result.status).toBe("success");
      expect(await items(e, id)).toEqual([...STORED, "conv-OLD", "conv-P", "conv-Q"].sort());
      expect(result.counts.deletions_applied + result.counts.deletions_held).toBe(0);
      expect([await readCursor(e, id, INBOX), await readCursor(e, id, SENT)]).toEqual(live);
      expect(await olderCursor(e, id)).toMatchObject({ covered: T0 - 365 * DAY, range: null });
      w.calls.length = 0;
      expect((await run(db.storage, w, id)).status).toBe("nothing_new");
      expect(w.calls.some(c => c.url.pathname.endsWith("/inbox/messages"))).toBe(false);
    } finally { await db.close(); }
  });

  it("an older load cut short by the item cap goes on where it stopped and reads no conversation twice", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      const older = Array.from({ length: 7 }, (_, i) => `conv-P${i}`);
      older.forEach((conv, i) => w.messages.push(mail(`p${i}`, conv, 200 + i, `Older text ${i}.`), mail(`pp${i}`, conv, 220 + i, `Older start ${i}.`)));
      await run(db.storage, w, id);
      await setAccountConfig(e, id, back(365));
      w.calls.length = 0;
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "3" };
      const first = await run(db.storage, w, id, env);
      expect(first.stop_reason).toBe("backfill_deferred");
      expect(await olderCursor(e, id)).toMatchObject({ range: { from: T0 - 365 * DAY, pos: expect.stringMatching(/^\d+$/) } });
      for (let i = 0; i < 5; i++) await run(db.storage, w, id, env);
      expect(await olderCursor(e, id)).toMatchObject({ covered: T0 - 365 * DAY, range: null });
      expect(await items(e, id)).toEqual([...STORED, "conv-OLD", ...older].sort());
      expect(conversationCalls(w).sort()).toEqual(["conv-OLD", ...older].sort());
    } finally { await db.close(); }
  });

  it("a stored conversation gets its older messages, and new mail on it keeps them", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      w.messages.push(mail("m1", "conv-M", 200, "How it began."), mail("m2", "conv-M", 10, "How it went on."));
      await run(db.storage, w, id);
      expect(await bodyOf(e, "conv-M")).not.toContain("How it began.");
      await setAccountConfig(e, id, back(365));
      await run(db.storage, w, id);
      expect(await bodyOf(e, "conv-M")).toContain("How it began.");
      expect(await bodyOf(e, "conv-M")).toContain("How it went on.");
      addMessage(w, mail("m3", "conv-M", -1, "The newest word."));
      await run(db.storage, w, id, ENV, T0 + DAY);
      for (const text of ["How it began.", "How it went on.", "The newest word."]) expect(await bodyOf(e, "conv-M")).toContain(text);
      // A shorter history chosen later takes no stored text away.
      await setAccountConfig(e, id, { history_from: new Date(T0 - 30 * DAY).toISOString() });
      addMessage(w, mail("m4", "conv-M", -2, "One more word."));
      await run(db.storage, w, id, ENV, T0 + 2 * DAY);
      for (const text of ["How it began.", "One more word."]) expect(await bodyOf(e, "conv-M")).toContain(text);
      // Nor does the keep time moving past the conversation's start while it goes on.
      await run(db.storage, w, id, ENV, T0 + 249 * DAY);
      addMessage(w, mail("m5", "conv-M", -250, "Much later."));
      await run(db.storage, w, id, ENV, T0 + 250 * DAY);
      for (const text of ["How it began.", "Much later."]) expect(await bodyOf(e, "conv-M")).toContain(text);
    } finally { await db.close(); }
  });

  it("a shorter choice while the first listing runs leaves out what lies before it, and a longer one loads it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      w.messages.push(...Array.from({ length: 4 }, (_, i) => mail(`o${i}`, `conv-O${i}`, 200 + i, `Older text ${i}.`)));
      await setAccountConfig(e, id, back(365));
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "1" };
      await run(db.storage, w, id, env);
      await setAccountConfig(e, id, { history_from: new Date(T0 - 30 * DAY).toISOString() });
      for (let i = 0; i < 3; i++) await run(db.storage, w, id);
      await setAccountConfig(e, id, back(365));
      for (let i = 0; i < 2; i++) await run(db.storage, w, id);
      expect(await items(e, id)).toEqual(expect.arrayContaining(["conv-O0", "conv-O1", "conv-O2", "conv-O3"]));
      expect(await olderCursor(e, id)).toMatchObject({ covered: T0 - 365 * DAY, range: null });
    } finally { await db.close(); }
  });

  it("a lost sync state after a longer choice starts at the stored floor, not at the chosen start", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage);
      const w = outlookWorld();
      await run(db.storage, w, id);
      await setAccountConfig(e, id, back(365));
      await run(db.storage, w, id);
      w.delta = url => (url.searchParams.has("$deltatoken") ? { status: 410, body: OUTLOOK_FIXTURES.error410SyncState } : undefined);
      w.calls.length = 0;
      await run(db.storage, w, id, ENV, T0 + DAY);
      const floor = `receivedDateTime ge ${gd(T0 - 90 * DAY)}`;
      expect(deltaCalls(w).filter(u => u.searchParams.has("$filter")).map(u => u.searchParams.get("$filter"))).toEqual([floor, floor]);
      expect(w.calls.filter(c => c.url.pathname.endsWith("/inbox/messages") && !c.url.searchParams.has("$orderby")).map(c => c.url.searchParams.get("$filter"))).toEqual([floor]);
      expect((await cursorOf(e, id))!.floorMs).toBe(T0 - 90 * DAY);
      expect(await items(e, id)).toEqual([...STORED, "conv-OLD"].sort());
    } finally { await db.close(); }
  });

  it("a conversation that age deleted comes back once the keep time is longer", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage, { ...back(365), retention_days: 30 });
      const w = outlookWorld();
      await run(db.storage, w, id);
      expect(deltaCalls(w)[0]!.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(Math.ceil((T0 - 30 * DAY) / DAY) * DAY)}`);
      await run(db.storage, w, id, ENV, T0 + 15 * DAY);
      expect((await e.query(`SELECT slug FROM pages WHERE slug = $1`, [SLUG_B])).rows).toHaveLength(0);
      await setAccountConfig(e, id, { retention_days: 365 });
      const result = await run(db.storage, w, id, ENV, T0 + 15 * DAY);
      expect(result.counts.deletions_applied).toBe(0);
      expect(await livePages(e)).toContain(SLUG_B);
      expect(await items(e, id)).toContain("conv-OLD");
    } finally { await db.close(); }
  });

  it("a first sync after the choice reads from the chosen start", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const id = await connected(db.storage, back(365));
      const w = outlookWorld();
      await run(db.storage, w, id);
      expect(deltaCalls(w)[0]!.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(T0 - 365 * DAY)}`);
      expect(await items(e, id)).toEqual([...STORED, "conv-OLD"].sort());
    } finally { await db.close(); }
  });

  it("never reaches past retention, and honours a folder allowlist without Junk or Deleted Items", async () => {
    const db = await open();
    try {
      const id = await connected(db.storage, { history_days: 365, folders: ["inbox", "junkemail", "deleteditems", "archive"] });
      const w = outlookWorld();
      await run(db.storage, w, id, { ...ENV, MEMRAIN_CONNECTOR_RETENTION_DAYS_MAIL: "60" });
      const deltas = deltaCalls(w);
      expect(deltas.map(u => u.pathname)).toEqual(["/v1.0/me/mailFolders/inbox/messages/delta", "/v1.0/me/mailFolders/archive/messages/delta"]);
      expect(deltas[0]!.searchParams.get("$filter")).toBe(`receivedDateTime ge ${gd(T0 - 60 * DAY)}`);
    } finally { await db.close(); }
  });
});
