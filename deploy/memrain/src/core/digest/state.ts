/**
 * Whether one person's morning digest goes out, as the scheduler itself would
 * decide it: the one answer every page shows (Features, Notifications,
 * Background tasks). It reads the control that holds for that person (their
 * own row before the task's), never the task's row alone, so a page cannot
 * say "off" while a digest is sent.
 */
import type { Engine } from "../engine/interface.ts";
import { DAEMON_LOCK_ID, envSwitches, readControlsFor, resolveControl, type DaemonControlRow } from "../daemons/controls.ts";
import { nextFire, parseCron } from "../daemons/cron.ts";
import { inspectLock, isLockHolderLive } from "../db-lock.ts";
import { brainDailyCapUsd } from "../budget.ts";
import { adviceFeatureOn, DIGEST_ADVICE_DAEMON, DIGEST_DAEMON, digestCron, digestFeatureOn, digestTimeZone, digestWanted, recipientKey } from "./daemon.ts";
import { emailTransportConfigured } from "./email-transport.ts";
import { httpsOrigin } from "../email/unsubscribe.ts";

/** What keeps a digest from going out, the first that holds. */
export type DigestBlocker =
  /** "Send it" is off for the brain (MEMRAIN_DIGEST). */
  | "feature_off"
  /** The person switched theirs off (or never on). */
  | "not_wanted"
  /** Nowhere to send it: no linked chat, channel or email switched on, or the person may not sign in. */
  | "no_destination"
  /** Background tasks are off on the server (MEMRAIN_DAEMONS, MEMRAIN_DAEMONS_DISABLED). */
  | "scheduler_off"
  /** The digest task is switched off, for everyone or for this person. */
  | "task_off"
  /** The digest task, or every task, is paused. */
  | "task_paused";

export interface DigestState {
  on: boolean;
  blocker: DigestBlocker | null;
  /** Kinds of destination it can reach ("telegram", "slack", "email", ...), each once. */
  to: string[];
  last_sent_at: string | null;
  /** The next morning it goes out; null while it does not. */
  next_at: string | null;
}

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/**
 * The kinds of destination one person's digest can reach, as the run picks
 * them (job.ts), as an SQL array: active ones, a Telegram chat only while the
 * chat is approved and the bot on, and a chat linked since the last run, which
 * the run adds (syncTelegramDestinations). Empty for a member who may not sign
 * in. `recipient` and `member` (NULL: the owner) are SQL expressions.
 */
function reachSql(recipient: string, member: string): string {
  const bot = "EXISTS (SELECT 1 FROM telegram_bot b WHERE b.id = 1 AND b.enabled AND b.connected_at IS NOT NULL)";
  const telegram = `SELECT 1 FROM digest_destinations t WHERE t.recipient = ${recipient} AND t.type = 'telegram'`;
  return `ARRAY(SELECT r.type FROM (
    SELECT d.type FROM digest_destinations d WHERE d.recipient = ${recipient} AND d.state = 'active'
       AND (d.type <> 'telegram' OR (${bot} AND EXISTS (
         SELECT 1 FROM telegram_chats c WHERE c.chat_id = d.chat_id AND c.state = 'approved' AND c.member_id IS NOT DISTINCT FROM ${member})))
    UNION
    SELECT 'telegram' WHERE ${bot}
       AND EXISTS (SELECT 1 FROM telegram_chats c WHERE c.state = 'approved' AND c.member_id IS NOT DISTINCT FROM ${member}
                     AND NOT EXISTS (${telegram} AND t.chat_id = c.chat_id))
       AND (NOT EXISTS (${telegram}) OR EXISTS (${telegram} AND t.state = 'active'))
  ) r WHERE ${member} IS NULL
       OR EXISTS (SELECT 1 FROM members x WHERE x.id = ${member} AND x.status = 'enabled' AND x.personal_source_id IS NOT NULL)
  ORDER BY 1)`;
}

