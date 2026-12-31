/**
 * Compares the document prompt (facts-document.ts) with the conversation
 * prompt, which read documents before it, on invented documents
 * (corpus-documents/cases.json) and the real extraction model.
 *
 * Paid, and run by hand only: `bun run src/core/bench/document-prompt.ts
 * [--runs 3] [--cap 0.25] [--facts]`. Every call reserves its worst case
 * against the cap first; a run the cap cuts short is reported as incomplete
 * and exits 1. Only the HIGH facts are graded: the phase stores no others.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BudgetTracker } from "../budget.ts";
import { connectorFactsModel } from "../cycle/connector-facts.ts";
import { DEFAULT_EXTRACTION_MAX_TOKENS, extractFactsFromTurn, type ExtractedFact } from "../facts-extract.ts";
import type { SonnetFn } from "../llm/sonnet.ts";

export interface DocumentCase {
  id: string;
  title: string;
  /** The file's modified day: the observation date. */
  modified: string;
  text: string;
  /** Claims a HIGH fact must state: every pattern in one fact, and its day when that matters. */
  expect: Array<{ id: string; all: string[]; valid_from?: string }>;
  /** What no HIGH fact may say. */
  forbid: string[];
  /** What at most one HIGH fact may say. */
  once?: string[];
  /** HIGH facts at most. */
  max: number;
}

export interface DocumentGrade {
  /** Expected claims stated, of how many. */
  kept: number;
  expected: number;
  /** Facts that say what they must not, claims stated twice, and facts past the maximum. */
  wrong: number;
  high: number;
  problems: string[];
}

export function loadDocumentCases(): DocumentCase[] {
  return (JSON.parse(readFileSync(join(import.meta.dir, "corpus-documents", "cases.json"), "utf8")) as { cases: DocumentCase[] }).cases;
}

/** Grades the HIGH facts one read of a case gave. */
export function gradeDocumentFacts(c: DocumentCase, facts: readonly Pick<ExtractedFact, "fact" | "notability" | "valid_from">[]): DocumentGrade {
  const high = facts.filter((f) => f.notability === "high");
  const hits = (p: string): string[] => high.filter((f) => new RegExp(p, "u").test(f.fact)).map((f) => f.fact);
  const missing = c.expect.filter((e) => !high.some((f) =>
    e.all.every((p) => new RegExp(p, "u").test(f.fact)) && (e.valid_from === undefined || f.valid_from === e.valid_from)));
  const forbidden = new Set(c.forbid.flatMap(hits));
  const repeated = (c.once ?? []).filter((p) => hits(p).length > 1);
  const over = Math.max(0, high.length - forbidden.size - c.max);
  return {
    kept: c.expect.length - missing.length,
    expected: c.expect.length,
    wrong: forbidden.size + repeated.length + over,
    high: high.length,
    problems: [
      ...missing.map((e) => `missing: ${e.id}`),
      ...[...forbidden].map((f) => `must not say: ${f}`),
      ...repeated.map((p) => `said more than once: ${p}`),
      ...(over > 0 ? [`${over} more than ${c.max}`] : []),
    ],
  };
}

export type DocumentPromptArm = "conversation" | "document";

/** One paid read of a case with one of the two prompts; null when the budget has no room for it. */
export async function readDocumentCase(
  c: DocumentCase,
  arm: DocumentPromptArm,
  opts: { modelId: string; budget: BudgetTracker; sonnetFn?: SonnetFn },
): Promise<ExtractedFact[] | null> {
  const hold = opts.budget.reserve(opts.modelId, { inputTokens: 4_000, outputTokens: DEFAULT_EXTRACTION_MAX_TOKENS });
  if (hold === null) return null;
  // The conversation prompt gets what the phase sent it: the page with its header, and no date.
  const page = `# ${c.title}\n\nDrive file · application/pdf\n\nModified: ${c.modified}T09:00:00.000Z\n\n${c.text}\n`;
  const r = await opts.budget.track(hold, () => extractFactsFromTurn(arm === "document" ? c.text : page, {
    modelId: opts.modelId,
    ...(opts.sonnetFn ? { sonnetFn: opts.sonnetFn } : {}),
    ...(arm === "document" ? { document: { title: c.title }, observationDate: c.modified } : {}),
  }));
  opts.budget.settle(hold, r.modelId, r.usage);
  return r.facts;
}

async function main(argv: string[]): Promise<number> {
  const arg = (name: string, fallback: number): number => {
    const i = argv.indexOf(`--${name}`);
    const n = i < 0 ? fallback : Number(argv[i + 1]);
    if (!(n > 0)) throw new Error(`--${name} needs a number above 0`);
    return n;
  };
  const runs = arg("runs", 3);
  const cap = arg("cap", 0.25);
  const modelId = connectorFactsModel();
  const budget = new BudgetTracker(cap, "document-prompt-bench");
  const zero = () => ({ kept: 0, wrong: 0, high: 0 });
  const total = { conversation: zero(), document: zero() };
  const details: string[] = [];
  let expected = 0;
  let incomplete = false;
  console.log(`model ${modelId}, ${runs} run(s) a case; expected claims stated, wrong, HIGH facts\n`);
  console.log("| case | conversation prompt | document prompt |\n|---|---|---|");
  for (const c of loadDocumentCases()) {
    const cells: string[] = [];
    expected += c.expect.length * runs;
    for (const arm of ["conversation", "document"] as const) {
      const sum = zero();
      for (let i = 1; i <= runs; i++) {
        const facts = await readDocumentCase(c, arm, { modelId, budget });
        if (facts === null) {
          incomplete = true;
          continue;
        }
        const g = gradeDocumentFacts(c, facts);
        for (const k of ["kept", "wrong", "high"] as const) {
          sum[k] += g[k];
          total[arm][k] += g[k];
        }
        const at = `${c.id} [${arm} ${i}]`;
        details.push(...g.problems.map((p) => `${at} ${p}`));
        if (argv.includes("--facts")) details.push(...facts.map((f) => `${at}   ${f.notability} ${f.valid_from ?? "-"} (${f.entity}) ${f.fact}`));
      }
      cells.push(`${sum.kept}/${c.expect.length * runs}, ${sum.wrong}, ${sum.high}`);
    }
    console.log(`| ${c.id} | ${cells.join(" | ")} |`);
  }
  const cell = (a: DocumentPromptArm): string => `${total[a].kept}/${expected}, ${total[a].wrong}, ${total[a].high}`;
  console.log(`| all | ${cell("conversation")} | ${cell("document")} |\n\nspent $${budget.totalSpent().toFixed(4)} of $${cap}\n\n${details.join("\n")}`);
  if (incomplete) console.error("INCOMPLETE: the cap stopped the run");
  return incomplete ? 1 : 0;
}

// eslint-disable-next-line antfu/no-top-level-await -- runs only as a script, never when imported
if (import.meta.main) process.exit(await main(process.argv.slice(2)));
