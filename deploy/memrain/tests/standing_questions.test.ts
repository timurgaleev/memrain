/**
 * Saved questions and pinned answers beside deep synthesis.
 *
 * Value: protects=the summaries of topics answer no saved question and give no place to one, and an answer the
 * owner pinned is neither asked again (no spend) nor overwritten, also when pinned mid-run;
 * fails_when=a saved question is paid for from the topics' limit, crowds topics out, or a pinned page is rewritten.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import {
  addStandingQuestion,
  listStandingQuestions,
  pinStandingAnswer,
  refuseIfPinned,
  removeStandingQuestion,
  StandingAnswerPinned,
  StandingQuestionError,
} from "../src/core/synthesis/standing-questions.ts";
import { persistThinkSynthesis } from "../src/core/synthesis/think-persist.ts";
import type { ThinkResult } from "../src/core/synthesis/think.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { runOwnerReview } from "../src/commands/owner-review.ts";
import type { SearchHit } from "../src/core/search/hybrid.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;
let asked: string[] = [];

const ok = JSON.stringify({ answer: "Fresh answer [notes/plan.md].", citations: [{ ref: "notes/plan.md", kind: "page" }], gaps: [] });
const sonnet: SonnetFn = async (input) => {
  asked.push(/Question: (.*)/.exec(input.user)?.[1] ?? input.user.slice(0, 80));
  return { text: ok, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50 } };
};
const pagesFn = async (): Promise<SearchHit[]> => [{ chunkId: "c1", documentId: "d1", sourcePath: "notes/plan.md", title: "Plan", content: "The plan.", score: 1, intent: "topic" } as SearchHit];

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-standing-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
  asked = [];
  await engine.query(`INSERT INTO synth_concepts (concept_slug, title, tier, atom_count, narrative, model_id) VALUES ('hiring', 'Hiring', 'theme', 9, 'n', 'm')`);
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("standing questions", () => {
  it("adds, lists, removes, and refuses an empty question", async () => {
    const q = await addStandingQuestion(engine, "  Who owns   billing? ");
    expect(q).toEqual({ slug: "synthesis/who-owns-billing", question: "Who owns billing?", pinned: false, answered: false, removed: false, answered_at: null, quiet: false });
    expect((await listStandingQuestions(engine)).map((x) => x.slug)).toEqual(["synthesis/who-owns-billing"]);
    await expect(addStandingQuestion(engine, "???")).rejects.toBeInstanceOf(StandingQuestionError);
    expect(await removeStandingQuestion(engine, "Who owns billing?")).toBe(true);
    expect(await listStandingQuestions(engine)).toEqual([]);
  });

  it("the local CLI adds, pins and lists, and refuses a pin of an unknown question to unpin", async () => {
    const out: string[] = [];
    const log = console.log;
    console.log = (line: string) => { out.push(line); };
    try {
      expect(await runOwnerReview({ cmd: "standing", sub: "add", args: ["Who", "owns", "billing?"], storage })).toBe(0);
      expect(await runOwnerReview({ cmd: "standing", sub: "pin", args: ["Who owns billing?"], storage })).toBe(0);
      expect(await runOwnerReview({ cmd: "standing", sub: "list", args: [], storage })).toBe(0);
      expect(await runOwnerReview({ cmd: "standing", sub: "unpin", args: ["Something else"], storage })).toBe(2);
      expect(await runOwnerReview({ cmd: "standing", sub: "nope", args: [], storage })).toBe(2);
    } finally {
      console.log = log;
    }
    expect(JSON.parse(out[2]!).questions).toEqual([{ slug: "synthesis/who-owns-billing", question: "Who owns billing?", pinned: true, answered: false, removed: false, answered_at: null, quiet: false }]);
  });

  it("leaves every saved question to the step that answers them, a topic of the same name too, and keeps the topics' places", async () => {
    await engine.query(`INSERT INTO synth_concepts (concept_slug, title, tier, atom_count, narrative, model_id) VALUES ('office', 'Office', 'theme', 12, 'n', 'm')`);
    for (const q of ["Office", "Who owns billing?", "Q two", "Q three"]) await addStandingQuestion(engine, q);
    const r = await runDeepSynthPhase(storage, { sonnetFn: sonnet, pagesFn, maxQuestions: 1, persistSourceId: "default" });
    expect(asked).toEqual(["Hiring"]);
    expect(r.saved).toEqual(["synthesis/hiring"]);
  });

  it("never asks or rewrites a pinned answer, derived questions included", async () => {
    await putPage(storage, { slug: "synthesis/hiring", title: "Hiring", markdown_body: "The owner's kept answer.", source_id: "default", written_by: "think", written_by_principal: "operator" });
    expect((await pinStandingAnswer(engine, "Hiring", true))?.pinned).toBe(true);
    const r = await runDeepSynthPhase(storage, { sonnetFn: sonnet, pagesFn, maxQuestions: 5, persistSourceId: "default" });
    expect(r.questionsAsked).toBe(0);
    expect(asked).toEqual([]);
    expect((await getPage(storage, "synthesis/hiring"))?.markdown_body).toBe("The owner's kept answer.");
    expect((await pinStandingAnswer(engine, "Hiring", false))?.pinned).toBe(false);
    expect(await pinStandingAnswer(engine, "Never listed", false)).toBeNull();
    // Off the list, it is a topic like the others.
    await removeStandingQuestion(engine, "Hiring");
    const again = await runDeepSynthPhase(storage, { sonnetFn: sonnet, pagesFn, maxQuestions: 5, persistSourceId: "default" });
    expect(again.saved).toEqual(["synthesis/hiring"]);
  });

  it("the save itself refuses a pinned answer under the pin lock, in its own transaction", async () => {
    await putPage(storage, { slug: "synthesis/hiring", title: "Hiring", markdown_body: "Kept.", source_id: "default", written_by: "think", written_by_principal: "operator" });
    await pinStandingAnswer(engine, "Hiring", true);
    const result = { ran: true, synthesisStatus: "ok", pagesGathered: 1, takesGathered: 0, spentUsd: 0, modelId: "m", budgetExhausted: false,
      synthesis: { answer: "New [notes/plan.md].", citations: [{ ref: "notes/plan.md", kind: "page" }], gaps: [] } } as unknown as ThinkResult;
    await expect(persistThinkSynthesis(storage, { question: "Hiring", result, sourceId: "default", slug: "synthesis/hiring",
      withinWrite: (tx) => refuseIfPinned(tx, "synthesis/hiring") })).rejects.toBeInstanceOf(StandingAnswerPinned);
    expect((await getPage(storage, "synthesis/hiring"))?.markdown_body).toBe("Kept.");
  });

  it("keeps the answer when the owner pins it while the question runs", async () => {
    await putPage(storage, { slug: "synthesis/hiring", title: "Hiring", markdown_body: "Old answer.", source_id: "default", written_by: "think", written_by_principal: "operator" });
    const pinning: SonnetFn = async (input) => {
      await pinStandingAnswer(engine, "Hiring", true);
      return sonnet(input);
    };
    const r = await runDeepSynthPhase(storage, { sonnetFn: pinning, pagesFn, maxQuestions: 5, persistSourceId: "default" });
    expect(r.questionsAsked).toBe(1);
    expect(r.saved).toEqual([]);
    expect((await getPage(storage, "synthesis/hiring"))?.markdown_body).toBe("Old answer.");
  });
});
