/**
 * The `digest` job: one person's morning digest (content.ts, Telegram HTML;
 * a short "nothing waits for you" one on an empty day), sent to each of that
 * person's active destinations (destinations.ts, migration 251) and to no one
 * else's: their confirmed Telegram chats (the owner's are chats with no
 * member, a member's the chats that member linked), and for the owner the
 * Slack, Teams and Google Chat channels they ticked, and the email address
 * they chose. Outside Telegram the digest is rendered by render.ts and each
 * item links to its page in the admin, which needs a session
 * (http/digest-routes.ts).
 *
 * Under the digest go Done, No need and Later buttons for each numbered item its
 * reader may change (core/telegram/actions.ts), once Telegram delivers button
 * presses to this brain (webhook-health.ts ensureCallbackUpdates; until then
 * the digest goes out without them). A sent digest's message id and numbered
 * loop ids are recorded with it (migration 248), so a press or a reply acts on
 * exactly what that message listed.
 *
 * Delivery is recorded per destination and day in digest_deliveries (migrations 223, 251),
 * the day being the local day in the digest time zone:
 * `sending` before the Telegram call, `sent` or `failed` after it. A chat
 * recorded `sent` is never sent the day's digest again, so a retried or
 * caught-up run sends only what is missing. A call of unknown outcome (a
 * timeout, a 5xx, a mail server that went silent after the message) may have
 * delivered it: it ends as `failed` with the code `uncertain`, which no run of
 * that day sends again, on any destination.
 *
 * shortcut: a run that stops between the call and its record (a crash) leaves
 * `sending`, and a later run of the same day (the job retried, or a second
 * window) sends to a Telegram chat once more, so after a crash a chat can get
 * the same digest twice, never three times: a repeated digest is better than a
 * lost one. Revisit if Telegram ever takes a key that makes a send idempotent.
 * A webhook or email is not sent again even then: its row is closed as
 * `uncertain` by the person's next run.
 *
 * A permanent failure (a URL refused, a 4xx, a rejected address) counts on the
 * destination, which turns `failing` after three in a row (destinations.ts).
 *
 * A refusal known to be temporary and to have delivered nothing (RETRY_CODES:
 * a 503, a 429, a greylisted mail, no connection, a mail server that timed out
 * before it was given the message) puts the job back in the
 * queue once every destination was tried: after 5 minutes, then as long again
 * as the outage has lasted. Once the next try would come more than RETRY_FOR_MS
 * after the first, the job fails and names what got no digest.
 *
 * Every send takes the chat's send lease first (core/telegram/store.ts), whose
 * check is made right then, and builds the text again from the person's
 * access at that moment (so a grant or rule taken away mid-run reaches the
 * next chat): the bot still connected with the same token, the
 * chat still this person's and confirmed, the person still enabled and still
 * wanting the digest, the feature still on. A 429 is waited out (retry_after)
 * when short, otherwise the job goes back to the queue until then. Sends of
 * this process are paced to at most 25 a second, under Telegram's 30 per bot.
 */
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { DeferJobError, UnrecoverableJobError } from "../jobs/types.ts";
import { registerDaemonHandler } from "../daemons/scheduler.ts";
import { addDays, assertTimeZone, CronError, localDateTime } from "../daemons/cron.ts";
import { chatOwnerAccess } from "../chat/chat-access.ts";
import { sendFailure, telegramCall, TelegramError, telegramErrorCode } from "../telegram/api.ts";
import {
  botStatus, chatHolderLive, chatState, dropSendLease, loadBotToken, recordBotError, takeSendLease, TELEGRAM_SEND_TIMEOUT_MS,
  TelegramStateError,
} from "../telegram/store.ts";
import { digestItemLoops, digestItems, digestView, formatDigest, readDigest, shownLoops, type DigestData, type DigestView } from "./content.ts";
import { emailDigest, fitDigest, googleChatDigest, slackDigest, teamsDigest, type RenderLinks } from "./render.ts";
import {
  destinationOf, destinationsOf, itemUrl, listUrl, newItemRefs, publicBase, recordDestinationOutcome, syncTelegramDestinations,
  type Destination,
} from "./destinations.ts";
import {
  emailTransportConfigured, emailUnsubscribeUrl, recordEmailOutcome, sendDigestEmail, type DigestEmail, type EmailSendResult,
} from "./email-transport.ts";
import { sealedChannels, sendPayloadToChannel, type ChatSendOptions } from "../notifications/channels.ts";
import { actorFor, digestMarkup, visibleItems, type InlineKeyboard } from "../telegram/actions.ts";
import { markAsked } from "../loops/store.ts";
import { ensureCallbackUpdates } from "../telegram/webhook-health.ts";
import { DIGEST_DAEMON, DIGEST_TIMEZONE, digestFeatureOn, digestTimeZone, digestWanted, recipientKey, recipientMember } from "./daemon.ts";

