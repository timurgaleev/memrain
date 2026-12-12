/**
 * firstTickDelayMs — the first cycle tick fires after a short boot-headroom
 * delay, not the full interval, so a brain redeployed more often than its
 * interval (the prod 6h default) still completes ticks instead of starving.
 */
import { describe, expect, it } from "bun:test";
import { firstTickDelayMs, nextTickDelayMs, quietAlignedDelayMs } from "../src/recipes/cycle.ts";

describe("firstTickDelayMs", () => {
  it("caps a long interval at the 60s boot-headroom delay", () => {
    expect(firstTickDelayMs(6 * 60 * 60 * 1000)).toBe(60_000); // 6h interval → 60s first tick
  });

  it("keeps a sub-minute interval's own cadence", () => {
    expect(firstTickDelayMs(5_000)).toBe(5_000);
  });

  it("never returns a negative delay", () => {
    expect(firstTickDelayMs(-1)).toBe(0);
  });
});

describe("nextTickDelayMs", () => {
  it("a tick that ran re-arms at the full interval", () => {
    expect(nextTickDelayMs(6 * 60 * 60 * 1000, false)).toBe(6 * 60 * 60 * 1000);
  });

  it("a skipped tick retries within the 5-min lock TTL, not the full interval", () => {
    expect(nextTickDelayMs(6 * 60 * 60 * 1000, true)).toBe(5 * 60 * 1000); // min(6h, 5min)
  });

  it("a sub-TTL interval keeps its own cadence on skip", () => {
    expect(nextTickDelayMs(60_000, true)).toBe(60_000); // min(60s, 5min)
  });
});

/**
 * Quiet-hours work (the synthesis chain, reflections, patterns, deep-synth) runs
 * only in a tick that STARTS inside 06:00–08:00 Europe/Berlin. A plain 6h
 * interval counted from container start rarely lands there, so the work ran on
 * a few days a month. The next tick is pulled forward to the window's start.
 *
 * Value: protects=one tick a day starts inside the quiet window; fails_when=the
 * re-arm ignores the window again; why_new=nextTickDelayMs above is
 * window-blind by design; seam=none
 */
describe("quietAlignedDelayMs", () => {
  const H = 60 * 60 * 1000;
  it("pulls the next tick forward to the window start when it falls inside the interval", () => {
    // 01:13 UTC = 02:13 Berlin (CET); the window opens at 06:00 Berlin = 05:00 UTC.
    const now = new Date("2026-12-11T01:13:00Z");
    const d = quietAlignedDelayMs(6 * H, now, false);
    const at = new Date(now.getTime() + d);
    expect(at.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-12-11T05:00:00Z"));
    expect(at.getTime()).toBeLessThan(Date.parse("2026-12-11T05:05:00Z"));
  });

  it("keeps the interval when the window opens after it", () => {
    // 12:00 UTC: next window start is tomorrow 05:00 UTC, beyond the 6h interval.
    expect(quietAlignedDelayMs(6 * H, new Date("2026-12-11T12:00:00Z"), false)).toBe(6 * H);
  });

  it("keeps the interval after a tick that started inside the window", () => {
    expect(quietAlignedDelayMs(6 * H, new Date("2026-12-11T05:03:00Z"), true)).toBe(6 * H);
  });

  it("runs again soon when a tick started before the window and ended inside it", () => {
    // Started 05:58 Berlin, ended 06:03 Berlin: today's quiet work has not run.
    const d = quietAlignedDelayMs(6 * H, new Date("2026-12-11T05:03:00Z"), false);
    expect(d).toBeLessThanOrEqual(2 * 60 * 1000);
  });

  it("follows summer time (CEST, UTC+2)", () => {
    // 01:00 UTC = 03:00 Berlin in July; the window opens at 04:00 UTC.
    const now = new Date("2026-07-10T01:00:00Z");
    const at = new Date(now.getTime() + quietAlignedDelayMs(6 * H, now, false));
    expect(at.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-07-10T04:00:00Z"));
    expect(at.getTime()).toBeLessThan(Date.parse("2026-07-10T04:05:00Z"));
  });
});
