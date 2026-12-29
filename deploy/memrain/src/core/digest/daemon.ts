/**
 * `digest` as a scheduled daemon: every morning at the digest time
 * (MEMRAIN_DIGEST_TIME, 07:00 unless set) in the digest time zone, the
 * scheduler queues one run for each person, and the run sends their digest to
 * their own destinations: confirmed Telegram chats, and the Slack, Teams,
 * Google Chat or email destinations they chose (core/digest/job.ts,
 * destinations.ts). Free: no model call.
 *
 * The clock is the brain's digest zone (MEMRAIN_DIGEST_TIMEZONE, else
 * MEMRAIN_TIMEZONE, else Europe/Berlin). Each target carries that schedule;
 * both settings are read on every tick, so a change made in the admin applies
 * at the next tick, without a restart. A cron or time zone on the daemon's
 * control row does not steer the digest.
 *
 * A run's target is the person, not a source: `operator` for the owner and
 * `member:<id>` for a member (the chat owner keys of core/chat/chat-access.ts),
 * so the scheduler's window id `daemon:digest:<person>:<window>` makes it one
 * run per person per local morning, and a morning missed by a restart is
 * caught up within the scheduler's catch-up age, once. The delivery record is
 * per person, local day and chat (job.ts), so a time or zone changed after
 * the day's digest went out queues a run that finds it sent and sends nothing.
 *
 * Who gets one: nobody unless MEMRAIN_DIGEST=1 and the daemon is enabled
 * (`memrain daemons enable digest`; it is off by default) with
 * MEMRAIN_DAEMONS=1. Then the owner, while the bot is connected and switched
 * on, the owner has a confirmed chat and has not sent `/digest off`; and each
 * enabled member with a personal source and a confirmed chat who sent
 * `/digest on`. The choice is the person's (members.digest_opt_in,
 * telegram_bot.owner_digest), whichever of their chats it was sent from. Every
 * condition is checked again when the run sends.
 */
import type { Engine } from "../engine/interface.ts";
import type { DaemonSpec, DaemonTarget } from "../daemons/registry.ts";
import { addDays } from "../daemons/cron.ts";
import { brainZone, validTimeZone } from "../local-time.ts";

export { validTimeZone };

export const DIGEST_JOB_KIND = "digest";
/** The brain's digest zone when neither MEMRAIN_DIGEST_TIMEZONE nor MEMRAIN_TIMEZONE names a valid one. */
export const DIGEST_TIMEZONE = "Europe/Berlin";
export const DEFAULT_DIGEST_TIME = "07:00";
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const OPERATOR_RECIPIENT = "operator";
const MEMBER_PREFIX = "member:";

/** MEMRAIN_DIGEST=1: the morning digest may be sent at all. */
export function digestFeatureOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMRAIN_DIGEST?.trim() === "1";
}

