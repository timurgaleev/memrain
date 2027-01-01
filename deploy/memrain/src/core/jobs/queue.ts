/**
 * Job queue — durable CRUD + atomic claim for memrain jobs.
 *
 * The claim path uses `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP
 * LOCKED LIMIT 1) RETURNING *` so two concurrent workers can't pick
 * the same row. PGLite is single-connection so concurrency is moot
 * there; this exists for the postgres-js production engine.
 */
import { randomUUID } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { wellFormJsonbValue } from "../well-form.ts";
import { backoffMs } from "./backoff.ts";
import { inQuietHours, type QuietWindow } from "./quiet-hours.ts";
import { TTL_REASON_PREFIX, coalesceEnabled, quotaFor, quotaRefusal } from "./admission.ts";
import { CODE_SWEEP_JOB_KIND, INGEST_CAPTURE_JOB_KIND } from "./kinds.ts";
import type { EnqueueInput, JobRow, JobStatus, JobUsageDelta } from "./types.ts";

interface RawJobRow {
  id: string;
  kind: string;
  payload: Record<string, unknown> | string;
  status: JobStatus;
  priority: number;
  retry_count: number;
  max_retries: number;
  next_attempt_at: string | Date;
  quiet_hours_skip: boolean;
  last_error: string | null;
  result: Record<string, unknown> | string | null;
  created_at: string | Date;
  updated_at: string | Date;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  lock_until: string | Date | null;
  stall_count: number;
  max_stalled: number;
  timeout_ms: number | null;
  progress: Record<string, unknown> | string | null;
  tokens_input: number | string;
  tokens_output: number | string;
  tokens_cache_read: number | string;
  cost_usd: number | string;
  claim_generation: number;
  submitted_by: string | null;
  authority: Record<string, unknown> | string | null;
  deferred_count: number;
}

function toDate(v: string | Date): Date {
  return v instanceof Date ? v : new Date(v);
}

function toJson<T>(v: T | string | null): T | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  return v as T;
}

function rowToJob(r: RawJobRow): JobRow {
  return {
    id: r.id,
    kind: r.kind,
    payload: (toJson<Record<string, unknown>>(r.payload) ?? {}) as Record<
      string,
      unknown
    >,
    status: r.status,
    priority: r.priority,
    retryCount: r.retry_count,
    maxRetries: r.max_retries,
    nextAttemptAt: toDate(r.next_attempt_at),
    quietHoursSkip: r.quiet_hours_skip,
    lastError: r.last_error,
    result: toJson<Record<string, unknown>>(r.result),
    createdAt: toDate(r.created_at),
    updatedAt: toDate(r.updated_at),
    startedAt: r.started_at ? toDate(r.started_at) : null,
    finishedAt: r.finished_at ? toDate(r.finished_at) : null,
    lockUntil: r.lock_until ? toDate(r.lock_until) : null,
    stallCount: r.stall_count,
    maxStalled: r.max_stalled,
    timeoutMs: r.timeout_ms ?? null,
    progress: toJson<Record<string, unknown>>(r.progress),
    tokensInput: toNum(r.tokens_input),
    tokensOutput: toNum(r.tokens_output),
    tokensCacheRead: toNum(r.tokens_cache_read),
    // NUMERIC comes back as a string from postgres-js.
    costUsd: toNum(r.cost_usd),
    claimGeneration: r.claim_generation,
    submittedBy: r.submitted_by ?? null,
    authority: toJson<Record<string, unknown>>(r.authority),
    deferredCount: r.deferred_count ?? 0,
  };
}

