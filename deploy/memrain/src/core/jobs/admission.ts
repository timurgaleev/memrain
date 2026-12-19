/**
 * Queue admission: what `Queue.enqueue` does with a submit before it becomes
 * a new row. Three rules:
 *
 *   coalesce  An identical submit (same kind, payload, submitter, grant
 *             snapshot and run options) while an earlier one is still
 *             waiting gets the waiting row back instead of a second copy.
 *             On by default; MEMRAIN_JOB_COALESCE=0 turns it off.
 *   TTL       A job still waiting MEMRAIN_JOB_WAITING_TTL_HOURS (default 72)
 *             after it became due is cancelled with a reason, by the worker,
 *             and only once the worker itself has run that long, so a worker
 *             that was down does not wake up and cancel its backlog. 0 = off.
 *   quota     MEMRAIN_JOB_QUOTA (`kind=n,kind=n`) refuses a new row of a kind
 *             once n of that kind are waiting. Off unless set.
 *
 * Only a submit without a stable id is coalesced or counted: a caller that
 * names its job already decided what one unit of work is. Coalescing and the
 * quota are best effort: two submits racing in the same instant can both
 * pass, as before.
 */
import { OperationError } from "../operation-error.ts";

export const JOB_COALESCE_ENV = "MEMRAIN_JOB_COALESCE";
export const JOB_WAITING_TTL_ENV = "MEMRAIN_JOB_WAITING_TTL_HOURS";
export const JOB_QUOTA_ENV = "MEMRAIN_JOB_QUOTA";

export const DEFAULT_WAITING_TTL_HOURS = 72;
/** last_error prefix of a job the TTL cancelled. */
export const TTL_REASON_PREFIX = "waiting_ttl_expired";

export function coalesceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[JOB_COALESCE_ENV] ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v);
}

/** The waiting TTL in hours; null = off. A value that is not a whole number keeps the default. */
export function waitingTtlHours(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = (env[JOB_WAITING_TTL_ENV] ?? "").trim();
  if (raw === "") return DEFAULT_WAITING_TTL_HOURS;
  if (!/^\d+$/.test(raw)) return DEFAULT_WAITING_TTL_HOURS;
  const n = Number.parseInt(raw, 10);
  return n === 0 ? null : n;
}

const QUOTA_ENTRY_RE = /^([a-z0-9][a-z0-9_.:-]{0,99})=(\d{1,7})$/;

/** Parse `kind=n,kind=n`; throws on the first bad entry. Empty = no quota. */
export function parseJobQuota(raw: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
    const m = QUOTA_ENTRY_RE.exec(part);
    if (!m || Number(m[2]) < 1) throw new Error(`entry '${part.slice(0, 60)}' must be kind=n with n of 1 or more`);
    out.set(m[1]!, Number(m[2]));
  }
  return out;
}

let _quota: { raw: string; map: Map<string, number> } | null = null;

/** The waiting quota for `kind`, or null when none is set. A value that does not parse sets none. */
export function quotaFor(kind: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env[JOB_QUOTA_ENV] ?? "";
  if (!_quota || _quota.raw !== raw) {
    let map = new Map<string, number>();
    try {
      map = parseJobQuota(raw);
    } catch (err) {
      console.warn(`[memrain] ${JOB_QUOTA_ENV} ${err instanceof Error ? err.message : String(err)}; no quota applies`);
    }
    _quota = { raw, map };
  }
  return _quota.map.get(kind) ?? null;
}

/** The refusal a submit gets when its kind is at its waiting quota. */
export function quotaRefusal(kind: string, quota: number): OperationError {
  return new OperationError(
    "rate_limited",
    `queue admission: '${kind}' already has ${quota} job(s) waiting, its quota; this one was not queued`,
    `Wait for the queue to drain (memrain jobs stats), or raise ${JOB_QUOTA_ENV} for '${kind}'.`,
  );
}
