/**
 * Freshness for the promises and decisions read out of pages (extract.ts,
 * detector `llm_extract`): commitment_owed_by_me, commitment_owed_to_me and
 * decision_pending.
 *
 * Work promised in a meeting or a voice note is mostly followed up where the
 * brain does not look (a client's chat, a call), so "nothing shows it was
 * done" says little after a week. Such a loop counts as current only while
 *   - its page was active within the window (MEMRAIN_LOOPS_FRESH_DAYS, 7 days
 *     by default, counted in whole UTC days: activity on the day N days ago
 *     still counts; naming an open item again is no activity, extract.ts), or
 *   - it has a due date that is ahead or at most DUE_GRACE_DAYS past.
 * Every other one is closed as `stale`, closed_by `staleness`, with the reason
 * "older than N days with no follow-up"; the owner sees it under What Memrain
 * set aside and can bring it back (set-aside.ts). A loop the owner brought back
 * (kept_at, migration 250) is left alone. One they postponed (snoozed_until,
 * migration 267) counts from the day it came back: listed for the window, then
 * asked about like any other. One set aside here comes back as of today when a newer revision of its page, itself
 * active within the window, names it again. One first read out of a page already past the window never opens: the
 * extractor stores it set aside, with the same reason (extract.ts).
 *
 * A promise is not dropped without a word: one that names a person or a due
 * date and was made at most ASK_WITHIN_DAYS ago stays open until a delivered
 * morning digest asked "Still open?" (asked_at), and is set aside ASK_WAIT_DAYS
 * after that without an answer. Where its person gets no digest nobody can ask,
 * so it is set aside at once.
 *
 * Run by the loops_sweep and loops_extract daemons for each source they visit,
 * and by `memrain waiting freshness [--dry-run]`. Free: SQL only.
 */
import type { Engine } from "../engine/interface.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { digestBlocker } from "../digest/state.ts";
import { handedToMemberSql, sourceHolder } from "../speaker-owner.ts";

export const LOOPS_FRESH_DAYS_KEY = "MEMRAIN_LOOPS_FRESH_DAYS";
export const DEFAULT_FRESH_DAYS = 7;
export const MAX_FRESH_DAYS = 365;
export const LOOPS_EXTRACT_DAYS_KEY = "MEMRAIN_LOOPS_EXTRACT_DAYS";
/** How far back the extractor reads by default; an older mail thread is read only when the owner wrote in it. */
export const LOOPS_EXTRACT_WINDOW_DAYS = 30;
export const MAX_EXTRACT_DAYS = 3650;
/** A due date this many days past still keeps a loop current. */
export const DUE_GRACE_DAYS = 2;
/** A promise older than this is set aside without asking: nobody wants last month's list back, one line a day. */
export const ASK_WITHIN_DAYS = 14;
/** Days a promise stays after the digest asked about it. */
export const ASK_WAIT_DAYS = 3;
/** Loop types the freshness close applies to: what the extractor opens. */
export const FRESHNESS_LOOP_TYPES = ["commitment_owed_by_me", "commitment_owed_to_me", "decision_pending"] as const;
const EXAMPLES_PER_GROUP = 3;

type Env = NodeJS.ProcessEnv | Record<string, string | undefined>;

function dayCount(value: string | undefined, max: number, fallback: number): number {
  const raw = (value ?? "").trim();
  if (!/^\d{1,4}$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= 1 && n <= max ? n : fallback;
}

/** The window in whole days: MEMRAIN_LOOPS_FRESH_DAYS when it is a day count from 1 to 365, else 7. */
export const loopsFreshDays = (env: Env = process.env): number => dayCount(env[LOOPS_FRESH_DAYS_KEY], MAX_FRESH_DAYS, DEFAULT_FRESH_DAYS);

/** How far back the extractor reads, in days: MEMRAIN_LOOPS_EXTRACT_DAYS when it is a day count from 1 to 3650, else 30. */
export const loopsExtractDays = (env: Env = process.env): number => dayCount(env[LOOPS_EXTRACT_DAYS_KEY], MAX_EXTRACT_DAYS, LOOPS_EXTRACT_WINDOW_DAYS);

/** The reason a freshness close stores, as the owner reads it. */
export const staleReason = (days: number): string => `older than ${days} day${days === 1 ? "" : "s"} with no follow-up`;

export interface FreshnessExample { id: number; summary: string; page_slug: string | null; last_activity_at: string; due_at: string | null }
export interface FreshnessGroup { loop_type: string; kind: string; count: number; examples: FreshnessExample[] }
export interface FreshnessResult {
  days: number;
  /** Loops closed, or on a dry run the loops that would be. */
  closed: number;
  /** By loop type and page kind (mail, meeting, chat), with a few examples each; filled on a dry run only. */
  groups: FreshnessGroup[];
}

const iso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : String(v);
};

