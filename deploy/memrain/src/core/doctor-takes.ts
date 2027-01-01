/**
 * Doctor checks over opinions and predictions. Both read the database only.
 *
 *   - abandoned-threads: strong opinions somebody wrote down over a year ago that have no result, are not waiting
 *     for a later deadline and were never replaced. A count to look at, never a warning.
 *   - calibration-freshness: warns when a track record is over a week old although results came in after it, so the
 *     nightly step that rewrites it is off or failing. Without new results it is not rewritten, and age means nothing.
 */
import type { Engine } from "./engine/interface.ts";
import type { OpsCheckResult } from "./doctor-ops.ts";
import { MIN_RESOLVED_FOR_PROFILE } from "./synthesis/reads.ts";
import { takeStateSql } from "./synthesis/take-horizon.ts";
import { countedTakeSql, takeOwnerSourceSql } from "./synthesis/takes-owner.ts";

const STRONG = 0.7;
const STALE_DAYS = 7;

export async function checkAbandonedThreads(engine: Engine): Promise<OpsCheckResult> {
  // scope: operator-only doctor counts opinions, never reads them
  const n = Number((await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM synth_takes t
      WHERE ${countedTakeSql("t")} AND t.status = 'accepted' AND t.resolved_quality IS NULL AND ${takeStateSql("t", "open")} IS NOT TRUE
        AND t.weight >= ${STRONG} AND t.since_date ~ '^[0-9]{4}-[0-9]{2}' AND left(t.since_date, 7) < to_char(now() - interval '12 months', 'YYYY-MM')`,
  )).rows[0]?.n ?? 0);
  return { ok: true, status: "ok", detail: n === 0 ? "no strong opinion has waited over a year"
    : `${n} strong opinion(s) from over a year ago have no result; list them with list_takes (sort by weight), then record a result or replace them` };
}

export async function checkCalibrationFreshness(engine: Engine): Promise<OpsCheckResult> {
  // scope: operator-only doctor counts sources, never reads what is in them
  const { rows } = await engine.query<{ days: number; stale: boolean }>(
    `SELECT floor(extract(epoch FROM now() - p.generated_at) / 86400)::int AS days,
            p.generated_at < now() - make_interval(days => $1::int) AND EXISTS (
              SELECT 1 FROM synth_takes t WHERE ${countedTakeSql("t")} AND t.resolved_quality IN ('correct', 'incorrect', 'partial')
                 AND t.resolved_at > p.generated_at AND ${takeOwnerSourceSql("t")} = p.source_id) AS stale
       FROM (SELECT DISTINCT ON (source_id) source_id, generated_at FROM synth_calibration_profile ORDER BY source_id, generated_at DESC) p`, [STALE_DAYS]);
  if (rows.length === 0) return { ok: true, status: "ok", detail: `no track record yet (it needs ${MIN_RESOLVED_FOR_PROFILE} results)` };
  const stale = rows.filter((r) => r.stale);
  if (stale.length === 0) return { ok: true, status: "ok", detail: `${rows.length} track record(s), none misses a result` };
  return { ok: true, status: "warn", detail: `the track record of ${stale.length} source(s) is up to ${Math.max(...stale.map((r) => r.days))} days old and misses results recorded since; ` +
    "the nightly step that rewrites it is off or failing: see the last night's run, and MEMRAIN_DREAM_SYNTHESIS" };
}
