import type { Engine } from "./engine/interface.ts";
import type { OpsCheckResult } from "./doctor-ops.ts";
import { embeddableChunkFragment } from "./embed-skip.ts";
import { isStatementTimeoutError } from "./retry.ts";
import { brainHealthMetrics } from "./source-health.ts";
import { EMBED_GAPS_MAX_FAILURES } from "./cycle/embed-gaps.ts";
import { GIVE_UP_AFTER } from "./synthesis/synth-failures.ts";

/**
 * Embed coverage, lag and the job queue, read fresh. It uses the same tables as
 * `stats`, so an error is a broken brain; a scan the statement timeout cut off
 * measured nothing and is rethrown for the caller to report as not checked.
 */
export async function checkSourceHealth(engine: Engine): Promise<OpsCheckResult> {
  try {
    const h = await brainHealthMetrics(engine);
    return {
      ok: true, status: h.failed_jobs_24h > 0 ? "warn" : "ok",
      detail: `embed_coverage=${(h.embed_coverage_pct * 100).toFixed(1)}% ` +
        `(${h.embedded_chunks}/${h.embeddable_chunks} embeddable` +
        `${h.code_chunks > 0 ? `, ${h.code_chunks} code not counted` : ""}) ` +
        `lag=${h.lag_seconds === null ? "n/a" : `${h.lag_seconds}s`} ` +
        `queue=${h.queue_depth} failed_24h=${h.failed_jobs_24h}` +
        (h.failed_jobs_24h > 0 ? "; inspect failed jobs and their causes before memrain jobs retry <id>" : ""),
    };
  } catch (e) {
    if (isStatementTimeoutError(e)) throw e;
    return { ok: false, status: "fail", detail: e instanceof Error ? e.message : String(e) };
  }
}

export async function checkCyclePhaseHealth(engine: Engine): Promise<OpsCheckResult> {
  const { rows } = await engine.query<{ phase: string; last_run_at: string; total: number }>(
    `SELECT phase, last_run_at::text, count(*) OVER ()::int AS total FROM cycle_phase_runs
      WHERE last_status = 'fail' ORDER BY last_run_at DESC, phase LIMIT 20`,
  );
  return { ok: true, status: rows.length ? "warn" : "ok", detail: rows.length
    ? `${rows[0]!.total} phase(s) last failed: ${rows.map(r => `${r.phase} at ${r.last_run_at}`).join('; ')}; inspect cycle logs before retrying`
    : "no phase's latest run failed" };
}

export async function checkMaintenanceHeld(engine: Engine): Promise<OpsCheckResult> {
  const failures = await engine.query<{ phase: string; n: number }>(
    `SELECT phase, count(*)::int AS n FROM synth_failures
      WHERE attempts >= 3 AND next_eligible_at > now() GROUP BY phase ORDER BY phase`,
  );
  const chunks = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.embed_failures >= $1 AND ${embeddableChunkFragment("d", "c")}
        AND NOT EXISTS (SELECT 1 FROM embeddings em WHERE em.chunk_id = c.id)`, [EMBED_GAPS_MAX_FAILURES],
  );
  const n = chunks.rows[0]?.n ?? 0;
  const held = n + failures.rows.reduce((sum, r) => sum + r.n, 0);
  return { ok: true, status: held ? "warn" : "ok", detail:
    `synthesis backoff with >=3 failures: ${failures.rows.map(r => `${r.phase}=${r.n}`).join(', ') || 'none'}; embedding-held chunks=${n} (threshold ${EMBED_GAPS_MAX_FAILURES})` +
    (held ? "; correct the model/input failure first; synthesis retries after backoff or a content/model change; memrain embed retries held chunks explicitly" : "") };
}

/**
 * Synthesis circuit breaker: a phase whose documents failed GIVE_UP_AFTER
 * (3) or more times in a row on the same content and model. Unlike
 * maintenance-held it also counts rows whose backoff has run out: those are
 * eligible again and still failing, which a held count no longer shows.
 */
export async function checkSynthesisBreaker(engine: Engine): Promise<OpsCheckResult> {
  const { rows } = await engine.query<{ phase: string; n: number; parked: number; llm_error: number }>(
    `SELECT phase, count(*)::int AS n,
            count(*) FILTER (WHERE next_eligible_at = 'infinity'::timestamptz)::int AS parked,
            count(*) FILTER (WHERE kind = 'llm_error')::int AS llm_error
       FROM synth_failures
      WHERE attempts >= $1 AND kind <> 'skipped'
      GROUP BY phase ORDER BY phase`, [GIVE_UP_AFTER],
  );
  if (rows.length === 0) return { ok: true, status: "ok", detail: `no synthesis document failed ${GIVE_UP_AFTER}+ times in a row` };
  return { ok: true, status: "warn", detail:
    `circuit breaker: ${rows.map(r => `${r.phase} failed ${GIVE_UP_AFTER}+ times in a row on ${r.n} document(s) (${r.llm_error} call errors, ${r.parked} parked for good)`).join('; ')}` +
    "; call errors point at the model or Bedrock (throttling, access), unreadable answers at the prompt or the document; an edit or a model change retries a document" };
}
