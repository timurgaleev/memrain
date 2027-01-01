/**
 * Readiness signal on empty code lookups: an empty `code_def` has to say
 * whether the symbol is missing, the graph was never built, the files hold no
 * symbols, or the boot sweep is still running — counted over the caller's
 * sources only. Offline (PGLite, no Bedrock).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { indexCodeDocument } from "../src/core/indexer-code.ts";
import { _resetParsersForTests } from "../src/core/chunkers/parsers.ts";
import { codeCallees, codeCallers, codeDefs, codeIndexReadiness, codeRefs } from "../src/core/code-graph.ts";
import { CODE_SWEEP_LOCK_ID, CodeSweepBusyError, sweepCodeRoots } from "../src/core/sweep-code.ts";
import { tryAcquireDbLock } from "../src/core/db-lock.ts";
import { queueCodeSweep } from "../src/core/code-sweep-job.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { runRecursiveWalk } from "../src/core/code-walk.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

setDefaultTimeout(60000);

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-code-readiness-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  _resetParsersForTests();
});

const JOB = "code_sweep";
let savedPaths: string | undefined;
beforeEach(() => {
  savedPaths = process.env.MEMRAIN_CODE_PATHS;
  delete process.env.MEMRAIN_CODE_PATHS;
});
afterEach(async () => {
  if (savedPaths === undefined) delete process.env.MEMRAIN_CODE_PATHS;
  else process.env.MEMRAIN_CODE_PATHS = savedPaths;
  await engine.query("DELETE FROM jobs WHERE kind = 'code_sweep'");
});

const job = async () =>
  (await engine.query<{ status: string; next_attempt_at: Date; payload: unknown }>(
    "SELECT status, next_attempt_at, payload FROM jobs WHERE id = $1", [JOB])).rows[0];

/** Run `fn` while another sweep holds the lock. */
async function whileSweeping(fn: () => Promise<void>): Promise<void> {
  const lock = await tryAcquireDbLock(engine, CODE_SWEEP_LOCK_ID, 5);
  expect(lock).not.toBeNull();
  try {
    await fn();
  } finally {
    await lock!.release();
  }
}

