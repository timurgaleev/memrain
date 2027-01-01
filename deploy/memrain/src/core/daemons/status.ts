/**
 * The operator's view of the daemons (CLI `memrain daemons`, MCP
 * `daemons_status`): what is registered, what is paused
 * and by whom, which process leads the scheduler and how fresh its tick is.
 */
import type { Engine } from "../engine/interface.ts";
import { inspectLock, isLockHolderLive } from "../db-lock.ts";
import { OperationError } from "../operation-error.ts";
import {
  ALL,
  envSwitches,
  pauseDaemon,
  readControls,
  resolveControl,
  resumeDaemon,
  setDaemonEnabled,
  setDaemonEnabledForAll,
  type DaemonControlRow,
} from "./controls.ts";
import { CronError, assertTimeZone, nextFire, parseCron, windowKey } from "./cron.ts";
import { getDaemon, listDaemons, type DaemonSpec } from "./registry.ts";
import { DAEMON_LOCK_ID } from "./scheduler.ts";
import { DIGEST_DAEMON } from "../digest/daemon.ts";
import { digestState, type DigestState } from "../digest/state.ts";

export interface PauseInfo {
  by: string | null;
  reason: string | null;
  at: string | null;
}

export interface DaemonSourceStatus {
  source_id: string;
  /** This source's own switch; null follows the daemon-wide one. */
  enabled: boolean | null;
  paused: PauseInfo | null;
  last_window: string | null;
  last_run_at: string | null;
  last_outcome: string | null;
  consecutive_failures: number;
}

export interface DaemonStatus {
  name: string;
  kind: string;
  schedule: string;
  lane: string;
  paid: boolean;
  enabled: boolean;
  env_disabled: boolean;
  paused: PauseInfo | null;
  next_window: string | null;
  last_window: string | null;
  last_run_at: string | null;
  last_outcome: string | null;
  consecutive_failures: number;
  sources: DaemonSourceStatus[];
}

export interface DaemonsReport {
  scheduler: {
    /** MEMRAIN_DAEMONS=1 in the process answering. */
    enabled_here: boolean;
    leader: { holder: string; tick_age_s: number | null; live: boolean } | null;
  };
  paused_all: PauseInfo | null;
  daemons: DaemonStatus[];
  /** Whether the owner's own morning digest goes out: its task runs per person, so its row alone does not say. */
  digest: DigestState;
}

const pauseOf = (r: DaemonControlRow | undefined | null): PauseInfo | null =>
  r?.paused ? { by: r.paused_by, reason: r.paused_reason, at: r.paused_at } : null;

function scheduleOf(spec: DaemonSpec, wide: DaemonControlRow | undefined): string {
  if (spec.schedule === "external") return "external";
  const row = spec.settingsSchedule ? undefined : wide;
  return `${row?.cron ?? spec.schedule.cron} @ ${row?.timezone ?? spec.schedule.timezone ?? "UTC"}`;
}

function nextWindow(spec: DaemonSpec, wide: DaemonControlRow | undefined, now: Date): string | null {
  if (spec.schedule === "external") return null;
  const row = spec.settingsSchedule ? undefined : wide;
  const tz = row?.timezone ?? spec.schedule.timezone ?? "UTC";
  try {
    const f = nextFire(parseCron(row?.cron ?? spec.schedule.cron), now, assertTimeZone(tz));
    return f ? windowKey(f, tz) : null;
  } catch (e) {
    if (e instanceof CronError) return null;
    throw e;
  }
}

