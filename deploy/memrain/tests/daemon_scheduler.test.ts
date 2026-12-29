import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { _resetHandlersForTesting, registerHandler } from "../src/core/jobs/handlers.ts";
import { _resetDaemonsForTesting, registerDaemon, type DaemonSpec } from "../src/core/daemons/registry.ts";
import { readControls, resumeDaemon, pauseDaemon } from "../src/core/daemons/controls.ts";
import { DaemonScheduler, enqueueDueDaemons, registerDaemonHandler, spreadOffsets } from "../src/core/daemons/scheduler.ts";
import { CONNECTOR_SYNC_DAEMON } from "../src/core/connectors/sync-daemon.ts";
import { longDaemonKinds } from "../src/core/daemons/registry.ts";
import { CONNECTOR_SYNC_JOB_KIND } from "../src/core/jobs/kinds.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";

const ON = { MEMRAIN_DAEMONS: "1" } as NodeJS.ProcessEnv;
const BERLIN = "Europe/Berlin";
/** 07:30 in Berlin on 2026-11-15 (CET, UTC+1). */
const MORNING = new Date("2026-11-15T06:30:00Z");
const WINDOW_ID = "daemon:probe:default:2026-11-15T07:00@Europe/Berlin";

const probe = (over: Partial<DaemonSpec> = {}): DaemonSpec => ({
  name: "probe",
  kind: "daemon_probe",
  schedule: { cron: "0 7 * * *", timezone: BERLIN },
  lane: "short",
  paid: false,
  defaultEnabled: true,
  ...over,
});

/** The probe's outcome; built-in daemons (connector_sync, notifications, loops_sweep, loops_reply_judge, folder_sync, digest, dedupe_auto) report alongside it. */
const probeOutcome = (results: Array<{ daemon: string; outcome: string }>) => results.find(r => r.daemon === "probe")?.outcome;
const BUILTIN_REPORTERS: ReadonlySet<string> = new Set(["connector_sync", "notifications", "loops_sweep", "loops_reply_judge", "loops_extract", "folder_sync", "digest", "digest_advice", "dedupe_auto", "published_works"]);

const jobIds = async (e: Engine) =>
  (await e.query<{ id: string }>(`SELECT id FROM jobs WHERE kind = 'daemon_probe' ORDER BY id`)).rows.map(r => r.id);

beforeEach(() => {
  _resetDaemonsForTesting();
  _resetHandlersForTesting();
  registerHandler("daemon_probe", async () => ({}));
});
afterEach(() => {
  _resetDaemonsForTesting();
  _resetHandlersForTesting();
});

describe("spreading a window's targets", () => {
  // Value: protects=200 due sources start one per slot of window/200, in a fixed order, so a team's syncs never fire
  // at once; fails_when=offsets bunch up (two in one slot), depend on anything but the rank, or pass the window.
  it("gives 200 due sources one slot each of window/200, the same every time", () => {
    const window = 15 * 60_000;
    const offsets = spreadOffsets(200, window);
    expect(offsets).toEqual(spreadOffsets(200, window));
    const slots = new Map<number, number>();
    for (const o of offsets) slots.set(Math.floor(o / (window / 200)), (slots.get(Math.floor(o / (window / 200))) ?? 0) + 1);
    expect(slots.size).toBe(200);
    expect(Math.max(...slots.values())).toBe(1);
    expect(Math.min(...offsets)).toBe(0);
    expect(Math.max(...offsets)).toBeLessThan(window);
    expect(spreadOffsets(1, window)).toEqual([0]);
    expect(spreadOffsets(0, window)).toEqual([]);
  });

  // Value: protects=every connector sync, a first backfill included, runs in the long lane, so the worker keeps a slot
  // for short jobs, and the connector daemon spreads its window; fails_when=connector_sync leaves the long lane or
  // loses its spread.
  it("runs connector syncs in the long lane, spread over their window", () => {
    expect(longDaemonKinds()).toContain(CONNECTOR_SYNC_JOB_KIND);
    expect(CONNECTOR_SYNC_DAEMON.spreadMs).toBe(15 * 60_000);
  });
});

