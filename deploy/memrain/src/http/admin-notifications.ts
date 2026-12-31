/**
 * Admin routes for the owner's notifications:
 *
 *   GET  /admin/api/notifications[?all=1][&limit=1..500, default 200][&cursor=]
 *        list (open, or every kept one) with its total and next_cursor + badge counts + the morning digest's state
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
  countNotifications,
  listNotifications,
  markNotificationsRead,
  notificationSummary,
  syncNotifications,
  type NotificationKind,
} from "../core/notifications/store.ts";
import { notificationLabels, notificationSentence } from "../core/notifications/messages.ts";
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
import { decodeRowCursor, encodeRowCursor } from "../core/page-list-cursor.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { loadKek } from "../core/connectors/vault.ts";
import { telegramNotifyOn } from "../core/telegram/store.ts";
import { loadTelegramTarget, sendToChats } from "../core/telegram/notify.ts";

const MAX_IDS = 500;
const MAX_BODY = 16 * 1024;

/** What the owner can do about each kind, and on which page; the detail lives in `memrain doctor`. */
const HINTS: Record<NotificationKind, string> = {
  needs_reconnect: "Memrain may no longer read this account. Reconnect it on Connected accounts. What is saved stays, and reading goes on where it stopped.",
  deletions_held: "Some saved pages wait for your answer: their originals can no longer be opened, a folder choice left them out, or many passed the age limit at once. Keep or remove them on the account's row on Connected accounts. They stay until then.",
  items_held: "Some items of this account failed several times and are set aside. Try them again on the account's row on Connected accounts.",
  spend_path_paused: "One paid call cost more than was set aside for it, so this feature stopped spending. Resume it on Tasks, under Paused spending.",
  daemon_auto_paused: "This task failed five times in a row and paused itself. See why on Tasks, under Runs that failed or wait, then resume it.",
  write_gate_hold: "A text reads like orders to an AI, so searches do not show it. Decide whether to keep it out.",
  oauth_client_rejected: "The provider refuses the app Memrain signs in with: its secret has expired or is wrong, or the app was deleted. Save a new secret on Connected accounts, under Providers. The accounts need no reconnect; until then they try once an hour.",
  provider_access_open: "Memrain could not end an access at this provider itself. The command memrain connectors revocations lists it with the step to take: remove that app in the account's security settings at the provider, then mark it done (memrain connectors revocations clear <id>).",
  email_bouncing: "The mail server refused the morning digest for this address three times, so it is no longer sent there. Check the address in My settings, then switch it on again.",
  access_ending: "The provider ends access to this account soon, or already has. Reconnect it on Connected accounts, or paste a new token for GitHub. Disconnect it if you no longer need it.",
  webhook_failing: "The last meetings VoiceNotes sent could not be saved. Tasks says why, under Runs that failed or wait.",
  connector_stalled: "This account has not been read to the end for longer than it should. Reconnect it or try again on Connected accounts.",
  telegram_webhook_lost: "Telegram does not deliver messages to Memrain. Connect the bot again on Services. This is never sent through Telegram itself.",
  jobs_failing: "Many runs failed in the last hour. Tasks shows which ones and why, under Runs that failed or wait.",
  disk_low: "The server's disk is almost full, and saving stops when it is. The person who runs the server must free space or add more.",
  source_unread: "Something is saved here that no app may read, so apps answer as if it did not exist. Choose who may read it on Who can read what. If nobody should, hide the warning on Rules.",
  client_secret_ending: "Create a new secret at the provider and save it with its end date on Connected accounts, under Providers. The accounts need no reconnect.",
  folder_stopped: "Saved pages stay, but new and changed files do not arrive. The person who runs the server must connect the drive or share again. This closes by itself then.",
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
      return error === null ? json({ ok: true }) : json({ error, message: "The channel did not take the test message. Check that its address still works, then try again." }, 502);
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

/** The hint for a kind; an open secret reminder or folder problem says first what is wrong, which the list shows nowhere else. */
async function hintOf(engine: Engine, n: { kind: NotificationKind; ref: string; resolved_at: string | null }): Promise<string> {
  if ((n.kind !== "client_secret_ending" && n.kind !== "folder_stopped") || n.resolved_at !== null) return HINTS[n.kind];
  // Nothing in the panel can confirm it, so this one names the command.
  const hint = n.kind === "folder_stopped" && n.ref.startsWith("held:")
    ? `Searches still find those pages. Put the files back and this closes by itself. If they were deleted on purpose, the person who runs the server must confirm it there: memrain folder sync ${n.ref.slice(5)} --allow-mass-delete`
    : HINTS[n.kind];
  return `${await notificationSentence(engine, n, "alert")}. ${hint}`;
}

export async function handleAdminNotifications(req: Request, url: URL, engine: Engine, deps: { publicUrl?: string | undefined } = {}): Promise<Response | null> {
  const p = url.pathname;
  try {
    const channels = await handleChannels(req, p, engine, deps.publicUrl);
    if (channels) return channels;
    if (p === "/admin/api/notifications" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 200);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) return bad("limit must be a whole number from 1 to 500");
      const after = decodeRowCursor("notifications", url.searchParams.get("cursor"));
      if (after === null) return bad("invalid cursor");
      const webhook = await sync(engine);
      const includeResolved = url.searchParams.get("all") === "1";
      const rows = await listNotifications(engine, { includeResolved, limit: limit + 1, ...(after ? { after } : {}) });
      const notifications = rows.slice(0, limit);
      const last = notifications.at(-1);
      const labels = await notificationLabels(engine, notifications.map(n => n.id));
      const lapsed = await lapsedGrants(engine, notifications);
      const { external } = await channelsReport(engine, webhook);
      return json({
        summary: await notificationSummary(engine),
        webhook: { state: webhook },
        external_delivery: external,
        digest: await digestState(engine, null),
        total: await countNotifications(engine, includeResolved),
        next_cursor: rows.length > limit && last ? encodeRowCursor("notifications", { id: last.id, at: last.created_at }) : null,
        notifications: await Promise.all(notifications.map(async n => ({ ...n, label: labels.get(n.id) ?? null, hint: (n.kind === "needs_reconnect" ? lapsed.get(n.ref) : undefined) ?? await hintOf(engine, n) }))),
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