export async function daemonsStatus(engine: Engine, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<DaemonsReport> {
  const rows = await readControls(engine);
  const switches = envSwitches(env);
  const lock = await inspectLock(engine, DAEMON_LOCK_ID);
  const daemons = listDaemons().map((spec): DaemonStatus => {
    const wide = rows.find(r => r.daemon === spec.name && r.source_id === ALL);
    const ctl = resolveControl(rows, spec.name, ALL);
    return {
      name: spec.name,
      kind: spec.kind,
      schedule: scheduleOf(spec, wide),
      lane: spec.lane,
      paid: spec.paid,
      enabled: ctl.enabled ?? spec.defaultEnabled,
      env_disabled: switches.disabled.has(spec.name),
      paused: pauseOf(wide),
      next_window: nextWindow(spec, wide, now),
      last_window: wide?.last_window ?? null,
      last_run_at: wide?.last_run_at ?? null,
      last_outcome: wide?.last_outcome ?? null,
      consecutive_failures: wide?.consecutive_failures ?? 0,
      sources: rows.filter(r => r.daemon === spec.name && r.source_id !== ALL).map(r => ({
        source_id: r.source_id,
        enabled: r.enabled,
        paused: pauseOf(r),
        last_window: r.last_window,
        last_run_at: r.last_run_at,
        last_outcome: r.last_outcome,
        consecutive_failures: r.consecutive_failures,
      })),
    };
  });
  return {
    scheduler: {
      enabled_here: switches.on,
      leader: lock
        ? {
            holder: `${lock.holder_host}:${lock.holder_pid}`,
            tick_age_s: lock.ms_since_last_refresh === null ? null : Math.floor(lock.ms_since_last_refresh / 1000),
            live: isLockHolderLive(lock, 5),
          }
        : null,
    },
    paused_all: pauseOf(rows.find(r => r.daemon === ALL && r.source_id === ALL)),
    daemons,
    digest: await digestState(engine, null, env, now),
  };
}

/**
 * The same report for an app, which may read only `reads`: the other rows are a
 * number, and who paused a task, why, and the host's name are left out.
 */
export function daemonsForApp(report: DaemonsReport, reads: ReadonlySet<string>) {
  const when = (p: PauseInfo | null) => p && { at: p.at };
  const leader = report.scheduler.leader;
  return {
    ...report,
    scheduler: { ...report.scheduler, leader: leader && { tick_age_s: leader.tick_age_s, live: leader.live } },
    paused_all: when(report.paused_all),
    daemons: report.daemons.map((d) => {
      const sources = d.sources.filter((s) => reads.has(s.source_id)).map((s) => ({ ...s, paused: when(s.paused) }));
      return { ...d, paused: when(d.paused), sources, sources_elsewhere: d.sources.length - sources.length };
    }),
  };
}

const SOURCE_RE = /^[A-Z0-9][\w.-]{0,63}$/i;
const MAX_REASON = 200;

export interface ControlArgs {
  action?: unknown;
  daemon?: unknown;
  source_id?: unknown;
  reason?: unknown;
}

const ACTIONS = ["pause", "resume", "enable", "disable"] as const;

/**
 * Pause, resume, enable or disable. `all` (or `*`) as the daemon means every
 * daemon for a pause or resume; enabling or disabling needs a named daemon.
 */
export async function controlDaemon(engine: Engine, args: ControlArgs, by: string): Promise<{ ok: true; action: string; daemon: string; source_id: string }> {
  const action = args.action;
  if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
    throw new OperationError("invalid_params", "daemons: `action` must be pause, resume, enable or disable", "Pass action: \"pause\", \"resume\", \"enable\" or \"disable\".");
  }
  const raw = typeof args.daemon === "string" ? args.daemon.trim() : "";
  const daemon = raw === "all" ? ALL : raw;
  if (daemon !== ALL && !getDaemon(daemon)) {
    throw new OperationError(
      "invalid_params",
      `daemons: unknown daemon '${raw}'`,
      `Pass one of: all, ${listDaemons().map(d => d.name).join(", ")}.`,
    );
  }
  if (daemon === ALL && (action === "enable" || action === "disable")) {
    throw new OperationError("invalid_params", `daemons: ${action} needs a named daemon`, "Name the daemon to switch; `all` is only for pause and resume.");
  }
  let sourceId: string | undefined;
  if (args.source_id !== undefined && args.source_id !== null) {
    if (typeof args.source_id !== "string" || !SOURCE_RE.test(args.source_id) || daemon === ALL) {
      throw new OperationError("invalid_params", "daemons: `source_id` must be a source id, and only with a named daemon", "Pass a source id such as `default`, or omit it.");
    }
    sourceId = args.source_id;
  }
  if (args.reason !== undefined && typeof args.reason !== "string") {
    throw new OperationError("invalid_params", "daemons: `reason` must be a string", "Pass a short reason, or omit it.");
  }
  const target = { daemon, by, ...(sourceId ? { sourceId } : {}) };
  if (action === "pause") {
    await pauseDaemon(engine, { ...target, ...(typeof args.reason === "string" ? { reason: args.reason.slice(0, MAX_REASON) } : {}) });
  } else if (action === "resume") {
    await resumeDaemon(engine, target);
  } else if (daemon === DIGEST_DAEMON.name && sourceId === undefined) {
    // Its sources are people: "off" must stop every digest, one person's old switch included.
    await setDaemonEnabledForAll(engine, { daemon, by, enabled: action === "enable" });
  } else {
    await setDaemonEnabled(engine, { ...target, enabled: action === "enable" });
  }
  return { ok: true, action, daemon: daemon === ALL ? "all" : daemon, source_id: sourceId ?? ALL };
}
