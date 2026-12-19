/**
 * Diary fence over the raw-chunk search surfaces (`search` + `query`).
 *
 * A non-operator caller (public bearer OR OAuth tenant, even one scoped into the
 * diary's own source) must never receive life/diary/* page chunks — the same
 * interiority the chronicle/ontology reads keep operator-only. The operator
 * (trusted-local, authInfo === undefined) still sees everything.
 *
 * `hybridSearch` is mocked to a canned diary + normal hit so the test needs no
 * Bedrock/pgvector — it isolates the fence wiring in callSearch/callQuery.
 * `dispatchTool` is imported AFTER `mock.module` so it binds the stub, and the
 * real module is restored in afterAll (mock.module is process-global).
 */
import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import type { ToolCallResult } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import * as _searchNs from "../src/core/search/index.ts";
const _realSearchExports = { ..._searchNs };

const NORMAL_PATH = "page://chron-a/projects/roadmap";
const DIARY_PATH = "page://chron-a/life/diary/2026-07-01";
// A credential the output scan redacts for every caller but the operator.
const TOKEN = "ghp_" + "Ab12".repeat(10);
// A value that reads as a credential only where a fact assigns it to a password.
const ECHOED = "Zq9vT2pLm4Xc8RwBk7Hd";

let tmp: string;
let storage: Storage;
let dispatchTool: typeof import("../src/mcp/dispatch.ts")["dispatchTool"];
let lastOpts: Record<string, unknown> = {};

function cannedHits() {
  return [
    { chunkId: "c-normal", documentId: "d-normal", sourcePath: NORMAL_PATH, title: "Roadmap", kind: "markdown", rank: 1, content: `normal body ${TOKEN} ${ECHOED}`, score: 0.9 },
    { chunkId: "c-diary", documentId: "d-diary", sourcePath: DIARY_PATH, title: "Diary", kind: "markdown", rank: 2, content: "diary interiority", score: 0.8 },
  ];
}

beforeAll(async () => {
  mock.module("../src/core/search/index.ts", () => ({
    hybridSearch: async (_s: unknown, _q: string, opts: Record<string, unknown>) => { lastOpts = opts; return cannedHits(); },
    // queryRefine lives in a different module; callQuery's non-refine path uses
    // hybridSearch, which is what we exercise here.
  }));
  ({ dispatchTool } = await import("../src/mcp/dispatch.ts"));
  tmp = mkdtempSync(join(tmpdir(), "memrain-chronicle-fence-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterAll(async () => {
  mock.module("../src/core/search/index.ts", () => _realSearchExports);
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

function auth(sourceId: string): AuthInfo {
  return {
    token: `tok-${sourceId}`,
    clientId: `client-${sourceId}`,
    scopes: ["read", "write"],
    sourceId,
    allowedSources: [sourceId],
    isPublic: false,
  };
}

function payload(result: ToolCallResult): any {
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0]!.text);
}

const paths = (out: any): string[] => out.hits.map((h: any) => h.sourcePath);

describe("search diary fence", () => {
  it("operator search finds both the diary and normal page chunks", async () => {
    const out = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap" } }));
    expect(paths(out)).toContain(NORMAL_PATH);
    expect(paths(out)).toContain(DIARY_PATH);
  });

  it("an OAuth tenant search finds only the normal chunk (diary fenced)", async () => {
    const res = await dispatchTool(
      storage,
      { name: "search", arguments: { q: "roadmap" } },
      { authInfo: auth("chron-a") },
    );
    const out = payload(res);
    expect(paths(out)).toContain(NORMAL_PATH);
    expect(paths(out)).not.toContain(DIARY_PATH);
    expect(res.content[0]!.text).not.toContain("diary interiority");
  });
});

describe("query diary fence", () => {
  it("operator query returns both chunks", async () => {
    const out = payload(await dispatchTool(storage, { name: "query", arguments: { q: "roadmap" } }));
    expect(paths(out)).toContain(DIARY_PATH);
  });

  it("an OAuth tenant query drops the diary chunk", async () => {
    const out = payload(
      await dispatchTool(storage, { name: "query", arguments: { q: "roadmap" } }, { authInfo: auth("chron-a") }),
    );
    expect(paths(out)).toContain(NORMAL_PATH);
    expect(paths(out)).not.toContain(DIARY_PATH);
  });
});

describe("exclusions run after the fences", () => {
  it("drop only rows the caller may see, then refill to k", async () => {
    const op = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap -normal", k: 1 } }));
    expect(paths(op)).toEqual([DIARY_PATH]);
    // The search itself never drops rows for an MCP caller: that would run before the fences.
    expect(lastOpts["exclude"]).toBeUndefined();
    expect(lastOpts["k"]).toBe(3);
    // The fenced diary row never counts: excluding a word only it holds changes nothing for the tenant.
    const plain = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap", k: 1 } }, { authInfo: auth("chron-a") }));
    const probe = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap -interiority", k: 1 } }, { authInfo: auth("chron-a") }));
    expect(paths(probe)).toEqual(paths(plain));
    const none = payload(await dispatchTool(storage, { name: "query", arguments: { q: "roadmap -normal", k: 1 } }, { authInfo: auth("chron-a") }));
    expect(paths(none)).toEqual([]);
    expect(lastOpts["exclude"]).toBeUndefined();
  });

  it("counts pages per missing word for the operator only", async () => {
    const tenant = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap zzqqx" } }, { authInfo: auth("chron-a") }));
    expect(tenant.missing_from_results).toEqual(["zzqqx"]);
    expect(tenant.missing_term_pages).toBeUndefined();
    const op = payload(await dispatchTool(storage, { name: "search", arguments: { q: "roadmap zzqqx" } }));
    expect(op.missing_term_pages).toEqual({ zzqqx: 0 });
  });

  it("judges missing words in the text the caller receives, after the secret scan", async () => {
    const tenant = payload(await dispatchTool(storage, { name: "search", arguments: { q: `roadmap ${TOKEN}` } }, { authInfo: auth("chron-a") }));
    expect(JSON.stringify(tenant)).not.toContain(TOKEN);
    expect(tenant.missing_from_results).toHaveLength(1);
    const op = payload(await dispatchTool(storage, { name: "search", arguments: { q: `roadmap ${TOKEN}` } }));
    expect(op.missing_from_results).toBeUndefined();
  });

  it("judges query's missing words with the whole response's echo dictionary: a value a fact names as a password is missing from a hit too", async () => {
    const e = storage.engine();
    await registerSource(e, { id: "chron-a", kind: "mailbox", pathPrefix: "/chron-a" });
    // Stored without the write scan, as an older row would be.
    await e.query(`INSERT INTO entity_facts (entity_slug, fact, source_id, visibility) VALUES ('projects/roadmap', $1, 'chron-a', 'world')`,
      [`roadmap deploy password=${ECHOED}`]);
    try {
      const tenant = payload(await dispatchTool(storage, { name: "query", arguments: { q: `roadmap ${ECHOED}` } }, { authInfo: auth("chron-a") }));
      expect(tenant.facts.length).toBeGreaterThan(0);
      expect(JSON.stringify(tenant)).not.toContain(ECHOED);
      expect(tenant.missing_from_results).toEqual([ECHOED.toLowerCase()]);
    } finally {
      await e.query(`DELETE FROM entity_facts WHERE entity_slug = 'projects/roadmap'`);
    }
  });
});