/** `HH:MM` (24-hour) as hour and minute; null for anything else. */
export function parseDigestTime(raw: string | null | undefined): { hour: number; minute: number } | null {
  const m = TIME_RE.exec(raw?.trim() ?? "");
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** The digest's local time (MEMRAIN_DIGEST_TIME), 07:00 when unset or not `HH:MM`. */
export function digestTime(env: NodeJS.ProcessEnv = process.env): string {
  const t = parseDigestTime(env.MEMRAIN_DIGEST_TIME);
  return t ? `${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}` : DEFAULT_DIGEST_TIME;
}

/** The brain's digest zone. */
export function digestTimeZone(env: NodeJS.ProcessEnv = process.env): string {
  return validTimeZone(env.MEMRAIN_DIGEST_TIMEZONE) ?? brainZone(env) ?? DIGEST_TIMEZONE;
}

/** The daily cron of the digest time. */
export function digestCron(env: NodeJS.ProcessEnv = process.env): string {
  const t = parseDigestTime(digestTime(env))!;
  return `${t.minute} ${t.hour} * * *`;
}

/** The member a recipient key names, null for the owner; undefined for a key that is neither. */
export function recipientMember(key: string): string | null | undefined {
  if (key === OPERATOR_RECIPIENT) return null;
  if (key.startsWith(MEMBER_PREFIX) && key.length > MEMBER_PREFIX.length) return key.slice(MEMBER_PREFIX.length);
  return undefined;
}

export function recipientKey(memberId: string | null): string {
  return memberId === null ? OPERATOR_RECIPIENT : `${MEMBER_PREFIX}${memberId}`;
}

/** Config key that holds the owner's digest switch while there is no telegram_bot row to hold it; saving a bot token moves it there. */
export const OWNER_DIGEST_KEY = "digest.owner_wanted";
/** The owner's digest switch: telegram_bot.owner_digest, or OWNER_DIGEST_KEY with no bot row; on until they switch it off. */
export const OWNER_DIGEST_SQL = `COALESCE((SELECT b.owner_digest FROM telegram_bot b WHERE b.id = 1),
  (SELECT c.value = 'true' FROM config c WHERE c.key = '${OWNER_DIGEST_KEY}'), true)`;

/**
 * Everyone who gets a digest, each with the schedule of their own morning, in
 * one query. Empty while MEMRAIN_DIGEST is off.
 */
export async function digestTargets(engine: Pick<Engine, "query">, env: NodeJS.ProcessEnv = process.env): Promise<DaemonTarget[]> {
  if (!digestFeatureOn(env)) return [];
  const r = await engine.query<{ recipient: string; tz: string | null }>(
    `SELECT $1::text AS recipient, NULL::text AS tz
      WHERE ${OWNER_DIGEST_SQL}
        AND (EXISTS (SELECT 1 FROM telegram_bot b WHERE b.id = 1 AND b.enabled AND b.connected_at IS NOT NULL)
             AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id IS NULL)
             OR EXISTS (SELECT 1 FROM digest_destinations d WHERE d.recipient = $1 AND d.type <> 'telegram' AND d.state = 'active'))
     UNION ALL
     SELECT $2::text || m.id, NULL::text FROM members m
      WHERE m.digest_opt_in AND m.status = 'enabled' AND m.personal_source_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id = m.id)
        AND EXISTS (SELECT 1 FROM telegram_bot b WHERE b.id = 1 AND b.enabled AND b.connected_at IS NOT NULL)
     ORDER BY 1`,
    [OPERATOR_RECIPIENT, MEMBER_PREFIX],
  );
  const cron = digestCron(env);
  const brainZone = digestTimeZone(env);
  return r.rows.map(row => ({ sourceId: row.recipient, schedule: { cron, timezone: validTimeZone(row.tz) ?? brainZone } }));
}

/**
 * Whether the person wants the digest: a member only after `/digest on`, the
 * owner until `/digest off`.
 */
export async function digestWanted(engine: Pick<Engine, "query">, memberId: string | null): Promise<boolean> {
  const r = memberId === null
    ? await engine.query<{ on: boolean }>(`SELECT ${OWNER_DIGEST_SQL} AS on`)
    : await engine.query<{ on: boolean }>(`SELECT digest_opt_in AS on FROM members WHERE id = $1`, [memberId]);
  return r.rows[0]?.on === true;
}

/** Record the person's choice. False when there is no such member. */
export async function setDigestWanted(engine: Pick<Engine, "query">, memberId: string | null, on: boolean): Promise<boolean> {
  if (memberId !== null) return (await engine.query(`UPDATE members SET digest_opt_in = $2 WHERE id = $1 RETURNING id`, [memberId, on])).rows.length > 0;
  const bot = await engine.query(`UPDATE telegram_bot SET owner_digest = $1, updated_at = now() WHERE id = 1 RETURNING id`, [on]);
  if (bot.rows.length === 0) {
    await engine.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [OWNER_DIGEST_KEY, String(on)]);
  }
  return true;
}

export const DIGEST_DAEMON: DaemonSpec = {
  name: "digest",
  kind: DIGEST_JOB_KIND,
  // Read on every use, so status pages show the time and zone set in the admin; each target carries its own (digestTargets).
  get schedule() {
    return { cron: digestCron(), timezone: digestTimeZone() };
  },
  settingsSchedule: true,
  lane: "short",
  paid: false,
  defaultEnabled: false,
  targets: (engine) => digestTargets(engine),
  timeoutMs: 5 * 60_000,
  spreadMs: 10 * 60_000,
  // A retry sends only to the chats whose delivery is not recorded as sent (job.ts).
  maxRetries: 2,
};

