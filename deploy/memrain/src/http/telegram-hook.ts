/**
 * POST /hooks/telegram/<path-token> — updates from the Telegram Bot API
 * (core/telegram/*), reached through http/hooks.ts after its per-client limit.
 *
 * In order, before a byte of the body is read: the path token and the
 * X-Telegram-Bot-Api-Secret-Token header, each hashed and compared in constant
 * time on its own (either wrong, or no bot connected, is the same 404). Then
 * the body, capped at 64 KiB as it streams.
 *
 * Only `message.text` from a private chat is read. A re-delivered update id
 * (telegram_updates) is answered 200 and dropped before any limit is
 * charged. Then the chat's own limit (core/telegram/inbound.ts): over it the
 * update is dropped with a 200, never a 429 Telegram would retry, and a
 * confirmed chat is told once an hour. Only an update the bot acts on (a
 * `/start <code>`, a confirmed chat's message) has its id taken; a stranger's
 * message writes nothing.
 * `/start <code>` redeems a link code (core/telegram/link.ts) and gets one
 * line in the webhook answer: confirm the chat in Memrain, that the chat
 * belongs to someone else, or (a reply of an earlier linking still being
 * sent) to try again in a few seconds; an unknown, used or expired code gets
 * nothing. A
 * message from an approved chat whose person may still use Memrain is
 * queued as a durable `telegram_update` job and handled there
 * (core/telegram/job.ts); Telegram gets its 200 at once. Anything else (an
 * unknown chat, one not confirmed yet, one whose member was disabled) is
 * dropped without a word.
 *
 * The path token appears in no log line, error, job or response; every
 * answer is `Cache-Control: no-store`.
 */
import type { Storage } from "../core/storage.ts";
import { Queue } from "../core/jobs/queue.ts";
import { TELEGRAM_UPDATE_JOB_KIND } from "../core/jobs/kinds.ts";
import {
  chatHolderLive,
  chatLabel,
  chatState,
  claimUpdate,
  updateSeen,
  markQueued,
  releaseUpdate,
  setUpdateState,
  touchLastUpdate,
  verifyHookCredentials,
} from "../core/telegram/store.ts";
import { redeemLinkCode } from "../core/telegram/link.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { REPLIES } from "../core/telegram/reply.ts";
import type { TelegramInbound } from "../core/telegram/inbound.ts";

export const TELEGRAM_BODY_MAX_BYTES = 64 * 1024;
export const TELEGRAM_SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** The longest question the chat engine takes; Telegram's own message limit is 4,096. */
const MAX_TEXT_CHARS = 4096;

export interface TelegramHookDeps {
  storage: Storage;
  /** Per-chat limits, charged once both credentials matched and the update is new; none without. */
  limits?: TelegramInbound;
  /** The sender's rate-limit key; a request failing the credential check is charged to it. */
  clientKey?: string;
}

const NO_STORE = { "cache-control": "no-store" } as const;
const reply = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
const ok = (extra: Record<string, unknown> = {}) => reply({ ok: true, ...extra }, 200);

interface Update {
  update_id?: unknown;
  message?: {
    text?: unknown;
    date?: unknown;
    chat?: { id?: unknown; type?: unknown };
    from?: unknown;
    forward_origin?: unknown;
    forward_date?: unknown;
  };
}

/** The code of `/start <code>` (a t.me deep link), or null for any other text. */
function startCode(text: string): string | null {
  const m = /^\/start(?:@\w+)?\s+(\S+)\s*$/.exec(text.trim());
  return m ? m[1]! : null;
}

const say = (chatId: number, text: string) => reply({ method: "sendMessage", chat_id: chatId, text, link_preview_options: { is_disabled: true } }, 200);

