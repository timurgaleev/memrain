/**
 * Search meta — `hybridSearch` reports how a search ran through `onMeta`
 * without changing what it returns.
 *
 * Hermetic: PGLite plus the `embedQuery` seam with deterministic vectors, so
 * the healthy case runs the real vector + keyword + RRF path and the degraded
 * cases are forced by the injected embedder (no Bedrock).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { hybridSearch } from "../src/core/search/index.ts";
import {
  QueryEmbedDeadlineError,
  type SearchOptions,
} from "../src/core/search/hybrid.ts";
import {
  DEGRADED_REASONS,
  formatDegradedNotice,
  publicSearchMeta,
  spendNotice,
  type SearchMeta,
} from "../src/core/search/search-meta.ts";
import { queryRefine } from "../src/core/search/query-refine.ts";
import { applyRuntimeEnvOverlay, setRuntimeConfig, unsetRuntimeConfigKeys } from "../src/core/runtime-config.ts";
import { DailyCapRefusal, runWithSpendClient, WalletRefusal } from "../src/core/budget.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { deterministicEmbed, deterministicEmbedQuery } from "./det-embed.ts";

const CORPUS: { id: string; content: string }[] = [
  { id: "doc_zigbee", content: "home assistant zigbee pairing setup guide" },
  { id: "doc_pairing", content: "zigbee pairing troubleshooting for the coordinator stick" },
  { id: "doc_models", content: "bedrock nova model selection titan embeddings" },
];

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-search-meta-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  for (const d of CORPUS) {
    await writeDocumentTransaction(
      storage,
      {
        documentId: d.id,
        sourcePath: `/${d.id}.md`,
        title: d.id,
        frontmatter: {},
        embeddingModel: "deterministic-test",
      },
      [{ text: d.content, entities: [], embedding: deterministicEmbed(d.content) }],
    );
  }
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function searchWithMeta(
  query: string,
  opts: SearchOptions,
): Promise<{ hits: Awaited<ReturnType<typeof hybridSearch>>; meta: SearchMeta }> {
  const seen: SearchMeta[] = [];
  const hits = await hybridSearch(storage, query, {
    k: 5,
    intent: "topic",
    noExpansion: true,
    ...opts,
    onMeta: (m) => seen.push(m),
  });
  expect(seen.length).toBe(1);
  return { hits, meta: seen[0]! };
}

const failingEmbedder = async (): Promise<number[]> => {
  throw new Error("embedder boom");
};

describe("SearchMeta helpers", () => {
  it("publicSearchMeta keeps only the vector flag and corpus-independent reason codes", () => {
    const pub = publicSearchMeta({
      vectorEnabled: false,
      intent: "topic",
      mode: "conservative",
      cache: "miss",
      degraded: ["embed_timeout", "keyword_zero", "budget_truncated"],
      retrieved: 12,
      returned: 3,
    });
    expect(Object.keys(pub).sort()).toEqual(["degraded", "vectorEnabled"]);
    expect(pub).toEqual({ vectorEnabled: false, degraded: ["embed_timeout"] });
  });

  it("the vocabulary is a closed set of failure and result codes", () => {
    expect([...DEGRADED_REASONS]).toEqual([
      "embed_timeout",
      "vector_arm_failed",
      "keyword_timeout",
      "keyword_arm_failed",
      "keyword_candidates_incomplete",
      "title_arm_failed",
      "spend_limit_reached",
      "spend_off",
      "spend_request_too_large",
      "spend_stopped",
      "spend_unchecked",
      "paid_step_skipped",
      "keyword_zero",
      "expansion_failed",
      "budget_truncated",
      "rerank_skipped",
      "vector_candidates_incomplete",
    ]);
  });

  it("formatDegradedNotice separates nothing-found from degraded", () => {
    expect(formatDegradedNotice({ vectorEnabled: true, degraded: [] })).toBe("no results");
    expect(
      formatDegradedNotice({ vectorEnabled: false, degraded: ["embed_timeout", "keyword_zero"] }),
    ).toBe("no results - vector arm unavailable (embed_timeout); keyword-only search found nothing");
  });
});

describe("hybridSearch onMeta", () => {
  it("a healthy search reports no degradation and leaves the hits unchanged", async () => {
    const opts = { noCache: true, embedQuery: deterministicEmbedQuery };
    const plain = await hybridSearch(storage, "zigbee pairing setup", {
      k: 5,
      intent: "topic",
      noExpansion: true,
      ...opts,
    });
    const { hits, meta } = await searchWithMeta("zigbee pairing setup", opts);
    expect(hits.map((h) => h.chunkId)).toEqual(plain.map((h) => h.chunkId));
    // Recency decay reads the wall clock, so two runs differ past ~1e-10.
    hits.forEach((h, i) => expect(h.score).toBeCloseTo(plain[i]!.score, 8));
    expect(meta.vectorEnabled).toBe(true);
    expect(meta.degraded).toEqual([]);
    expect(meta.cache).toBe("off");
    expect(meta.intent).toBe("topic");
    expect(typeof meta.mode).toBe("string");
    expect(meta.returned).toBe(hits.length);
    expect(meta.retrieved).toBeGreaterThanOrEqual(meta.returned);
  });

  it("a throwing embedder reports vector_arm_failed and still returns keyword hits", async () => {
    const { hits, meta } = await searchWithMeta("zigbee pairing setup", {
      noCache: true,
      embedQuery: failingEmbedder,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(meta.vectorEnabled).toBe(false);
    expect(meta.degraded).toEqual(["vector_arm_failed"]);
  });

  // Value: protects=a reached limit takes the paid part of a search, not the search; fails_when=the refusal reaches the
  // reader as an error or an empty result, or another paid step is tried after it.
  it("over the brain's limit, or with a ledger that cannot be written, a search answers by words and pays for nothing more", async () => {
    let paid = 0;
      for (const [refusal, reason] of [
        [new DailyCapRefusal("brain", "exhausted", "wait"), "spend_limit_reached"],
        [new WalletRefusal("accounting", "search", "the ledger cannot be written", "retry"), "spend_unchecked"],
        [new DailyCapRefusal("brain", "the limit is zero", "raise it", false, "zero"), "spend_off"],
        [new DailyCapRefusal("brain", "one call is too large", "raise it", false, "too_large"), "spend_request_too_large"],
        [new DailyCapRefusal("brain", "no price", "price it", false, "no_price"), "spend_stopped"],
        [new WalletRefusal("paused", "search", "paused", "look"), "spend_stopped"],
      ] as const) {
        const { hits, meta } = await searchWithMeta("zigbee pairing setup", {
          noCache: true, noExpansion: false, expansion: true, rerank: true,
          embedQuery: async () => { throw refusal; },
          expandQueryFn: async () => { paid++; return []; },
        });
        expect(hits.length).toBeGreaterThan(0);
        expect(meta.vectorEnabled).toBe(false);
        expect(meta.degraded).toEqual([reason]);
        expect(publicSearchMeta(meta).degraded).toEqual([reason]);
      }
      expect(paid).toBe(0);
      // Refused after the meaning part ran: the matches stand, and only the extra step is missing.
      const late = await searchWithMeta("zigbee pairing setup", {
        noCache: true, noExpansion: false, expansion: true, rerank: true, embedQuery: deterministicEmbedQuery,
        expandQueryFn: async () => { throw new DailyCapRefusal("brain", "exhausted", "wait"); },
      });
      // A rerank that was tried would add rerank_skipped here: there is no model to reach.
      expect(late.meta).toMatchObject({ vectorEnabled: true, degraded: ["spend_limit_reached", "paid_step_skipped", "expansion_failed"] });
    const refusal = new DailyCapRefusal("brain", "exhausted", "wait");
    const over = { k: 5, noCache: true, embedQuery: async () => { throw refusal; } };
    // A measurement must not score a search it did not mean to run, and a client's own cap still refuses.
    await expect(hybridSearch(storage, "zigbee pairing", { ...over, refuseOverLimit: true })).rejects.toBe(refusal);
    const own = new OperationError("budget_exhausted", "daily budget exhausted for this client", "wait");
    await expect(hybridSearch(storage, "zigbee pairing", { ...over, embedQuery: async () => { throw own; } })).rejects.toBe(own);
  });

  // Value: protects=a refusal at the ordering step reaches whoever must stop on it, and ends the paid part for everyone else;
  // fails_when=the rerank hides a client's cap or a measurement's refusal, or the graph rerank is still sent after it.
  it("a refused rerank stops a client over its own cap and a measurement; an ordinary search keeps its matches and pays for nothing more", async () => {
    const engine = storage.engine();
    const before = process.env.MEMRAIN_GRAPH_RERANK;
    const ordered = { k: 5, noCache: true, intent: "topic", noExpansion: true, rerank: true, embedQuery: deterministicEmbedQuery } as const;
    const attempts = async () => (await engine.query<{ operation: string }>("SELECT operation FROM mcp_spend_log ORDER BY id")).rows.map((r) => r.operation);
    try {
      process.env.MEMRAIN_GRAPH_RERANK = "1";
      await engine.query("DELETE FROM mcp_spend_log");
      await expect(runWithSpendClient({ clientId: "reader", capUsd: 0 }, () => hybridSearch(storage, "zigbee pairing", ordered)))
        .rejects.toMatchObject({ code: "budget_exhausted" });
      await setRuntimeConfig(engine, "MEMRAIN_DAILY_BUDGET_USD", "0");
      await applyRuntimeEnvOverlay(engine);
      await expect(hybridSearch(storage, "zigbee pairing", { ...ordered, refuseOverLimit: true })).rejects.toMatchObject({ stop: "zero" });
      await engine.query("DELETE FROM mcp_spend_log");
      const { hits, meta } = await searchWithMeta("zigbee pairing", ordered);
      expect(hits.length).toBeGreaterThan(1);
      expect(meta).toMatchObject({ vectorEnabled: true, degraded: ["spend_off", "paid_step_skipped", "rerank_skipped"] });
      // A reader who is not the operator would learn from it that hidden pages matched too.
      expect(publicSearchMeta(meta).degraded).toEqual([]);
      expect(await attempts()).toEqual(["rerank-two-pass"]);
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_GRAPH_RERANK; else process.env.MEMRAIN_GRAPH_RERANK = before;
      await unsetRuntimeConfigKeys(engine, "MEMRAIN_DAILY_BUDGET_USD");
      await applyRuntimeEnvOverlay(engine);
      delete process.env.MEMRAIN_DAILY_BUDGET_USD;
      delete process.env.MEMEX_DAILY_BUDGET_USD;
    }
  });

  // Value: protects=one sentence per cause, and a retry offered only where it helps; fails_when=a limit of zero or a
  // request over the limit reads as a failed check, or a search that did use meaning says it found by words alone.
  it("the notice names the cause and what was skipped", () => {
    expect(spendNotice([])).toBeNull();
    expect(spendNotice(["spend_limit_reached"])).toBe("Today's limit for paid searches is reached, so only word matches are shown.");
    expect(spendNotice(["spend_off"])).toBe("Paid search is turned off, so only word matches are shown.");
    expect(spendNotice(["spend_request_too_large"])).toBe("This search costs more than the daily limit allows, so only word matches are shown.");
    expect(spendNotice(["spend_stopped"])).toBe("Paid search is stopped (the Spend page says why), so only word matches are shown.");
    expect(spendNotice(["spend_unchecked"])).toBe("Memrain could not check today's spending, so only word matches are shown. Try again in a minute.");
    expect(spendNotice(["spend_off", "paid_step_skipped", "rerank_skipped"])).toBe("Paid search is turned off, so one step of this search was skipped.");
    expect(spendNotice(["spend_unchecked", "paid_step_skipped"])).toBe("Memrain could not check today's spending, so one step of this search was skipped. Try again in a minute.");
  });

  // Value: protects=a refused step ends the paid part of a search with a second query too; fails_when=the refine search
  // sends its own request, or a ranking made from one meaning search and one word search is called word matches.
  it("a refused paid step in either half of a refined search stops the other half's", async () => {
    const run = async (refuse: (text: string) => boolean) => {
      const sent: string[] = [];
      const reasons = new Set<string>();
      const hits = await queryRefine(storage, "zigbee pairing setup", "coordinator", {
        search: {
          noCache: true, noExpansion: true, intent: "topic", rerank: false,
          onMeta: (m) => { for (const r of m.degraded) reasons.add(r); },
          embedQuery: async (text) => {
            if (refuse(text)) throw new DailyCapRefusal("brain", "exhausted", "wait");
            sent.push(text);
            return deterministicEmbedQuery(text);
          },
        },
      });
      expect(hits.length).toBeGreaterThan(0);
      return { sent, reasons: [...reasons].filter((r) => r !== "keyword_zero") };
    };
    // The refine text is short enough to fit where the first one did not.
    expect(await run((text) => text !== "coordinator")).toEqual({ sent: [], reasons: ["spend_limit_reached"] });
    expect(await run((text) => text === "coordinator")).toEqual({ sent: ["zigbee pairing setup"], reasons: ["spend_limit_reached", "paid_step_skipped"] });
  });

  it("an embedder that never settles reports embed_timeout", async () => {
    const { hits, meta } = await searchWithMeta("zigbee pairing setup", {
      noCache: true,
      embedQuery: () => new Promise<number[]>(() => {}),
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(meta.vectorEnabled).toBe(false);
    expect(meta.degraded).toContain("embed_timeout");
    expect(meta.degraded).not.toContain("vector_arm_failed");
  }, 15_000);

  it("an empty degraded result says why instead of looking like an empty brain", async () => {
    const { hits, meta } = await searchWithMeta("zzqx nonexistent phrase", {
      noCache: true,
      embedQuery: async () => {
        throw new QueryEmbedDeadlineError("query embed deadline exceeded");
      },
    });
    expect(hits).toEqual([]);
    expect(meta.degraded).toEqual(["embed_timeout", "keyword_zero"]);
    expect(meta.retrieved).toBe(0);
    expect(meta.returned).toBe(0);
  });

  it("a token budget that drops hits reports budget_truncated", async () => {
    const { meta } = await searchWithMeta("zigbee pairing", {
      noCache: true,
      embedQuery: deterministicEmbedQuery,
      tokenBudget: 1,
    });
    expect(meta.degraded).toEqual(["budget_truncated"]);
    expect(meta.returned).toBe(0);
    expect(meta.retrieved).toBeGreaterThan(0);
  });

  it("a degraded search is never cached; a healthy one is served as a cache hit", async () => {
    const q = "zigbee coordinator stick";
    const degraded = await searchWithMeta(q, { embedQuery: failingEmbedder });
    expect(degraded.meta.cache).toBe("miss");
    expect(degraded.meta.degraded).toEqual(["vector_arm_failed"]);

    const first = await searchWithMeta(q, { embedQuery: deterministicEmbedQuery });
    expect(first.meta.cache).toBe("miss");
    expect(first.meta.degraded).toEqual([]);

    // The cache write is fire-and-forget; poll until the healthy ranking lands.
    let hit: SearchMeta | undefined;
    for (let i = 0; i < 40 && !hit; i++) {
      const r = await searchWithMeta(q, { embedQuery: deterministicEmbedQuery });
      if (r.meta.cache === "hit") {
        hit = r.meta;
        expect(r.hits.map((h) => h.chunkId)).toEqual(first.hits.map((h) => h.chunkId));
      } else {
        await Bun.sleep(25);
      }
    }
    expect(hit).toBeDefined();
    expect(hit!.vectorEnabled).toBe(true);
    expect(hit!.degraded).toEqual([]);
  });

  // Value: protects=an ordering the reranker never made is not served as the reranked one;
  // fails_when=a refused or failed rerank call reports a healthy search and its order is cached.
  it("a failed rerank is reported and its fused order is never cached", async () => {
    const q = "zigbee pairing";
    // No AWS identity in tests: the call fails before it leaves the machine.
    for (let i = 0; i < 3; i++) {
      const { hits, meta } = await searchWithMeta(q, { embedQuery: deterministicEmbedQuery, rerank: true });
      expect(hits.length).toBeGreaterThan(1);
      expect(meta.degraded).toEqual(["rerank_skipped"]);
      expect(meta.cache).toBe("miss");
      await Bun.sleep(50);
    }
  });

  // Value: protects=a repeated question whose words match nothing is not embedded and ranked again;
  // fails_when=an empty keyword arm beside a healthy vector arm blocks the cache write.
  it("a keyword_zero ranking is cached: the vector arm answered, nothing is damaged", async () => {
    const q = "qqvx unmatched wording";
    const first = await searchWithMeta(q, { embedQuery: deterministicEmbedQuery });
    expect(first.hits.length).toBeGreaterThan(0);
    expect(first.meta.degraded).toEqual(["keyword_zero"]);
    let hit: Awaited<ReturnType<typeof searchWithMeta>> | undefined;
    for (let i = 0; i < 40 && !hit; i++) {
      await Bun.sleep(25);
      const again = await searchWithMeta(q, { embedQuery: deterministicEmbedQuery });
      if (again.meta.cache === "hit") hit = again;
    }
    expect(hit).toBeDefined();
    expect(hit!.hits.map((h) => h.chunkId)).toEqual(first.hits.map((h) => h.chunkId));
    expect(hit!.meta.vectorEnabled).toBe(true);
  });

  it("a cache read that throws reports cache error, not a miss", async () => {
    const engine = storage.engine();
    const realQuery = engine.query.bind(engine);
    engine.query = (async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM query_cache")) throw new Error("cache table boom");
      return realQuery(sql, params);
    }) as typeof engine.query;
    try {
      const { hits, meta } = await searchWithMeta("zigbee pairing guide", {
        embedQuery: deterministicEmbedQuery,
      });
      expect(hits.length).toBeGreaterThan(0);
      expect(meta.cache).toBe("error");
    } finally {
      engine.query = realQuery;
    }
  });

  it("an empty grant reports zero retrieved without embedding", async () => {
    let embedCalls = 0;
    const { hits, meta } = await searchWithMeta("zigbee pairing setup", {
      sourceIds: [],
      embedQuery: async (t) => {
        embedCalls++;
        return deterministicEmbedQuery(t);
      },
    });
    expect(hits).toEqual([]);
    expect(embedCalls).toBe(0);
    expect(meta.retrieved).toBe(0);
    expect(meta.returned).toBe(0);
    expect(meta.degraded).toEqual([]);
  });

  it("a throwing onMeta listener does not break the search", async () => {
    const hits = await hybridSearch(storage, "zigbee pairing setup", {
      k: 5,
      intent: "topic",
      noExpansion: true,
      noCache: true,
      embedQuery: deterministicEmbedQuery,
      onMeta: () => {
        throw new Error("listener boom");
      },
    });
    expect(hits.length).toBeGreaterThan(0);
  });
});
