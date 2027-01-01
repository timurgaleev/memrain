// The admin's "Restart Memrain" flow (http/admin-settings.ts, core/settings-boot.ts).
// No DOM here, so the root test runner can load it.

/** /health must stay ok this long after coming back before the page loads again. */
export const RESTART_STABLE_MS = 5_000;
/** After this long without Memrain back, the screen says so. */
export const RESTART_TIMEOUT_MS = 120_000;
/** How often the screen asks /health. */
export const RESTART_POLL_MS = 1_000;

/**
 * stopping: the old process still answers (it drains requests first);
 * starting: it has gone down; settling: it answers again, not yet for 5 s;
 * back: steady for 5 s; stuck: not back within 120 s.
 */
export type RestartPhase = "stopping" | "starting" | "settling" | "back" | "stuck";

export interface RestartWatch {
  phase: RestartPhase;
  since: number;
  downSeen: boolean;
  okSince: number | null;
}

/** A fresh watch, or one that keeps waiting after `stuck` (what it saw so far is kept). */
export function startRestartWatch(now: number, from?: RestartWatch): RestartWatch {
  if (from) return { ...from, since: now, okSince: null, phase: from.downSeen ? "starting" : "stopping" };
  return { phase: "stopping", since: now, downSeen: false, okSince: null };
}

/**
 * One /health answer. Only a down→up transition followed by 5 s of ok counts
 * as back. `newProcess` (isNewProcess) stands in for an outage the polls missed.
 */
export function observeHealth(w: RestartWatch, ok: boolean, now: number, seen: { newProcess?: boolean } = {}): RestartWatch {
  if (w.phase === "back" || w.phase === "stuck") return w;
  let next: RestartWatch;
  const downSeen = w.downSeen || (ok && seen.newProcess === true);
  if (!ok) next = { ...w, downSeen: true, okSince: null, phase: "starting" };
  else if (!downSeen) next = { ...w, phase: "stopping" };
  else {
    const okSince = w.okSince ?? now;
    next = { ...w, downSeen, okSince, phase: now - okSince >= RESTART_STABLE_MS ? "back" : "settling" };
  }
  return next.phase !== "back" && now - w.since >= RESTART_TIMEOUT_MS ? { ...next, phase: "stuck" } : next;
}

/** Whether what `/admin/api/system` answered comes from another process than the one that started at `startedAt`. A 401: this sign-in did not outlive the restart. */
export function isNewProcess(status: number, body: unknown, startedAt: string): boolean {
  if (status === 401) return true;
  const now = (body as { started_at?: unknown } | null)?.started_at;
  return typeof now === "string" && now !== startedAt;
}

/** Why the Restart button is off here, or null when it is offered. */
export function restartBlock(p: { supervised: boolean }): string | null {
  if (!p.supervised) return "No supervisor will bring Memrain back, so it cannot restart itself here. Restart it where it runs.";
  return null;
}

/** A refused or failed restart, in words. */
export function restartErrorText(code: string, retryAfterS?: number): string {
  switch (code) {
    case "rate_limited":
      return `Memrain restarted recently. Try again in ${retryAfterS ?? 120} s.`;
    case "in_flight":
      return "A restart is already under way.";
    case "not_supervised":
      return "No supervisor would bring Memrain back, so it was not restarted. Restart it where it runs.";
    case "network":
      return "Could not reach Memrain. Check your connection and try again.";
    default:
      return "Memrain was not restarted. Try again in a moment.";
  }
}
