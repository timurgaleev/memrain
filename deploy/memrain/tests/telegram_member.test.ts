/**
 * Telegram per person: one bot, each person's own chats. A person links a chat
 * with a one-time code (core/telegram/link.ts) and confirms it in Memrain;
 * only then does the bot answer from that person's own read set and save
 * their notes into their own space. Notifications reach the owner's confirmed
 * chats only.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { sha256Hex } from "../src/core/telegram/store.ts";
import {
  confirmChat,
  issueLinkCode,
  LINK_CODE_RE,
  listPersonChats,
  MAX_CODES_PER_HOUR,
  redeemLinkCode,
  rejectChat,
  TelegramLinkError,
  unlinkChat,
} from "../src/core/telegram/link.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { REPLIES } from "../src/core/telegram/reply.ts";
import { classifyTelegramMessage, runTelegramUpdateJob, writeTelegramNote } from "../src/core/telegram/job.ts";
import { leaseClock, setUpdateState, UNCERTAIN_SEND_MS } from "../src/core/telegram/store.ts";
import { DeferJobError } from "../src/core/jobs/types.ts";
import { disableMember } from "../src/core/members.ts";
import { handleHookRoute } from "../src/http/hooks.ts";
import { handleAdminTelegram } from "../src/http/admin-telegram.ts";
import { loadTelegramTarget, sendToChats } from "../src/core/telegram/notify.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { telegramNotifyOn } from "../src/core/telegram/store.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { seedEnable, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const TOKEN = "123456789:AAH-telegram-test-token_abcdefghijklmnop";
const ORIGIN = "https://brain.example.test";
const MODEL = "eu.anthropic.claude-haiku-5-5";
const CHAT_ENV = { MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5" } as const;
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), ...CHAT_ENV, MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_TELEGRAM_WEBHOOK: "0",
};

let tmp: string;
let storage: Storage;
let e: Engine;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-telegram-member-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  e = storage.engine();
  for (const id of ["owner", "alice", "bob"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
  }
  await setOwner(e, "owner");
  Object.assign(process.env, CHAT_ENV);
});
afterAll(async () => {
  for (const k of Object.keys(CHAT_ENV)) delete process.env[k];
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

/** The check number the bot's confirm reply carries. */
const checkIn = (reply: Record<string, unknown>) => /\b(\d{6})\b/.exec(String(reply.text))?.[1] ?? null;
/** The check number each redeemed chat got, by chat id. */
const checks = new Map<string, string>();
const redeem = async (code: string, chatId: string, label: string) => {
  const r = await redeemLinkCode(e, code, chatId, label);
  if (r.outcome === "unconfirmed") checks.set(chatId, r.check);
  return r.outcome;
};
const chatRow = async (chatId: number) => (await e.query<{ state: string; member_id: string | null; live: boolean }>(
  `SELECT state, member_id, COALESCE(confirm_expires_at > now() + interval '9 minutes', false) AS live FROM telegram_chats WHERE chat_id = $1`, [chatId])).rows[0] ?? null;

