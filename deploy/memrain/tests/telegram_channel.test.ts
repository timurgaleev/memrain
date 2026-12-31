/**
 * The Telegram channel: POST /hooks/telegram/<path-token> takes updates only
 * with both the path token and Telegram's secret header, answers the owner's
 * confirmed chats through the owner's chat engine (stub model, nothing
 * spent), links a chat only with a one-time code the owner then confirms,
 * says nothing to an unknown chat, and delivers notifications on a state of
 * its own. The bot token lives sealed in the
 * connector vault and never reaches a log.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { registerSource } from "../src/core/sources.ts";
import { openNotice } from "../src/core/connectors/sync-store.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import type { ChatAnswer } from "../src/core/chat/chat-service.ts";
import { telegramCall, TelegramError } from "../src/core/telegram/api.ts";
import { cutText, formatAnswer, REPLIES, TELEGRAM_MESSAGE_MAX } from "../src/core/telegram/reply.ts";
import { PARTIAL_SEARCH_NOTE } from "../src/core/gather-degraded.ts";
import { claimUpdate, setUpdateState } from "../src/core/telegram/store.ts";
import type { Storage } from "../src/core/storage.ts";
import { runTelegramUpdateJob } from "../src/core/telegram/job.ts";
import { issueLinkCode, redeemLinkCode, unlinkChat } from "../src/core/telegram/link.ts";
import { sendToChats } from "../src/core/telegram/notify.ts";
import { runNotifications } from "../src/core/notifications/job.ts";
import { handleHookRoute } from "../src/http/hooks.ts";
import { handleAdminTelegram } from "../src/http/admin-telegram.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { telegramConnection } from "../admin/src/lib/automation.ts";

setDefaultTimeout(60_000);

const TOKEN = "123456789:AAH-telegram-test-token_abcdefghijklmnop";
const ORIGIN = "https://brain.example.test";
const MODEL = "eu.anthropic.claude-haiku-5-5";
const KEK = randomBytes(32).toString("base64");
const CHAT_ENV = { MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5" } as const;
// The health checks that read the host disk or ask Telegram about the webhook are tested on their own.
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTOR_KEK: KEK, ...CHAT_ENV, MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_TELEGRAM_WEBHOOK: "0" };

interface Call { method: string; body: Record<string, unknown>; url: string }
function fakeTelegram(override?: (method: string, body: Record<string, unknown>) => Response | undefined | Promise<Response | undefined>) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url);
    if (!m) throw new Error("not the Telegram API");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ method: m[1]!, body, url });
    const r = await override?.(m[1]!, body);
    if (r) return r;
    if (m[1] === "getMe") return Response.json({ ok: true, result: { id: 123456789, is_bot: true, username: "brain_bot" } });
    return Response.json({ ok: true, result: true });
  };
  return { calls, fetch, sent: () => calls.filter((c) => c.method === "sendMessage") };
}

const model: SonnetFn = async () => ({
  text: JSON.stringify({ answer: "Tomatoes go in the north bed [page://notes/garden].", citations: [{ ref: "page://notes/garden", kind: "page" }], gaps: [] }),
  modelId: MODEL,
  usage: { inputTokens: 800, outputTokens: 100 },
});
const CHAT_SEAMS = { sonnetFn: model, embedFn: null, embedQuery: deterministicEmbedQuery };

function answer(over: Partial<ChatAnswer>): ChatAnswer {
  return { thread_id: "t1", message_id: 1, status: "ok", answer: "Yes.", citations: [], gaps: [], model: MODEL, cost_usd: 0, duration_ms: 1, ...over };
}

describe("Telegram reply text", () => {
  // Value: protects=the 4,096 cap with the sources line kept and no split surrogate pair;
  // fails_when=a long answer pushes the sources out, overruns Telegram's limit, or ends on half an emoji.
  it("cuts a long answer to Telegram's limit and keeps the sources line", () => {
    const long = `${"word ".repeat(2000)}😀😀`;
    const text = formatAnswer(answer({ answer: long, citations: [{ n: 1, slug: "notes/garden", title: "Garden\nplan", kind: "page" }] }), ORIGIN);
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX);
    expect(text).toContain("…\n\nSources: [1] Garden plan");
    expect(text.endsWith(`${ORIGIN}/admin#ask/t1`)).toBe(true);
    // A member's chat (kept from a Pro database) gets no link: Lite serves no member app.
    expect(formatAnswer(answer({ answer: "Short." }), ORIGIN, true)).toBe("Short.");
    expect(cutText("ab😀", 3)).toBe("ab…");
    expect(formatAnswer(answer({ answer: "Plain *not markup* <b>x</b>" }))).toBe("Plain *not markup* <b>x</b>");
  });

  // Value: protects=a fixed polite sentence for each refusal; fails_when=a budget refusal or an empty answer sends nothing or raw codes.
  it("puts refusals into short sentences", () => {
    expect(formatAnswer(answer({ status: "budget", answer: "" }))).toBe(REPLIES.budget);
    expect(formatAnswer(answer({ status: "budget", code: "budget_unset", answer: "" }))).toBe(REPLIES.budgetUnset);
    expect(formatAnswer(answer({ status: "refused", answer: "" }))).toBe(REPLIES.refused);
    expect(formatAnswer(answer({ status: "error", code: "timeout", answer: "" }))).toBe(REPLIES.timeout);
    expect(formatAnswer(answer({ status: "error", code: "search_failed", answer: "" }))).toBe("The search did not finish. Try again.");
    // Not "try tomorrow": the spending could not be counted, and tomorrow changes nothing about that.
    const unchecked = formatAnswer(answer({ status: "error", code: "spend_unchecked", answer: "" }));
    expect(unchecked).toBe(REPLIES.spendUnchecked);
    expect(unchecked).toContain("Try again in a minute");
    expect(unchecked).not.toContain("tomorrow");
    expect(unchecked).not.toContain("no model");
    expect(formatAnswer(answer({ status: "error", code: "spend_stopped", answer: "" }))).toBe(REPLIES.spendStopped);
  });

  it("keeps the line about an unfinished search when a long answer is cut", () => {
    const text = formatAnswer(answer({ answer: `${"word ".repeat(2000)}\n\n${PARTIAL_SEARCH_NOTE}`, citations: [{ n: 1, slug: "notes/garden", title: "Garden", kind: "page" }] }));
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX);
    expect(text).toContain(`…\n\n${PARTIAL_SEARCH_NOTE}\n\nSources: [1] Garden`);
  });
});

describe("Telegram card connection badge", () => {
  // Value: protects=Connected meaning Telegram confirmed it; fails_when=a failed or impossible check shows Connected.
  it("says connected only when Telegram confirms the webhook", () => {
    const bot = { configured: true, connected: true };
    const live = (state: "ok" | "missing" | "elsewhere" | "unknown") =>
      ({ state, other_host: null, pending_update_count: null, last_error_at: null, last_error_message: null, error: null, checked_at: "" });
    expect(telegramConnection(bot, live("ok"))).toBe("connected");
    expect(telegramConnection(bot, live("unknown"))).toBe("check_failed");
    expect(telegramConnection(bot, null)).toBe("check_failed");
    expect(telegramConnection(bot, live("elsewhere"))).toBe("drifted");
    expect(telegramConnection({ configured: true, connected: false }, live("ok"))).toBe("not_connected");
  });
});

describe("Telegram API client", () => {
  // Value: protects=the token staying out of every error; fails_when=a fetch exception quoting the URL, or a
  // Telegram description, surfaces in the error message.
  it("reduces failures to fixed codes that never carry the token", async () => {
    const throwing: FetchFn = async (url) => { throw new Error(`Unable to connect: ${url}`); };
    const e1 = await telegramCall(TOKEN, "getMe", {}, { fetch: throwing }).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(TelegramError);
    expect((e1 as TelegramError).code).toBe("telegram_unreachable");
    expect(String((e1 as Error).message) + String((e1 as Error).stack)).not.toContain(TOKEN.split(":")[1]!);
    const refused: FetchFn = async () => Response.json({ ok: false, error_code: 401, description: `Unauthorized ${TOKEN}` }, { status: 401 });
    expect(await telegramCall(TOKEN, "getMe", {}, { fetch: refused }).catch((e: TelegramError) => e.code)).toBe("telegram_unauthorized");
    const redirect: FetchFn = async () => new Response(null, { status: 302, headers: { location: "https://evil.example.test" } });
    expect(await telegramCall(TOKEN, "getMe", {}, { fetch: redirect }).catch((e: TelegramError) => e.code)).toBe("telegram_bad_response");
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Telegram channel ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const saved = Object.fromEntries(Object.keys(CHAT_ENV).map((k) => [k, process.env[k]]));
  let path = "";
  let secret = "";
  let nextUpdate = 1000;

  beforeAll(async () => {
    Object.assign(process.env, CHAT_ENV);
    db = await engine.open();
    const body = "The garden plan: tomatoes go in the north bed.";
    await putPage(db.storage, { slug: "notes/garden", markdown_body: body, title: "Garden plan" });
    await indexPageIntoSearch(db.storage, { slug: "notes/garden", markdown_body: body, title: "Garden plan" }, { embedFn: deterministicEmbedQuery });
  });
  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await db.close();
  });
  afterEach(() => {
    delete process.env.MEMRAIN_CHAT_USER_DAY_USD;
  });

  const admin = async (action: string, body: unknown = {}, fetch = fakeTelegram().fetch, method = "POST") => {
    const r = new Request(`${ORIGIN}/admin/api/telegram${action}`, { method, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
    const res = await handleAdminTelegram(r, new URL(r.url), { engine: db.storage.engine(), publicUrl: ORIGIN, env: ENV, fetch });
    if (!res) throw new Error(`not handled: ${action}`);
    return res;
  };
  const hook = (body: unknown, opts: { path?: string; secret?: string | null; raw?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const s = opts.secret === undefined ? secret : opts.secret;
    if (s !== null) headers["x-telegram-bot-api-secret-token"] = s;
    const url = new URL(`${ORIGIN}/hooks/telegram/${opts.path ?? path}`);
    return handleHookRoute(new Request(url.toString(), { method: "POST", headers, body: opts.raw ?? JSON.stringify(body) }), url, { storage: db.storage, allowRequest: () => true });
  };
  const message = (chatId: number, text: string, updateId = nextUpdate++) =>
    ({ update_id: updateId, message: { message_id: 1, text, chat: { id: chatId, type: "private" }, from: { id: chatId, username: `user${chatId}` } } });
  const jobs = async () => (await db.storage.engine().query<{ id: string; payload: Record<string, unknown> }>(`SELECT id, payload FROM jobs WHERE kind = 'telegram_update' ORDER BY created_at, id`)).rows;
  let ownerCheck = "";
  /** The linking a queued message on chat 500 carries. */
  const linking = async () => (await db.storage.engine().query<{ member_id: string | null; link_id: string }>(
    `SELECT member_id, link_id FROM telegram_chats WHERE chat_id = 500`)).rows[0]!;

  // Value: protects=the step-up on saving a token; fails_when=a stale admin session can replace the bot token.
  it("needs a step-up to save the token", async () => {
    const r = new Request(`${ORIGIN}/admin/api/telegram/token`, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ token: TOKEN }) });
    const res = await handleAdminApi(r, new URL(r.url), { storage: db.storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => false });
    expect(res?.status).toBe(403);
    expect((await db.storage.engine().query(`SELECT 1 FROM telegram_bot`)).rows).toEqual([]);
  });

  // Value: protects=the token sealed in the vault and setWebhook carrying a fresh path token and secret_token,
  // with only their hashes stored; fails_when=the token is stored in the clear or a credential is kept unhashed.
  it("seals the token and connects with a path token and secret, storing hashes only", async () => {
    const tg = fakeTelegram();
    expect((await admin("/token", { token: TOKEN }, tg.fetch)).status).toBe(200);
    expect(tg.calls.map((c) => c.method)).toEqual(["getMe"]);
    const res = await admin("/connect", {}, tg.fetch);
    expect(res.status).toBe(200);
    const set = tg.calls.find((c) => c.method === "setWebhook")!;
    const m = new RegExp(`^${ORIGIN}/hooks/telegram/(mtg_[\\w-]{43})$`).exec(String(set.body.url));
    expect(m).not.toBeNull();
    path = m![1]!;
    secret = String(set.body.secret_token);
    expect(secret).toMatch(/^[\w-]{43}$/);
    expect(set.body.allowed_updates).toEqual(["message", "callback_query"]);
    const row = (await db.storage.engine().query<Record<string, string>>(`SELECT * FROM telegram_bot`)).rows[0]!;
    const stored = JSON.stringify(row);
    for (const s of [TOKEN, TOKEN.split(":")[1]!, path, secret]) expect(stored).not.toContain(s);
    expect(row.path_hash).toMatch(/^[0-9a-f]{64}$/);
    const report = await (await admin("", undefined, undefined, "GET")).json() as { bot: Record<string, unknown> };
    expect(JSON.stringify(report)).not.toContain(TOKEN.split(":")[1]!);
    expect(report.bot).toMatchObject({ connected: true, bot_username: "brain_bot", enabled: false });
    expect((await admin("/settings", { enabled: true, notify: true })).status).toBe(200);
  });

  // Value: protects=the card reporting Telegram's live webhook rather than the local flag, without echoing the path
  // token, and asking Telegram at most once per cache window; fails_when=a bot taken over by another tool still
  // shows as connected, the path token leaks, or every poll calls Telegram.
  it("reports Telegram's own webhook state on the card, cached", async () => {
    let live: Record<string, unknown> = {};
    const tg = fakeTelegram((method) => method === "getWebhookInfo" ? Response.json({ ok: true, result: live }) : undefined);
    const status = async () => (await (await admin("", undefined, tg.fetch, "GET")).json()) as { webhook: Record<string, unknown> };
    const infoCalls = () => tg.calls.filter((c) => c.method === "getWebhookInfo").length;
    await admin("/settings", {});
    live = { url: `${ORIGIN}/hooks/telegram/${path}`, pending_update_count: 0 };
    const ok = await status();
    expect(ok.webhook).toMatchObject({ state: "ok", other_host: null, pending_update_count: 0 });
    expect(JSON.stringify(ok)).not.toContain(path);
    live = { url: "" };
    expect((await status()).webhook.state).toBe("ok");
    expect(infoCalls()).toBe(1);

    await admin("/settings", {});
    live = {
      url: "https://n8n.example.test/webhook/abc", pending_update_count: 3, last_error_date: 1_764_500_000,
      last_error_message: `Wrong response from https://n8n.example.test/x bot${TOKEN}`,
    };
    const moved = await status();
    expect(moved.webhook).toMatchObject({ state: "elsewhere", other_host: "n8n.example.test", pending_update_count: 3 });
    expect(String(moved.webhook.last_error_message)).toBe("Wrong response from <url> bot<token>");
    await admin("/settings", {});
    live = { url: `${ORIGIN}/hooks/telegram/mtg_${"B".repeat(43)}` };
    expect((await status()).webhook).toMatchObject({ state: "elsewhere", other_host: "brain.example.test" });
    await admin("/settings", {});
    live = { url: "" };
    expect((await status()).webhook.state).toBe("missing");
  });

  // Value: protects=a check that cannot run being reported as such, with a fixed code; fails_when=an unreadable token
  // or an unreachable Telegram leaves the webhook status empty, or Retry gets the cached answer.
  it("reports an unknown webhook state with a fixed code when the check cannot run", async () => {
    const get = async (env: NodeJS.ProcessEnv, fetch: FetchFn, query = "") => {
      const r = new Request(`${ORIGIN}/admin/api/telegram${query}`);
      return (await (await handleAdminTelegram(r, new URL(r.url), { engine: db.storage.engine(), publicUrl: ORIGIN, env, fetch }))!.json()) as { webhook: Record<string, unknown> };
    };
    await admin("/settings", {});
    const otherKey = { ...ENV, MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64") };
    expect((await get(otherKey, fakeTelegram().fetch)).webhook).toMatchObject({ state: "unknown", error: "token_unreadable" });
    const down: FetchFn = async () => { throw new Error("offline"); };
    expect((await get(ENV, down)).webhook).toMatchObject({ state: "unknown", error: "telegram_network" });
    const up = fakeTelegram((method) => method === "getWebhookInfo" ? Response.json({ ok: true, result: { url: `${ORIGIN}/hooks/telegram/${path}` } }) : undefined);
    expect((await get(ENV, up.fetch)).webhook.state).toBe("unknown");
    expect((await get(ENV, up.fetch, "?refresh=1")).webhook.state).toBe("ok");
  });

  // Value: protects=both credentials required independently; fails_when=the path alone, or the secret alone, admits an update.
  it("refuses an update missing either the path token or the secret header", async () => {
    const before = await jobs();
    expect((await hook(message(1, "/start"), { secret: null }))!.status).toBe(404);
    expect((await hook(message(1, "/start"), { secret: "wrong" }))!.status).toBe(404);
    expect((await hook(message(1, "/start"), { path: `mtg_${"A".repeat(43)}` }))!.status).toBe(404);
    expect((await hook(message(1, "/start"), { path: secret }))!.status).toBe(404);
    expect((await hook(null, { raw: "x".repeat(70 * 1024) }))!.status).toBe(413);
    expect(await jobs()).toEqual(before);
    expect((await db.storage.engine().query(`SELECT 1 FROM telegram_chats`)).rows).toEqual([]);
  });

  // Value: protects=an unknown chat getting no reply, no row and no job, and the owner's chat linked only with a
  // single-use code and answered only once the owner confirms it; fails_when=a stranger's /start files a request or
  // gets an answer, a spent code links a second chat, or a linked chat is queued before it is confirmed.
  it("says nothing to unknown chats and links the owner's chat with a one-time code", async () => {
    for (const text of ["what is in my brain?", "/start"]) expect(await (await hook(message(500, text)))!.json()).toEqual({ ok: true, accepted: false });
    expect((await db.storage.engine().query(`SELECT 1 FROM telegram_chats`)).rows).toEqual([]);
    const link = await (await admin("/link", {})).json() as { deep_link: string };
    const code = /^https:\/\/t\.me\/brain_bot\?start=(mtl_[\w-]{32})$/.exec(link.deep_link)![1]!;
    const reply = await (await hook(message(500, `/start ${code}`)))!.json() as Record<string, unknown> & { text: string };
    ownerCheck = /\b(\d{6})\b/.exec(reply.text)![1]!;
    expect(reply).toEqual({ method: "sendMessage", chat_id: 500, text: REPLIES.confirm(ownerCheck), link_preview_options: { is_disabled: true } });
    expect(await (await hook(message(501, `/start ${code}`)))!.json()).toEqual({ ok: true, accepted: false });
    expect(await (await hook(message(500, "Where do the tomatoes go?")))!.json()).toEqual({ ok: true, accepted: false });
    const rows = (await db.storage.engine().query<{ chat_id: string; state: string; label: string; member_id: string | null }>(
      `SELECT chat_id::text AS chat_id, state, label, member_id FROM telegram_chats ORDER BY chat_id`)).rows;
    expect(rows).toEqual([{ chat_id: "500", state: "unconfirmed", label: "@user500", member_id: null }]);
    expect(await jobs()).toEqual([]);
  });

  // Value: protects=confirmation gating and persistent dedupe; fails_when=a confirmed chat's message is not queued,
  // or a re-delivered update_id is queued twice.
  it("queues an approved chat's message once per update_id", async () => {
    expect((await admin("/chats/confirm", { chat_id: "999" })).status).toBe(404);
    expect((await admin("/chats/confirm", { chat_id: "500", check: ownerCheck })).status).toBe(200);
    const update = message(500, "Where do the tomatoes go?");
    expect(await (await hook(update))!.json()).toMatchObject({ accepted: true });
    expect(await (await hook(update))!.json()).toMatchObject({ accepted: false, duplicate: true });
    const queued = await jobs();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.id).toBe(`telegram:update:${update.update_id}`);
    expect(queued[0]!.payload).toEqual({ update_id: update.update_id, chat_id: "500", member_id: null, link_id: (await linking()).link_id, text: "Where do the tomatoes go?" });
  });

  // Value: protects=an update Telegram re-delivers after a failure mid-intake being taken again;
  // fails_when=the dedupe row outlives a failed intake and the retry is dropped as a duplicate.
  it("forgets an update whose intake failed, so Telegram's retry is taken", async () => {
    const real = db.storage.engine();
    const broken = new Proxy(real, {
      get(t, k) {
        const v = Reflect.get(t, k, t) as unknown;
        if (k !== "query" || typeof v !== "function") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        return (sql: string, params?: unknown[]) => sql.includes("FROM telegram_chats WHERE chat_id") ? Promise.reject(new Error("db down")) : (v as (s: string, p?: unknown[]) => unknown).call(t, sql, params);
      },
    });
    const flaky = new Proxy(db.storage, { get: (t, k) => k === "engine" ? () => broken : Reflect.get(t, k, t) as unknown }) as Storage;
    const update = message(500, "Second question");
    const url = new URL(`${ORIGIN}/hooks/telegram/${path}`);
    const first = await handleHookRoute(new Request(url.toString(), { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) }), url, { storage: flaky, allowRequest: () => true });
    expect(first!.status).toBe(500);
    expect(await (await hook(update))!.json()).toMatchObject({ accepted: true });
  });

  // Value: protects=a message somebody sent, when the server stops while taking it in; fails_when=its id is saved without
  // its job, so Telegram's retry is dropped as a duplicate and nobody ever answers; why_new=the case above has an
  // intake that fails and cleans up, a stopped one cannot; seam=none
  it("a message whose intake the server stopped in is queued by Telegram's retry, once", async () => {
    const real = db.storage.engine();
    const intake = (storage: Storage, update: unknown) => {
      const url = new URL(`${ORIGIN}/hooks/telegram/${path}`);
      return handleHookRoute(new Request(url.toString(), { method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update) }), url, { storage, allowRequest: () => true });
    };
    const queued = async (id: number) => (await real.query<{ state: string; jobs: number }>(
      `SELECT state, (SELECT count(*)::int FROM jobs WHERE id = 'telegram:update:' || u.update_id) AS jobs FROM telegram_updates u WHERE update_id = $1`, [id])).rows;
    for (let stop = 1, stopped = true; stopped; stop++) {
      let steps = 0;
      stopped = false;
      const dead = () => { stopped ||= steps >= stop; return stopped; };
      const dying = new Proxy(real, {
        get(t, k) {
          const v = Reflect.get(t, k, t) as unknown;
          if (typeof v !== "function") return v;
          if (k !== "query" && k !== "transaction") return (v as (...a: unknown[]) => unknown).bind(t);
          return async (...a: unknown[]) => {
            if (String(a[0]).includes("last_update_at")) return { rows: [] };
            if (dead()) throw new Error("server stopped");
            const r = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a);
            steps++;
            return r;
          };
        },
      });
      const update = message(500, `/note Apartment keys ${stop}`);
      const first = await intake(new Proxy(db.storage, { get: (t, k) => k === "engine" ? () => dying : Reflect.get(t, k, t) as unknown }) as Storage, update);
      expect(first!.status).toBe(stopped ? 500 : 200);
      expect((await hook(update))!.status).toBe(200);
      expect({ stop, rows: await queued(update.update_id) }).toEqual({ stop, rows: [{ state: "queued", jobs: 1 }] });
    }
    // Two deliveries at once.
    const twice = message(500, "/note Twice");
    const both = await Promise.all([hook(twice), hook(twice)].map(async (r) => (await (await r)!.json() as { accepted: boolean }).accepted));
    expect(both.sort()).toEqual([false, true]);
    expect(await queued(twice.update_id)).toEqual([{ state: "queued", jobs: 1 }]);
    // Left behind by a version that saved the id first.
    const left = message(500, "/note Left behind");
    await claimUpdate(real, left.update_id);
    expect(await (await hook(left))!.json()).toMatchObject({ accepted: true });
    expect(await (await hook(left))!.json()).toMatchObject({ accepted: false, duplicate: true });
    expect(await queued(left.update_id)).toEqual([{ state: "queued", jobs: 1 }]);
    // A link code is used once: its update is never taken again.
    const code = message(500, "/start abcdefgh");
    await claimUpdate(real, code.update_id);
    expect(await (await hook(code))!.json()).toMatchObject({ accepted: false, duplicate: true });
  });

  // Value: protects=the answer coming from the chat engine with sources, sent as plain text, once;
  // fails_when=the reply lacks the answer or sources, uses a parse mode, or a revived job answers again.
  it("answers through the chat engine as plain text with sources", async () => {
    const tg = fakeTelegram();
    const payload = (await jobs())[0]!.payload;
    const r = await runTelegramUpdateJob(db.storage, payload, { env: ENV, fetch: tg.fetch, publicUrl: ORIGIN, chat: CHAT_SEAMS });
    expect(r).toMatchObject({ outcome: "answered" });
    const sent = tg.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.chat_id).toBe("500");
    expect(sent[0]!.body.parse_mode).toBeUndefined();
    const text = String(sent[0]!.body.text);
    expect(text.split("\n")[0]).toBe("Tomatoes go in the north bed [1].");
    expect(text).toContain("Sources: [1] Garden plan");
    const again = await runTelegramUpdateJob(db.storage, payload, { env: ENV, fetch: tg.fetch, chat: CHAT_SEAMS });
    expect(again).toMatchObject({ skipped: "answered" });
    expect(tg.sent()).toHaveLength(1);
    const thread = await db.storage.engine().query<{ thread_id: string | null }>(`SELECT thread_id FROM telegram_chats WHERE chat_id = 500`);
    expect(thread.rows[0]!.thread_id).not.toBeNull();
  });

  // Value: protects=one paid turn per update; fails_when=a job revived after a crash mid-turn runs the model again.
  it("does not run a second turn for an update a crashed run already started", async () => {
    await setUpdateState(db.storage.engine(), 77_003, "answering");
    const tg = fakeTelegram();
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    const r = await runTelegramUpdateJob(db.storage, { ...(await linking()), update_id: 77_003, chat_id: "500", text: "Again?" }, { env: ENV, fetch: tg.fetch, chat: { ...CHAT_SEAMS, sonnetFn: counting } });
    expect(r).toMatchObject({ outcome: "answered" });
    expect(calls).toBe(0);
    expect(tg.sent().map((c) => c.body.text)).toEqual([REPLIES.error]);
  });

  // Value: protects=the chat engine's daily cap applying to Telegram; fails_when=a capped owner still gets a paid answer.
  it("replies politely when the spend cap refuses the answer", async () => {
    process.env.MEMRAIN_CHAT_USER_DAY_USD = "0";
    const tg = fakeTelegram();
    let calls = 0;
    const counting: SonnetFn = async (c) => { calls++; return model(c); };
    const r = await runTelegramUpdateJob(db.storage, { ...(await linking()), update_id: 77_001, chat_id: "500", text: "And the beans?" },
      { env: { ...ENV, MEMRAIN_CHAT_USER_DAY_USD: "0" }, fetch: tg.fetch, chat: { ...CHAT_SEAMS, sonnetFn: counting } });
    expect(r).toMatchObject({ outcome: "answered" });
    expect(calls).toBe(0);
    // A limit of zero is not used up by midnight, so the reply does not promise tomorrow.
    expect(tg.sent().map((c) => c.body.text)).toEqual([REPLIES.spendStopped]);
  });

  // Value: protects=the bot token staying out of every log and stored error when Telegram is unreachable;
  // fails_when=a fetch exception quoting the request URL is logged or saved.
  it("keeps the token out of logs and stored errors when the reply fails", async () => {
    const lines: string[] = [];
    const spies = (["error", "warn", "log", "info"] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); }));
    try {
      const failing: FetchFn = async (url) => { throw new Error(`connect ECONNREFUSED ${url}`); };
      const err = await runTelegramUpdateJob(db.storage, { ...(await linking()), update_id: 77_002, chat_id: "500", text: "/start" },
        { env: ENV, fetch: failing, sendRetryDelaysMs: [1, 1] }).catch((e: unknown) => e);
      expect(String(err)).toContain("telegram_unreachable");
      const hookErr = await hook(message(500, "x"), {});
      expect(hookErr!.status).toBe(200);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    const secretPart = TOKEN.split(":")[1]!;
    expect(lines.some((l) => l.includes("telegram_unreachable"))).toBe(true);
    for (const l of lines) {
      expect(l).not.toContain(secretPart);
      expect(l).not.toContain(path);
    }
    const stored = await db.storage.engine().query(`SELECT last_error FROM telegram_bot`);
    expect(JSON.stringify(stored.rows)).toBe(JSON.stringify([{ last_error: "telegram_unreachable" }]));
    expect((await db.storage.engine().query<{ state: string }>(`SELECT state FROM telegram_updates WHERE update_id = 77002`)).rows[0]!.state).toBe("failed");
  });

  // Value: protects=a chat revoked while its answer is written getting nothing; fails_when=approval is checked
  // only before the turn and brain content still reaches a revoked chat.
  it("sends nothing to a chat revoked while its answer was being written", async () => {
    const e = db.storage.engine();
    const tg = fakeTelegram();
    const revoking: SonnetFn = async (c) => {
      await e.query(`DELETE FROM telegram_chats WHERE chat_id = 500`);
      return model(c);
    };
    const r = await runTelegramUpdateJob(db.storage, { ...(await linking()), update_id: 77_004, chat_id: "500", text: "Where do the tomatoes go?" },
      { env: ENV, fetch: tg.fetch, chat: { ...CHAT_SEAMS, sonnetFn: revoking } });
    expect(r).toMatchObject({ skipped: "revoked_before_reply" });
    expect(tg.sent()).toEqual([]);
    expect((await e.query<{ state: string }>(`SELECT state FROM telegram_updates WHERE update_id = 77004`)).rows[0]!.state).toBe("dropped");
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES (500, 'approved', '@user500', now(), 'l500')`);
  });

  // Value: protects=a chat revoked during a reply's retry wait getting nothing; fails_when=the retry sends without
  // checking the approval again.
  it("stops retrying a reply once the chat is revoked after a failed attempt", async () => {
    const e = db.storage.engine();
    let attempts = 0;
    let failed!: () => void;
    const firstFailure = new Promise<void>((r) => (failed = r));
    const fetch: FetchFn = async (url) => {
      if (!url.endsWith("/sendMessage")) return Response.json({ ok: true, result: true });
      attempts++;
      failed();
      return Response.json({ ok: false, error_code: 502 }, { status: 502 });
    };
    const job = runTelegramUpdateJob(db.storage, { ...(await linking()), update_id: 77_005, chat_id: "500", text: "/start" }, { env: ENV, fetch, sendRetryDelaysMs: [300, 300] });
    await firstFailure;
    // Unlinked from outside the send: it waits for the failed attempt, then lands in the retry wait.
    expect(await unlinkChat(e, null, "500")).toBe(true);
    expect(await job).toMatchObject({ skipped: "revoked_before_reply" });
    expect(attempts).toBe(1);
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES (500, 'approved', '@user500', now(), 'l500')`);
  });

  // Value: protects=Telegram delivery having its own state and retries apart from the webhook;
  // fails_when=a Telegram failure marks the webhook, the webhook's success marks Telegram delivered, or no retry follows.
  it("delivers notifications with retries on a state separate from the webhook", async () => {
    const e = db.storage.engine();
    await registerSource(e, { id: "acme", kind: "other", pathPrefix: "acme/" });
    const account = "44444444-4444-4444-8444-44444444444b";
    await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'acme', 'test', 'admin:operator', 'o@example.test')`, [account]);
    await openNotice(e, account, "needs_reconnect", "expired");
    const env = { ...ENV, MEMRAIN_NOTIFY_WEBHOOK_URL: "https://hooks.example.test/memrain", MEMRAIN_NOTIFY_WEBHOOK_SECRET: "x".repeat(40), MEMRAIN_PUBLIC_URL: ORIGIN };
    let telegramUp = false;
    const texts: string[] = [];
    const fetch: FetchFn = async (url, init) => {
      if (url.startsWith("https://hooks.example.test/")) return new Response(null, { status: 204 });
      texts.push(String((JSON.parse(String(init.body)) as { text: string }).text));
      // Rate limited for longer than a send waits: not sent, so the drain tries again later.
      return telegramUp ? Response.json({ ok: true, result: {} }) : Response.json({ ok: false, error_code: 429, parameters: { retry_after: 120 } }, { status: 429 });
    };
    const t0 = new Date("2026-11-29T12:00:00Z");
    const first = await runNotifications(e, { env, fetch, now: t0 });
    expect(first.delivery).toMatchObject({ delivered: 1 });
    expect(first.telegram).toMatchObject({ retried: 1, delivered: 0 });
    const row = async () => {
      const r = await e.query<{ type: string; state: string; attempts: number; error: string | null }>(
        `SELECT c.type, d.state, d.attempts, d.error FROM notification_deliveries d
           JOIN notification_channels c ON c.id = d.channel_id JOIN notifications n ON n.id = d.notification_id
          WHERE n.ref = $1 AND d.event = 'alert'`, [account]);
      const by = Object.fromEntries(r.rows.map((x) => [x.type, x]));
      return { webhook_state: by.webhook?.state, telegram_state: by.telegram?.state, telegram_attempts: by.telegram?.attempts, telegram_error: by.telegram?.error };
    };
    expect(await row()).toEqual({ webhook_state: "delivered", telegram_state: "pending", telegram_attempts: 1, telegram_error: "telegram_rate_limited" });
    telegramUp = true;
    const early = await runNotifications(e, { env, fetch, now: new Date(t0.getTime() + 60_000) });
    expect(early.telegram).toMatchObject({ delivered: 0, retried: 0 });
    const later = await runNotifications(e, { env, fetch, now: new Date(t0.getTime() + 5 * 60_000 + 1) });
    expect(later.telegram).toMatchObject({ delivered: 1 });
    expect(await row()).toMatchObject({ webhook_state: "delivered", telegram_state: "delivered", telegram_attempts: 2 });
    expect(texts.at(-1)).toMatch(new RegExp(`^Memrain: A connector needs to be reconnected\\.\\n${ORIGIN}/admin#notifications/\\d+$`));
    expect(texts.join("\n")).not.toContain("expired");
  });

  // Value: protects=a chat revoked during a notification drain getting nothing more; fails_when=the drain sends to
  // the approved list it loaded at the start.
  it("skips a chat revoked between loading the recipients and sending", async () => {
    const e = db.storage.engine();
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES (600, 'approved', '@user600', now(), 'l600')`);
    const account = "44444444-4444-4444-8444-44444444444c";
    await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'acme', 'test', 'admin:operator', 'p@example.test')`, [account]);
    await openNotice(e, account, "needs_reconnect", "expired");
    const to: string[] = [];
    const fetch: FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { chat_id: string };
      to.push(body.chat_id);
      // Revoked while the drain is under way, after its recipients were loaded.
      await e.query(`DELETE FROM telegram_chats WHERE chat_id = 600`);
      return Response.json({ ok: true, result: {} });
    };
    const run = await runNotifications(e, { env: { ...ENV, MEMRAIN_PUBLIC_URL: ORIGIN }, fetch, now: new Date("2026-11-30T12:00:00Z") });
    expect(run.telegram).toMatchObject({ delivered: 1 });
    expect(to).toEqual(["500"]);
  });

  // Value: protects=a notification going only to a chat the owner still holds, with no transaction held while
  // Telegram answers; fails_when=an unlink and a relink landing during the send leave the new holding open to the
  // owner's notification, or a slow Telegram blocks every other write in the brain.
  it("leases the notification send: a relink waits for it, other writes do not", async () => {
    const e = db.storage.engine();
    // The failed replies above left leases of unknown outcome on this chat; they would hold a relink for ten minutes.
    await e.query(`DELETE FROM telegram_send_leases WHERE chat_id = 500`);
    let entered!: () => void;
    const inSend = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch: FetchFn = async () => {
      entered();
      await gate;
      return Response.json({ ok: true, result: {} });
    };
    const sending = sendToChats(e, { token: TOKEN, chatIds: ["500"] }, "Memrain: test", { fetch, env: ENV });
    await inSend;
    const write = e.transaction((tx) => tx.query(`UPDATE telegram_bot SET last_error = NULL WHERE id = 1`));
    expect(await Promise.race([write.then(() => "written"), Bun.sleep(1000).then(() => "blocked")])).toBe("written");
    expect(await unlinkChat(e, null, "500")).toBe(true);
    const { code } = await issueLinkCode(e, null);
    expect(await redeemLinkCode(e, code, "500", "@user500")).toEqual({ outcome: "busy" });
    release();
    expect(await sending).toBeNull();
    expect(await redeemLinkCode(e, code, "500", "@user500")).toMatchObject({ outcome: "unconfirmed" });
    await e.query(`DELETE FROM telegram_chats WHERE chat_id = 500`);
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES (500, 'approved', '@user500', now(), 'l500b')`);
  });

  // Value: protects=a notification Telegram may have taken being sent at most twice to a chat; fails_when=a timeout
  // is retried without bound, or reported so the drain sends the whole notification again.
  it("retries a notification of unknown outcome once and records it", async () => {
    const e = db.storage.engine();
    let attempts = 0;
    const fetch: FetchFn = async () => {
      attempts++;
      throw new DOMException("timed out", "TimeoutError");
    };
    expect(await sendToChats(e, { token: TOKEN, chatIds: ["500"] }, "Memrain: test", { fetch, env: ENV })).toBeNull();
    expect(attempts).toBe(2);
    expect((await e.query(`SELECT last_error FROM telegram_bot`)).rows).toEqual([{ last_error: "telegram_timeout" }]);
    await e.query(`DELETE FROM telegram_send_leases WHERE chat_id = 500`);
    await e.query(`UPDATE telegram_bot SET last_error = NULL`);
  });

  // Value: protects=disconnect calling deleteWebhook and the hook refusing at once; fails_when=old credentials keep working.
  it("disconnects with deleteWebhook and refuses updates afterwards", async () => {
    const tg = fakeTelegram();
    expect((await admin("/disconnect", {}, tg.fetch)).status).toBe(200);
    expect(tg.calls.map((c) => c.method)).toEqual(["deleteWebhook"]);
    expect((await hook(message(500, "still there?")))!.status).toBe(404);
  });

  // Value: protects=no webhook left pointing at credentials Memrain never stored; fails_when=a store failure after
  // setWebhook leaves Telegram delivering to a path that can never be checked, with no word to the admin.
  it("takes the webhook back when the connection cannot be stored", async () => {
    const real = db.storage.engine();
    // The store's write fails, also inside the webhook lock's transaction.
    const breakWrites = (engine: Engine): Engine => new Proxy(engine, {
      get(t, k) {
        const v = Reflect.get(t, k, t) as unknown;
        if (k === "transaction") return <T>(fn: (tx: Engine) => Promise<T>) => t.transaction((tx) => fn(breakWrites(tx)));
        if (k !== "query" || typeof v !== "function") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        return (sql: string, params?: unknown[]) => sql.includes("SET path_hash = $1") ? Promise.reject(new Error("db down")) : (v as (s: string, p?: unknown[]) => unknown).call(t, sql, params);
      },
    });
    const broken = breakWrites(real);
    const tg = fakeTelegram();
    const lines: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    let res: Response;
    try {
      const r = new Request(`${ORIGIN}/admin/api/telegram/connect`, { method: "POST", body: "{}" });
      res = (await handleAdminTelegram(r, new URL(r.url), { engine: broken, publicUrl: ORIGIN, env: ENV, fetch: tg.fetch }))!;
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: "connection_incomplete" });
    expect(tg.calls.map((c) => c.method)).toEqual(["setWebhook", "deleteWebhook"]);
    expect((await real.query<{ connected_at: string | null }>(`SELECT connected_at FROM telegram_bot`)).rows[0]!.connected_at).toBeNull();
    expect(lines.join("\n")).not.toContain(TOKEN.split(":")[1]!);
  });

  // Value: protects=approvals belonging to one bot; fails_when=a token for another bot inherits the old bot's approved chats.
  it("clears approved chats when the token is for another bot", async () => {
    const e = db.storage.engine();
    expect((await admin("/token", { token: TOKEN })).status).toBe(200);
    expect((await e.query(`SELECT 1 FROM telegram_chats WHERE state = 'approved'`)).rows).toHaveLength(1);
    expect((await admin("/token", { token: "987654321:BBH-another-bot-token_abcdefghijklmnop" })).status).toBe(200);
    expect((await e.query(`SELECT 1 FROM telegram_chats`)).rows).toEqual([]);
  });

  // Value: protects=migration 205 reverting cleanly and reapplying once; fails_when=the down file leaves a table or column behind.
  it("migration 205 reverts and reapplies", async () => {
    const e = db.storage.engine();
    await revertLaterThan(e, 204);
    await expect(e.query(`SELECT 1 FROM telegram_bot`)).rejects.toThrow();
    await expect(e.query(`SELECT telegram_state FROM notifications`)).rejects.toThrow();
    expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(205));
    expect((await runMigrations(e)).applied).toEqual([]);
    expect((await e.query(`SELECT 1 FROM telegram_chats`)).rows).toEqual([]);
  });
});
