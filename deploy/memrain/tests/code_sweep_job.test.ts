/** The code_sweep job: what makes it wait, what it does after an interruption, and what it never reads. Offline (PGLite). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCodeSweepHandler, sweepWithoutWorker } from "../src/core/code-sweep-job.ts";
import { CYCLE_LOCK_ID, tryAcquireDbLock } from "../src/core/db-lock.ts";
import { EmbedSpendCap } from "../src/core/code-embed.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { DEFAULT_MODEL_ID } from "../src/core/embedding.ts";
import { getHandler } from "../src/core/jobs/handlers.ts";
import { DeferJobError, type JobRow } from "../src/core/jobs/types.ts";
import { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { CODE_SWEEP_LOCK_ID, CodeSweepBusyError, sweepCodeRoots, type SweepCodeResult } from "../src/core/sweep-code.ts";

setDefaultTimeout(60_000);
const dir = mkdtempSync(join(tmpdir(), "memrain-code-sweep-job-"));
const root = join(dir, "repo");
let storage: Storage;
let e: Engine;
let done: SweepCodeResult[] = [];
const saved = process.env.MEMRAIN_CODE_PATHS;

beforeAll(async () => {
  storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
  e = storage.engine();
  mkdirSync(root);
  for (const n of ["a", "b", "c"]) writeFileSync(join(root, `${n}.ts`), `export function ${n}File() { return 1; }\n`);
  process.env.MEMRAIN_CODE_PATHS = root;
  registerCodeSweepHandler(storage, { sweep: sweepCodeRoots, enabled: true, onDone: (r) => done.push(r) });
});

afterAll(async () => {
  if (saved === undefined) delete process.env.MEMRAIN_CODE_PATHS;
  else process.env.MEMRAIN_CODE_PATHS = saved;
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  done = [];
  await e.query("DELETE FROM documents WHERE source_path LIKE $1", [`${root}%`]);
});

const run = (payload: Record<string, unknown> = {}, signal?: AbortSignal) =>
  getHandler("code_sweep")!(payload, { job: {} as JobRow, ...(signal ? { signal } : {}) });
const stored = async () =>
  (await e.query<{ p: string }>("SELECT source_path AS p FROM documents WHERE frontmatter->>'kind' = 'code' ORDER BY 1")).rows.map((r) => r.p);

describe("the code_sweep job", () => {
  it("waits without reading while another sweep runs or the upkeep cycle does", async () => {
    for (const id of [CODE_SWEEP_LOCK_ID, CYCLE_LOCK_ID]) {
      const lock = await tryAcquireDbLock(e, id, 5);
      try {
        const err = await run().then(() => null, (x: unknown) => x);
        expect(err).toBeInstanceOf(DeferJobError);
        expect((err as DeferJobError).until.getTime()).toBeGreaterThan(Date.now() + 60_000);
      } finally {
        await lock!.release();
      }
    }
    expect(await stored()).toEqual([]);
    expect(done).toEqual([]);
  });

  it("goes on with the files that are left, and retires none of them", async () => {
    let asked = 0;
    const first = await sweepCodeRoots(storage, { paths: [root], prune: true, pause: async () => ++asked > 1 });
    expect(first).toMatchObject({ interrupted: true, partial: true, reindexed: 1 });
    expect(await stored()).toHaveLength(1);
    await run();
    expect(await stored()).toHaveLength(3);
    expect(done[0]).toMatchObject({ reindexed: 2, skipped: 1 });
  });

  it("stops when the worker goes away, so the row is handed back", async () => {
    const gone = new AbortController();
    gone.abort(new Error("worker is stopping"));
    await expect(run({}, gone.signal)).rejects.toThrow("worker is stopping");
    expect(await stored()).toEqual([]);
  });

  it("waits and comes back when a folder could not be read", async () => {
    process.env.MEMRAIN_CODE_PATHS = `${root},${join(dir, "not-mounted")}`;
    try {
      const err = await run().then(() => null, (x: unknown) => x);
      expect(err).toBeInstanceOf(DeferJobError);
      expect(done[0]).toMatchObject({ reindexed: 3, unread: [{ root: join(dir, "not-mounted") }] });
    } finally {
      process.env.MEMRAIN_CODE_PATHS = root;
    }
  });

  // Value: protects=text read before a pause never lands over what the next sweep wrote; fails_when=a write is not tied to the lock.
  it("writes nothing and cleans nothing up once its lock went to another sweep", async () => {
    await sweepCodeRoots(storage, { paths: [root] });
    writeFileSync(join(root, "d.ts"), "export function dFile() { return 1; }\n");
    rmSync(join(root, "a.ts"));
    try {
      const r = await sweepCodeRoots(storage, {
        paths: [root], prune: true,
        pause: async () => {
          await e.query("UPDATE cycle_locks SET holder_pid = 1, acquired_at = now() WHERE id = $1", [CODE_SWEEP_LOCK_ID]);
          return false;
        },
      });
      expect(r).toMatchObject({ interrupted: true, partial: true, reindexed: 0, errors: [] });
      expect(await stored()).toHaveLength(3);
    } finally {
      await e.query("DELETE FROM cycle_locks WHERE id = $1", [CODE_SWEEP_LOCK_ID]);
      rmSync(join(root, "d.ts"));
      writeFileSync(join(root, "a.ts"), "export function aFile() { return 1; }\n");
    }
  });

  // Value: protects=the spending limit holds for the whole sweep; fails_when=each round after a pause gets the limit again.
  it("keeps one embedding limit for the whole sweep, pauses included", async () => {
    const sent: string[] = [];
    const embedFn = async (text: string) => {
      sent.push(text);
      return deterministicEmbed(text);
    };
    const probe = new EmbedSpendCap(1);
    process.env.MEMRAIN_CODE_EMBED_MAX_USD = "1";
    try {
      await sweepCodeRoots(storage, { paths: [root], embedFn, maxFiles: 1 });
      expect(sent).toHaveLength(1);
      probe.tryReserve(DEFAULT_MODEL_ID, sent[0]!);
      await e.query("DELETE FROM documents WHERE source_path LIKE $1", [`${root}%`]);
      sent.length = 0;
      process.env.MEMRAIN_CODE_EMBED_MAX_USD = String(probe.reservedUsd * 1.5);
      const row = { progress: null as Record<string, unknown> | null };
      const round = (pauseAfter: number) => {
        let asked = 0;
        registerCodeSweepHandler(storage, {
          enabled: true,
          options: { embedFn },
          sweep: (s, o) => sweepCodeRoots(s, { ...o, pause: async () => ++asked > pauseAfter }),
        });
        return getHandler("code_sweep")!({}, { job: row as unknown as JobRow, updateProgress: async (p) => { row.progress = p; return true; } });
      };
      await expect(round(1)).rejects.toBeInstanceOf(DeferJobError);
      expect(sent).toHaveLength(1);
      await round(99);
      expect(await stored()).toHaveLength(3);
      expect(sent).toHaveLength(1);
    } finally {
      delete process.env.MEMRAIN_CODE_EMBED_MAX_USD;
      registerCodeSweepHandler(storage, { sweep: sweepCodeRoots, enabled: true, onDone: (r) => done.push(r) });
    }
  });

  it("without a worker, comes back by itself after another sweep or a folder it could not read", async () => {
    const answers: (() => SweepCodeResult)[] = [
      () => { throw new CodeSweepBusyError(); },
      () => ({ scanned: 0, unread: [{ root, why: "it does not exist" }] }) as unknown as SweepCodeResult,
      () => ({ scanned: 3 }) as unknown as SweepCodeResult,
    ];
    let calls = 0;
    const spent: number[] = [];
    await new Promise<void>((resolve) => {
      void sweepWithoutWorker(storage, {
        sweep: async (_s, o) => {
          spent.push(o.reserved!.usd);
          await o.reserved!.save(o.reserved!.usd + 1);
          return answers[calls++]!();
        },
        onDone: (r) => { if (r.scanned === 3) resolve(); },
        waitMs: 1,
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(3);
    expect(spent).toEqual([0, 1, 2]);
  });

  it("never reads a directory named in the payload", async () => {
    const other = join(dir, "other");
    mkdirSync(other);
    writeFileSync(join(other, "secret.ts"), "export const other = 1;\n");
    await run({ paths: [other] });
    expect((await stored()).every((p) => p.startsWith(root))).toBe(true);
  });
});