/** Digest messages one process sends a second at most. */
export const DIGEST_SENDS_PER_SECOND = 25;
/** Delivery records are kept this long, then deleted by the person's next run. */
const KEEP_DAYS = 30;
/** A person's chats one run sends to at most (a person links far fewer). */
const MAX_CHATS = 50;
const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000];
/** A 429 waited out in the worker slot; a longer one puts the job back in the queue. */
const MAX_SLEEP_MS = 30_000;
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60_000;

/** Waited at least before a temporary refusal is tried again by the queue. */
const RETRY_MIN_MS = 5 * 60_000;
/** A morning digest is not worth sending later than this after its first try. */
const RETRY_FOR_MS = 3 * 60 * 60_000;
/** The recorded code of a send that may have arrived; claimDelivery never claims its row again. */
const UNCERTAIN = "uncertain";
/** Recorded codes of a send that reached nobody and may work later. `timeout` is an email's only (smtp.ts: before the message was written). */
const RETRY_CODES: ReadonlySet<string> = new Set([
  "telegram_unreachable", "telegram_rate_limited", "http_408", "http_429", "http_503",
  "dns_failed", "timeout", "connect_failed", "connection_closed", "network", "deferred",
]);

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spaces calls at least `gapMs` apart, across every caller sharing it. */
export class SendPacer {
  private next = 0;
  constructor(
    private readonly gapMs: number,
    private readonly clock: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = realSleep,
  ) {}

  async wait(): Promise<void> {
    const now = this.clock();
    const at = Math.max(now, this.next);
    this.next = at + this.gapMs;
    if (at > now) await this.sleep(at - now);
  }
}

/** The process-wide pacer of digest sends (one bot per brain). */
export const digestPacer = new SendPacer(Math.ceil(1000 / DIGEST_SENDS_PER_SECOND));

export interface DigestJobDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  pacer?: SendPacer;
  /** Waits before retrying a send that did not reach Telegram, or a 429 without retry_after. */
  retryDelaysMs?: readonly number[];
  /** Slack, Teams and Google Chat sends: a test passes a fake transport and lookup. */
  chat?: Pick<ChatSendOptions, "transport" | "lookup" | "timeoutMs">;
  /** What a channel has room for (render.ts): a test passes a smaller room, which no real text reaches. */
  fit?: typeof fitDigest;
  /** The email transport (core/email/); a test passes a fake. */
  email?: { configured: (env: NodeJS.ProcessEnv) => boolean; send: (engine: Engine, mail: DigestEmail) => Promise<EmailSendResult> };
}

/**
 * The local day and zone a run is for: its window's (`YYYY-MM-DDTHH:MM@zone`,
 * the person's own morning), else today on the `fallbackTz` clock.
 */
export function digestDay(window: unknown, now: Date, fallbackTz: string = DIGEST_TIMEZONE): { date: string; tz: string } {
  const m = typeof window === "string" ? /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}@(.+)$/.exec(window) : null;
  if (m) {
    try {
      return { date: m[1]!, tz: assertTimeZone(m[2]!) };
    } catch (e) {
      if (!(e instanceof CronError)) throw e;
    }
  }
  return { date: localDateTime(now, fallbackTz).date, tz: fallbackTz };
}

