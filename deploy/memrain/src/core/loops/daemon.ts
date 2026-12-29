/**
 * `loops_sweep` as a scheduled daemon: every 30 minutes, for each source that
 * has connector reply states, re-judge the recent threads and open or close
 * loops; and in every source with promises read out of pages, close the ones
 * no longer current (freshness.ts). It makes no model call and no network call, so it spends nothing.
 *
 * Off by default (`defaultEnabled: false`, and the scheduler itself needs
 * MEMRAIN_DAEMONS=1). Thread states are recorded by the connector sync either
 * way, so turning the daemon on later still sees the last 14 days.
 */
import type { Engine } from "../engine/interface.ts";
import type { DaemonSpec, DaemonTarget } from "../daemons/registry.ts";
import { envSwitches, readControlsFor, resolveControl } from "../daemons/controls.ts";
import { resolveDaemonCaps } from "../daemons/caps.ts";
import { brainDailyCapUsd, brainDaySpendUsd, daemonDaySpendUsd, pausedSpendPaths } from "../budget.ts";
import { loopsExtractSources } from "./extract.ts";

export const LOOPS_SWEEP_JOB_KIND = "loops_sweep";

/** The sources with at least one recorded thread state, or an open loop read out of a page (freshness.ts closes those). */
export async function loopsSweepTargets(engine: Engine): Promise<DaemonTarget[]> {
  // scope: operator-only the scheduler queues one run per source; each run reads only its own source's threads
  const r = await engine.query<{ source_id: string }>(
    `SELECT source_id FROM loop_threads
     UNION SELECT source_id FROM open_loops WHERE status = 'open' AND detector = 'llm_extract'
     ORDER BY source_id`);
  return r.rows.map(row => ({ sourceId: row.source_id }));
}

export const LOOPS_SWEEP_DAEMON: DaemonSpec = {
  name: "loops_sweep",
  kind: LOOPS_SWEEP_JOB_KIND,
  schedule: { cron: "*/30 * * * *" },
  lane: "short",
  paid: false,
  defaultEnabled: false,
  targets: loopsSweepTargets,
  timeoutMs: 5 * 60_000,
  // A failed run is redone by the next window.
  maxRetries: 0,
};

export const LOOPS_REPLY_JUDGE_JOB_KIND = "loops_reply_judge";

/**
 * Bump when the judge's prompt changes meaning: every open loop is then judged again.
 * v2: the judge reads the brain's context about the counterparty and judges chat,
 * RSVP, promise and decision loops too.
 * v3: promises and decisions need a concrete action or question of the owner's own;
 * musings, other people's tasks and another team's decisions are not needed.
 * v4: a promise from a meeting, voice note or chat older than three days needs a
 * concrete sign it is still open; "no delivery shown" is not enough.
 * v5: later evidence is chosen and dated by when it was said, not by when its page was stored.
 * v6: the v4 rule on older conversation promises is gone: age is the freshness close's business, which asks first.
 */
export const REPLY_JUDGE_VERSION = "v6";

/** Loop types the judge decides on: the ones the morning digest lists. */
export const JUDGED_LOOP_TYPES = ["unanswered_inbound", "rsvp_owed", "commitment_owed_by_me", "decision_pending"] as const;

/**
 * SQL: open loop `l` (alias with its dot) is one the judge decides on: a type
 * the digest lists, found by the sweep or the extraction (a loop the owner
 * made by hand is the owner's own verdict), on a page.
 */
export const judgedLoopSql = (l: string): string =>
  `${l}status = 'open' AND ${l}loop_type IN (${JUDGED_LOOP_TYPES.map(t => `'${t}'`).join(", ")}) AND ${l}detector IN ('deterministic', 'llm_extract') AND ${l}page_slug IS NOT NULL`;

