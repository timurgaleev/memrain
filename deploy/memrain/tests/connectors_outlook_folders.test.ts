/**
 * Which Outlook folders an account reads, from the owner's route to the synced
 * pages, against a fake Graph mailbox with a folder tree.
 *
 * Value: protects=mail filed to another folder stays, mail deleted or left out goes, and a choice of folders neither
 * reads anything twice nor loses a page; fails_when=a conversation outside the chosen folders reads as gone, an
 * unreadable folder deletes or shows one, a new choice starts finished folders over, a removal passes the mass-delete
 * guard, or a folder taken back makes a second row; why_new=connectors_outlook_mail.test.ts knows Inbox, Sent and
 * Archive by name only; seam=none (route, runtime and engine are the real ones);
 * no_claim=the fake stands in for Graph: that folder ids stay constant after a move, that a deleted folder lies below
 * Deleted Items and that search folders carry their own type are taken from its documentation.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import {
  addFolder, addMessage, conversationCalls, deltaCalls, FOLDERS, GRAPH_ACCESS_TOKEN, GRAPH_REFRESH_TOKEN, moveFolder, moveMessage, outlookFetch, outlookTestProvider,
  outlookWorld, type GraphMessage, type OutlookWorld,
} from "./helpers/outlook-mail-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { deletePage } from "../src/core/pages.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, setAccountConfig, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { removedUpstream } from "../src/core/connectors/bring-back.ts";
import { readCursor } from "../src/core/connectors/sync-store.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { olderStream } from "../src/core/connectors/older.ts";
import { OUTLOOK_MAIL_SERVICE, outlookMailStream } from "../src/core/connectors/microsoft/mail.ts";
import { handleAdminConnectors } from "../src/http/admin-connectors.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const SOURCE = "outlook";
const DAY = 86_400_000;
const T0 = Date.now();
const [INBOX, SENT] = [FOLDERS.inbox!, FOLDERS.sentitems!];
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-0000-0000-00000000c0de",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};

const mail = (id: string, conv: string, daysAgo: number, folder: string): GraphMessage => ({
  id, "conversationId": conv, "parentFolderId": FOLDERS[folder] ?? folder, "changeKey": `ck-${id}`,
  "receivedDateTime": new Date(T0 - daysAgo * DAY).toISOString(), "sentDateTime": new Date(T0 - daysAgo * DAY).toISOString(),
  "internetMessageId": `<${id}@example.net>`, "from": { emailAddress: { name: "Ana Lee", address: "ana@example.net" } },
  "toRecipients": [{ emailAddress: { name: "Owner", address: "owner@example.test" } }], "ccRecipients": [], "categories": [],
  "subject": `Subject ${conv}`, "body": { contentType: "text", content: `Text of ${id}.` },
});
const world = (...messages: GraphMessage[]): OutlookWorld => outlookWorld({ messages });

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`outlook mail folders (${name})`, () => {
  const providers = new ProviderRegistry();
  providers.register(outlookTestProvider());

  async function connected(storage: Storage, config: Record<string, unknown> = {}): Promise<string> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "mailbox", pathPrefix: "mail/" });
    const account = await createAccount(e, { sourceId: SOURCE, provider: "microsoft", services: [OUTLOOK_MAIL_SERVICE], principalRef: "admin:operator", accountLabel: "owner@example.test" });
    await storeCredential(e, kek, account, { access_token: GRAPH_ACCESS_TOKEN, refresh_token: GRAPH_REFRESH_TOKEN }, {
      scopes: ["Mail.Read", "User.Read", "email", "offline_access", "openid"], expiresAt: new Date(T0 + 30 * DAY),
    });
    if (Object.keys(config).length > 0) await setAccountConfig(e, account.id, config);
    await setAccountEnabled(e, account.id, true);
    return account.id;
  }
  async function run(storage: Storage, w: OutlookWorld, id: string, o: { at?: number; env?: NodeJS.ProcessEnv; fetch?: FetchFn } = {}) {
    const rt = connectorRuntime(storage, {
      kek, providers, fetch: o.fetch ?? outlookFetch(w), env: { ...ENV, ...o.env }, now: () => o.at ?? T0, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
    });
    const account = (await rt.loadAccount(id))!;
    w.calls.length = 0;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }
  async function admin(storage: Storage, w: OutlookWorld, id: string, path: string, body?: unknown) {
    const req = new Request(`https://brain.example.test/admin/api/connectors/accounts/${id}/${path}`, {
      method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const res = await handleAdminConnectors(req, new URL(req.url), {
      storage, adminSessionId: () => "s", status: () => ({ enabled: true, reason: null, kekId: kek.id }) as never, kek: () => kek,
      providers, fetch: outlookFetch(w), env: ENV, sessionFresh: async () => true,
    });
    return { status: res!.status, body: await res!.json() as Record<string, unknown> };
  }
  const choose = (storage: Storage, w: OutlookWorld, id: string, folders: string[], left_out?: "keep" | "remove") => admin(storage, w, id, "mail-folders", { folders, left_out });
  /** Conversation → its live page's text. */
  const pages = async (e: Engine) => Object.fromEntries((await e.query<{ external_id: string; markdown_body: string }>(
    `SELECT i.external_id, p.markdown_body FROM connector_items i JOIN pages p ON p.slug = i.page_slug WHERE p.deleted_at IS NULL ORDER BY 1`)).rows.map(r => [r.external_id, r.markdown_body]));
  const live = async (e: Engine) => Object.keys(await pages(e));
  const rows = async (e: Engine) => (await e.query<{ external_id: string; page_slug: string; held_reason: string | null }>(`SELECT external_id, page_slug, held_reason FROM connector_items ORDER BY 1`)).rows;

  function test(title: string, body: (storage: Storage, e: Engine) => Promise<void>): void {
    it(title, async () => {
      const db = await open();
      try { await body(db.storage, db.storage.engine()); } finally { await db.close(); }
    });
  }

  test("mail filed to a folder nobody chose stays; mail deleted, or in a folder below Deleted Items, goes", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"), mail("a2", "A", 4, "sentitems"), mail("b1", "B", 5, "inbox"), mail("c1", "C", 5, "inbox"), mail("d1", "D", 5, "inbox"));
    const clients = addFolder(w, "Clients");
    const nested = addFolder(w, "Nested", clients);
    // Nobody reads this folder, so its message on a conversation that is read stays out.
    w.messages.push(mail("a0", "A", 6, nested));
    await run(storage, w, id);
    const before = await pages(e);
    expect(Object.keys(before)).toEqual(["A", "B", "C", "D"]);
    expect(before.A).not.toContain("Text of a0.");

    moveMessage(w, "a1", "archive");
    moveMessage(w, "b1", nested);
    moveMessage(w, "c1", "deleteditems");
    moveMessage(w, "d1", addFolder(w, "Old", FOLDERS.deleteditems));
    const result = await run(storage, w, id);
    expect(result.status).toBe("success");
    expect(result.counts.deletions_applied).toBe(2);
    expect(await pages(e)).toEqual({ A: before.A!, B: before.B! });

    // A new message brings the conversation in again, with the filed one still in it and the one never read still out.
    addMessage(w, mail("a3", "A", 0, "inbox"));
    await run(storage, w, id);
    const a = (await pages(e)).A!;
    for (const t of ["a1", "a2", "a3"]) expect(a).toContain(`Text of ${t}.`);
    expect(a).not.toContain("Text of a0.");
  });

  test("a folder whose place cannot be read decides nothing, and is asked again until it can", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"), mail("b1", "B", 5, "inbox"));
    const secret = addFolder(w, "Secret", FOLDERS.deleteditems);
    await run(storage, w, id);
    w.unreadable.add(secret);
    moveMessage(w, "a1", secret);
    addMessage(w, mail("n1", "N", 1, secret));
    const held = await run(storage, w, id);
    expect(held.counts.deletions_seen).toBe(0);
    expect(await live(e)).toEqual(["A", "B"]);
    expect((await rows(e)).map(r => [r.external_id, r.held_reason])).toEqual([["A", "folder_unread"], ["B", null]]);

    w.unreadable.clear();
    await run(storage, w, id, { at: T0 + 2 * 3_600_000 });
    expect(await live(e)).toEqual(["B"]);
  });

  test("Graph failing while a folder is placed stops the run and keeps the page and the cursor", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"));
    await run(storage, w, id);
    const cursor = await readCursor(e, id, outlookMailStream("inbox"));
    moveMessage(w, "a1", "deleteditems");
    const graph = outlookFetch(w);
    const down: FetchFn = (url, init) => (url.includes("/mailFolders/msgfolderroot") ? Promise.resolve(new Response("{}", { status: 503, headers: { "content-type": "application/json", "retry-after": "3600" } })) : graph(url, init));
    await run(storage, w, id, { fetch: down });
    expect(await live(e)).toEqual(["A"]);
    expect(await readCursor(e, id, outlookMailStream("inbox"))).toBe(cursor);
    await run(storage, w, id);
    expect(await live(e)).toEqual([]);
  });

  test("the tree offers what can be read, one level at a time", async (storage) => {
    const id = await connected(storage);
    const w = world();
    const clients = addFolder(w, "Clients");
    const acme = addFolder(w, "Acme", clients);
    addFolder(w, "Unread", undefined, { search: true });
    addFolder(w, "Hidden", undefined, { isHidden: true });
    for (let i = 0; i < 120; i++) addFolder(w, `P${i}`, acme);
    const top = (await admin(storage, w, id, "mail-folders")).body as { folders: Array<Record<string, unknown>> } & Record<string, unknown>;
    expect(top).toMatchObject({ parent: null, complete: true, saved: false, max: 30, unplaced: 0, left_out: [] });
    expect(top.folders).toEqual([
      { id: INBOX, name: "inbox", children: 0, kind: "inbox", selected: true },
      { id: SENT, name: "sentitems", children: 0, kind: "sentitems", selected: true },
      { id: FOLDERS.archive!, name: "archive", children: 0, kind: "archive", selected: false },
      { id: clients, name: "Clients", children: 1, kind: null, selected: false },
    ]);
    const level = async (parent: string) => (await admin(storage, w, id, `mail-folders?parent=${encodeURIComponent(parent)}`)).body.folders as Array<{ id: string }>;
    expect((await level(clients)).map(f => f.id)).toEqual([acme]);
    expect(await level(acme)).toHaveLength(120);
    expect(await admin(storage, w, id, "mail-folders?parent=nowhere")).toMatchObject({ status: 404, body: { error: "unknown_folder" } });
    expect(await admin(storage, w, id, "mail-folders?parent=..%2F..%2Fmessages")).toMatchObject({ status: 400 });
  });

  test("a choice refuses folders that are never read, names, and more than 30", async (storage, e) => {
    const id = await connected(storage);
    const w = world();
    const refused = async (folders: string[], error: string) => expect((await choose(storage, w, id, [INBOX, SENT, ...folders])).body.error).toBe(error);
    await refused([FOLDERS.junkemail!], "unknown_folder");
    await refused([addFolder(w, "Trash", FOLDERS.deleteditems)], "unknown_folder");
    await refused([addFolder(w, "Search", undefined, { search: true })], "unknown_folder");
    await refused(["archive"], "unknown_folder");
    await refused(["AAMkNone=="], "unknown_folder");
    const many = Array.from({ length: 29 }, (_, i) => addFolder(w, `M${i}`));
    await refused(many, "too_many_folders");
    expect((await choose(storage, w, id, [INBOX])).body).toMatchObject({ error: "left_out_required", dropped: 1 });
    expect((await getAccount(e, id))!.config).toEqual({});
    expect(await choose(storage, w, id, [INBOX, SENT, ...many.slice(1)])).toMatchObject({ status: 200, body: { changed: true } });
    expect((await run(storage, w, id)).status).toBe("nothing_new");
    expect(deltaCalls(w)).toHaveLength(30);
  });

  test("a folder added later loads as far back as the account's history, starts nothing over, and stays past the night", async (storage, e) => {
    const id = await connected(storage, { history_from: new Date(T0 - 365 * DAY).toISOString(), retention_days: 200 });
    const w = world(mail("a1", "A", 150, "inbox"), mail("s1", "S", 3, "sentitems"));
    const clients = addFolder(w, "Clients");
    // F2 shares a conversation with the inbox; F3 is past the time mail is kept, so loading it would only be undone.
    w.messages.push(mail("f1", "F", 150, clients), mail("a2", "A", 10, clients), mail("f3", "F3", 210, clients));
    await run(storage, w, id);
    expect(await live(e)).toEqual(["A", "S"]);
    const inbox = await readCursor(e, id, outlookMailStream("inbox"));

    expect((await choose(storage, w, id, [INBOX, SENT, clients])).status).toBe(200);
    expect(await readCursor(e, id, outlookMailStream(INBOX))).toBe(inbox);
    expect(await readCursor(e, id, outlookMailStream("inbox"))).toBeNull();
    const config = (await getAccount(e, id))!.config;
    expect(Object.keys(config.backfill_done as object).sort()).toEqual([outlookMailStream(INBOX), outlookMailStream(SENT)].sort());
    const result = await run(storage, w, id);
    expect(result.status).toBe("success");
    // Only the new folder is listed from a date; the others go on from their delta links.
    expect(deltaCalls(w).filter(u => u.searchParams.has("$filter")).map(u => decodeURIComponent(u.pathname))).toEqual([`/v1.0/me/mailFolders/${clients}/messages/delta`]);
    expect(await live(e)).toEqual(["A", "F", "S"]);
    expect((await pages(e)).A).toContain("Text of a1.");

    const rt = connectorRuntime(storage, { kek, providers, env: ENV, now: () => T0 + DAY });
    expect(await rt.depsFor((await rt.loadAccount(id))!).sweepRetention!(storage, async () => {})).toBe(0);
    expect((await run(storage, w, id, { at: T0 + DAY })).status).toBe("nothing_new");
    expect(await live(e)).toEqual(["A", "F", "S"]);
  });

  test("a folder that starts later than the others does not cut the conversations they share", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 80, "inbox"));
    await run(storage, w, id);
    const clients = addFolder(w, "Clients");
    await choose(storage, w, id, [INBOX, SENT, clients]);
    // Its own first listing starts 90 days before today, after the inbox's oldest message.
    const at = T0 + 30 * DAY;
    addMessage(w, { ...mail("a2", "A", -29, clients) });
    await run(storage, w, id, { at });
    expect((await pages(e)).A).toContain("Text of a1.");
    expect((await pages(e)).A).toContain("Text of a2.");
  });

  test("an empty choice reads nothing and is not the default", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"));
    await run(storage, w, id);
    expect((await choose(storage, w, id, [], "keep")).status).toBe(200);
    addMessage(w, mail("b1", "B", 1, "inbox"));
    expect((await run(storage, w, id)).status).toBe("nothing_new");
    expect(w.calls.some(c => c.url.pathname.includes("/messages"))).toBe(false);
    expect(await live(e)).toEqual(["A"]);
    expect((await admin(storage, w, id, "mail-folders")).body).toMatchObject({ saved: true, selected: [] });
  });

  for (const before of [false, true]) test(`leaving a folder out with remove takes only what lies nowhere else, and taking it back brings the same pages${before ? " (stored before folders were)" : ""}`, async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 6, "inbox"), mail("i1", "I", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    const below = addFolder(w, "Below", clients);
    w.messages.push(mail("a2", "A", 5, clients), mail("c1", "C", 5, clients), mail("d1", "D", 5, clients), mail("e1", "E", 5, clients), mail("u1", "U", 5, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    // One was filed below the folder, one out of it; a page someone deleted here is not the sync's to bring back.
    moveMessage(w, "d1", below);
    moveMessage(w, "e1", "archive");
    await run(storage, w, id);
    const stored = await pages(e);
    const all = await rows(e);
    expect(Object.keys(stored)).toEqual(["A", "C", "D", "E", "I", "U"]);
    await deletePage(storage, all.find(r => r.external_id === "U")!.page_slug, "operator");
    if (before) await e.query(`UPDATE connector_items SET external_version = split_part(external_version, ':', 1) || ':' || split_part(external_version, ':', 2)`);
    const listed = (await admin(storage, w, id, "mail-folders")).body as { selected: Array<Record<string, unknown>>; unplaced: number };
    expect(listed.unplaced).toBe(before ? 5 : 0);
    if (!before) expect(listed.selected.find(f => f.id === clients)).toMatchObject({ name: "Clients", stored: 2, only: 1, deleted: false });

    expect((await choose(storage, w, id, [INBOX, SENT], "remove")).status).toBe(200);
    // Saving removes nothing by itself.
    expect(await live(e)).toEqual(["A", "C", "D", "E", "I"]);
    // One conversation a run: the check goes on where it stopped.
    for (let i = 0; i < 8; i++) await run(storage, w, id, { env: { MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "1" } });
    expect(await live(e)).toEqual(["A", "E", "I"]);
    expect((await pages(e)).A).toContain("Text of a1.");
    expect((await pages(e)).A).not.toContain("Text of a2.");
    await run(storage, w, id);
    expect(conversationCalls(w)).toEqual([]);

    addMessage(w, mail("c2", "C", 0, clients));
    expect((await choose(storage, w, id, [INBOX, SENT, clients])).status).toBe(200);
    expect((await getAccount(e, id))!.config.mail_left_out_ids).toEqual([]);
    await run(storage, w, id);
    const again = await pages(e);
    expect(Object.keys(again)).toEqual(["A", "C", "D", "E", "I"]);
    for (const conv of ["A", "D", "E", "I"]) expect(again[conv]).toBe(stored[conv]);
    expect(again.C).toContain("Text of c2.");
    expect((await rows(e)).map(r => [r.external_id, r.page_slug])).toEqual(all.map(r => [r.external_id, r.page_slug]));
    // The folder went on from its own delta link.
    expect(deltaCalls(w).some(u => u.searchParams.has("$filter"))).toBe(false);
  });

  test("a folder left out with keep leaves its mail, and taken back reads only the difference", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    w.messages.push(mail("c1", "C", 5, clients), mail("d1", "D", 5, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    await choose(storage, w, id, [INBOX, SENT], "keep");
    addMessage(w, mail("n1", "N", 1, clients));
    expect((await run(storage, w, id)).status).toBe("nothing_new");
    expect(await live(e)).toEqual(["A", "C", "D"]);
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    expect(conversationCalls(w)).toEqual(["N"]);
    expect(await live(e)).toEqual(["A", "C", "D", "N"]);
  });

  test("a chosen folder deleted in Outlook takes its own mail along, and restored brings it back", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    w.messages.push(mail("a2", "A", 5, clients), mail("c1", "C", 5, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    moveFolder(w, clients, FOLDERS.deleteditems!);
    await run(storage, w, id);
    expect(await live(e)).toEqual(["A"]);
    expect((await pages(e)).A).not.toContain("Text of a2.");
    expect((await admin(storage, w, id, "mail-folders")).body.selected).toContainEqual({ id: clients, name: "Clients", deleted: true, stored: 0, only: 0 });
    moveFolder(w, clients, "AAMkFolderRoot==");
    await run(storage, w, id);
    expect(await live(e)).toEqual(["A", "C"]);
    expect((await pages(e)).A).toContain("Text of a2.");
  });

  test("a folder taken back brings back mail that is older than the usual history but still kept", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 81, "inbox"));
    const clients = addFolder(w, "Clients");
    w.messages.push(mail("a2", "A", 80, clients), mail("c1", "C", 80, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    const stored = await pages(e);
    // 110 days old now: past the 90 days a first sync reads, inside the 180 days mail is kept.
    const at = T0 + 30 * DAY;
    await choose(storage, w, id, [INBOX, SENT], "remove");
    await run(storage, w, id, { at });
    expect(await live(e)).toEqual(["A"]);
    expect((await pages(e)).A).not.toContain("Text of a2.");
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id, { at });
    expect(await pages(e)).toEqual(stored);
  });

  test("a chosen folder that cannot be placed keeps the state it had", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("i1", "I", 6, "inbox"));
    const [clients, old] = [addFolder(w, "Clients"), addFolder(w, "Old")];
    w.messages.push(mail("c1", "C", 5, clients), mail("o1", "O", 5, old));
    await choose(storage, w, id, [INBOX, SENT, clients, old]);
    await run(storage, w, id);
    moveFolder(w, old, FOLDERS.deleteditems!);
    await run(storage, w, id);
    expect(await live(e)).toEqual(["C", "I"]);

    w.unreadable.add(clients).add(old);
    addMessage(w, mail("c2", "C2", 1, clients));
    addMessage(w, mail("i2", "I2", 1, "inbox"));
    const result = await run(storage, w, id);
    // The deleted folder's mail does not come back, the other one's is not taken for deleted, and the run says so.
    expect(await live(e)).toEqual(["C", "I", "I2"]);
    expect(result).toMatchObject({ stop_reason: "fetch_failed", counts: { deletions_seen: 0 } });
    w.unreadable.clear();
    await run(storage, w, id);
    expect(await live(e)).toEqual(["C", "C2", "I", "I2"]);
  });

  // Value: protects=mail of a chosen folder the token can no longer see is kept until its conversation, read with
  // success, lacks it; fails_when=404 for the folder, or for the conversation, is taken as proof its mail is gone;
  // why_new=the unreadable folders above answer 403; no_claim=whether Graph answers 404 to a token that lost access
  test("a chosen folder that answers 404 deletes nothing its conversations do not prove", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("i1", "I", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    w.messages.push(mail("c1", "C", 5, clients), mail("d1", "D", 5, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    const graph = outlookFetch(w);
    const missing: FetchFn = (url, init) => (decodeURIComponent(url).includes(`/mailFolders/${clients}`)
      ? Promise.resolve(Response.json({ error: { code: "ErrorItemNotFound", message: "Not found." } }, { status: 404 })) : graph(url, init));
    const held = async () => (await rows(e)).map(r => [r.external_id, r.held_reason]);

    // The conversation still holds the message, in a folder nobody can place.
    const first = await run(storage, w, id, { fetch: missing });
    expect(first.counts).toMatchObject({ deletions_seen: 0, deletions_applied: 0 });
    expect(await live(e)).toEqual(["C", "D", "I"]);
    expect(await held()).toEqual([["C", "folder_unread"], ["D", "folder_unread"], ["I", null]]);

    // The conversation read refused as well: no answer, so no proof.
    for (const status of [404, 403]) {
      w.conversation = () => ({ status, body: { error: { code: "ErrorItemNotFound", message: "Not found." } } });
      expect((await run(storage, w, id, { fetch: missing, at: T0 + 2 * 3_600_000 })).counts.deletions_applied).toBe(0);
      expect(await live(e)).toEqual(["C", "D", "I"]);
    }

    // Read with success: the one message is gone, the other is where it was.
    delete w.conversation;
    w.messages = w.messages.filter(m => m.id !== "d1");
    await run(storage, w, id, { at: T0 + 30 * 3_600_000 });
    expect(await live(e)).toEqual(["C", "I"]);
  });

  test("older mail of a folder that is deleted for a while is loaded once it is back", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("i1", "I", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    w.messages.push(mail("c1", "C", 5, clients), mail("o1", "O", 150, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    await setAccountConfig(e, id, { history_from: new Date(T0 - 170 * DAY).toISOString() });
    moveFolder(w, clients, FOLDERS.deleteditems!);
    await run(storage, w, id);
    expect((await admin(storage, w, id, "history")).body).toMatchObject({ loading: false });
    moveFolder(w, clients, "AAMkFolderRoot==");
    await run(storage, w, id);
    await run(storage, w, id);
    expect(await live(e)).toEqual(["C", "I", "O"]);
  });

  test("a large folder added later also completes conversations that were stored from another folder", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"));
    await run(storage, w, id);
    const clients = addFolder(w, "Clients");
    // Graph's first round over a folder ends at its cap; the listing after it finds the rest.
    w.filteredDeltaCap = 1;
    w.messages.push(mail("n1", "N", 1, clients), mail("a2", "A", 10, clients));
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    expect((await pages(e)).A).toContain("Text of a2.");
  });

  test("a conversation once too large to read comes back without the mail of folders nobody chose", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"));
    const other = addFolder(w, "Other");
    w.messages.push(mail("a0", "A", 6, other));
    await run(storage, w, id);
    w.conversation = () => ({ status: 200, body: { value: [{ ...mail("a1", "A", 5, "inbox"), body: { contentType: "text", content: "x".repeat(11 * 1024 * 1024) } }] } });
    addMessage(w, mail("a2", "A", 1, "inbox"));
    await run(storage, w, id);
    expect((await rows(e))[0]!.held_reason).toBe("too_large");
    delete w.conversation;
    await run(storage, w, id, { at: T0 + 2 * 3_600_000 });
    const a = (await pages(e)).A!;
    expect(a).toContain("Text of a2.");
    expect(a).not.toContain("Text of a0.");
  });

  for (const [what, where] of [["still in its folder", ""], ["moved to Junk", "junkemail"], ["purged", null]] as const) test(`a conversation that waited and is still in the mailbox never gets the mail of folders nobody chose (its mail ${what})`, async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 5, "inbox"));
    const other = addFolder(w, "Other");
    w.messages.push(mail("a0", "A", 6, other));
    await run(storage, w, id);
    if (where === null) w.messages = w.messages.filter((m) => m.id !== "a1");
    else if (where !== "") moveMessage(w, "a1", where);
    await e.query(`UPDATE connector_items SET held_reason = 'mass_delete', deletion_evidence = 'absent', deleted_upstream_at = now()`);
    await run(storage, w, id);
    expect((await rows(e))[0]!.held_reason).toBeNull();
    // Its next message has it read and written again.
    addMessage(w, mail("a2", "A", 0, "inbox"));
    await run(storage, w, id);
    const a = (await pages(e)).A!;
    expect(a).toContain("Text of a2.");
    expect(a).not.toContain("Text of a0.");
    // Settled again: nothing reads it a second time.
    await run(storage, w, id);
    expect(conversationCalls(w)).toEqual([]);
  });

  test("past the mass-delete guard, mail left out with remove goes, and kept mail stays", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("i1", "I", 6, "inbox"));
    const [clients, news] = [addFolder(w, "Clients"), addFolder(w, "News")];
    for (let i = 0; i < 12; i++) w.messages.push(mail(`c${i}`, `C${i}`, 5, clients));
    w.messages.push(mail("n1", "N", 5, news), mail("m1", "M", 5, clients), mail("m2", "M", 4, news));
    await choose(storage, w, id, [INBOX, clients, news], "keep");
    await run(storage, w, id);
    await choose(storage, w, id, [INBOX, clients], "keep");
    await choose(storage, w, id, [INBOX], "remove");
    // One of them the person deleted herself.
    moveMessage(w, "c0", "deleteditems");
    const result = await run(storage, w, id);
    expect(result.counts.deletions_applied).toBe(12);
    expect(await live(e)).toEqual(["I", "M", "N"]);
    // What went by her choice of folders is not told as deleted at Outlook; the one she deleted there is.
    expect((await removedUpstream(e, (await getAccount(e, id))!, new Date(T0)))?.count).toBe(1);
    // Softly: the pages can come back.
    expect((await e.query(`SELECT 1 FROM pages WHERE deleted_at IS NOT NULL`)).rows).toHaveLength(12);
    expect((await admin(storage, w, id, "deletions")).body).toMatchObject({ lost: { count: 0 }, checking: { count: 0 } });
  });

  test("keep stands for a folder below one that was left out with remove", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("i1", "I", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    const below = addFolder(w, "Below", clients);
    w.messages.push(mail("c1", "C", 5, clients), mail("b1", "B", 5, below), mail("b2", "B2", 5, below));
    await choose(storage, w, id, [INBOX, clients, below], "keep");
    await run(storage, w, id);
    await choose(storage, w, id, [INBOX, below], "remove");
    await run(storage, w, id);
    expect(await live(e)).toEqual(["B", "B2", "I"]);
    await choose(storage, w, id, [INBOX], "keep");
    // Something else moves in the conversation, so it is read again.
    addMessage(w, mail("b3", "B", 0, "inbox"));
    await run(storage, w, id);
    expect(await live(e)).toEqual(["B", "B2", "I"]);
    expect((await pages(e)).B).toContain("Text of b1.");
  });

  test("a choice saved while a run holds fetched mail ends that run before it stores any", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 6, "inbox"));
    const clients = addFolder(w, "Clients");
    await choose(storage, w, id, [INBOX, SENT, clients]);
    await run(storage, w, id);
    addMessage(w, mail("c1", "C", 5, clients));
    const graph = outlookFetch(w);
    let saved = false;
    const meanwhile: FetchFn = async (url, init) => {
      const res = await graph(url, init);
      if (!saved && new URL(url).pathname === "/v1.0/me/messages") {
        saved = true;
        expect((await choose(storage, w, id, [INBOX, SENT], "remove")).status).toBe(200);
      }
      return res;
    };
    await run(storage, w, id, { fetch: meanwhile });
    expect(saved).toBe(true);
    expect(await live(e)).toEqual(["A"]);
    await run(storage, w, id);
    expect(await live(e)).toEqual(["A"]);
  });

  test("the older mail of the chosen folders is counted before it is loaded", async (storage, e) => {
    const id = await connected(storage);
    const w = world(mail("a1", "A", 10, "inbox"));
    const clients = addFolder(w, "Clients");
    await choose(storage, w, id, [INBOX, clients], "keep");
    await run(storage, w, id);
    // Two folders share B; A is stored already; X lies in a folder nobody chose; Y is older than asked.
    w.messages.push(mail("b1", "B", 200, "inbox"), mail("b2", "B", 201, clients), mail("c1", "C", 300, clients), mail("a0", "A", 200, "inbox"), mail("x1", "X", 200, "sentitems"), mail("y1", "Y", 500, "inbox"));
    expect((await admin(storage, w, id, "history")).body).toMatchObject({ counted: true });
    const look = await admin(storage, w, id, "history/preview", { days: 365 });
    expect(look).toMatchObject({ status: 200, body: { done: true, threads: 3, new_threads: 2, truncated: false, days_at_limits: 1 } });
    const { revision } = look.body;
    // A count of other folders is not a count of these.
    await choose(storage, w, id, [INBOX, SENT, clients]);
    expect(await admin(storage, w, id, "history", { days: 365, revision, keep_days: 365 })).toMatchObject({ status: 409, body: { error: "account_changed" } });
    const fresh = await admin(storage, w, id, "history/preview", { days: 365 });
    expect(fresh.body).toMatchObject({ threads: 4, new_threads: 3 });
    expect((await admin(storage, w, id, "history", { days: 365, revision: fresh.body.revision, keep_days: 365 })).status).toBe(200);
    await run(storage, w, id);
    expect(await live(e)).toEqual(["A", "B", "C", "X"]);
    expect(JSON.parse((await readCursor(e, id, olderStream(outlookMailStream(INBOX))))!)).toMatchObject({ range: null });
  });
});