/** One delivery: a Telegram one is keyed by its chat (chatId), every other one by its destination. */
export interface Delivery {
  recipient: string; day: string; chatId?: string | null; destinationId?: number; items: number;
  loopIds?: readonly number[]; itemRefs?: readonly string[];
}

/** The column, and value, that names a delivery's row with its person and day. */
const keyOf = (d: Delivery): [string, string | number | null] =>
  d.chatId ? ["chat_id", d.chatId] : ["destination_id", d.destinationId ?? null];

/** A `sending` row younger than this may be a call still in flight (the send timeout is 10 s), so it is not claimed again. */
const IN_FLIGHT_S = 60;
/** A webhook's or email's `sending` row this old belongs to a run that died (an email send takes 90 s at most). */
const STRANDED_S = 120;

/**
 * Record `sending` before a call. Refused when the chat got the day's digest,
 * when two earlier calls may already have reached it (a `sending` row
 * found here is one such call): "done". A `sending` row young enough to be
 * another run's call still in flight (two runs of one local day: a time or
 * zone changed while the first was sending; or this job retried at once after
 * a failure) is "in_flight": the caller comes back once it no longer can be.
 * A delivery that ended `uncertain` is "done".
 * A Slack, Teams, Google Chat or email delivery left `sending` is never claimed
 * again ("done"): a webhook or a mail server gives no message to check, and
 * a second send would also void the item links of a first one that arrived.
 */
async function claimDelivery(engine: Engine, d: Delivery): Promise<"claimed" | "done" | "in_flight"> {
  const [col, val] = keyOf(d);
  const r = await engine.query(
    `INSERT INTO digest_deliveries (recipient, day, chat_id, destination_id, state, items, loop_ids, item_refs)
     VALUES ($1, $2::date, $3::bigint, $6::bigint, 'sending', $4, $5::bigint[], $7::text[])
     ON CONFLICT (recipient, day, ${col}) DO UPDATE SET
       unsure = digest_deliveries.unsure + CASE WHEN digest_deliveries.state = 'sending' THEN 1 ELSE 0 END,
       state = 'sending', attempts = digest_deliveries.attempts + 1, items = EXCLUDED.items, loop_ids = EXCLUDED.loop_ids,
       item_refs = EXCLUDED.item_refs, destination_id = COALESCE(digest_deliveries.destination_id, EXCLUDED.destination_id),
       message_id = NULL, error = NULL, updated_at = now()
     WHERE digest_deliveries.state <> 'sent'${d.chatId ? "" : " AND digest_deliveries.state <> 'sending'"}
       AND NOT (digest_deliveries.state = 'sending' AND digest_deliveries.updated_at > now() - make_interval(secs => ${IN_FLIGHT_S}))
       AND digest_deliveries.unsure + CASE WHEN digest_deliveries.state = 'sending' THEN 1 ELSE 0 END < 2
       AND digest_deliveries.error IS DISTINCT FROM '${UNCERTAIN}'
     RETURNING attempts`,
    [d.recipient, d.day, d.chatId ?? null, d.items, [...(d.loopIds ?? [])], d.destinationId ?? null, [...(d.itemRefs ?? [])]],
  );
  if (r.rows.length > 0) return "claimed";
  if (!d.chatId) return "done";
  const young = await engine.query(
    `SELECT 1 FROM digest_deliveries WHERE recipient = $1 AND day = $2::date AND ${col} = $3::bigint
        AND state = 'sending' AND unsure < 2 AND updated_at > now() - make_interval(secs => ${IN_FLIGHT_S})`,
    [d.recipient, d.day, val],
  );
  return young.rows.length > 0 ? "in_flight" : "done";
}

/**
 * Record a call's outcome, and a sent digest's Telegram message id; only a row
 * still `sending` moves, so a late outcome never undoes another run's `sent`.
 */