/** The array reachSql returned, without email while the brain cannot send any: no mail server, or no https address for the unsubscribe link. */
function reachOf(raw: unknown, env: NodeJS.ProcessEnv = process.env): string[] {
  const kinds = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? raw.replace(/[{}]/g, "").split(",").filter(Boolean) : [];
  return kinds.includes("email") && !(emailTransportConfigured(env) && httpsOrigin(env) !== null) ? kinds.filter((k) => k !== "email") : kinds;
}

async function reach(engine: Engine, memberId: string | null, env: NodeJS.ProcessEnv): Promise<string[]> {
  const r = await engine.query<{ to: unknown }>(
    // scope: operator-only this one person's own destinations
    `SELECT ${reachSql("$1::text", "$2::text")} AS "to"`, [recipientKey(memberId), memberId]);
  return reachOf(r.rows[0]?.to, env);
}

/** The digest state of one person (null: the brain owner) at `now`. */
export async function digestState(
  engine: Engine, memberId: string | null, env: NodeJS.ProcessEnv = process.env, now: Date = new Date(),
): Promise<DigestState> {
  const sent = await engine.query<{ at: unknown }>(
    // scope: operator-only the delivery records of this one person
    `SELECT max(sent_at) AS at FROM digest_deliveries WHERE recipient = $1 AND state = 'sent'`, [recipientKey(memberId)]);
  const blocker = await digestBlocker(engine, memberId, env);
  const tz = digestTimeZone(env);
  // Without a scheduler that answers, no time is promised.
  const leader = blocker === null ? await inspectLock(engine, DAEMON_LOCK_ID) : null;
  return {
    on: blocker === null,
    blocker,
    to: await reach(engine, memberId, env),
    last_sent_at: iso(sent.rows[0]?.at),
    next_at: leader !== null && isLockHolderLive(leader, 5) ? nextFire(parseCron(digestCron(env)), now, tz)?.at.toISOString() ?? null : null,
  };
}

/** What keeps this person's digest from going out; null when it does. */
export async function digestBlocker(engine: Engine, memberId: string | null, env: NodeJS.ProcessEnv = process.env): Promise<DigestBlocker | null> {
  if (!digestFeatureOn(env)) return "feature_off";
  const recipient = recipientKey(memberId);
  return firstBlocker({ recipient, wanted: await digestWanted(engine, memberId), to: await reach(engine, memberId, env) }, await readControlsFor(engine, DIGEST_DAEMON.name, recipient), env);
}

/** The brain writes the morning advice for this person when they want it: the feature, its task and a daily limit are on. */
export async function adviceRuns(engine: Engine, recipient: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const sw = envSwitches(env);
  if (!adviceFeatureOn(env) || !sw.on || sw.disabled.has(DIGEST_ADVICE_DAEMON.name) || brainDailyCapUsd(env) === null) return false;
  const ctl = resolveControl(await readControlsFor(engine, DIGEST_ADVICE_DAEMON.name, recipient), DIGEST_ADVICE_DAEMON.name, recipient);
  return (ctl.enabled ?? DIGEST_ADVICE_DAEMON.defaultEnabled) && ctl.pausedBy === null;
}

/** The first thing that stops one person's digest, from what a page already read about them and the digest's control rows. */
function firstBlocker(
  p: { recipient: string; wanted: boolean; to: readonly string[] }, controls: readonly DaemonControlRow[], env: NodeJS.ProcessEnv = process.env,
): DigestBlocker | null {
  if (!digestFeatureOn(env)) return "feature_off";
  if (!p.wanted) return "not_wanted";
  return p.to.length === 0 ? "no_destination" : brainBlocker(p.recipient, controls, env);
}

/** What on the brain's side stops one person's digest, whatever that person chose. */
function brainBlocker(recipient: string, controls: readonly DaemonControlRow[], env: NodeJS.ProcessEnv = process.env): DigestBlocker | null {
  if (!digestFeatureOn(env)) return "feature_off";
  const sw = envSwitches(env);
  if (!sw.on || sw.disabled.has(DIGEST_DAEMON.name)) return "scheduler_off";
  const ctl = resolveControl(controls, DIGEST_DAEMON.name, recipient);
  if (!(ctl.enabled ?? DIGEST_DAEMON.defaultEnabled)) return "task_off";
  return ctl.pausedBy !== null ? "task_paused" : null;
}
