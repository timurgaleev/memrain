/**
 * A long search answer comes in parts an agent's client shows whole
 * (src/mcp/answer-fit.ts), and the next part does not pay the reranker again.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { openRankFixture, type RankFixture } from "./rank-flags-fixture.ts";
import type { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { makeMcpHandler } from "../src/mcp/http_transport.ts";
import { DEFAULT_ANSWER_BYTES, MAX_ANSWER_BYTES, fitAnswer } from "../src/mcp/answer-fit.ts";
import { frameExternal } from "../src/core/trust-frame.ts";
import { cachedRerank } from "../src/core/search/rerank-cache.ts";

type Row = { chunkId: string; content: string; truncated?: boolean; full?: string };
interface Answer { ok: boolean; hits: Row[]; more?: { rows: string; pages?: string[]; next?: { tool: string; arguments: Record<string, unknown> } } }

const textOf = (r: { content: Array<{ text: string }> }) => r.content[0]!.text;

describe("long answers over MCP", () => {
  let fx: RankFixture;
  let storage: Storage;
  const call = async (args: Record<string, unknown>, fit = true) => {
    const r = await dispatchTool(storage, { name: "search", arguments: args }, { embedQuery: deterministicEmbedQuery, fitAnswer: fit });
    return { text: textOf(r), isError: r.isError === true, body: JSON.parse(textOf(r)) as Answer };
  };

  beforeAll(async () => {
    fx = await openRankFixture(Array.from({ length: 60 }, (_, i) => ({
      id: `orchard_${i}`, path: `page://notes/orchard-${i}`, title: `Orchard ${i}`,
      // Its own words, so near-duplicate removal keeps every page.
      chunks: [`orchard harvest ${Array.from({ length: 200 }, (_, j) => `w${i}x${j}ü`).join(" ")}`],
    })));
    storage = fx.storage;
  });
  afterAll(async () => { await fx.close(); });

  it("keeps a part under the size, and the parts join with no gap and no repeat", async () => {
    const q = { q: "orchard harvest", k: 50, mode: "tokenmax" };
    const whole = await call(q, false);
    expect(whole.body.hits.length).toBeGreaterThan(40);
    expect(Buffer.byteLength(whole.text)).toBeGreaterThan(MAX_ANSWER_BYTES);
    expect(whole.body.more).toBeUndefined();

    const seen: string[] = [];
    let args: Record<string, unknown> | undefined = q;
    let parts = 0;
    while (args) {
      const part = await call(args);
      expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
      seen.push(...part.body.hits.map((h) => h.chunkId));
      expect(part.body.hits.some((h) => h.truncated)).toBe(false);
      args = part.body.more?.next?.arguments;
      parts++;
    }
    expect(parts).toBeGreaterThan(1);
    expect(seen).toEqual(whole.body.hits.map((h) => h.chunkId));
  });

  it("a call that names no size gets the smaller one and is told which pages are left", async () => {
    const part = await call({ q: "orchard harvest" });
    expect(Buffer.byteLength(part.text)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(part.body.more!.rows).toMatch(/^1-\d+ of 20/);
    expect(part.body.more!.pages!.length).toBeGreaterThan(0);
    expect(part.body.more!.next!.tool).toBe("search");
  });

  it("refuses a cursor it did not give out", async () => {
    const r = await call({ q: "orchard harvest", cursor: "abc" });
    expect(r.isError).toBe(true);
  });

  it("cuts over /mcp, and not for a program that asks for whole answers", async () => {
    const handle = makeMcpHandler({ storage });
    const ask = async (headers: Record<string, string>) => {
      const res = await handle(new Request("http://x/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search", arguments: { q: "orchard harvest" } } }) }));
      return JSON.parse(textOf(((await res.json()) as { result: { content: Array<{ text: string }> } }).result)) as Answer;
    };
    const cut = await ask({});
    const whole = await ask({ "x-memrain-answer": "whole" });
    expect(cut.more).toBeDefined();
    expect(whole.more).toBeUndefined();
    expect(whole.hits.length).toBeGreaterThan(cut.hits.length);
  });
});

describe("one row larger than an answer", () => {
  it("keeps its start inside its frame and names the page", () => {
    const row = { chunkId: "a", sourcePath: "page://notes/long", source_id: "default", content: frameExternal("word ".repeat(20_000)) };
    const text = fitAnswer("search", { q: "x" }, JSON.stringify({ ok: true, hits: [row, { ...row, chunkId: "b" }] }), 0, false);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    const out = JSON.parse(text) as Answer;
    expect(out.hits.length).toBe(1);
    expect(out.hits[0]!.truncated).toBe(true);
    expect(out.hits[0]!.full).toBe('page_get {"slug":"notes/long","source_id":"default"}');
    expect(out.hits[0]!.content.endsWith("</external_content>")).toBe(true);
    expect(out.more!.next!.arguments["cursor"]).toBe("rows:1");
  });
});

describe("the reranker's order is kept for the next part", () => {
  const hits = ["a", "b", "c"].map((id, i) => ({ chunkId: id, documentId: id, score: 3 - i, payload: { content: `text ${id}`, title: null, sourcePath: id } }));
  const reversed = async () => [...hits].reverse().map((h, i) => ({ ...h, score: 3 - i, relevance: 1 - i / 10 }));

  it("asks once for the same question and candidates, again for a changed text", async () => {
    let asked = 0;
    const rank = async () => { asked++; return reversed(); };
    const first = await cachedRerank("m", "q-once", hits, rank, () => {});
    expect(await cachedRerank("m", "q-once", hits, rank, () => {})).toEqual(first);
    expect(asked).toBe(1);
    await cachedRerank("m", "q-once", [{ ...hits[0]!, payload: { ...hits[0]!.payload, content: "changed" } }, hits[1]!, hits[2]!], rank, () => {});
    expect(asked).toBe(2);
  });

  it("does not keep a failed call", async () => {
    let asked = 0;
    let failures = 0;
    const fail = async (onFailure: () => void) => { asked++; onFailure(); return [...hits]; };
    await cachedRerank("m", "q-fail", hits, fail, () => { failures++; });
    await cachedRerank("m", "q-fail", hits, fail, () => { failures++; });
    expect([asked, failures]).toEqual([2, 2]);
  });
});