/** The two cutoffs at `now`: activity before the first, and a due date before the second, are no longer current. */
export function staleCutoffs(now: Date, days: number = loopsFreshDays()): { activity: string; due: string } {
  // Whole days: activity on the day N days ago still counts, so the digest's 7-day reminder of a promise still shows it.
  const activity = new Date(now.getTime() - days * 86_400_000);
  activity.setUTCHours(0, 0, 0, 0);
  return { activity: activity.toISOString(), due: new Date(now.getTime() - DUE_GRACE_DAYS * 86_400_000).toISOString() };
}

/** SQL: the last anyone said about loop `l`: its page's activity, or the day its person put it off to. */
const lastWordSql = (l: string): string => `GREATEST(${l}last_activity_at, ${l}snoozed_until)`;

/** SQL: open loop `l` (alias with its dot, or empty) is no longer current; `activity` and `due` are the placeholders of staleCutoffs. */
export const staleLoopSql = (l: string, activity: string, due: string): string => `${l}status = 'open' AND ${l}detector = 'llm_extract'
   AND ${l}loop_type IN (${FRESHNESS_LOOP_TYPES.map((t) => `'${t}'`).join(", ")})
   AND ${lastWordSql(l)} < ${activity}::timestamptz
   AND (${l}due_at IS NULL OR ${l}due_at < ${due}::timestamptz)
   AND (${l}kept_at IS NULL OR ${l}kept_at < ${l}last_activity_at OR ${l}snoozed_until IS NOT NULL)`;

/** SQL: promise `l` is one to ask about before it goes: it names a person or a due date, or its person put it off, and is not too old (`now`: a placeholder). */
export const askablePromiseSql = (l: string, now: string): string => `(${l}loop_type = 'commitment_owed_by_me'
   AND (${l}counterparty_label IS NOT NULL OR ${l}due_at IS NOT NULL OR ${l}snoozed_until IS NOT NULL)
   AND ${lastWordSql(l)} >= ${now}::timestamptz - interval '${ASK_WITHIN_DAYS} days')`;

/** The loops of `$1` to close at the cutoffs `$2`, `$3`; never a promise asked about in the last days before `$4`, and with `asks` not one still to be asked about. */
const closeWhere = (asks: boolean): string => `source_id = $1 AND ${staleLoopSql("", "$2", "$3")}
   AND NOT COALESCE(asked_at > $4::timestamptz - interval '${ASK_WAIT_DAYS} days', false)${asks ? `
   AND NOT (asked_at IS NULL AND COALESCE(${askablePromiseSql("", "$4")}, false))` : ""}`;

/** Whether the person whose source this is gets a morning digest, so there is someone to ask. */
async function digestAsks(engine: Engine, sourceId: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const holder = await sourceHolder(engine, sourceId);
  const owner = await ownerMemberId(engine);
  // A leaver's promises, handed over with the source, are nobody's to answer for.
  if (holder === null && (await engine.query<{ gone: boolean }>(`SELECT ${handedToMemberSql("$1::text", "$2")} AS gone`, [sourceId, owner])).rows[0]?.gone === true) return false;
  const member = holder !== null && holder === owner ? null : holder;
  return (await digestBlocker(engine, member, env)) === null;
}

/**
 * Close (or, with `dryRun`, count) the loops of one source that are no longer
 * current at `now`. `days` overrides the setting.
 */
export async function closeStaleExtracted(
  engine: Engine, sourceId: string, now: Date = new Date(), opts: { dryRun?: boolean; days?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<FreshnessResult> {
  const days = opts.days ?? loopsFreshDays(opts.env ?? process.env);
  const cutoffs = staleCutoffs(now, days);
  const asks = await digestAsks(engine, sourceId, opts.env ?? process.env);
  const where = closeWhere(asks);
  const params = [sourceId, cutoffs.activity, cutoffs.due, now.toISOString()];
  if (!opts.dryRun) {
    const r = await engine.query<{ id: number }>(
      `UPDATE open_loops SET status = 'stale', closed_at = NOW(), closed_by = 'staleness', reply_check_reason = $${params.length + 1}, updated_at = NOW()
        WHERE ${where} RETURNING id`,
      [...params, staleReason(days)],
    );
    return { days, closed: r.rows.length, groups: [] };
  }
  const rows = (await engine.query<{ id: number; loop_type: string; kind: string; summary: string; page_slug: string | null; last_activity_at: unknown; due_at: unknown }>(
    // scope: upstream closeWhere pins source_id = $1, the run's own source
    `SELECT id, loop_type, kind, summary, page_slug, last_activity_at, due_at FROM open_loops
      WHERE ${where} ORDER BY loop_type, kind, last_activity_at DESC, id`,
    params,
  )).rows;
  const groups: FreshnessGroup[] = [];
  for (const row of rows) {
    let g = groups.at(-1);
    if (!g || g.loop_type !== row.loop_type || g.kind !== row.kind) groups.push(g = { loop_type: row.loop_type, kind: row.kind, count: 0, examples: [] });
    g.count++;
    if (g.examples.length < EXAMPLES_PER_GROUP) {
      g.examples.push({ id: Number(row.id), summary: row.summary, page_slug: row.page_slug, last_activity_at: iso(row.last_activity_at)!, due_at: iso(row.due_at) });
    }
  }
  return { days, closed: rows.length, groups };
}
