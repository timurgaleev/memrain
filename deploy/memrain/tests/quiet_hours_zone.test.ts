/**
 * The brain's time zone and quiet hours (MEMRAIN_TIMEZONE, MEMRAIN_QUIET_HOURS).
 *
 * Value: protects=an install that sets neither behaves as before, and one that
 * sets them gets its pause and its one nightly run at the local hour it chose;
 * fails_when=a caller keeps its own fixed zone, `off` stops the nightly work,
 * a clock change shifts, repeats or hangs the night, or a value is read once at
 * start; why_new=the window was fixed at 06-08 Berlin; seam=env.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import * as cycleCore from "../src/core/cycle/index.ts";
import * as deepSynth from "../src/core/synthesis/deep-synth.ts";
import { chronicleTz } from "../src/core/chronicle/config.ts";
import { nightRunCutoff, phasesRunSince, recordPhaseRun } from "../src/core/cycle/phase-runs.ts";
import { digestTimeZone } from "../src/core/digest/daemon.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { inQuietHours, lastWindowStart, nextWindowStart, nightWindow, parseQuietHours, quietWindow } from "../src/core/jobs/quiet-hours.ts";
import { activeMsBetween } from "../src/core/notifications/health.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { settingDef } from "../src/core/settings-registry.ts";
import { thinkTimeZone } from "../src/core/synthesis/think-temporal.ts";
import { shouldProceed } from "../src/core/throttle.ts";
import { DEEP_SYNTH_RUN, quietAlignedDelayMs, runNightlyDeepSynth, selectTickPhases, startCycleLoop } from "../src/recipes/cycle.ts";

const H = 3_600_000;
const KEYS = ["MEMRAIN_TIMEZONE", "MEMRAIN_QUIET_HOURS", "MEMRAIN_CHRONICLE_TZ", "MEMRAIN_DREAM_SYNTHESIS", "MEMRAIN_DEEP_SYNTH", "MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS"] as const;
const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
const set = (env: Partial<Record<(typeof KEYS)[number], string>>) => {
  for (const k of KEYS) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
};
beforeEach(() => set({}));
afterEach(() => {
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

const win = (zone: string, hours = "06:00-08:00") => nightWindow({ MEMRAIN_TIMEZONE: zone, MEMRAIN_QUIET_HOURS: hours });
const quietAt = (iso: string, zone: string, hours?: string) => inQuietHours(new Date(iso), win(zone, hours));
const next = (iso: string, zone: string, hours?: string) => nextWindowStart(new Date(iso), win(zone, hours)).toISOString();

describe("the settings", () => {
  it("take an IANA zone and a window of an hour or more, or off, and apply live", () => {
    expect(validateConfigValue("MEMRAIN_TIMEZONE", " Asia/Kolkata ").ok).toBe(true);
    expect(validateConfigValue("MEMRAIN_TIMEZONE", "Mars/Olympus").ok).toBe(false);
    for (const good of ["06:00-08:00", "22:00-06:00", "23:30-00:30", "off"]) expect(validateConfigValue("MEMRAIN_QUIET_HOURS", good)).toEqual({ ok: true, value: good });
    expect(validateConfigValue("MEMRAIN_QUIET_HOURS", " OFF ")).toEqual({ ok: true, value: "off" });
    for (const bad of ["", "06:00-06:00", "06:00-06:59", "23:30-00:29", "6-8", "24:00-02:00", "06:00", "06:00-08:00-10:00"]) {
      expect(validateConfigValue("MEMRAIN_QUIET_HOURS", bad).ok).toBe(false);
    }
    for (const key of ["MEMRAIN_TIMEZONE", "MEMRAIN_QUIET_HOURS"]) expect(settingDef(key)?.apply).toBe("live");
  });

  it("unset or unreadable, every place keeps its own fallback", () => {
    for (const env of [{}, { MEMRAIN_TIMEZONE: "nowhere", MEMRAIN_QUIET_HOURS: "late" }]) {
      set(env);
      expect(quietWindow()).toEqual({ start: 360, end: 480, zone: "Europe/Berlin" });
      expect([digestTimeZone(), thinkTimeZone(), chronicleTz()]).toEqual(["Europe/Berlin", "UTC", "UTC"]);
      // 06:00 to 08:00 Berlin, minute by minute at the edges, in winter and in summer.
      expect(["04:59:59", "05:00:00", "06:59:59", "07:00:00"].map((t) => inQuietHours(new Date(`2026-12-11T${t}Z`)))).toEqual([false, true, true, false]);
      expect(["03:59:59", "04:00:00", "05:59:59", "06:00:00"].map((t) => inQuietHours(new Date(`2026-07-10T${t}Z`)))).toEqual([false, true, true, false]);
    }
  });

  it("one zone drives them all, and a place's own setting still wins", () => {
    set({ MEMRAIN_TIMEZONE: "Asia/Kolkata" });
    expect(quietWindow()?.zone).toBe(digestTimeZone());
    expect([digestTimeZone(), thinkTimeZone(), chronicleTz()]).toEqual(Array.from({ length: 3 }, () => new Intl.DateTimeFormat("en", { timeZone: "Asia/Kolkata" }).resolvedOptions().timeZone));
    process.env.MEMRAIN_CHRONICLE_TZ = "America/New_York";
    expect(chronicleTz()).toBe("America/New_York");
  });
});

describe("the window", () => {
  it("opens at the local hour in UTC+14, UTC-11 and UTC+5:30", () => {
    for (const [zone, open, end] of [
      ["Pacific/Kiritimati", "2026-12-10T16:00:00.000Z", "2026-12-10T18:00:00.000Z"],
      ["Pacific/Pago_Pago", "2026-12-11T17:00:00.000Z", "2026-12-11T19:00:00.000Z"],
      ["Asia/Kolkata", "2026-12-11T00:30:00.000Z", "2026-12-11T02:30:00.000Z"],
    ] as const) {
      const before = new Date(Date.parse(open) - 1000).toISOString();
      expect([before, open, new Date(Date.parse(end) - 1000).toISOString(), end].map((t) => quietAt(t, zone))).toEqual([false, true, true, false]);
      expect(next(before, zone)).toBe(open);
      expect(lastWindowStart(new Date(end), win(zone)).toISOString()).toBe(open);
    }
  });

  it("wraps past midnight and belongs to the evening it opened", () => {
    const w = win("Europe/Berlin", "22:00-06:00");
    expect(["20:59", "21:00", "23:30", "04:59", "05:00"].map((t) => inQuietHours(new Date(`2026-12-11T${t}:00Z`), w))).toEqual([false, true, true, true, false]);
    expect(lastWindowStart(new Date("2026-12-11T03:00:00Z"), w).toISOString()).toBe("2026-12-10T21:00:00.000Z");
    // Ran at 23:00 local: the same night at 04:00 it is done, the next evening it is not.
    const ran = new Date("2026-12-10T22:00:00Z");
    expect(ran >= nightRunCutoff(new Date("2026-12-11T03:00:00Z"), w)).toBe(true);
    expect(ran >= nightRunCutoff(new Date("2026-12-11T21:01:00Z"), w)).toBe(false);
  });

  it("opens on time across both clock changes, in Berlin and New York", () => {
    // The day before and the day of each change, 06:00 local each time.
    expect(next("2026-03-28T12:00:00Z", "Europe/Berlin")).toBe("2026-03-29T04:00:00.000Z");
    expect(next("2026-10-24T12:00:00Z", "Europe/Berlin")).toBe("2026-10-25T05:00:00.000Z");
    expect(next("2026-03-07T18:00:00Z", "America/New_York")).toBe("2026-03-08T10:00:00.000Z");
    expect(next("2026-10-31T18:00:00Z", "America/New_York")).toBe("2026-11-01T11:00:00.000Z");
    // The aligned tick lands inside the window on the day itself, from before the change.
    for (const [now, zone] of [["2026-03-28T23:30:00Z", "Europe/Berlin"], ["2026-10-24T23:30:00Z", "Europe/Berlin"], ["2026-03-08T05:30:00Z", "America/New_York"], ["2026-11-01T05:30:00Z", "America/New_York"]] as const) {
      const at = new Date(Date.parse(now) + quietAlignedDelayMs(12 * H, new Date(now), false, win(zone)));
      expect(inQuietHours(at, win(zone))).toBe(true);
      expect(at.getTime() - lastWindowStart(at, win(zone)).getTime()).toBe(60_000);
    }
  });

  it("a window the spring change skips has no night, does not hang, and is back the next night", () => {
    for (const [zone, gap, open] of [["Europe/Berlin", "2026-03-29T01:00:00.000Z", "2026-03-30T00:00:00.000Z"], ["America/New_York", "2026-03-08T07:00:00.000Z", "2026-03-09T06:00:00.000Z"]] as const) {
      const w = win(zone, "02:00-03:00");
      for (let t = Date.parse(gap) - 3 * H; t < Date.parse(gap) + 12 * H; t += 5 * 60_000) expect(inQuietHours(new Date(t), w)).toBe(false);
      // The tick aimed at it lands past the gap, outside the window, and the next one is a day on.
      expect(nextWindowStart(new Date(Date.parse(gap) - H), w).toISOString()).toBe(gap);
      expect(nextWindowStart(new Date(Date.parse(gap) + 60_000), w).toISOString()).toBe(open);
      expect(inQuietHours(new Date(open), w)).toBe(true);
    }
  });

  it("a start inside the skipped hour opens at the first minute after it", () => {
    const w = win("Europe/Berlin", "02:30-04:00");
    expect(nextWindowStart(new Date("2026-03-29T00:00:00Z"), w).toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(lastWindowStart(new Date("2026-03-29T01:30:00Z"), w).toISOString()).toBe("2026-03-29T01:00:00.000Z");
  });

  it("an hour the autumn change repeats is one night", () => {
    for (const [zone, first] of [["Europe/Berlin", "2026-10-25T00:00:00Z"], ["America/New_York", "2026-11-01T05:00:00Z"]] as const) {
      const w = win(zone, zone === "Europe/Berlin" ? "02:00-03:00" : "01:00-02:00");
      const again = new Date(Date.parse(first) + H + 60_000);
      expect(inQuietHours(again, w)).toBe(true);
      expect(new Date(Date.parse(first) + 60_000) >= nightRunCutoff(again, w)).toBe(true);
      expect(nextWindowStart(new Date(Date.parse(first) + 60_000), w).getTime()).toBe(Date.parse(first) + 25 * H);
    }
  });

  it("a moved window or zone counts a run of the last 12 hours, and no older one", () => {
    const now = new Date("2026-12-11T13:05:00Z"); // 14:05 in Berlin, inside a window moved to 14:00
    const cutoff = nightRunCutoff(now, win("Europe/Berlin", "14:00-16:00"));
    expect(new Date("2026-12-11T05:01:00Z") >= cutoff).toBe(true);
    expect(new Date("2026-12-11T01:04:00Z") >= cutoff).toBe(false);
  });

  it("a window longer than 12 hours still counts the run at its opening", () => {
    const now = new Date("2026-12-11T06:30:00Z"); // 07:30 in Berlin, 13.5 hours into the night
    const cutoff = nightRunCutoff(now, win("Europe/Berlin", "18:00-08:00"));
    expect(new Date("2026-12-10T17:01:00Z") >= cutoff).toBe(true);
    expect(new Date("2026-12-10T16:59:00Z") >= cutoff).toBe(false);
  });
});

describe("off and the pause", () => {
  it("off pauses nothing and keeps the nightly work at 06:00 to 08:00", () => {
    set({ MEMRAIN_TIMEZONE: "Asia/Kolkata", MEMRAIN_QUIET_HOURS: "off" });
    expect(parseQuietHours("off")).toBe("off");
    const inside = new Date("2026-12-11T01:00:00Z"); // 06:30 in Kolkata
    expect(quietWindow()).toBeNull();
    expect(inQuietHours(inside)).toBe(false);
    expect(inQuietHours(inside, nightWindow())).toBe(true);
    const phases = selectTickPhases({ inQuiet: true, pauseOff: true, synthPhases: cycleCore.SYNTHESIS_PHASES, factsBackfillEnabled: true, skipPhases: new Set() });
    for (const p of ["embed-stale", "embed-gaps", "extract-atoms", "conversation-facts-backfill"] as const) expect(phases).toContain(p);
  });

  it("the throttle and the stall alert follow a change at once", () => {
    const now = new Date("2026-12-11T12:30:00Z");
    const calm = { now, systemSensors: { loadAvg1: 0, memoryRssMB: 1 } };
    const day = [Date.parse("2026-12-11T00:00:00Z"), Date.parse("2026-12-12T00:00:00Z"), 48 * H] as const;
    expect(shouldProceed(calm).reason).toBeNull();
    expect(activeMsBetween(...day)).toBe(22 * H);
    set({ MEMRAIN_TIMEZONE: "UTC", MEMRAIN_QUIET_HOURS: "12:00-15:00" });
    expect(shouldProceed(calm).reason).toBe("quiet-hours");
    expect(activeMsBetween(...day)).toBe(21 * H);
    set({ MEMRAIN_TIMEZONE: "UTC", MEMRAIN_QUIET_HOURS: "off" });
    expect(shouldProceed(calm).reason).toBeNull();
    expect(activeMsBetween(...day)).toBe(24 * H);
  });
});

describe("with a brain", () => {
  let tmp: string;
  let storage: Storage;
  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "memrain-quiet-zone-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("the queue holds a marked job in the brain's own quiet hours, and lets it go with them off", async () => {
    const queue = new Queue(storage.engine());
    await queue.enqueue({ kind: "sync", id: "Q", quietHoursSkip: true, runAt: new Date("2026-01-01T00:00:00Z") });
    const now = new Date("2026-12-11T01:00:00Z"); // 06:30 in Kolkata, 02:00 in Berlin
    set({ MEMRAIN_TIMEZONE: "Asia/Kolkata" });
    expect(await queue.claim({ now })).toBeNull();
    set({ MEMRAIN_TIMEZONE: "Asia/Kolkata", MEMRAIN_QUIET_HOURS: "off" });
    expect((await queue.claim({ now }))?.id).toBe("Q");
  });

  it("deep-synth is paid once a night, a failed pass included", async () => {
    const e = storage.engine();
    const signal = new AbortController().signal;
    let paid = 0;
    const result = (ran: boolean) => ({ ran, questionsAsked: 0, syntheses: [], spentUsd: 0, budgetExhausted: false, unchanged: 0, saved: [] });
    const pass = (out: () => ReturnType<typeof result>) => async () => { paid++; return out(); };
    const tonight = () => phasesRunSince(e, new Date(Date.now() - 12 * H));

    // A pass that never started leaves the night open.
    await runNightlyDeepSynth(storage, signal, await tonight(), pass(() => result(false)));
    await expect(runNightlyDeepSynth(storage, signal, await tonight(), pass(() => { throw new Error("model down"); }))).rejects.toThrow("model down");
    expect(await tonight()).toEqual(new Set([DEEP_SYNTH_RUN]));
    expect(await runNightlyDeepSynth(storage, signal, await tonight(), pass(() => result(true)))).toBeNull();
    expect(paid).toBe(2);
    // Without the guard (MEMRAIN_SYNTHESIS_ONCE_PER_DAY=0) it runs again.
    expect(await runNightlyDeepSynth(storage, signal, undefined, pass(() => result(true)))).toMatchObject({ ran: true });
  });

  it("the running cycle takes a new zone, new hours and off at its next tick, and pays deep-synth once", async () => {
    const seen: string[][] = [];
    let deep = 0;
    const cycle = spyOn(cycleCore, "runCycleOnce").mockImplementation(async (_e, o) => {
      seen.push([...(o?.phases ?? [])]);
      const now = new Date().toISOString();
      return { status: "ok", outcome: "complete", phases: [], startedAt: now, finishedAt: now } as unknown as Awaited<ReturnType<typeof cycleCore.runCycleOnce>>;
    });
    const synth = spyOn(deepSynth, "runDeepSynthPhase").mockImplementation(async () => {
      deep++;
      return { ran: true, questionsAsked: 0, syntheses: [], spentUsd: 0, budgetExhausted: false, unchanged: 0, saved: [] };
    });
    const log = spyOn(console, "log").mockImplementation(() => {});
    const has = (i: number) => ["embed-stale", "extract-atoms"].map((p) => seen[i]!.includes(p));
    // The tick after next started after the change.
    const later = async () => {
      const want = seen.length + 2;
      for (let i = 0; i < 250 && seen.length < want; i++) await Bun.sleep(20);
      expect(seen.length).toBeGreaterThanOrEqual(want);
      return seen.length - 1;
    };
    const hour = (h: number) => `${String((new Date().getUTCHours() + h + 24) % 24).padStart(2, "0")}:00`;
    const work = { MEMRAIN_DREAM_SYNTHESIS: "1", MEMRAIN_DEEP_SYNTH: "1", MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS: "0", MEMRAIN_TIMEZONE: "UTC" };
    set({ ...work, MEMRAIN_QUIET_HOURS: `${hour(5)}-${hour(7)}` });
    const loop = startCycleLoop(storage, { intervalMs: 30 });
    try {
      expect(has(await later())).toEqual([true, false]);
      expect(deep).toBe(0);
      set({ ...work, MEMRAIN_QUIET_HOURS: `${hour(-1)}-${hour(2)}` });
      expect(has(await later())).toEqual([false, true]);
      await later();
      expect(deep).toBe(1);
      // Off, in a zone where it is between 06:00 and 08:00 now: nothing is dropped and the night's work is there.
      const h = new Date().getUTCHours();
      const offset = Array.from({ length: 24 }, (_, n) => n - 11).find((o) => (h + o + 24) % 24 === 6)!;
      set({ ...work, MEMRAIN_TIMEZONE: `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`, MEMRAIN_QUIET_HOURS: "off" });
      expect(has(await later())).toEqual([true, true]);
    } finally {
      await loop.stop();
      await Bun.sleep(50);
      cycle.mockRestore();
      synth.mockRestore();
      log.mockRestore();
    }
  }, 30_000);

  it("a synthesis phase recorded tonight is left out, the facts backfill keeps its UTC day", async () => {
    await recordPhaseRun(storage.engine(), "patterns", "fail");
    const ranTonight = await phasesRunSince(storage.engine(), nightRunCutoff(new Date(), nightWindow()));
    const phases = selectTickPhases({ inQuiet: true, pauseOff: true, synthPhases: cycleCore.SYNTHESIS_PHASES, factsBackfillEnabled: true, skipPhases: new Set(), ranTonight, ranTodayUtc: new Set(["conversation-facts-backfill", "reflections"]) });
    expect(phases).not.toContain("patterns");
    expect(phases).not.toContain("conversation-facts-backfill");
    expect(phases).toContain("reflections");
  });
});
