/**
 * Admin routes for the Telegram channel (core/telegram/*):
 *
 *   GET  /admin/api/telegram                  the bot's state, the first page of chats and who holds them, and what is missing
 *   GET  /admin/api/telegram/chats            ?cursor= the next page of chats, with the total
 *   POST /admin/api/telegram/token            {token} checked with getMe, sealed in the vault
 *   POST /admin/api/telegram/settings         {enabled?, notify?}
 *   POST /admin/api/telegram/connect          setWebhook with a new path token and secret_token
 *   POST /admin/api/telegram/disconnect       deleteWebhook; the hook refuses updates at once
 *   POST /admin/api/telegram/forget           disconnect and delete the stored token
 *   POST /admin/api/telegram/link             a one-time t.me link that ties a chat to the owner
 *   POST /admin/api/telegram/chats/confirm    {chat_id, check} one of the owner's own unconfirmed chats; a chat
 *                                             held back by migration 209 has no check number and needs none
 *   POST /admin/api/telegram/chats/reject     {chat_id} remove one of the owner's own unconfirmed chats
 *   POST /admin/api/telegram/chats/unlink     {chat_id} or {link_id} revoke any chat, whoever holds it
 *   POST /admin/api/telegram/test             one test notification to each of the owner's confirmed chats
 *
 * Dispatched from handleAdminApi after its gates (admin session, same-origin
 * on writes, post-enroll cooldown). Saving a token, connecting, linking and
 * confirming the owner's chat also need a fresh
 * passkey step-up (STEP_UP_PATTERNS). The admin never confirms a member's
 * chat: a confirmed chat answers as its holder. Unless the owner reads
 * members' data (access.owner_reads_members), a member's chat is listed with
 * its holder, state and link id only. The token is never returned, and errors
 * carry fixed codes only.
 */
import type { Engine } from "../core/engine/interface.ts";
import type { FetchFn } from "../core/connectors/client.ts";
import { loadKek } from "../core/connectors/vault.ts";
import { BOT_TOKEN_RE, telegramCall, TelegramError } from "../core/telegram/api.ts";
import { sendToChats } from "../core/telegram/notify.ts";
import { ALLOWED_UPDATES, clearWebhookHealth, withWebhookLock, unknownWebhookHealth, webhookHealth, type WebhookHealth } from "../core/telegram/webhook-health.ts";
import {
  approvedChatIds,
  botStatus,
  CHAT_ID_RE,
  forgetBot,
  listChats,
  loadBotToken,
  markConnected,
  markDisconnected,
  newHookSecrets,
  recordBotError,
  removeChat,
  saveBotToken,
  setBotSwitches,
  TelegramStateError,
} from "../core/telegram/store.ts";
import { confirmChat, deepLink, issueLinkCode, linkMark, rejectChat, TelegramLinkError, usedLinks } from "../core/telegram/link.ts";
import { ownerReadsMembersOn } from "../core/member-isolation.ts";
import { HOOKS_PREFIX } from "./hooks.ts";
import { readBodyWithCap } from "./body_limit.ts";

const MAX_BODY = 4 * 1024;
const PREFIX = "/admin/api/telegram";