export async function settleDelivery(
  engine: Pick<Engine, "query">, d: Delivery, state: "sent" | "failed", error: string | null, messageId: number | null = null,
): Promise<void> {
  const [col, val] = keyOf(d);
  const fallback = d.chatId ? "telegram_failed" : "send_failed";
  await engine.query(
    `UPDATE digest_deliveries SET state = $4::text, error = $5, sent_at = CASE WHEN $4::text = 'sent' THEN now() END, message_id = $6, updated_at = now()
      WHERE recipient = $1 AND day = $2::date AND ${col} = $3::bigint AND state = 'sending'`,
    [d.recipient, d.day, val, state, error !== null && /^[a-z0-9_]{1,40}$/.test(error) ? error : error === null ? null : fallback, messageId],
  );
}

/** Record a digest as sent together with what it asked: one without the other would ask twice, or never close. */
const settleSent = (engine: Engine, d: Delivery, asks: readonly number[], messageId: number | null = null): Promise<void> =>
  engine.transaction(async (tx) => {
    await settleDelivery(tx, d, "sent", null, messageId);
    await markAsked(tx, asks);
  });

export type ChatOutcome = "sent" | "already" | "revoked" | "unsure" | "retry" | "failed" | "not_configured";

/** The digest as the person may read it right now; null when the person may no longer read. An empty day is a short message. */
type BuildDigest = () => Promise<{ text: string; items: number; loopIds: number[]; asks: number[]; markup: InlineKeyboard | null } | null>;

