/**
 * The query cache's one freshness rule: a row serves while no document was
 * written since it was stored and it is younger than MEMRAIN_QUERY_CACHE_TTL.
 * A new page therefore shows up in a repeated query at once, and a repeated
 * query with no write in between is still a hit.
 *
 * Fresh PGLite Storage per test; no Bedrock. Documents go through the real
 * indexer transaction, which bumps the clock.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { Storage } from "../src/core/storage.ts";
import { QUERY_VECTOR_MAX, QUERY_VECTOR_MS } from "../src/core/search/query-vector-cache.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { currentDocumentClock } from "../src/core/generation.ts";
import { syncWikilinksForPage } from "../src/core/links.ts";
import { putPage } from "../src/core/pages.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { backfillDocumentSources, registerSource } from "../src/core/sources.ts";
import { hybridSearch } from "../src/core/search/index.ts";
import type { SearchMeta } from "../src/core/search/search-meta.ts";
import {
  cacheStats,
  getCachedQuery,
  pruneCache,
  putCachedQuery,
  queryCacheKey,
} from "../src/core/search/query-cache.ts";

let tmp: string;
let storage: Storage;

const VEC = [1, ...new Array(1023).fill(0)] as number[];

async function write(id: string, text: string): Promise<void> {
  await writeDocumentTransaction(
    storage,
    // mtimeMs marks local provenance: the source backfill classifies only rows a
    // file indexer wrote.
    { documentId: id, sourcePath: `/${id}.md`, title: id, frontmatter: {}, mtimeMs: 1 },
    [{ text, entities: [] }],
  );
}

/** One search; waits for its fire-and-forget cache write when it was a miss. */
async function search(q: string): Promise<{ ids: string[]; cache: string | undefined }> {
  let meta: SearchMeta | undefined;
  const hits = await hybridSearch(storage, q, {
    k: 5, rerank: false, intent: "factual", embedQuery: async () => VEC, onMeta: (m) => { meta = m; },
  });
  const clock = await currentDocumentClock(storage.engine());
  for (let i = 0; i < 100; i++) {
    const r = await storage.engine().query("SELECT 1 FROM query_cache WHERE query = $1 AND clock_value = $2", [q, clock]);
    if (r.rows.length > 0) break;
    await Bun.sleep(10);
  }
  return { ids: hits.map((h) => h.documentId), cache: meta?.cache };
}

async function seed(name: string): Promise<{ key: string; clock: number }> {
  const clock = await currentDocumentClock(storage.engine());
  const key = queryCacheKey(name, 5, undefined, false);
  await putCachedQuery(storage.engine(), key, name, 5, "topic", ["doc_a_c0"], clock);
  return { key, clock };
}

const serves = async (key: string): Promise<boolean> =>
  (await getCachedQuery(storage.engine(), key, await currentDocumentClock(storage.engine()))) !== null;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-cache-fresh-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await write("doc_a", "wombat burrow notes");
  await write("doc_b", "unrelated beta content");
});

