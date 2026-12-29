/**
 * Admin routes for the owner's notifications:
 *
 *   GET  /admin/api/notifications[?all=1]  list (open, or every kept one) + badge counts + the morning digest's state
 *   GET  /admin/api/notifications/summary  badge counts only
 *   POST /admin/api/notifications/read     {ids: number[]} or {all: true}
 *   GET  /admin/api/notifications/channels          every channel, never a URL
 *   POST /admin/api/notifications/channels          {type: slack|teams|google_chat, url, label?, kinds?, recovery?} (step-up)
 *   POST /admin/api/notifications/channels/update   {id, label?, kinds?: all|health, recovery?}
 *   POST /admin/api/notifications/channels/remove   {id} a Slack, Teams or Google Chat channel
 *   POST /admin/api/notifications/channels/test     {id} one test message (Slack, Teams, Google Chat, Telegram)
 *
 * Dispatched from handleAdminApi after its gates (admin session, same-origin
 * on writes, post-enroll cooldown). Both reads reconcile first, so the list is
 * current without the notifications daemon; the daemon is needed for every
 * channel delivery. A channel URL is accepted once, sealed, and never sent
 * back; errors carry fixed codes and messages only.
 */
import type { Engine } from "../core/engine/interface.ts";
import {
  listNotifications,
  markNotificationsRead,
  notificationSummary,
  syncNotifications,
  type NotificationKind,
} from "../core/notifications/store.ts";
import { notificationSentence } from "../core/notifications/messages.ts";
import { loadWebhookConfig } from "../core/notifications/webhook.ts";
import {
  addChannel,
  CHAT_TYPES,
  ChannelError,
  listChannels,
  removeChannel,
  sendChannelTest,
  testMessage,
  updateChannel,
  type ChannelView,
  type ChatType,
} from "../core/notifications/channels.ts";
import { listAccountStatus } from "../core/connectors/account-status.ts";
import { digestState } from "../core/digest/state.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { loadKek } from "../core/connectors/vault.ts";
import { telegramNotifyOn } from "../core/telegram/store.ts";
import { loadTelegramTarget, sendToChats } from "../core/telegram/notify.ts";

const MAX_IDS = 500;
const MAX_BODY = 16 * 1024;

/** What the owner can do about each kind, and where; the detail lives in `memrain doctor`. */
const HINTS: Record<NotificationKind, string> = {
  needs_reconnect: "The connector account lost its authorization. Reconnect it on the Sources page; stored data is kept and sync resumes from its cursor.",
  deletions_held: "Some stored pages wait for an answer: Memrain can no longer open their items at the service, a folder choice left them out, or many passed the age limit at once. Keep or remove them on the account's row on the Sources page; they stay until then. Items that were deleted at the service are checked and removed without asking.",
  items_held: "Some connector items failed repeatedly and are held. See memrain doctor (connector-health) for the cause, then retry them on the Sources page.",
  spend_path_paused: "A paid call cost more than its hold, so its spend path is paused. Check the price table in memrain doctor, then resume the path on the Background tasks page (or: memrain spend resume <path>).",
  daemon_auto_paused: "The daemon failed five runs in a row and was paused. Check its failed jobs, then resume it on the Background tasks page (or: memrain daemons resume <daemon>).",
  write_gate_hold: "Writes from this source read as instructions to an AI and are held out of search. Approve or reject them on the Approvals page (or: memrain write-gate list).",
  oauth_client_rejected: "The provider refused this OAuth app when renewing access: its client secret has expired or is wrong, or the app was deleted. Save a new secret for the same client ID on the Sources page (Use your own OAuth app); the provider's accounts need no reconnect and sync again once it is saved. Until then they try once an hour.",
  provider_access_open: "Memrain could not end an access at this provider itself: usually an account was reconnected through another OAuth app, and another connected account may still use the old app's access, or the revoke failed for a day (a database brought over from Memrain Pro can also hold rows its offboardings left). memrain connectors revocations lists each one with the OAuth app and the step to take: remove that app in the account's security settings at the provider, then mark it done (memrain connectors revocations clear <id>).",
  email_bouncing: "The receiving mail server refused the morning digest for this address three times in a row, so Memrain stopped sending it there. Check the address under Features, Morning digest, then switch it on again; a typo or a mailbox that no longer exists is the usual cause.",
  access_ending: "A provider ends this account's access soon, or has by now. Microsoft ends a sign-in that nothing used for 90 days, which happens while sync is off: turn sync on, or reconnect the account, on the Sources page. A GitHub token ends on the date set when it was made: make a new one and paste it there. If you no longer need the account, disconnect it.",
  webhook_failing: "The last VoiceNotes recordings sent to Memrain all failed to save. Check the failed webhook_voicenotes jobs on the Jobs page (or: memrain jobs list --kind webhook_voicenotes); the integration's URL is on the Sources page under Channels.",
  connector_stalled: "This connector account has not finished a clean sync for longer than its alert threshold. See memrain doctor (connector-health) for its last run and stop reason, then reconnect or retry it on the Sources page.",
  telegram_webhook_lost: "Telegram is not delivering the bot's messages to Memrain: its webhook is missing, set to another URL, or failing. Connect the bot again on the Telegram card (Sources, Channels). This alert is never sent through Telegram itself.",
  jobs_failing: "Many background jobs failed in the last hour. Open the Jobs page (or: memrain jobs list --status failed) to see which kinds and why.",
  disk_low: "The server's disk is almost full; writes, builds and deploys start failing when it fills. Free space on the host (old docker images and build cache: docker system prune), or grow the volume.",
  source_unread: "This source holds documents that no live credential reads, so every chat answers as if they were missing. Open it to the credentials that should read it, or mark it private, on the Sources page (or: memrain auth permissions <name> set-read-sources, memrain auth rescope-client).",
  client_secret_ending: "Create a new client secret at the provider and save it, with its end date, for the same client ID on the Sources page (Use your own OAuth app). The connected accounts need no reconnect. If the date is wrong, change it there without entering the secret.",
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string) => json({ error }, 400);

