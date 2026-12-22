/**
 * Notification channels (migration 207): where the owner hears about a
 * notification. The signed webhook (environment) and Telegram (its card) are
 * built in, one row each; Slack and Teams channels are added and removed in
 * the admin, and so are Google Chat spaces (migration 251). The same channels
 * can carry the morning digest (core/digest/destinations.ts).
 *
 * A Slack, Teams or Google Chat incoming-webhook URL is a bearer secret: whoever has it
 * can post into the channel. It is sealed by the connector vault under the
 * KEK with AAD naming the channel row and type, opened only to send, and
 * never returned, logged or stored in the clear; only its host is kept for
 * display. Key rotation reseals it (vault-rotate.ts).
 *
 * The URL must be https to exactly these hosts, with no credentials, port,
 * fragment or unexpected query:
 *   slack  hooks.slack.com/services|triggers|workflows/...
 *   teams  <tenant>.webhook.office.com/webhookb2/... (Incoming Webhook connector)
 *          <name>[.<region>].logic.azure.com/workflows/<id>/triggers/<t>/paths/invoke?api-version&sp&sv&sig
 *          (Workflows / Power Automate)
 *   google_chat  chat.googleapis.com/v1/spaces/<space>/messages?key&token
 *
 * Sending resolves the host once, refuses any loopback, private or
 * link-local answer, and connects to that same address (no DNS rebinding
 * between the check and the connect). A redirect is never followed, the
 * answer is read up to 64 KiB and discarded (egress.ts), and the request
 * times out after SEND_TIMEOUT_MS. Errors are fixed codes only.
 */
import type { Engine } from "../engine/interface.ts";
import { loadKek, notificationChannelAad, seal, unseal, VaultError } from "../connectors/vault.ts";
import { HEALTH_KINDS } from "./health.ts";
import type { ChannelType } from "./store.ts";
import { pinnedHttpsPost, publicAddress, type AddressLookup, type PinnedTransport } from "./egress.ts";
import { drainChannel, type DeliveryResult } from "./delivery.ts";
import { notificationText, type MessageOptions } from "./messages.ts";

export type ChatType = Extract<ChannelType, "slack" | "teams" | "google_chat">;
export const CHAT_TYPES: readonly ChatType[] = ["slack", "teams", "google_chat"];
/** CHAT_TYPES as an SQL list. */
const CHAT_TYPES_SQL = "('slack', 'teams', 'google_chat')";
export const MAX_CHAT_CHANNELS = 10;
const MAX_URL_CHARS = 2048;
const MAX_LABEL_CHARS = 64;
export const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_BATCH = 20;

export class ChannelError extends Error {
  constructor(readonly code: "bad_url" | "bad_label" | "bad_kinds" | "vault_unavailable" | "too_many" | "not_found" | "built_in", message: string) {
    super(message);
    this.name = "ChannelError";
  }
}

export interface ChannelView {
  id: number;
  type: ChannelType;
  label: string;
  kinds: "all" | "health";
  recovery: boolean;
  /** The host of a Slack, Teams or Google Chat URL; the URL itself is never shown. */
  url_host: string | null;
  created_at: string;
  /** Deliveries waiting, and failed in the last 7 days. */
  pending: number;
  failed: number;
  last_error: string | null;
}

const SLACK_PATH = /^\/(?:services|triggers|workflows)\/[\w/-]{8,256}$/;
const TEAMS_OFFICE_HOST = /^[a-z0-9-]{1,63}\.webhook\.office\.com$/;
const TEAMS_OFFICE_PATH = /^\/webhookb2\/[\w@/.-]{8,512}$/;
const TEAMS_LOGIC_HOST = /^[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})?\.logic\.azure\.com$/;
const TEAMS_LOGIC_PATH = /^\/workflows\/[A-Za-z0-9]{8,64}\/triggers\/\w{1,64}\/paths\/invoke$/;
const LOGIC_PARAMS = new Set(["api-version", "sp", "sv", "sig"]);
const GOOGLE_CHAT_PATH = /^\/v1\/spaces\/[A-Za-z0-9_-]{4,128}\/messages$/;
const GOOGLE_CHAT_PARAMS = new Set(["key", "token"]);

