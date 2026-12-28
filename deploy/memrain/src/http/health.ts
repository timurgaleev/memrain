/**
 * /health endpoint — liveness only.
 *
 * A bare `SELECT 1` raced against a 3 s timeout. Two reasons (both from
 * a past incident):
 *   1. Corpus stats behind an unauthenticated internet-reachable probe
 *      disclose the brain's size to anonymous callers — stats now live
 *      only behind `/admin/api/full-stats` (admin auth).
 *   2. Full `stats()` runs several count(*) queries; on a saturated
 *      pool those can hang past the orchestrator's health deadline and
 *      trigger restart cascades. A liveness probe must answer fast or
 *      503, never hang.
 *
 * Still reports the engine `kind` (`pglite` or `postgres`) so monitoring
 * can tell at a glance which backend is in use after a cutover.
 *
 * While maintenance mode is on the body also carries `maintenance: true`, so a
 * deploy script or an operator's curl can see that ingress must stay shut
 * without credentials. The key is absent otherwise, and no switch detail or
 * count is ever exposed here. `keyword_only: true` marks a brain running
 * without embeddings or model calls (`MEMRAIN_KEYWORD_ONLY`), on the same terms.
 *
 * Before the server is ready, `startWaitingServer` answers instead.
 */
import type { Storage } from "../core/storage.ts";
import { VERSION } from "../version.ts";
import { keywordOnlyMode } from "../core/llm/gateway.ts";
import { daemonSchedulerHealth } from "../core/daemons/scheduler.ts";

/** 3 s leaves headroom under the usual 5 s orchestrator health deadline. */
export const HEALTH_TIMEOUT_MS = 3000;

export interface LivenessResult {
  status: 200 | 503;
  body: Record<string, unknown>;
}

/**
 * Pure probe: race `SELECT 1` against the timeout, return a tagged
 * result. No Response coupling so tests can drive it with a mock
 * storage. The timer is cleared when the query wins so fast probes
 * don't accumulate pending timers.
 */
export async function probeLiveness(
  storage: Storage,
  timeoutMs: number = HEALTH_TIMEOUT_MS,
  maintenance = false,
): Promise<LivenessResult> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      storage.engine().query("SELECT 1"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("health_timeout")), timeoutMs);
      }),
    ]);
    const daemons = daemonSchedulerHealth();
    return {
      status: 200,
      body: {
        ok: true,
        db: storage.engine().kind,
        // The BUILD stamp, not package.json — that one is pinned at 0.1.0 on
        // purpose (see version.ts), so reporting it made /health answer the
        // same string for every image ever built. A deploy check that reads
        // this field could not tell a fresh container from a stale one.
        version: VERSION,
        // Which edition answers, so a client or an upgrade check can tell this
        // build from another one.
        edition: "lite",
        ...(maintenance ? { maintenance: true } : {}),
        ...(keywordOnlyMode() ? { keyword_only: true } : {}),
        // Only where a scheduler runs (MEMRAIN_DAEMONS=1): whether this process
        // leads and how long since it ticked. Never the holder's host or pid.
        ...(daemons ? { daemons } : {}),
      },
    };
  } catch (e) {
    // /health is unauthenticated and internet-reachable — never echo the
    // raw exception (it would leak the DSN host / Postgres internals on a
    // DB outage). Distinguish only timeout vs failure.
    const timedOut = e instanceof Error && e.message === "health_timeout";
    return {
      status: 503,
      body: {
        ok: false,
        error: timedOut
          ? "health check timed out (database pool may be saturated)"
          : "database connection failed",
        ...(maintenance ? { maintenance: true } : {}),
      },
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function handleHealth(
  storage: Storage,
  maintenance = false,
): Promise<Response> {
  const result = await probeLiveness(storage, HEALTH_TIMEOUT_MS, maintenance);
  return Response.json(result.body, { status: result.status });
}

/** Why the server is not ready yet: no database answers, or it does and the start is still running. */
export type NotReadyReason = "db_unavailable" | "starting";

/**
 * Holds the port until the start is through, so a brain that waits for its
 * database says so instead of refusing connections. It reads nothing: every
 * route answers 503 with the reason. `stop()` frees the port in the same tick.
 */
export function startWaitingServer(host: string, port: number): { port: number; starting: () => void; stop: () => void } {
  let error: NotReadyReason = "db_unavailable";
  const server = Bun.serve({
    hostname: host,
    port,
    // `Connection: close`: a client that kept the connection would go on talking to this listener.
    fetch: () => Response.json({ ok: false, error }, { status: 503, headers: { "retry-after": "5", "connection": "close" } }),
  });
  return {
    port: server.port ?? port,
    starting: () => { error = "starting"; },
    stop: () => { void server.stop(true); },
  };
}
