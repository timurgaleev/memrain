/**
 * What the reranked window keeps of the earlier stages (stages/pipeline.ts
 * rerankWindow): the model's relevance is weighed with the source weight and
 * the rank priors, a failed call is reported and leaves the fused order alone,
 * and an order without scores (the Haiku rerank) is taken as it is. The
 * reranker is a stub function: no Bedrock.
 */
import { describe, expect, it } from "bun:test";
import type { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { rerank } from "../src/core/search/two-pass.ts";
import { rerankWindow, stageContext } from "../src/core/search/stages/pipeline.ts";
import type { Hit, RerankOutcome, StageInput } from "../src/core/search/stages/types.ts";
import { classifyQuerySuggestions } from "../src/core/search/query-intent.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { SourceKind } from "../src/core/sources.ts";
import { useStubLedger } from "./helpers/stub-ledger.ts";

useStubLedger();

const noDb = { query: async () => { throw new Error("no database here"); } } as unknown as Engine;

const hit = (slug: string, score: number, source_kind: SourceKind): Hit => ({
  chunkId: slug, documentId: slug, score,
  payload: { content: `${slug} text`, title: slug, sourcePath: `page://${slug}`, source_id: "default", source_kind },
});

/** A reranker that gives each row the relevance named here. */
const scoring = (relevance: Record<string, number>) => async (_q: string, window: Hit[]): Promise<Hit[]> =>
  window
    .map((h) => (h.chunkId in relevance ? { ...h, relevance: relevance[h.chunkId]! } : h))
    .sort((a, b) => (b.relevance ?? -1) - (a.relevance ?? -1))
    .map((h, i) => ({ ...h, score: window.length - i }));

async function run(
  hits: Hit[],
  rerankFn: Parameters<typeof rerankWindow>[2],
  gate?: StageInput["rerankGate"],
): Promise<{ order: string[]; scores: number[]; outcomes: RerankOutcome[] }> {
  const outcomes: RerankOutcome[] = [];
  const query = "insurance renewal terms";
  const out = await rerankWindow(hits, stageContext({
    engine: noDb, query, intent: "topic", opts: {}, detailResolved: "medium",
    suggestions: classifyQuerySuggestions(query),
    k: 3, structural: false, graphFloorRatio: undefined, graphSignalsOn: false, backlinkBoostOn: false,
    rerankWanted: true, explainAcc: null,
    ...(gate ? { rerankGate: gate } : {}),
    onRerank: (o) => outcomes.push(o),
  }), rerankFn);
  return { order: out.map((h) => h.chunkId), scores: out.map((h) => h.score), outcomes };
}

const note = hit("notes/insurance", 3, "vault");
const mail = hit("mail/insurance", 2, "mailbox");
const other = hit("notes/other", 1, "vault");

describe("rerankWindow weighs the model's relevance", () => {
  // Value: protects=an outside mail does not pass the owner's note on a hair of text relevance;
  // fails_when=the reranked order drops the source weight fusion had applied.
  it("puts the note above a mail that is only as good", async () => {
    const r = await run([note, mail, other], scoring({ "mail/insurance": 0.82, "notes/insurance": 0.8, "notes/other": 0.1 }));
    expect(r.order).toEqual(["notes/insurance", "mail/insurance", "notes/other"]);
    expect(r.scores).toEqual([3, 2, 1]);
    expect(r.outcomes).toEqual([{ outcome: "ran", pinned: 0 }]);
  });

  it("keeps a clearly better mail first", async () => {
    const r = await run([note, mail, other], scoring({ "mail/insurance": 0.9, "notes/insurance": 0.3, "notes/other": 0.1 }));
    expect(r.order).toEqual(["mail/insurance", "notes/insurance", "notes/other"]);
  });

  it("keeps the rows the model left out behind the ones it scored", async () => {
    const r = await run([note, mail, other], scoring({ "mail/insurance": 0.2 }));
    expect(r.order).toEqual(["mail/insurance", "notes/insurance", "notes/other"]);
  });

  it("still pins the relational page to the head afterwards", async () => {
    const r = await run([note, mail, other], scoring({ "mail/insurance": 0.9, "notes/insurance": 0.3, "notes/other": 0.1 }),
      { relationalPages: new Set(["default:notes/other"]) });
    expect(r.order[0]).toBe("notes/other");
    expect(r.outcomes[0]!.pinned).toBe(1);
  });

  it("takes an order without scores as it is", async () => {
    const r = await run([note, mail, other], async (_q, w) => [w[1]!, w[0]!, w[2]!].map((h, i) => ({ ...h, score: 3 - i })));
    expect(r.order).toEqual(["mail/insurance", "notes/insurance", "notes/other"]);
  });
});

describe("the window the reranker sees", () => {
  // Value: protects=the best answer can come from below the cutoff; fails_when=the model is shown only the k rows
  // that would be returned, or the rows behind the window lose their place.
  it("is wider than the result, so a hit fused below k can come first", async () => {
    const saved = process.env.MEMRAIN_RERANK_WINDOW;
    const hits = [1, 2, 3, 4, 5, 6].map((n) => hit(`notes/n${n}`, 7 - n, "vault"));
    const seen: number[] = [];
    const best = async (q: string, w: Hit[]) => { seen.push(w.length); return scoring({ "notes/n5": 0.9 })(q, w); };
    try {
      process.env.MEMRAIN_RERANK_WINDOW = "5";
      // k is 3: n5 would not have been returned.
      expect((await run(hits, best)).order).toEqual(["notes/n5", "notes/n1", "notes/n2", "notes/n3", "notes/n4", "notes/n6"]);
      // Never narrower than k.
      process.env.MEMRAIN_RERANK_WINDOW = "1";
      expect((await run(hits, best)).order.slice(0, 3)).toEqual(["notes/n1", "notes/n2", "notes/n3"]);
      expect(seen).toEqual([5, 3]);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_RERANK_WINDOW;
      else process.env.MEMRAIN_RERANK_WINDOW = saved;
    }
  });
});

describe("rerankWindow when the call failed", () => {
  // Value: protects=callers can tell a fused order from a reranked one; fails_when=a failure reads "ran".
  it("reports the failure and leaves the fused order unweighed", async () => {
    // The mail leads the fused order with its weight already applied; a second weight would drop it.
    const r = await run([{ ...mail, score: 3 }, { ...note, score: 2 }], async (_q, w, onFailure) => {
      onFailure();
      return [...w];
    });
    expect(r.order).toEqual(["mail/insurance", "notes/insurance"]);
    expect(r.scores).toEqual([3, 2]);
    expect(r.outcomes).toEqual([{ outcome: "failed", pinned: 0 }]);
  });

  it("a window of one is no work, not a failure", async () => {
    expect((await run([note], async (_q, w) => w)).outcomes).toEqual([{ outcome: "no_work", pinned: 0 }]);
  });
});

describe("Haiku rerank", () => {
  // Value: protects=an answer that ranks nothing is a failure; fails_when=it is cached as a reranked order.
  it("reports an answer without one usable index", async () => {
    for (const [text, failures] of [["[]", 1], ["[99]", 1], ["I cannot rank these.", 1], ["[1,0]", 0]] as const) {
      const client = { send: async () => ({ output: { message: { content: [{ text }] } } }) } as unknown as BedrockRuntimeClient;
      const seen: unknown[] = [];
      const out = await rerank("insurance", [note, mail], { client, onFailure: (e) => { seen.push(e); } });
      expect([text, seen.length]).toEqual([text, failures]);
      expect(out.map((h) => h.chunkId)).toEqual(failures ? ["notes/insurance", "mail/insurance"] : ["mail/insurance", "notes/insurance"]);
    }
  });
});
