/**
 * What Telegram itself says about the bot's webhook (getWebhookInfo),
 * compared with the one Memrain set. The local "connected" flag only says
 * Memrain called setWebhook once; another tool can have taken the bot since,
 * or deliveries can be failing.
 *
 * The live URL is never returned: only whether it is ours (same origin and
 * path prefix, and the path token's hash matches the stored one), missing, or
 * elsewhere (with that URL's host name). Telegram's last error text is cut
 * down and stripped of anything URL- or token-shaped. A result is cached for
 * HEALTH_CACHE_MS per database so a polling admin card does not hammer
 * Telegram; connecting, disconnecting or replacing the token clears it.
 */
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { telegramCall, telegramErrorCode } from "./api.ts";
import { sha256Hex, storedPathHash } from "./store.ts";

export const HEALTH_CACHE_MS = 30_000;
const MAX_ERROR_CHARS = 160;

export interface WebhookHealth {
  /** ok: Telegram delivers to this brain's current path; missing: no webhook; elsewhere: another URL; unknown: Telegram not reachable. */
  state: "ok" | "missing" | "elsewhere" | "unknown";
  /** The host of a webhook set elsewhere; never a path. */
  other_host: string | null;
  pending_update_count: number | null;
  last_error_at: string | null;
  last_error_message: string | null;
  /** Why the check itself failed (state unknown). */
  error: string | null;
  checked_at: string;
}

interface Info {
  url?: unknown;
  pending_update_count?: unknown;
  last_error_date?: unknown;
  last_error_message?: unknown;
}

const cache = new WeakMap<Engine, { at: number; value: WebhookHealth }>();

/** The status shown when the live check could not run at all; `error` is a fixed code. */
export function unknownWebhookHealth(error: string, at: Date = new Date()): WebhookHealth {
  return {
    state: "unknown", other_host: null, pending_update_count: null, last_error_at: null, last_error_message: null,
    error, checked_at: at.toISOString(),
  };
}

export function clearWebhookHealth(engine: Engine): void {
  cache.delete(engine);
}

/** Telegram's error text without URLs, tokens or control characters. */
function cleanError(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  // Bounded first: the text comes from outside.
  const text = raw.slice(0, 1000)
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/\d{3,20}:[\w-]{30,100}/g, "<token>")
    .replace(/mtg_[\w-]+/g, "<token>")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim();
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

async function classify(engine: Engine, liveUrl: string, base: string | null, hookPrefix: string): Promise<Pick<WebhookHealth, "state" | "other_host">> {
  if (liveUrl === "") return { state: "missing", other_host: null };
  const ours = base !== null ? `${base}${hookPrefix}` : null;
  if (ours !== null && liveUrl.startsWith(ours)) {
    const stored = await storedPathHash(engine);
    if (stored !== null && sha256Hex(liveUrl.slice(ours.length)) === stored) return { state: "ok", other_host: null };
    // Our address with a path this brain no longer accepts (an older Connect).
    return { state: "elsewhere", other_host: new URL(liveUrl).hostname };
  }
  let host: string | null = null;
  try {
    host = new URL(liveUrl).hostname;
  } catch {
    host = null;
  }
  return { state: "elsewhere", other_host: host };
}

export async function webhookHealth(
  engine: Engine,
  token: string,
  opts: { base: string | null; hookPrefix: string; fetch?: FetchFn; now?: () => number },
): Promise<WebhookHealth> {
  const now = opts.now ?? Date.now;
  const hit = cache.get(engine);
  if (hit && now() - hit.at < HEALTH_CACHE_MS) return hit.value;
  let value: WebhookHealth;
  try {
    const info = await telegramCall<Info>(token, "getWebhookInfo", {}, opts.fetch ? { fetch: opts.fetch } : {});
    const liveUrl = typeof info?.url === "string" ? info.url : "";
    const errorDate = typeof info?.last_error_date === "number" && info.last_error_date > 0 ? new Date(info.last_error_date * 1000).toISOString() : null;
    value = {
      ...(await classify(engine, liveUrl, opts.base, opts.hookPrefix)),
      pending_update_count: typeof info?.pending_update_count === "number" ? info.pending_update_count : null,
      last_error_at: errorDate,
      last_error_message: errorDate ? cleanError(info?.last_error_message) : null,
      error: null,
      checked_at: new Date(now()).toISOString(),
    };
  } catch (e) {
    value = unknownWebhookHealth(telegramErrorCode(e), new Date(now()));
  }
  cache.set(engine, { at: now(), value });
  return value;
}
