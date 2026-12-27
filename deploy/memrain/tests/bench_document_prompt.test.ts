/**
 * The document prompt bench (src/core/bench/document-prompt.ts): its cases,
 * its grader and its spending cap. The model is a stub; nothing is paid.
 *
 * Value: protects=the grader fails a wrong read (a missing claim, a forbidden one, a repeated one, too many) and the runner
 * stops at its cap; fails_when=a grader check is dropped or a call is made without budget; why_new=nothing else covers the
 * bench; seam=readDocumentCase's sonnetFn; no_claim=the quality of either prompt.
 */
import { describe, expect, it } from "bun:test";
import { gradeDocumentFacts, loadDocumentCases, readDocumentCase, type DocumentCase } from "../src/core/bench/document-prompt.ts";
import { BudgetTracker } from "../src/core/budget.ts";
import { DOCUMENT_EXTRACTOR_SYSTEM, documentHasNoText } from "../src/core/facts-document.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

const CASE: DocumentCase = {
  id: "loan", title: "Loan", modified: "2026-03-05", text: "Acme Example lends Beta Example 10,000 euros.",
  expect: [{ id: "loan", all: ["Acme", "10,000"], valid_from: "2026-03-01" }], forbid: ["jurisdiction"], once: ["10,000"], max: 2,
};
const high = (fact: string, valid_from = "2026-03-01") => ({ fact, notability: "high" as const, valid_from });
const LOAN = high("Acme Example lent Beta Example 10,000 euros.");

describe("the document prompt bench", () => {
  it("has cases with text, unique ids and patterns that compile", () => {
    const cases = loadDocumentCases();
    expect(cases.length).toBeGreaterThanOrEqual(8);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(documentHasNoText(c.text)).toBe(false);
      for (const p of [...c.forbid, ...(c.once ?? []), ...c.expect.flatMap((e) => e.all)]) new RegExp(p, "u");
    }
  });

  it("passes a right read and names what is wrong with the others", () => {
    expect(gradeDocumentFacts(CASE, [LOAN])).toMatchObject({ kept: 1, wrong: 0, problems: [] });
    expect(gradeDocumentFacts(CASE, [])).toMatchObject({ kept: 0, wrong: 0 });
    expect(gradeDocumentFacts(CASE, [{ ...LOAN, notability: "medium" }])).toMatchObject({ kept: 0, high: 0 });
    expect(gradeDocumentFacts(CASE, [high(LOAN.fact, "2026-03-05")])).toMatchObject({ kept: 0 });
    expect(gradeDocumentFacts(CASE, [LOAN, high("The place of jurisdiction is Exampleton.")])).toMatchObject({ kept: 1, wrong: 1 });
    expect(gradeDocumentFacts(CASE, [LOAN, high("Beta Example owes Acme Example 10,000 euros.")])).toMatchObject({ kept: 1, wrong: 1 });
    expect(gradeDocumentFacts(CASE, [LOAN, high("One."), high("Two."), high("Three.")])).toMatchObject({ kept: 1, wrong: 2 });
  });

  it("sends each arm its own prompt, and nothing once the cap has no room", async () => {
    const calls: Array<{ system: string; user: string }> = [];
    const modelId = "eu.anthropic.claude-haiku-5-5";
    const sonnetFn: SonnetFn = async (input) => {
      calls.push(input);
      return { text: '{"facts":[]}', modelId, usage: { inputTokens: 100, outputTokens: 10 } };
    };
    const budget = new BudgetTracker(1, "test");
    expect(await readDocumentCase(CASE, "document", { modelId, budget, sonnetFn })).toEqual([]);
    expect(await readDocumentCase(CASE, "conversation", { modelId, budget, sonnetFn })).toEqual([]);
    expect(calls.map((c) => c.system === DOCUMENT_EXTRACTOR_SYSTEM)).toEqual([true, false]);
    expect(calls[0]!.user).toStartWith("Observation date: 2026-03-05 ");
    expect(await readDocumentCase(CASE, "document", { modelId, budget: new BudgetTracker(0.000001, "test"), sonnetFn })).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
