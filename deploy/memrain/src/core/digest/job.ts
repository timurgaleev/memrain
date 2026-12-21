/**
 * The `digest` job: one person's morning digest (content.ts, Telegram HTML;
 * a short "nothing waits for you" one on an empty day), sent to each of that
 * person's confirmed Telegram chats and to no one else's. The owner's
 * digest goes to chats with no member; a member's to chats that member
 * linked.
 *
 * Under the digest go Not needed and Done buttons for each numbered item its
 * reader may change (core/telegram/actions.ts), once Telegram delivers button
 * presses to this brain (webhook-health.ts ensureCallbackUpdates; until then
 * the digest goes out without them). A sent digest's message id and numbered
 * loop ids are recorded with it (migration 248), so a press or a reply acts on
 * exactly what that message listed.
 *
 * Delivery is recorded per chat and day in digest_deliveries (migration 223),
 * the day being the person's local day (their own zone, migration 249):
 * `sending` before the Telegram call, `sent` or `failed` after it. A chat
 * recorded `sent` is never sent the day's digest again, so a retried or
 * caught-up run sends only what is missing. A run that stops between the call
 * and its record (a crash), or a call of unknown outcome (a timeout, a 5xx),
 * leaves `sending`: Telegram may have delivered it. The run itself never
 * calls again for that chat (an unknown outcome ends the chat's turn and the
 * job still succeeds); only a later run of the same day (the job retried
 * after a crash, or a second window) may, once. So a digest reaches a chat
 * twice in the worst case, never more.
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
import { ALL, envSwitches, readControlsFor, resolveControl } from "../daemons/controls.ts";
import { addDays, assertTimeZone, CronError, localDateTime } from "../daemons/cron.ts";
import { chatOwnerAccess } from "../chat/chat-access.ts";
import { sendFailure, telegramCall, TelegramError, telegramErrorCode } from "../telegram/api.ts";
import {
  botStatus, chatHolderLive, chatState, dropSendLease, loadBotToken, recordBotError, takeSendLease, TELEGRAM_SEND_TIMEOUT_MS,
  TelegramStateError,
} from "../telegram/store.ts";
import { digestItemLoops, digestItems, formatDigest, readDigest } from "./content.ts";
import { actorFor, digestMarkup, visibleItems, type InlineKeyboard } from "../telegram/actions.ts";
import { ensureCallbackUpdates } from "../telegram/webhook-health.ts";
import { DIGEST_DAEMON, DIGEST_TIMEZONE, digestFeatureOn, digestTimeZone, digestWanted, recipientMember } from "./daemon.ts";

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

export interface Delivery { recipient: string; day: string; chatId: string; items: number; loopIds?: readonly number[] }

/** A `sending` row younger than this may be a call still in flight (the send timeout is 10 s), so it is not claimed again. */
const IN_FLIGHT_S = 60;

/**
 * Record `sending` before a call. Refused when the chat got the day's digest,
 * when two earlier calls may already have reached it (a `sending` row
 * found here is one such call): "done". A `sending` row young enough to be
 * another run's call still in flight (two runs of one local day: a time or
 * zone changed while the first was sending; or this job retried at once after
 * a failure) is "in_flight": the caller comes back once it no longer can be.
 */
async function claimDelivery(engine: Engine, d: Delivery): Promise<"claimed" | "done" | "in_flight"> {
  const r = await engine.query(
    `INSERT INTO digest_deliveries (recipient, day, chat_id, state, items, loop_ids) VALUES ($1, $2::date, $3::bigint, 'sending', $4, $5::bigint[])
     ON CONFLICT (recipient, day, chat_id) DO UPDATE SET
       unsure = digest_deliveries.unsure + CASE WHEN digest_deliveries.state = 'sending' THEN 1 ELSE 0 END,
       state = 'sending', attempts = digest_deliveries.attempts + 1, items = EXCLUDED.items, loop_ids = EXCLUDED.loop_ids,
       message_id = NULL, error = NULL, updated_at = now()
     WHERE digest_deliveries.state <> 'sent'
       AND NOT (digest_deliveries.state = 'sending' AND digest_deliveries.updated_at > now() - make_interval(secs => ${IN_FLIGHT_S}))
       AND digest_deliveries.unsure + CASE WHEN digest_deliveries.state = 'sending' THEN 1 ELSE 0 END < 2
     RETURNING attempts`,
    [d.recipient, d.day, d.chatId, d.items, [...(d.loopIds ?? [])]],
  );
  if (r.rows.length > 0) return "claimed";
  const young = await engine.query(
    `SELECT 1 FROM digest_deliveries WHERE recipient = $1 AND day = $2::date AND chat_id = $3::bigint
        AND state = 'sending' AND unsure < 2 AND updated_at > now() - make_interval(secs => ${IN_FLIGHT_S})`,
    [d.recipient, d.day, d.chatId],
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
  await engine.query(
    `UPDATE digest_deliveries SET state = $4::text, error = $5, sent_at = CASE WHEN $4::text = 'sent' THEN now() END, message_id = $6, updated_at = now()
      WHERE recipient = $1 AND day = $2::date AND chat_id = $3::bigint AND state = 'sending'`,
    [d.recipient, d.day, d.chatId, state, error !== null && /^[a-z0-9_]{1,40}$/.test(error) ? error : error === null ? null : "telegram_failed", messageId],
  );
}

export type ChatOutcome = "sent" | "already" | "revoked" | "unsure" | "failed";

/** The digest as the person may read it right now; null when the person may no longer read. An empty day is a short message. */
type BuildDigest = () => Promise<{ text: string; items: number; loopIds: number[]; markup: InlineKeyboard | null } | null>;

async function sendToChat(
  engine: Engine, d: Omit<Delivery, "items">, token: string, build: BuildDigest, allowed: (tx: Engine) => Promise<boolean>, deps: DigestJobDeps,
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
      await settleDelivery(engine, delivery, "sent", null, messageId);
      await dropSendLease(engine, lease);
      return "sent";
    }
    const code = telegramErrorCode(failure);
    const kind = sendFailure(failure);
    if (kind === "uncertain") {
      // It may still arrive: the row stays `sending` and the lease runs out on its own.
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
    return "failed";
  }
}

