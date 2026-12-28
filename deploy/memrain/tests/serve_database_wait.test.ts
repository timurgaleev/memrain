/**
 * serve while its database is away: it listens first and says so, waits for
 * the database, and serves once the whole start is through. Driven through the
 * real command. The database is a PGLite behind a small TCP gateway, so it can
 * be absent, late, or refuse the start.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Engine } from "../src/core/engine/interface.ts";
import { waitForDatabase } from "../src/commands/serve.ts";
import { waitFor } from "./helpers/wait-for.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const port = () => 20_000 + Math.floor(Math.random() * 20_000);
const dbError = (code: string) => Object.assign(new Error(`driver says ${code}`), { code });

function flakyEngine(errors: string[], kind = "postgres"): { engine: Engine; tries: () => number } {
  let n = 0;
  return {
    tries: () => n,
    engine: { kind, ready: async () => { const code = errors[n++]; if (code) throw dbError(code); } } as unknown as Engine,
  };
}

describe("waitForDatabase", () => {
  it("goes on trying while nothing answers, with growing pauses", async () => {
    const f = flakyEngine(["ECONNREFUSED", "ENOTFOUND", "57P03", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "ECONNRESET"]);
    const slept: number[] = [];
    await waitForDatabase(f.engine, async (ms) => { slept.push(ms); });
    expect(slept).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
  });

  it("ends at once on a refusal, and on an embedded database that will not open", async () => {
    const wrongPassword = flakyEngine(["28P01"]);
    await expect(waitForDatabase(wrongPassword.engine, async () => {})).rejects.toThrow("28P01");
    const embedded = flakyEngine(["ECONNRESET"], "pglite");
    await expect(waitForDatabase(embedded.engine, async () => {})).rejects.toThrow("ECONNRESET");
    expect([wrongPassword.tries(), embedded.tries()]).toEqual([1, 1]);
  });
});

/** One Postgres connection at a time over TCP, answered by a PGLite. */
async function pgliteGateway(at: number, extensions: Record<string, unknown>): Promise<void> {
  const db = new PGlite({ extensions: extensions as never });
  await db.waitReady;
  const listener = Bun.listen<{ buf: Buffer; started: boolean; work: Promise<void> }>({
    hostname: "127.0.0.1",
    port: at,
    socket: {
      open(s) { s.data = { buf: Buffer.alloc(0), started: false, work: Promise.resolve() }; },
      data(s, chunk) {
        s.data.buf = Buffer.concat([s.data.buf, chunk]);
        for (;;) {
          const head = s.data.started ? 1 : 0;
          if (s.data.buf.length < head + 4) return;
          const len = head + s.data.buf.readInt32BE(head);
          if (s.data.buf.length < len) return;
          const message = Uint8Array.from(s.data.buf.subarray(0, len));
          s.data.buf = s.data.buf.subarray(len);
          if (!s.data.started) {
            // AuthenticationOk and ReadyForQuery: a PGLite session is open already.
            s.data.started = true;
            s.write(Uint8Array.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
            continue;
          }
          s.data.work = s.data.work.then(async () => {
            if (message[0] === 0x58) { s.end(); return; }
            let out: Uint8Array = await db.execProtocolRaw(message);
            // PGLite ends every answer with ReadyForQuery; the driver expects it after Query and Sync only.
            if (message[0] !== 0x51 && message[0] !== 0x53 && out.at(-6) === 0x5a) out = out.subarray(0, -6);
            while (out.length > 0) {
              const sent = s.write(out);
              out = out.subarray(Math.max(sent, 0));
              if (out.length > 0) await Bun.sleep(1);
            }
          });
        }
      },
    },
  });
  cleanups.push(async () => { listener.stop(true); await db.close(); });
}

function startServe(dbPort: number) {
  const dir = mkdtempSync(join(tmpdir(), "memrain-db-wait-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    database: { type: "postgres" },
    embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" },
    storage: {},
  }));
  const dbUrl = new URL(`postgres://127.0.0.1:${dbPort}/postgres?sslmode=disable`);
  dbUrl.username = "postgres";
  dbUrl.password = "secretpw"; // made up; no answer may show it
  const httpPort = port();
  const proc = Bun.spawn(["bun", CLI, "serve", "--http", "--port", String(httpPort)], {
    env: {
      PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: process.env.TMPDIR ?? tmpdir(),
      MEMRAIN_CONFIG_PATH: join(dir, "config.json"),
      MEMRAIN_POSTGRES_URL: dbUrl.href,
      MEMRAIN_PG_POOL_MAX: "1",
      MEMRAIN_JOBS_WORKER: "0",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text();
  cleanups.push(async () => { proc.kill("SIGKILL"); await proc.exited; rmSync(dir, { recursive: true, force: true }); });
  const get = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${httpPort}${path}`, init).catch(() => null);
  const health = async () => {
    const r = await get("/health");
    return r ? { status: r.status, ...((await r.json()) as { ok: boolean; error?: string }) } : null;
  };
  return { proc, stderr, get, health };
}

describe("serve without its database", () => {
  it("answers 503 with the reason everywhere, says nothing of the database, and stops at once on SIGTERM", async () => {
    const s = startServe(port());
    await waitFor(async () => (await s.health()) !== null, { timeoutMs: 30_000 });
    expect(await s.health()).toEqual({ status: 503, ok: false, error: "db_unavailable" });
    for (const [path, init] of [["/mcp", { method: "POST", body: "{}" }], ["/admin", {}], ["/token", { method: "POST" }]] as const) {
      const r = (await s.get(path, init))!;
      expect([path, r.status, r.headers.get("retry-after"), await r.json()]).toEqual([path, 503, "5", { ok: false, error: "db_unavailable" }]);
    }
    s.proc.kill("SIGTERM");
    const t0 = Date.now();
    expect(await s.proc.exited).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const log = await s.stderr;
    expect(log).toContain("no database answers");
    expect(log).not.toContain("secretpw");
  }, 60_000);

  it("serves once a late database answers, and only when the whole start is through", async () => {
    const dbPort = port();
    const s = startServe(dbPort);
    await waitFor(async () => (await s.health())?.error === "db_unavailable", { timeoutMs: 30_000 });
    await pgliteGateway(dbPort, { vector, pg_trgm });
    const seen = new Set<string>();
    await waitFor(async () => {
      const h = await s.health();
      if (h?.error) seen.add(h.error);
      return h?.status === 200;
    }, { timeoutMs: 120_000 });
    expect([...seen].filter((e) => e !== "db_unavailable")).toEqual(["starting"]);
    expect((await s.get("/admin"))?.status).not.toBe(503);
  }, 180_000);

  it("ends when a late database cannot be migrated", async () => {
    const dbPort = port();
    const s = startServe(dbPort);
    await waitFor(async () => (await s.health()) !== null, { timeoutMs: 30_000 });
    // No pgvector in this one: the first migration fails.
    await pgliteGateway(dbPort, {});
    expect(await s.proc.exited).not.toBe(0);
  }, 120_000);
});
