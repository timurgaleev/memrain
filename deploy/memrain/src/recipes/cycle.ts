/**
 * Cycle loop recipe — replaces the old dream.ts.
 *
 * Periodically runs `core/cycle/runCycleOnce()` (the maintenance phase
 * pipeline). Honours quiet hours so it doesn't fight interactive MCP
 * recall traffic for CPU. Skips embed-stale during quiet hours but still
 * runs the cheap read-only phases (reconcile-links, snapshot) — those are
 * useful state even during a quiet-hours window.
 */
import type { Storage } from "../core/storage.ts";
import {
  ALL_PHASES,
  deepSynthEnabled,
  enabledSynthesisPhases,
  runCycleOnce,
  runInAbortableBatchScope,
  type CycleOptions,
  type PhaseName,
} from "../core/cycle/index.ts";
import { consoleProgress } from "../core/output/progress.ts";
import { nightRunCutoff, phasesRunSince, phasesRunTodayUtc, recordPhaseRun } from "../core/cycle/phase-runs.ts";
import { inQuietHours, nextWindowStart, nightWindow, quietWindow, type QuietWindow } from "../core/jobs/quiet-hours.ts";
import { runDeepSynthPhase } from "../core/synthesis/deep-synth.ts";
import { reflectionsSourceId } from "../core/synthesis/reflections.ts";
import { backfillEnabled } from "../core/cycle/conversation-facts-backfill.ts";
import { connectorFactsScheduled } from "../core/cycle/connector-facts.ts";
import { cycleDaemonPause, recordCycleRun } from "../core/daemons/cycle-daemon.ts";
import {
  tryAcquireDbLock,
  reapDeadHolderLocks,
  CYCLE_LOCK_ID,
  startLockHeartbeat,
  type DbLockHandle,
} from "../core/db-lock.ts";

export interface CycleRunEvent {
  phase: "start" | "end";
  ok?: boolean;
  latencyMs?: number;
}

export interface CycleLoopOptions {
  /** Interval between ticks, ms. */
  intervalMs: number;
  /** Forwarded to embed-stale. Default 30. */
  staleDays?: number;
  /** Live-activity hook around each cycle run. Errors it throws are dropped. */
  onRun?: (e: CycleRunEvent) => void;
}

function notifyRun(hook: CycleLoopOptions["onRun"], e: CycleRunEvent): void {
  try {
    hook?.(e);
  } catch {
    // an observer must never touch the cycle
  }
}

export interface CycleHandle {
  stop: () => Promise<void>;
}

// Cycle-lock TTL, minutes. 5 (not 30) so a crashed or cross-host holder's row
// TTL-expires within 5 min and the next tick's host-agnostic tryAcquireDbLock
// upsert reclaims it — instead of a dead container's lock blocking the cycle for
// the full 30 min. Healthy long runs stay alive via the sub-TTL refresher (every
// 30s).
const LOCK_TTL_MINUTES = 5;

// The first tick fires after THIS short delay (boot CPU headroom), not the full
// interval. A long `intervalMs` (e.g. the 6h prod default) deferred the first
// tick a full interval, and every container recreation (deploy / OOM restart)
// reset that timer — so a brain redeployed more often than its interval never
// completed a tick and its maintenance cycle starved (caught by the
// cycle-freshness doctor check: snapshots 53h stale despite a 6h interval).
// 60s gives boot headroom without coupling first-cycle latency to the interval.
// Tunable via MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS for a tiny instance where 60s of
// boot contention (serve + jobs worker init) is still too eager.
const DEFAULT_INITIAL_TICK_DELAY_MS = 60_000;

function initialTickDelayMs(): number {
  const raw = process.env.MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS;
  if (raw === undefined || raw === "") return DEFAULT_INITIAL_TICK_DELAY_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_INITIAL_TICK_DELAY_MS;
}

/**
 * Delay before the FIRST tick: short enough that a frequently-redeployed brain
 * still cycles, but never longer than the interval itself (a sub-minute test
 * interval keeps its own cadence).
 */
export function firstTickDelayMs(intervalMs: number): number {
  return Math.min(Math.max(0, intervalMs), initialTickDelayMs());
}