describe("daemon scheduler kill switch", () => {
  it("does nothing, and touches no database, unless MEMRAIN_DAEMONS=1", async () => {
    registerDaemon(probe());
    const engine = { query: () => { throw new Error("queried"); }, transaction: () => { throw new Error("queried"); } } as unknown as Engine;
    const s = new DaemonScheduler(engine, { env: {} as NodeJS.ProcessEnv });
    expect(await s.tickOnce(MORNING)).toEqual({ status: "disabled" });
    expect(await new DaemonScheduler(engine, { env: { MEMRAIN_DAEMONS: "0" } as NodeJS.ProcessEnv }).tickOnce(MORNING))
      .toEqual({ status: "disabled" });
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`daemon scheduler (${name})`, () => {
  it("queues one job per window, however many ticks land in it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      await enqueueDueDaemons(e, MORNING, { env: ON });
      await enqueueDueDaemons(e, new Date(MORNING.getTime() + 60_000), { env: ON });
      expect(await jobIds(e)).toEqual([WINDOW_ID]);
      const row = (await readControls(e)).find(r => r.daemon === "probe")!;
      expect(row.last_window).toBe("2026-11-15T07:00@Europe/Berlin");
    } finally { await db.close(); }
  });

  it("elects one leader among schedulers sharing a database", async () => {
    const db = await open();
    const e = db.storage.engine();
    const a = new DaemonScheduler(e, { env: ON });
    const b = new DaemonScheduler(e, { env: ON });
    try {
      registerDaemon(probe());
      const ra = await a.tickOnce(MORNING);
      const rb = await b.tickOnce(MORNING);
      expect([ra.status, rb.status].sort()).toEqual(["not_leader", "ran"]);
      expect(await jobIds(e)).toEqual([WINDOW_ID]);
      expect(a.health().leader).toBe(true);
      expect(b.health().leader).toBe(false);
    } finally {
      await a.stop();
      await b.stop();
      await db.close();
    }
  });

  it("queues nothing for a paused daemon or under a global pause, and resumes", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      await pauseDaemon(e, { daemon: "probe", by: "cli", reason: "maintenance" });
      expect((await enqueueDueDaemons(e, MORNING, { env: ON })).find(r => r.daemon === "probe")?.outcome).toBe("paused");
      await resumeDaemon(e, { daemon: "probe", by: "cli" });
      await pauseDaemon(e, { daemon: "*", by: "cli" });
      await enqueueDueDaemons(e, MORNING, { env: ON });
      expect(await jobIds(e)).toEqual([]);
      await resumeDaemon(e, { daemon: "*", by: "cli" });
      await enqueueDueDaemons(e, MORNING, { env: ON });
      expect(await jobIds(e)).toEqual([WINDOW_ID]);
    } finally { await db.close(); }
  });

  it("after three days down queues only the latest window, and none once it is too old", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      const late = new Date("2026-11-15T13:30:00Z"); // 14:30 Berlin, 7.5 h after the window
      expect(probeOutcome(await enqueueDueDaemons(e, late, { env: ON }))).toBe("window_too_old");
      expect(await jobIds(e)).toEqual([]);
      await enqueueDueDaemons(e, MORNING, { env: ON });
      expect(await jobIds(e)).toEqual([WINDOW_ID]);
    } finally { await db.close(); }
  });

  it("auto-pauses after five failed runs in a row, says so once, and counts afresh after resume", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      for (let d = 10; d < 15; d++) {
        await e.query(
          `INSERT INTO jobs (id, kind, status, created_at) VALUES ($1, 'daemon_probe', 'failed', NOW() - ($2 || ' minutes')::interval)`,
          [`daemon:probe:default:2026-11-${d}T07:00@Europe/Berlin`, String(30 - d)],
        );
      }
      const lines: string[] = [];
      const log = (_level: string, msg: string) => void lines.push(msg);
      expect(probeOutcome(await enqueueDueDaemons(e, MORNING, { env: ON, log }))).toBe("auto_paused");
      expect(probeOutcome(await enqueueDueDaemons(e, MORNING, { env: ON, log }))).toBe("paused");
      expect(lines.filter(l => l.includes("auto-paused"))).toHaveLength(1);
      const row = (await readControls(e)).find(r => r.daemon === "probe")!;
      expect(row.paused).toBe(true);
      expect(row.paused_reason).toBe("auto:failures");
      expect(await jobIds(e)).not.toContain(WINDOW_ID);

      await resumeDaemon(e, { daemon: "probe", by: "cli" });
      expect(probeOutcome(await enqueueDueDaemons(e, MORNING, { env: ON, log }))).toBe("queued");
      expect(await jobIds(e)).toContain(WINDOW_ID);
    } finally { await db.close(); }
  });

  it("a malformed cron or zone override skips that daemon instead of failing the tick", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      registerDaemon(probe({ name: "other", kind: "daemon_probe" }));
      await e.query(`INSERT INTO daemon_controls (daemon, source_id, timezone) VALUES ('probe', '*', 'Mars/Olympus')`);
      await e.query(`INSERT INTO daemon_controls (daemon, source_id, cron) VALUES ('other', '*', '61 * * * *')`);
      const r = await enqueueDueDaemons(e, MORNING, { env: ON });
      expect(Object.fromEntries(r.filter(x => !BUILTIN_REPORTERS.has(x.daemon)).map(x => [x.daemon, x.outcome]))).toEqual({ other: "bad_schedule", probe: "bad_schedule" });
    } finally { await db.close(); }
  });

  it("a run already queued when the daemon is paused is skipped, not run", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const spec = probe({ kind: "daemon_probe_wrapped" });
      registerDaemon(spec);
      let ran = 0;
      registerDaemonHandler(e, spec, async () => { ran++; return {}; }, { env: ON });
      await enqueueDueDaemons(e, MORNING, { env: ON });
      await pauseDaemon(e, { daemon: "probe", by: "cli" });
      const queue = new Queue(e);
      await new Worker(queue, { logger: () => {} }).drainOnce();
      expect(ran).toBe(0);
      const job = (await queue.get(WINDOW_ID))!;
      expect(job.status).toBe("succeeded");
      expect(job.result).toEqual({ skipped: "paused" });

      await resumeDaemon(e, { daemon: "probe", by: "cli" });
      await e.query(`UPDATE jobs SET status = 'pending' WHERE id = $1`, [WINDOW_ID]);
      await new Worker(queue, { logger: () => {} }).drainOnce();
      expect(ran).toBe(1);
    } finally { await db.close(); }
  });

  it("refuses a paid daemon when no brain-wide daily cap is set", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe({ paid: true }));
      expect(probeOutcome(await enqueueDueDaemons(e, MORNING, { env: ON }))).toBe("no_brain_cap");
      expect(probeOutcome(await enqueueDueDaemons(e, MORNING, { env: { ...ON, MEMRAIN_DAILY_BUDGET_USD: "2" } }))).toBe("queued");
    } finally { await db.close(); }
  });

  it("honours the per-daemon env kill switch and a daemon without a handler", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe());
      registerDaemon(probe({ name: "orphan", kind: "daemon_unregistered" }));
      const r = await enqueueDueDaemons(e, MORNING, { env: { ...ON, MEMRAIN_DAEMONS_DISABLED: "probe" } });
      expect(Object.fromEntries(r.filter(x => !BUILTIN_REPORTERS.has(x.daemon)).map(x => [x.daemon, x.outcome]))).toEqual({ probe: "env_disabled", orphan: "no_handler" });
      expect(await jobIds(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the scheduler queues each due source of a spread daemon at its own offset in the window, by source
  // id order, never past the daemon's own interval; fails_when=every source of the window is due at its start, or the
  // order (and so each source's slot) changes between ticks.
  it("queues a spread daemon's sources at their offsets in source order", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const sources = Array.from({ length: 200 }, (_, i) => `m-${String(199 - i).padStart(3, "0")}-mailbox`);
      registerDaemon(probe({ name: "spread", schedule: { cron: "*/15 * * * *" }, spreadMs: 15 * 60_000, targets: async () => sources.map((sourceId) => ({ sourceId })) }));
      const at = new Date("2026-11-15T06:31:00Z");
      await enqueueDueDaemons(e, at, { env: ON });
      const rows = (await e.query<{ id: string; at: string }>(
        `SELECT id, next_attempt_at AS at FROM jobs WHERE kind = 'daemon_probe' ORDER BY id`)).rows;
      expect(rows).toHaveLength(200);
      // Spread from the tick that queues them, a minute into the window here, over the 14 minutes left of it.
      const start = at.getTime();
      const offsets = rows.map((r: { at: string }) => new Date(r.at).getTime() - start);
      // Ordered by id, the offsets climb by a 200th of that: the rank is the source id's.
      expect(offsets).toEqual(spreadOffsets(200, 14 * 60_000));

      // A daemon whose cron fires more often than its spread keeps every offset inside its own interval.
      registerDaemon(probe({ name: "tight", kind: "daemon_probe", schedule: { cron: "*/5 * * * *" }, spreadMs: 15 * 60_000, targets: async () => [{ sourceId: "a" }, { sourceId: "b" }] }));
      await enqueueDueDaemons(e, at, { env: ON });
      const tight = (await e.query<{ at: string }>(`SELECT next_attempt_at AS at FROM jobs WHERE id LIKE 'daemon:tight:%' ORDER BY id`)).rows
        .map((r: { at: string }) => new Date(r.at).getTime() - start);
      expect(tight).toEqual([0, 10_000]);
    } finally { await db.close(); }
  });

  // Value: protects=a small brain's few sources start within seconds of each other, as before the spread; only a
  // large team is spread out; fails_when=two sources are spread over the whole window (the second waits 7.5 minutes).
  it("starts a few sources seconds apart", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      registerDaemon(probe({ name: "few", schedule: { cron: "*/15 * * * *" }, spreadMs: 15 * 60_000, targets: async () => [{ sourceId: "inbox" }, { sourceId: "work" }] }));
      const tick = new Date("2026-11-15T06:30:20Z");
      await enqueueDueDaemons(e, tick, { env: ON });
      const at = (await e.query<{ at: string }>(`SELECT next_attempt_at AS at FROM jobs WHERE id LIKE 'daemon:few:%' ORDER BY next_attempt_at`)).rows
        .map((r) => new Date(r.at).getTime());
      expect(at[0]).toBe(tick.getTime());
      expect(at[1]! - at[0]!).toBeLessThanOrEqual(10_000);
    } finally { await db.close(); }
  });

  // Value: protects=a window queued late (the scheduler was down for most of it) still spreads its sources one slot
  // apart from the tick on, instead of finding most of them already due at once; fails_when=offsets are counted from
  // the window's start, so every source whose slot has passed starts together.
  it("spreads a late window's sources from the tick that queues them", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const sources = Array.from({ length: 200 }, (_, i) => `m-${String(i).padStart(3, "0")}-chat`);
      registerDaemon(probe({ name: "late", schedule: { cron: "*/15 * * * *" }, spreadMs: 15 * 60_000, targets: async () => sources.map((sourceId) => ({ sourceId })) }));
      const tick = new Date("2026-11-15T06:40:00Z");
      await enqueueDueDaemons(e, tick, { env: ON });
      const due = (await e.query<{ at: string }>(`SELECT next_attempt_at AS at FROM jobs WHERE id LIKE 'daemon:late:%' ORDER BY next_attempt_at`)).rows
        .map((r) => new Date(r.at).getTime());
      expect(due).toHaveLength(200);
      expect(due.filter((t) => t <= tick.getTime())).toHaveLength(1);
      // Over what is left of the window (five minutes): the last one starts before the next window opens.
      expect(Math.max(...due)).toBeLessThan(Date.parse("2026-11-15T06:45:00Z"));
      expect(Math.min(...due.slice(1).map((t, i) => t - due[i]!))).toBeGreaterThanOrEqual(1_500);

      // A tick seconds before the window ends still spreads over a minute, overlapping the next window a little.
      registerDaemon(probe({ name: "last", schedule: { cron: "*/15 * * * *" }, spreadMs: 15 * 60_000, targets: async () => sources.map((sourceId) => ({ sourceId })) }));
      const lastTick = new Date("2026-11-15T06:44:50Z");
      await enqueueDueDaemons(e, lastTick, { env: ON });
      const late = (await e.query<{ at: string }>(`SELECT next_attempt_at AS at FROM jobs WHERE id LIKE 'daemon:last:%' ORDER BY next_attempt_at`)).rows
        .map((r) => new Date(r.at).getTime());
      expect(Math.max(...late) - lastTick.getTime()).toBeGreaterThanOrEqual(59_000);
      expect(Math.max(...late) - lastTick.getTime()).toBeLessThan(60_000);
    } finally { await db.close(); }
  });
});

if (process.env.MEMRAIN_TEST_POSTGRES_URL) describe("daemon scheduler across two processes (Postgres)", () => {
  it("two schedulers racing on one database in one window queue one job", async () => {
    const pg = storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL).find(x => x.name === "Postgres")!;
    const db = await pg.open();
    const e = db.storage.engine();
    const url = new URL(process.env.MEMRAIN_TEST_POSTGRES_URL!);
    url.pathname = `/${(await e.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name}`;
    const other = pgTestEngine({ url: url.toString(), max: 2 });
    try {
      registerDaemon(probe());
      await Promise.all([enqueueDueDaemons(e, MORNING, { env: ON }), enqueueDueDaemons(other, MORNING, { env: ON })]);
      expect(await jobIds(e)).toEqual([WINDOW_ID]);
    } finally {
      await other.close();
      await db.close();
    }
  });

});
