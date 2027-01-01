/**
 * Search rows carry the passages that match the question (question-passages.ts,
 * page-passages.ts): the answering paragraph of another chunk is shown, the
 * first short conversation comes whole, and nothing a fence holds back appears.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { openRankFixture, type RankFixture } from "./rank-flags-fixture.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { putPage } from "../src/core/pages.ts";
import { withMatchingPassages } from "../src/core/search/page-passages.ts";
import { choosePassages, comparedWords } from "../src/core/search/question-passages.ts";

/** Prose no question here asks about, about `n` characters, its own words per `seed`. */
const filler = (seed: string, n: number): string => {
  let out = "";
  for (let i = 0; out.length < n; i++) out += `The ${seed}${i} gravel path near ${seed}${i + 1} was swept again.${i % 4 === 3 ? "\n\n" : " "}`;
  return out.trim();
};
const ANSWER = "The boiler warranty for the lighthouse ends on 14 March 2027.";
const SECRET = "AKIA" + "Q3EGR7PLXW2MNB5T";

/** A talk of 90 turns, about 6,000 characters. */
const turns = (i: number): string[] => Array.from({ length: 90 }, (_, j) =>
  `Ana${i}: ${j === 20 ? "regatta sails are blue" : `turn ${j} of talk ${i} about the ropes${i}x${j} and the tide tables`}`);

type Row = { chunkId: string; documentId: string; content: string; more_matches?: number; date?: string; date_source?: string };
let fx: RankFixture;
const call = async (name: string, args: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
  const r = await dispatchTool(fx.storage, { name, arguments: args }, { embedQuery: deterministicEmbedQuery, ...opts });
  return JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as { hits: Row[]; meta?: { degraded: string[] } };
};
const rowOf = (r: { hits: Row[] }, doc: string) => r.hits.filter((h) => h.documentId === doc);

beforeAll(async () => {
  fx = await openRankFixture([
    // The ranked chunk names the lighthouse many times; the answer stands three chunks further.
    { id: "tower", path: "page://notes/tower", title: "Lighthouse", chunks: [
      `lighthouse lighthouse lighthouse boiler warranty ends\n\n${filler("ka", 3000)}`, filler("kb", 3000), filler("kc", 3000),
      `${filler("kd", 1400)}\n\n${ANSWER}\n\n${filler("ke", 1400)}`] },
    { id: "keys", path: "page://notes/keys", title: "Access", chunks: [
      `harbour crane login\n\n${filler("la", 3000)}`, `harbour crane login key ${SECRET}\n\n${filler("lb", 2500)}`] },
    { id: "mast", path: "page://notes/mast", title: "Mast", chunks: [`${filler("na", 700).replace(/[.!?\n]/g, " ")} spinnaker halyard`] },
    { id: "snippet", path: "/code/boat.ts", title: "boat.ts", chunks: [`export function mooring() { return 1; }\n${filler("ma", 900)}`] },
    ...[1, 2].map((i) => ({ id: `talk_${i}`, path: `page://emails/regatta-${i}`, title: `Regatta ${i}`,
      chunks: [0, 30, 60].map((from) => turns(i).slice(from, from + 30).join("\n\n")) })),
  ]);
  const e = fx.storage.engine();
  await e.query("UPDATE chunks SET language='typescript' WHERE document_id='snippet'");
  await e.query("UPDATE documents SET source_id='default' WHERE id IN ('tower','keys','mast','talk_1','talk_2')");
  for (const i of [1, 2]) await putPage(fx.storage, { slug: `emails/regatta-${i}`, type: "email", title: `Regatta ${i}`, compiled_truth: {}, markdown_body: turns(i).join("\n\n") });
});
afterAll(async () => { await fx.close(); });