// Phases skipped during quiet hours. embed-stale and embed-gaps call Bedrock;
// mirror-pages re-embeds stale/missing page mirrors (also Bedrock); extract-timeline (when
// MEMRAIN_MEETING_TIMELINE=1) is a replace-own-projection that re-derives every
// meeting's events, so it is write-heavy on a meeting-rich vault.
const COSTLY_PHASES: ReadonlySet<PhaseName> = new Set([
  "embed-stale",
  "embed-gaps",
  "mirror-pages",
  "embed-facts",
  "extract-timeline",
]);

/**
 * Delay before the NEXT tick. A skipped (lock-contended) tick retries within the
 * TTL window so a crashed cross-host holder doesn't stall the cycle a full
 * interval; a tick that ran re-arms at the normal interval.
 */
export function nextTickDelayMs(intervalMs: number, skipped: boolean): number {
  return skipped
    ? Math.min(intervalMs, LOCK_TTL_MINUTES * 60 * 1000)
    : intervalMs;
}

// How far past the quiet window's opening the aligned tick lands, so it starts
// clearly inside the window; and how soon a tick that ran into the window from
// before it is followed by one that starts inside it.
const QUIET_ALIGN_SLACK_MS = 60_000;
const QUIET_CATCHUP_MS = 60_000;

/**
 * Re-arm delay that keeps one tick a day inside the quiet window, where the
 * quiet-only work (synthesis chain, reflections, patterns, deep-synth) runs.
 * A plain interval counted from container start rarely starts a tick there.
 * When the window opens before the regular next tick, the tick moves to its
 * opening; a tick that started before the window and ended inside it is
 * followed at once by one that starts inside it. A window that a clock change
 * skips has no tick inside it that night; the next night has one again.
 */
export function quietAlignedDelayMs(
  delayMs: number,
  now: Date,
  startedInQuiet: boolean,
  win: QuietWindow = nightWindow(),
): number {
  if (!startedInQuiet && inQuietHours(now, win)) {
    return Math.min(delayMs, QUIET_CATCHUP_MS);
  }
  return Math.min(delayMs, nextWindowStart(now, win).getTime() - now.getTime() + QUIET_ALIGN_SLACK_MS);
}

/** Parse the `MEMRAIN_CYCLE_SKIP_PHASES` CSV into a phase-name set. */
export function parseSkipPhases(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}