afterEach(async () => {
  delete process.env["MEMRAIN_QUERY_CACHE_TTL"];
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("a repeated search", () => {
  it("is served from the cache while nothing is written", async () => {
    const first = await search("wombat burrow");
    const second = await search("wombat burrow");
    expect([first.cache, second.cache]).toEqual(["miss", "hit"]);
    expect(second.ids).toEqual(first.ids);
  });

  it("shows a page written after the first search at once", async () => {
    expect((await search("wombat burrow")).ids).toContain("doc_a");
    await write("doc_new", "wombat burrow wombat burrow");
    const again = await search("wombat burrow");
    expect(again.ids).toContain("doc_new");
    expect(again.cache).toBe("miss");
  });
});

describe("the freshness rule", () => {
  // Value: protects=backlinks rank a repeated search as they rank a new one; fails_when=a link made or removed by hand leaves the clock alone.
  it("ends with a link made or removed by hand, not with a call that changes none or a link found in text", async () => {
    for (const slug of ["notes/a", "notes/b"]) await putPage(storage, { slug, type: "note", title: slug, markdown_body: `about ${slug}` });
    const call = async (name: "link" | "unlink", type = "related_to"): Promise<boolean> => {
      const { key } = await seed("linked");
      const r = await dispatchTool(storage, { name, arguments: { source_slug: "notes/a", target_slug: "notes/b", type } });
      expect(r.isError ?? false).toBe(false);
      return serves(key);
    };
    expect(await call("link")).toBe(false);
    expect(await call("link")).toBe(true);
    expect(await call("unlink")).toBe(false);
    expect(await call("unlink")).toBe(true);

    const { key } = await seed("wikilink");
    const found = await syncWikilinksForPage(storage, "notes/a", "see [[notes/b]]");
    expect(found).toBeDefined();
    expect((await storage.engine().query("SELECT 1 FROM links WHERE target_slug = 'notes/b'")).rows.length).toBeGreaterThan(0);
    expect(await serves(key)).toBe(true);
  });

  it("ends with any document write, related or not", async () => {
    const { key } = await seed("about a");
    expect(await serves(key)).toBe(true);
    await write("doc_b", "beta content edited");
    expect(await serves(key)).toBe(false);
  });

  it("ends with a source assignment, which moves boosts and scope", async () => {
    await registerSource(storage.engine(), { id: "src_a", kind: "vault", pathPrefix: "/doc_a.md" });
    const { key } = await seed("scoped a");
    const res = await backfillDocumentSources(storage.engine(), ["/doc_a.md"]);
    expect(res.updated).toBeGreaterThan(0);
    expect(await serves(key)).toBe(false);
  });

  it("ends on the exact arm after MEMRAIN_QUERY_CACHE_TTL seconds", async () => {
    const { key } = await seed("old");
    await storage.engine().query("UPDATE query_cache SET created_at = NOW() - INTERVAL '10 seconds'");
    process.env["MEMRAIN_QUERY_CACHE_TTL"] = "60";
    expect(await serves(key)).toBe(true);
    process.env["MEMRAIN_QUERY_CACHE_TTL"] = "5";
    expect(await serves(key)).toBe(false);
  });

  it("is what stats count and prune deletes", async () => {
    const old = await seed("before the write");
    await write("doc_b", "beta edited");
    const expired = await seed("expired");
    await storage.engine().query("UPDATE query_cache SET created_at = NOW() - INTERVAL '2 hours' WHERE cache_key = $1", [expired.key]);
    const live = await seed("live");

    const clock = await currentDocumentClock(storage.engine());
    expect(await cacheStats(storage.engine(), clock)).toMatchObject({ total: 3, fresh: 1, stale: 2 });
    expect(await pruneCache(storage.engine(), clock)).toBe(2);
    expect([await serves(old.key), await serves(expired.key), await serves(live.key)]).toEqual([false, false, true]);
  });

  it("clears a snapshot the previous release left when it stores the row again", async () => {
    // That release would still serve a row by a matching snapshot after a rollback.
    const { key } = await seed("rolled back");
    await storage.engine().query(`UPDATE query_cache SET doc_generations = '{"doc_a": 0}'`);
    await seed("rolled back");
    const r = await storage.engine().query<{ doc_generations: unknown }>(
      "SELECT doc_generations FROM query_cache WHERE cache_key = $1", [key]);
    expect(r.rows[0]!.doc_generations).toEqual({});
  });
});

/**
 * Value: protects=a repeated question costs one paid embedding while its ranking is always computed fresh;
 * fails_when=the vector is embedded again after a write, or an old ranking is served with it;
 * why_new=the tests above inject an embedder, so they never reach the paid call; seam=none
 */
describe("a repeated question after a write", () => {
  let sent: string[] = [];
  let reply: () => Promise<unknown>;
  let spy: ReturnType<typeof spyOn>;
  const answer = async () => ({ body: new TextEncoder().encode(JSON.stringify({ embedding: VEC, inputTextTokenCount: 3 })) });
  beforeEach(() => {
    sent = [];
    reply = answer;
    spy = spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation((async (cmd: { input: { modelId: string; body: string } }) => {
      sent.push(`${cmd.input.modelId} ${JSON.parse(cmd.input.body).inputText}`);
      return reply();
    }) as never);
  });
  afterEach(() => { spy.mockRestore(); setSystemTime(); });

  const ask = async (q: string, embeddingModel?: string) => {
    let meta: SearchMeta | undefined;
    const hits = await hybridSearch(storage, q, {
      k: 5, rerank: false, intent: "factual", onMeta: (m) => { meta = m; }, ...(embeddingModel ? { embeddingModel } : {}),
    });
    return { ids: hits.map((h) => h.documentId), meta: meta! };
  };

  it("shows the new page and does not pay for the same vector again", async () => {
    expect((await ask("wombat tunnels")).ids).not.toContain("doc_new");
    await write("doc_new", "wombat tunnels");
    const again = await ask("wombat tunnels");
    expect(again.ids).toContain("doc_new");
    expect(again.meta).toMatchObject({ cache: "miss", vectorEnabled: true });
    expect(sent).toHaveLength(1);
  });

  it("embeds again for other text, another model, and after the age limit", async () => {
    // The stored answers would spare the later calls their vector, so each call starts without them.
    const forget = () => storage.engine().query("DELETE FROM query_cache");
    await ask("wombat diet");
    await forget();
    await ask("Wombat diet");
    await forget();
    await ask("wombat diet", "other-model");
    expect(sent).toHaveLength(3);
    await write("doc_b", "edited once");
    setSystemTime(new Date(Date.now() + QUERY_VECTOR_MS + 1000));
    await ask("wombat diet");
    expect(sent).toHaveLength(4);
  });

  it("keeps no failure", async () => {
    reply = async () => { throw new Error("bedrock down"); };
    expect((await ask("wombat cubes")).meta.vectorEnabled).toBe(false);
    const failed = sent.length;
    reply = answer;
    expect((await ask("wombat cubes")).meta.vectorEnabled).toBe(true);
    expect(sent.length).toBe(failed + 1);
  });

  it("holds a bounded number of vectors, the oldest going first", async () => {
    const { cachedQueryVector } = await import("../src/core/search/query-vector-cache.ts");
    let embeds = 0;
    const embed = async () => { embeds += 1; return VEC; };
    for (let i = 0; i <= QUERY_VECTOR_MAX; i++) await cachedQueryVector("m", `q${i}`, embed);
    await cachedQueryVector("m", `q${QUERY_VECTOR_MAX}`, embed);
    expect(embeds).toBe(QUERY_VECTOR_MAX + 1);
    await cachedQueryVector("m", "q0", embed);
    expect(embeds).toBe(QUERY_VECTOR_MAX + 2);
  });
});