describe("the passages that answer", () => {
  // Value: protects=the line that answers is in the row though another chunk ranked; fails_when=a row is the ranked chunk alone.
  it("shows the answering paragraph of another chunk, in search and in query", async () => {
    for (const tool of ["search", "query"]) {
      const rows = rowOf(await call(tool, { q: "when does the boiler warranty for the lighthouse end" }), "tower");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.content).toContain(ANSWER);
      expect(rows[0]!.content).toContain("[…]");
      expect(rows[0]!.content.length).toBeLessThan(7_000);
    }
  });

  it("the row limit of the installation holds, and keeps the end that answers", async () => {
    process.env["MEMRAIN_SEARCH_SNIPPET_CHARS"] = "400";
    try {
      const [row] = rowOf(await call("search", { q: "boiler warranty lighthouse ends March 2027" }), "tower");
      expect(row!.content).toContain(ANSWER);
      expect(row!.content.length).toBeLessThanOrEqual(400);
      const [long] = rowOf(await call("search", { q: "spinnaker halyard" }), "mast");
      expect(long!.content).toContain("spinnaker halyard");
      expect(long!.content.length).toBeLessThanOrEqual(400);
    } finally { delete process.env["MEMRAIN_SEARCH_SNIPPET_CHARS"]; }
  });

  it("a call that names its own budget or a window keeps the ranked chunk", async () => {
    for (const extra of [{ token_budget: 5000 }, { window: 1 }]) {
      const [row] = rowOf(await call("query", { q: "lighthouse boiler warranty ends", ...extra }), "tower");
      expect(row!.content).not.toContain("[…]");
    }
  });

  it("leaves code as it is", async () => {
    const [row] = rowOf(await call("search", { q: "mooring" }), "snippet");
    expect(row!.content.length).toBeGreaterThan(900);
  });

  it("says when a text was written apart from when its row changed", async () => {
    const [row] = rowOf(await call("search", { q: "lighthouse boiler warranty ends" }), "tower");
    expect(row).toMatchObject({ date: "2026-06-01", date_source: "effective" });
  });
});

describe("short conversations", () => {
  // Value: protects=a reply is read with the turns around it; fails_when=the first conversation is cut to its passages.
  it("the first one comes whole, a later one as its passages", async () => {
    const r = await call("search", { q: "are the regatta sails blue", mode: "balanced" });
    const chats = r.hits.filter((h) => h.content.includes("regatta sails are blue"));
    expect(chats).toHaveLength(2);
    expect(chats[0]!.content).toContain("turn 0 of");
    expect(chats[0]!.content).toContain("turn 89 of");
    expect(chats[1]!.content).not.toContain("turn 89 of");
  });
});

describe("what stays closed", () => {
  it("a page with a credential keeps its chunk for a caller whose answer is scanned", async () => {
    const tenant = rowOf(await call("search", { q: "harbour crane login key" }, { authInfo: { token: "t", clientId: "r", scopes: ["read"], isPublic: false } }), "keys");
    expect(JSON.stringify(tenant)).not.toContain(SECRET);
    for (const row of tenant) expect(row.content).not.toContain("[…]");
  });

  it("another source, a removed page and a failed read add no text", async () => {
    const e = fx.storage.engine();
    const hit = { chunkId: "tower_c0", documentId: "tower", content: "as ranked", sourcePath: "page://tower" };
    const q = "boiler warranty lighthouse";
    expect((await withMatchingPassages(e, [hit], q))[0]!.content).toContain(ANSWER);
    expect(await withMatchingPassages(e, [hit], q, { sourceIds: ["elsewhere"] })).toEqual([hit]);
    await e.query("UPDATE documents SET deleted_at=now() WHERE id='tower'");
    try {
      expect(await withMatchingPassages(e, [hit], q)).toEqual([hit]);
    } finally { await e.query("UPDATE documents SET deleted_at=NULL WHERE id='tower'"); }
    const broken = { query: async () => { throw new Error("down"); } } as unknown as typeof e;
    expect(await withMatchingPassages(broken, [hit], q)).toEqual([hit]);
  });

  it("the public path and an excluding search keep the ranked chunk", async () => {
    const pub = await call("search", { q: "boiler warranty lighthouse" }, { isPublic: true });
    expect(JSON.stringify(pub.hits)).not.toContain("14 March 2027");
    const without = rowOf(await call("search", { q: "lighthouse boiler warranty ends -march" }), "tower");
    expect(JSON.stringify(without)).not.toContain("14 March 2027");
  });
});

describe("choosing passages", () => {
  const pieces = (lines: string[]) => lines.map((text) => ({ text: `${text}\n`, run: 0, heading: 0, speaker: null }));
  it("weighs a word by how few paragraphs hold it, in any language", () => {
    const p = pieces(["the the the the", "", "der Vertrag endet im Mai", "", "the rest of the text", "", "the end"]);
    const { shown } = choosePassages(p, "the Vertrag", new Set(), { clear: 30, unclear: 30, share: 0.5 });
    expect([...shown]).toEqual([2]);
    expect(comparedWords("Kündigung kundigung")).toEqual(new Set(["kundig"]));
  });
  it("stays fast on a very long text", () => {
    const p = pieces(Array.from({ length: 4000 }, (_, i) => (i % 2 ? "" : `line ${i} of many words in a long page`)));
    const at = performance.now();
    choosePassages(p, "many words line 77", new Set([0]), { clear: 2500, unclear: 4000, share: 0.15 });
    expect(performance.now() - at).toBeLessThan(500);
  });
});