export const ADVICE_JOB_KIND = "digest_advice";
/** The advice is written this long before the person's digest, so a slow or failed model never holds the digest up. */
export const ADVICE_LEAD_MINUTES = 60;

/** MEMRAIN_DIGEST_ADVICE=1: a model may choose what the digest tells its reader to do first. */
export function adviceFeatureOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMRAIN_DIGEST_ADVICE?.trim() === "1";
}

const leadStart = (env: NodeJS.ProcessEnv): number => {
  const t = parseDigestTime(digestTime(env))!;
  return t.hour * 60 + t.minute - ADVICE_LEAD_MINUTES;
};

/** The daily cron of the advice run; for a digest in the first hour of the day it is late the evening before. */
export function adviceCron(env: NodeJS.ProcessEnv = process.env): string {
  const at = (leadStart(env) + 1440) % 1440;
  return `${at % 60} ${Math.floor(at / 60)} * * *`;
}

/** The day of the digest a run that fired on local day `date` is for. */
export const adviceDay = (date: string, env: NodeJS.ProcessEnv = process.env): string => (leadStart(env) < 0 ? addDays(date, 1) : date);

/** SQL: the person `recipient` wants the advice: the owner until they switch it off, anybody else only once they ask. */
export const adviceWantedSql = (recipient: string): string =>
  `COALESCE((SELECT a.wanted FROM digest_advice_prefs a WHERE a.recipient = ${recipient}), ${recipient} = '${OPERATOR_RECIPIENT}')`;

/** The advice and the switch of a member who is disabled or removed. */
export async function forgetAdvice(tx: Pick<Engine, "query">, memberId: string): Promise<void> {
  await tx.query(`DELETE FROM digest_advice WHERE recipient = $1`, [recipientKey(memberId)]);
  await tx.query(`DELETE FROM digest_advice_prefs WHERE recipient = $1`, [recipientKey(memberId)]);
}

/** Whoever gets a digest and wants the advice, before their morning. */
export async function adviceTargets(engine: Pick<Engine, "query">, env: NodeJS.ProcessEnv = process.env): Promise<DaemonTarget[]> {
  if (!adviceFeatureOn(env)) return [];
  const people = await digestTargets(engine, env);
  if (people.length === 0) return [];
  // scope: operator-only the scheduler queues one run per person; each run reads only that person's own sources
  const r = await engine.query<{ recipient: string }>(
    `SELECT x.r AS recipient FROM unnest($1::text[]) AS x(r) WHERE ${adviceWantedSql("x.r")}`, [people.map(p => p.sourceId)]);
  const wanted = new Set(r.rows.map(x => x.recipient));
  const cron = adviceCron(env);
  return people.filter(p => wanted.has(p.sourceId)).map(p => ({ sourceId: p.sourceId, schedule: { cron, timezone: p.schedule!.timezone } }));
}

/**
 * `digest_advice`: an hour before the digest a model chooses what its reader
 * should do first that day (core/digest/advice.ts). Paid: it waits for the
 * brain-wide daily cap and spends at most its own day cap. Off by default, and
 * needs MEMRAIN_DIGEST_ADVICE=1 as well.
 */
export const DIGEST_ADVICE_DAEMON: DaemonSpec = {
  name: "digest_advice",
  kind: ADVICE_JOB_KIND,
  get schedule() {
    return { cron: adviceCron(), timezone: digestTimeZone() };
  },
  settingsSchedule: true,
  lane: "long",
  paid: true,
  defaultCapUsdPerDay: 1,
  defaultEnabled: false,
  targets: (engine) => adviceTargets(engine),
  timeoutMs: 5 * 60_000,
  spreadMs: 20 * 60_000,
  // Once more after a failed model call; when that fails too the digest goes out without the advice.
  maxRetries: 1,
};