function toNum(v: number | string | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

const SELECT_COLS =
  "id, kind, payload, status, priority, retry_count, max_retries, next_attempt_at, quiet_hours_skip, last_error, result, created_at, updated_at, started_at, finished_at, lock_until, stall_count, max_stalled, timeout_ms, progress, tokens_input, tokens_output, tokens_cache_read, cost_usd, claim_generation, submitted_by, authority, deferred_count";

const DEFAULT_LOCK_SECONDS = 300; // 5 min — comfortably bigger than any
                                  // realistic job duration we run today.
/** Postgres INTEGER ceiling for `jobs.timeout_ms` (~24.8 days). */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long past `lock_until` the stall sweep waits before requeuing a row. */
export const DEFAULT_STALL_GRACE_MS = 30_000;

/**
 * The stall sweep's grace past `lock_until`: MEMRAIN_JOB_STALL_GRACE_MS, digits
 * only, else 30 s. A worker renews its lease well before it lapses, so a row
 * past its lock by the grace has lost its worker, not merely a slow renewal.
 */
export function stallGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MEMRAIN_JOB_STALL_GRACE_MS?.trim();
  if (raw !== undefined && /^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return DEFAULT_STALL_GRACE_MS;
}

/** What `enqueueOrRevive` did with the id it was given. */
export type EnqueueOutcome = "created" | "revived" | "existing";

/** Per-kind queue counts behind `memrain jobs stats --by-kind`. */
export interface KindStats {
  kind: string;
  pending: number;
  running: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  /** Pending rows waiting out an outage (`last_error` starts `deferred:`). */
  deferred: number;
  /** Running rows claimed longer ago than the wedge threshold. */
  wedged: number;
}

export interface ClaimOptions {
  /** Override "now" (tests). Defaults to new Date(). */
  now?: Date;
  /** Override the quiet-hours window (tests). */
  quietWindow?: QuietWindow;
  /** Seconds the running claim is valid for before stall detection requeues it. */
  lockSeconds?: number;
  /**
   * Restrict the claim to these kinds. Lets an auxiliary worker (e.g. the
   * jobs smoke self-test) process only its own kinds without draining the
   * live queue. Omit for the normal any-kind claim.
   */
  kinds?: string[];
  /** Never claim these kinds (the worker's long lane when it is full). */
  excludeKinds?: string[];
}

export interface HandleStalledOptions {
  /** Override "now" (tests). */
  now?: Date;
  /** Grace past `lock_until` before a row counts as stalled. Default `stallGraceMs()`. */
  graceMs?: number;
  /** Claims (`id:generation`) to leave alone: their work is done, only saving that is not. */
  except?: string[];
}

export interface HandleStalledResult {
  requeued: number;
  terminallyFailed: number;
  ids: string[];
}

export interface ListOptions {
  status?: JobStatus | JobStatus[];
  kind?: string;
  /** Default 50, max 500. */
  limit?: number;
}

export interface PruneOptions {
  /** Delete rows whose `updated_at` is before this. Default: 30 days ago. */
  olderThan?: Date;
  /** Terminal statuses to prune. Default: succeeded + failed + cancelled. */
  statuses?: JobStatus[];
  /** Count the matching rows without deleting them. */
  dryRun?: boolean;
}

export interface FailOptions {
  baseMs?: number;
  maxMs?: number;
  /** Override "now" for backoff scheduling (tests). */
  now?: Date;
  /**
   * Dead-letter: force a terminal `failed` regardless of remaining retries.
   * Used for a hard per-job timeout, where retrying would just wedge the worker
   * again. retry_count is still bumped for the record.
   */
  terminal?: boolean;
}

/**
 * For a job's handler, inside a transaction that writes: throws unless this attempt still has the job, and keeps it from
 * being cancelled or claimed anew until the transaction ends. Called after the locks the write waits for, because a
 * cancel can come during that wait.
 */
export async function holdClaim(tx: Engine, job: Pick<JobRow, "id" | "claimGeneration">): Promise<void> {
  // A handler called without a queue has no claim.
  if (job.claimGeneration === undefined) return;
  const held = await tx.query(`SELECT 1 FROM jobs WHERE id = $1 AND claim_generation = $2 AND status = 'running' FOR UPDATE`, [job.id, job.claimGeneration]);
  if (held.rows.length === 0) throw new OperationError("conflict", "this run lost its claim on the job; nothing was written");
}

export class Queue {
  constructor(private readonly engine: Engine) {}

  async enqueue(input: EnqueueInput): Promise<JobRow> {
    return (await this.insert(input)).job;
  }

  /**
   * Enqueue under a stable id, giving the id back to a job that died. A row
   * left `failed` or `cancelled` under the id is reset to pending with fresh
   * budgets, as `retry` would; a pending, running or succeeded row is left
   * alone. A row of another kind under the id is never revived. With
   * `freshPayload` the revived job runs on this payload, not on the one it died
   * with: what an older release made of the same bytes. `succeeded`: a row that
   * succeeded runs again too, because what it stored is gone or not all of it was.
   */
  async enqueueOrRevive(
    input: EnqueueInput,
    opts: { freshPayload?: boolean; succeeded?: boolean } = {},
  ): Promise<{ job: JobRow; outcome: EnqueueOutcome }> {
    const { job, created } = await this.insert(input);
    if (created) return { job, outcome: "created" };
    const revived = await this.reset(job.id, input.kind, opts.freshPayload === true ? input.payload : undefined, opts.succeeded, input.runAt);
    return revived
      ? { job: revived, outcome: "revived" }
      : { job, outcome: "existing" };
  }

  /**
   * Enqueue under a stable id unless a row already holds it, in any status.
   * Unlike `enqueueOrRevive`, a failed row stays failed: the id names one
   * unit of work that has had its run.
   */
  async enqueueIfAbsent(
    input: EnqueueInput & { id: string },
  ): Promise<{ job: JobRow; created: boolean }> {
    return this.insert(input);
  }

  private async insert(
    input: EnqueueInput,
  ): Promise<{ job: JobRow; created: boolean }> {
    if (!input.kind) throw new Error("Queue.enqueue: kind is required");
    const id = input.id ?? randomUUID();
    const priority = input.priority ?? 5;
    if (!Number.isInteger(priority) || priority < 1 || priority > 10) {
      throw new Error(`Queue.enqueue: priority must be 1-10 (got ${priority})`);
    }
    const maxRetries = input.maxRetries ?? 3;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new Error(
        `Queue.enqueue: maxRetries must be >= 0 (got ${maxRetries})`,
      );
    }
    let timeoutMs: number | null = null;
    if (input.timeoutMs !== undefined) {
      if (
        !Number.isInteger(input.timeoutMs) ||
        input.timeoutMs <= 0 ||
        input.timeoutMs > MAX_TIMEOUT_MS
      ) {
        throw new Error(
          `Queue.enqueue: timeoutMs must be a positive integer <= ${MAX_TIMEOUT_MS} (got ${input.timeoutMs})`,
        );
      }
      timeoutMs = input.timeoutMs;
    }
    // Authority travels only with its submitter: a snapshot nobody owns could
    // not be fenced to an owner, and an owner without one would run unchecked.
    if ((input.submittedBy === undefined) !== (input.authority === undefined)) {
      throw new Error("Queue.enqueue: submittedBy and authority go together");
    }
    const payloadJson = JSON.stringify(wellFormJsonbValue(input.payload ?? {}));
    const authorityJson = input.authority === undefined ? null : JSON.stringify(input.authority);
    // Admission (admission.ts): only a submit without a stable id.
    if (input.id === undefined) {
      // Only a submit due now: two scheduled copies are two runs at their times.
      if (coalesceEnabled() && (input.runAt === undefined || input.runAt.getTime() <= Date.now())) {
        const hit = await this.engine.query<RawJobRow>(
          `UPDATE jobs
              SET priority = LEAST(priority, $8),
                  updated_at = CASE WHEN $8 < priority THEN NOW() ELSE updated_at END
            WHERE id = (
              SELECT id FROM jobs
               WHERE kind = $1 AND status = 'pending' AND retry_count = 0
                 AND parent_job_id IS NULL AND idempotency_key IS NULL
                 AND payload = $2::text::jsonb
                 AND submitted_by IS NOT DISTINCT FROM $3
                 AND authority IS NOT DISTINCT FROM $4::text::jsonb
                 AND max_retries = $5 AND quiet_hours_skip = $6
                 AND timeout_ms IS NOT DISTINCT FROM $7
                 AND next_attempt_at <= NOW()
               ORDER BY next_attempt_at, created_at
               LIMIT 1)
              AND status = 'pending'
            RETURNING ${SELECT_COLS}`,
          [input.kind, payloadJson, input.submittedBy ?? null, authorityJson, maxRetries,
            input.quietHoursSkip ?? false, timeoutMs, priority],
        );
        if (hit.rows[0]) return { job: rowToJob(hit.rows[0]), created: false };
      }
      const quota = quotaFor(input.kind);
      if (quota !== null) {
        const waiting = await this.engine.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM jobs WHERE kind = $1 AND status = 'pending'`,
          [input.kind],
        );
        if ((waiting.rows[0]?.n ?? 0) >= quota) throw quotaRefusal(input.kind, quota);
      }
    }
    const r = await this.engine.query<RawJobRow>(
      `INSERT INTO jobs (id, kind, payload, priority, max_retries, next_attempt_at, quiet_hours_skip, timeout_ms,
                         submitted_by, authority)
       VALUES ($1, $2, $3::text::jsonb, $4, $5, COALESCE($6, NOW()), $7, $8, $9, $10::text::jsonb)
       ON CONFLICT (id) DO NOTHING
       RETURNING ${SELECT_COLS}`,
      [
        id,
        input.kind,
        payloadJson,
        priority,
        maxRetries,
        input.runAt ?? null,
        input.quietHoursSkip ?? false,
        timeoutMs,
        input.submittedBy ?? null,
        authorityJson,
      ],
    );
    if (r.rows[0]) return { job: rowToJob(r.rows[0]), created: true };
    // Idempotent insert — caller passed an existing id. Return the existing row.
    const existing = await this.get(id);
    if (!existing) {
      throw new Error(
        `Queue.enqueue: insert reported conflict but row ${id} not found`,
      );
    }
    return { job: existing, created: false };
  }

  async get(id: string): Promise<JobRow | null> {
    const r = await this.engine.query<RawJobRow>(
      `SELECT ${SELECT_COLS} FROM jobs WHERE id = $1`,
      [id],
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Atomically claim the highest-priority due job, marking it `running`
   * with a lock_until horizon. Returns null if nothing is due (or
   * everything due is gated by quiet hours).
   *
   * The lock_until field is what `handleStalled()` watches: a worker
   * that dies between claim and complete leaves a stale `running` row,
   * but once `lock_until` passes, the row gets requeued.
   *
   * Every claim bumps `claim_generation` in the same statement; the returned
   * row carries the new value, and each write the attempt makes afterwards
   * must present it (see complete/fail/extendLock/updateProgress/recordUsage).
   */
  async claim(opts: ClaimOptions = {}): Promise<JobRow | null> {
    const now = opts.now ?? new Date();
    const lockSeconds = opts.lockSeconds ?? DEFAULT_LOCK_SECONDS;
    const lockUntil = new Date(now.getTime() + lockSeconds * 1000);
    const quiet = inQuietHours(now, opts.quietWindow);
    const quietClause = quiet ? "AND quiet_hours_skip = false" : "";
    const params: unknown[] = [now, lockUntil];
    let kindClause = "";
    if (opts.kinds !== undefined && opts.kinds.length > 0) {
      params.push(opts.kinds);
      kindClause = `AND kind = ANY($${params.length}::text[])`;
    }
    if (opts.excludeKinds !== undefined && opts.excludeKinds.length > 0) {
      params.push(opts.excludeKinds);
      kindClause += ` AND NOT (kind = ANY($${params.length}::text[]))`;
    }
    const r = await this.engine.query<RawJobRow>(
      `UPDATE jobs
          SET status = 'running',
              started_at = $1,
              updated_at = $1,
              lock_until = $2,
              claim_generation = claim_generation + 1
        WHERE id = (
          SELECT id FROM jobs
           WHERE status = 'pending'
             AND next_attempt_at <= $1
             ${quietClause}
             ${kindClause}
           ORDER BY priority ASC, next_attempt_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING ${SELECT_COLS}`,
      params,
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Extend a running job's `lock_until`. The worker renews the lease this way
   * while the handler runs, so the stall sweep can't requeue the row out from
   * under a live attempt. Returns true if the attempt's claim was extended, false if the claim
   * is gone (row no longer `running`, or re-claimed by a newer generation) so
   * the caller can abort the attempt.
   */
  async extendLock(id: string, gen: number, lockUntil: Date): Promise<boolean> {
    const r = await this.engine.query<{ id: string }>(
      `UPDATE jobs SET lock_until = $3, updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $2
        RETURNING id`,
      [id, gen, lockUntil],
    );
    return r.rows.length > 0;
  }

  /**
   * Find rows whose `lock_until` has passed and either requeue them
   * (stall_count++) or mark them terminally failed when stall_count
   * exceeds max_stalled. Designed to run periodically inside the
   * worker loop, before each `claim`.
   */
  async handleStalled(
    opts: HandleStalledOptions = {},
  ): Promise<HandleStalledResult> {
    const now = opts.now ?? new Date();
    // A live worker renews its lease every third of the lock; the grace keeps
    // a renewal that is merely late from being mistaken for a dead worker.
    const cutoff = new Date(now.getTime() - (opts.graceMs ?? stallGraceMs()));
    // Fetch candidates, then update each — we need per-row branching
    // (stall_count vs max_stalled) which a single UPDATE can't express
    // cleanly across PGLite + Postgres. Volume is low (zero in healthy
    // operation; bounded by worker count when not).
    const rows = await this.engine.query<{
      id: string;
      stall_count: number;
      max_stalled: number;
    }>(
      `SELECT id, stall_count, max_stalled
         FROM jobs
        WHERE status = 'running'
          AND lock_until IS NOT NULL
          AND lock_until < $1
          AND id || ':' || claim_generation <> ALL($2::text[])
        ORDER BY lock_until ASC`,
      [cutoff, opts.except ?? []],
    );
    const result: HandleStalledResult = {
      requeued: 0,
      terminallyFailed: 0,
      ids: [],
    };
    for (const row of rows.rows) {
      const nextStall = row.stall_count + 1;
      if (nextStall > row.max_stalled) {
        await this.engine.query(
          `UPDATE jobs
              SET status = 'failed',
                  stall_count = $2,
                  last_error = 'stall budget exhausted',
                  finished_at = $3,
                  updated_at = $3,
                  lock_until = NULL
            WHERE id = $1 AND status = 'running' AND lock_until < $4`,
          [row.id, nextStall, now, cutoff],
        );
        result.terminallyFailed++;
      } else {
        await this.engine.query(
          `UPDATE jobs
              SET status = 'pending',
                  stall_count = $2,
                  last_error = 'requeued after stall',
                  next_attempt_at = $3,
                  started_at = NULL,
                  lock_until = NULL,
                  updated_at = $3
            WHERE id = $1 AND status = 'running' AND lock_until < $4`,
          [row.id, nextStall, now, cutoff],
        );
        result.requeued++;
      }
      result.ids.push(row.id);
    }
    return result;
  }

  /**
   * Mark a `running` job as `succeeded`. Fenced by claim generation: a stray
   * `complete()` after a `cancel()`, or from an attempt whose row was
   * requeued and re-claimed by a newer attempt, returns null and writes
   * nothing.
   */
  async complete(
    id: string,
    gen: number,
    result?: Record<string, unknown>,
  ): Promise<JobRow | null> {
    const r = await this.engine.query<RawJobRow>(
      `UPDATE jobs
          SET status = 'succeeded',
              result = $2::text::jsonb,
              finished_at = NOW(),
              updated_at = NOW(),
              last_error = NULL,
              lock_until = NULL
        WHERE id = $1 AND status = 'running' AND claim_generation = $3
        RETURNING ${SELECT_COLS}`,
      [id, JSON.stringify(wellFormJsonbValue(result ?? {})), gen],
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Mark the in-flight job as failed. If retry budget remains, schedule
   * the next attempt via exponential backoff; otherwise terminal-fail.
   *
   * Fenced by claim generation — a `fail()` racing a `cancel()`, or coming
   * from an attempt that lost its claim to a newer one, is a no-op (returns
   * null): the cancelled row isn't reanimated into pending, and the newer
   * attempt's retry budget isn't spent by the stale one.
   */
  async fail(
    id: string,
    gen: number,
    error: string,
    opts: FailOptions = {},
  ): Promise<JobRow | null> {
    const job = await this.get(id);
    if (!job) return null;
    if (job.status !== "running" || job.claimGeneration !== gen) return null;
    const nextRetry = job.retryCount + 1;
    if (opts.terminal || nextRetry > job.maxRetries) {
      const r = await this.engine.query<RawJobRow>(
        `UPDATE jobs
            SET status = 'failed',
                retry_count = $2,
                last_error = $3,
                finished_at = NOW(),
                updated_at = NOW(),
                lock_until = NULL
          WHERE id = $1 AND status = 'running' AND claim_generation = $4
          RETURNING ${SELECT_COLS}`,
        [id, nextRetry, error, gen],
      );
      return r.rows[0] ? rowToJob(r.rows[0]) : null;
    }
    const delay = backoffMs(nextRetry - 1, {
      ...(opts.baseMs !== undefined ? { baseMs: opts.baseMs } : {}),
      ...(opts.maxMs !== undefined ? { maxMs: opts.maxMs } : {}),
    });
    const now = opts.now ?? new Date();
    const next = new Date(now.getTime() + delay);
    const r = await this.engine.query<RawJobRow>(
      `UPDATE jobs
          SET status = 'pending',
              retry_count = $2,
              last_error = $3,
              next_attempt_at = $4,
              started_at = NULL,
              updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $5
        RETURNING ${SELECT_COLS}`,
      [id, nextRetry, error, next, gen],
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Hand a running attempt back to the queue because its worker is shutting
   * down. The row goes straight to `pending` and is due at once; no retry or
   * stall budget is spent, since the job did not fail — its worker left.
   * Fenced by claim generation like every other attempt write. Returns true
   * when the row was handed back.
   */
  async releaseForShutdown(id: string, gen: number): Promise<boolean> {
    const r = await this.engine.query<{ id: string }>(
      `UPDATE jobs
          SET status = 'pending',
              last_error = COALESCE(last_error, 'worker_shutdown'),
              started_at = NULL,
              lock_until = NULL,
              updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $2
        RETURNING id`,
      [id, gen],
    );
    return r.rows.length > 0;
  }

  /**
   * The waiting TTL (admission.ts): cancel jobs still pending `ttlHours` after
   * they became due, oldest first, at most `limit` per call. A DAG child or
   * parent is left to its fan-in. Each cancel keeps its reason in last_error.
   */
  async expireWaiting(opts: { ttlHours: number; now?: Date; limit?: number }): Promise<Array<{ id: string; kind: string }>> {
    const now = opts.now ?? new Date();
    const cutoff = new Date(now.getTime() - opts.ttlHours * 3_600_000);
    const r = await this.engine.query<{ id: string; kind: string }>(
      `UPDATE jobs
          SET status = 'cancelled',
              finished_at = NOW(),
              updated_at = NOW(),
              lock_until = NULL,
              last_error = $3
        WHERE id IN (
          SELECT j.id FROM jobs j
           WHERE j.status = 'pending' AND j.next_attempt_at < $1
             AND j.parent_job_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM job_children c WHERE c.parent_id = j.id)
           ORDER BY j.next_attempt_at
           LIMIT $2)
          AND status = 'pending'
        RETURNING id, kind`,
      [cutoff, opts.limit ?? 500,
        `${TTL_REASON_PREFIX}: still waiting more than ${opts.ttlHours} h after it was due (MEMRAIN_JOB_WAITING_TTL_HOURS)`],
    );
    return r.rows;
  }

  async cancel(id: string): Promise<JobRow | null> {
    const r = await this.engine.query<RawJobRow>(
      `UPDATE jobs
          SET status = 'cancelled',
              finished_at = NOW(),
              updated_at = NOW(),
              lock_until = NULL
        WHERE id = $1 AND status IN ('pending', 'running')
        RETURNING ${SELECT_COLS}`,
      [id],
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Reset a failed/cancelled job to pending so the worker picks it up.
   *
   * An explicit retry is the operator asserting "run this fresh", so the
   * attempt budgets go back to zero too. A row that reached `failed` did so
   * precisely because `retry_count` passed `max_retries` (or `stall_count`
   * passed `max_stalled`) — leaving those at their exhausted values means the
   * very next ordinary failure or lock expiry terminal-fails the job again
   * immediately, and retry does nothing for the case it exists for.
   * `last_error` is cleared with them: it belongs to the attempt the operator
   * just decided to discard. A capture counts as accepted now and is for the
   * page as it is now; one that wrote is answered from its receipt (http/ingest.ts).
   */
  async retry(id: string): Promise<JobRow | null> {
    return this.reset(id);
  }

  /** `retry`'s reset, optionally only for a row of `kind`, and with another payload. */
  private async reset(id: string, kind?: string, payload?: Record<string, unknown>, succeeded = false, runAt?: Date): Promise<JobRow | null> {
    const params: unknown[] = [id, payload === undefined ? null : JSON.stringify(wellFormJsonbValue(payload)), runAt ?? null];
    let kindClause = "";
    if (kind !== undefined) {
      params.push(kind);
      kindClause = "AND kind = $4";
    }
    const r = await this.engine.query<RawJobRow>(
      `UPDATE jobs
          SET status = 'pending',
              payload = COALESCE($2::text::jsonb, payload),
              next_attempt_at = COALESCE($3::timestamptz, NOW()),
              started_at = NULL,
              finished_at = NULL,
              retry_count = 0,
              stall_count = 0,
              deferred_count = 0,
              last_error = NULL,
              progress = CASE WHEN kind = '${INGEST_CAPTURE_JOB_KIND}'
                THEN jsonb_build_object('accepted_at', NOW())
                WHEN kind = '${CODE_SWEEP_JOB_KIND}' THEN NULL
                ELSE progress END,
              updated_at = NOW()
        WHERE id = $1 AND status IN ('failed', 'cancelled'${succeeded ? ", 'succeeded'" : ""}) ${kindClause}
        RETURNING ${SELECT_COLS}`,
      params,
    );
    return r.rows[0] ? rowToJob(r.rows[0]) : null;
  }

  /**
   * Put a running attempt back to wait until `until`, because what it needs is
   * down for everyone (an LLM outage), not because the job failed. The retry
   * and stall budgets are untouched; `deferred_count` goes up so the caller can
   * cap how long a job waits. Fenced by claim generation like every other
   * attempt write. Returns true when the row was deferred.
   */
  async defer(id: string, gen: number, until: Date, reason: string): Promise<boolean> {
    const r = await this.engine.query<{ id: string }>(
      `UPDATE jobs
          SET status = 'pending',
              next_attempt_at = $3,
              last_error = $4,
              deferred_count = deferred_count + 1,
              started_at = NULL,
              lock_until = NULL,
              updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $2
        RETURNING id`,
      [id, gen, until, `deferred: ${reason}`],
    );
    return r.rows.length > 0;
  }

  async list(opts: ListOptions = {}): Promise<JobRow[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const wheres: string[] = [];
    const params: unknown[] = [];
    if (opts.status) {
      const arr = Array.isArray(opts.status) ? opts.status : [opts.status];
      params.push(arr);
      wheres.push(`status = ANY($${params.length}::text[])`);
    }
    if (opts.kind) {
      params.push(opts.kind);
      wheres.push(`kind = $${params.length}`);
    }
    const whereSql = wheres.length === 0 ? "" : `WHERE ${wheres.join(" AND ")}`;
    params.push(limit);
    const r = await this.engine.query<RawJobRow>(
      `SELECT ${SELECT_COLS}
         FROM jobs
         ${whereSql}
        ORDER BY created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    return r.rows.map(rowToJob);
  }

  /**
   * Replace a running job's structured progress. Fenced by claim generation:
   * a late write after the job finished, or from an attempt a newer one has
   * re-claimed, is a no-op. Returns true when a row was updated.
   */
  async updateProgress(
    id: string,
    gen: number,
    progress: Record<string, unknown>,
  ): Promise<boolean> {
    const r = await this.engine.query<{ id: string }>(
      `UPDATE jobs SET progress = $2::text::jsonb, updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $3
        RETURNING id`,
      [id, JSON.stringify(wellFormJsonbValue(progress)), gen],
    );
    return r.rows.length > 0;
  }

  /**
   * Accumulate token/cost usage onto a running job's counters (migration 083).
   * Deltas add; negative or non-finite inputs are clamped to 0. Fenced by claim
   * generation like updateProgress. Returns true when a row was updated.
   */
  async recordUsage(
    id: string,
    gen: number,
    usage: JobUsageDelta,
  ): Promise<boolean> {
    const clamp = (v: number | undefined): number =>
      v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;
    const inTok = Math.trunc(clamp(usage.tokensInput));
    const outTok = Math.trunc(clamp(usage.tokensOutput));
    const cacheTok = Math.trunc(clamp(usage.tokensCacheRead));
    const cost = clamp(usage.costUsd);
    if (inTok === 0 && outTok === 0 && cacheTok === 0 && cost === 0) {
      return false;
    }
    const r = await this.engine.query<{ id: string }>(
      `UPDATE jobs
          SET tokens_input = tokens_input + $2,
              tokens_output = tokens_output + $3,
              tokens_cache_read = tokens_cache_read + $4,
              cost_usd = cost_usd + $5,
              updated_at = NOW()
        WHERE id = $1 AND status = 'running' AND claim_generation = $6
        RETURNING id`,
      [id, inTok, outTok, cacheTok, cost, gen],
    );
    return r.rows.length > 0;
  }

  /**
   * Delete a single job row. Terminal statuses only — a pending/running row
   * must be cancelled first so the worker can't complete into a void.
   */
  async remove(id: string): Promise<boolean> {
    const r = await this.engine.query<{ id: string }>(
      `DELETE FROM jobs
        WHERE id = $1 AND status IN ('succeeded', 'failed', 'cancelled')
        RETURNING id`,
      [id],
    );
    return r.rows.length > 0;
  }

  /**
   * Delete old terminal jobs (the table otherwise grows unbounded). Defaults:
   * every terminal status, older than 30 days by `updated_at`. Returns the
   * number of rows deleted — or, with `dryRun`, the number that would be.
   */
  async prune(opts: PruneOptions = {}): Promise<number> {
    const statuses = opts.statuses ?? ["succeeded", "failed", "cancelled"];
    const terminal: JobStatus[] = ["succeeded", "failed", "cancelled"];
    for (const s of statuses) {
      if (!terminal.includes(s)) {
        throw new Error(`Queue.prune: '${s}' is not a terminal status`);
      }
    }
    if (statuses.length === 0) return 0;
    const olderThan =
      opts.olderThan ?? new Date(Date.now() - 30 * 86_400_000);
    if (opts.dryRun) {
      const r = await this.engine.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM jobs
          WHERE status = ANY($1::text[]) AND updated_at < $2`,
        [statuses, olderThan],
      );
      return r.rows[0]?.n ?? 0;
    }
    const r = await this.engine.query<{ id: string }>(
      `DELETE FROM jobs
        WHERE status = ANY($1::text[]) AND updated_at < $2
        RETURNING id`,
      [statuses, olderThan],
    );
    return r.rows.length;
  }

  async stats(): Promise<Record<JobStatus, number>> {
    const r = await this.engine.query<{ status: JobStatus; n: number }>(
      `SELECT status, COUNT(*)::int AS n FROM jobs GROUP BY status`,
    );
    const out: Record<JobStatus, number> = {
      pending: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const row of r.rows) out[row.status] = row.n;
    return out;
  }

  /**
   * Counts per kind and status, plus the rows waiting out an outage and the
   * running rows claimed longer ago than `wedgeSeconds` (default 1 h). Sorted
   * by kind.
   */
  async statsByKind(opts: { wedgeSeconds?: number } = {}): Promise<KindStats[]> {
    const wedgeSeconds = opts.wedgeSeconds ?? 3600;
    const r = await this.engine.query<{
      kind: string;
      status: JobStatus;
      n: number;
      deferred: number;
      wedged: number;
    }>(
      `SELECT kind, status, COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE status = 'pending'
                               AND last_error LIKE 'deferred:%')::int AS deferred,
              COUNT(*) FILTER (WHERE status = 'running'
                               AND started_at IS NOT NULL
                               AND started_at < NOW() - $1 * INTERVAL '1 second')::int AS wedged
         FROM jobs
        GROUP BY kind, status`,
      [wedgeSeconds],
    );
    const byKind = new Map<string, KindStats>();
    for (const row of r.rows) {
      const k = byKind.get(row.kind) ?? {
        kind: row.kind,
        pending: 0,
        running: 0,
        succeeded: 0,
        failed: 0,
        cancelled: 0,
        deferred: 0,
        wedged: 0,
      };
      k[row.status] = row.n;
      k.deferred += row.deferred;
      k.wedged += row.wedged;
      byKind.set(row.kind, k);
    }
    return [...byKind.values()].sort((a, b) => a.kind.localeCompare(b.kind));
  }

  /** `last_error` of the rows that failed since `since`, newest first, capped. */
  async recentFailures(
    since: Date,
    limit = 1000,
  ): Promise<{ kind: string; lastError: string | null }[]> {
    const r = await this.engine.query<{ kind: string; last_error: string | null }>(
      `SELECT kind, last_error FROM jobs
        WHERE status = 'failed' AND finished_at >= $1
        ORDER BY finished_at DESC
        LIMIT $2`,
      [since, limit],
    );
    return r.rows.map((row) => ({ kind: row.kind, lastError: row.last_error }));
  }
}
