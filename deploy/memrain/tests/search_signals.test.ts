/**
 * Agent search signals: `-word` exclusions, missing_from_results, the operator's
 * missing_term_pages, filter_hint, and page_get line reads (lines / grep).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRankFixture, runSearch, type RankFixture } from "./rank-flags-fixture.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { matchesExclusion, parseQueryOperators, parseSearchExclusions } from "../src/core/search/query-operators.ts";
import { filterHint, missingFromResults, queryContentTerms } from "../src/core/search/term-evidence.ts";
import { grepAlternatives, parseLineRange, readPageLines } from "../src/core/page-lines.ts";

const payload = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0]!.text) as Record<string, unknown>;

describe("query operators", () => {
  it("splits exclusions from the positive query and keeps dash literals positive", () => {
    const ops = parseQueryOperators('deploy -staging -"rollback drill" covid-19 -5 --flag -#tag - e-mail');
    expect(ops.excludeTerms).toEqual(["staging"]);
    expect(ops.excludePhrases).toEqual(["rollback drill"]);
    expect(ops.cleanQuery).toBe("deploy covid-19 -5 --flag -#tag - e-mail");
    expect(parseQueryOperators("plain words").hasExclusions).toBe(false);
    expect(parseQueryOperators('say "-not an exclusion" here').cleanQuery).toBe('say "-not an exclusion" here');
  });

  it("keeps short flags and stopwords literal", () => {
    for (const q of ["tar -a archive", "grep -i flag", "docker run -it", "git commit -m", "rows -the end"]) {
      const ops = parseQueryOperators(q);
      expect(ops.hasExclusions, q).toBe(false);
      expect(ops.cleanQuery).toBe(q);
    }
    expect(() => parseSearchExclusions("-v", "search")).not.toThrow();
    expect(parseQueryOperators('ml -"ai"').excludePhrases).toEqual(["ai"]);
  });

  it("refuses a query that is only exclusions, or too many of them", () => {
    expect(() => parseSearchExclusions("-alpha -beta", "search")).toThrow(/only exclusions/);
    expect(() => parseSearchExclusions(`x ${Array.from({ length: 17 }, (_, i) => `-w${i}a`).join(" ")}`, "search")).toThrow(/at most 16/);
  });

  it("matches whole words and folded phrases, case-insensitively", () => {
    const ops = parseQueryOperators('x -zephyr -"rollback  drill"');
    expect(matchesExclusion("The Zephyr plan", ops)).toBe(true);
    expect(matchesExclusion("zephyrs and zephyrine", ops)).toBe(false);
    expect(matchesExclusion("the rollback\ndrill ran", ops)).toBe(true);
    expect(matchesExclusion("rollback drilling", ops)).toBe(false);
  });
});

describe("term evidence", () => {
  it("lists the content words no returned row holds", () => {
    expect(queryContentTerms("What is the zephyr rollout budget?")).toEqual(["zephyr", "rollout", "budget"]);
    const rows = [{ title: "Zephyr", content: "zephyr deployment plan" }];
    expect(missingFromResults("zephyr deploy budget", rows)).toEqual(["budget"]);
    expect(missingFromResults("zephyr budget", [])).toEqual(["zephyr", "budget"]);
  });

  it("hints since/until only for a date the parser did not read", () => {
    expect(filterHint("budget 2019", "2026-12-18", {})?.filter).toBe("since/until");
    expect(filterHint("budget 2019", "2026-12-18", { since: "2019-01-01" })).toBeUndefined();
    expect(filterHint("roadmap q3 2026", "2026-12-18", {})).toBeUndefined();
    expect(filterHint("roadmap", "2026-12-18", {})).toBeUndefined();
    expect(filterHint("error 2049 on port 8080", "2026-12-18", {})).toBeUndefined();
    expect(filterHint("notes from 3 weeks ago", "2026-12-18", {})).toBeUndefined();
  });
});

describe("exclusions in hybrid search", () => {
  let fx: RankFixture;
  beforeAll(async () => { fx = await openRankFixture(); });
  afterAll(async () => { await fx.close(); });

  it("drops every row that holds the excluded word and refills from the rest", async () => {
    const plain = await runSearch(fx.storage, "rollout");
    expect(plain.hits.some(h => h.documentId === "zephyr_page")).toBe(true);
    const excluded = await runSearch(fx.storage, "rollout", { exclude: parseQueryOperators("rollout -zephyr") });
    expect(excluded.hits.length).toBeGreaterThan(0);
    expect(excluded.hits.some(h => matchesExclusion(`${h.title ?? ""} ${h.content}`, parseQueryOperators("x -zephyr")))).toBe(false);
    expect(excluded.hits.some(h => h.documentId === "rollout_cal")).toBe(true);
  });

  it("search over MCP honours -word, embeds only the positive query, and reports missing words", async () => {
    const embedded: string[] = [];
    const embedQuery = async (t: string) => { embedded.push(t); return deterministicEmbedQuery(t); };
    const out = payload(await dispatchTool(fx.storage, { name: "search", arguments: { q: "rollout calendar quokkafax -zephyr" } }, { embedQuery }));
    const hits = out["hits"] as Array<{ content: string; title?: string }>;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every(h => !/zephyr/i.test(`${h.title ?? ""} ${h.content}`))).toBe(true);
    expect(embedded.every(t => !t.includes("zephyr"))).toBe(true);
    expect(out["missing_from_results"]).toEqual(["quokkafax"]);
    expect(out["missing_term_pages"]).toEqual({ quokkafax: 0 });
  });

  // Value: protects=an agent is never told to buy a paid step to answer a "which of them" question;
  // fails_when=the hint for a set-shaped question names query expansion.
  it("a set-shaped question is pointed at more rows, never at a paid step", async () => {
    const ask = async (args: Record<string, unknown>) => payload(await dispatchTool(fx.storage,
      { name: "search", arguments: { q: "what are the different rollout plans on the calendar", ...args } }, { embedQuery: deterministicEmbedQuery }));
    const hint = (await ask({}))["hint"] as { with?: Record<string, unknown>; why: string };
    expect(hint.with).toEqual({ k: 50 });
    expect(JSON.stringify(hint)).not.toMatch(/expan/i);
    expect(((await ask({ k: 50 }))["hint"] as { with: unknown }).with).toEqual({ k: 50, offset: 50 });
  });

  it("query refine counts its exclusions against the same limit", async () => {
    const refine = `calendar ${Array.from({ length: 17 }, (_, i) => `-w${i}a`).join(" ")}`;
    const r = await dispatchTool(fx.storage, { name: "query", arguments: { q: "rollout", refine } }, { embedQuery: deterministicEmbedQuery });
    expect(r.isError).toBe(true);
    const ok = payload(await dispatchTool(fx.storage, { name: "query", arguments: { q: "rollout", refine: "calendar -zephyr" } }, { embedQuery: deterministicEmbedQuery }));
    expect((ok["hits"] as Array<{ content: string }>).every(h => !/zephyr/i.test(h.content))).toBe(true);
  });

  it("query over MCP honours -word too", async () => {
    const out = payload(await dispatchTool(fx.storage, { name: "query", arguments: { q: "rollout -zephyr" } }, { embedQuery: deterministicEmbedQuery }));
    const hits = out["hits"] as Array<{ content: string; title?: string }>;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every(h => !/zephyr/i.test(`${h.title ?? ""} ${h.content}`))).toBe(true);
  });
});

describe("page_get line reads", () => {
  const body = ["# Plan", "alpha line", "beta line", "", "gamma ALPHA", "delta"].join("\n");

  it("reads a numbered range and greps with a|b alternatives", () => {
    expect(parseLineRange("2-3")).toEqual({ from: 2, to: 3 });
    expect(() => parseLineRange("3-2")).toThrow();
    expect(grepAlternatives("Alpha| delta |")).toEqual(["alpha", "delta"]);
    expect(readPageLines(body, { lines: "2-3" }).body_lines).toEqual([{ n: 2, text: "alpha line" }, { n: 3, text: "beta line" }]);
    const g = readPageLines(body, { grep: "alpha|delta" });
    expect(g.total_matches).toBe(3);
    expect(g.body_lines.map(l => l.n)).toEqual([2, 5, 6]);
    expect(readPageLines(body, { grep: "beta", context: 1 }).body_lines.map(l => l.n)).toEqual([2, 3, 4]);
    expect(() => readPageLines(body, { grep: "x", lines: "1" })).toThrow();
  });

  it("returns body_lines over MCP instead of the body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memrain-pagelines-"));
    const storage = new Storage({ dbPath: join(dir, "db") });
    await storage.init();
    try {
      await putPage(storage, { slug: "notes/lines", markdown_body: body });
      const out = payload(await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/lines", grep: "gamma" } }));
      expect(out["body_lines"]).toEqual([{ n: 5, text: "gamma ALPHA" }]);
      expect(out["total_matches"]).toBe(1);
      expect((out["page"] as Record<string, unknown>)["markdown_body"]).toBeUndefined();
      const refused = await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/lines", lines: "1-2", offset: 0 } });
      expect(refused.isError).toBe(true);
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
