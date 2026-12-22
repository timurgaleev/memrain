/**
 * serve's wiring of the daemon scheduler and worker lanes: both off unless
 * their env switch is set, and /health reports the scheduler only where one
 * runs.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { loadConfig } from "../src/core/config.ts";
import { resolveQuiescence, MAINTENANCE_ENV } from "../src/core/quiescence.ts";
import { poolBudgetWarning, startBackgroundWork, workerLaneOptions, type BackgroundDeps } from "../src/commands/serve.ts";
import { daemonSchedulerHealth, stopDaemonScheduler } from "../src/core/daemons/scheduler.ts";
import { probeLiveness } from "../src/http/health.ts";
import type { Worker } from "../src/core/jobs/worker.ts";
import { getHandler } from "../src/core/jobs/handlers.ts";
import { LOOPS_SWEEP_JOB_KIND } from "../src/core/loops/daemon.ts";
import { pauseEmailDestination, provideEmailDestinationPause } from "../src/core/email/destinations.ts";

let dir: string;
let storage: Storage;
const saved = process.env.MEMRAIN_DAEMONS;

const deps = () => ({
  registerSource: mock(async () => {}),
  sweepCodeRoots: mock(async () => ({ scanned: 0, reindexed: 0, skipped: 0, parseErrors: 0, errors: [], perRoot: [] })),
  startCycleLoop: mock(() => ({ stop: async () => {} })),
  startWorker: mock((_w: Worker) => {}),
  workerIntervalMs: 20,
}) as unknown as BackgroundDeps;

async function boot(env: Record<string, string>) {
  const log = console.log;
  console.log = () => {};
  try {
    return startBackgroundWork(storage, {} as ReturnType<typeof loadConfig>, resolveQuiescence(env), deps());
  } finally {
    console.log = log;
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "memrain-serve-daemons-"));
  storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
});

afterEach(async () => {
  await stopDaemonScheduler();
  if (saved === undefined) delete process.env.MEMRAIN_DAEMONS; else process.env.MEMRAIN_DAEMONS = saved;
});

afterAll(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("daemon scheduler in serve", () => {
  it("is not started, and /health carries no daemons block, without MEMRAIN_DAEMONS=1", async () => {
    delete process.env.MEMRAIN_DAEMONS;
    const { worker } = await boot({});
    await worker.stop();
    expect(daemonSchedulerHealth()).toBeNull();
    expect((await probeLiveness(storage)).body.daemons).toBeUndefined();
  });

  it("starts with MEMRAIN_DAEMONS=1 and /health reports leadership and tick age", async () => {
    process.env.MEMRAIN_DAEMONS = "1";
    const { worker } = await boot({});
    await worker.stop();
    const h = daemonSchedulerHealth();
    expect(h).toEqual({ leader: false, tick_age_s: null });
    expect((await probeLiveness(storage)).body.daemons).toEqual({ leader: false, tick_age_s: null });
  });

  it("registers the digest destination store as the email transport's pause hook at boot", async () => {
    delete process.env.MEMRAIN_DAEMONS;
    provideEmailDestinationPause(null);
    const e = storage.engine();
    const id = Number((await e.query<{ id: number }>(
      `INSERT INTO digest_destinations (recipient, type, email) VALUES ('operator', 'email', 'boot@example.test') RETURNING id`)).rows[0]!.id);
    try {
      expect(await pauseEmailDestination(e, id, "unsubscribed", null)).toBeNull();
      const { worker } = await boot({});
      await worker.stop();
      // An unsubscribe link for another address pauses nothing; its own address does.
      expect(await pauseEmailDestination(e, id, "unsubscribed", (a) => a === "other@example.test")).toBe(false);
      expect(await pauseEmailDestination(e, id, "unsubscribed", (a) => a === "boot@example.test")).toBe(true);
      expect((await e.query(`SELECT state, last_error FROM digest_destinations WHERE id = $1`, [id])).rows).toEqual([{ state: "paused", last_error: "unsubscribed" }]);
    } finally {
      provideEmailDestinationPause(null);
      await e.query(`DELETE FROM digest_destinations WHERE id = $1`, [id]);
    }
  });

  it("registers the loops_sweep handler at boot, so the scheduler can queue it once enabled", async () => {
    delete process.env.MEMRAIN_DAEMONS;
    const { worker } = await boot({});
    await worker.stop();
    expect(getHandler(LOOPS_SWEEP_JOB_KIND)).toBeDefined();
  });

  it("stays off in maintenance", async () => {
    process.env.MEMRAIN_DAEMONS = "1";
    const { worker } = await boot({ [MAINTENANCE_ENV]: "1" });
    await worker.stop();
    expect(daemonSchedulerHealth()).toBeNull();
  });
});

describe("workerLaneOptions", () => {
  // Value: protects=chat turns and syncs each having slots of their own on a team brain; fails_when=one slot serves
  // every Telegram turn and every connector sync, so a busy brain answers minutes late.
  it("runs 4 general jobs and 4 Telegram turns at once unless the env says otherwise", () => {
    expect(workerLaneOptions({}).concurrency).toBe(4);
    expect(workerLaneOptions({}).dedicatedLane).toEqual({ kinds: ["telegram_update"], concurrency: 4 });
    expect(workerLaneOptions({ MEMRAIN_JOB_CONCURRENCY: "2" }).concurrency).toBe(2);
    expect(workerLaneOptions({ MEMRAIN_TELEGRAM_CONCURRENCY: "6" }).dedicatedLane.concurrency).toBe(6);
    for (const bad of ["0", "-1", "2x", "65", ""]) {
      expect(workerLaneOptions({ MEMRAIN_JOB_CONCURRENCY: bad }).concurrency).toBe(4);
      expect(workerLaneOptions({ MEMRAIN_TELEGRAM_CONCURRENCY: bad }).dedicatedLane.concurrency).toBe(4);
    }
  });

  // Value: protects=the operator hearing at boot that the job slots can take the whole Postgres pool; fails_when=a
  // pool smaller than the slots plus room for requests starts silently and HTTP queues behind chat turns.
  it("warns when the Postgres pool is smaller than the job slots plus room for requests", () => {
    expect(poolBudgetWarning({}, "postgres")).toBeNull();
    expect(poolBudgetWarning({ MEMRAIN_PG_POOL_MAX: "16" }, "postgres")).toBeNull();
    expect(poolBudgetWarning({ MEMRAIN_PG_POOL_MAX: "6" }, "postgres")).toContain("MEMRAIN_PG_POOL_MAX=6");
    expect(poolBudgetWarning({ MEMRAIN_JOB_CONCURRENCY: "8", MEMRAIN_TELEGRAM_CONCURRENCY: "8" }, "postgres")).toContain("at least 18");
    expect(poolBudgetWarning({ MEMRAIN_PG_POOL_MAX: "2" }, "pglite")).toBeNull();
  });

  it("puts remediation and the agent loop in the long lane", () => {
    expect(workerLaneOptions({}).longKinds).toEqual(expect.arrayContaining(["remediation", "subagent"]));
  });

  // Value: protects=a burst of members' VoiceNotes recordings never taking the last general slot (notifications and
  // other short jobs keep one) nor a Telegram turn's slot; fails_when=recording jobs are short kinds again, so 200
  // members' recordings fill every general slot, or they join the Telegram lane and hold back chat answers.
  it("runs VoiceNotes recordings in the long lane, off the Telegram lane", () => {
    expect(workerLaneOptions({}).longKinds).toContain("webhook_voicenotes");
    expect(workerLaneOptions({}).dedicatedLane.kinds).not.toContain("webhook_voicenotes");
  });
});
