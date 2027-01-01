/**
 * The database goes away under work that was already running: an RDS failover,
 * a restart, an operator's pg_terminate_backend. Work that may safely run twice
 * is tried again, a finished job is saved and never run (and paid) again, and a
 * held lock is given back. The Postgres half ends the real session; it is
 * skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import postgres, { type Sql } from "postgres";
import { databaseOperationError } from "../src/core/database-error.ts";
import { tryAcquireDbLock } from "../src/core/db-lock.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { _resetHandlersForTesting, registerHandler } from "../src/core/jobs/handlers.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";
import { isRetryableConnError, withRetry } from "../src/core/retry.ts";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { waitFor } from "./helpers/wait-for.ts";

const PG_URL = process.env["MEMRAIN_TEST_POSTGRES_URL"];
const dropped = (code: string) => Object.assign(new Error(`write ${code} db:5432`), { code });
const quiet = { logger: () => {} };

describe("a lost database connection", () => {
  const codes = ["57P01", "57P02", "57P03", "EPIPE", "ECONNREFUSED", "CONNECT_TIMEOUT", "CONNECTION_DESTROYED", "CONNECTION_CLOSED"];

  it.each(codes)("%s is worth another try", (code) => {
    expect(isRetryableConnError({ code })).toBe(true);
    expect(databaseOperationError(Object.assign(new Error("x"), { code }))?.toEnvelope(true)).toMatchObject({ error: "db_busy", retryable: true });
  });

  it("a model service that refused the connection is not called a database fault", () => {
    const aws = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", $metadata: { attempts: 3 } });
    expect(databaseOperationError(aws)).toBeNull();
  });
});

for (const target of storageEngines(PG_URL)) {
  describe(`a finished job whose "done" is not saved (${target.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;
    let queue: Queue;
    let runs: number;

    beforeEach(async () => {
      ({ storage, close } = await target.open());
      queue = new Queue(storage.engine());
      _resetHandlersForTesting();
      runs = 0;
      registerHandler("paid", async () => {
        runs++;
        return { sent: 1 };
      });
    });
    afterEach(async () => {
      _resetHandlersForTesting();
      await close();
    });

    /** `complete` throws these one after another, then works. */
    function failingSaves(errors: unknown[], landed = false): void {
      const real = queue.complete.bind(queue);
      queue.complete = async (...args) => {
        const error = errors.shift();
        if (error === undefined) return real(...args);
        if (landed) await real(...args);
        throw error;
      };
    }

    it("is saved once the database is back, and not run again", async () => {
      failingSaves([dropped("57P01"), dropped("ECONNREFUSED")]);
      await queue.enqueue({ kind: "paid", id: "p" });
      const worker = new Worker(queue, quiet);
      await worker.drainOnce();
      expect(await queue.get("p")).toMatchObject({ status: "succeeded", result: { sent: 1 }, retryCount: 0 });
      expect(runs).toBe(1);
      expect(worker.getStats()).toMatchObject({ succeeded: 1, failed: 0, retried: 0 });
    });

    it("counts as done when the save landed and only its answer was lost", async () => {
      failingSaves([dropped("CONNECTION_CLOSED")], true);
      const events: unknown[] = [];
      await queue.enqueue({ kind: "paid", id: "p" });
      await new Worker(queue, { ...quiet, onJobEvent: (e) => events.push([e.phase, e.ok]) }).drainOnce();
      expect((await queue.get("p"))?.status).toBe("succeeded");
      expect(runs).toBe(1);
      expect(events).toEqual([["start", undefined], ["end", true]]);
    });

    it("is done without its result when the result itself cannot be stored", async () => {
      registerHandler("paid", async () => {
        runs++;
        return { big: 1n } as unknown as Record<string, unknown>;
      });
      await queue.enqueue({ kind: "paid", id: "p" });
      await new Worker(queue, quiet).drainOnce();
      const job = await queue.get("p");
      expect(job?.status).toBe("succeeded");
      expect(String(job?.result?.["result_not_saved"])).toContain("BigInt");
      expect(runs).toBe(1);
    });

    it("is done without its result when saving that times out every time", async () => {
      const real = queue.complete.bind(queue);
      queue.complete = async (...args) => {
        if (args[2]?.["sent"] === 1) throw dropped("57014");
        return real(...args);
      };
      await queue.enqueue({ kind: "paid", id: "p" });
      await new Worker(queue, quiet).drainOnce();
      const job = await queue.get("p");
      expect(job?.status).toBe("succeeded");
      expect(job?.result).toHaveProperty("result_not_saved");
      expect(runs).toBe(1);
    });

    it("gives up the save when the worker leaves, and is not put back in the queue by hand", async () => {
      queue.complete = async () => { throw dropped("57P03"); };
      await queue.enqueue({ kind: "paid", id: "p" });
      const worker = new Worker(queue, { ...quiet, drainMs: 50, intervalMs: 10 });
      worker.start();
      await waitFor(async () => runs === 1, { label: "the job ran" });
      const started = performance.now();
      await worker.stop();
      expect(performance.now() - started).toBeLessThan(3_000);
      expect((await queue.get("p"))?.status).toBe("running");
      expect(runs).toBe(1);
    });

    it("is not swept as stalled by its own worker while the save is tried again", async () => {
      let away = true;
      const real = queue.complete.bind(queue);
      queue.complete = async (...args) => {
        if (away) throw dropped("57P03");
        return real(...args);
      };
      await queue.enqueue({ kind: "paid", id: "p" });
      const worker = new Worker(queue, { ...quiet, intervalMs: 10, stallSweepIntervalMs: 10, concurrency: 2 });
      worker.start();
      await waitFor(async () => runs === 1, { label: "the job ran" });
      await storage.engine().query(`UPDATE jobs SET lock_until = NOW() - INTERVAL '1 hour' WHERE id = 'p'`);
      await Bun.sleep(300);
      away = false;
      await waitFor(async () => (await queue.get("p"))?.status === "succeeded", { label: "the save landed" });
      await worker.stop();
      expect(runs).toBe(1);
    });

    it("keeps its claim while the save is tried again, so no other worker takes it", async () => {
      let away = true;
      const real = queue.complete.bind(queue);
      queue.complete = async (...args) => {
        if (away) throw dropped("57P03");
        return real(...args);
      };
      await queue.enqueue({ kind: "paid", id: "p" });
      const drained = new Worker(queue, { ...quiet, lockSeconds: 0.3 }).drainOnce();
      await waitFor(async () => runs === 1, { label: "the job ran" });
      await Bun.sleep(700);
      const swept = await new Queue(storage.engine()).handleStalled({ graceMs: 0 });
      away = false;
      await drained;
      expect(swept.ids).toEqual([]);
      expect(await queue.get("p")).toMatchObject({ status: "succeeded", result: { sent: 1 } });
      expect(runs).toBe(1);
    });

    /** The database refuses, for good, every update of job `p` that matches `when`. */
    const refuse = (when: string) => storage.engine().exec(`
      CREATE FUNCTION refuse_save() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'permission denied for table jobs' USING ERRCODE = 'insufficient_privilege'; END $$;
      CREATE TRIGGER refuse_save BEFORE UPDATE ON jobs FOR EACH ROW
        WHEN (NEW.id = 'p' AND ${when}) EXECUTE FUNCTION refuse_save();`);

    it("is closed as failed, with the reason, when the database refuses any result", async () => {
      await refuse("NEW.result IS NOT NULL");
      const events: unknown[] = [];
      await queue.enqueue({ kind: "paid", id: "p" });
      const worker = new Worker(queue, { ...quiet, onJobEvent: (e) => events.push([e.phase, e.ok]) });
      await worker.drainOnce();
      const job = await queue.get("p");
      expect(job?.status).toBe("failed");
      expect(job?.lastError).toMatch(/work is done.*permission denied/);
      expect(runs).toBe(1);
      expect(worker.getStats()).toMatchObject({ succeeded: 0, failed: 1, retried: 0 });
      expect(events).toEqual([["start", undefined], ["end", false]]);
    });

    it("does not hold up other jobs, or their recovery, when nothing about it can be saved", async () => {
      await refuse("NEW.status <> 'running'");
      registerHandler("other", async () => ({}));
      await queue.enqueue({ kind: "paid", id: "p" });
      const worker = new Worker(queue, { ...quiet, intervalMs: 10, stallSweepIntervalMs: 10, concurrency: 1 });
      worker.start();
      try {
        await waitFor(async () => runs === 1, { label: "the job ran" });
        await queue.enqueue({ kind: "other", id: "stalled" });
        await storage.engine().query(
          `UPDATE jobs SET status = 'running', claim_generation = 1, lock_until = NOW() - INTERVAL '1 hour' WHERE id = 'stalled'`);
        await storage.engine().query(`UPDATE jobs SET lock_until = NOW() - INTERVAL '1 hour' WHERE id = 'p'`);
        await waitFor(async () => (await queue.get("stalled"))?.status === "succeeded", { label: "the stalled job was recovered and run" });
      } finally {
        await worker.stop();
      }
      expect((await queue.get("p"))?.status).toBe("running");
      expect(runs).toBe(1);
    });
  });
}

