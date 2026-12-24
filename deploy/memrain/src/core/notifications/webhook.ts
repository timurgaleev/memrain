/**
 * The owner's notification webhook: one signed POST per notification, with
 * retries, off unless configured.
 *
 *   MEMRAIN_NOTIFY_WEBHOOK_URL          https URL of the receiver
 *   MEMRAIN_NOTIFY_WEBHOOK_SECRET       shared HMAC secret, at least 32 characters
 *   MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE  or a file holding it, readable by its owner only
 *
 * The body is a pointer, never content: `{version, id, kind, link, created_at}`.
 * The receiver follows the link into the admin, behind its session. With
 * recovery messages switched on for this channel (off by default), a resolved
 * problem also sends `{version, id, kind, event: "resolved", link, created_at,
 * resolved_at}` with `x-memrain-event: resolved`. A second reminder, or a
 * problem that comes back soon, is told again under the same id and event with
 * a higher `x-memrain-generation`.
 *
 * Signature: `x-memrain-signature: sha256=<hex>` is HMAC-SHA256 with the
 * secret over `<x-memrain-timestamp>.<raw body>`, so a receiver can refuse a
 * stale timestamp (a replay). Delivery is at least once: a crash between the
 * POST and the bookkeeping sends the same one again, so a receiver dedupes on
 * `x-memrain-notification-id`, `x-memrain-event` and `x-memrain-generation`.
 *
 * The URL is refused unless it is https to a host that is not a loopback,
 * private, link-local or metadata address literal (or `localhost`), carries no
 * credentials, and a redirect is never followed: a 3xx is a failed attempt.
 * Each POST resolves the host once, refuses any such answer and connects to
 * the address it checked (pinnedWebhookFetch).
 */
import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { notificationLink } from "./store.ts";
import { builtinChannelId, drainChannel, type DeliveryResult, type Due } from "./delivery.ts";
import { pinnedHttpsPost, privateHost, publicAddress, systemLookup, type AddressLookup, type PinnedTransport } from "./egress.ts";

export { privateHost, type AddressLookup } from "./egress.ts";

export { WEBHOOK_BACKOFF_MS, WEBHOOK_MAX_ATTEMPTS, type DeliveryResult } from "./delivery.ts";

export interface WebhookConfig {
  url: URL;
  secret: string;
}

export interface WebhookConfigLoad {
  config: WebhookConfig | null;
  /** True when any webhook variable is set, so a refusal is worth reporting. */
  configured: boolean;
  reason?: string;
}

const MIN_SECRET_CHARS = 32;
const MAX_SECRET_FILE_BYTES = 4096;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_BATCH = 20;

const set = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";

/**
 * A FetchFn that sends the webhook POST through the pinned transport: the
 * host is resolved once, refused when any answer is loopback, private or
 * link-local, and the connection goes to the checked address (egress.ts), so
 * the name cannot change its answer between the check and the connect. No
 * redirect is followed and at most 64 KiB of the answer is read.
 */
export function pinnedWebhookFetch(
  timeoutMs: number,
  transport: PinnedTransport = pinnedHttpsPost,
  lookup: AddressLookup = systemLookup,
): FetchFn {
  return async (url, init) => {
    const target = new URL(url);
    const address = await publicAddress(target.hostname, lookup);
    if (address === null) {
      const err = new Error("the webhook host resolves to a loopback, private or link-local address");
      err.name = "PrivateAddressError";
      throw err;
    }
    const status = await transport({
      url: target, address: address.address, family: address.family, body: String(init.body ?? ""), timeoutMs,
      headers: Object.fromEntries(new Headers(init.headers)),
    });
    if (status < 200 || status > 599) {
      const err = new Error("no usable answer");
      err.name = "NetworkError";
      throw err;
    }
    return new Response(null, { status });
  };
}

function readSecretFile(file: string): { secret: string } | { reason: string } {
  let st;
  try {
    st = statSync(file);
  } catch {
    return { reason: "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE cannot be read" };
  }
  if (!st.isFile()) return { reason: "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE is not a regular file" };
  if ((st.mode & 0o077) !== 0) return { reason: "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE is readable by group or other; chmod 0400 it" };
  if (st.size > MAX_SECRET_FILE_BYTES) return { reason: "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE is too large to be a secret" };
  try {
    return { secret: readFileSync(file, "utf8").trim() };
  } catch {
    return { reason: "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE cannot be read" };
  }
}