async function sendToChat(
  engine: Engine, d: Omit<Delivery, "items"> & { chatId: string }, token: string, build: BuildDigest, allowed: (tx: Engine) => Promise<boolean>, deps: DigestJobDeps,
): Promise<ChatOutcome> {
  const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 0; ; attempt++) {
    // Pace first, so every check below is as close to the call as it can be: lease check, fresh build, claim, send.
    await (deps.pacer ?? digestPacer).wait();
    const lease = await takeSendLease(engine, d.chatId, allowed);
    if (lease === null) return "revoked";
    // Built again for this very send, from the person's access now: a grant, folder rule or lineage change
    // made while earlier chats were sent reaches this one.
    const built = await build();
    if (built === null) {
      await dropSendLease(engine, lease);
      return "revoked";
    }
    const text = built.text;
    const delivery: Delivery = { ...d, items: built.items, loopIds: built.loopIds };
    const claim = await claimDelivery(engine, delivery);
    if (claim !== "claimed") {
      await dropSendLease(engine, lease);
      // Back in the queue until that call can no longer be in flight; chats recorded `sent` are skipped then.
      if (claim === "in_flight") throw new DeferJobError(new Date((deps.now?.() ?? new Date()).getTime() + IN_FLIGHT_S * 1000), "digest_in_flight");
      return "already";
    }
    let failure: unknown = null;
    let messageId: number | null = null;
    try {
      const sent = await telegramCall<{ message_id?: unknown }>(token, "sendMessage", {
        chat_id: d.chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(built.markup !== null ? { reply_markup: built.markup } : {}),
      }, {
        timeoutMs: TELEGRAM_SEND_TIMEOUT_MS,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      if (typeof sent?.message_id === "number" && Number.isSafeInteger(sent.message_id)) messageId = sent.message_id;
    } catch (e) {
      failure = e;
    }
    if (failure === null) {
      await settleSent(engine, delivery, built.asks, messageId);
      await dropSendLease(engine, lease);
      return "sent";
    }
    const code = telegramErrorCode(failure);
    const kind = sendFailure(failure);
    if (kind === "uncertain") {
      // It may still arrive: never sent again, and the lease runs out on its own.
      await settleDelivery(engine, delivery, "failed", UNCERTAIN);
      await recordBotError(engine, code);
      return "unsure";
    }
    await settleDelivery(engine, delivery, "failed", code);
    await dropSendLease(engine, lease);
    if (kind === "rate_limited") {
      const retryAfter = failure instanceof TelegramError ? failure.retryAfterSeconds : null;
      const wait = Math.min(retryAfter !== null ? retryAfter * 1000 : delays[attempt] ?? delays.at(-1) ?? 1000, MAX_RATE_LIMIT_WAIT_MS);
      if (wait > MAX_SLEEP_MS) throw new DeferJobError(new Date((deps.now?.() ?? new Date()).getTime() + wait), "telegram_rate_limited");
      if (attempt < delays.length) {
        await sleep(wait);
        continue;
      }
    } else if (failure instanceof TelegramError && failure.code === "telegram_unreachable" && attempt < delays.length) {
      await sleep(delays[attempt]!);
      continue;
    }
    await recordBotError(engine, code);
    return RETRY_CODES.has(code) ? "retry" : "failed";
  }
}

/** The person's confirmed chats whose digest destination is active: the owner's have no member. */
async function personChats(engine: Engine, memberId: string | null): Promise<Array<{ chatId: string; destinationId: number }>> {
  const r = await engine.query<{ chat_id: string; dest: number | string }>(
    `SELECT c.chat_id::text AS chat_id, d.id AS dest FROM telegram_chats c
       JOIN digest_destinations d ON d.type = 'telegram' AND d.chat_id = c.chat_id AND d.recipient = $2 AND d.state = 'active'
      WHERE c.state = 'approved' AND c.member_id IS NOT DISTINCT FROM $1::text
      ORDER BY c.chat_id LIMIT ${MAX_CHATS}`,
    [memberId, recipientKey(memberId)],
  );
  return r.rows.map(row => ({ chatId: row.chat_id, destinationId: Number(row.dest) }));
}

/** The destination is still this person's and active. */
async function destinationActive(tx: Pick<Engine, "query">, id: number, recipient: string): Promise<boolean> {
  return (await destinationOf(tx, recipient, id))?.state === "active";
}

/** The person may get a digest in `chatId` right now, from the bot holding `token`. */
async function mayReceive(
  tx: Engine, chatId: string, destinationId: number, memberId: string | null, token: string, env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!digestFeatureOn(env)) return false;
  if (!(await destinationActive(tx, destinationId, recipientKey(memberId)))) return false;
  const chat = await chatState(tx, chatId);
  if (chat.state !== "approved" || chat.memberId !== memberId) return false;
  const bot = await botStatus(tx);
  if (!bot.enabled || !bot.connected) return false;
  if (!(await digestWanted(tx, memberId)) || !(await chatHolderLive(tx, memberId))) return false;
  try {
    return (await loadBotToken(tx, env)) === token;
  } catch (e) {
    if (e instanceof TelegramStateError) return false;
    throw e;
  }
}

/** The bot's token while Telegram can send; null when the bot is off. */
async function telegramToken(engine: Engine, env: NodeJS.ProcessEnv): Promise<string | null> {
  const bot = await botStatus(engine);
  if (!bot.enabled || !bot.connected) return null;
  try {
    return await loadBotToken(engine, env);
  } catch (e) {
    if (e instanceof TelegramStateError) return null;
    throw e;
  }
}

/** The view and item list one non-Telegram send renders, from the person's access now; null when they may no longer read. */
type BuildView = () => Promise<{ view: DigestView; items: number; numbered: Array<{ n: number; id: number }>; asks: number[] } | null>;

/** Codes of a Slack, Teams or Google Chat send that may have reached the service (a gateway's 5xx too): never sent again. */
const uncertainChatCode = (code: string) => code === "timeout" || code === "network" || (/^http_5\d\d$/.test(code) && code !== "http_503");
/** Codes that will fail the same way tomorrow: they count toward `failing`. */
const permanentChatCode = (code: string) =>
  code === "bad_url" || code === "private_address" || code === "vault_unreadable" || (/^http_4\d\d$/.test(code) && code !== "http_429" && code !== "http_408");
