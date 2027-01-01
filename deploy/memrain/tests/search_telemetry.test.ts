/**
 * Search telemetry (migration 089) — rollup writer + stats reader + the
 * tune recommendation engine. Pins: ON CONFLICT accumulation across flushes,
 * evidence-band mapping, windowed aggregation, and the observe→recommend→
 * apply loop writing through runtime_config.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  getTelemetryWriter,
  recordSearchOutcome,
  recordSearchTelemetry,
  readSearchStats,
  _resetTelemetryWriterForTest,
  type TelemetryHit,
} from "../src/core/search/telemetry.ts";
import {
  buildTuneRecommendations,
  applyTuneRecommendation,
  buildRevertCommand,
} from "../src/commands/search-stats.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { getRuntimeConfig, unsetRuntimeConfig } from "../src/core/runtime-config.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";
import type { StatsWindow } from "../src/core/search/telemetry.ts";
import {
  SearchOutcomeAccumulator,
  classifyOutcomeErrorCode,
  classifyQueryFamily,
  classifySearchOutcome,
  emptySearchOutcomeStats,
} from "../src/core/search/outcome-telemetry.ts";

const dir = mkdtempSync(join(tmpdir(), "memrain-telemetry-"));
let storage: Storage;

beforeAll(async () => {
  storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
});

afterAll(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

// The writer is a module singleton bound to the FIRST engine it sees — an
// earlier test file's hybridSearch may have bound (and since closed) its own
// engine in this process, so reset around every case here.
beforeEach(() => {
  _resetTelemetryWriterForTest();
});

afterEach(() => {
  _resetTelemetryWriterForTest();
});

function hit(content: string, score: number, evidence?: TelemetryHit["evidence"]): TelemetryHit {
  return { content, score, ...(evidence ? { evidence } : {}) };
}

describe("telemetry writer", () => {
  it("accumulates across flushes via ON CONFLICT and maps evidence bands", async () => {
    const e = storage.engine();
    await e.query("DELETE FROM search_telemetry");

    recordSearchTelemetry(e, { mode: "conservative", intent: "topic", cache: "miss" }, [
      hit("a".repeat(400), 0.9, "exact_title_match"),
      hit("b".repeat(400), 0.5),
    ]);
    await getTelemetryWriter().flush();

    recordSearchTelemetry(e, { mode: "conservative", intent: "topic", cache: "hit" }, [
      hit("c".repeat(40), 0.4, "keyword_exact"),
    ], 3);
    recordSearchTelemetry(e, { mode: "conservative", intent: "topic", cache: "off" }, [
      hit("d", 0.1, "weak_semantic"),
    ]);
    await getTelemetryWriter().flush();

    const { rows } = await e.query<{
      count: number;
      sum_results: number;
      cache_hit: number;
      cache_miss: number;
      sum_budget_dropped: number;
      count_rank1: number;
      rank1_high: number;
      rank1_solid: number;
      rank1_lt_solid: number;
    }>(
      `SELECT count, sum_results, cache_hit, cache_miss, sum_budget_dropped,
              count_rank1, rank1_high, rank1_solid, rank1_lt_solid
         FROM search_telemetry WHERE mode = 'conservative' AND intent = 'topic'`,
    );
    expect(rows.length).toBe(1);
    const r = rows[0]!;
    expect(r.count).toBe(3);
    expect(r.sum_results).toBe(4);
    expect(r.cache_hit).toBe(1);
    expect(r.cache_miss).toBe(1); // "off" bumps neither counter
    expect(r.sum_budget_dropped).toBe(3);
    expect(r.count_rank1).toBe(3);
    expect(r.rank1_high).toBe(1);
    expect(r.rank1_solid).toBe(1);
    expect(r.rank1_lt_solid).toBe(1);
  });

  it("readSearchStats derives averages + distributions over the window", async () => {
    const e = storage.engine();
    const stats = await readSearchStats(e, { days: 7 });
    expect(stats.total_calls).toBe(3);
    expect(stats.cache_hits).toBe(1);
    expect(stats.cache_misses).toBe(1);
    expect(stats.cache_hit_rate).toBeCloseTo(0.5);
    expect(stats.avg_results).toBeCloseTo(4 / 3);
    expect(stats.mode_distribution["conservative"]).toBe(3);
    expect(stats.intent_distribution["topic"]).toBe(3);
    expect(stats.rank1_count).toBe(3);
    expect(stats.avg_rank1_score).toBeCloseTo((0.9 + 0.4 + 0.1) / 3);
  });

  it("read failure degrades to empty stats, never throws", async () => {
    const stub = {
      query: async () => {
        throw new Error("boom");
      },
    } as unknown as Parameters<typeof readSearchStats>[0];
    const stats = await readSearchStats(stub, { days: 7 });
    expect(stats.total_calls).toBe(0);
    expect(stats.avg_rank1_score).toBeNull();
  });
});

describe("search outcome buckets", () => {
  it("diverts reserved outcome rows out of the call counts into the outcome section", async () => {
    const e = storage.engine();
    await e.query("DELETE FROM search_telemetry");
    recordSearchTelemetry(e, { mode: "conservative", intent: "topic", cache: "miss" }, [hit("a", 0.5)]);
    recordSearchOutcome(e, { outcome: "normal", query_family: "broad_unfiltered", latency_ms: 40, degraded: [] });
    recordSearchOutcome(e, { outcome: "partial_degraded", query_family: "broad_unfiltered", latency_ms: 3000, degraded: ["keyword_timeout"] });
    recordSearchOutcome(e, { outcome: "failed", query_family: "narrowed_filtered", latency_ms: 9000, degraded: [], hard_error_code: "57014" });
    await getTelemetryWriter().flush();

    const stats = await readSearchStats(e, { days: 7 });
    expect(stats.total_calls).toBe(1);
    expect(stats.mode_distribution).toEqual({ conservative: 1 });
    const o = stats.outcomes;
    expect(o.total_requests).toBe(3);
    expect(o.by_outcome).toEqual({ normal: 1, recovered: 0, partial_degraded: 1, empty_legitimate: 0, failed: 1 });
    expect(o.by_query_family.broad_unfiltered?.total).toBe(2);
    expect(o.by_query_family.broad_unfiltered?.avg_latency_ms).toBe(1520);
    expect(o.avg_latency_ms).toBeCloseTo(12040 / 3);
    expect(o.latency_buckets_ms).toEqual({ le_100: 1, le_500: 0, le_2000: 0, le_8000: 1, gt_8000: 1 });
    expect(o.degraded).toEqual({ keyword_timeout: 1 });
    expect(o.hard_errors_by_code).toEqual({ "57014": 1 });
  });

  it("counts recall and context_pack calls beside the searches", async () => {
    const e = storage.engine();
    await e.query("DELETE FROM search_telemetry");
    const opts = { isPublic: false };
    await dispatchTool(storage, { name: "context_pack", arguments: { slugs: [] } }, opts);
    await e.query("INSERT INTO entity_facts (entity_slug, fact, confidence) VALUES ('people/one', 'likes tea', 1)");
    const { rows } = await e.query<{ id: number }>("SELECT id FROM entity_facts LIMIT 1");
    await dispatchTool(storage, { name: "recall", arguments: { id: rows[0]!.id } }, opts);
    await dispatchTool(storage, { name: "recall", arguments: { id: rows[0]!.id + 1000 } }, opts);
    // A call refused for its arguments never read anything.
    await dispatchTool(storage, { name: "recall", arguments: { id: "x" } }, opts);
    await getTelemetryWriter().flush();
    const { by_query_family: families } = (await readSearchStats(e, { days: 7 })).outcomes;
    expect(families.recall?.by_outcome).toEqual({ normal: 1, empty_legitimate: 1 });
    expect(families.context_pack?.by_outcome).toEqual({ empty_legitimate: 1 });
  });

  it("classifies the five buckets", () => {
    expect(classifySearchOutcome({ hardError: true, resultsCount: 3, degraded: [] })).toBe("failed");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 0, degraded: ["embed_timeout"] })).toBe("partial_degraded");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 2, degraded: ["vector_candidates_incomplete"] })).toBe("partial_degraded");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 0, degraded: ["keyword_zero"] })).toBe("empty_legitimate");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 2, degraded: ["expansion_failed"] })).toBe("recovered");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 0, degraded: ["expansion_failed"] })).toBe("partial_degraded");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 2, degraded: [], cacheErrored: true })).toBe("recovered");
    expect(classifySearchOutcome({ hardError: false, resultsCount: 2, degraded: ["budget_truncated"] })).toBe("normal");
  });

  it("drops rows whose intent is not a known counter, and never keeps an error message", () => {
    const acc = new SearchOutcomeAccumulator();
    acc.add("outcome:broad_unfiltered:bogus", 5, 0);
    acc.add("hard_error:connection refused to db.example", 1, 0);
    acc.add("degraded:free text", 1, 0);
    const o = acc.finish();
    expect(o.total_requests).toBe(0);
    expect(o.hard_errors_by_code).toEqual({});
    expect(o.degraded).toEqual({});
    expect(classifyOutcomeErrorCode(new Error("password=hunter2"))).toBe("error");
    expect(classifyOutcomeErrorCode(Object.assign(new Error("x"), { code: "57014" }))).toBe("57014");
    expect(classifyQueryFamily({ sourceIds: ["one"] })).toBe("broad_source_scoped");
    expect(classifyQueryFamily({ sourceIds: ["one", "two"], since: "2026-01-01" })).toBe("narrowed_filtered");
  });
});

function statsWith(over: Partial<StatsWindow>): StatsWindow {
  return {
    total_calls: 100,
    cache_hits: 10,
    cache_misses: 90,
    cache_hit_rate: 0.1,
    avg_results: 5,
    avg_tokens: 800,
    total_budget_dropped: 0,
    intent_distribution: {},
    mode_distribution: {},
    window_days: 7,
    avg_rank1_score: 0.5,
    rank1_count: 100,
    rank1_distribution: { lt_solid: 10, solid: 50, high: 40 },
    outcomes: emptySearchOutcomeStats(),
    ...over,
  };
}

describe("search tune", () => {
  it("recommends dropping paid query expansion only where it is switched on", () => {
    expect(buildTuneRecommendations(statsWith({}), "tokenmax", {})).toEqual([]);
    const recs = buildTuneRecommendations(statsWith({}), "tokenmax", { MEMRAIN_QUERY_EXPANSION: "1" });
    expect(recs.map((r) => r.apply_command)).toEqual(["memrain config unset MEMRAIN_QUERY_EXPANSION"]);
  });

  it("flags budget pressure on a capped mode", () => {
    const recs = buildTuneRecommendations(
      statsWith({ total_budget_dropped: 500 }),
      "balanced",
      {},
    );
    expect(recs.some((r) => r.knob === "MEMRAIN_SEARCH_MODE" && r.suggested === "tokenmax")).toBe(true);
  });

  it("suggests re-enabling a killed query cache; conservative default stays quiet", () => {
    const on = buildTuneRecommendations(statsWith({}), "conservative", {
      MEMRAIN_QUERY_CACHE: "0",
    });
    expect(on.some((r) => r.apply_command === "memrain config unset MEMRAIN_QUERY_CACHE")).toBe(true);
    const quiet = buildTuneRecommendations(statsWith({}), "conservative", {});
    expect(quiet).toEqual([]);
  });

  it("raises the semantic similarity floor only when the arm is on and hot", () => {
    const hot = statsWith({
      cache_hit_rate: 0.9,
      cache_hits: 90,
      cache_misses: 10,
    });
    const on = buildTuneRecommendations(hot, "conservative", {
      MEMRAIN_QUERY_CACHE_SEMANTIC: "1",
    });
    expect(on.some((r) => r.knob === "MEMRAIN_QUERY_CACHE_SIM")).toBe(true);
    const off = buildTuneRecommendations(hot, "conservative", {});
    expect(off.some((r) => r.knob === "MEMRAIN_QUERY_CACHE_SIM")).toBe(false);
  });

  it("--apply writes through runtime_config and the revert restores", async () => {
    const e = storage.engine();
    const rec = {
      knob: "MEMEX_SEARCH_MODE",
      current: "tokenmax",
      suggested: "balanced",
      reason: "test",
      apply_command: "memex config set MEMEX_SEARCH_MODE balanced",
    };
    await applyTuneRecommendation(e, rec);
    // A legacy-spelled command is stored under the current name.
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBe("balanced");
    expect(await getRuntimeConfig(e, "MEMEX_SEARCH_MODE")).toBeNull();
    expect(buildRevertCommand(rec)).toBe("memrain config set MEMEX_SEARCH_MODE tokenmax");
    // unset-shaped apply commands delete the row
    await applyTuneRecommendation(e, {
      ...rec,
      apply_command: "memex config unset MEMEX_SEARCH_MODE",
    });
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBeNull();
  });

  it("--apply of a generated recommendation writes the MEMRAIN_ row and leaves a legacy row alone", async () => {
    const e = storage.engine();
    await putRuntimeConfigRow(e, "MEMEX_SEARCH_MODE", "balanced");
    const rec = buildTuneRecommendations(statsWith({ total_budget_dropped: 500 }), "balanced", {}).find(
      (r) => r.suggested === "tokenmax",
    )!;
    await applyTuneRecommendation(e, rec);
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBe("tokenmax");
    expect(await getRuntimeConfig(e, "MEMEX_SEARCH_MODE")).toBe("balanced");
    expect(buildRevertCommand(rec)).toBe("memrain config set MEMRAIN_SEARCH_MODE balanced");
    await unsetRuntimeConfig(e, "MEMRAIN_SEARCH_MODE");
    expect(await getRuntimeConfig(e, "MEMEX_SEARCH_MODE")).toBeNull();
  });

  it("--apply accepts the command under the current and the pre-rename CLI name", async () => {
    const e = storage.engine();
    const rec = { knob: "MEMEX_SEARCH_MODE", current: "tokenmax", suggested: "balanced", reason: "test" };
    await applyTuneRecommendation(e, { ...rec, apply_command: "memrain config set MEMEX_SEARCH_MODE balanced" });
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBe("balanced");
    await applyTuneRecommendation(e, { ...rec, apply_command: "memrain config unset MEMEX_SEARCH_MODE" });
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBeNull();
    // Any other command word is not an apply command.
    await applyTuneRecommendation(e, { ...rec, apply_command: "other config set MEMEX_SEARCH_MODE balanced" });
    expect(await getRuntimeConfig(e, "MEMRAIN_SEARCH_MODE")).toBeNull();
    expect(await getRuntimeConfig(e, "MEMEX_SEARCH_MODE")).toBeNull();
  });
});
