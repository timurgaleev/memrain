/**
 * Plain questions find by words too (keyword.ts questionContent and
 * keywordWordVotes), folder weights only settle near ties, and popularity or
 * importance lifts nothing when only the vector arm found candidates.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { deterministicEmbed } from "./det-embed.ts";
import * as keyword from "../src/core/search/keyword.ts";
import { FIXED_NOW, openRankFixture, runSearch, type RankFixture } from "./rank-flags-fixture.ts";

const COMMON = Array.from({ length: 30 }, (_, i) => ({
  id: `common_${i}`, path: `notes/common-${i}`, title: `Log ${i}`, chunks: [`office project entry ${i} filed with the rest`],
}));
const EXTRA = [
  ...COMMON,
  { id: "lease", path: "notes/lease", title: "Lease", chunks: ["notice period six months, office on the second floor"] },
  { id: "miete", path: "notes/miete", title: "Mietvertrag", chunks: ["Kündigungsfrist sechs Monate, Büro im zweiten Stock"] },
  // Holds every content word of "zirconium furnace maintenance invoice schedule" but the last.
  { id: "furnace", path: "notes/furnace", title: "Workshop", chunks: ["zirconium furnace maintenance invoice paid in May"] },
  // Ever more unrelated words around the same three: each ranks below the one before.
  ...Array.from({ length: 8 }, (_, i) => ({
    id: i === 7 ? "person" : `quince_${i}`, path: i === 7 ? "people/orla" : `notes/quince-${i}`, title: `Garden ${"abcdefgh"[i]}`,
    chunks: [`quince harvest yield ${["pear", "walnut", "ladder", "basket", "weather", "cellar", "market", "neighbour"].slice(0, i).join(" ")}`.trim()],
  })),
  { id: "heavy", path: "notes/heavy", title: "Heavy", frontmatter: { weight: 3, pinned: true }, chunks: ["bicycle pump"] },
  { id: "light", path: "notes/light", title: "Light", chunks: ["bicycle saddle"] },
];

let fx: RankFixture;
beforeAll(async () => { setSystemTime(FIXED_NOW); fx = await openRankFixture(EXTRA); });
afterAll(async () => { setSystemTime(); await fx.close(); });

/** An embedder that puts one fixture chunk nearest, whatever the question says. */
const pointAt = (text: string) => async () => deterministicEmbed(text);
const ids = (r: { hits: Array<{ documentId: string }> }) => r.hits.map((h) => h.documentId);

describe("questions by words, beside a healthy vector arm", () => {
  // Value: protects=a question in full sentences finds the page that holds its words when its meaning vector points
  // elsewhere; fails_when=the words every question has are required in the same chunk.
  it("leaves out the words every question has, in English and German", async () => {
    const en = await runSearch(fx.storage, "What is the notice period for the office?", { embedQuery: pointAt("car maintenance") });
    expect(ids(en)).toContain("lease");
    expect(en.hits.find((h) => h.documentId === "lease")!.evidence).not.toBe("weak_semantic");
    expect(en.meta?.degraded).toEqual([]);
    const de = await runSearch(fx.storage, "Was ist die Kündigungsfrist für unser Büro?", { embedQuery: pointAt("car maintenance") });
    expect(ids(de)).toContain("miete");
  });

  it("a page holding all but one of the content words is found", async () => {
    const r = await runSearch(fx.storage, "zirconium furnace maintenance invoice schedule", { embedQuery: pointAt("car maintenance") });
    expect(ids(r)).toContain("furnace");
    // It is not a full match, so it never claims that the page is surely here.
    expect(r.hits.find((h) => h.documentId === "furnace")!.evidence).toBe("weak_semantic");
  });

  it("two common words alone give no vote", async () => {
    const votes = await keyword.keywordWordVotes(fx.storage.engine(), "office project zirconium schedule handover", 30);
    expect(votes.map((v) => v.documentId).filter((id) => id.startsWith("common_"))).toEqual([]);
    const r = await runSearch(fx.storage, "office project handover kickoff", { embedQuery: pointAt("car maintenance") });
    expect(r.meta?.degraded).toEqual(["keyword_zero"]);
  });

  it("weighs a vote by the share of the question held", async () => {
    const [vote] = await keyword.keywordWordVotes(fx.storage.engine(), "zirconium furnace maintenance invoice schedule", 30);
    expect(vote!.documentId).toBe("furnace");
    expect(vote!.vote).toBeGreaterThan(0.5);
    expect(vote!.vote).toBeLessThan(1);
  });

  it("strips only function words, and nothing from a plain keyword query", () => {
    expect(keyword.questionContent("What is the notice period for the office?")).toBe("notice period office?");
    expect(keyword.questionContent("Wann endet unser Vertrag?")).toBe("endet Vertrag?");
    expect(keyword.questionContent("notice period office")).toBeNull();
    expect(keyword.questionContent("what is this")).toBeNull();
  });

  it("stays fast on a long run of punctuation", () => {
    const at = performance.now();
    keyword.questionContent(`the ${"?".repeat(200_000)}`);
    expect(performance.now() - at).toBeLessThan(200);
  });
});

describe("folder weights settle near ties only", () => {
  // Value: protects=the better match wins from a plain folder; fails_when=a folder weight lifts a page over seven better ones.
  it("the best match in a plain folder beats the eighth best in people/", async () => {
    const r = await runSearch(fx.storage, "quince harvest yield");
    const order = ids(r).filter((id) => id === "quince_0" || id === "person");
    expect(order).toEqual(["quince_0", "person"]);
  });
});

describe("boosts that say nothing about the question", () => {
  const factors = async (query: string, text: string, opts = {}) => {
    const r = await runSearch(fx.storage, query, { embedQuery: pointAt(text), explain: true, ...opts });
    return r.hits.find((h) => h.documentId === "heavy")?.explain;
  };

  it("are skipped when only the vector arm voted", async () => {
    const e = await factors("velocipede inflator", "bicycle pump");
    expect(e).toBeDefined();
    expect(e!.salience).toBeUndefined();
    expect(e!.recency).toBeUndefined();
  });

  it("apply when a word matched, and freshness stays when it is asked for", async () => {
    expect((await factors("bicycle pump", "bicycle pump"))!.salience).toBeGreaterThan(1);
    expect((await factors("velocipede inflator", "bicycle pump", { recency: "on" }))!.recency).toBeDefined();
  });
});