describe("codeIndexReadiness", () => {
  it("reports not_built on an empty brain, on every empty lookup", async () => {
    expect(await codeIndexReadiness(engine)).toMatchObject({ state: "not_built", ready: false, code_documents: 0, symbols: 0 });
    const def = await codeDefs(engine, "anything");
    expect(def.readiness?.state).toBe("not_built");
    expect((await codeRefs(engine, "anything")).readiness?.state).toBe("not_built");
    expect((await codeCallers(engine, "anything")).readiness?.state).toBe("not_built");
    const callees = await codeCallees(engine, "/nowhere.ts:3");
    expect(callees.resolved_symbol).toBeNull();
    expect(callees.readiness?.state).toBe("not_built");
  });

  it("reports indexing while a sweep runs, whatever the counts say", async () => {
    await whileSweeping(async () => {
      expect((await codeDefs(engine, "anything")).readiness).toMatchObject({ state: "indexing", ready: false });
    });
    expect((await codeIndexReadiness(engine)).state).toBe("not_built");
  });

  it("never runs a second sweep beside the first", async () => {
    await whileSweeping(async () => {
      await expect(sweepCodeRoots(storage, { paths: [tmp] })).rejects.toBeInstanceOf(CodeSweepBusyError);
    });
    // The lock is given back, also by a sweep that fails.
    await expect(sweepCodeRoots(storage, { paths: null as unknown as string[] })).rejects.toThrow();
    const root = join(tmp, "empty");
    mkdirSync(root);
    expect((await sweepCodeRoots(storage, { paths: [root] })).scanned).toBe(0);
  });

  it("says what to do next in every state but ready", async () => {
    const r = await codeIndexReadiness(engine);
    expect(r.hint).toContain("memrain reindex --source code");
  });

  it("answers unknown, never ready, when the check itself fails", async () => {
    const broken = { query: async () => { throw new Error("connection lost at /srv/private"); } } as unknown as Engine;
    const r = await codeIndexReadiness(broken, ["tenant-a"]);
    expect(r).toMatchObject({ state: "unknown", ready: false });
    expect(JSON.stringify(r)).not.toContain("private");
  });

  it("gives a caller granted nothing not_built without touching the database", async () => {
    const query = mock(async () => ({ rows: [] }));
    const spy = { query } as unknown as Engine;
    expect(await codeIndexReadiness(spy, [])).toMatchObject({ state: "not_built", ready: false, code_documents: 0, symbols: 0 });
    expect(query).not.toHaveBeenCalled();
  });

  describe("with indexed code", () => {
    beforeAll(async () => {
      await registerSource(engine, { id: "tenant-a", kind: "vault", pathPrefix: "/tenant-a" });
      await registerSource(engine, { id: "tenant-b", kind: "vault", pathPrefix: "/tenant-b" });
      await registerSource(engine, { id: "tenant-c", kind: "vault", pathPrefix: "/tenant-c" });
      await registerSource(engine, { id: "tenant-d", kind: "vault", pathPrefix: "/tenant-d" });
      await registerSource(engine, { id: "tenant-e", kind: "vault", pathPrefix: "/tenant-e" });
      await indexCodeDocument(storage, {
        sourcePath: "/tenant-a/svc.ts",
        text: "export function alpha() { return 1; }\nexport function beta() { return alpha(); }\n",
        sourceId: "tenant-a",
      });
      await indexCodeDocument(storage, {
        sourcePath: "/tenant-c/script.py",
        text: "import os\nprint(os.getcwd())\nx = 1\n",
        sourceId: "tenant-c",
      });
      // Edges intact, mentions gone — the state a mention wipe leaves behind.
      await indexCodeDocument(storage, {
        sourcePath: "/tenant-d/walk.ts",
        text: "export function gamma() { return 1; }\nexport function delta() { return gamma(); }\n",
        sourceId: "tenant-d",
      });
      await engine.query(
        `DELETE FROM entity_mentions em USING chunks c, documents d
          WHERE em.chunk_id = c.id AND c.document_id = d.id AND d.source_id = 'tenant-d'`,
      );
      await indexCodeDocument(storage, {
        sourcePath: "/tenant-e/gone.ts",
        text: "export function epsilon() { return 1; }\n",
        sourceId: "tenant-e",
      });
      await engine.query("UPDATE documents SET deleted_at = now() WHERE source_id = 'tenant-e'");
    });

    it("counts the edge graph for the walk tools, the mention graph for the lookups", async () => {
      const walk = await runRecursiveWalk(engine, "zzNoSuchSymbol", {
        direction: "callers",
        exact: true,
        sourceIds: ["tenant-d"],
      });
      expect(walk.result).toBe("ok");
      const readiness = walk.result === "ok" ? walk.readiness : undefined;
      expect(readiness?.state).toBe("ready");
      expect(readiness?.symbols).toBeGreaterThan(0);
      expect((await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-d"])).readiness?.state)
        .toBe("no_symbols");
    });

    it("counts module definitions as well as references in top-level scripts", async () => {
      // tenant-c holds an import and its enclosing module definition.
      expect((await codeRefs(engine, "zzNoSuchSymbol", undefined, ["tenant-c"])).readiness?.state)
        .toBe("ready");
      expect((await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-c"])).readiness?.state)
        .toBe("ready");
      expect((await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-c"])).readiness?.symbols).toBe(1);
    });

    it("ignores soft-deleted documents in both the lookup and the readiness", async () => {
      const r = await codeDefs(engine, "epsilon", undefined, ["tenant-e"]);
      expect(r.count).toBe(0);
      expect(r.readiness).toMatchObject({ state: "not_built", code_documents: 0, symbols: 0 });
      expect(await codeIndexReadiness(engine, ["tenant-e"], "edges"))
        .toMatchObject({ state: "not_built", code_documents: 0, symbols: 0 });
    });

    it("reports indexing only to callers whose sources the sweep walks", async () => {
      process.env.MEMRAIN_CODE_PATHS = "/tenant-a/";
      await whileSweeping(async () => {
        expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("indexing");
        expect((await codeIndexReadiness(engine, ["tenant-b", "tenant-a"])).state).toBe("indexing");
        expect((await codeIndexReadiness(engine, ["tenant-c"])).state).toBe("ready");
        expect((await codeIndexReadiness(engine)).state).toBe("indexing");
      });
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("ready");
    });

    it("keeps saying indexing across a restart, until the queued sweep is done", async () => {
      process.env.MEMRAIN_CODE_PATHS = "/tenant-a/";
      await queueCodeSweep(engine);
      const queued = await job();
      expect(queued?.status).toBe("pending");
      expect(new Date(queued!.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
      // No path in the row: a reader of the queue learns no root from it.
      expect(JSON.stringify(queued?.payload)).toBe("{}");
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("indexing");
      expect((await codeIndexReadiness(engine, ["tenant-c"])).state).toBe("ready");

      const q = new Queue(engine);
      const claimed = await q.claim({ kinds: [JOB], now: new Date(Date.now() + 3_600_000) });
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("indexing");
      // The process dies or stops: the row goes back, and the next start keeps it at one.
      await q.releaseForShutdown(JOB, claimed!.claimGeneration);
      await queueCodeSweep(engine);
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("indexing");
      const again = await q.claim({ kinds: [JOB], now: new Date(Date.now() + 3_600_000) });
      await q.complete(JOB, again!.claimGeneration, {});
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("ready");
      // The next start reads the files again.
      await queueCodeSweep(engine);
      expect((await job())?.status).toBe("pending");
    });

    it("does not call an index ready whose last sweep did not finish", async () => {
      const root = join(tmp, "roots");
      const own = join(tmp, "own");
      for (const d of [root, own]) {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "one.ts"), "export const one = 1;\n");
      }
      process.env.MEMRAIN_CODE_PATHS = `${own},${root}`;
      await engine.query("UPDATE sources SET path_prefix = $1 WHERE id = 'tenant-a'", [`${own}/`]);
      await queueCodeSweep(engine);
      await engine.query("UPDATE jobs SET status = 'failed', finished_at = now() WHERE id = $1", [JOB]);
      expect(await codeIndexReadiness(engine, ["tenant-a"])).toMatchObject({ state: "unknown", ready: false });
      expect((await codeIndexReadiness(engine, ["tenant-c"])).state).toBe("ready");
      // A sweep of part of the roots proves nothing about the rest; one of all of them does.
      await sweepCodeRoots(storage, { paths: [root], prune: false });
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("unknown");
      await sweepCodeRoots(storage, { paths: [own, root], prune: false });
      expect((await codeIndexReadiness(engine, ["tenant-a"])).state).toBe("ready");
      await engine.query("UPDATE sources SET path_prefix = '/tenant-a/' WHERE id = 'tenant-a'");
      for (const d of [root, own]) await engine.query("DELETE FROM documents WHERE source_path LIKE $1", [`${d}%`]);
    });

    // Value: protects=an answer over files nobody read is never called complete, and the person who can mend it learns which folder;
    // fails_when=a sweep counts a missing, emptied or unreadable folder as read.
    it("trusts the index only after a sweep that read every folder, and names the one it could not", async () => {
      const [here, gone] = [join(tmp, "here"), join(tmp, "gone")];
      mkdirSync(here);
      writeFileSync(join(here, "two.ts"), "export function two() { return 2; }\n");
      process.env.MEMRAIN_CODE_PATHS = `${here},${gone}`;
      await registerSource(engine, { id: "in-gone", kind: "vault", pathPrefix: `${gone}/` });
      await indexCodeDocument(storage, { sourcePath: `${gone}/old.ts`, text: "export function oldOne() { return 1; }\n", sourceId: "in-gone" });
      await queueCodeSweep(engine);
      await engine.query("UPDATE jobs SET updated_at = now() - interval '1 minute' WHERE id = $1", [JOB]);
      const sweep = () => sweepCodeRoots(storage, { paths: [here, gone], prune: false });
      const state = async (ids?: string[]) => codeIndexReadiness(engine, ids);

      expect((await sweep()).unread).toMatchObject([{ root: gone }]);
      expect((await job())?.status).toBe("pending");
      const operator = await state();
      expect(operator).toMatchObject({ state: "unknown", ready: false });
      expect(operator.hint).toContain(gone);
      const member = await state(["in-gone"]);
      expect(member).toMatchObject({ state: "unknown", ready: false });
      expect(JSON.stringify(member)).not.toContain(tmp);
      await engine.query("DELETE FROM jobs WHERE id = $1", [JOB]);
      expect((await state(["tenant-a"])).state).toBe("ready");

      // The mount came back empty: its documents are still of files nobody can see.
      mkdirSync(gone);
      expect((await sweep()).unread).toMatchObject([{ root: gone }]);
      expect((await state()).state).toBe("unknown");
      writeFileSync(join(gone, "old.ts"), "export function oldOne() { return 1; }\n");
      if (process.getuid?.() !== 0) {
        mkdirSync(join(gone, "locked"), { mode: 0o000 });
        expect((await sweep()).unread).toMatchObject([{ root: gone }]);
        expect((await state()).state).toBe("unknown");
        chmodSync(join(gone, "locked"), 0o755);
      }
      expect((await sweep()).unread).toBeUndefined();
      expect((await state()).state).toBe("ready");
      expect((await state(["in-gone"])).state).toBe("ready");
      // A folder added to the settings later was never read.
      process.env.MEMRAIN_CODE_PATHS = `${here},${gone},${join(tmp, "later")}`;
      expect((await state()).hint).toContain("later");
      await engine.query("DELETE FROM documents WHERE source_path LIKE $1 OR source_id = 'in-gone'", [`${here}%`]);
    });

    it("does not wait for ever for a worker that died, and lets a whole sweep take its work over", async () => {
      const own = join(tmp, "own");
      process.env.MEMRAIN_CODE_PATHS = own;
      await queueCodeSweep(engine);
      await engine.query("UPDATE jobs SET status = 'running', claim_generation = 4, lock_until = now() - interval '1 minute' WHERE id = $1", [JOB]);
      expect((await codeIndexReadiness(engine)).state).toBe("unknown");
      await sweepCodeRoots(storage, { paths: [own], prune: false });
      expect((await codeIndexReadiness(engine)).state).toBe("ready");
      expect((await job())?.status).toBe("succeeded");
      // The dead worker's claim is over, should it come back.
      expect(await new Queue(engine).complete(JOB, 4, {})).toBeFalsy();
      await engine.query("DELETE FROM documents WHERE source_path LIKE $1", [`${own}%`]);
    });

    it("starts do not put a waiting sweep off, and one that runs again waits its minutes with a fresh allowance", async () => {
      const t0 = Date.now();
      const due = async () => new Date((await job())!.next_attempt_at).getTime();
      await queueCodeSweep(engine, t0);
      const first = await due();
      await queueCodeSweep(engine, t0 + 120_000);
      expect(await due()).toBe(first);
      await engine.query("UPDATE jobs SET status = 'succeeded', progress = '{\"embed_usd\": 1}' WHERE id = $1", [JOB]);
      const at = new Date(t0 + 3_600_000);
      const { job: revived } = await new Queue(engine).enqueueOrRevive({ kind: JOB, id: JOB, runAt: at }, { succeeded: true });
      expect(revived.nextAttemptAt.getTime()).toBe(at.getTime());
      expect(revived.progress).toBeNull();
    });

    it("says so when no code of the language asked for is indexed", async () => {
      const js = await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-a"], "javascript");
      expect(js.readiness).toMatchObject({ state: "no_symbols", ready: false, code_documents: 0, symbols: 0 });
      expect(js.readiness?.hint).toContain("language");
      expect((await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-a"], "typescript")).readiness?.state).toBe("ready");
      const walk = await runRecursiveWalk(engine, "zzNoSuchSymbol", { direction: "callers", exact: true, sourceIds: ["tenant-a"], lang: "javascript" });
      expect(walk).toMatchObject({ readiness: { state: "no_symbols", ready: false } });
      expect((await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-b"], "javascript")).readiness?.state).toBe("not_built");
    });

    it("counts no code document the caller cannot read", async () => {
      await engine.query(
        "UPDATE documents SET frontmatter = frontmatter || '{\"quarantine\":{\"reason\":\"junk\"}}'::jsonb WHERE source_id = 'tenant-a'",
      );
      try {
        expect(await codeIndexReadiness(engine, ["tenant-a"]))
          .toMatchObject({ state: "not_built", code_documents: 0, symbols: 0 });
        expect((await codeIndexReadiness(engine, ["tenant-a"], "edges")).symbols).toBe(0);
      } finally {
        await engine.query("UPDATE documents SET frontmatter = frontmatter - 'quarantine' WHERE source_id = 'tenant-a'");
      }
    });

    it("tells a walk that some calls are not tied to their definitions yet", async () => {
      expect((await codeIndexReadiness(engine, ["tenant-a"], "edges"))).toMatchObject({ state: "ready", ready: true, pending_edges: true });
      await engine.query("UPDATE chunks SET edges_backfilled_at = now() WHERE document_id IN (SELECT id FROM documents WHERE source_id = 'tenant-a')");
      const done = await codeIndexReadiness(engine, ["tenant-a"], "edges");
      expect(done.pending_edges).toBe(false);
      expect(done.hint).toBeUndefined();
      // Waiting edges hide no caller: a walk matches them by name.
      await engine.query("UPDATE chunks SET edges_backfilled_at = NULL WHERE document_id IN (SELECT id FROM documents WHERE source_id = 'tenant-a')");
      const walk = await runRecursiveWalk(engine, "alpha", { direction: "callers", sourceIds: ["tenant-a"] });
      expect(JSON.stringify(walk)).toContain("beta");
    });

    it("reports ready when the index is built and the symbol really is absent", async () => {
      const r = await codeDefs(engine, "zzNoSuchSymbol", undefined, ["tenant-a"]);
      expect(r.count).toBe(0);
      expect(r.readiness?.state).toBe("ready");
      expect(r.readiness?.code_documents).toBe(1);
      expect(r.readiness?.symbols).toBeGreaterThanOrEqual(2);
    });

    it("reports no_symbols when the indexed document has no definition mentions", async () => {
      const r = await codeDefs(engine, "alpha", undefined, ["tenant-d"]);
      expect(r.count).toBe(0);
      expect(r.readiness).toMatchObject({ state: "no_symbols", ready: false, code_documents: 1, symbols: 0 });
    });

    it("leaves a non-empty result without a readiness key", async () => {
      const r = await codeDefs(engine, "alpha");
      expect(r.count).toBeGreaterThan(0);
      expect("readiness" in r).toBe(false);
    });

    it("counts every tenant for the operator", async () => {
      const r = await codeIndexReadiness(engine);
      expect(r.state).toBe("ready");
      // a, c and d — the soft-deleted e is not counted.
      expect(r.code_documents).toBe(3);
    });

    it("keeps another tenant's code out of a grant caller's readiness", async () => {
      const res = await dispatchTool(
        storage,
        { name: "code_def", arguments: { name: "alpha" } },
        {
          authInfo: {
            token: "tok-b",
            clientId: "client-b",
            scopes: ["read"],
            sourceId: "tenant-b",
            allowedSources: ["tenant-b"],
            isPublic: false,
          },
        },
      );
      expect(res.isError).toBeFalsy();
      const text = res.content.map((c) => ("text" in c ? c.text : "")).join("");
      const body = JSON.parse(text) as { count: number; readiness: unknown };
      expect(body.count).toBe(0);
      expect(body.readiness).toMatchObject({ state: "not_built", ready: false, code_documents: 0, symbols: 0 });
      expect(text).not.toContain("tenant-a");
    });
  });
});