/**
 * One digest to one Slack, Teams, Google Chat or email destination: the same
 * claim and record as a Telegram chat, without buttons; its items link to
 * their pages in the admin.
 */
async function sendToDestination(
  engine: Engine, dest: Destination, d: { recipient: string; day: string }, memberId: string | null, build: BuildView,
  env: NodeJS.ProcessEnv, deps: DigestJobDeps,
): Promise<ChatOutcome> {
  const email = deps.email ?? { configured: emailTransportConfigured, send: sendDigestEmail };
  if (dest.type === "email" && !email.configured(env)) return "not_configured";
  // Checked right before the send, as for a chat: feature on, person still wanting it and live, destination still active.
  if (!digestFeatureOn(env) || !(await digestWanted(engine, memberId)) || !(await chatHolderLive(engine, memberId))
    || !(await destinationActive(engine, dest.id, d.recipient))) return "revoked";
  let to: string | null = null;
  if (dest.type === "email") {
    to = dest.email;
    if (!to) return "revoked";
  }
  const channel = dest.channelId === null ? null : (await sealedChannels(engine, dest.channelId))[0] ?? null;
  if (dest.type !== "email" && channel === null) return "revoked";
  const built = await build();
  if (built === null) return "revoked";
  const base = publicBase(env);
  const refs = newItemRefs(built.numbered.length);
  const refOf = new Map(built.numbered.map((x, i) => [x.n, refs[i]!]));
  const links: RenderLinks = {
    item: (n) => (refOf.has(n) ? itemUrl(base, refOf.get(n)!) : null),
    list: listUrl(base),
  };
  // Only what the message has room for was shown, and so asked.
  const view = dest.type === "email" || dest.type === "telegram" ? built.view : (deps.fit ?? fitDigest)(dest.type, built.view, links);
  const shown = built.numbered.filter(x => view.lists.some(l => l.items.some(i => i.n === x.n)));
  const delivery: Delivery = {
    ...d, destinationId: dest.id, items: built.items, loopIds: shown.map(x => x.id), itemRefs: shown.map(x => refOf.get(x.n)!),
  };
  const claim = await claimDelivery(engine, delivery);
  if (claim !== "claimed") return "already";

  let result: { ok: true } | { ok: false; code: string; permanent: boolean; uncertain: boolean };
  if (dest.type === "email") {
    const unsubscribe = await emailUnsubscribeUrl(engine, dest.id, to!, env);
    if (unsubscribe === null) {
      result = { ok: false, code: "public_url_missing", permanent: false, uncertain: false };
    } else {
      const mail = emailDigest(view, links);
      const r = await email.send(engine, { to: to!, subject: mail.subject, html: mail.html, text: mail.text, unsubscribeUrl: unsubscribe });
      result = r.ok ? r : { ...r, uncertain: r.code === UNCERTAIN };
    }
  } else {
    const payload = dest.type === "slack" ? slackDigest(view, links)
      : dest.type === "teams" ? teamsDigest(view, links) : googleChatDigest(view, links);
    const code = await sendPayloadToChannel(channel!, payload, { env, ...deps.chat });
    result = code === null ? { ok: true } : { ok: false, code, permanent: permanentChatCode(code), uncertain: uncertainChatCode(code) };
  }
  // Email refusals are counted by the email transport alone (email_bounces); webhook failures here (failing).
  if (result.ok) {
    await settleSent(engine, delivery, built.asks.filter(id => shown.some(x => x.id === id)));
    await recordDestinationOutcome(engine, dest.id, { ok: true });
    if (dest.type === "email") await recordEmailOutcome(engine, dest.id, { ok: true });
    return "sent";
  }
  if (result.uncertain) {
    // It may still arrive: no run sends it again (claimDelivery), and the person sees why.
    await settleDelivery(engine, delivery, "failed", UNCERTAIN);
    await recordDestinationOutcome(engine, dest.id, { ok: false, code: UNCERTAIN, permanent: false });
    return "unsure";
  }
  await settleDelivery(engine, delivery, "failed", result.code);
  if (dest.type === "email") await recordEmailOutcome(engine, dest.id, result);
  if (dest.type !== "email" || !result.permanent) await recordDestinationOutcome(engine, dest.id, result);
  return !result.permanent && RETRY_CODES.has(result.code) ? "retry" : "failed";
}