const activityKeySql = (l: string): string => `to_char(${l}last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * SQL for a loop row's verdict key: the judge version and the row's last
 * activity to the microsecond, built in SQL so a read and a write always
 * agree. `alias` is a table alias with its dot (`l.`) or empty.
 */
export const replyCheckKeySql = (alias: string): string => `'${REPLY_JUDGE_VERSION}:' || ${activityKeySql(alias)}`;

/**
 * SQL: the stored verdict is for the loop's current state. The owner's own
 * reopen outlives a judge version: only a newer message makes it a question again.
 */
export const replyCheckCurrentSql = (l: string): string =>
  `(${l}reply_check_key = ${replyCheckKeySql(l)} OR (${l}reply_check_reason = 'reopened by the owner' AND ${l}reply_check = 'needed'
    AND substr(${l}reply_check_key, strpos(${l}reply_check_key, ':') + 1) = ${activityKeySql(l)}))`;

/**
 * SQL: the judge (any version of it) or the owner found the loop needed in its
 * current state. The digest goes by this one, so a new judge version never
 * hides a checked loop while it waits to be asked about again.
 */
export const replyNeededSql = (l: string): string =>
  `(${l}reply_check = 'needed' AND right(${l}reply_check_key, length(${activityKeySql(l)})) = ${activityKeySql(l)})`;

/** The key an unreadable answer leaves: no verdict, for this judge version and state. */
export const unreadableKeySql = (l: string): string => `'unreadable:' || ${replyCheckKeySql(l)}`;
/** The key a call that failed leaves: no verdict, and the next run asks again. */
export const failedKeySql = (l: string): string => `'failed:' || ${replyCheckKeySql(l)}`;
/** SQL: the judge was last asked about the loop in its current state and gave no verdict. */
export const judgeFailedSql = (l: string): string => `COALESCE(${l}reply_check_key IN (${unreadableKeySql(l)}, ${failedKeySql(l)}), false)`;
/** Hours before a loop whose answer could not be read is asked about again in the same state. */
export const UNREADABLE_RETRY_HOURS = 6;

/** SQL: the judge should ask about the loop now. */
export const judgeDueSql = (l: string): string =>
  `${replyCheckCurrentSql(l)} IS NOT TRUE
    AND (${l}reply_check_key = ${unreadableKeySql(l)} AND ${l}reply_checked_at > now() - interval '${UNREADABLE_RETRY_HOURS} hours') IS NOT TRUE`;

/** MEMRAIN_LOOPS_REPLY_JUDGE=1: the reply judge may run at all. */
export function replyJudgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.MEMRAIN_LOOPS_REPLY_JUDGE ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** The sources with an open reply-owed loop the judge has no verdict on for its current state. Empty while the switch is off. */
export async function loopsReplyJudgeTargets(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<DaemonTarget[]> {
  if (!replyJudgeEnabled(env)) return [];
  // scope: operator-only the scheduler queues one run per source; each run reads and writes only its own source's loops
  const r = await engine.query<{ source_id: string }>(
    `SELECT DISTINCT l.source_id FROM open_loops l
       JOIN pages p ON p.slug = l.page_slug AND p.source_id = l.source_id AND p.deleted_at IS NULL
      WHERE ${judgedLoopSql("l.")}
        AND ${judgeDueSql("l.")}
      ORDER BY l.source_id`,
  );
  return r.rows.map(row => ({ sourceId: row.source_id }));
}

/**
 * `loops_reply_judge`: every 30 minutes, a quarter hour after loops_sweep,
 * a cheap model judges the reply-owed loops the sweep opened (reply-judge.ts)
 * and closes the ones that need no reply. Paid: it waits for a brain-wide
 * daily cap (MEMRAIN_DAILY_BUDGET_USD) and spends at most its own day cap.
 * Off by default, and needs MEMRAIN_LOOPS_REPLY_JUDGE=1 as well.
 */
export const LOOPS_REPLY_JUDGE_DAEMON: DaemonSpec = {
  name: "loops_reply_judge",
  kind: LOOPS_REPLY_JUDGE_JOB_KIND,
  schedule: { cron: "15,45 * * * *" },
  lane: "short",
  paid: true,
  defaultCapUsdPerDay: 1,
  defaultEnabled: false,
  targets: (engine) => loopsReplyJudgeTargets(engine),
  timeoutMs: 10 * 60_000,
  spreadMs: 10 * 60_000,
  // A failed run is redone by the next window; loops without a verdict are asked again then.
  maxRetries: 0,
};

/** Less than this left under a cap pays for no question: one is held at about half of it. */
const JUDGE_QUESTION_USD = 0.01;

/**
 * The judge is on and can ask about `sourceId` today: the switch,
 * MEMRAIN_DAEMONS=1, the daemon enabled and not paused there, its spend path
 * not paused, and money left under every cap its calls are held against.
 * While it is not, the digest lists that source's unchecked loops as "not
 * checked" instead of counting them, so no open loop is hidden.
 */
export async function replyJudgeActive(engine: Engine, env: NodeJS.ProcessEnv = process.env, sourceId: string = "*"): Promise<boolean> {
  const brainCap = brainDailyCapUsd(env);
  if (!replyJudgeEnabled(env) || brainCap === null) return false;
  const name = LOOPS_REPLY_JUDGE_JOB_KIND;
  const sw = envSwitches(env);
  if (!sw.on || sw.disabled.has(name)) return false;
  try {
    const c = resolveControl(await readControlsFor(engine, name, sourceId), name, sourceId);
    if (c.enabled !== true || c.pausedBy !== null) return false;
    if ((await pausedSpendPaths(engine)).some((p) => p.path === name)) return false;
    const caps = await resolveDaemonCaps(engine, LOOPS_REPLY_JUDGE_DAEMON, sourceId, env);
    const left = [brainCap - await brainDaySpendUsd(engine)];
    if (caps.runCapUsd !== null) left.push(caps.runCapUsd);
    if (caps.dayCapUsd !== null) left.push(caps.dayCapUsd - await daemonDaySpendUsd(engine, name));
    if (caps.sourceDayCapUsd !== null) left.push(caps.sourceDayCapUsd - await daemonDaySpendUsd(engine, name, sourceId));
    return Math.min(...left) >= JUDGE_QUESTION_USD;
  } catch {
    return false;
  }
}

export const LOOPS_EXTRACT_JOB_KIND = "loops_extract";

/**
 * `loops_extract`: every 30 minutes, at :05 and :35, the utility model reads
 * the recent mail threads and conversations (of the kinds switched on) it has
 * not read at their current revision and opens the commitments and pending
 * decisions in them (extract.ts). Paid: it waits
 * for the brain-wide daily cap and spends at most its own day cap, $0.50 unless
 * its MEMRAIN_DAEMON_<NAME>_MAX_USD_PER_DAY cap says otherwise. Off by default,
 * and needs MEMRAIN_LOOPS_EXTRACT=1 as well.
 */
export const LOOPS_EXTRACT_DAEMON: DaemonSpec = {
  name: "loops_extract",
  kind: LOOPS_EXTRACT_JOB_KIND,
  schedule: { cron: "5,35 * * * *" },
  lane: "short",
  paid: true,
  defaultCapUsdPerDay: 0.5,
  defaultEnabled: false,
  targets: async (engine) => (await loopsExtractSources(engine)).map((sourceId) => ({ sourceId })),
  timeoutMs: 10 * 60_000,
  spreadMs: 10 * 60_000,
  // A failed run is redone by the next window; unread revisions are read then.
  maxRetries: 0,
};
