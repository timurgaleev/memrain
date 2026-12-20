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
import { markConnected, newHookSecrets, recordBotError, sha256Hex, storedPathHash } from "./store.ts";
import { HOOKS_PREFIX } from "../../http/hooks.ts";

/** The update types the webhook asks Telegram for: messages, and presses of the digest's buttons. */
export const ALLOWED_UPDATES: readonly string[] = ["message", "callback_query"];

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
  allowed_updates?: unknown;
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

/**
 * Run a change of the bot's webhook (setWebhook and storing its credential
 * hashes) under one lock across processes: the admin's Connect and the
 * digest's upgrade never interleave. The transaction stays open while
 * Telegram answers (seconds; on PGLite other queries wait meanwhile), which a
 * rare, deliberate change can afford.
 */
export function withWebhookLock<T>(engine: Engine, fn: (tx: Engine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('memrain:telegram-webhook'))");
    return fn(tx);
  });
}

const callbackReady = new WeakMap<Engine, { at: number; ok: Promise<boolean> }>();
/** How long a "not ready" answer is kept before Telegram is asked again; "ready" is kept for the process. */
const CALLBACK_RECHECK_MS = 60 * 60_000;

/** The https origin of `publicUrl`, or null. */
function originOf(publicUrl: string | undefined): string | null {
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[^/\s]+$/i.test(base) ? base : null;
}

/**
 * Whether Telegram delivers button presses (callback_query) to this brain's
 * webhook. A bot connected before buttons existed asked for messages only;
 * Telegram keeps that list until the next setWebhook, so this points the
 * webhook here again, with fresh credentials and both update types, once,
 * under a lock across processes. Nothing happens to a webhook that is not
 * this brain's (missing, elsewhere). False when buttons would not arrive, or
 * Telegram could not be asked; the digest then goes out without buttons.
 * The answer is kept per process (a "no" for CALLBACK_RECHECK_MS).
 */
export function ensureCallbackUpdates(
  engine: Engine, token: string, opts: { publicUrl: string | undefined; fetch?: FetchFn; now?: () => number },
): Promise<boolean> {
  const now = opts.now ?? Date.now;
  const key = engine.root ?? engine;
  const hit = callbackReady.get(key);
  if (hit && now() - hit.at < CALLBACK_RECHECK_MS) return hit.ok;
  const ok = pointForCallbacks(engine, token, originOf(opts.publicUrl), opts.fetch).catch((e: unknown) => {
    void recordBotError(engine, telegramErrorCode(e));
    return false;
  });
  // A "yes" is kept for good; a "no" only for CALLBACK_RECHECK_MS.
  callbackReady.set(key, { at: now(), ok });
  void ok.then((ready) => { if (ready) callbackReady.set(key, { at: Number.POSITIVE_INFINITY, ok }); });
  return ok;
}

async function pointForCallbacks(engine: Engine, token: string, base: string | null, fetchFn: FetchFn | undefined): Promise<boolean> {
  if (base === null) return false;
  const call = fetchFn ? { fetch: fetchFn } : {};
  const hookPrefix = `${HOOKS_PREFIX}telegram/`;
  const check = async (db: Engine): Promise<"ready" | "upgrade" | "not_ours"> => {
    const info = await telegramCall<Info>(token, "getWebhookInfo", {}, call);
    const url = typeof info?.url === "string" ? info.url : "";
    if ((await classify(db, url, base, hookPrefix)).state !== "ok") return "not_ours";
    // Telegram leaves the list out when every default type is delivered, callback_query among them.
    return !Array.isArray(info?.allowed_updates) || info.allowed_updates.includes("callback_query") ? "ready" : "upgrade";
  };
  const first = await check(engine);
  if (first !== "upgrade") return first === "ready";
  return withWebhookLock(engine, async (tx) => {
    // Another process may have done it while this one waited for the lock.
    const again = await check(tx);
    if (again !== "upgrade") return again === "ready";
    const h = newHookSecrets();
    await telegramCall(token, "setWebhook", {
      url: `${base}${hookPrefix}${h.pathToken}`, secret_token: h.secretToken, allowed_updates: [...ALLOWED_UPDATES], max_connections: 5,
    }, call);
    try {
      await markConnected(tx, h.pathHash, h.secretHash);
    } catch (e) {
      // Telegram now holds credentials never stored: the card shows the webhook elsewhere, and Reconnect mends it.
      console.error(`[telegram] webhook upgrade not stored: ${e instanceof Error ? e.name : "error"}`);
      throw e;
    }
    clearWebhookHealth(engine);
    console.log("[telegram] webhook now also takes button presses");
    return true;
  });
}