/** Read and check the webhook settings. Returns a reason instead of throwing. */
export function loadWebhookConfig(env: NodeJS.ProcessEnv = process.env): WebhookConfigLoad {
  const rawUrl = env.MEMRAIN_NOTIFY_WEBHOOK_URL;
  const inline = env.MEMRAIN_NOTIFY_WEBHOOK_SECRET;
  const file = env.MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE;
  if (!set(rawUrl) && !set(inline) && !set(file)) return { config: null, configured: false };
  const refuse = (reason: string): WebhookConfigLoad => ({ config: null, configured: true, reason });
  if (!set(rawUrl)) return refuse("a webhook secret is set but MEMRAIN_NOTIFY_WEBHOOK_URL is not");
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return refuse("MEMRAIN_NOTIFY_WEBHOOK_URL is not a URL");
  }
  if (url.protocol !== "https:") return refuse("MEMRAIN_NOTIFY_WEBHOOK_URL must use https");
  if (url.username !== "" || url.password !== "") return refuse("MEMRAIN_NOTIFY_WEBHOOK_URL must not carry credentials; use the secret");
  if (privateHost(url.hostname)) return refuse("MEMRAIN_NOTIFY_WEBHOOK_URL points at a loopback, private or link-local address");
  if (set(inline) && set(file)) return refuse("set MEMRAIN_NOTIFY_WEBHOOK_SECRET or MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE, not both");
  let secret: string;
  if (set(inline)) {
    secret = inline.trim();
  } else if (set(file)) {
    const read = readSecretFile(file);
    if ("reason" in read) return refuse(read.reason);
    secret = read.secret;
  } else {
    return refuse("no webhook secret: set MEMRAIN_NOTIFY_WEBHOOK_SECRET or MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE");
  }
  if (secret.length < MIN_SECRET_CHARS) return refuse(`the webhook secret must be at least ${MIN_SECRET_CHARS} characters`);
  return { config: { url, secret }, configured: true };
}

/** `sha256=<hex>` over `<timestamp>.<body>`. */
export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** The notification's admin link, absolute when `publicUrl` is an http(s) origin. */
export function absoluteNotificationLink(id: number, publicUrl: string | undefined): string {
  const path = notificationLink(id);
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https?:\/\/[^/\s]+/i.test(base) ? `${base}${path}` : path;
}

export interface DeliverOptions {
  /** Replaces the pinned POST entirely; only a test passes it. */
  fetch?: FetchFn;
  /** The pinned POST's transport and name lookup; a test passes fakes. */
  transport?: PinnedTransport;
  lookup?: AddressLookup;
  /** Decides what is due and the backoff; defaults to the current time. */
  now?: Date;
  /** The time each POST is signed with, read as it is sent (default: the wall clock). */
  clock?: () => Date;
  timeoutMs?: number;
  batch?: number;
  /** Base for an absolute link; defaults to MEMRAIN_PUBLIC_URL. */
  publicUrl?: string;
  /** Wall-clock ms after which no further POST starts. */
  deadline?: number;
}

async function post(fetchFn: FetchFn, config: WebhookConfig, body: string, due: Due, sentAt: Date, timeoutMs: number): Promise<string | null> {
  // A drain sends up to a batch in a row, each up to its timeout; signing with
  // the drain's start time would hand a late receiver a stale timestamp.
  const timestamp = String(Math.floor(sentAt.getTime() / 1000));
  try {
    const res = await fetchFn(config.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        "user-agent": "memrain-notify/1",
        "x-memrain-timestamp": timestamp,
        "x-memrain-signature": signWebhookBody(config.secret, timestamp, body),
        "x-memrain-notification-id": String(due.notification_id),
        "x-memrain-event": due.event === "recovery" ? "resolved" : "opened",
        "x-memrain-generation": String(due.generation),
      },
      body,
    });
    await res.body?.cancel().catch(() => {});
    return res.status >= 200 && res.status < 300 ? null : `http_${res.status}`;
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "PrivateAddressError") return "private_address";
    return name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
  }
}

/**
 * Send the webhook for every pending delivery on the webhook channel that is
 * due, one at a time (delivery.ts: lease, retries, then failed).
 */
export async function deliverPendingWebhooks(engine: Engine, config: WebhookConfig, opts: DeliverOptions = {}): Promise<DeliveryResult> {
  const now = opts.now ?? new Date();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const batch = opts.batch ?? DEFAULT_BATCH;
  const fetchFn = opts.fetch ?? pinnedWebhookFetch(timeoutMs, opts.transport, opts.lookup);
  const clock = opts.clock ?? (() => new Date());
  const publicUrl = opts.publicUrl ?? process.env.MEMRAIN_PUBLIC_URL;
  const channelId = await builtinChannelId(engine, "webhook");
  if (channelId === null) return { delivered: 0, retried: 0, failed: 0 };
  return drainChannel(engine, channelId, async (due) => {
    const body = JSON.stringify({
      version: 1,
      id: String(due.notification_id),
      kind: due.kind,
      ...(due.event === "recovery" ? { event: "resolved" } : {}),
      link: absoluteNotificationLink(due.notification_id, publicUrl),
      created_at: new Date(due.created_at).toISOString(),
      ...(due.event === "recovery" && due.resolved_at ? { resolved_at: new Date(due.resolved_at).toISOString() } : {}),
    });
    return post(fetchFn, config, body, due, clock(), timeoutMs);
  }, { now, batch, leaseMs: batch * timeoutMs + 60_000, ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}) });
}
