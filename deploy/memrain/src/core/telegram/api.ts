/**
 * Outbound calls to the Telegram Bot API, and only to it:
 * `https://api.telegram.org/bot<token>/<method>`, POST with a JSON body, no
 * redirects followed.
 *
 * The bot token sits in that URL, so nothing here ever puts a URL, a fetch
 * exception or a response description into an error or a log line. A failure
 * is a TelegramError with a fixed code.
 */
import type { FetchFn } from "../connectors/client.ts";

const API_ORIGIN = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 10_000;
/** A bot answer worth reading is small; a larger one is not one. */
const MAX_RESPONSE_BYTES = 256 * 1024;

/** The shape BotFather hands out: `<bot id>:<secret>`. */
export const BOT_TOKEN_RE = /^\d{3,20}:[\w-]{30,100}$/;

export const TELEGRAM_METHODS = [
  "getMe", "getWebhookInfo", "setWebhook", "deleteWebhook", "sendMessage", "sendChatAction", "answerCallbackQuery", "editMessageText",
] as const;
export type TelegramMethod = (typeof TELEGRAM_METHODS)[number];

export type TelegramErrorCode =
  | "telegram_unauthorized"
  | "telegram_forbidden"
  | "telegram_not_found"
  | "telegram_bad_request"
  | "telegram_conflict"
  | "telegram_rate_limited"
  | "telegram_server_error"
  | "telegram_timeout"
  | "telegram_unreachable"
  | "telegram_network"
  | "telegram_bad_response";

export class TelegramError extends Error {
  constructor(readonly code: TelegramErrorCode, readonly retryAfterSeconds: number | null = null) {
    super(code);
    this.name = "TelegramError";
  }
}

/**
 * A fetch failure before the request was written: no connection, no address,
 * a refused TLS handshake. Telegram never saw such a request.
 */
const UNREACHABLE_RE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ConnectionRefused|FailedToOpenSocket|Unable to connect|certificate|CERT_|TLS|SSL/i;

function fetchFailureCode(e: unknown): TelegramErrorCode {
  const name = e instanceof Error ? e.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "telegram_timeout";
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "";
  const message = e instanceof Error ? e.message : "";
  return UNREACHABLE_RE.test(code) || UNREACHABLE_RE.test(message) ? "telegram_unreachable" : "telegram_network";
}

/**
 * What a failed send tells about delivery. `not_sent`: Telegram never got it
 * (no connection) or refused it (a 4xx; `rate_limited` is a 429 to try again
 * after). `uncertain`: a timeout, a 5xx, or a failure while reading the
 * answer, after which Telegram may have delivered it.
 */
export function sendFailure(e: unknown): "not_sent" | "rate_limited" | "uncertain" {
  if (!(e instanceof TelegramError)) return "uncertain";
  if (e.code === "telegram_rate_limited") return "rate_limited";
  return ["telegram_timeout", "telegram_network", "telegram_server_error", "telegram_bad_response"].includes(e.code) ? "uncertain" : "not_sent";
}

function codeForStatus(status: number): TelegramErrorCode {
  if (status === 401) return "telegram_unauthorized";
  if (status === 403) return "telegram_forbidden";
  if (status === 404) return "telegram_not_found";
  if (status === 409) return "telegram_conflict";
  if (status === 429) return "telegram_rate_limited";
  if (status >= 500) return "telegram_server_error";
  return "telegram_bad_request";
}

export interface TelegramCallOptions {
  fetch?: FetchFn;
  timeoutMs?: number;
}

/**
 * Call one Bot API method and return its `result`. Throws TelegramError only.
 */
export async function telegramCall<T = unknown>(
  token: string,
  method: TelegramMethod,
  params: Record<string, unknown>,
  opts: TelegramCallOptions = {},
): Promise<T> {
  if (!BOT_TOKEN_RE.test(token)) throw new TelegramError("telegram_unauthorized");
  if (!(TELEGRAM_METHODS as readonly string[]).includes(method)) throw new TelegramError("telegram_bad_request");
  const fetchFn = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  let res: Response;
  try {
    res = await fetchFn(`${API_ORIGIN}/bot${token}/${method}`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: { "content-type": "application/json", "user-agent": "memrain-telegram/1" },
      body: JSON.stringify(params),
    });
  } catch (e) {
    // The exception may quote the URL, so only its kind is kept.
    throw new TelegramError(fetchFailureCode(e));
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    throw new TelegramError("telegram_network");
  }
  if (text.length > MAX_RESPONSE_BYTES) throw new TelegramError("telegram_bad_response");
  type Body = { ok?: unknown; result?: unknown; error_code?: unknown; parameters?: { retry_after?: unknown } };
  let body: Body | null;
  try {
    const parsed = JSON.parse(text) as unknown;
    body = parsed !== null && typeof parsed === "object" ? (parsed as Body) : null;
  } catch {
    body = null;
  }
  if (res.status >= 200 && res.status < 300 && body?.ok === true) return body.result as T;
  if (res.status >= 300 && res.status < 400) throw new TelegramError("telegram_bad_response");
  const retry = body?.parameters?.retry_after;
  const status = res.status >= 400 ? res.status : typeof body?.error_code === "number" ? body.error_code : 0;
  if (status === 0) throw new TelegramError("telegram_bad_response");
  throw new TelegramError(codeForStatus(status), typeof retry === "number" && retry >= 0 ? retry : null);
}

/** A short code for any error a Telegram step threw, safe to store and log. */
export function telegramErrorCode(e: unknown): string {
  return e instanceof TelegramError ? e.code : "telegram_failed";
}