export async function handleTelegramHook(req: Request, pathToken: string, deps: TelegramHookDeps): Promise<Response> {
  const engine = deps.storage.engine();
  try {
    const bot = await verifyHookCredentials(engine, pathToken, req.headers.get(TELEGRAM_SECRET_HEADER));
    if (!bot) {
      deps.limits?.credentialsFailed(deps.clientKey ?? "unknown");
      return reply({ error: "not_found" }, 404);
    }

    const read = await readBodyWithCap(req, TELEGRAM_BODY_MAX_BYTES);
    if (!read.ok) return new Response(read.response.body, { status: read.response.status, headers: { ...NO_STORE, "content-type": "application/json" } });
    let update: Update;
    try {
      update = JSON.parse(new TextDecoder().decode(read.buf)) as Update;
    } catch {
      return reply({ error: "invalid_json" }, 400);
    }
    if (update === null || typeof update !== "object") return ok({ accepted: false });
    void touchLastUpdate(engine);
    if (!bot.enabled) return ok({ accepted: false });

    const updateId = update.update_id;
    if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) return ok({ accepted: false });
    const msg = update.message;
    const chatId = msg?.chat?.id;
    const text = msg?.text;
    if (msg?.chat?.type !== "private" || typeof chatId !== "number" || !Number.isSafeInteger(chatId) || typeof text !== "string" || text.trim() === "") {
      return ok({ accepted: false });
    }
    // A re-delivery is answered before any limit is charged; nothing is written yet.
    if (await updateSeen(engine, updateId)) return ok({ accepted: false, duplicate: true });
    const chat = String(chatId);
    const state = await chatState(engine, chat);
    const admitted = deps.limits ? deps.limits.admit(chat, state.state === "approved") : "ok";
    if (admitted !== "ok") return admitted === "limited_notice" ? say(chatId, REPLIES.slowDown) : ok({ accepted: false, limited: true });
    const code = startCode(text);
    // Only an update the bot acts on is recorded: a stranger's message costs no row.
    if (code === null && (state.state !== "approved" || !(await chatHolderLive(engine, state.memberId)))) return ok({ accepted: false });
    // Taken once: of two concurrent deliveries of the same update, one goes on.
    if (!(await claimUpdate(engine, updateId))) return ok({ accepted: false, duplicate: true });

    try {
      if (code !== null) {
        const linked = await redeemLinkCode(engine, code, chat, chatLabel(msg.from));
        await setUpdateState(engine, updateId, "dropped");
        // Answered in the webhook answer itself (Telegram runs a method returned there), so no token is needed here.
        if (linked.outcome === "unconfirmed") return say(chatId, REPLIES.confirm(linked.check));
        if (linked.outcome === "chat_taken") return say(chatId, REPLIES.chatTaken);
        if (linked.outcome === "busy") return say(chatId, REPLIES.linkBusy);
        return ok({ accepted: false });
      }
      // The chat's state was read before the limit; the job checks the linking again before it does anything.
      if (state.state !== "approved") return ok({ accepted: false });
      const date = typeof msg.date === "number" && Number.isSafeInteger(msg.date) && msg.date > 0 ? new Date(msg.date * 1000).toISOString() : null;
      await new Queue(engine).enqueueIfAbsent({
        kind: TELEGRAM_UPDATE_JOB_KIND,
        id: `telegram:update:${updateId}`,
        payload: {
          update_id: updateId,
          chat_id: chat,
          // The linking it arrived on: the job answers or saves it only while the chat is still on that one.
          member_id: state.memberId,
          link_id: state.linkId,
          text: text.slice(0, MAX_TEXT_CHARS),
          ...(msg.forward_origin !== undefined || msg.forward_date !== undefined ? { forwarded: true } : {}),
          ...(date !== null ? { at: date } : {}),
        },
        maxRetries: 2,
      });
    } catch (e) {
      // Not handled: forget the id (only while still `received`) so Telegram's retry is taken again.
      await releaseUpdate(engine, updateId);
      throw e;
    }
    await markQueued(engine, updateId);
    return ok({ accepted: true });
  } catch (e) {
    // A fixed line: the error could quote the request, and its path is a credential.
    console.error(`[memrain] webhook telegram: ${e instanceof Error ? e.name : "error"}`);
    return reply({ error: "internal_error" }, 500);
  }
}
