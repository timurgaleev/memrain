/**
 * The owner's saved questions, answered overnight.
 *
 * Value: protects=each question keeps one page, a quiet night asks no model, and an answer is never written from a
 * source somebody else holds; fails_when=an unchanged question is paid for, questions without Latin letters share a
 * page, or the questions of the old setting are lost or come back after a removal; why_new=the step asked every
 * question every night; seam=the model is injected.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { deterministicEmbed } from "./det-embed.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { deletePage, getPage, putPage } from "../src/core/pages.ts";
import { keepNightAsBeforeUpdate } from "../src/core/night-at-update.ts";
import { writeSettings } from "../src/core/settings-write.ts";
import { registerSource } from "../src/core/sources.ts";
import { autoThinkPhase } from "../src/core/synthesis/auto-think.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import { addStandingQuestion, listStandingQuestions, pinStandingAnswer, refreshStandingQuestion, removeStandingQuestion } from "../src/core/synthesis/standing-questions.ts";
import { savedQuestions } from "../src/http/saved-questions.ts";

setDefaultTimeout(180_000);
const KEYS = ["MEMRAIN_AUTO_THINK", "MEMRAIN_AUTO_THINK_QUESTIONS", "MEMRAIN_AUTO_THINK_BUDGET_USD", "MEMRAIN_DEEP_SYNTH", "MEMRAIN_KEYWORD_ONLY"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`saved questions (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let e: Engine;
  let prompts: string[] = [];
  const model: SonnetFn = async (input) => {
    prompts.push(JSON.stringify(input));
    return { text: JSON.stringify({ answer: `Answer ${prompts.length}.`, citations: [], gaps: [] }), modelId: "eu.anthropic.claude-sonnet-5-5", usage: { inputTokens: 2000, outputTokens: 300 } };
  };
  const night = (opts: object = {}) => autoThinkPhase(db.storage, { sonnetFn: model, embedFn: null, cooldownHours: 0, ...opts });
  const note = async (slug: string, source: string, text: string) => {
    const markdown_body = `Who owns billing now: ${text}.`;
    await putPage(db.storage, { slug, type: "note", title: "Billing", markdown_body, source_id: source });
    await indexPageIntoSearch(db.storage, { slug, title: "Billing", markdown_body, source_id: source }, { embedFn: async (t) => deterministicEmbed(t) });
  };
  const ask = async (body?: object) => {
    const r = await savedQuestions(new Request("http://x/", body ? { method: "POST", body: JSON.stringify(body) } : {}), e);
    return { status: r.status, body: await r.json() as { on: boolean; error?: string; questions: Array<{ question: string; slug: string; answered: boolean }> } };
  };

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    for (const s of ["owners", "person-bob"]) await registerSource(e, { id: s, kind: "other", pathPrefix: `/${s}` });
    await e.exec("INSERT INTO members (id) VALUES ('bob')");
    await e.exec("INSERT INTO member_sources (member_id, source_id, kind) VALUES ('bob', 'person-bob', 'mailbox')");
    await note("notes/owner", "owners", "OWNER_ONLY says Anna");
    await note("notes/bob", "person-bob", "BOB_ONLY says Cyd");
  });
  afterAll(() => db.close());
  beforeEach(async () => {
    for (const k of KEYS) delete process.env[k];
    // No search by meaning here: one that fails asks no model.
    process.env.MEMRAIN_KEYWORD_ONLY = "1";
    prompts = [];
    await e.exec("DELETE FROM standing_questions; DELETE FROM pages WHERE slug LIKE 'synthesis/%'; DELETE FROM config WHERE key LIKE 'standing_questions%'; DELETE FROM synth_concepts");
  });
  afterEach(() => { for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

  it("answers from the owner's own notes, on one page, and pays once", async () => {
    await addStandingQuestion(e, "Who owns billing?");
    expect(await night()).toMatchObject({ ran: true, answersWritten: 1, unchanged: 0, errors: [] });
    expect(prompts[0]).toContain("OWNER_ONLY");
    expect(prompts[0]).not.toContain("BOB_ONLY");
    expect(await getPage(db.storage, "synthesis/who-owns-billing")).toMatchObject({ source_id: "default" });
    expect(await night()).toMatchObject({ answersWritten: 0, unchanged: 1, spentUsd: 0 });
    expect(prompts).toHaveLength(1);
    await note("notes/owner", "owners", "OWNER_ONLY says Dee now");
    expect(await night()).toMatchObject({ answersWritten: 1, unchanged: 0 });
    await refreshStandingQuestion(e, "Who owns billing?");
    expect(await night()).toMatchObject({ answersWritten: 1, unchanged: 0 });
    await pinStandingAnswer(e, "Who owns billing?", true);
    await refreshStandingQuestion(e, "Who owns billing?");
    expect(await night()).toMatchObject({ questionsConsidered: 0, answersWritten: 0 });
  });

  it("leaves a source somebody else holds out of the nightly summaries too", async () => {
    await runDeepSynthPhase(db.storage, { questions: ["Who owns billing?"], sonnetFn: model, persistSourceId: "default" });
    expect(prompts[0]).toContain("OWNER_ONLY");
    expect(prompts[0]).not.toContain("BOB_ONLY");
  });

  it("keeps a list: a page for each question, twenty at most, and a clear answer to what it cannot do", async () => {
    // Two questions without Latin letters, and one in the same words, keep a page each.
    for (const question of ["Кто платит?", "Что нового?", "Кто, платит"]) expect((await ask({ action: "add", question })).status).toBe(200);
    expect((await ask()).body.questions.map((q) => q.question)).toEqual(["Кто, платит", "Что нового?"]);
    expect(new Set((await ask()).body.questions.map((q) => q.slug)).size).toBe(2);
    expect((await ask({ action: "add", question: "?!" })).status).toBe(400);
    expect((await ask({ action: "remove", question: "Not on the list" })).status).toBe(404);
    for (let i = 2; i < 20; i++) await addStandingQuestion(e, `Question ${i}`);
    expect((await ask({ action: "add", question: "One too many" })).body.error).toContain("the most there can be");
  });

  it("keeps what a person did to a question while it was being answered", async () => {
    await addStandingQuestion(e, "Who owns billing?");
    const during = (act: () => Promise<unknown>) => night({ sonnetFn: async (input: Parameters<SonnetFn>[0]) => { await act(); return model(input); }, cooldownHours: 12 });
    expect(await during(() => refreshStandingQuestion(e, "Who owns billing?"))).toMatchObject({ answersWritten: 0, errors: [] });
    // Asked anew: the night after does it, without waiting.
    expect(await night({ cooldownHours: 12 })).toMatchObject({ answersWritten: 1 });
    await addStandingQuestion(e, "What did the bank say?");
    expect(await during(() => removeStandingQuestion(e, "What did the bank say?"))).toMatchObject({ answersWritten: 0, errors: [] });
    expect(await getPage(db.storage, "synthesis/what-did-the-bank-say")).toBeNull();
    // An answer and what it was written from are saved together or not at all.
    await addStandingQuestion(e, "Who pays?");
    await e.exec("ALTER TABLE answer_evidence ADD CONSTRAINT stop CHECK (false) NOT VALID");
    try {
      expect((await night({ cooldownHours: 12 })).errors).toHaveLength(1);
      expect(await getPage(db.storage, "synthesis/who-pays")).toBeNull();
    } finally {
      await e.exec("ALTER TABLE answer_evidence DROP CONSTRAINT stop");
    }
  });

  it("says saved questions are answered only where their own step answers them", async () => {
    process.env.MEMRAIN_DEEP_SYNTH = "1";
    expect((await ask()).body.on).toBe(false);
    process.env.MEMRAIN_AUTO_THINK = "1";
    expect((await ask()).body.on).toBe(true);
    process.env.MEMRAIN_AUTO_THINK_BUDGET_USD = "0";
    expect((await ask()).body.on).toBe(false);
  });

  it("leaves the questions no step answered before the update alone, until the person wants them answered", async () => {
    const update = async (env: NodeJS.ProcessEnv) => {
      await e.exec("DELETE FROM config WHERE key LIKE 'overnight.%'");
      await keepNightAsBeforeUpdate(e, { MEMRAIN_DREAM_SYNTHESIS: "1", ...env });
    };
    for (const q of ["Who owns billing?", "Who owns billing now?", "Who owns billing today?"]) await addStandingQuestion(e, q);
    await update({ MEMRAIN_AUTO_THINK: "1" });
    await keepNightAsBeforeUpdate(e, { MEMRAIN_DREAM_SYNTHESIS: "1", MEMRAIN_AUTO_THINK: "1" });
    expect(await night()).toMatchObject({ answersWritten: 0, spentUsd: 0 });
    expect((await listStandingQuestions(e)).map((q) => q.quiet)).toEqual([true, true, true]);
    await refreshStandingQuestion(e, "Who owns billing?");
    await addStandingQuestion(e, "Who owns billing now?");
    expect(await night()).toMatchObject({ answersWritten: 2 });
    expect((await listStandingQuestions(e)).filter((q) => q.quiet).map((q) => q.question)).toEqual(["Who owns billing today?"]);
    // Saved by a person: the step switched on.
    expect(await writeSettings(e, [{ key: "MEMRAIN_AUTO_THINK", value: "1" }], { via: "cli", who: "ops" }, { env: {} })).toMatchObject({ ok: true });
    expect(await night()).toMatchObject({ answersWritten: 1 });
    await e.exec("DELETE FROM runtime_config WHERE key = 'MEMRAIN_AUTO_THINK'");

    // The summaries answered them before, or the step is off and somebody has yet to switch it on.
    for (const env of [{ MEMRAIN_AUTO_THINK: "1", MEMRAIN_DEEP_SYNTH: "1" }, { MEMRAIN_AUTO_THINK: "1", MEMRAIN_DEEP_SYNTH: "1", MEMRAIN_DREAM_SYNTHESIS: "0" }, {}]) {
      await e.exec("DELETE FROM standing_questions; DELETE FROM pages WHERE slug LIKE 'synthesis/%'");
      await addStandingQuestion(e, "Who owns billing?");
      await update(env);
      expect(await night()).toMatchObject({ answersWritten: 1 });
    }
  });

  it("gives a question with another meaning no page of a removed one, deleted or not", async () => {
    await addStandingQuestion(e, "Revenue > 100?");
    await night();
    await removeStandingQuestion(e, "Revenue > 100?");
    const other = await addStandingQuestion(e, "Revenue < 100?");
    expect(other.answered).toBe(false);
    expect(other.slug).not.toBe("synthesis/revenue-100");
    await removeStandingQuestion(e, "Revenue < 100?");
    await deletePage(db.storage, "synthesis/revenue-100");
    expect((await addStandingQuestion(e, "Revenue = 100?")).removed).toBe(false);
    // The same question finds its answer again.
    expect(await addStandingQuestion(e, "revenue  > 100")).toMatchObject({ slug: "synthesis/revenue-100", removed: true });
  });

  it("acts on the question that was meant, also when another one took its name meanwhile", async () => {
    await e.exec("DELETE FROM pages WHERE slug = 'synthesis/revenue-100'");
    // As if the other request came between the look-up and the change.
    const late = (between: () => Promise<unknown>): Engine => new Proxy(e, { get: (t, k) => k === "transaction"
      ? async (fn: (tx: Engine) => Promise<unknown>) => { await between(); return t.transaction(fn); }
      : typeof Reflect.get(t, k) === "function" ? (Reflect.get(t, k) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, k) });
    for (const act of [removeStandingQuestion, refreshStandingQuestion]) {
      await e.exec("DELETE FROM standing_questions");
      await addStandingQuestion(e, "Revenue > 100?");
      const swap = async () => { await removeStandingQuestion(e, "Revenue > 100?"); await addStandingQuestion(e, "Revenue < 100?"); await e.exec("UPDATE standing_questions SET asked_at = now()"); };
      expect(await act(late(swap), "Revenue > 100?")).toBeFalsy();
      expect((await e.query<{ question: string; asked: boolean }>("SELECT question, asked_at IS NOT NULL AS asked FROM standing_questions")).rows).toEqual([{ question: "Revenue < 100?", asked: true }]);
    }
  });

  it("keeps two questions with the same words and another meaning", async () => {
    await addStandingQuestion(e, "Revenue > 100?");
    const other = await addStandingQuestion(e, "Revenue < 100?");
    await addStandingQuestion(e, "revenue < 100");
    expect((await listStandingQuestions(e)).map((q) => q.question)).toEqual(["Revenue > 100?", "revenue < 100"]);
    expect(other.slug).not.toBe("synthesis/revenue-100");
  });

  it("takes over a question of the old setting once the full list has a place", async () => {
    process.env.MEMRAIN_AUTO_THINK = "1";
    for (let i = 0; i < 19; i++) await addStandingQuestion(e, `Question ${i}`);
    process.env.MEMRAIN_AUTO_THINK_QUESTIONS = "First?,Second?";
    const full = (await ask()).body as { waiting?: string[] };
    expect(full.waiting).toEqual(["Second?"]);
    const after = (await ask({ action: "remove", question: "First?" })).body as { waiting?: string[]; questions: Array<{ question: string }> };
    expect(after.waiting).toBeUndefined();
    expect(after.questions.map((q) => q.question)).toContain("Second?");
    expect(after.questions.map((q) => q.question)).not.toContain("First?");
  });

  it("stays inside the count and the limit of one night", async () => {
    for (let i = 0; i < 7; i++) await addStandingQuestion(e, `Who owns billing in year ${i}?`);
    expect((await night({ maxQuestions: 5, cooldownHours: 12 })).answersWritten).toBe(5);
    expect((await night({ maxQuestions: 5, cooldownHours: 12 })).answersWritten).toBe(2);
    await note("notes/owner", "owners", "OWNER_ONLY says Eve now");
    // 2,000 tokens in and 300 out cost more than the limit allows twice.
    const r = await night({ maxQuestions: 5, budgetUsd: 0.0001 });
    expect(r.budgetExhausted).toBe(true);
    expect(r.answersWritten).toBeLessThanOrEqual(1);
  });

  it("takes over the questions of the old setting once, and leaves them to this step", async () => {
    process.env.MEMRAIN_AUTO_THINK_QUESTIONS = "Who owns billing?, What is late?";
    process.env.MEMRAIN_DEEP_SYNTH = "1";
    await e.query(`INSERT INTO synth_concepts (concept_slug, title, tier, atom_count, narrative, model_id) VALUES ('hiring', 'Hiring', 'theme', 9, 'n', 'm')`);
    // Off: nothing is taken over, so nothing new is asked.
    await savedQuestions(new Request("http://x/"), e);
    expect(await listStandingQuestions(e)).toEqual([]);
    process.env.MEMRAIN_AUTO_THINK = "1";
    await night({ maxQuestions: 1 });
    expect((await listStandingQuestions(e)).map((q) => q.question)).toEqual(["Who owns billing?", "What is late?"]);
    const deep = await runDeepSynthPhase(db.storage, { sonnetFn: model, persistSourceId: "default", maxQuestions: 5 });
    expect(deep.syntheses.map((s) => s.question)).toEqual(["Hiring"]);
    await removeStandingQuestion(e, "What is late?");
    await night();
    expect((await listStandingQuestions(e)).map((q) => q.question)).toEqual(["Who owns billing?"]);
    expect(await getPage(db.storage, "synthesis/what-is-late")).toBeNull();
  });
});
