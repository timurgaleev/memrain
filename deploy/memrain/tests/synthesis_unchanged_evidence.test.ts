/**
 * A night that learned nothing new pays for nothing: an answer is asked again only when what it would be written
 * from changed, and the first sort keeps idle conversations out of the Takeaways call.
 *
 * Value: protects=a second night over the same notes makes no model call, a changed or new note is read, and the sort
 * is paid from the step's own limit; fails_when=a question is asked every night, an answer page counts as news for
 * another answer, or sorted-out conversations keep their place in the next run; why_new=nothing compared the evidence.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import { reflectionsPhase } from "../src/core/synthesis/reflections.ts";
import { syncTakesForPage } from "../src/core/synthesis/takes-canon.ts";
import { BudgetTracker } from "../src/core/budget.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import type { SearchHit } from "../src/core/search/hybrid.ts";

const MODEL = "eu.anthropic.claude-sonnet-5-5";
let tmp: string;
let storage: Storage;
let engine: Engine;
let calls = 0;

const sonnet: SonnetFn = async () => {
  calls += 1;
  return { text: JSON.stringify({ answer: `Answer ${calls}.`, citations: [], gaps: [] }), modelId: MODEL, usage: { inputTokens: 100, outputTokens: 50 } };
};
/** Every page in the brain, answers included, as the search would give them. */
const pagesFn = async (): Promise<SearchHit[]> => (await engine.query<{ slug: string; markdown_body: string }>(
  `SELECT slug, markdown_body FROM pages WHERE deleted_at IS NULL ORDER BY updated_at DESC`,
)).rows.map((p) => ({ chunkId: p.slug, documentId: p.slug, sourcePath: `page://${p.slug}`, title: null, content: p.markdown_body, score: 1, intent: "topic" }) as SearchHit);

const note = (slug: string, markdown_body: string) =>
  putPage(storage, { slug, type: "note", title: slug, markdown_body, source_id: "default" });
const night = (force = false) => runDeepSynthPhase(storage, {
  questions: ["Who owns billing?", "What is the plan?"], sonnetFn: sonnet, pagesFn, persistSourceId: "default", force,
});

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-unchanged-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
  calls = 0;
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("questions whose evidence did not change", () => {
  it("makes no model call on a second night without changes", async () => {
    await note("notes/plan", "Anna owns billing.");
    expect((await night()).questionsAsked).toBe(2);
    expect(calls).toBe(2);
    const second = await night();
    expect(calls).toBe(2);
    expect(second).toMatchObject({ ran: true, questionsAsked: 0, unchanged: 2, spentUsd: 0 });
  });

  it("asks again when a page it read changed, when a new one matches, and never for an answer a person removed", async () => {
    await note("notes/plan", "Anna owns billing.");
    await night();
    await note("notes/plan", "Ben owns billing.");
    await night();
    expect(calls).toBe(4);
    await note("notes/new", "Billing moved to finance.");
    await night();
    expect(calls).toBe(6);
    await deletePage(storage, "synthesis/who-owns-billing");
    await night();
    expect(calls).toBe(6);
  });

  const asks = async (question: string, o: { day?: string } = {}) => {
    const before = calls;
    const { asksAboutNow } = await import("../src/core/synthesis/think-temporal.ts");
    const Real = Date;
    if (o.day !== undefined) {
      const at = new Real(`${o.day}T12:00:00Z`).getTime();
      globalThis.Date = class extends Real { constructor(...a: unknown[]) { super(...(a.length === 0 ? [at] : a) as [number]); } static override now() { return at; } } as DateConstructor;
    }
    try {
      await runDeepSynthPhase(storage, { questions: [question], sonnetFn: sonnet, pagesFn, persistSourceId: "default" });
    } finally {
      globalThis.Date = Real;
    }
    return { asked: calls - before, now: asksAboutNow(question) };
  };

  it("reads an opinion as the model is shown it: another wording or certainty under the same number is news", async () => {
    const table = async (claim: string, weight: string) => {
      await note("notes/plan", `Billing.\n\n<!--- memrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | ${claim} | take | world | ${weight} | 2026-01 | s |\n<!--- memrain:takes:end -->`);
      await syncTakesForPage(storage, "notes/plan");
    };
    const readsTakes = async () => [] as SearchHit[];
    const ask = async () => { const before = calls; await runDeepSynthPhase(storage, { questions: ["billing"], sonnetFn: sonnet, pagesFn: readsTakes, persistSourceId: "default" }); return calls - before; };
    await table("billing moves to finance", "0.6");
    expect((await engine.query(`SELECT 1 FROM synth_takes WHERE active`)).rows).toHaveLength(1);
    expect([await ask(), await ask()]).toEqual([1, 0]);
    await table("billing stays with Anna", "0.6");
    expect([await ask(), await ask()]).toEqual([1, 0]);
    await table("billing stays with Anna", "0.9");
    expect([await ask(), await ask()]).toEqual([1, 0]);
  });

  it("tells two questions with the same words apart, and not two spellings of one", async () => {
    await note("notes/plan", "Revenue was 90.");
    expect((await asks("Revenue > 100?")).asked).toBe(1);
    expect((await asks("revenue  > 100")).asked).toBe(0);
    expect((await asks("Revenue < 100?")).asked).toBe(1);
    expect((await asks("Revenue = 100?")).asked).toBe(1);
    expect((await asks("Revenue != 100?")).asked).toBe(1);
    expect((await asks("Revenue = 100!?")).asked).toBe(1);
    expect((await asks("revenue = 100")).asked).toBe(0);
  });

  it("asks a question about now again on another day, and any other one only when its notes or their dates change", async () => {
    await note("notes/plan", "Anna owns billing.");
    expect(await asks("What is due this week?", { day: "2026-05-04" })).toEqual({ asked: 1, now: true });
    expect((await asks("What is due this week?", { day: "2026-05-04" })).asked).toBe(0);
    expect((await asks("What is due this week?", { day: "2026-05-05" })).asked).toBe(1);
    expect(await asks("Who owns billing?", { day: "2026-05-04" })).toEqual({ asked: 1, now: false });
    expect((await asks("Who owns billing?", { day: "2026-09-05" })).asked).toBe(0);
    await engine.query(`INSERT INTO documents (id, source_path, title, effective_date, effective_date_source) VALUES ('notes/plan', 'x://plan', 't', '2026-03-01', 'date')`);
    expect((await asks("Who owns billing?", { day: "2026-09-05" })).asked).toBe(1);
  });

  it("knows the windows that move with the day, in three languages", async () => {
    const { asksAboutNow } = await import("../src/core/synthesis/think-temporal.ts");
    for (const q of ["What is due in the next 24 hours?", "Who wrote in the last 90 minutes?", "Sales over the trailing 12 months", "What is planned by Friday?", "Revenue year to date",
      "Was ist in den n\u00E4chsten 24 Stunden f\u00E4llig?", "Wer schrieb in den letzten drei Tagen?", "\u0427\u0442\u043E \u0432 \u0431\u043B\u0438\u0436\u0430\u0439\u0448\u0438\u0435 24 \u0447\u0430\u0441\u0430?", "\u041A\u0442\u043E \u043F\u0438\u0441\u0430\u043B \u0437\u0430 \u043F\u043E\u0441\u043B\u0435\u0434\u043D\u0438\u0435 7 \u0434\u043D\u0435\u0439?"]) expect([q, asksAboutNow(q)]).toEqual([q, true]);
    for (const q of ["Who owns billing?", "How many hours does the shop open?", "What did Anna say in May 2026?", "Who runs the Friday market?"]) expect([q, asksAboutNow(q)]).toEqual([q, false]);
  });

  it("asks again on request", async () => {
    await note("notes/plan", "Anna owns billing.");
    await night();
    await night(true);
    expect(calls).toBe(4);
  });
});

