/**
 * The `code_sweep` job: serve queues one at each start instead of reading the
 * code roots beside its other boot work. It waits some minutes, runs at the
 * lowest priority, and steps aside for the upkeep cycle between two files.
 * The row, not the process, says that a sweep is due, so a restart in the
 * middle loses nothing: the next worker goes on with the files not read yet,
 * and the code tools keep saying `indexing` until the run is through.
 */
import type { Engine } from "./engine/interface.ts";
import type { Storage } from "./storage.ts";
import { CYCLE_LOCK_ID, inspectLock, isLockHolderLive } from "./db-lock.ts";
import { registerHandler } from "./jobs/handlers.ts";
import { CODE_SWEEP_JOB_KIND } from "./jobs/kinds.ts";
import { Queue } from "./jobs/queue.ts";
import { MAX_DEFERS } from "./jobs/worker.ts";
import { DeferJobError, UnrecoverableJobError } from "./jobs/types.ts";
import { CodeSweepBusyError, configuredCodeRoots, type SweepCodeOptions, type SweepCodeResult } from "./sweep-code.ts";

/** How long after a start the sweep waits: a deploy's first minutes belong to requests. */
const START_DELAY_MS = 3 * 60_000;
/** How long a sweep waits for another one, or for the upkeep cycle. */
const BUSY_WAIT_MS = 5 * 60_000;
/** How long it waits before it looks again for a folder it could not read. */
const UNREAD_WAIT_MS = 3_600_000;
/** How often the running sweep looks for the upkeep cycle. */
const CYCLE_CHECK_MS = 10_000;
/** A first read of large roots takes hours on a small host; set on the row, so a short MEMRAIN_JOB_TIMEOUT_MS cannot end it half way. */
const SWEEP_TIMEOUT_MS = 12 * 3_600_000;
/** In the row's progress: dollars of the embedding limit this sweep has reserved. */
const RESERVED = "embed_reserved_usd";

/** Queue the sweep for this start. One row: one that waits or runs is kept with the time it has, a finished or dead one runs again. */
export async function queueCodeSweep(engine: Engine, now = Date.now()): Promise<void> {
  const runAt = new Date(now + START_DELAY_MS);
  await new Queue(engine).enqueueOrRevive(
    { kind: CODE_SWEEP_JOB_KIND, id: CODE_SWEEP_JOB_KIND, priority: 10, runAt, timeoutMs: SWEEP_TIMEOUT_MS },
    { succeeded: true },
  );
}

export interface CodeSweepJobDeps {
  sweep(storage: Storage, opts: SweepCodeOptions): Promise<SweepCodeResult>;
  /** False while MEMRAIN_BOOT_CODE_SWEEP is off: a row left from before is refused. */
  enabled: boolean;
  options?: Partial<SweepCodeOptions>;
  onDone?(result: SweepCodeResult): void;
}

/**
 * The sweep of a server without a jobs worker: nobody would take the job, so it
 * runs here, and comes back by itself when another sweep runs (or died a moment
 * ago and still holds the lock) or a folder could not be read. All its tries
 * stay under one embedding limit.
 */
export async function sweepWithoutWorker(
  storage: Storage,
  deps: Pick<CodeSweepJobDeps, "sweep" | "options" | "onDone"> & { waitMs?: number },
  triesLeft = MAX_DEFERS,
  spentUsd = 0,
): Promise<void> {
  const reserved = { usd: spentUsd, save: async (usd: number) => { reserved.usd = usd; } };
  let wait: number | null = null;
  try {
    const r = await deps.sweep(storage, { ...deps.options, paths: configuredCodeRoots(), reserved });
    deps.onDone?.(r);
    if (r.unread) wait = UNREAD_WAIT_MS;
    else if (r.interrupted) wait = BUSY_WAIT_MS;
  } catch (e) {
    if (e instanceof CodeSweepBusyError) wait = BUSY_WAIT_MS;
    console.warn("[code] boot sweep failed:", e instanceof Error ? e.message : e);
  }
  if (wait === null || triesLeft <= 0) return;
  setTimeout(() => void sweepWithoutWorker(storage, deps, triesLeft - 1, reserved.usd), deps.waitMs ?? wait).unref();
}

/**
 * Register the handler. It reads the configured roots and nothing from the
 * payload: a submitted job can never name a directory of the server.
 */
export function registerCodeSweepHandler(storage: Storage, deps: CodeSweepJobDeps): void {
  registerHandler(CODE_SWEEP_JOB_KIND, async (_payload, ctx) => {
    const paths = configuredCodeRoots();
    if (!deps.enabled || paths.length === 0) throw new UnrecoverableJobError("code_sweep: the code sweep is switched off");
    const wait = (reason: string, ms = BUSY_WAIT_MS) => new DeferJobError(new Date(Date.now() + ms), reason);
    let checked = 0;
    const cycleRuns = async (): Promise<boolean> => {
      if (Date.now() - checked < CYCLE_CHECK_MS) return false;
      checked = Date.now();
      const lock = await inspectLock(storage.engine(), CYCLE_LOCK_ID);
      return lock !== null && isLockHolderLive(lock);
    };
    // The embedding limit is the sweep's, not the round's: what was reserved before a pause stays on the row.
    const spent = Number(ctx.job.progress?.[RESERVED]);
    const reserved = { usd: Number.isFinite(spent) ? spent : 0, save: async (usd: number) => ctx.updateProgress?.({ [RESERVED]: usd }) };
    let r: SweepCodeResult;
    try {
      r = await deps.sweep(storage, { ...deps.options, paths, ...(ctx.signal ? { signal: ctx.signal } : {}), pause: cycleRuns, reserved });
    } catch (e) {
      if (e instanceof CodeSweepBusyError) throw wait("code_sweep_running");
      throw e;
    }
    ctx.signal?.throwIfAborted();
    if (r.interrupted) throw wait("code_sweep_interrupted");
    deps.onDone?.(r);
    if (r.unread) throw wait("code_sweep_unread_folder", UNREAD_WAIT_MS);
    return { scanned: r.scanned, reindexed: r.reindexed, skipped: r.skipped, errors: r.errors.length };
  });
}
