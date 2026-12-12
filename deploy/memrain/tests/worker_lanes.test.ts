/**
 * Worker lanes: with concurrency >= 2 one slot is kept for short jobs, so long
 * work (a daemon run, a remediation) can never take every slot.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";
import { ProviderLeaseBusy } from "../src/core/jobs/rate-leases.ts";
import type { JobActivity } from "../src/core/jobs/activity.ts";
import { _resetHandlersForTesting, registerHandler } from "../src/core/jobs/handlers.ts";
import { DeferJobError } from "../src/core/jobs/types.ts";

let tmp: string;
let storage: Storage;
let queue: Queue;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-lanes-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  queue = new Queue(storage.engine());
  _resetHandlersForTesting();
});

afterEach(async () => {
  _resetHandlersForTesting();
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const running = async () =>
  (await storage.engine().query<{ id: string }>(`SELECT id FROM jobs WHERE status = 'running' ORDER BY id`)).rows.map(r => r.id);

async function until(cond: () => Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

describe("Queue.claim excludeKinds", () => {
  it("skips the excluded kinds and still claims the rest", async () => {
    await queue.enqueue({ kind: "long", id: "a-long", priority: 1 });
    await queue.enqueue({ kind: "short", id: "b-short", priority: 9 });
    expect((await queue.claim({ excludeKinds: ["long"] }))?.id).toBe("b-short");
    expect(await queue.claim({ excludeKinds: ["long"] })).toBeNull();
    expect((await queue.claim())?.id).toBe("a-long");
  });
});

describe("worker lanes", () => {
  it("concurrency 2 with two long jobs and one short: the short one gets the reserved slot", async () => {
    const release = Promise.withResolvers<void>();
    registerHandler("long", async () => { await release.promise; return {}; });
    registerHandler("short", async () => { await release.promise; return {}; });
    await queue.enqueue({ kind: "long", id: "long-1", priority: 1 });
    await queue.enqueue({ kind: "long", id: "long-2", priority: 1 });
    await queue.enqueue({ kind: "short", id: "short-1", priority: 9 });
    const worker = new Worker(queue, { intervalMs: 10, concurrency: 2, longKinds: ["long"], logger: () => {} });
    worker.start();
    try {
      await until(async () => (await running()).length === 2);
      await Bun.sleep(50);
      expect(await running()).toEqual(["long-1", "short-1"]);
    } finally {
      release.resolve();
      await worker.stop();
    }
  });

  // Value: protects=Telegram turns running beside syncs, each on slots of their own; fails_when=a long sync holds
  // the only slot and every chat waits, or chat turns fill every slot and syncs and notifications stop.
  it("a dedicated lane runs its kinds beside the general slots and never lends them out", async () => {
    const release = Promise.withResolvers<void>();
    registerHandler("sync", async () => { await release.promise; return {}; });
    registerHandler("chat", async () => { await release.promise; return {}; });
    for (const id of ["sync-1", "sync-2"]) await queue.enqueue({ kind: "sync", id, priority: 1 });
    for (const id of ["chat-1", "chat-2", "chat-3"]) await queue.enqueue({ kind: "chat", id, priority: 9 });
    const worker = new Worker(queue, { intervalMs: 10, concurrency: 1, dedicatedLane: { kinds: ["chat"], concurrency: 2 }, logger: () => {} });
    worker.start();
    try {
      await until(async () => (await running()).length === 3);
      await Bun.sleep(50);
      expect(await running()).toEqual(["chat-1", "chat-2", "sync-1"]);
    } finally {
      release.resolve();
      await worker.stop();
    }
  });

  // Value: protects=a handler putting its job back until a time it names, without spending a retry; fails_when=a
  // Telegram 429 with a long retry_after holds a worker slot asleep, or burns the job's retries on waiting.
  it("puts a job back until the time its handler names, spending no retry", async () => {
    const until = new Date(Date.now() + 90_000);
    registerHandler("later", async () => { throw new DeferJobError(until, "telegram_rate_limited"); });
    await queue.enqueue({ kind: "later", id: "later-1", maxRetries: 2 });
    const worker = new Worker(queue, { intervalMs: 10, logger: () => {} });
    expect(await worker.drainOnce()).toBe(1);
    const row = await queue.get("later-1");
    expect(row).toMatchObject({ status: "pending", deferredCount: 1, retryCount: 0, lastError: "deferred: telegram_rate_limited" });
    expect(new Date(row!.nextAttemptAt!).getTime()).toBe(until.getTime());
  });

  it("concurrency 1 keeps today's single shared slot", async () => {
    const release = Promise.withResolvers<void>();
    registerHandler("long", async () => { await release.promise; return {}; });
    await queue.enqueue({ kind: "long", id: "long-1" });
    const worker = new Worker(queue, { intervalMs: 10, concurrency: 1, longKinds: ["long"], logger: () => {} });
    worker.start();
    try {
      await until(async () => (await running()).length === 1);
      expect(await running()).toEqual(["long-1"]);
    } finally {
      release.resolve();
      await worker.stop();
    }
  });
});

describe("worker job events", () => {
  const settled = async (id: string) =>
    (await storage.engine().query<{ status: string }>(`SELECT status FROM jobs WHERE id = $1`, [id])).rows[0]?.status;

  it("reports start then end for a succeeding job", async () => {
    registerHandler("ok_kind", async () => ({}));
    await queue.enqueue({ kind: "ok_kind", id: "ev-ok" });
    const events: JobActivity[] = [];
    const worker = new Worker(queue, { intervalMs: 10, logger: () => {}, onJobEvent: e => events.push(e) });
    worker.start();
    try {
      await until(async () => events.length === 2);
    } finally {
      await worker.stop();
    }
    expect(events.map(e => e.phase)).toEqual(["start", "end"]);
    expect(events[1]?.ok).toBe(true);
    expect(events[0]?.worker).toBe("worker");
    expect(events[1]?.worker).toBe(events[0]?.worker);
    expect(events[1]?.kind).toBe("ok_kind");
    expect(events[1]?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("reports end with ok false when the handler throws", async () => {
    registerHandler("bad_kind", async () => { throw new Error("boom"); });
    await queue.enqueue({ kind: "bad_kind", id: "ev-bad" });
    const events: JobActivity[] = [];
    const worker = new Worker(queue, { intervalMs: 10, logger: () => {}, onJobEvent: e => events.push(e) });
    worker.start();
    try {
      await until(async () => events.length === 2);
    } finally {
      await worker.stop();
    }
    expect(events.at(-1)).toMatchObject({ phase: "end", ok: false });
  });

  it("still completes the job when the hook throws", async () => {
    registerHandler("ok_kind", async () => ({}));
    await queue.enqueue({ kind: "ok_kind", id: "ev-throw" });
    let hookCalls = 0;
    const worker = new Worker(queue, {
      intervalMs: 10,
      logger: () => {},
      onJobEvent: () => { hookCalls++; throw new Error("hook down"); },
    });
    worker.start();
    try {
      await until(async () => (await settled("ev-throw")) === "succeeded" || (await settled("ev-throw")) === "completed");
    } finally {
      await worker.stop();
    }
    expect(hookCalls).toBeGreaterThan(0);
  });

  it("reports start then end ok false for a job with no handler", async () => {
    await queue.enqueue({ kind: "nobody_home", id: "ev-nohandler" });
    const events: JobActivity[] = [];
    const worker = new Worker(queue, { intervalMs: 10, logger: () => {}, onJobEvent: e => events.push(e) });
    worker.start();
    try {
      await until(async () => (await settled("ev-nohandler")) === "failed");
      await Bun.sleep(50);
    } finally {
      await worker.stop();
    }
    expect(events.map(e => e.phase)).toEqual(["start", "end"]);
    expect(events[1]?.ok).toBe(false);
  });

  it("emits start but no end when the job is deferred for a busy lease", async () => {
    registerHandler("lease_kind", async () => { throw new ProviderLeaseBusy("test"); });
    await queue.enqueue({ kind: "lease_kind", id: "ev-defer" });
    const events: JobActivity[] = [];
    const worker = new Worker(queue, { intervalMs: 10, logger: () => {}, onJobEvent: e => events.push(e) });
    worker.start();
    try {
      await until(async () => (await settled("ev-defer")) === "pending" && events.length > 0);
      await Bun.sleep(50);
    } finally {
      await worker.stop();
    }
    expect(events.map(e => e.phase)).toEqual(["start"]);
  });
});