/** The URL if it is an incoming webhook of `type` on an allowed host; a reason otherwise. Never echoes the URL. */
export function checkChannelUrl(type: ChatType, raw: string): { url: URL } | { reason: string } {
  const text = raw.trim();
  if (text === "" || text.length > MAX_URL_CHARS) return { reason: "the URL is empty or too long" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { reason: "not a URL" };
  }
  if (url.protocol !== "https:") return { reason: "the URL must use https" };
  if (url.username !== "" || url.password !== "") return { reason: "the URL must not carry credentials" };
  if (url.port !== "") return { reason: "the URL must use the default https port" };
  if (url.hash !== "") return { reason: "the URL must not have a fragment" };
  const host = url.hostname.toLowerCase();
  if (type === "google_chat") {
    if (host !== "chat.googleapis.com") return { reason: "a Google Chat webhook URL starts with https://chat.googleapis.com/" };
    const keys = [...url.searchParams.keys()];
    if (!GOOGLE_CHAT_PATH.test(url.pathname) || keys.length !== 2 || keys.some(k => !GOOGLE_CHAT_PARAMS.has(k)) || new Set(keys).size !== 2
      || [...url.searchParams.values()].some(v => v === "")) {
      return { reason: "not a Google Chat incoming webhook URL" };
    }
    return { url };
  }
  if (type === "slack") {
    if (host !== "hooks.slack.com") return { reason: "a Slack webhook URL starts with https://hooks.slack.com/" };
    if (url.search !== "" || !SLACK_PATH.test(url.pathname)) return { reason: "not a Slack incoming webhook URL" };
    return { url };
  }
  if (TEAMS_OFFICE_HOST.test(host)) {
    if (url.search !== "" || !TEAMS_OFFICE_PATH.test(url.pathname)) return { reason: "not a Teams incoming webhook URL" };
    return { url };
  }
  if (TEAMS_LOGIC_HOST.test(host)) {
    if (!TEAMS_LOGIC_PATH.test(url.pathname)) return { reason: "not a Teams Workflows webhook URL" };
    const keys = [...url.searchParams.keys()];
    if (!url.searchParams.has("sig") || keys.some(k => !LOGIC_PARAMS.has(k)) || new Set(keys).size !== keys.length) {
      return { reason: "not a Teams Workflows webhook URL" };
    }
    return { url };
  }
  return { reason: "a Teams webhook URL is on *.webhook.office.com or *.logic.azure.com" };
}

function cleanLabel(raw: unknown, type: ChannelType): string {
  if (raw === undefined || raw === null || raw === "") return type === "slack" ? "Slack" : type === "teams" ? "Teams" : type === "google_chat" ? "Google Chat" : type;
  if (typeof raw !== "string") throw new ChannelError("bad_label", "the label must be text");
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  if (text.length > MAX_LABEL_CHARS) throw new ChannelError("bad_label", `the label is at most ${MAX_LABEL_CHARS} characters`);
  return text;
}

function checkKinds(raw: unknown): "all" | "health" {
  if (raw === undefined) return "all";
  if (raw === "all" || raw === "health") return raw;
  throw new ChannelError("bad_kinds", "kinds is \"all\" or \"health\"");
}

export interface AddChannelInput {
  type: ChatType;
  url: string;
  label?: unknown;
  kinds?: unknown;
  recovery?: unknown;
}

