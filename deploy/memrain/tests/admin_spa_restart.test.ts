/**
 * The admin's restart flow, pure helpers (admin/src/lib/restart.ts): when the
 * Restart button is offered, how a refusal reads, and how the "Restarting"
 * screen reads /health. That screen must see Memrain go down and come back,
 * then stay ok for 5 s, before the page loads again: the first ok
 * is usually the old process still draining. After 120 s it says so. No DOM.
 */
import { describe, expect, it } from "bun:test";
import {
  isNewProcess,
  observeHealth,
  restartBlock,
  restartErrorText,
  RESTART_STABLE_MS,
  RESTART_TIMEOUT_MS,
  startRestartWatch,
  type RestartWatch,
} from "../admin/src/lib/restart.ts";

const run = (steps: [number, boolean][], from = startRestartWatch(0)): RestartWatch =>
  steps.reduce((w, [t, ok]) => observeHealth(w, ok, t), from);

describe("observeHealth", () => {
  // Value: protects=the page does not load again from the old, draining process;
  // fails_when=the first ok counts or the 5 s settle goes; why_new=§R2 item 6; seam=none
  it("ignores ok answers before Memrain has gone down", () => {
    expect(run([[1_000, true], [2_000, true], [9_000, true]]).phase).toBe("stopping");
  });

  it("counts a new process seen answering as the way back up, when the outage itself was missed", () => {
    let w = observeHealth(startRestartWatch(0), true, 1_000, { newProcess: true });
    expect(w.phase).toBe("settling");
    w = observeHealth(w, true, 1_000 + RESTART_STABLE_MS);
    expect(w.phase).toBe("back");
  });

  // Value: protects=a restart faster than one poll is noticed although the sign-in outlives it; fails_when=only a lost sign-in counts as a new process.
  it("knows a new process by its start time, or by a sign-in that is gone", () => {
    const old = "2026-12-31T10:00:00.000Z";
    expect(isNewProcess(200, { started_at: old }, old)).toBe(false);
    expect(isNewProcess(200, { started_at: "2026-12-31T10:05:00.000Z" }, old)).toBe(true);
    expect(isNewProcess(401, null, old)).toBe(true);
    expect([isNewProcess(503, null, old), isNewProcess(200, {}, old)]).toEqual([false, false]);
  });

  it("waits for the way back up, then 5 s of steady ok", () => {
    let w = run([[1_000, true], [2_000, false], [3_000, false]]);
    expect(w.phase).toBe("starting");
    w = run([[4_000, true]], w);
    expect(w.phase).toBe("settling");
    w = run([[4_000 + RESTART_STABLE_MS - 1, true]], w);
    expect(w.phase).toBe("settling");
    expect(run([[4_000 + RESTART_STABLE_MS, true]], w).phase).toBe("back");
  });

  it("starts the 5 s over when it drops again while settling", () => {
    const w = run([[1_000, false], [2_000, true], [5_000, false], [6_000, true], [10_000, true]]);
    expect(w.phase).toBe("settling");
    expect(run([[6_000 + RESTART_STABLE_MS, true]], w).phase).toBe("back");
  });

  it("gives up after 120 s, and keeps waiting from there when asked", () => {
    const w = run([[1_000, false], [RESTART_TIMEOUT_MS, false]]);
    expect(w.phase).toBe("stuck");
    const again = startRestartWatch(RESTART_TIMEOUT_MS + 1, w);
    expect(again.phase).toBe("starting");
    expect(run([[RESTART_TIMEOUT_MS + 2, true], [RESTART_TIMEOUT_MS + 2 + RESTART_STABLE_MS, true]], again).phase).toBe("back");
  });

  it("stays back once back", () => {
    const w = run([[1_000, false], [2_000, true], [2_000 + RESTART_STABLE_MS, true]]);
    expect(run([[200_000, false]], w).phase).toBe("back");
  });
});

describe("restartBlock", () => {
  it("disables the button where no supervisor would bring Memrain back, and says where to restart", () => {
    expect(restartBlock({ supervised: false })).toMatch(/No supervisor/);
    expect(restartBlock({ supervised: true })).toBeNull();
  });
});

describe("restartErrorText", () => {
  it("names each refusal and what to do", () => {
    expect(restartErrorText("rate_limited", 42)).toMatch(/42 s/);
    expect(restartErrorText("in_flight")).toMatch(/already/i);
    expect(restartErrorText("not_supervised")).toMatch(/supervisor/);
    expect(restartErrorText("network")).toMatch(/reach/i);
    expect(restartErrorText("whatever")).toMatch(/not restarted/i);
  });
});