/** The person's confirmed chats: the owner's have no member. */
async function personChats(engine: Engine, memberId: string | null): Promise<string[]> {
  const r = await engine.query<{ chat_id: string }>(
    `SELECT chat_id::text AS chat_id FROM telegram_chats WHERE state = 'approved' AND member_id IS NOT DISTINCT FROM $1::text
      ORDER BY chat_id LIMIT ${MAX_CHATS}`,
    [memberId],
  );
  return r.rows.map(row => row.chat_id);
}

/** The person may get a digest in `chatId` right now, from the bot holding `token`. */
async function mayReceive(tx: Engine, chatId: string, memberId: string | null, token: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (!digestFeatureOn(env)) return false;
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
  const bot = await botStatus(engine);
  if (!bot.enabled || !bot.connected) return skip("bot_off");
  let token: string;
  try {
    token = await loadBotToken(engine, env);
  } catch (e) {
    if (e instanceof TelegramStateError) return skip("bot_off");
    throw e;
  }
  if (!(await digestWanted(engine, memberId))) return skip("not_wanted");
  if (!(await chatHolderLive(engine, memberId))) return skip("person_not_live");
  const chats = await personChats(engine, memberId);
  if (chats.length === 0) return skip("no_chat");
  let buttons = false;
  const build: BuildDigest = async () => {
    const access = await chatOwnerAccess(engine, recipient);
    if (!access.live) return null;
    const data = await readDigest(engine, access, date, tz, { reader: memberId });
    const text = formatDigest(data, date, tz);
    const shown = visibleItems(digestItemLoops(data), text);
    // The buttons offer only what the person may change; the server checks again on every press.
    const actor = buttons ? await actorFor(engine, memberId) : null;
    return {
      text, items: digestItems(data),
      loopIds: shown.flatMap((l) => (l.id !== undefined ? [l.id] : [])),
      markup: actor !== null ? digestMarkup(shown, actor.writeScope) : null,
    };
  };
  const first = await build();
  if (first === null) return skip("person_not_live");
  if (first.loopIds.length > 0) {
    buttons = await ensureCallbackUpdates(engine, token, { publicUrl: env.MEMRAIN_PUBLIC_URL, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  }

  await engine.query(`DELETE FROM digest_deliveries WHERE recipient = $1 AND day < $2::date`, [recipient, addDays(date, -KEEP_DAYS)]);
  const outcomes: Record<string, ChatOutcome> = {};
  for (const chatId of chats) {
    // Stopped (a shutdown): the queue runs the job again, and chats recorded `sent` are skipped then.
    if (signal?.aborted) throw new Error("digest: stopped before every chat was sent");
    outcomes[chatId] = await sendToChat(engine, { recipient, day: date, chatId }, token, build,
      (tx) => mayReceive(tx, chatId, memberId, token, env), deps);
  }
  return { recipient, day: date, items: first.items, chats: outcomes };
}

/** When a digest was last delivered to anyone, or null. */
export async function lastDigestSentAt(engine: Pick<Engine, "query">): Promise<string | null> {
  const r = await engine.query<{ at: unknown }>(`SELECT max(sent_at) AS at FROM digest_deliveries WHERE state = 'sent'`);
  const at = r.rows[0]?.at;
  if (at === null || at === undefined) return null;
  const t = at instanceof Date ? at.getTime() : Date.parse(String(at));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/**
 * The admin's one line: whether digests go out (MEMRAIN_DIGEST=1, the
 * scheduler on, the daemon enabled and not paused) and when one last did.
 */
export async function digestStatus(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<{ on: boolean; last_sent_at: string | null }> {
  const ctl = resolveControl(await readControlsFor(engine, DIGEST_DAEMON.name), DIGEST_DAEMON.name, ALL);
  const on = digestFeatureOn(env) && envSwitches(env).on && !envSwitches(env).disabled.has(DIGEST_DAEMON.name)
    && ctl.pausedBy === null && (ctl.enabled ?? DIGEST_DAEMON.defaultEnabled);
  return { on, last_sent_at: await lastDigestSentAt(engine) };
}

/** Accept the `digest` kind in this process; serve calls this at boot. */
export function registerDigestDaemon(engine: Engine, deps: DigestJobDeps = {}): void {
  registerDaemonHandler(engine, DIGEST_DAEMON, (payload, ctx) => runDigestJob(engine, payload, deps, ctx.signal), deps.env ? { env: deps.env } : {});
}