describe("Telegram link codes", () => {
  // Value: protects=a link code being a single-use 10-minute secret stored only as a hash, one live code per person,
  // a bounded number per hour, and a chat never moving to another person; fails_when=a code is stored in the clear,
  // works twice or after it expires, an older code still works after a new one, a chat held by one person is rebound
  // to another, or a person gets more than five codes an hour.
  it("code rules", async () => {
    const first = await issueLinkCode(e, "alice");
    expect(first.code).toMatch(LINK_CODE_RE);
    expect(Date.parse(first.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(Date.parse(first.expiresAt) - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    const stored = JSON.stringify((await e.query(`SELECT * FROM telegram_link_codes`)).rows);
    expect(stored).not.toContain(first.code);
    expect(stored).toContain(sha256Hex(first.code));

    // A new code makes the earlier unused one worthless.
    const second = await issueLinkCode(e, "alice");
    expect(await redeem(first.code, "101", "@alice")).toBe("invalid");
    expect(await redeem(second.code, "101", "@alice")).toBe("unconfirmed");
    expect(await chatRow(101)).toEqual({ state: "unconfirmed", member_id: "alice", live: true });
    // Single-use.
    expect(await redeem(second.code, "102", "@alice")).toBe("invalid");
    expect(await chatRow(102)).toBeNull();
    // Expired.
    const late = await issueLinkCode(e, "bob");
    await e.query(`UPDATE telegram_link_codes SET expires_at = now() - interval '1 second' WHERE code_hash = $1`, [sha256Hex(late.code)]);
    expect(await redeem(late.code, "201", "@bob")).toBe("invalid");
    expect(await redeem("mtl_not-a-real-code-at-all-xxxxxxxxx", "201", "@bob")).toBe("invalid");

    // Another person's chat: chat_taken, nothing changes, and the code is spent.
    const bobs = await issueLinkCode(e, "bob");
    expect(await redeem(bobs.code, "101", "@bob")).toBe("chat_taken");
    expect(await chatRow(101)).toEqual({ state: "unconfirmed", member_id: "alice", live: true });
    expect(await redeem(bobs.code, "202", "@bob")).toBe("invalid");
    // The owner's code cannot take a member's chat either.
    const owners = await issueLinkCode(e, null);
    expect(await redeem(owners.code, "101", "@owner")).toBe("chat_taken");

    // Five codes an hour per person; bob has had three.
    for (let i = 2; i < MAX_CODES_PER_HOUR; i++) await issueLinkCode(e, "bob");
    const refused = await issueLinkCode(e, "bob").catch((x: unknown) => x);
    expect(refused).toBeInstanceOf(TelegramLinkError);
    expect((refused as TelegramLinkError).code).toBe("rate_limited");
  });

  // Value: protects=only the chat's holder confirming, rejecting or unlinking it (the owner may unlink any chat but
  // confirm only his own), several confirmed chats per person, and an expired unconfirmed chat freed for anyone;
  // fails_when=another person confirms or removes a chat, confirming a second chat drops the first, or an expired
  // claim blocks the chat forever.
  it("confirm, reject and unlink only by the holder", async () => {
    expect(await confirmChat(e, "bob", "101", checks.get("101") ?? null)).toBe("chat_taken");
    expect(await confirmChat(e, null, "101", checks.get("101") ?? null)).toBe("chat_taken");
    expect(await confirmChat(e, "alice", "101", checks.get("101") ?? null)).toBe("approved");
    expect(await chatRow(101)).toEqual({ state: "approved", member_id: "alice", live: false });

    const again = await issueLinkCode(e, "alice");
    expect(await redeem(again.code, "103", "@alice2")).toBe("unconfirmed");
    expect(await confirmChat(e, "alice", "103", checks.get("103") ?? null)).toBe("approved");
    expect((await listPersonChats(e, "alice")).map((c) => [c.chat_id, c.state])).toEqual([["101", "approved"], ["103", "approved"]]);
    expect(await listPersonChats(e, "bob")).toEqual([]);

    expect(await unlinkChat(e, "bob", "103")).toBe(false);
    expect(await unlinkChat(e, null, "103")).toBe(false);
    expect(await unlinkChat(e, "alice", "103")).toBe(true);
    expect(await chatRow(101)).toMatchObject({ state: "approved", member_id: "alice" });
    expect(await chatRow(103)).toBeNull();

    // Reject removes only an unconfirmed chat of the person's own.
    const code = await issueLinkCode(e, "alice");
    expect(await redeem(code.code, "104", "@alice3")).toBe("unconfirmed");
    expect(await rejectChat(e, "bob", "104")).toBe(false);
    expect(await rejectChat(e, "alice", "101")).toBe(false);
    expect(await rejectChat(e, "alice", "104")).toBe(true);
    expect(await chatRow(104)).toBeNull();

    // An unconfirmed chat past its expiry cannot be confirmed and no longer blocks anyone.
    const stale = await issueLinkCode(e, "alice");
    expect(await redeem(stale.code, "105", "@alice4")).toBe("unconfirmed");
    await e.query(`UPDATE telegram_chats SET confirm_expires_at = now() - interval '1 second' WHERE chat_id = 105`);
    expect(await confirmChat(e, "alice", "105", checks.get("105") ?? null)).toBe("unknown");
    expect((await listPersonChats(e, "alice")).map((c) => c.chat_id)).toEqual(["101"]);
    const ownerMember = await issueLinkCode(e, "owner");
    expect(await redeem(ownerMember.code, "105", "@owner-member")).toBe("unconfirmed");
    expect(await chatRow(105)).toMatchObject({ state: "unconfirmed", member_id: "owner" });
  });

  // Value: protects=a chat being confirmed only with the number the bot sent to that chat, held only as a hash,
  // compared in constant time, and removed after five wrong tries; a legacy chat (no number) confirmable only by the
  // owner; fails_when=someone who stole a link gets the victim to confirm the attacker's chat without the number,
  // the number is stored in the clear, guessing is unbounded, or a member confirms a chat with no number.
  it("check number", async () => {
    await e.query(`DELETE FROM telegram_link_codes`);
    const c = await issueLinkCode(e, "bob");
    expect(await redeem(c.code, "120", "@bob")).toBe("unconfirmed");
    const check = checks.get("120")!;
    expect(check).toMatch(/^\d{6}$/);
    const row = JSON.stringify((await e.query(`SELECT * FROM telegram_chats WHERE chat_id = 120`)).rows);
    expect(row).not.toContain(`"${check}"`);
    expect(row).toContain(sha256Hex(check));
    expect(await confirmChat(e, "bob", "120", null)).toBe("check_required");
    expect(await confirmChat(e, "bob", "120", "12345")).toBe("check_required");
    const wrong = check === "000000" ? "111111" : "000000";
    for (let i = 1; i < 5; i++) expect(await confirmChat(e, "bob", "120", wrong)).toBe("wrong_check");
    expect(await chatRow(120)).toMatchObject({ state: "unconfirmed" });
    // The fifth wrong try removes the chat; the right number no longer helps.
    expect(await confirmChat(e, "bob", "120", wrong)).toBe("wrong_check");
    expect(await chatRow(120)).toBeNull();
    expect(await confirmChat(e, "bob", "120", check)).toBe("unknown");

    // A legacy chat (from before people linked their own) has no number: the owner confirms it without one, a member never.
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id) VALUES (121, 'unconfirmed', '@legacy', 'legacy121')`);
    expect(await confirmChat(e, "bob", "121", "123456")).toBe("chat_taken");
    expect(await confirmChat(e, null, "121", null)).toBe("approved");
    // A chat the owner linked with a code needs its number like anyone's.
    const o = await issueLinkCode(e, null);
    expect(await redeem(o.code, "122", "@owner")).toBe("unconfirmed");
    expect(await confirmChat(e, null, "122", null)).toBe("check_required");
    expect(await confirmChat(e, null, "122", checks.get("122")!)).toBe("approved");
    // A send of an earlier linking of the chat still in flight: the confirmation waits for it, the number stays good.
    const b = await issueLinkCode(e, "bob");
    expect(await redeem(b.code, "123", "@bob")).toBe("unconfirmed");
    await e.query(`INSERT INTO telegram_send_leases (chat_id, link_id, expires_at) VALUES (123, 'earlier', now() + interval '30 seconds')`);
    expect(await confirmChat(e, "bob", "123", checks.get("123")!)).toBe("busy");
    await e.query(`UPDATE telegram_send_leases SET expires_at = now() - interval '1 second' WHERE chat_id = 123`);
    expect(await confirmChat(e, "bob", "123", checks.get("123")!)).toBe("approved");
    await e.query(`DELETE FROM telegram_chats WHERE chat_id IN (121, 122, 123)`);
  });
});

interface Call { method: string; body: Record<string, unknown> }
function fakeTelegram() {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url);
    if (!m) throw new Error("not the Telegram API");
    calls.push({ method: m[1]!, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (m[1] === "getMe") return Response.json({ ok: true, result: { id: 123456789, is_bot: true, username: "brain_bot" } });
    return Response.json({ ok: true, result: true });
  };
  return { calls, fetch, sent: () => calls.filter((c) => c.method === "sendMessage") };
}

/** What the model was shown on each call, and an answer citing every page it was shown. */
const shown: string[] = [];
const model: SonnetFn = async (input) => {
  const text = JSON.stringify(input);
  shown.push(text);
  const refs = [...new Set(text.match(/page:\/\/[\w./-]+/g) ?? [])];
  return {
    text: JSON.stringify({ answer: `Here is what I found ${refs.map((r) => `[${r}]`).join(" ")}.`, citations: refs.map((ref) => ({ ref, kind: "page" })), gaps: [] }),
    modelId: MODEL,
    usage: { inputTokens: 800, outputTokens: 100 },
  };
};
const SEAMS = { sonnetFn: model, embedFn: null, embedQuery: deterministicEmbedQuery };

describe("Telegram message kinds", () => {
  // Value: protects=what a person's message becomes: a question only when asked as one, everything else a note;
  // fails_when=a note is answered (spending) or a question is filed as a note, or a command leaks into a page.
  it("classifies questions, notes and commands", () => {
    expect(classifyTelegramMessage("/start", false)).toEqual({ kind: "start", body: "" });
    expect(classifyTelegramMessage("/start@x_bot", false)).toEqual({ kind: "start", body: "" });
    expect(classifyTelegramMessage("/help", false)).toEqual({ kind: "help", body: "" });
    expect(classifyTelegramMessage("/note  buy seeds? ", false)).toEqual({ kind: "note", body: "buy seeds?" });
    expect(classifyTelegramMessage("Is this a question?", true)).toEqual({ kind: "note", body: "Is this a question?" });
    expect(classifyTelegramMessage("/ask where are the seeds", false)).toEqual({ kind: "question", body: "where are the seeds" });
    expect(classifyTelegramMessage("Where are the seeds? ", false)).toEqual({ kind: "question", body: "Where are the seeds?" });
    expect(classifyTelegramMessage("どこ？", false)).toEqual({ kind: "question", body: "どこ？" });
    expect(classifyTelegramMessage("Buy seeds", false)).toEqual({ kind: "note", body: "Buy seeds" });
    expect(classifyTelegramMessage("/note", false)).toEqual({ kind: "help", body: "" });
    expect(classifyTelegramMessage("/ask", false)).toEqual({ kind: "help", body: "" });
  });
});

describe("Telegram per person through the bot", () => {
  let path = "";
  let secret = "";
  let nextUpdate = 5000;

  const admin = async (action: string, body: unknown = {}, fetch = fakeTelegram().fetch) => {
    const r = new Request(`${ORIGIN}/admin/api/telegram${action}`, body === null ? {} : { method: "POST", body: JSON.stringify(body) });
    const res = await handleAdminTelegram(r, new URL(r.url), { engine: e, publicUrl: ORIGIN, env: ENV, fetch });
    if (!res) throw new Error(`not handled: ${action}`);
    return res;
  };
  const hook = async (body: unknown) => {
    const url = new URL(`${ORIGIN}/hooks/telegram/${path}`);
    const res = await handleHookRoute(new Request(url.toString(), {
      method: "POST", headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(body),
    }), url, { storage, allowRequest: () => true });
    return (await res!.json()) as Record<string, unknown>;
  };
  const message = (chatId: number, text: string, extra: Record<string, unknown> = {}) =>
    ({ update_id: nextUpdate++, message: { message_id: 1, date: 1_764_700_000, text, chat: { id: chatId, type: "private" }, from: { id: chatId, username: `user${chatId}` }, ...extra } });
  const jobs = async () => (await e.query<{ id: string; payload: Record<string, unknown> }>(
    `SELECT id, payload FROM jobs WHERE kind = 'telegram_update' ORDER BY created_at, id`)).rows;
  const takeJobs = async () => {
    const all = await jobs();
    await e.query(`DELETE FROM jobs WHERE kind = 'telegram_update'`);
    return all.map((j) => j.payload);
  };
  const run = (payload: Record<string, unknown>, tg = fakeTelegram(), chat = SEAMS) =>
    runTelegramUpdateJob(storage, payload, { env: ENV, fetch: tg.fetch, publicUrl: ORIGIN, chat, sendRetryDelaysMs: [1, 1] });
  const pagesIn = async (source: string) => (await e.query<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND slug LIKE 'telegram/%' AND deleted_at IS NULL ORDER BY slug`, [source])).rows.map((r) => r.slug);
  /** The linking a queued message carries: the chat's holder and link id. */
  const linking = async (chatId: string) => (await e.query<{ member_id: string | null; link_id: string }>(
    `SELECT member_id, link_id FROM telegram_chats WHERE chat_id = $1`, [chatId])).rows[0]!;
  /** Link `chatId` to `memberId` (null: the owner) through the bot, then confirm it as that person. */
  const linkAndConfirm = async (memberId: string | null, chatId: number) => {
    // The hourly code limit is tested on its own above.
    await e.query(`DELETE FROM telegram_link_codes`);
    const { code } = await issueLinkCode(e, memberId);
    const reply = await hook(message(chatId, `/start ${code}`));
    expect(await confirmChat(e, memberId, String(chatId), checkIn(reply))).toBe("approved");
  };

  beforeAll(async () => {
    const tg = fakeTelegram();
    expect((await admin("/token", { token: TOKEN }, tg.fetch)).status).toBe(200);
    expect((await admin("/connect", {}, tg.fetch)).status).toBe(200);
    const set = tg.calls.find((c) => c.method === "setWebhook")!;
    path = /\/hooks\/telegram\/(mtg_[\w-]{43})$/.exec(String(set.body.url))![1]!;
    secret = String(set.body.secret_token);
    expect((await admin("/settings", { enabled: true, notify: true })).status).toBe(200);
    const page = async (slug: string, body: string, source: string) => {
      await putPage(storage, { slug, markdown_body: body, title: slug, source_id: source });
      await indexPageIntoSearch(storage, { slug, markdown_body: body, title: slug, source_id: source } as never, { embedFn: deterministicEmbedQuery });
    };
    await page("notes/owner-garden", "The owner's garden plan: tomatoes go in the north bed.", "default");
    await page("notes/alice-garden", "Alice's garden plan: tomatoes go in the south bed.", "person-alice");
  });

  // Value: protects=a chat linked with a code getting nothing until its person confirms it, a stolen code
  // gaining its redeemer nothing, and reject removing the chat; fails_when=an unconfirmed chat's message is
  // queued, answered or saved, or a rejected chat stays.
  it("unconfirmed silent", async () => {
    await e.query(`DELETE FROM telegram_link_codes`);
    const { code } = await issueLinkCode(e, "alice");
    const reply = await hook(message(301, `/start ${code}`));
    expect(reply).toEqual({ method: "sendMessage", chat_id: 301, text: REPLIES.confirm(checkIn(reply)!), link_preview_options: { is_disabled: true } });
    expect(await chatRow(301)).toEqual({ state: "unconfirmed", member_id: "alice", live: true });
    // Another person's code in the same chat: told the chat is taken, nothing changes.
    const bobs = await issueLinkCode(e, "bob");
    expect(await hook(message(301, `/start ${bobs.code}`))).toEqual({ method: "sendMessage", chat_id: 301, text: REPLIES.chatTaken, link_preview_options: { is_disabled: true } });
    expect(await chatRow(301)).toMatchObject({ member_id: "alice" });

    for (const text of ["Where do the tomatoes go?", "Buy seeds", "/note remember this", "/ask anything?"]) {
      expect(await hook(message(301, text))).toEqual({ ok: true, accepted: false });
    }
    expect(await jobs()).toEqual([]);
    // Even a job that reached the queue somehow sends and saves nothing.
    const tg = fakeTelegram();
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    expect(await run({ update_id: 90_001, chat_id: "301", text: "Where do the tomatoes go?" }, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ skipped: "chat_not_approved" });
    expect(await run({ update_id: 90_002, chat_id: "301", text: "Buy seeds" }, tg)).toMatchObject({ skipped: "chat_not_approved" });
    expect(calls).toBe(0);
    expect(tg.sent()).toEqual([]);
    expect(await pagesIn("person-alice")).toEqual([]);

    expect(await rejectChat(e, "alice", "301")).toBe(true);
    expect(await chatRow(301)).toBeNull();
  });

  // Value: protects=a chat nobody linked getting no reply, no queued job, no row and no notification, whatever it
  // sends; fails_when=a stranger's /start files a request or gets an answer, or a plain message is queued.
  it("unknown silent", async () => {
    for (const text of ["/start", "/start mtl_not-a-real-code-at-all-xxxxxxxxx", "hello?", "Buy seeds"]) {
      expect(await hook(message(999, text))).toEqual({ ok: true, accepted: false });
    }
    expect(await jobs()).toEqual([]);
    expect(await chatRow(999)).toBeNull();
    const tg = fakeTelegram();
    expect(await run({ update_id: 90_003, chat_id: "999", text: "hello?" }, tg)).toMatchObject({ skipped: "chat_not_approved" });
    expect(tg.sent()).toEqual([]);
  });

  // Value: protects=a member's confirmed chat answering from her own read set only, under her own thread and spend
  // id; fails_when=a member's Telegram question reads or cites the owner's pages, lands in the owner's thread, or is
  // booked on the owner's spend.
  it("member question", async () => {
    await linkAndConfirm("alice", 401);
    expect(await hook(message(401, "Where do the tomatoes go?"))).toEqual({ ok: true, accepted: true });
    const [payload] = await takeJobs();
    shown.length = 0;
    const tg = fakeTelegram();
    expect(await run(payload!, tg)).toMatchObject({ outcome: "answered" });
    const seen = shown.join("\n");
    expect(seen).toContain("south bed");
    expect(seen).not.toContain("north bed");
    const sent = tg.sent();
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.body.text)).not.toContain("owner-garden");
    // Lite serves no member app, so a member's reply carries no conversation link, and never the owner's admin one.
    expect(String(sent[0]!.body.text)).not.toContain(`${ORIGIN}/`);
    const chat = (await e.query<{ thread_id: string }>(`SELECT thread_id FROM telegram_chats WHERE chat_id = 401`)).rows[0]!;
    expect((await e.query(`SELECT owner_key FROM chat_threads WHERE id = $1`, [chat.thread_id])).rows).toEqual([{ owner_key: "member:alice" }]);
    const spend = (await e.query<{ client_id: string }>(`SELECT DISTINCT client_id FROM mcp_spend_reservations WHERE client_id LIKE 'memrain_chat%'`)).rows.map((r) => r.client_id);
    expect(spend).toEqual(["memrain_chat_m_alice"]);
    // The question itself is not saved as a note.
    expect(await pagesIn("person-alice")).toEqual([]);
  });

  // Value: protects=a note landing in its own person's space only (a member's personal source, the owner's own
  // personal source), idempotent per update; fails_when=a member's note lands in the owner's space or the other
  // way round, a forwarded or /note message ending in "?" is answered instead of saved, or the page is keyed so a
  // re-delivery makes a second page.
  it("notes land per person", async () => {
    await linkAndConfirm(null, 402);
    expect(await hook(message(401, "Buy seeds for the south bed"))).toEqual({ ok: true, accepted: true });
    expect(await hook(message(401, "Did she call back?", { forward_origin: { type: "user" } }))).toEqual({ ok: true, accepted: true });
    expect(await hook(message(402, "/note Call the plumber about the leak?"))).toEqual({ ok: true, accepted: true });
    const payloads = await takeJobs();
    expect(payloads).toHaveLength(3);
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    for (const p of payloads) {
      const tg = fakeTelegram();
      expect(await run(p, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ outcome: "saved" });
      expect(tg.sent().map((c) => c.body.text)).toEqual([REPLIES.saved]);
    }
    expect(calls).toBe(0);
    const [a1, a2, o1] = payloads.map((p) => `telegram/2025-12-02-${p.update_id}`) as [string, string, string];
    expect(await pagesIn("person-alice")).toEqual([a1, a2].sort());
    expect(await pagesIn("person-owner")).toEqual([o1]);
    expect(await pagesIn("default")).toEqual([]);
    const page = (await e.query<{ title: string; type: string; markdown_body: string; truth: string | null }>(
      `SELECT title, type, markdown_body, compiled_truth->>'telegram_update_id' AS truth FROM pages WHERE slug = $1`, [o1])).rows[0]!;
    expect(page).toEqual({ title: "Call the plumber about the leak?", type: "note", markdown_body: "Call the plumber about the leak?", truth: String(payloads[2]!.update_id) });
  });

  // Value: protects=a member's note written under her own member-bound grant, so the write guard refuses it once
  // she is disabled; fails_when=the note is written with the owner's authority or without the member check.
  it("refuses a disabled member's note at the write guard", async () => {
    await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'bob'`);
    try {
      const r = await writeTelegramNote(storage, { memberId: "bob", updateId: 91_001, text: "a note", at: "2025-12-02T10:00:00Z" });
      expect(r.outcome).toBe("refused");
      expect(await pagesIn("person-bob")).toEqual([]);
    } finally {
      await e.query(`UPDATE members SET status = 'enabled' WHERE id = 'bob'`);
    }
  });

  // Value: protects=a note kept once when its job runs again after a crash, with the words its writer changed since;
  // fails_when=the second run is refused for its missing version until the job fails, or writes the first text back.
  it("a note's job that runs again leaves the saved page alone, whatever the write setting", async () => {
    const saved = process.env["MEMRAIN_REQUIRE_WRITE_PRECONDITION"];
    try {
      for (const [i, setting] of ["off", "refuse"].entries()) {
        process.env["MEMRAIN_REQUIRE_WRITE_PRECONDITION"] = setting;
        const note = { memberId: "bob", updateId: 91_010 + i, text: "buy hose", at: "2025-12-02T10:00:00Z" };
        const slug = `telegram/2025-12-02-${note.updateId}`;
        expect(await writeTelegramNote(storage, note)).toEqual({ outcome: "saved", slug });
        await putPage(storage, { slug, title: "Hose", type: "note", markdown_body: "buy a green hose", compiled_truth: { telegram_update_id: note.updateId }, source_id: "person-bob" });
        expect(await writeTelegramNote(storage, note)).toEqual({ outcome: "saved", slug });
        expect((await e.query<{ b: string }>(`SELECT markdown_body AS b FROM pages WHERE slug = $1`, [slug])).rows[0]!.b).toBe("buy a green hose");
      }
    } finally {
      if (saved === undefined) delete process.env["MEMRAIN_REQUIRE_WRITE_PRECONDITION"];
      else process.env["MEMRAIN_REQUIRE_WRITE_PRECONDITION"] = saved;
      await e.query(`DELETE FROM pages WHERE slug LIKE 'telegram/2025-12-02-9101%'`);
    }
  });

  // Value: protects=a member disabled while her question or note waits getting no model call, no page and no
  // send, and her chat working again once re-enabled; fails_when=a queued job runs for a disabled member, or a
  // member disabled mid-answer still gets the reply.
  it("disabled mid-queue", async () => {
    expect(await hook(message(401, "Where is the hose?"))).toEqual({ ok: true, accepted: true });
    expect(await hook(message(401, "Buy a new hose"))).toEqual({ ok: true, accepted: true });
    const [question, note] = await takeJobs();
    // Disabled after the messages were queued: neither is answered nor saved.
    await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'alice'`);
    try {
      expect(await hook(message(401, "Anything new?"))).toEqual({ ok: true, accepted: false });
      expect(await jobs()).toEqual([]);
      let calls = 0;
      const counting: SonnetFn = async (c) => { calls++; return model(c); };
      const tg = fakeTelegram();
      expect(await run(question!, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ skipped: "person_not_live" });
      expect(await run(note!, tg)).toMatchObject({ skipped: "person_not_live" });
      expect(calls).toBe(0);
      expect(tg.sent()).toEqual([]);
      expect((await pagesIn("person-alice")).some((s) => s.endsWith(`-${note!.update_id}`))).toBe(false);
    } finally {
      await e.query(`UPDATE members SET status = 'enabled' WHERE id = 'alice'`);
    }
    // A disable through the member lifecycle deletes her chats: enabling her again does not bring them back.
    await disableMember(e, "alice", OPS);
    expect(await chatRow(401)).toBeNull();
    await seedEnable(e, "alice");
    expect(await chatRow(401)).toBeNull();
    expect(await hook(message(401, "Hello?"))).toEqual({ ok: true, accepted: false });
    await linkAndConfirm("alice", 401);
    // Disabled while the model is writing the answer: nothing is sent.
    expect(await hook(message(401, "Where is the rake?"))).toEqual({ ok: true, accepted: true });
    const [late] = await takeJobs();
    const disabling: SonnetFn = async (c) => {
      await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'alice'`);
      return model(c);
    };
    const tg = fakeTelegram();
    try {
      expect(await run(late!, tg, { ...SEAMS, sonnetFn: disabling })).toMatchObject({ skipped: "revoked_before_reply" });
      expect(tg.sent()).toEqual([]);
    } finally {
      await e.query(`UPDATE members SET status = 'enabled' WHERE id = 'alice'`);
    }
  });

  // Value: protects=a queued message answered or saved only for the very linking it arrived on; fails_when=a chat
  // unlinked and linked again (by someone else, or by the same person) before the job runs gets the old message
  // answered from, or saved into, the new holder's space.
  it("drops a message whose chat was relinked before it ran", async () => {
    expect(await hook(message(401, "Where is the shovel?"))).toEqual({ ok: true, accepted: true });
    expect(await hook(message(401, "Shovel is in the shed"))).toEqual({ ok: true, accepted: true });
    const [question, note] = await takeJobs();
    expect(question).toMatchObject({ member_id: "alice" });
    expect(typeof question!.link_id).toBe("string");
    await unlinkChat(e, "alice", "401");
    await linkAndConfirm("bob", 401);
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    const tg = fakeTelegram();
    expect(await run(question!, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ skipped: "chat_relinked" });
    expect(await run(note!, tg)).toMatchObject({ skipped: "chat_relinked" });
    expect(calls).toBe(0);
    expect(tg.sent()).toEqual([]);
    expect((await pagesIn("person-bob")).some((s) => s.endsWith(`-${note!.update_id}`))).toBe(false);
    // The same person linking again is a new linking too.
    await unlinkChat(e, "bob", "401");
    await linkAndConfirm("alice", 401);
    expect(await hook(message(401, "Rake is in the shed"))).toEqual({ ok: true, accepted: true });
    const [again] = await takeJobs();
    await unlinkChat(e, "alice", "401");
    await linkAndConfirm("alice", 401);
    expect(await run(again!, tg)).toMatchObject({ skipped: "chat_relinked" });
    expect(tg.sent()).toEqual([]);
    // A payload without the linking it came from is not trusted either.
    expect(await run({ update_id: 92_001, chat_id: "401", text: "No linking?" }, tg)).toMatchObject({ skipped: "chat_relinked" });
  });

  // Value: protects=a reply going only to the linking it was written for, with no transaction held while Telegram
  // answers; fails_when=an unlink and a relink landing during the send hand the previous holder's answer to the new
  // holding, the refused /start spends the code, or a slow Telegram blocks every other write in the brain.
  it("leases the send: a relink waits for it, other writes do not", async () => {
    expect(await hook(message(401, "Where is the hoe?"))).toEqual({ ok: true, accepted: true });
    const [q] = await takeJobs();
    let entered!: () => void;
    const inSend = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tg = fakeTelegram();
    const fetch: FetchFn = async (url, init) => {
      if (url.endsWith("/sendMessage")) {
        entered();
        await gate;
      }
      return tg.fetch(url, init);
    };
    const job = run(q!, { ...tg, fetch });
    await inSend;
    // No transaction is open while Telegram answers: a write elsewhere goes through at once.
    const write = e.transaction((tx) => tx.query(`UPDATE telegram_bot SET last_error = NULL WHERE id = 1`));
    expect(await Promise.race([write.then(() => "written"), Bun.sleep(1000).then(() => "blocked")])).toBe("written");
    expect(await unlinkChat(e, "alice", "401")).toBe(true);
    // Bob links the chat while Alice's reply is still on its way: he is told to try again, and his code still works.
    await e.query(`DELETE FROM telegram_link_codes`);
    const { code } = await issueLinkCode(e, "bob");
    expect(await hook(message(401, `/start ${code}`))).toMatchObject({ method: "sendMessage", text: REPLIES.linkBusy });
    release();
    expect(await job).toMatchObject({ outcome: "answered" });
    expect(tg.sent()).toHaveLength(1);
    const linked = await hook(message(401, `/start ${code}`));
    expect(linked.text).toBe(REPLIES.confirm(checkIn(linked)!));
    expect(await unlinkChat(e, "bob", "401")).toBe(true);
    await linkAndConfirm("alice", 401);
  });

  // Value: protects=a send whose outcome is unknown (timeout, network) still blocking a relink for the uncertain
  // window, since Telegram may deliver it late, while a definite refusal frees the chat at once; fails_when=a timed-out
  // reply's lease ends with the client's timeout and Telegram then delivers it to the chat's next holder.
  it("keeps a timed-out send's lease for the uncertain window", async () => {
    expect(await hook(message(401, "Where is the wheelbarrow?"))).toEqual({ ok: true, accepted: true });
    const [q] = await takeJobs();
    let attempts = 0;
    const timingOut: FetchFn = async (url) => {
      if (url.endsWith("/sendMessage")) {
        attempts++;
        throw new DOMException("timed out", "TimeoutError");
      }
      return Response.json({ ok: true, result: true });
    };
    await expect(run(q!, { ...fakeTelegram(), fetch: timingOut })).rejects.toThrow("telegram_timeout");
    // Telegram may have taken it: one retry at most, so a reply arrives twice at worst.
    expect(attempts).toBe(2);
    expect(await unlinkChat(e, "alice", "401")).toBe(true);
    await e.query(`DELETE FROM telegram_link_codes`);
    const { code } = await issueLinkCode(e, "bob");
    expect(await redeemLinkCode(e, code, "401", "@bob")).toEqual({ outcome: "busy" });
    const clock = leaseClock.now;
    try {
      leaseClock.now = () => Date.now() + UNCERTAIN_SEND_MS - 60_000;
      expect(await redeemLinkCode(e, code, "401", "@bob")).toEqual({ outcome: "busy" });
      leaseClock.now = () => Date.now() + UNCERTAIN_SEND_MS + 1000;
      expect(await redeemLinkCode(e, code, "401", "@bob")).toMatchObject({ outcome: "unconfirmed" });
    } finally {
      leaseClock.now = clock;
    }
    expect(await unlinkChat(e, "bob", "401")).toBe(true);
    await e.query(`DELETE FROM telegram_send_leases WHERE chat_id = 401`);
    await linkAndConfirm("alice", 401);
    // A definite refusal from Telegram (403: the person blocked the bot) ends the lease at once.
    expect(await hook(message(401, "Where is the rake?"))).toEqual({ ok: true, accepted: true });
    const [r] = await takeJobs();
    const blocked: FetchFn = async (url) => url.endsWith("/sendMessage")
      ? Response.json({ ok: false, error_code: 403 }, { status: 403 })
      : Response.json({ ok: true, result: true });
    await expect(run(r!, { ...fakeTelegram(), fetch: blocked })).rejects.toThrow("telegram_forbidden");
    expect((await e.query(`SELECT 1 FROM telegram_send_leases WHERE chat_id = 401`)).rows).toEqual([]);
  });

  // Value: protects=a send that never reached Telegram being retried in full and freeing the chat at once;
  // fails_when=a refused connection is treated as possibly delivered (no retry, the chat held ten minutes).
  it("retries a send that never reached Telegram", async () => {
    expect(await hook(message(401, "Where is the trowel?"))).toEqual({ ok: true, accepted: true });
    const [q] = await takeJobs();
    let attempts = 0;
    const refused: FetchFn = async (url) => {
      if (!url.endsWith("/sendMessage")) return Response.json({ ok: true, result: true });
      attempts++;
      throw Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
    };
    await expect(run(q!, { ...fakeTelegram(), fetch: refused })).rejects.toThrow("telegram_unreachable");
    expect(attempts).toBe(3);
    expect((await e.query(`SELECT 1 FROM telegram_send_leases WHERE chat_id = 401`)).rows).toEqual([]);
  });

  // Value: protects=a reply Telegram rate limited going out after its retry_after, from the queue rather than a
  // sleeping slot, with the chat held meanwhile and no second paid answer; fails_when=the job sleeps minutes in a
  // worker slot, the wait is cut to 30 s and refused again, the answer is written twice, or the chat moves meanwhile.
  it("puts a rate-limited reply back in the queue for Telegram's retry_after", async () => {
    expect(await hook(message(401, "Where is the hose?"))).toEqual({ ok: true, accepted: true });
    const [q] = await takeJobs();
    let turns = 0;
    const counting: SonnetFn = async (c) => { turns++; return model(c); };
    const limited: FetchFn = async (url) => url.endsWith("/sendMessage")
      ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 90 } }, { status: 429 })
      : Response.json({ ok: true, result: true });
    const before = Date.now();
    const err = await run(q!, { ...fakeTelegram(), fetch: limited }, { ...SEAMS, sonnetFn: counting }).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(DeferJobError);
    expect((err as DeferJobError).until.getTime()).toBeGreaterThanOrEqual(before + 90_000);
    expect((await e.query(`SELECT count(*)::int AS n FROM telegram_send_leases WHERE chat_id = 401 AND expires_at > now() + interval '89 seconds'`)).rows).toEqual([{ n: 1 }]);
    const answered = turns;
    expect(answered).toBeGreaterThan(0);
    const tg = fakeTelegram();
    expect(await run(q!, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ outcome: "answered" });
    expect(turns).toBe(answered);
    expect(tg.sent()).toHaveLength(1);
    expect((await e.query(`SELECT 1 FROM telegram_send_leases WHERE chat_id = 401`)).rows).toEqual([]);
    expect((await e.query(`SELECT pending_reply FROM telegram_updates WHERE update_id = $1`, [q!.update_id])).rows).toEqual([{ pending_reply: null }]);
  });

  // Value: protects=a re-delivered or re-run update making no second page and no second paid answer;
  // fails_when=Telegram's at-least-once delivery or a revived job writes twice or spends twice.
  it("idempotent", async () => {
    const note = message(401, "Plant garlic in October");
    expect(await hook(note)).toEqual({ ok: true, accepted: true });
    expect(await hook(note)).toEqual({ ok: true, accepted: false, duplicate: true });
    const [p] = await takeJobs();
    expect(await run(p!)).toMatchObject({ outcome: "saved" });
    const slug = `telegram/2025-12-02-${p!.update_id}`;
    const versions = async () => (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions WHERE slug = $1`, [slug])).rows[0]!.n;
    const before = await versions();
    // A job revived after it wrote but before it finished re-puts the same page: no change, no new page.
    await e.query(`UPDATE telegram_updates SET state = 'answering' WHERE update_id = $1`, [p!.update_id]);
    expect(await run(p!)).toMatchObject({ outcome: "saved" });
    expect(await versions()).toBe(before);
    expect((await pagesIn("person-alice")).filter((s) => s === slug)).toHaveLength(1);
    expect(await run(p!)).toMatchObject({ skipped: "answered" });

    // A question whose turn a crashed run already started gets no second paid turn.
    await setUpdateState(e, 91_002, "answering");
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    const tg = fakeTelegram();
    expect(await run({ ...(await linking("401")), update_id: 91_002, chat_id: "401", text: "Where is the hose?" }, tg, { ...SEAMS, sonnetFn: counting })).toMatchObject({ outcome: "answered" });
    expect(calls).toBe(0);
    expect(tg.sent().map((c) => c.body.text)).toEqual([REPLIES.error]);
  });

  // Value: protects=notifications and the admin's test message reaching the owner's own confirmed chats only,
  // checked again at each send; fails_when=a member's confirmed chat gets an admin notification, or a chat moved to
  // a member while a drain runs still gets one.
  it("notify owner only", async () => {
    expect(await chatRow(401)).toMatchObject({ state: "approved", member_id: "alice" });
    expect(await chatRow(402)).toMatchObject({ state: "approved", member_id: null });
    expect(await loadTelegramTarget(e, ENV)).toEqual({ token: TOKEN, chatIds: ["402"] });

    let tg = fakeTelegram();
    expect((await admin("/test", {}, tg.fetch)).status).toBe(200);
    expect(tg.sent().map((c) => String(c.body.chat_id))).toEqual(["402"]);

    // A stale list naming a member's chat still sends to the owner's only.
    tg = fakeTelegram();
    expect(await sendToChats(e, { token: TOKEN, chatIds: ["401", "402"] }, "x", { env: ENV, fetch: tg.fetch })).toBeNull();
    expect(tg.sent().map((c) => String(c.body.chat_id))).toEqual(["402"]);

    // The owner's chat moved to a member after the list was read: nothing is sent, and notifications are off.
    await e.query(`UPDATE telegram_chats SET member_id = 'alice' WHERE chat_id = 402`);
    try {
      tg = fakeTelegram();
      expect(await sendToChats(e, { token: TOKEN, chatIds: ["402"] }, "x", { env: ENV, fetch: tg.fetch })).toBeNull();
      expect(tg.sent()).toEqual([]);
      expect(await telegramNotifyOn(e, ENV)).toBe(false);
      expect(await loadTelegramTarget(e, ENV)).toBeNull();
    } finally {
      await e.query(`UPDATE telegram_chats SET member_id = NULL WHERE chat_id = 402`);
    }
  });

  describe("routes", () => {
    const codeOf = (deepLink: unknown) => /^https:\/\/t\.me\/brain_bot\?start=(mtl_[\w-]{32})$/.exec(String(deepLink))?.[1] ?? null;

    // Value: protects=the owner linking and confirming only the owner's own chats, unlinking any chat, and link
    // and confirm needing a passkey step-up; fails_when=the admin confirms a member's chat (reading as her), cannot
    // revoke one, or a stale session links a chat.
    it("the owner links and confirms only owner chats and unlinks any chat", async () => {
      const link = await admin("/link", {});
      expect(link.status).toBe(200);
      const made = (await link.json()) as { deep_link: string; mark: string };
      const code = codeOf(made.deep_link);
      // The status names a used link by its own mark, so the page hides that link and no newer one.
      const used = async () => ((await (await admin("", null)).json()) as { used_links: string[] }).used_links;
      expect(made.mark).toMatch(/^[0-9a-f]{12}$/);
      expect(code).not.toContain(made.mark);
      expect(await used()).not.toContain(made.mark);
      const check = checkIn(await hook(message(411, `/start ${code}`)))!;
      expect(await used()).toContain(made.mark);
      const next = (await (await admin("/link", {})).json()) as { mark: string };
      expect(await used()).toContain(made.mark);
      expect(await used()).not.toContain(next.mark);
      expect(await chatRow(411)).toMatchObject({ state: "unconfirmed", member_id: null });
      expect((await admin("/chats/confirm", { chat_id: "411" })).status).toBe(400);
      expect((await admin("/chats/confirm", { chat_id: "411", check })).status).toBe(200);
      expect(await chatRow(411)).toMatchObject({ state: "approved", member_id: null });

      const alices = await issueLinkCode(e, "alice");
      await hook(message(412, `/start ${alices.code}`));
      const refused = await admin("/chats/confirm", { chat_id: "412" });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as Record<string, unknown>).error).toBe("chat_taken");
      expect(await chatRow(412)).toMatchObject({ state: "unconfirmed", member_id: "alice" });

      // A legacy chat (no number) is confirmed by the owner in the admin alone.
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id) VALUES (413, 'unconfirmed', '@legacy', 'legacy413')`);
      type Row = Record<string, unknown>;
      const chats = async () => ((await (await admin("", null)).json()) as { chats: Row[] }).chats;
      expect((await chats()).find((c) => c.chat_id === "413")).toMatchObject({ legacy: true, member_id: null });
      expect((await admin("/chats/confirm", { chat_id: "413" })).status).toBe(200);
      expect(await chatRow(413)).toMatchObject({ state: "approved", member_id: null });

      // A member's chat shows only who holds it and its state while the owner does not read members' data.
      const alicesRow = (await chats()).find((c) => c.member_id === "alice" && c.state === "unconfirmed")!;
      expect(Object.keys(alicesRow).sort()).toEqual(["link_id", "member_id", "member_name", "state"]);
      // Matched by field: a random link id may hold the digits 412.
      expect((await chats()).some((c) => c.chat_id === "412" || c.label === "@user412" || (c.member_id !== null && c.last_message_at !== undefined))).toBe(false);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`);
      try {
        expect((await chats()).find((c) => c.chat_id === "412")).toMatchObject({ member_id: "alice", label: "@user412" });
      } finally {
        await e.query(`DELETE FROM config WHERE key = 'access.owner_reads_members'`);
      }
      expect((await admin("/chats/unlink", { link_id: alicesRow.link_id })).status).toBe(200);
      expect((await admin("/chats/unlink", { chat_id: "411" })).status).toBe(200);
      expect((await admin("/chats/unlink", { chat_id: "413" })).status).toBe(200);
      expect(await chatRow(412)).toBeNull();
      expect((await admin("/chats/unlink", { chat_id: "412" })).status).toBe(404);
      expect((await admin("/chats/unlink", { link_id: alicesRow.link_id })).status).toBe(404);

      for (const action of ["/link", "/chats/confirm"]) {
        const r = new Request(`${ORIGIN}/admin/api/telegram${action}`, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ chat_id: "402", enabled: true }) });
        const res = await handleAdminApi(r, new URL(r.url), { storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => false });
        expect(`${action} ${res?.status}`).toBe(`${action} 403`);
      }
    });
  });
});
