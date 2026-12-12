/**
 * How much the Telegram webhook takes in (http/telegram-hook.ts). In memory,
 * per process, like every other request limit.
 *
 * Telegram calls from a handful of addresses for every chat at once, so the
 * per-client limit before the credentials are checked is wide; but an
 * address whose requests fail the credential check is cut off after
 * FAILED.capacity of them, refilled a minute later. The check itself is in
 * memory (store.ts verifyHookCredentials). After that a
 * re-delivered update costs nothing (the update id is taken first), and the
 * limits are per chat: a confirmed chat gets a burst of CHAT.capacity and
 * CHAT_PER_HOUR an hour, and all confirmed chats together a safety cap of
 * BOT_PER_DAY a day. A chat nobody confirmed (a stranger, a /start, a chat
 * waiting for its number) draws on small buckets of its own, which confirmed
 * chats never share, so strangers cannot starve them.
 *
 * Over a limit Telegram still gets its 200, never a 429 (which it would
 * retry, piling the same updates up again): the update is dropped, and a
 * confirmed chat is told once an hour that some messages were skipped.
 */
import { RateLimiter, type RateLimiterOptions } from "../../mcp/rate_limit.ts";

export const CHAT_PER_HOUR = 60;
export const BOT_PER_DAY = 20_000;
const CLIENT: RateLimiterOptions = { capacity: 2000, refillPerSecond: 50 };
const CHAT: RateLimiterOptions = { capacity: 20, refillPerSecond: CHAT_PER_HOUR / 3600 };
const BOT: RateLimiterOptions = { capacity: 2000, refillPerSecond: BOT_PER_DAY / 86_400, maxKeys: 1 };
const STRANGER: RateLimiterOptions = { capacity: 5, refillPerSecond: 10 / 3600 };
const STRANGERS: RateLimiterOptions = { capacity: 300, refillPerSecond: 2000 / 3600, maxKeys: 1 };
const NOTICE: RateLimiterOptions = { capacity: 1, refillPerSecond: 1 / 3600 };
const FAILED: RateLimiterOptions = { capacity: 20, refillPerSecond: 20 / 60 };

export type Admitted = "ok" | "limited" | "limited_notice";

export class TelegramInbound {
  private readonly client = new RateLimiter(CLIENT);
  private readonly chat = new RateLimiter(CHAT);
  private readonly bot = new RateLimiter(BOT);
  private readonly stranger = new RateLimiter(STRANGER);
  private readonly strangers = new RateLimiter(STRANGERS);
  private readonly notice = new RateLimiter(NOTICE);
  private readonly failed = new RateLimiter(FAILED);

  /** The per-client limit before the credentials are checked. */
  allowRequest(clientKey: string, nowMs?: number): boolean {
    return this.failed.available(clientKey, nowMs) && this.client.allow(clientKey, nowMs);
  }

  /** Charge a request that failed the credential check to its address. */
  credentialsFailed(clientKey: string, nowMs?: number): void {
    this.failed.allow(clientKey, nowMs);
  }

  /**
   * Charge one update from `chatId`, `confirmed` or not. `limited_notice`:
   * over the limit, and the chat has not been told so this hour.
   */
  admit(chatId: string, confirmed: boolean, nowMs?: number): Admitted {
    const ok = confirmed
      ? this.chat.allow(chatId, nowMs) && this.bot.allow("bot", nowMs)
      : this.stranger.allow(chatId, nowMs) && this.strangers.allow("strangers", nowMs);
    if (ok) return "ok";
    return confirmed && this.notice.allow(chatId, nowMs) ? "limited_notice" : "limited";
  }
}