/** Positive-integer env override with a fallback (0/blank/garbage → fallback). */
export function capEnv(raw: string | undefined, fallback: number): number {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** `MEMRAIN_SYNTHESIS_ONCE_PER_DAY`: on unless set to 0. */
export function synthesisOncePerDay(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MEMRAIN_SYNTHESIS_ONCE_PER_DAY !== "0";
}

/**
 * Build a tick's phase list. Quiet hours drop COSTLY_PHASES (embed-stale etc.)
 * AND are the only window where the opt-in synthesis chain runs (it's the
 * heaviest Haiku work, so keep it off peak). A synthesis phase named in
 * `ranTonight` has already run this night and is left out, so a short tick
 * interval does not multiply its bill; the facts backfill keeps its UTC day
 * (`ranTodayUtc`). With `pauseOff` (MEMRAIN_QUIET_HOURS=off) the window still
 * holds the nightly work and nothing is dropped in it. The operator skip-list
 * applies last.
 */
export function selectTickPhases(opts: {
  /** The tick started inside the night window. */
  inQuiet: boolean;
  /** Quiet hours are off: the night window pauses nothing. */
  pauseOff?: boolean;
  /** The overnight steps that are switched on (enabledSynthesisPhases). */
  synthPhases: readonly PhaseName[];
  factsBackfillEnabled?: boolean;
  /** Extraction is on and a connector account opted into connector facts. */
  connectorFactsEnabled?: boolean;
  skipPhases: Set<string>;
  ranTonight?: ReadonlySet<string>;
  ranTodayUtc?: ReadonlySet<string>;
}): PhaseName[] {
  const paused = opts.inQuiet && !opts.pauseOff;
  const base: PhaseName[] = paused
    ? ALL_PHASES.filter((p) => !COSTLY_PHASES.has(p))
    : [...ALL_PHASES];
  if (opts.inQuiet) {
    base.push(...opts.synthPhases.filter((p) => !opts.ranTonight?.has(p)));
  }
  if (opts.factsBackfillEnabled && !paused && !opts.ranTodayUtc?.has("conversation-facts-backfill")) {
    base.push("conversation-facts-backfill");
  }
  // Every tick: each account's own daily cap and page limit bound it.
  if (opts.connectorFactsEnabled) base.push("connector-facts");
  // Last, so the note holds what the steps before it learned in this tick.
  return [...base.filter((p) => p !== "learned-note"), "learned-note" as const].filter((p) => !opts.skipPhases.has(p));
}

/**
 * The paid deep-synth pass, bound to the cycle lock's heartbeat: a lock lost
 * mid-pass stops its Bedrock calls at once and ends it before the next question.
 */
export function runDeepSynthUnderLock(
  storage: Storage,
  signal: AbortSignal,
  run: typeof runDeepSynthPhase = runDeepSynthPhase,
): ReturnType<typeof runDeepSynthPhase> {
  return runInAbortableBatchScope(signal, () => run(storage, { signal, persistSourceId: reflectionsSourceId() }));
}

/** The name deep-synth is recorded under in cycle_phase_runs, beside the phases. */
export const DEEP_SYNTH_RUN = "deep-synth";

/**
 * The night's one deep-synth pass: null when `ranTonight` already holds it, so
 * several ticks in one window pay once. A pass that failed counts as a run,
 * like a failed phase; one that never started (`ran: false`) does not.
 */
export async function runNightlyDeepSynth(
  storage: Storage,
  signal: AbortSignal,
  ranTonight: ReadonlySet<string> | undefined,
  run: typeof runDeepSynthPhase = runDeepSynthPhase,
): Promise<Awaited<ReturnType<typeof runDeepSynthPhase>> | null> {
  if (ranTonight?.has(DEEP_SYNTH_RUN)) return null;
  try {
    const ds = await runDeepSynthUnderLock(storage, signal, run);
    if (ds.ran) await recordPhaseRun(storage.engine(), DEEP_SYNTH_RUN, "ok");
    return ds;
  } catch (e) {
    await recordPhaseRun(storage.engine(), DEEP_SYNTH_RUN, "fail");
    throw e;
  }
}

export function startCycleLoop(
  storage: Storage,
  options: CycleLoopOptions,
): CycleHandle {
  const staleDays = options.staleDays ?? 30;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // The lock held by an in-flight tick, tracked at loop scope so a graceful
  // stop() can release it deterministically — otherwise a SIGTERM landing
  // mid-tick (every deploy) would abandon the tick's `finally` and strand the
  // lock until the TTL lapses. `null` between ticks.
  let currentLock: DbLockHandle | null = null;

  // Operator escape hatch: drop named phases from every tick. Exists so a phase
  // with a live defect (e.g. a memory spike that SIGKILLs the tick before it can
  // snapshot) can be isolated WITHOUT losing the rest of the maintenance cycle,
  // while the defect is root-caused. CSV of PhaseName, e.g.
  // MEMRAIN_CYCLE_SKIP_PHASES=extract-timeline.
  const skipPhases = parseSkipPhases(process.env.MEMRAIN_CYCLE_SKIP_PHASES);

  const synthOnce = synthesisOncePerDay();
  // Work that only a quiet-hours tick does; with any of it on, the re-arm keeps
  // one tick a day inside the window. Read at each tick and at each re-arm.
  const quietWork = (): boolean => enabledSynthesisPhases().length > 0 || deepSynthEnabled();

  const runTick = async (): Promise<void> => {
    if (stopped) return;
    const now = new Date();
    // Opt-in (default-OFF) overnight steps, added to QUIET-HOURS ticks only: they
    // are the costly model work, so they run when interactive recall traffic is
    // low. Each step has its own switch; the counts below bound the chain behind
    // MEMRAIN_DREAM_SYNTHESIS (atoms→concepts→takes→grade→calibration).
    const synthPhases = enabledSynthesisPhases();
    const synthCaps = synthPhases.length > 0
      ? {
          maxDocs: capEnv(process.env.MEMRAIN_DREAM_SYNTHESIS_MAX_DOCS, 25),
          maxConcepts: capEnv(process.env.MEMRAIN_DREAM_SYNTHESIS_MAX_CONCEPTS, 30),
          maxTakes: capEnv(process.env.MEMRAIN_DREAM_SYNTHESIS_MAX_TAKES, 25),
          minGraded: capEnv(process.env.MEMRAIN_DREAM_SYNTHESIS_MIN_GRADED, 5),
        }
      : undefined;
    // Read on every tick, never once at start: the hours and the zone are live settings.
    const night = nightWindow();
    const inQuiet = inQuietHours(now, night);
    const pauseOff = quietWindow() === null;

    // Background sweep: reclaim a `memrain-cycle` lock stranded by a holder that
    // crashed (OOM/SIGKILL) on THIS host, so a dead row never blocks a tick for
    // the full TTL. tryAcquireDbLock only reclaims on contention; this is the
    // proactive sweep. Best-effort — never let it abort the tick.
    try {
      await reapDeadHolderLocks(storage.engine());
    } catch {
      /* best-effort sweep */
    }

    // A paused cycle daemon (daemon_controls) skips the tick and looks again
    // within the lock-TTL window, so a resume takes effect without waiting a
    // full interval.
    const pause = await cycleDaemonPause(storage.engine());
    if (pause) {
      console.log(`[cycle] tick status=skipped reason=paused (${pause})`);
      if (!stopped) timer = setTimeout(runTick, nextTickDelayMs(options.intervalMs, true));
      return;
    }

    // Cross-process guard: another daemon (or a manual `cycle` run) may already
    // be working this brain. The DB lock serializes the maintenance pipeline so
    // two cycles don't fight over the same phases. A null handle means a live
    // holder owns the lock — skip this tick and re-arm the next one SOON (a
    // crashed cross-host holder's row TTL-expires within LOCK_TTL_MINUTES, then
    // the next tick's tryAcquireDbLock upsert reclaims it).
    let skipped = false;
    const lock = await tryAcquireDbLock(
      storage.engine(),
      CYCLE_LOCK_ID,
      LOCK_TTL_MINUTES,
    );
    if (!lock) {
      skipped = true;
      console.log(`[cycle] tick status=skipped reason=cycle_already_running (another holder owns ${CYCLE_LOCK_ID})`);
    } else {
      currentLock = lock;
      // Read under the lock: a holder that just finished has recorded its runs.
      const factsBackfillEnabled = backfillEnabled();
      const ranTonight = quietWork() && inQuiet && synthOnce
        ? await phasesRunSince(storage.engine(), nightRunCutoff(now, night)) : undefined;
      const ranTodayUtc = factsBackfillEnabled && (!inQuiet || pauseOff)
        ? await phasesRunTodayUtc(storage.engine(), now) : undefined;
      const connectorFactsEnabled = await connectorFactsScheduled(storage.engine());
      const phases = selectTickPhases({ inQuiet, pauseOff, synthPhases, factsBackfillEnabled, connectorFactsEnabled, skipPhases, ...(ranTonight ? { ranTonight } : {}), ...(ranTodayUtc ? { ranTodayUtc } : {}) });
      const opts: CycleOptions = {
        phases,
        staleDays,
        progress: consoleProgress("cycle"),
        storage,
        ...(synthCaps ? { synthesis: synthCaps } : {}),
      };
      // Heartbeat: refresh the lock every ~TTL/10 (30s for the 5 min TTL) so a
      // long run (a heavy embed-stale pass) cannot outlive the short TTL and let
      // a second cycle acquire concurrently. The short TTL is what lets a crashed
      // holder on ANY host be reclaimed fast; this refresh keeps a HEALTHY long
      // run alive under it, and its signal stops a run whose lock was taken.
      const heartbeat = startLockHeartbeat(lock);
      try {
        const runStart = Date.now();
        notifyRun(options.onRun, { phase: "start" });
        let r;
        try {
          r = await runCycleOnce(storage.engine(), { ...opts, signal: heartbeat.signal });
        } catch (e) {
          notifyRun(options.onRun, { phase: "end", ok: false, latencyMs: Date.now() - runStart });
          throw e;
        }
        notifyRun(options.onRun, { phase: "end", ok: r.status !== "fail", latencyMs: Date.now() - runStart });
        await recordCycleRun(storage.engine(), r.status !== "fail", r.outcome);
        const mark = (s: string) => (s === "fail" ? "FAIL" : s); // ok | warn | FAIL
        const summary = r.phases
          .map((p) => `${p.phase}=${mark(p.status)}`)
          .join(" ");
        const stopped = (r.outcome === "partial"
          ? ` reason=${r.reason ?? "aborted"} phasesNotRun=${(r.phasesNotRun ?? []).join(",") || "-"}`
          : "") + (r.orphanedPhase ? ` orphanedPhase=${r.orphanedPhase}` : "");
        console.log(
          `[cycle] tick status=${mark(r.status)} outcome=${r.outcome}${stopped} ${summary} duration=${
            new Date(r.finishedAt).getTime() - new Date(r.startedAt).getTime()
          }ms${inQuiet && !pauseOff ? " (quiet — embed-stale skipped)" : ""}`,
        );
        // Opt-in (default-OFF) PAID deep-synthesis cadence: a Sonnet `think` pass
        // over the top synth_concepts as standing questions, USD-budget-capped.
        // Quiet hours only (heaviest + paid) and inside the held lock so it never
        // overlaps another cycle. Results are RETURNED (memrain writes nothing back);
        // logged for the operator. Fail-soft — never let it abort the tick.
        // A run that lost its lock must not start more paid work.
        if (inQuiet && r.outcome === "complete" && deepSynthEnabled()) {
          try {
            const ds = await runNightlyDeepSynth(storage, heartbeat.signal, ranTonight);
            if (ds?.ran) {
              console.log(
                `[cycle] deep-synth: ${ds.syntheses.length}/${ds.questionsAsked} synthesized, ${ds.saved.length} saved, ${ds.unchanged} unchanged,` +
                  ` spent $${ds.spentUsd.toFixed(4)}` +
                  (ds.budgetExhausted ? " [budget exhausted]" : "") +
                  (heartbeat.signal.aborted ? ` [stopped: ${String(heartbeat.signal.reason)}]` : ""),
              );
            }
          } catch (e) {
            console.warn(
              `[cycle] deep-synth failed:`,
              e instanceof Error ? e.message : e,
            );
          }
        }
      } catch (e) {
        await recordCycleRun(storage.engine(), false, "error");
        console.warn(
          `[cycle] tick failed:`,
          e instanceof Error ? e.message : e,
        );
      } finally {
        heartbeat.stop();
        try {
          await lock.release();
        } catch (e) {
          // Swallow by design (TTL is the backstop), but say so — a stranded
          // lock row otherwise blocks ticks until expiry with zero diagnostic.
          console.error(
            `[cycle] lock release failed (row may persist until TTL expiry):`,
            e instanceof Error ? e.message : e,
          );
        }
        currentLock = null;
      }
    }
    if (!stopped) {
      const delay = nextTickDelayMs(options.intervalMs, skipped);
      timer = setTimeout(
        runTick,
        quietWork() && !skipped ? quietAlignedDelayMs(delay, new Date(), inQuiet) : delay,
      );
    }
  };

  // First tick after a short boot-headroom delay (NOT the full interval) so a
  // brain redeployed more often than its interval still completes ticks.
  timer = setTimeout(runTick, firstTickDelayMs(options.intervalMs));

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      // Release a lock held by an in-flight tick BEFORE the caller closes the
      // engine (serve's shutdown does `await cycle.stop()` then `storage.close()`).
      // The tick's own `finally` would otherwise race the engine close. Idempotent
      // with that `finally`; either order leaves the row deleted. NOTE: this does
      // NOT await the in-flight tick — it releases the lock while the tick may
      // still be running, which is safe ONLY because the sole caller (serve's
      // shutdown) closes the engine and exits immediately after. In a keep-alive
      // context this would let a competitor acquire mid-work; don't reuse it so.
      if (currentLock) {
        try {
          await currentLock.release();
        } catch (e) {
          // Swallow by design (TTL is the backstop), but say so — a stranded
          // lock row otherwise blocks ticks until expiry with zero diagnostic.
          console.error(
            `[cycle] lock release failed on stop (row may persist until TTL expiry):`,
            e instanceof Error ? e.message : e,
          );
        }
        currentLock = null;
      }
    },
  };
}
