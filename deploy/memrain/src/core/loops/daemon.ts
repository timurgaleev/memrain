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
 */
export const REPLY_JUDGE_VERSION = "v4";

/** Loop types the judge decides on: the ones the morning digest lists. */
export const JUDGED_LOOP_TYPES = ["unanswered_inbound", "rsvp_owed", "commitment_owed_by_me", "decision_pending"] as const;

/**
 * SQL: open loop `l` (alias with its dot) is one the judge decides on: a type
 * the digest lists, found by the sweep or the extraction (a loop the owner
 * made by hand is the owner's own verdict), on a page.
 */
export const judgedLoopSql = (l: string): string =>
  `${l}status = 'open' AND ${l}loop_type IN (${JUDGED_LOOP_TYPES.map(t => `'${t}'`).join(", ")}) AND ${l}detector IN ('deterministic', 'llm_extract') AND ${l}page_slug IS NOT NULL`;

/**
 * SQL for a loop row's verdict key: the judge version and the row's last
 * activity to the microsecond, built in SQL so a read and a write always
 * agree. `alias` is a table alias with its dot (`l.`) or empty.
 */
export const replyCheckKeySql = (alias: string): string =>
  `'${REPLY_JUDGE_VERSION}:' || to_char(${alias}last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** MEMRAIN_LOOPS_REPLY_JUDGE=1: the reply judge may run at all. */
export function replyJudgeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.MEMRAIN_LOOPS_REPLY_JUDGE ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/**
 * The judge is on and will run: the switch, MEMRAIN_DAEMONS=1, the daemon not
 * disabled in the environment, enabled and not paused. While it is not, the
 * digest lists every open loop as before, so turning the judge off (or pausing
 * it) never leaves loops hidden as "not checked yet".
 */
export async function replyJudgeActive(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!replyJudgeEnabled(env)) return false;
  const sw = envSwitches(env);
  if (!sw.on || sw.disabled.has(LOOPS_REPLY_JUDGE_JOB_KIND)) return false;
  try {
    const c = resolveControl(await readControlsFor(engine, LOOPS_REPLY_JUDGE_JOB_KIND), LOOPS_REPLY_JUDGE_JOB_KIND, "*");
    return c.enabled === true && c.pausedBy === null;
  } catch {
    return false;
  }
}

/** The sources with an open reply-owed loop the judge has no verdict on for its current state. Empty while the switch is off. */
export async function loopsReplyJudgeTargets(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<DaemonTarget[]> {
  if (!replyJudgeEnabled(env)) return [];
  // scope: operator-only the scheduler queues one run per source; each run reads and writes only its own source's loops
  const r = await engine.query<{ source_id: string }>(
    `SELECT DISTINCT l.source_id FROM open_loops l
       JOIN pages p ON p.slug = l.page_slug AND p.source_id = l.source_id AND p.deleted_at IS NULL
      WHERE ${judgedLoopSql("l.")}
        AND l.reply_check_key IS DISTINCT FROM ${replyCheckKeySql("l.")}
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
