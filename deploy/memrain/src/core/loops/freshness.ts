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
 *     still counts; a later revision of the page that names the item again
 *     counts as activity on that day, extract.ts), or
 *   - it has a due date that is ahead or at most DUE_GRACE_DAYS past.
 * Every other one is closed as `stale`, closed_by `staleness`, with the reason
 * "older than N days with no follow-up"; the owner sees it under What Memrain
 * set aside and can bring it back (set-aside.ts). A loop the owner brought back
 * (kept_at, migration 250) is left alone until a newer revision moves its
 * activity past that moment.
 *
 * Run by the loops_sweep and loops_extract daemons for each source they visit,
 * and by `memrain waiting freshness [--dry-run]`. Free: SQL only.
 */
import type { Engine } from "../engine/interface.ts";

export const LOOPS_FRESH_DAYS_KEY = "MEMRAIN_LOOPS_FRESH_DAYS";
export const DEFAULT_FRESH_DAYS = 7;
export const MAX_FRESH_DAYS = 365;
/** A due date this many days past still keeps a loop current. */
export const DUE_GRACE_DAYS = 2;
/** Loop types the freshness close applies to: what the extractor opens. */
export const FRESHNESS_LOOP_TYPES = ["commitment_owed_by_me", "commitment_owed_to_me", "decision_pending"] as const;
const EXAMPLES_PER_GROUP = 3;

/** The window in whole days: MEMRAIN_LOOPS_FRESH_DAYS when it is a day count from 1 to 365, else 7. */
export function loopsFreshDays(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number {
  const raw = (env[LOOPS_FRESH_DAYS_KEY] ?? "").trim();
  if (!/^\d{1,3}$/.test(raw)) return DEFAULT_FRESH_DAYS;
  const n = Number(raw);
  return n >= 1 && n <= MAX_FRESH_DAYS ? n : DEFAULT_FRESH_DAYS;
}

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

/** The open loops of `$1` the close applies to at `$2` (activity cutoff) and `$3` (due cutoff). */
const STALE_WHERE = `source_id = $1 AND status = 'open' AND detector = 'llm_extract'
   AND loop_type IN (${FRESHNESS_LOOP_TYPES.map((t) => `'${t}'`).join(", ")})
   AND last_activity_at < $2::timestamptz
   AND (due_at IS NULL OR due_at < $3::timestamptz)
   AND (kept_at IS NULL OR kept_at < last_activity_at)`;

/**
 * Close (or, with `dryRun`, count) the loops of one source that are no longer
 * current at `now`. `days` overrides the setting.
 */
export async function closeStaleExtracted(
  engine: Engine, sourceId: string, now: Date = new Date(), opts: { dryRun?: boolean; days?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<FreshnessResult> {
  const days = opts.days ?? loopsFreshDays(opts.env ?? process.env);
  // Whole days: activity on the day N days ago still counts, so the digest's 7-day reminder of a promise still shows it.
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  cutoff.setUTCHours(0, 0, 0, 0);
  const params = [
    sourceId,
    cutoff.toISOString(),
    new Date(now.getTime() - DUE_GRACE_DAYS * 86_400_000).toISOString(),
  ];
  if (!opts.dryRun) {
    const r = await engine.query<{ id: number }>(
      `UPDATE open_loops SET status = 'stale', closed_at = NOW(), closed_by = 'staleness', reply_check_reason = $4, updated_at = NOW()
        WHERE ${STALE_WHERE} RETURNING id`,
      [...params, staleReason(days)],
    );
    return { days, closed: r.rows.length, groups: [] };
  }
  const rows = (await engine.query<{ id: number; loop_type: string; kind: string; summary: string; page_slug: string | null; last_activity_at: unknown; due_at: unknown }>(
    // scope: upstream STALE_WHERE pins source_id = $1, the run's own source
    `SELECT id, loop_type, kind, summary, page_slug, last_activity_at, due_at FROM open_loops
      WHERE ${STALE_WHERE} ORDER BY loop_type, kind, last_activity_at DESC, id`,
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
