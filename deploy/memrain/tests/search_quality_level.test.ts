// The one "Search quality" choice of the panel stands for several stored
// settings. Every combination saved before it existed must be named truthfully
// and keep running as it was until a person picks a level, and a picked level
// must run what it promises even when an old switch said otherwise.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SettingView } from "../admin/src/lib/settings.ts";
import { LEVEL_KEYS, levelChanges, rankingOn, searchLevel, type SearchLevel } from "../admin/src/lib/search-quality.ts";
import { resolveSearchKnobs } from "../src/core/search/hybrid.ts";
import { contextualLlmEnabled } from "../src/core/search/contextual-llm.ts";
import { MODE_BUNDLES, type SearchMode } from "../src/core/search/mode.ts";
import { resolveRerankWindow } from "../src/core/search/stages/pipeline.ts";
import { settingDef } from "../src/core/settings-registry.ts";

type Stored = Partial<Record<(typeof LEVEL_KEYS)[number], string>>;

const row = (key: string, over: Partial<SettingView> = {}): SettingView => ({
  key, type: key === "MEMRAIN_SEARCH_MODE" ? "string" : "flag", default: key === "MEMRAIN_SEARCH_MODE" ? "conservative" : "off (=1 on)",
  domain: "search", class: "behaviour", scope: "global", apply: "live", risk: "low", paid: false, label: key, doc: "",
  value: null, origin: "default", locked: false, dbValue: null, dbUpdatedAt: null, pendingRestart: false, ...over,
});
const rows = (stored: Stored) => LEVEL_KEYS.map((k) => row(k, stored[k] === undefined ? {} : { value: stored[k]!, dbValue: stored[k]!, origin: "db" }));

/** What the server runs with these values stored. */
function runs(stored: Stored) {
  for (const k of LEVEL_KEYS) {
    if (stored[k] === undefined) delete process.env[k];
    else process.env[k] = stored[k];
  }
  const k = resolveSearchKnobs();
  return {
    rerank: k.rerankWanted, depth: k.rerankWanted ? resolveRerankWindow() : null, expansion: k.expansionEnabled, budget: k.tokenBudget,
    links: [k.graphSignalsOn, k.cosineRescoreOn, k.relationalArmOn], hints: contextualLlmEnabled(),
  };
}
const after = (stored: Stored, level: SearchLevel): Stored => {
  const next = { ...stored };
  for (const { s, value } of levelChanges(level, rows(stored))) {
    if (value === null) delete next[s.key as keyof Stored];
    else next[s.key as keyof Stored] = value;
  }
  return next;
};
const PROMISED: Record<SearchLevel, ReturnType<typeof runs>> = {
  conservative: { rerank: false, depth: null, expansion: false, budget: undefined, links: [false, false, false], hints: false },
  balanced: { rerank: true, depth: 30, expansion: false, budget: 12_000, links: [true, true, true], hints: false },
  tokenmax: { rerank: true, depth: 50, expansion: false, budget: undefined, links: [true, true, true], hints: true },
};
const LEVELS = Object.keys(MODE_BUNDLES) as SearchMode[];

/** Every combination of the settings the panel offered before. */
const OLD: Stored[] = [undefined, ...LEVELS].flatMap((mode) => [undefined, "0", "1"].flatMap((rerank) => [undefined, "0", "1"].map((hints) => ({
  ...(mode && { MEMRAIN_SEARCH_MODE: mode }), ...(rerank && { MEMRAIN_RERANK: rerank }), ...(hints && { MEMRAIN_CONTEXTUAL_LLM: hints }),
}))));

let saved: Record<string, string | undefined> = {};
beforeEach(() => { saved = Object.fromEntries(LEVEL_KEYS.map((k) => [k, process.env[k]])); });
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("Search quality", () => {
  it("is Basic while nothing is stored", () => {
    expect(searchLevel(rows({}))).toBe("conservative");
  });

  it("names a level only when the server runs exactly that, and Custom for every other old combination", () => {
    for (const stored of OLD) {
      const now = runs(stored);
      const level = searchLevel(rows(stored));
      const match = LEVELS.find((l) => Bun.deepEquals(now, PROMISED[l])) ?? null;
      expect({ stored, level }).toEqual({ stored, level: match });
      expect(rankingOn(rows(stored))).toBe(now.rerank);
    }
  });

  it("sees a switch for one part that the panel never showed", () => {
    expect(searchLevel(rows({ MEMRAIN_SEARCH_MODE: "balanced" }))).toBe("balanced");
    expect(searchLevel(rows({ MEMRAIN_SEARCH_MODE: "balanced", MEMRAIN_RELATIONAL_ARM: "0" }))).toBeNull();
    expect(searchLevel(rows({ MEMRAIN_QUERY_EXPANSION: "1" }))).toBeNull();
    expect(searchLevel(rows({ MEMRAIN_SEARCH_MODE: "balanced", MEMRAIN_RERANK_WINDOW: "80" }))).toBeNull();
    // Nothing is sorted again on Basic, so how many results that would read changes nothing.
    expect(searchLevel(rows({ MEMRAIN_RERANK_WINDOW: "80" }))).toBe("conservative");
  });

  it("a picked level runs what it promises, whatever was stored before", () => {
    const odd: Stored[] = [{ MEMRAIN_GRAPH_SIGNALS: "1", MEMRAIN_COSINE_RESCORE: "0", MEMRAIN_RELATIONAL_ARM: "1", MEMRAIN_QUERY_EXPANSION: "1", MEMRAIN_RERANK_WINDOW: "80" }];
    for (const stored of [...OLD, ...odd]) {
      for (const level of LEVELS) {
        const next = after(stored, level);
        expect({ stored, level, runs: runs(next) }).toEqual({ stored, level, runs: PROMISED[level] });
        expect(searchLevel(rows(next))).toBe(level);
        expect(levelChanges(level, rows(next))).toEqual([]);
      }
    }
  });

  it("reads what the environment holds and what waits for a restart", () => {
    const env = rows({ MEMRAIN_SEARCH_MODE: "balanced" }).map((s) => s.key === "MEMRAIN_RERANK" ? { ...s, value: "0", dbValue: "1", locked: true } : s);
    expect(searchLevel(env)).toBeNull();
    const waits = rows({}).map((s) => s.key === "MEMRAIN_SEARCH_MODE" ? { ...s, dbValue: "balanced", pendingRestart: true } : s);
    expect(searchLevel(waits)).toBe("balanced");
  });

  it("applies every part of a level at once, never half now and half after a restart", () => {
    for (const key of LEVEL_KEYS) expect({ key, apply: settingDef(key)?.apply }).toEqual({ key, apply: "live" });
  });
});
