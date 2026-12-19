/**
 * Queue admission (core/jobs/admission.ts): an identical waiting submit gets
 * the waiting job back, a per-kind quota (off unless set) refuses a new row,
 * and the waiting TTL cancels a job long past due, only once the worker has
 * been up that long.
 * Value: protects=a runaway producer cannot fill the queue with copies, and a stopped worker does
 * not cancel its backlog on start; fails_when=identical submits make two rows, different submitters or payloads
 * coalesce, the quota is ignored or binds by default, or the TTL cancels before the worker ran the TTL;
 * why_new=new admission rules; seam=MEMRAIN_JOB_* env, Worker waitingTtlHours
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";
import { parseJobQuota } from "../src/core/jobs/admission.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const ENV = ["MEMRAIN_JOB_COALESCE", "MEMRAIN_JOB_QUOTA", "MEMRAIN_JOB_WAITING_TTL_HOURS"];
afterEach(() => { for (const k of ENV) delete process.env[k]; });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`queue admission (${name})`, () => {
  it("coalesces an identical waiting submit and nothing else", async () => {
    const db = await open();
    try {
      const q = new Queue(db.storage.engine());
      const a = await q.enqueue({ kind: "ingest", payload: { path: "a.md", opts: { x: 1, y: 2 } }, priority: 5 });
      // Same payload with keys in another order, higher priority: same job, priority raised.
      const b = await q.enqueue({ kind: "ingest", payload: { opts: { y: 2, x: 1 }, path: "a.md" }, priority: 2 });
      expect(b.id).toBe(a.id);
      expect(b.priority).toBe(2);
      // Another payload, another kind, another submitter, other options: new rows.
      const c = await q.enqueue({ kind: "ingest", payload: { path: "b.md" } });
      const d = await q.enqueue({ kind: "other", payload: { path: "a.md", opts: { x: 1, y: 2 } } });
      const e = await q.enqueue({ kind: "ingest", payload: { path: "a.md", opts: { x: 1, y: 2 } }, submittedBy: "client-2", authority: { g: 1 } });
      const f = await q.enqueue({ kind: "ingest", payload: { path: "a.md", opts: { x: 1, y: 2 } }, maxRetries: 0 });
      expect(new Set([a.id, c.id, d.id, e.id, f.id]).size).toBe(5);
      // A stable id is the caller's own unit of work: never coalesced.
      const g = await q.enqueue({ kind: "ingest", id: "fixed-1", payload: { path: "a.md", opts: { x: 1, y: 2 } } });
      expect(g.id).toBe("fixed-1");
      // Two scheduled copies are two runs at their times.
      const at1 = await q.enqueue({ kind: "remind", payload: { r: 1 }, runAt: new Date(Date.now() + 3_600_000) });
      const at2 = await q.enqueue({ kind: "remind", payload: { r: 1 }, runAt: new Date(Date.now() + 7_200_000) });
      expect(at2.id).not.toBe(at1.id);
      // A waiting job due later does not absorb one due now.
      const later = await q.enqueue({ kind: "sync", payload: { s: 1 }, runAt: new Date(Date.now() + 3_600_000) });
      const now = await q.enqueue({ kind: "sync", payload: { s: 1 } });
      expect(now.id).not.toBe(later.id);
      // A running job is not waiting.
      const running = await q.claim({ kinds: ["other"] });
      expect(running?.id).toBe(d.id);
      expect((await q.enqueue({ kind: "other", payload: { path: "a.md", opts: { x: 1, y: 2 } } })).id).not.toBe(d.id);
      // Off: every copy is queued, as before.
      process.env.MEMRAIN_JOB_COALESCE = "0";
      expect((await q.enqueue({ kind: "ingest", payload: { path: "b.md" } })).id).not.toBe(c.id);
    } finally {
      await db.close();
    }
  });

  it("refuses a new row at the kind's quota, only when one is set", async () => {
    const db = await open();
    try {
      const q = new Queue(db.storage.engine());
      for (let i = 0; i < 3; i++) await q.enqueue({ kind: "subagent", payload: { i } });
      process.env.MEMRAIN_JOB_QUOTA = "subagent=3,ingest=10";
      await expect(q.enqueue({ kind: "subagent", payload: { i: 9 } })).rejects.toThrow("already has 3 job(s) waiting");
      // A repeat of a waiting job still gets that job; other kinds are not counted.
      expect((await q.enqueue({ kind: "subagent", payload: { i: 1 } })).payload).toEqual({ i: 1 });
      await q.enqueue({ kind: "other", payload: {} });
      expect(parseJobQuota("a=1, b.c=20")).toEqual(new Map([["a", 1], ["b.c", 20]]));
      expect(() => parseJobQuota("a=0")).toThrow();
      expect(validateConfigValue("MEMRAIN_JOB_QUOTA", "subagent=x").ok).toBe(false);
      expect(validateConfigValue("MEMRAIN_JOB_QUOTA", "subagent=200").ok).toBe(true);
    } finally {
      await db.close();
    }
  });

  it("cancels a job waiting past the TTL, with its reason, once the worker has run that long", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const q = new Queue(e);
      const old = await q.enqueue({ kind: "ingest", payload: { n: 1 } });
      const fresh = await q.enqueue({ kind: "ingest", payload: { n: 2 }, runAt: new Date(Date.now() + 10 * 3_600_000) });
      await e.query(`UPDATE jobs SET next_attempt_at = now() - interval '80 hours' WHERE id = $1`, [old.id]);
      const worker = new Worker(q, { waitingTtlHours: 72 });
      // Just started: nothing is cancelled however old the backlog is.
      await worker.sweepWaitingTtl(new Date());
      expect((await q.get(old.id))!.status).toBe("pending");
      // 73 h of worker uptime later, the job due 80 h before goes; one due 63 h before that moment stays.
      await worker.sweepWaitingTtl(new Date(Date.now() + 73 * 3_600_000));
      const gone = (await q.get(old.id))!;
      expect(gone.status).toBe("cancelled");
      expect(gone.lastError).toStartWith("waiting_ttl_expired:");
      expect((await q.get(fresh.id))!.status).toBe("pending");
      // Off.
      const off = new Worker(q, { waitingTtlHours: null });
      await e.query(`UPDATE jobs SET next_attempt_at = now() - interval '900 hours' WHERE id = $1`, [fresh.id]);
      await off.sweepWaitingTtl(new Date(Date.now() + 1000 * 3_600_000));
      expect((await q.get(fresh.id))!.status).toBe("pending");
    } finally {
      await db.close();
    }
  });
});