export interface AdminTelegramDeps {
  engine: Engine;
  publicUrl: string | undefined;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const STATE_ERRORS: Record<TelegramStateError["code"], { status: number; message: string }> = {
  vault_unavailable: { status: 409, message: "The connector key is not set, so the bot token cannot be stored. Set MEMRAIN_CONNECTOR_KEK first." },
  no_token: { status: 409, message: "Save the bot token first." },
  token_unreadable: { status: 409, message: "The stored token cannot be opened with the current connector key. Save the token again." },
  unknown_chat: { status: 404, message: "No such chat request, or it has expired." },
  not_connected: { status: 409, message: "Connect the bot first." },
};

const TELEGRAM_MESSAGES: Partial<Record<TelegramError["code"], string>> = {
  telegram_unauthorized: "Telegram refused the bot token.",
  telegram_not_found: "Telegram refused the bot token.",
  telegram_bad_request: "Telegram refused the request.",
  telegram_rate_limited: "Telegram is rate limiting the bot; try again in a minute.",
};

function telegramFailure(e: TelegramError): Response {
  return json({ error: e.code, message: TELEGRAM_MESSAGES[e.code] ?? "Telegram could not be reached." }, 502);
}

/** The public origin the webhook can be set on, or null when the server has none. */
function webhookBase(publicUrl: string | undefined): string | null {
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[^/\s]+$/i.test(base) ? base : null;
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return null;
  const text = new TextDecoder().decode(read.buf);
  if (text.trim() === "") return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function chatIdOf(body: Record<string, unknown>): string | null {
  const v = body.chat_id;
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : "";
  return CHAT_ID_RE.test(s) ? s : null;
}

/**
 * Telegram's own view of the webhook; null with no token. A token that does
 * not open (no key, another key) is an `unknown` status with its code, never
 * an absent one the card could read as healthy.
 */
async function liveWebhook(d: AdminTelegramDeps, configured: boolean): Promise<WebhookHealth | null> {
  if (!configured) return null;
  let token: string;
  try {
    token = await loadBotToken(d.engine, d.env ?? process.env);
  } catch (e) {
    if (e instanceof TelegramStateError) return unknownWebhookHealth(e.code);
    throw e;
  }
  return webhookHealth(d.engine, token, { base: webhookBase(d.publicUrl), hookPrefix: `${HOOKS_PREFIX}telegram/`, ...(d.fetch ? { fetch: d.fetch } : {}) });
}

/** One page of chats; a member's only by holder, state and link id unless the owner reads members' data. */
async function chatsView(engine: Engine, cursor: string | null = null): Promise<{ chats: unknown[]; total: number; next_cursor: string | null }> {
  const page = await listChats(engine, { cursor });
  if (await ownerReadsMembersOn(engine)) return page;
  return {
    ...page,
    chats: page.chats.map((c) => c.member_id === null ? c : { member_id: c.member_id, member_name: c.member_name, state: c.state, link_id: c.link_id }),
  };
}

/** The first page of chats as the card's fields. */
async function chatsFields(engine: Engine): Promise<{ chats: unknown[]; chats_total: number; chats_next_cursor: string | null }> {
  const page = await chatsView(engine);
  return { chats: page.chats, chats_total: page.total, chats_next_cursor: page.next_cursor };
}

async function report(d: AdminTelegramDeps): Promise<Response> {
  const kek = loadKek(d.env ?? process.env);
  const bot = await botStatus(d.engine);
  return json({
    bot,
    webhook: await liveWebhook(d, bot.configured),
    ...(await chatsFields(d.engine)),
    used_links: await usedLinks(d.engine, null),
    vault: { ready: kek.kek !== null, reason: kek.kek === null ? kek.reason : null },
    public_url: webhookBase(d.publicUrl) !== null,
  });
}

export async function handleAdminTelegram(req: Request, url: URL, d: AdminTelegramDeps): Promise<Response | null> {
  const p = url.pathname;
  if (p !== PREFIX && !p.startsWith(`${PREFIX}/`)) return null;
  const env = d.env ?? process.env;
  const call = { ...(d.fetch ? { fetch: d.fetch } : {}) };
  try {
    if (p === PREFIX && req.method === "GET") {
      // Retry on the card: ask Telegram again instead of the cached answer.
      if (url.searchParams.get("refresh") === "1") clearWebhookHealth(d.engine);
      return await report(d);
    }
    if (p === `${PREFIX}/chats` && req.method === "GET") return json(await chatsView(d.engine, url.searchParams.get("cursor")));
    if (req.method !== "POST") return null;
    const body = await readJson(req);
    if (body === null) return json({ error: "invalid JSON body" }, 400);
    // Every write below can change what Telegram points at; the next status read asks again.
    clearWebhookHealth(d.engine);
    try {
      switch (p.slice(PREFIX.length)) {
        case "/token": {
          const token = typeof body.token === "string" ? body.token.trim() : "";
          if (!BOT_TOKEN_RE.test(token)) return json({ error: "invalid_token", message: "That does not look like a BotFather token." }, 400);
          if (loadKek(env).kek === null) throw new TelegramStateError("vault_unavailable");
          const me = await telegramCall<{ username?: unknown }>(token, "getMe", {}, call);
          const username = typeof me?.username === "string" && /^\w{1,64}$/.test(me.username) ? me.username : null;
          await saveBotToken(d.engine, token, username, env);
          return json({ ok: true, bot: await botStatus(d.engine) });
        }
        case "/settings": {
          const s: { enabled?: boolean; notify?: boolean } = {};
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== "boolean") return json({ error: "enabled must be a boolean" }, 400);
            s.enabled = body.enabled;
          }
          if (body.notify !== undefined) {
            if (typeof body.notify !== "boolean") return json({ error: "notify must be a boolean" }, 400);
            s.notify = body.notify;
          }
          if (!(await setBotSwitches(d.engine, s))) throw new TelegramStateError("no_token");
          return json({ ok: true, bot: await botStatus(d.engine) });
        }
        case "/connect": {
          const base = webhookBase(d.publicUrl);
          if (!base) return json({ error: "public_url_required", message: "Set MEMRAIN_PUBLIC_URL to Memrain's https address first." }, 409);
          const token = await loadBotToken(d.engine, env);
          const h = newHookSecrets();
          let pointed = false;
          try {
            // Under the lock the digest's webhook upgrade takes, so the two never swap credentials under each other.
            await withWebhookLock(d.engine, async (tx) => {
              // Telegram keeps one webhook per bot: this replaces whatever it pointed at before.
              await telegramCall(token, "setWebhook", {
                url: `${base}${HOOKS_PREFIX}telegram/${h.pathToken}`,
                secret_token: h.secretToken,
                allowed_updates: [...ALLOWED_UPDATES],
                max_connections: 5,
              }, call);
              pointed = true;
              await markConnected(tx, h.pathHash, h.secretHash);
            });
          } catch (e) {
            if (!pointed) throw e;
            // Telegram now points at credentials never stored: take the webhook
            // back and clear the local connection, both best effort.
            console.error(`[admin-api] telegram connect: ${e instanceof Error ? e.name : "error"}`);
            await telegramCall(token, "deleteWebhook", { drop_pending_updates: false }, call).catch(() => {});
            await markDisconnected(d.engine).catch(() => {});
            return json({ error: "connection_incomplete", message: "Connection incomplete. Connect again." }, 500);
          }
          return json({ ok: true, bot: await botStatus(d.engine) });
        }
        case "/disconnect":
        case "/forget": {
          let warning: string | null = null;
          const status = await botStatus(d.engine);
          if (!status.configured) throw new TelegramStateError("no_token");
          try {
            await telegramCall(await loadBotToken(d.engine, env), "deleteWebhook", { drop_pending_updates: false }, call);
          } catch (e) {
            // Refused here or unreachable: the hook stops taking updates either way.
            warning = e instanceof TelegramError || e instanceof TelegramStateError ? e.code : "telegram_failed";
          }
          if (p.endsWith("/forget")) {
            await forgetBot(d.engine);
          } else {
            await markDisconnected(d.engine);
            await recordBotError(d.engine, warning);
          }
          return json({ ok: true, warning, bot: await botStatus(d.engine) });
        }
        case "/link": {
          const bot = await botStatus(d.engine);
          if (!bot.enabled || !bot.connected || bot.bot_username === null) {
            return json({ error: "bot_not_connected", message: "Connect the bot and switch it on first." }, 409);
          }
          try {
            const { code, expiresAt } = await issueLinkCode(d.engine, null);
            return json({ deep_link: deepLink(bot.bot_username, code), mark: linkMark(code), expires_at: expiresAt });
          } catch (e) {
            if (e instanceof TelegramLinkError) return json({ error: e.code, message: "Too many links this hour; try again later." }, 429);
            throw e;
          }
        }
        case "/chats/confirm":
        case "/chats/reject":
        case "/chats/unlink": {
          const chatId = chatIdOf(body);
          const linkId = typeof body.link_id === "string" && /^[\w-]{1,64}$/.test(body.link_id) ? body.link_id : null;
          if (p.endsWith("/unlink") && !chatId && linkId) {
            await removeChat(d.engine, { linkId });
            return json({ ok: true, ...(await chatsFields(d.engine)) });
          }
          if (!chatId) return json({ error: "chat_id is required" }, 400);
          if (p.endsWith("/confirm")) {
            const check = typeof body.check === "string" ? body.check.trim() : null;
            const confirmed = await confirmChat(d.engine, null, chatId, check);
            if (confirmed === "chat_taken") return json({ error: "chat_taken", message: "This chat belongs to a member; only they can confirm it." }, 409);
            if (confirmed === "check_required") return json({ error: "check_required", message: "Type the number the bot sent to the chat." }, 400);
            if (confirmed === "wrong_check") return json({ error: "wrong_check", message: "That is not the number the bot sent. After five wrong numbers the chat is removed." }, 409);
            if (confirmed === "busy") return json({ error: "chat_busy", message: "A reply to that chat is still being sent. Try again in a few seconds." }, 409);
            if (confirmed !== "approved") throw new TelegramStateError("unknown_chat");
          } else if (p.endsWith("/reject")) {
            if (!(await rejectChat(d.engine, null, chatId))) throw new TelegramStateError("unknown_chat");
          } else {
            await removeChat(d.engine, { chatId });
          }
          return json({ ok: true, ...(await chatsFields(d.engine)) });
        }
        case "/test": {
          const status = await botStatus(d.engine);
          if (!status.connected) throw new TelegramStateError("not_connected");
          const chatIds = await approvedChatIds(d.engine);
          if (chatIds.length === 0) return json({ error: "no_chats", message: "Link and confirm your own chat first." }, 409);
          const base = webhookBase(d.publicUrl);
          const text = `Memrain: this is a test notification.${base ? `\n${base}/admin#notifications` : ""}`;
          const error = await sendToChats(d.engine, { token: await loadBotToken(d.engine, env), chatIds }, text, { env, ...(d.fetch ? { fetch: d.fetch } : {}) });
          if (error !== null) {
            await recordBotError(d.engine, error);
            return json({ error, message: TELEGRAM_MESSAGES[error as TelegramError["code"]] ?? "Telegram did not take the message." }, 502);
          }
          return json({ ok: true, sent: chatIds.length });
        }
        default:
          return null;
      }
    } catch (e) {
      if (e instanceof TelegramStateError) return json({ error: e.code, message: STATE_ERRORS[e.code].message }, STATE_ERRORS[e.code].status);
      if (e instanceof TelegramError) return telegramFailure(e);
      throw e;
    } finally {
      // Again once done, so a status read during the write does not keep a stale answer.
      clearWebhookHealth(d.engine);
    }
  } catch (e) {
    // The name only: a message could carry a request URL, and Telegram's carry the token.
    console.error(`[admin-api] telegram: ${e instanceof Error ? e.name : "error"}`);
    return json({ error: "Internal error" }, 500);
  }
}
