/**
 * Notifications delivered to Telegram: one message per notification to each
 * of the owner's confirmed chats (never a member's), carrying the notification's kind and a link into the admin,
 * never the problem's text.
 *
 * Its own deliveries on the Telegram channel (notification_deliveries,
 * migration 207), apart from every other channel's: each leases, retries and
 * fails on its own (core/notifications/delivery.ts). A notification is queued
 * only while the Telegram card is connected with notifications ticked
 * (syncNotifications); one opened while it is off stays off. A lost Telegram
 * webhook is never sent here: it goes to another channel or shows in the
 * admin and doctor.
 *
 * The chat list and the token are read again before every single send, so a
 * chat revoked or moved to a member, or a bot disconnected or replaced, during
 * a drain gets nothing more.
 *
 * Delivery is at least once: a chat that already got the message gets it
 * again when another chat's send fails and the row is retried.
 */
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { builtinChannelId, drainChannel, type DeliveryResult } from "../notifications/delivery.ts";
import { notificationText, type MessageOptions } from "../notifications/messages.ts";
import { sendFailure, telegramCall, TelegramError, telegramErrorCode } from "./api.ts";
import {
  approvedChatIds, botStatus, chatState, dropSendLease, loadBotToken, recordBotError, takeSendLease, TELEGRAM_SEND_TIMEOUT_MS, telegramNotifyOn,
  TelegramStateError,
} from "./store.ts";

const DEFAULT_BATCH = 20;

export interface TelegramTarget {
  token: string;
  chatIds: string[];
}

