/**
 * PGLite engine adapter tests — exercise the Engine surface directly.
 *
 * Postgres adapter has the same shape; once ships RDS the same
 * tests can be re-run via tests/engine_postgres.test.ts gated on a live
 * connection URL.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseOperationError } from "../src/core/database-error.ts";
import { embeddingCast } from "../src/core/embedding-column.ts";
import { PGliteEngine } from "../src/core/engine/pglite.ts";

let tmp: string;
let engine: PGliteEngine;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-engine-pglite-"));
  engine = new PGliteEngine({ dbPath: join(tmp, "db") });
  await engine.ready();
});

afterEach(async () => {
  await engine.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("PGliteEngine", () => {
  it("exposes kind=pglite", () => {
    expect(engine.kind).toBe("pglite");
  });

  it("query returns { rows } shape", async () => {
    const r = await engine.query<{ x: number }>("SELECT 1::int AS x");
    expect(r.rows).toEqual([{ x: 1 }]);
  });

  it("query supports $1 parameter binding", async () => {
    const r = await engine.query<{ y: number }>(
      "SELECT ($1::int + 1)::int AS y",
      [41],
    );
    expect(r.rows[0]?.y).toBe(42);
  });

  it("exec runs multi-statement DDL", async () => {
    await engine.exec(`
      CREATE TABLE t (a INT, b TEXT);
      INSERT INTO t VALUES (1, 'one');
      INSERT INTO t VALUES (2, 'two');
    `);
    const r = await engine.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM t",
    );
    expect(r.rows[0]?.c).toBe(2);
  });

  it("supports BEGIN / COMMIT / ROLLBACK via exec", async () => {
    await engine.exec("CREATE TABLE tx (n INT);");
    await engine.exec("BEGIN; INSERT INTO tx VALUES (1); COMMIT;");
    await engine.exec("BEGIN; INSERT INTO tx VALUES (2); ROLLBACK;");
    const r = await engine.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM tx",
    );
    expect(r.rows[0]?.c).toBe(1);
  });

  it("loads pgvector — vector(1024) type works", async () => {
    await engine.exec(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE v (id INT, e vector(1024));
    `);
    const vec = JSON.stringify(new Array(1024).fill(0.5));
    await engine.query("INSERT INTO v (id, e) VALUES ($1, $2::vector)", [
      1,
      vec,
    ]);
    const r = await engine.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM v",
    );
    expect(r.rows[0]?.c).toBe(1);
  });
});

describe("a transaction on the one connection", () => {
  const rows = async () => (await engine.query<{ n: number }>("SELECT n FROM held ORDER BY n")).rows.map((r) => r.n);
  const undo = new Error("undo");

  /** Work that starts outside any transaction, once `go` is called. */
  function later<T>(work: () => Promise<T>): { go: () => void; done: Promise<T> } {
    let go!: () => void;
    const done = new Promise<void>((r) => { go = r; }).then(work);
    done.catch(() => {});
    return { go, done };
  }

  beforeEach(async () => {
    await engine.exec("CREATE TABLE held (n int)");
  });

  it("keeps a statement from elsewhere out: it sees no uncommitted row, and a rollback does not undo it", async () => {
    const read = later(rows);
    const write = later(() => engine.query("INSERT INTO held VALUES (2)"));
    const script = later(() => engine.exec("INSERT INTO held VALUES (3)"));
    await expect(engine.transaction(async (tx) => {
      await tx.query("INSERT INTO held VALUES (1)");
      for (const w of [read, write, script]) w.go();
      await Bun.sleep(50);
      expect((await tx.query("SELECT n FROM held")).rows).toEqual([{ n: 1 }]);
      throw undo;
    })).rejects.toBe(undo);
    expect(await read.done).toEqual([]);
    await write.done;
    await script.done;
    expect(await rows()).toEqual([2, 3]);
  });

  it("takes in what its own callback sends to the engine, nested transactions included", async () => {
    await expect(engine.transaction(async () => {
      await engine.query("INSERT INTO held VALUES (1)");
      await engine.exec("INSERT INTO held VALUES (2)");
      await engine.transaction((inner) => inner.query("INSERT INTO held VALUES (3)"));
      expect(await rows()).toEqual([1, 2, 3]);
      throw undo;
    })).rejects.toBe(undo);
    expect(await rows()).toEqual([]);
  });

  it("serves statements, scripts and transactions in the order they came", async () => {
    const seen: string[] = [];
    await Promise.all([
      engine.transaction(async (tx) => { await tx.query("SELECT 1"); await Bun.sleep(20); seen.push("a"); }),
      engine.query("SELECT 1").then(() => seen.push("b")),
      engine.transaction(async () => { await Bun.sleep(20); seen.push("c"); }),
      engine.exec("SELECT 1").then(() => seen.push("d")),
    ]);
    expect(seen).toEqual(["a", "b", "c", "d"]);
  });
});

describe("a transaction that waits for work it holds up", () => {
  let strict: PGliteEngine;

  beforeEach(async () => {
    strict = new PGliteEngine({ dbPath: join(tmp, "strict"), stuckAfterMs: 300 });
    await strict.ready();
    await strict.exec("CREATE TABLE held (n int)");
  });
  afterEach(() => strict.close());

  for (const [what, work] of [
    ["statement", () => strict.query("INSERT INTO held VALUES (9)")],
    ["transaction", () => strict.transaction((tx) => tx.query("INSERT INTO held VALUES (9)"))],
  ] as const) {
    it(`ends with an error that can be tried again, and the ${what} is not run`, async () => {
      let go!: () => void;
      const outside = new Promise<void>((r) => { go = r; }).then(work);
      outside.catch(() => {});
      const e = await strict.transaction(async (tx) => {
        await tx.query("INSERT INTO held VALUES (1)");
        go();
        await outside;
      }).then(() => null, (err: unknown) => err as Error & { code?: string });
      expect(e?.message).toMatch(/waited .* open transaction/);
      expect(databaseOperationError(e)?.toEnvelope(true)).toMatchObject({ error: "db_busy", retryable: true });
      expect((await strict.query("SELECT n FROM held")).rows).toEqual([]);
      await strict.transaction((tx) => tx.query("INSERT INTO held VALUES (2)"));
      expect((await strict.query("SELECT n FROM held")).rows).toEqual([{ n: 2 }]);
    });
  }

  it("does not count a long one that keeps working", async () => {
    let go!: () => void;
    const outside = new Promise<void>((r) => { go = r; }).then(() => strict.query("SELECT n FROM held"));
    outside.catch(() => {});
    await strict.transaction(async (tx) => {
      go();
      for (let n = 1; n <= 8; n++) {
        await tx.query("INSERT INTO held VALUES ($1)", [n]);
        await Bun.sleep(100);
      }
    });
    expect((await outside).rows).toHaveLength(8);
  });

  it("reads the vector column itself when another caller's read of it waits", async () => {
    await strict.exec("CREATE EXTENSION IF NOT EXISTS vector; CREATE TABLE IF NOT EXISTS embeddings (vector halfvec(4))");
    let go!: () => void;
    const outside = new Promise<void>((r) => { go = r; }).then(() => embeddingCast(strict));
    await strict.transaction(async () => {
      go();
      await Bun.sleep(20);
      expect(await embeddingCast(strict)).toBe("::halfvec");
    });
    expect(await outside).toBe("::halfvec");
  });
});
