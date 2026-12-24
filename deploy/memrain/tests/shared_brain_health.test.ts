/**
 * The brain-health result that polled readers share, and what each reader does
 * when the chunk scan fails.
 *
 * Value: protects=one scan per window for all pollers, no scan storm after a failure, and a failed scan
 * read as "not checked" rather than an outage or 0%; fails_when=a failure is dropped from the cache or the
 * route answers 500; why_new=no test makes the scan fail; seam=none
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { collectEmbedCoverage, collectStalledJobs } from "../src/core/advisor/collectors.ts";
import { checkSourceHealth } from "../src/core/doctor-maintenance.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { SHARED_HEALTH_COOLDOWN_MS, SHARED_HEALTH_MS, sharedBrainHealth } from "../src/core/source-health.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import type { Storage } from "../src/core/storage.ts";

const TIMEOUT = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });

/** Answers the three health queries; `fail` makes the chunk scan throw. */
function fakeEngine(state: { fail?: Error; gate?: Promise<void> }) {
  const calls = { scans: 0 };
  const engine = {
    query: async (sql: string) => {
      if (sql.includes("FROM chunks")) {
        calls.scans++;
        await state.gate;
        if (state.fail) throw state.fail;
        return { rows: [{ embeddable: 10, embedded: 9, code: 1 }] };
      }
      if (sql.includes("FROM jobs")) return { rows: [{ queue_depth: 4, failed_24h: 2 }] };
      return { rows: [{ lag: 7 }] };
    },
  } as unknown as Engine;
  return { engine, calls };
}

const T0 = new Date("2026-01-01T00:00:00Z").getTime();
afterEach(() => { setSystemTime(); });

describe("sharedBrainHealth", () => {
  it("runs one scan for readers that arrive while it is still running, however long it takes", async () => {
    setSystemTime(new Date(T0));
    let open!: () => void;
    const { engine, calls } = fakeEngine({ gate: new Promise<void>((r) => { open = r; }) });
    const first = sharedBrainHealth(engine);
    setSystemTime(new Date(T0 + 10 * SHARED_HEALTH_MS));
    const second = sharedBrainHealth(engine);
    open();
    expect(await first).toEqual(await second);
    expect(calls.scans).toBe(1);
  });

  it("answers from the last result for a minute, then scans again", async () => {
    setSystemTime(new Date(T0));
    const { engine, calls } = fakeEngine({});
    await sharedBrainHealth(engine);
    setSystemTime(new Date(T0 + SHARED_HEALTH_MS - 1));
    await sharedBrainHealth(engine);
    expect(calls.scans).toBe(1);
    setSystemTime(new Date(T0 + SHARED_HEALTH_MS + 1));
    await sharedBrainHealth(engine);
    expect(calls.scans).toBe(2);
  });

  it("does not start a failed scan again before the cooldown ends", async () => {
    setSystemTime(new Date(T0));
    const state: { fail?: Error } = { fail: TIMEOUT };
    const { engine, calls } = fakeEngine(state);
    await expect(sharedBrainHealth(engine)).rejects.toThrow("statement timeout");
    setSystemTime(new Date(T0 + SHARED_HEALTH_COOLDOWN_MS - 1));
    await expect(sharedBrainHealth(engine)).rejects.toThrow("statement timeout");
    expect(calls.scans).toBe(1);
    delete state.fail;
    setSystemTime(new Date(T0 + SHARED_HEALTH_COOLDOWN_MS + 1));
    expect((await sharedBrainHealth(engine)).embeddable_chunks).toBe(10);
  });
});

describe("readers of a failed scan", () => {
  it("full-stats says coverage was not checked and keeps lag and jobs live", async () => {
    const { engine, calls } = fakeEngine({ fail: TIMEOUT });
    const get = () => handleAdminApi(
      new Request("http://localhost/admin/api/full-stats?counts=0"),
      new URL("http://localhost/admin/api/full-stats?counts=0"),
      { storage: { engine: () => engine, raw: () => engine } as unknown as Storage, requireAdmin: () => true },
    );
    for (let poll = 0; poll < 3; poll++) {
      const r = await get();
      expect(r?.status).toBe(200);
      expect(await r!.json()).toEqual({
        health: {
          embeddable_chunks: null, embedded_chunks: null, embed_coverage_pct: null, code_chunks: null,
          lag_seconds: 7, queue_depth: 4, failed_jobs_24h: 2,
        },
        counts: null,
      });
    }
    expect(calls.scans).toBe(1);
  });

  it("the advisor still reports failed jobs, without scanning the chunks for them", async () => {
    const { engine, calls } = fakeEngine({ fail: TIMEOUT });
    const ctx = { engine, version: "0", now: new Date() };
    expect((await collectStalledJobs.collect(ctx)).map((f) => f.id)).toContain("failed_jobs_24h");
    expect(calls.scans).toBe(0);
    expect(await collectEmbedCoverage.collect(ctx)).toEqual([]);
  });

  it("doctor rethrows a timeout for the not-checked verdict and fails on any other error", async () => {
    await expect(checkSourceHealth(fakeEngine({ fail: TIMEOUT }).engine)).rejects.toThrow("statement timeout");
    const broken = await checkSourceHealth(fakeEngine({ fail: new Error('relation "chunks" does not exist') }).engine);
    expect(broken).toMatchObject({ ok: false, status: "fail" });
  });

  it("doctor reads fresh, not from the shared result", async () => {
    const { engine, calls } = fakeEngine({});
    await sharedBrainHealth(engine);
    await checkSourceHealth(engine);
    expect(calls.scans).toBe(2);
  });
});
