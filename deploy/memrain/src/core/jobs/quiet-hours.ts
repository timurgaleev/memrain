/**
 * Quiet hours and the night window.
 *
 * Quiet hours are the operator's protected low-activity window. To keep
 * latency predictable there, heavyweight ingest jobs (embed batches, external
 * API polls) flagged `quiet_hours_skip` wait until it ends, and the cycle
 * leaves out its costly phases. The same window is when the nightly work (the
 * synthesis chain, deep-synth) runs.
 *
 * Two settings, both read on every check: MEMRAIN_QUIET_HOURS (`HH:MM-HH:MM`,
 * or `off`) and MEMRAIN_TIMEZONE. `off` ends only the pause: the night window
 * stays, at its default hours, so the nightly work always has a time to run.
 *
 * Local time comes from the daemons' cron helpers, so the rule survives DST
 * flips. A window that falls into the hour a spring change skips does not
 * exist that night.
 */
import { addDays, localDateTime, wallToInstant } from "../daemons/cron.ts";
import { brainZone } from "../local-time.ts";

const ZONE = "Europe/Berlin";
const DAY_MINUTES = 24 * 60;
/** The shortest window: a cycle tick aligned to its start must land inside it. */
const MIN_MINUTES = 60;

export interface QuietWindow {
  /** Minute of the local day the window opens. */
  start: number;
  /** Minute of the local day it closes, exclusive. At or before `start` it wraps past midnight. */
  end: number;
  zone: string;
}

export const DEFAULT_QUIET_WINDOW: QuietWindow = { start: 6 * 60, end: 8 * 60, zone: ZONE };

/** `HH:MM-HH:MM` as minutes of the day, `off`, or null when it is neither or shorter than an hour. */
export function parseQuietHours(raw: string | null | undefined): Pick<QuietWindow, "start" | "end"> | "off" | null {
  const v = raw?.trim().toLowerCase() ?? "";
  if (v === "off") return "off";
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return (end - start + DAY_MINUTES) % DAY_MINUTES < MIN_MINUTES ? null : { start, end };
}

/** The window the nightly work runs in. There always is one. */
export function nightWindow(env: NodeJS.ProcessEnv = process.env): QuietWindow {
  const hours = parseQuietHours(env.MEMRAIN_QUIET_HOURS);
  return {
    ...DEFAULT_QUIET_WINDOW,
    ...(hours !== null && hours !== "off" ? hours : {}),
    zone: brainZone(env) ?? ZONE,
  };
}

/** The window that pauses work, or null when MEMRAIN_QUIET_HOURS is `off`. */
export function quietWindow(env: NodeJS.ProcessEnv = process.env): QuietWindow | null {
  return parseQuietHours(env.MEMRAIN_QUIET_HOURS) === "off" ? null : nightWindow(env);
}

/** Returns true when `now` falls in the quiet window; never with quiet hours off (null). */
export function inQuietHours(
  now: Date,
  win: QuietWindow | null = quietWindow(),
): boolean {
  if (win === null) return false;
  const { clock } = localDateTime(now, win.zone);
  const minute = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  if (win.start < win.end) return minute >= win.start && minute < win.end;
  return minute >= win.start || minute < win.end;
}

/**
 * The instant the window opens on the local day `days` after the one `now` is
 * in: the first occurrence of a repeated hour, and the first minute after the
 * gap when the clock change skips the start.
 */
function windowStartOn(now: Date, days: number, win: QuietWindow): Date {
  const date = addDays(localDateTime(now, win.zone).date, days);
  const wall = Date.parse(`${date}T00:00:00Z`) + win.start * 60_000;
  let at = wallToInstant(wall, win.zone);
  // A start inside the gap comes out as far past its end as it was past its beginning (02:30 as 03:30).
  const wanted = new Date(wall).toISOString().slice(0, 16);
  const local = (t: number) => { const l = localDateTime(new Date(t), win.zone); return `${l.date}T${l.clock}`; };
  while (local(at - 60_000) > wanted) at -= 60_000;
  return new Date(at);
}

/** The last time the window opened, at or before `now`. */
export function lastWindowStart(now: Date, win: QuietWindow): Date {
  const today = windowStartOn(now, 0, win);
  return today <= now ? today : windowStartOn(now, -1, win);
}

/** The next time the window opens, always after `now`. */
export function nextWindowStart(now: Date, win: QuietWindow): Date {
  const today = windowStartOn(now, 0, win);
  return today > now ? today : windowStartOn(now, 1, win);
}