/** Seal and store a Slack, Teams or Google Chat channel. Returns its id. */
export async function addChannel(engine: Engine, input: AddChannelInput, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const checked = checkChannelUrl(input.type, input.url);
  if ("reason" in checked) throw new ChannelError("bad_url", checked.reason);
  const label = cleanLabel(input.label, input.type);
  const kinds = checkKinds(input.kinds);
  const recovery = input.recovery === undefined ? true : input.recovery === true;
  const load = loadKek(env);
  if (load.kek === null) throw new ChannelError("vault_unavailable", "the connector key is not set, so the URL cannot be stored");
  const kek = load.kek;
  return engine.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('memrain:notification-channels'))");
    const count = await tx.query<{ n: number | string }>(`SELECT count(*)::int AS n FROM notification_channels WHERE type IN ${CHAT_TYPES_SQL}`);
    if (Number(count.rows[0]?.n ?? 0) >= MAX_CHAT_CHANNELS) throw new ChannelError("too_many", `at most ${MAX_CHAT_CHANNELS} Slack, Teams and Google Chat channels`);
    const id = Number((await tx.query<{ id: number | string }>(`SELECT nextval(pg_get_serial_sequence('notification_channels', 'id')) AS id`)).rows[0]!.id);
    const sealed = seal(kek, checked.url.toString(), notificationChannelAad(id, input.type, kek.id));
    await tx.query(
      `INSERT INTO notification_channels (id, type, label, kinds, recovery, url_host, kek_id, nonce, ciphertext)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, input.type, label, kinds, recovery, checked.url.hostname.toLowerCase(), sealed.kek_id, sealed.nonce, sealed.ciphertext],
    );
    return id;
  });
}

/**
 * Change a channel's label, filter or recovery switch. Narrowing the filter
 * cancels what the channel no longer carries; nothing already resolved or
 * delivered is sent again.
 */
export async function updateChannel(engine: Engine, id: number, patch: { label?: unknown; kinds?: unknown; recovery?: unknown }): Promise<boolean> {
  return engine.transaction(async (tx) => {
    const r = await tx.query<{ type: ChannelType }>(`SELECT type FROM notification_channels WHERE id = $1 FOR UPDATE`, [id]);
    const row = r.rows[0];
    if (!row) return false;
    const label = patch.label === undefined ? null : cleanLabel(patch.label, row.type);
    const kinds = patch.kinds === undefined ? null : checkKinds(patch.kinds);
    if (patch.recovery !== undefined && typeof patch.recovery !== "boolean") throw new ChannelError("bad_kinds", "recovery is true or false");
    await tx.query(
      `UPDATE notification_channels SET label = COALESCE($2, label), kinds = COALESCE($3, kinds),
              recovery = COALESCE($4, recovery), updated_at = now() WHERE id = $1`,
      [id, label, kinds, patch.recovery ?? null],
    );
    if (kinds === "health") {
      await tx.query(
        `UPDATE notification_deliveries d SET state = 'cancelled', next_at = NULL, lease_until = NULL, error = 'filtered'
           FROM notifications n
          WHERE d.notification_id = n.id AND d.channel_id = $1 AND d.state = 'pending' AND n.kind <> ALL($2::text[])`,
        [id, [...HEALTH_KINDS]],
      );
    }
    if (patch.recovery === false) {
      await tx.query(
        `UPDATE notification_deliveries SET state = 'cancelled', next_at = NULL, lease_until = NULL, error = 'filtered'
          WHERE channel_id = $1 AND event = 'recovery' AND state = 'pending'`,
        [id],
      );
    }
    return true;
  });
}

/** Delete a Slack, Teams or Google Chat channel, its sealed URL, its deliveries and its digest destinations. The built-in channels stay. */
export async function removeChannel(engine: Engine, id: number): Promise<boolean> {
  const r = await engine.query<{ type: ChannelType }>(`SELECT type FROM notification_channels WHERE id = $1`, [id]);
  const row = r.rows[0];
  if (!row) return false;
  if (!(CHAT_TYPES as readonly string[]).includes(row.type)) throw new ChannelError("built_in", "the webhook and Telegram channels are configured where they always were");
  await engine.query(`DELETE FROM notification_channels WHERE id = $1 AND type IN ${CHAT_TYPES_SQL}`, [id]);
  return true;
}

/** Every channel, without any URL. */
export async function listChannels(engine: Engine, now: Date = new Date()): Promise<ChannelView[]> {
  const r = await engine.query<{
    id: number | string; type: ChannelType; label: string; kinds: "all" | "health"; recovery: boolean; url_host: string | null;
    created_at: string; pending: number | string; failed: number | string; last_error: string | null;
  }>(
    `SELECT c.id, c.type, c.label, c.kinds, c.recovery, c.url_host, c.created_at::text AS created_at,
            (SELECT count(*) FROM notification_deliveries d WHERE d.channel_id = c.id AND d.state = 'pending')::int AS pending,
            (SELECT count(*) FROM notification_deliveries d WHERE d.channel_id = c.id AND d.state = 'failed' AND d.created_at > $1)::int AS failed,
            (SELECT d.error FROM notification_deliveries d WHERE d.channel_id = c.id AND d.error IS NOT NULL
              ORDER BY d.created_at DESC LIMIT 1) AS last_error
       FROM notification_channels c ORDER BY c.id`,
    [new Date(now.getTime() - 7 * 86_400_000).toISOString()],
  );
  return r.rows.map(c => ({ ...c, id: Number(c.id), pending: Number(c.pending), failed: Number(c.failed) }));
}

export interface SealedChannel {
  id: number;
  type: ChatType;
  kek_id: string;
  nonce: string;
  ciphertext: string;
}

export async function sealedChannels(engine: Pick<Engine, "query">, id?: number): Promise<SealedChannel[]> {
  const r = await engine.query<Omit<SealedChannel, "id"> & { id: number | string }>(
    `SELECT id, type, kek_id, nonce, ciphertext FROM notification_channels
      WHERE type IN ${CHAT_TYPES_SQL} AND ($1::bigint IS NULL OR id = $1) ORDER BY id`,
    [id ?? null],
  );
  return r.rows.map(c => ({ ...c, id: Number(c.id) }));
}

/** The channel's URL, opened with the loaded key and checked again; a code when it cannot be. */
function openUrl(c: SealedChannel, env: NodeJS.ProcessEnv): URL | string {
  const load = loadKek(env);
  if (load.kek === null) return "vault_unavailable";
  let plain: string;
  try {
    plain = unseal(load.kek, c, notificationChannelAad(c.id, c.type, c.kek_id));
  } catch (e) {
    if (e instanceof VaultError) return "vault_unreadable";
    throw e;
  }
  const checked = checkChannelUrl(c.type, plain);
  return "reason" in checked ? "bad_url" : checked.url;
}

/** The body each service expects for one line of text. */
export function chatPayload(type: ChatType, text: string): Record<string, unknown> {
  if (type === "slack" || type === "google_chat") return { text };
  // An Adaptive Card message: what a Teams Workflows trigger expects, and what an Incoming Webhook accepts.
  return {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive",
      contentUrl: null,
      content: {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.4",
        body: [{ type: "TextBlock", text, wrap: true }],
      },
    }],
  };
}

/** The pinned POST lives in egress.ts, shared with the signed webhook. */
export { pinnedHttpsPost, pinnedHttpsPoster, type PinnedRequest } from "./egress.ts";
export type ChatTransport = PinnedTransport;

export interface ChatSendOptions {
  env?: NodeJS.ProcessEnv;
  transport?: ChatTransport;
  lookup?: AddressLookup;
  timeoutMs?: number;
}

/** Send one text to one channel; null on a 2xx, a fixed code otherwise. */
export async function sendToChannel(c: SealedChannel, text: string, opts: ChatSendOptions = {}): Promise<string | null> {
  return sendPayloadToChannel(c, chatPayload(c.type, text), opts);
}

/**
 * Send one JSON body (a digest card) to one channel over the pinned egress;
 * null on a 2xx, a fixed code otherwise: `timeout` and `network` may have
 * reached the service, every other code did not.
 */
export async function sendPayloadToChannel(c: SealedChannel, payload: Record<string, unknown>, opts: ChatSendOptions = {}): Promise<string | null> {
  const url = openUrl(c, opts.env ?? process.env);
  if (typeof url === "string") return url;
  let address: { address: string; family: number } | null;
  try {
    address = await publicAddress(url.hostname, opts.lookup);
  } catch {
    return "dns_failed";
  }
  if (address === null) return "private_address";
  try {
    const status = await (opts.transport ?? pinnedHttpsPost)({
      url, address: address.address, family: address.family, body: JSON.stringify(payload),
      timeoutMs: opts.timeoutMs ?? SEND_TIMEOUT_MS,
    });
    return status >= 200 && status < 300 ? null : `http_${status}`;
  } catch (e) {
    return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "network";
  }
}

export interface ChatDeliverOptions extends ChatSendOptions, Pick<MessageOptions, "statfs"> {
  now?: Date;
  batch?: number;
  publicUrl?: string;
  /** Wall-clock ms after which no further send starts. */
  deadline?: number;
}

/**
 * Drain every Slack, Teams and Google Chat channel at once, each on its own rows: a slow
 * or failing channel never holds up or marks another. At most
 * MAX_CHAT_CHANNELS run side by side.
 */
export async function deliverPendingChat(engine: Engine, opts: ChatDeliverOptions = {}): Promise<Record<number, DeliveryResult>> {
  const now = opts.now ?? new Date();
  const batch = opts.batch ?? DEFAULT_BATCH;
  const publicUrl = opts.publicUrl ?? opts.env?.MEMRAIN_PUBLIC_URL ?? process.env.MEMRAIN_PUBLIC_URL;
  const drains = (await sealedChannels(engine)).map(async (c) => [c.id, await drainChannel(engine, c.id, async (due) => {
    const text = await notificationText(engine, { id: due.notification_id, kind: due.kind, ref: due.ref }, due.event, publicUrl, {
      now, ...(opts.env ? { env: opts.env } : {}), ...(opts.statfs ? { statfs: opts.statfs } : {}),
    });
    return sendToChannel(c, text, opts);
  }, {
    now, batch, leaseMs: batch * (opts.timeoutMs ?? SEND_TIMEOUT_MS) + 60_000,
    ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}),
  })] as const);
  return Object.fromEntries(await Promise.all(drains));
}

/** One test message to a Slack, Teams or Google Chat channel; null when it was accepted. */
export async function sendChannelTest(engine: Engine, id: number, publicUrl: string | undefined, opts: ChatSendOptions = {}): Promise<string | null> {
  const c = (await sealedChannels(engine, id))[0];
  if (!c) throw new ChannelError("not_found", "no such Slack, Teams or Google Chat channel");
  return sendToChannel(c, testMessage(publicUrl), opts);
}

/** The test message every chat channel sends, with the admin link when the server has an https origin. */
export function testMessage(publicUrl: string | undefined): string {
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return `Memrain: this is a test notification.${/^https:\/\/[^/\s]+$/i.test(base) ? `\n${base}/admin#notifications` : ""}`;
}