async function sync(engine: Engine): Promise<"off" | "refused" | "on"> {
  const load = loadWebhookConfig();
  await syncNotifications(engine, { webhook: load.config !== null, telegram: await telegramNotifyOn(engine), chat: loadKek().kek !== null });
  return load.config ? "on" : load.configured ? "refused" : "off";
}

/** Each channel with whether it can send right now, and whether any channel other than Telegram can. */
async function channelsReport(engine: Engine, webhook: "off" | "refused" | "on"): Promise<{ channels: Array<ChannelView & { working: boolean }>; external: boolean }> {
  const telegram = await telegramNotifyOn(engine);
  const chat = loadKek().kek !== null;
  const channels = (await listChannels(engine)).map(c => ({
    ...c,
    working: c.type === "webhook" ? webhook === "on" : c.type === "telegram" ? telegram : chat,
  }));
  return { channels, external: channels.some(c => c.working && c.type !== "telegram") };
}

const CHANNEL_ERRORS: Record<ChannelError["code"], number> = {
  bad_url: 400, bad_label: 400, bad_kinds: 400, vault_unavailable: 409, too_many: 409, not_found: 404, built_in: 409,
};

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  // A declared length over the cap is refused before the stream is read; an undeclared one is cut at the cap.
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(read.buf)) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** One test message per channel per minute, so the test button cannot be used to flood a channel. */
const TEST_COOLDOWN_MS = 60_000;
const lastTest = new Map<number, number>();

const idOf = (b: Record<string, unknown>): number | null => (Number.isSafeInteger(b.id) && (b.id as number) > 0 ? (b.id as number) : null);

async function handleChannels(req: Request, p: string, engine: Engine, publicUrl: string | undefined): Promise<Response | null> {
  if (p === "/admin/api/notifications/channels" && req.method === "GET") {
    return json(await channelsReport(engine, (await sync(engine))));
  }
  if (req.method !== "POST" || !p.startsWith("/admin/api/notifications/channels")) return null;
  const body = await readBody(req);
  if (body === null) return bad("invalid JSON body");
  try {
    if (p === "/admin/api/notifications/channels") {
      if (!(CHAT_TYPES as readonly unknown[]).includes(body.type) || typeof body.url !== "string") {
        return bad("send {\"type\": \"slack\" | \"teams\" | \"google_chat\", \"url\": \"https://...\"}");
      }
      const id = await addChannel(engine, { type: body.type as ChatType, url: body.url, label: body.label, kinds: body.kinds, recovery: body.recovery });
      return json({ ok: true, id });
    }
    const id = idOf(body);
    if (id === null) return bad("send {\"id\": <channel id>}");
    if (p === "/admin/api/notifications/channels/update") {
      const ok = await updateChannel(engine, id, { label: body.label, kinds: body.kinds, recovery: body.recovery });
      return ok ? json({ ok: true }) : json({ error: "not_found" }, 404);
    }
    if (p === "/admin/api/notifications/channels/remove") {
      return (await removeChannel(engine, id)) ? json({ ok: true }) : json({ error: "not_found" }, 404);
    }
    if (p === "/admin/api/notifications/channels/test") {
      const channel = (await listChannels(engine)).find(c => c.id === id);
      if (!channel) return json({ error: "not_found" }, 404);
      const last = lastTest.get(id) ?? 0;
      if (Date.now() - last < TEST_COOLDOWN_MS) {
        return json({ error: "rate_limited", message: "A test was just sent to this channel; wait a minute." }, 429);
      }
      lastTest.set(id, Date.now());
      if (channel.type === "webhook") return json({ error: "unsupported", message: "The signed webhook has no test message; memrain doctor checks its setting." }, 400);
      let error: string | null;
      if (channel.type === "telegram") {
        const target = await loadTelegramTarget(engine);
        if (target === null) return json({ error: "telegram_off", message: "Connect the Telegram bot, approve a chat and tick notifications first." }, 409);
        error = await sendToChats(engine, target, testMessage(publicUrl), { requireNotify: true });
      } else {
        error = await sendChannelTest(engine, id, publicUrl);
      }
      return error === null ? json({ ok: true }) : json({ error, message: "The channel refused or could not be reached." }, 502);
    }
  } catch (e) {
    if (e instanceof ChannelError) return json({ error: e.code, message: e.message }, CHANNEL_ERRORS[e.code]);
    throw e;
  }
  return null;
}

function parseIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IDS) return null;
  return raw.every(v => Number.isSafeInteger(v) && (v as number) > 0) ? (raw as number[]) : null;
}

/**
 * A reconnect that a provider's test-mode grant limit likely caused gets a
 * hint that says so (by account id). No address or token: only the dates.
 */
async function lapsedGrants(engine: Engine, notifications: ReadonlyArray<{ kind: NotificationKind; ref: string; resolved_at: string | null }>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!notifications.some(n => n.kind === "needs_reconnect" && n.resolved_at === null)) return out;
  for (const a of await listAccountStatus(engine)) {
    if (a.grant_expiry?.state !== "lapsed") continue;
    out.set(a.id, `Google ends a grant ${a.grant_expiry.days} days after consent while its OAuth app is in Testing, and this one was granted on ${a.grant_expiry.granted_at.slice(0, 10)}. ${HINTS.needs_reconnect} Publish the Google app to stop the weekly expiry.`);
  }
  return out;
}

/** The hint for a kind; an open secret reminder says the day first, which the list shows nowhere else. */
async function hintOf(engine: Engine, n: { kind: NotificationKind; ref: string; resolved_at: string | null }): Promise<string> {
  if (n.kind !== "client_secret_ending" || n.resolved_at !== null) return HINTS[n.kind];
  return `${await notificationSentence(engine, n, "alert")}. ${HINTS[n.kind]}`;
}

export async function handleAdminNotifications(req: Request, url: URL, engine: Engine, deps: { publicUrl?: string | undefined } = {}): Promise<Response | null> {
  const p = url.pathname;
  try {
    const channels = await handleChannels(req, p, engine, deps.publicUrl);
    if (channels) return channels;
    if (p === "/admin/api/notifications" && req.method === "GET") {
      const webhook = await sync(engine);
      const notifications = await listNotifications(engine, { includeResolved: url.searchParams.get("all") === "1" });
      const lapsed = await lapsedGrants(engine, notifications);
      const { external } = await channelsReport(engine, webhook);
      return json({
        summary: await notificationSummary(engine),
        webhook: { state: webhook },
        external_delivery: external,
        digest: await digestState(engine, null),
        notifications: await Promise.all(notifications.map(async n => ({ ...n, hint: (n.kind === "needs_reconnect" ? lapsed.get(n.ref) : undefined) ?? await hintOf(engine, n) }))),
      });
    }
    if (p === "/admin/api/notifications/summary" && req.method === "GET") {
      await sync(engine);
      return json(await notificationSummary(engine));
    }
    if (p === "/admin/api/notifications/read" && req.method === "POST") {
      const text = await req.text();
      if (text.length > MAX_BODY) return bad("body too large");
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return bad("invalid JSON body");
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) return bad("invalid JSON body");
      const b = body as { ids?: unknown; all?: unknown };
      if (b.all === true && b.ids === undefined) return json({ ok: true, marked: await markNotificationsRead(engine, "all") });
      const ids = parseIds(b.ids);
      if (!ids) return bad(`send {"all": true} or {"ids": [...]} with 1 to ${MAX_IDS} positive integer ids`);
      return json({ ok: true, marked: await markNotificationsRead(engine, ids) });
    }
  } catch (e) {
    console.error(`[admin-api] notifications: ${e instanceof Error ? e.message : String(e)}`);
    return json({ error: "Internal error" }, 500);
  }
  return null;
}