describe("the first sort before Takeaways", () => {
  const idle = "check the mail, move the meeting, order lunch. ".repeat(8);
  const haiku = (worth: boolean, seen: string[] = []): LlmFn => async (input) => {
    seen.push(input.user);
    return { text: JSON.stringify({ worth_processing: worth, reasons: [] }), modelId: "eu.anthropic.claude-haiku-5-5", usage: { inputTokens: 1000, outputTokens: 40 } };
  };

  it("runs with Takeaways without a switch of its own, is paid from its limit, and is not asked twice", async () => {
    await note("notes/idle", idle + "x".repeat(5000));
    const budget = new BudgetTracker(1, "reflections-test");
    const seen: string[] = [];
    const r = await reflectionsPhase(storage, { sonnetFn: sonnet, worthLlmFn: haiku(false, seen), budget });
    expect(r.worthSkipped).toBe(1);
    expect(calls).toBe(0);
    expect(r.spentUsd).toBeGreaterThan(0);
    expect(budget.totalSpent()).toBe(r.spentUsd);
    expect(seen[0]!.length).toBeLessThan(1400);
    // Sorted out is settled: it leaves the next run's places to others.
    expect((await reflectionsPhase(storage, { sonnetFn: sonnet, worthLlmFn: haiku(false) })).transcriptsConsidered).toBe(0);
  });

  it("stays off when it is switched off, and sends nothing when the limit has no room", async () => {
    await note("notes/idle", idle);
    const seen: string[] = [];
    process.env.MEMRAIN_WORTH_GATE = "0";
    try {
      await reflectionsPhase(storage, { sonnetFn: sonnet, worthLlmFn: haiku(false, seen), budget: new BudgetTracker(0, "none") });
    } finally {
      delete process.env.MEMRAIN_WORTH_GATE;
    }
    await reflectionsPhase(storage, { sonnetFn: sonnet, worthLlmFn: haiku(false, seen), budget: new BudgetTracker(0, "none") });
    expect(seen).toEqual([]);
    expect(calls).toBe(0);
  });
});