/** The bot token and chats to notify, or null while Telegram notifications are off. */
export async function loadTelegramTarget(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<TelegramTarget | null> {
  if (!(await telegramNotifyOn(engine, env))) return null;
  try {
    return { token: await loadBotToken(engine, env), chatIds: await approvedChatIds(engine) };
  } catch (e) {
    if (e instanceof TelegramStateError) return null;
    throw e;
  }
}

export interface SendOptions {
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  /** Also stop once notifications are switched off (the delivery drain). */
  requireNotify?: boolean;
  /** Waits before retrying a send that did not reach Telegram (default 1 s, then 3 s). */
  retryDelaysMs?: readonly number[];
}

const NOTIFY_RETRY_DELAYS_MS = [1_000, 3_000];
/** A 429 waited out here; a longer one leaves the notification to the drain's next round. */
const MAX_SLEEP_MS = 30_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Whether `chatId` may get a message from `token` right now: the same bot is
 * still connected (and notifying, when asked) and the chat still the owner's
 * and confirmed.
 * `stop` ends the whole send; `skip` passes over a chat revoked meanwhile.
 */
async function recipientNow(engine: Engine, token: string, chatId: string, opts: SendOptions): Promise<"send" | "skip" | "stop"> {
  const bot = await botStatus(engine);
  if (!bot.connected || (opts.requireNotify === true && !bot.notify)) return "stop";
  try {
    if ((await loadBotToken(engine, opts.env ?? process.env)) !== token) return "stop";
  } catch (e) {
    if (e instanceof TelegramStateError) return "stop";
    throw e;
  }
  const chat = await chatState(engine, chatId);
  return chat.state === "approved" && chat.memberId === null ? "send" : "skip";
}

/**
 * Send one message to every chat still allowed at the moment of its send; the
 * first refusal's code, `telegram_off` when the bot went away, or null. A
 * send that did not reach Telegram is retried after each of `retryDelaysMs`,
 * a 429 after its retry_after when that is short; a send of unknown outcome
 * (timeout, 5xx) once at most, then it is recorded on the bot and not
 * reported, so the drain does not send the notification again.
 */
export async function sendToChats(engine: Engine, target: TelegramTarget, text: string, opts: SendOptions = {}): Promise<string | null> {
  let error: string | null = null;
  const fetchFn = opts.fetch;
  const delays = opts.retryDelaysMs ?? NOTIFY_RETRY_DELAYS_MS;
  for (const chatId of target.chatIds) {
    let uncertainRetried = false;
    let held: string | null = null;
    for (let attempt = 0; ; attempt++) {
      let stop = false;
      // The recheck takes a send lease (store.ts takeSendLease): a relink of the chat waits for this send.
      const lease = await takeSendLease(engine, chatId, async (tx) => {
        const now = await recipientNow(tx, target.token, chatId, opts);
        stop = now === "stop";
        return now === "send";
      });
      if (held !== null) {
        await dropSendLease(engine, held);
        held = null;
      }
      if (stop) return error ?? "telegram_off";
      if (lease === null) break;
      let failure: unknown = null;
      try {
        await telegramCall(target.token, "sendMessage", { chat_id: chatId, text, link_preview_options: { is_disabled: true } }, {
          timeoutMs: TELEGRAM_SEND_TIMEOUT_MS,
          ...(fetchFn ? { fetch: fetchFn } : {}),
        });
      } catch (e) {
        failure = e;
      }
      if (failure === null) {
        await dropSendLease(engine, lease);
        break;
      }
      const kind = sendFailure(failure);
      if (kind === "uncertain") {
        // The lease stays: Telegram may still deliver it. One more try at most, and the
        // drain is not told, so it does not send the whole notification again.
        if (!uncertainRetried) {
          uncertainRetried = true;
          await sleep(delays[0] ?? 0);
          continue;
        }
        await recordBotError(engine, telegramErrorCode(failure));
        break;
      }
      const retryAfter = failure instanceof TelegramError ? failure.retryAfterSeconds : null;
      const unreachable = failure instanceof TelegramError && failure.code === "telegram_unreachable";
      const wait = kind === "rate_limited" && retryAfter !== null ? retryAfter * 1000 : delays[attempt] ?? 0;
      if ((unreachable || kind === "rate_limited") && attempt < delays.length && wait <= MAX_SLEEP_MS) {
        // Not sent; a 429's lease holds the chat through the wait.
        if (kind === "rate_limited") held = lease;
        else await dropSendLease(engine, lease);
        await sleep(wait);
        continue;
      }
      // Not sent: the drain retries the notification later.
      await dropSendLease(engine, lease);
      error ??= telegramErrorCode(failure);
      break;
    }
  }
  return error;
}

export interface TelegramDeliverOptions extends Pick<MessageOptions, "statfs"> {
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  batch?: number;
  publicUrl?: string;
  /** Wall-clock ms after which no further message starts. */
  deadline?: number;
}

/**
 * Send every pending Telegram delivery that is due, one at a time. A row is
 * leased first, so two drains never send it twice.
 */
export async function deliverPendingTelegram(engine: Engine, target: TelegramTarget, opts: TelegramDeliverOptions = {}): Promise<DeliveryResult> {
  const now = opts.now ?? new Date();
  const batch = opts.batch ?? DEFAULT_BATCH;
  const publicUrl = opts.publicUrl ?? process.env.MEMRAIN_PUBLIC_URL;
  const channelId = await builtinChannelId(engine, "telegram");
  if (channelId === null) return { delivered: 0, retried: 0, failed: 0 };
  return drainChannel(engine, channelId, async (due) => {
    if (due.kind === "telegram_webhook_lost") return { refuse: "not_via_telegram" };
    const text = await notificationText(engine, { id: due.notification_id, kind: due.kind, ref: due.ref }, due.event, publicUrl, {
      now, ...(opts.env ? { env: opts.env } : {}), ...(opts.statfs ? { statfs: opts.statfs } : {}),
    });
    return sendToChats(engine, target, text, {
      requireNotify: true,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.env ? { env: opts.env } : {}),
    });
  }, {
    now, batch, leaseMs: batch * TELEGRAM_SEND_TIMEOUT_MS * Math.max(1, target.chatIds.length) + 60_000,
    ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}),
  });
}