/** The day's failed deliveries of one person: destination, code and how long ago the first try was, on the database's clock. */
async function failedDeliveries(engine: Engine, recipient: string, day: string): Promise<Array<{ dest: number; error: string; ageMs: number }>> {
  const r = await engine.query<{ dest: number | string; error: string | null; age_ms: number | string }>(
    `SELECT destination_id AS dest, error, floor(extract(epoch FROM now() - created_at) * 1000) AS age_ms
       FROM digest_deliveries WHERE recipient = $1 AND day = $2::date AND state = 'failed' AND destination_id IS NOT NULL ORDER BY destination_id`,
    [recipient, day],
  );
  return r.rows.map(x => ({ dest: Number(x.dest), error: x.error ?? "", ageMs: Number(x.age_ms) }));
}

/** One person's digest for the run's day. */
export async function runDigestJob(
  engine: Engine, payload: Record<string, unknown>, deps: DigestJobDeps = {}, signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const env = deps.env ?? process.env;
  const recipient = typeof payload.sourceId === "string" ? payload.sourceId : "";
  const memberId = recipientMember(recipient);
  if (memberId === undefined) throw new UnrecoverableJobError("refused: digest: the target is not a person");
  const { date, tz } = digestDay(payload.window, deps.now?.() ?? new Date(), digestTimeZone(env));
  const skip = (why: string) => ({ recipient, day: date, skipped: why });
  if (!digestFeatureOn(env)) return skip("feature_off");
  if (!(await digestWanted(engine, memberId))) return skip("not_wanted");
  if (!(await chatHolderLive(engine, memberId))) return skip("person_not_live");
  const token = await telegramToken(engine, env);
  if (token !== null) await syncTelegramDestinations(engine, memberId);
  const chats = token !== null ? await personChats(engine, memberId) : [];
  const others = (await destinationsOf(engine, recipient)).filter(d => d.type !== "telegram" && d.state === "active");
  if (chats.length === 0 && others.length === 0) return skip(token === null ? "bot_off" : "no_chat");

  let buttons = false;
  const read = async () => {
    const access = await chatOwnerAccess(engine, recipient);
    return access.live ? readDigest(engine, access, date, tz, { reader: memberId, now: deps.now?.() ?? new Date() }) : null;
  };
  // The promises a delivered digest asked "Still open?" about: they leave the list some days after.
  const asksOf = (data: DigestData) => shownLoops(data).ask.flatMap((l) => (l.id !== undefined ? [l.id] : []));
  const build: BuildDigest = async () => {
    const data = await read();
    if (data === null) return null;
    const text = formatDigest(data, date, tz, listUrl(publicBase(env)));
    const shown = visibleItems(digestItemLoops(data), text);
    // The buttons offer only what the person may change; the server checks again on every press.
    const actor = buttons ? await actorFor(engine, memberId) : null;
    return {
      text, items: digestItems(data),
      loopIds: shown.flatMap((l) => (l.id !== undefined ? [l.id] : [])),
      asks: asksOf(data).filter((id) => shown.some((l) => l.id === id)),
      markup: actor !== null ? digestMarkup(shown, actor.writeScope) : null,
    };
  };
  const buildView: BuildView = async () => {
    const data = await read();
    if (data === null) return null;
    const numbered = digestItemLoops(data).flatMap((l, i) => (l.id !== undefined ? [{ n: i + 1, id: l.id }] : []));
    return { view: digestView(data, date, tz), items: digestItems(data), numbered, asks: asksOf(data) };
  };
  const first = await build();
  if (first === null) return skip("person_not_live");
  if (token !== null && chats.length > 0 && first.loopIds.length > 0) {
    buttons = await ensureCallbackUpdates(engine, token, { publicUrl: env.MEMRAIN_PUBLIC_URL, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  }

  await engine.query(`DELETE FROM digest_deliveries WHERE recipient = $1 AND day < $2::date`, [recipient, addDays(date, -KEEP_DAYS)]);
  // What a crash left `sending` and no run will claim: a webhook or an email, or any chat of an earlier day.
  await engine.query(
    `UPDATE digest_deliveries SET state = 'failed', error = '${UNCERTAIN}', updated_at = now()
      WHERE recipient = $1 AND state = 'sending' AND (chat_id IS NULL OR day < $2::date) AND updated_at < now() - make_interval(secs => ${STRANDED_S})`,
    [recipient, date],
  );
  // A run that comes back for a temporary refusal leaves today's final ones alone: asked again they would count twice.
  const before = await failedDeliveries(engine, recipient, date);
  const final = new Set(before.some(f => RETRY_CODES.has(f.error)) ? before.filter(f => !RETRY_CODES.has(f.error)).map(f => f.dest) : []);
  const retry = new Set<number>();
  let later: DeferJobError | null = null;
  const outcomes: Record<string, ChatOutcome> = {};
  for (const { chatId, destinationId } of chats) {
    // Stopped (a shutdown): the queue runs the job again, and chats recorded `sent` are skipped then.
    if (signal?.aborted) throw new Error("digest: stopped before every chat was sent");
    if (final.has(destinationId)) {
      outcomes[chatId] = "failed";
      continue;
    }
    try {
      outcomes[chatId] = await sendToChat(engine, { recipient, day: date, chatId, destinationId }, token!, build,
        (tx) => mayReceive(tx, chatId, destinationId, memberId, token!, env), deps);
    } catch (e) {
      // Telegram asks to wait, or an earlier call may be in flight: the other destinations still get theirs now.
      if (!(e instanceof DeferJobError)) throw e;
      if (later === null || e.until > later.until) later = e;
      if (e.message === "telegram_rate_limited") break;
      continue;
    }
    if (outcomes[chatId] === "retry") retry.add(destinationId);
  }
  const elsewhere: Record<string, ChatOutcome> = {};
  for (const dest of others) {
    if (signal?.aborted) throw new Error("digest: stopped before every destination was sent");
    const outcome = final.has(dest.id) ? "failed"
      : await sendToDestination(engine, dest, { recipient, day: date }, memberId, buildView, env, deps);
    elsewhere[`${dest.type}:${dest.id}`] = outcome;
    if (outcome === "retry") retry.add(dest.id);
  }
  const waiting = retry.size === 0 ? [] : (await failedDeliveries(engine, recipient, date)).filter(f => retry.has(f.dest));
  if (waiting.length > 0) {
    const elapsed = Math.max(...waiting.map(f => f.ageMs));
    const wait = Math.max(RETRY_MIN_MS, elapsed);
    if (elapsed + wait <= RETRY_FOR_MS) {
      const until = new Date((deps.now?.() ?? new Date()).getTime() + wait);
      later = new DeferJobError(later !== null && later.until > until ? later.until : until, "digest_retry");
    } else if (later === null) {
      const typeOf = new Map(others.map(d => [d.id, d.type]));
      throw new UnrecoverableJobError(`digest: not delivered: ${waiting.map(f => `${typeOf.get(f.dest) ?? "telegram"}:${f.dest} ${f.error}`).join(", ")}`);
    }
  }
  if (later !== null) throw later;
  return { recipient, day: date, items: first.items, chats: outcomes, ...(others.length > 0 ? { destinations: elsewhere } : {}) };
}

/** Accept the `digest` kind in this process; serve calls this at boot. */
export function registerDigestDaemon(engine: Engine, deps: DigestJobDeps = {}): void {
  registerDaemonHandler(engine, DIGEST_DAEMON, (payload, ctx) => runDigestJob(engine, payload, deps, ctx.signal), deps.env ? { env: deps.env } : {});
}
