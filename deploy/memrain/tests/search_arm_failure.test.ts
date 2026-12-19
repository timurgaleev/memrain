import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { openRankFixture, runSearch, type RankFixture } from "./rank-flags-fixture.ts";
import { publicSearchMeta } from "../src/core/search/search-meta.ts";
import { getTelemetryWriter } from "../src/core/search/telemetry.ts";

let fx: RankFixture;
beforeAll(async () => { fx = await openRankFixture(); });
afterAll(async () => { await fx.close(); });

describe("partial search failures", () => {
  for (const [code, reason] of [["57014", "keyword_timeout"], ["08006", "keyword_arm_failed"]] as const) {
    it(`keeps vector hits when keyword retrieval fails with ${code}`, async () => {
      const e = fx.storage.engine();
      const original = e.query.bind(e);
      const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
        if (sql.includes("search_vector")) throw Object.assign(new Error("test keyword fault"), { code });
        return original(sql, params);
      });
      try {
        const result = await runSearch(fx.storage, "zephyr rollout");
        expect(result.hits.some(h => h.documentId === "zephyr_page")).toBe(true);
        expect(result.meta?.degraded).toEqual([reason]);
        expect(publicSearchMeta(result.meta!).degraded).toEqual([reason]);
      } finally { query.mockRestore(); }
    });
  }

  it("reports a failed title lookup while returning lexical hits", async () => {
    const e = fx.storage.engine();
    const original = e.query.bind(e);
    const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("AS ident_title")) throw new Error("test title fault");
      return original(sql, params);
    });
    try {
      const result = await runSearch(fx.storage, "zephyr rollout");
      expect(result.hits.some(h => h.documentId === "zephyr_page")).toBe(true);
      expect(result.meta?.degraded).toEqual(["title_arm_failed"]);
    } finally { query.mockRestore(); }
  });

  it("keeps keyword hits when vector SQL fails", async () => {
    const e = fx.storage.engine();
    const original = e.query.bind(e);
    const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("FROM embeddings e")) throw Object.assign(new Error("test vector fault"), { code: "57014" });
      return original(sql, params);
    });
    try {
      const result = await runSearch(fx.storage, "zephyr rollout");
      expect(result.hits.some(h => h.documentId === "zephyr_page")).toBe(true);
      expect(result.meta?.degraded).toEqual(["vector_arm_failed"]);
      expect(result.meta?.vectorEnabled).toBe(false);
    } finally { query.mockRestore(); }
  });

  it("marks an incomplete expansion without discarding the primary hits", async () => {
    const e = fx.storage.engine();
    const original = e.query.bind(e);
    const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("search_vector") && params?.[0] === "expanded") throw Object.assign(new Error("test expanded fault"), { code: "57014" });
      return original(sql, params);
    });
    try {
      const result = await runSearch(fx.storage, "zephyr rollout", { noExpansion: false, expansion: true, expandQueryFn: async () => ["expanded"] });
      expect(result.hits.some(h => h.documentId === "zephyr_page")).toBe(true);
      expect(result.meta?.degraded).toEqual(["keyword_timeout"]);
    } finally { query.mockRestore(); }
  });
});

describe("search outcome buckets", () => {
  const outcomes = () => spyOn(getTelemetryWriter(), "recordOutcome").mockImplementation(() => {});

  it("records a clean search as normal, with no query text in the record", async () => {
    const spy = outcomes();
    try {
      await runSearch(fx.storage, "zephyr rollout");
      expect(spy).toHaveBeenCalledTimes(1);
      const rec = spy.mock.calls[0]![0];
      expect(rec.outcome).toBe("normal");
      expect(rec.query_family).toBe("broad_unfiltered");
      expect(JSON.stringify(rec)).not.toContain("zephyr");
    } finally { spy.mockRestore(); }
  });

  it("records a keyword 57014 as partial_degraded", async () => {
    const spy = outcomes();
    const e = fx.storage.engine();
    const original = e.query.bind(e);
    const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("search_vector")) throw Object.assign(new Error("test keyword fault"), { code: "57014" });
      return original(sql, params);
    });
    try {
      await runSearch(fx.storage, "zephyr rollout");
      expect(spy).toHaveBeenCalledTimes(1);
      const rec = spy.mock.calls[0]![0];
      expect(rec.outcome).toBe("partial_degraded");
      expect(rec.degraded).toEqual(["keyword_timeout"]);
    } finally { query.mockRestore(); spy.mockRestore(); }
  });

  it("records a search that throws as failed with only the SQLSTATE", async () => {
    const spy = outcomes();
    const e = fx.storage.engine();
    const original = e.query.bind(e);
    // The min-trust read is not fail-open: losing it fails the whole search.
    const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
      if (sql.includes("AS kind,")) {
        throw Object.assign(new Error("secret detail zephyr"), { code: "08006" });
      }
      return original(sql, params);
    });
    try {
      await expect(runSearch(fx.storage, "zephyr rollout", { minTrust: "member" })).rejects.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      const rec = spy.mock.calls[0]![0];
      expect(rec.outcome).toBe("failed");
      expect(rec.hard_error_code).toBe("08006");
      expect(JSON.stringify(rec)).not.toContain("zephyr");
    } finally { query.mockRestore(); spy.mockRestore(); }
  });

  it("records one outcome for the zero-result broaden retry and still calls the caller's onMeta", async () => {
    const spy = outcomes();
    let metas = 0;
    try {
      const r = await runSearch(fx.storage, "qqxyzzy", {
        intent: "exact",
        expansion: true,
        noExpansion: false,
        expandQueryFn: async () => [],
        embedQuery: async () => { throw new Error("no vector in this test"); },
        onMeta: () => { metas += 1; },
      });
      expect(r.hits).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(metas).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it("records nothing for a caller-cancelled search", async () => {
    const spy = outcomes();
    const ac = new AbortController();
    ac.abort();
    try {
      await expect(runSearch(fx.storage, "zephyr rollout", { signal: ac.signal })).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("records nothing when the caller opts out of telemetry", async () => {
    const spy = outcomes();
    try {
      await runSearch(fx.storage, "zephyr rollout", { noTelemetry: true });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});