describe.skipIf(!PG_URL)("a session ended by the server (Postgres)", () => {
  const target = storageEngines(PG_URL).at(-1)!;
  let storage: Storage;
  let close: () => Promise<void>;
  let engine: Engine;
  let admin: Sql;

  beforeEach(async () => {
    ({ storage, close } = await target.open());
    engine = storage.engine();
    const { rows } = await engine.query<{ name: string }>(`SELECT current_database() AS name`);
    const url = new URL(PG_URL!);
    url.pathname = `/${rows[0]!.name}`;
    admin = postgres(url.toString(), { max: 2, onnotice: () => {} });
  });
  afterEach(async () => {
    _resetHandlersForTesting();
    await admin.end({ timeout: 5 });
    await close();
  });

  /** End the session that runs a statement like `text`. */
  async function endSessionRunning(text: string): Promise<void> {
    await waitFor(async () => {
      const ended = await admin`
        SELECT pg_terminate_backend(pid) AS ok FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND query LIKE ${`%${text}%`}`;
      return ended.length > 0;
    }, { label: `a session runs ${text}` });
  }

  /** Hold a row so the statement under test waits on it, end its session, then let go. */
  async function endWhileItWaits(lockRow: string, text: string, run: () => Promise<unknown>): Promise<void> {
    let running: Promise<unknown> | undefined;
    await admin.begin(async (tx) => {
      await tx.unsafe(lockRow);
      running = run();
      running.catch(() => {});
      await endSessionRunning(text);
    });
    await running;
  }

  it("a bulk write is tried again", async () => {
    let tries = 0;
    const write = withRetry(() => {
      tries++;
      return engine.query(tries === 1 ? `SELECT pg_sleep(20) /* bulk-write */` : `SELECT 1`);
    }, { delayMs: 10 });
    write.catch(() => {});
    await endSessionRunning("bulk-write");
    await write;
    expect(tries).toBe(2);
  });

  it("a job whose work is done is not run a second time", async () => {
    let runs = 0;
    const queue = new Queue(engine);
    _resetHandlersForTesting();
    registerHandler("paid", async () => {
      runs++;
      return { sent: 1 };
    });
    await queue.enqueue({ kind: "paid", id: "p" });
    const claim = queue.claim.bind(queue);
    let claimed: () => void;
    const hasClaim = new Promise<void>((r) => { claimed = r; });
    let go: () => void;
    const locked = new Promise<void>((r) => { go = r; });
    queue.claim = async (opts) => {
      const job = await claim(opts);
      if (job) {
        claimed();
        await locked;
      }
      return job;
    };
    const worker = new Worker(queue, quiet);
    const drained = worker.drainOnce();
    await hasClaim;
    await endWhileItWaits(`SELECT 1 FROM jobs WHERE id = 'p' FOR UPDATE`, "'succeeded'", () => {
      go();
      return drained;
    });
    expect(await queue.get("p")).toMatchObject({ status: "succeeded", result: { sent: 1 } });
    expect(runs).toBe(1);
  });

  it("a lock is given back", async () => {
    const lock = await tryAcquireDbLock(engine, "restart-test");
    await endWhileItWaits(`SELECT 1 FROM cycle_locks WHERE id = 'restart-test' FOR UPDATE`, "DELETE FROM cycle_locks", () => lock!.release());
    expect((await engine.query(`SELECT 1 FROM cycle_locks WHERE id = 'restart-test'`)).rows).toEqual([]);
  });
});
