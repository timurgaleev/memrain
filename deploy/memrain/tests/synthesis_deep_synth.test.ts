/**
 * deep-synth cadence tests — hermetic, MOCKED SonnetFn (no Bedrock). Covers the
 * default-OFF gate, empty-standing-questions skip, budget pre-flight skip,
 * standing-question derivation from synth_concepts, the happy path (returns
 * syntheses, records spend), and fail-open on model errors.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import type { SearchHit } from "../src/core/search/hybrid.ts";
import { BudgetTracker } from "../src/core/budget.ts";
import { indexDocument } from "../src/core/indexer.ts";
import { registerSource } from "../src/core/sources.ts";
import { deterministicEmbed } from "./det-embed.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-deep-synth-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedConcept(slug: string, title: string, atomCount: number): Promise<void> {
  await engine.query(
    `INSERT INTO synth_concepts
       (concept_slug, title, tier, atom_count, narrative, model_id)
     VALUES ($1, $2, 'theme', $3, 'n', 'fake-nova')`,
    [slug, title, atomCount],
  );
}

const okResponse = JSON.stringify({
  answer: "The corpus favors migration [notes/plan.md].",
  citations: [{ ref: "notes/plan.md", kind: "page" }],
  gaps: [],
});

const fakeSonnet = (text: string, usage = { inputTokens: 100, outputTokens: 50 }): SonnetFn =>
  async () => ({ text, modelId: "eu.anthropic.claude-sonnet-4-6", usage });

// hybridSearch has no offline embedder — inject a deterministic page retriever.
const fakePages =
  (hits: Partial<SearchHit>[] = []) =>
  async (): Promise<SearchHit[]> =>
    hits as SearchHit[];

describe("runDeepSynthPhase", () => {
  it("leaves outside text out of the pages it gathers", async () => {
    const embedFn = (t: string) => Promise.resolve(deterministicEmbed(t));
    await registerSource(engine, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
    await indexDocument(storage, { sourcePath: "mail://1", text: "# Mail\n\nThe warehouse moves to Leeds.", sourceId: "mail" }, { embedFn });
    await indexDocument(storage, { sourcePath: "notes/plan.md", text: "# Plan\n\nThe warehouse moves to York." }, { embedFn });
    const hits = (await engine.query<{ chunkId: string; documentId: string; sourcePath: string; content: string }>(
      `SELECT c.id::text AS "chunkId", d.id AS "documentId", d.source_path AS "sourcePath", c.content
         FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY d.source_path`,
    )).rows.map(r => ({ ...r, title: null, score: 1, intent: "topic" }) as SearchHit);
    expect(hits.map(h => h.sourcePath)).toEqual(["mail://1", "notes/plan.md"]);
    const prompts: string[] = [];
    const sonnet: SonnetFn = async (input) => {
      prompts.push(JSON.stringify(input));
      return { text: okResponse, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50 } };
    };
    const r = await runDeepSynthPhase(storage, { questions: ["Where does the warehouse move?"], sonnetFn: sonnet, pagesFn: async () => hits });
    expect(r.syntheses[0]!.pagesGathered).toBe(1);
    expect(prompts.join("\n")).toContain("York");
    expect(prompts.join("\n")).not.toContain("Leeds");
  });

  // Value: protects=a page that opts out of model reads (model-read-opt-out.ts) never reaches this phase's model; fails_when=the phase's selection stops applying the shared predicate; why_new=only quarantine was covered; seam=none
  it("leaves a page that opts out of model reads out of the pages it gathers", async () => {
    const embedFn = (t: string) => Promise.resolve(deterministicEmbed(t));
    await indexDocument(storage, { sourcePath: "notes/held.md", text: "---\nfacts_extraction: false\n---\n# Held\n\nThe warehouse moves to Leeds." }, { embedFn });
    await indexDocument(storage, { sourcePath: "notes/plan.md", text: "# Plan\n\nThe warehouse moves to York." }, { embedFn });
    const hits = (await engine.query<{ chunkId: string; documentId: string; sourcePath: string; content: string }>(
      `SELECT c.id::text AS "chunkId", d.id AS "documentId", d.source_path AS "sourcePath", c.content
         FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY d.source_path`,
    )).rows.map(r => ({ ...r, title: null, score: 1, intent: "topic" }) as SearchHit);
    const prompts: string[] = [];
    const sonnet: SonnetFn = async (input) => {
      prompts.push(JSON.stringify(input));
      return { text: okResponse, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50 } };
    };
    const r = await runDeepSynthPhase(storage, { questions: ["Where does the warehouse move?"], sonnetFn: sonnet, pagesFn: async () => hits });
    expect(r.syntheses[0]!.pagesGathered).toBe(1);
    expect(prompts.join("\n")).toContain("York");
    expect(prompts.join("\n")).not.toContain("Leeds");
  });

  it("retains quote diagnostics from the shared think path", async () => {
    const result = await runDeepSynthPhase(storage, {
      questions: ["What is the project?"],
      sonnetFn: fakeSonnet(JSON.stringify({ answer: '"I will launch a secret moon project".', citations: [], gaps: [] })),
      pagesFn: fakePages([{ sourcePath: "notes/plan.md", content: "The project improves warehouse logistics." }]),
    });
    expect(result.syntheses).toHaveLength(1);
    expect(result.syntheses[0]!.synthesis.answer).toContain("[unverified]");
    expect(result.syntheses[0]!.unverified_quotes).toEqual([{ text: "I will launch a secret moon project", reason: "quote_not_in_evidence" }]);
  });
  it("is default-OFF without MEMRAIN_DEEP_SYNTH and no injected sonnetFn", async () => {
    const prev = process.env.MEMRAIN_DEEP_SYNTH;
    delete process.env.MEMRAIN_DEEP_SYNTH;
    try {
      const r = await runDeepSynthPhase(storage, { questions: ["what is the plan?"] });
      expect(r.ran).toBe(false);
      expect(r.reason).toContain("MEMRAIN_DEEP_SYNTH");
      expect(r.syntheses).toEqual([]);
    } finally {
      if (prev !== undefined) process.env.MEMRAIN_DEEP_SYNTH = prev;
    }
  });

  it("runs (ran=true) with 0 questions when none supplied and synth_concepts is empty", async () => {
    const r = await runDeepSynthPhase(storage, {
      sonnetFn: fakeSonnet(okResponse),
      pagesFn: fakePages(),
    });
    expect(r.ran).toBe(true);
    expect(r.questionsAsked).toBe(0);
    expect(r.syntheses).toEqual([]);
    expect(r.reason).toContain("no standing questions");
  });

  it("injected sonnetFn bypasses the gate and returns syntheses (happy path)", async () => {
    const r = await runDeepSynthPhase(storage, {
      questions: ["what is the plan?"],
      sonnetFn: fakeSonnet(okResponse),
      pagesFn: fakePages([{ sourcePath: "notes/plan.md", content: "the plan is to migrate" }]),
    });
    expect(r.ran).toBe(true);
    expect(r.questionsAsked).toBe(1);
    expect(r.syntheses).toHaveLength(1);
    expect(r.syntheses[0]!.question).toBe("what is the plan?");
    expect(r.syntheses[0]!.synthesis.answer).toContain("migration");
    expect(r.syntheses[0]!.pagesGathered).toBe(1);
    expect(r.spentUsd).toBeGreaterThan(0);
    expect(r.budgetExhausted).toBe(false);
  });

  it("saves each synthesis as its standing page and rewrites it when its evidence changed", async () => {
    const run = (plan: string) => runDeepSynthPhase(storage, {
      questions: ["what is the plan?"],
      sonnetFn: fakeSonnet(okResponse),
      pagesFn: fakePages([{ sourcePath: "notes/plan.md", content: plan }]),
      persistSourceId: "default",
    });
    expect((await run("the plan is to migrate")).saved).toEqual(["synthesis/what-is-the-plan"]);
    expect((await run("the plan is to migrate in May")).saved).toEqual(["synthesis/what-is-the-plan"]);
    const rows = await engine.query<{ slug: string; versions: number }>(
      `SELECT p.slug, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions
         FROM pages p WHERE p.slug LIKE 'synthesis/%' AND p.deleted_at IS NULL`,
    );
    expect(rows.rows.map((r) => r.slug)).toEqual(["synthesis/what-is-the-plan"]);
    const page = await getPage(storage, "synthesis/what-is-the-plan");
    expect(page!.markdown_body).toContain("The corpus favors migration");
    expect((await runDeepSynthPhase(storage, {
      questions: ["what is the plan?"], sonnetFn: fakeSonnet(okResponse), pagesFn: fakePages([]),
    })).saved).toEqual([]);
  });

  it("derives standing questions from top synth_concepts titles when none supplied", async () => {
    await seedConcept("c-low", "Low salience concept", 2);
    await seedConcept("c-high", "High salience concept", 50);
    const seen: string[] = [];
    const spy: SonnetFn = async (input) => {
      seen.push(input.user);
      return { text: okResponse, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 10, outputTokens: 5 } };
    };
    const r = await runDeepSynthPhase(storage, {
      sonnetFn: spy,
      pagesFn: fakePages(),
      maxQuestions: 1,
    });
    // atom_count DESC — the high-salience concept becomes the standing question.
    expect(r.questionsAsked).toBe(1);
    expect(r.syntheses).toHaveLength(1);
    expect(r.syntheses[0]!.question).toBe("High salience concept");
    expect(seen[0]).toContain("High salience concept");
  });

  it("spends nothing, and does not search either, when its limit is 0", async () => {
    process.env.MEMRAIN_DEEP_SYNTH_BUDGET_USD = "0";
    try {
      let asked = 0;
      const r = await runDeepSynthPhase(storage, { questions: ["Q?"], sonnetFn: async () => { asked++; throw new Error("no"); }, pagesFn: async () => { asked++; return []; } });
      expect(asked).toBe(0);
      expect(r).toMatchObject({ spentUsd: 0, budgetExhausted: true });
    } finally {
      delete process.env.MEMRAIN_DEEP_SYNTH_BUDGET_USD;
    }
  });

  it("skips before spending when the budget can't fit one question (pre-flight)", async () => {
    let called = false;
    const spy: SonnetFn = async () => {
      called = true;
      return { text: okResponse, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const r = await runDeepSynthPhase(storage, {
      questions: ["q1", "q2"],
      sonnetFn: spy,
      pagesFn: fakePages(),
      maxBudgetUsd: 0.0000001,
    });
    expect(called).toBe(false);
    expect(r.questionsAsked).toBe(0);
    expect(r.budgetExhausted).toBe(true);
    expect(r.spentUsd).toBe(0);
    expect(r.syntheses).toEqual([]);
  });

  it("stops after a question tips the shared budget ceiling (partial progress kept)", async () => {
    // The conservative pre-flight prices one question at ~$0.0375 (fixed 20K-char
    // evidence allowance). A cap just above one estimate lets the FIRST question
    // run and records its actual (tiny) spend; the SECOND pre-flight then adds the
    // recorded spend to the next estimate, exceeds the cap, and stops the loop.
    const budget = new BudgetTracker(0.0376, "deep-synth-test");
    const r = await runDeepSynthPhase(storage, {
      questions: ["q1", "q2", "q3"],
      sonnetFn: fakeSonnet(okResponse),
      pagesFn: fakePages(),
      budget,
      modelId: "eu.anthropic.claude-sonnet-4-6",
    });
    expect(r.syntheses).toHaveLength(1);
    expect(r.budgetExhausted).toBe(true);
    expect(r.spentUsd).toBeGreaterThan(0);
  });

  it("fails open: a model error skips that question rather than throwing", async () => {
    const boom: SonnetFn = async () => {
      throw new Error("bedrock exploded");
    };
    const r = await runDeepSynthPhase(storage, {
      questions: ["q1"],
      sonnetFn: boom,
      pagesFn: fakePages(),
    });
    expect(r.ran).toBe(true);
    expect(r.questionsAsked).toBe(1);
    expect(r.syntheses).toEqual([]);
  });

  it("tolerates unparseable model output (no synthesis, spend still recorded)", async () => {
    const r = await runDeepSynthPhase(storage, {
      questions: ["q1"],
      sonnetFn: fakeSonnet("sorry, I cannot help"),
      pagesFn: fakePages(),
    });
    expect(r.ran).toBe(true);
    expect(r.syntheses).toEqual([]);
    expect(r.spentUsd).toBeGreaterThan(0);
  });

  it("stops before the next question once its signal aborts", async () => {
    const c = new AbortController();
    let calls = 0;
    const abortingSonnet: SonnetFn = async () => {
      calls++;
      c.abort("lock_stolen");
      return { text: okResponse, modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50 } };
    };
    const r = await runDeepSynthPhase(storage, {
      questions: ["first?", "second?", "third?"],
      sonnetFn: abortingSonnet,
      pagesFn: fakePages(),
      signal: c.signal,
    });
    expect(calls).toBe(1);
    expect(r.questionsAsked).toBe(1);
  });
});

// Value: protects=deep-synth invokes the model it budgets for (MEMRAIN_DEEP_MODEL); fails_when=the live Sonnet call drops the resolved deep model and falls to MEMRAIN_FACTS_MODEL; why_new=every other case injects sonnetFn, so the live call path was never exercised; seam=none
// no_claim=Bedrock is a prototype spy; real model access is not exercised
describe("runDeepSynthPhase live call", () => {
  it("calls Bedrock with MEMRAIN_DEEP_MODEL, not MEMRAIN_FACTS_MODEL", async () => {
    const { BedrockRuntimeClient } = await import("@aws-sdk/client-bedrock-runtime");
    const { spyOn } = await import("bun:test");
    const prev = { synth: process.env.MEMRAIN_DEEP_SYNTH, deep: process.env.MEMRAIN_DEEP_MODEL, facts: process.env.MEMRAIN_FACTS_MODEL };
    process.env.MEMRAIN_DEEP_SYNTH = "1";
    process.env.MEMRAIN_DEEP_MODEL = "eu.anthropic.claude-sonnet-5-5";
    process.env.MEMRAIN_FACTS_MODEL = "eu.anthropic.claude-sonnet-4-6";
    const send = spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation((async () => ({
      output: { message: { role: "assistant", content: [{ text: okResponse }] } },
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "end_turn",
    })) as never);
    try {
      await runDeepSynthPhase(storage, { questions: ["what is the plan?"], pagesFn: fakePages() });
      const models = send.mock.calls.map(([cmd]) => (cmd as { input: { modelId?: string } }).input.modelId);
      expect(models.length).toBeGreaterThan(0);
      expect(new Set(models)).toEqual(new Set(["eu.anthropic.claude-sonnet-5-5"]));
    } finally {
      send.mockRestore();
      for (const [k, v] of [["MEMRAIN_DEEP_SYNTH", prev.synth], ["MEMRAIN_DEEP_MODEL", prev.deep], ["MEMRAIN_FACTS_MODEL", prev.facts]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});
