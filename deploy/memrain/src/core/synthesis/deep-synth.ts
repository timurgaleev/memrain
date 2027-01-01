/**
 * deep-synth — a slower, opt-in Sonnet synthesis CADENCE distinct from the Haiku
 * dream-synthesis tick (atoms→concepts→takes, MEMRAIN_DREAM_SYNTHESIS). Where that
 * chain DERIVES structure with cheap Claude Haiku, deep-synth runs the paid S2
 * `runThink` pipeline (GATHER → SYNTHESIZE) over a small set of standing
 * questions and REPORTS across the corpus with citations.
 *
 * Standing questions: supplied explicitly, else the top `synth_concepts` titles
 * (memrain's own primitive — listConcepts) treated as questions. A question
 * somebody saved is answered by auto-think.ts alone, under its own switch and
 * limit, and takes no place here, also when a topic has the same name. A
 * supplied question whose answer the owner pinned is never asked, and its page
 * never rewritten (standing-questions.ts); the pin is checked again right
 * before each save. Questions come from memrain's synth_concepts read, and a BudgetTracker driven through a
 * recording wrapper holds the SHARED cap across every question without touching
 * runThink.
 *
 * The syntheses are RETURNED; with `persistSourceId` (the cycle sets it) each is
 * also saved as its standing page synthesis/<question-slug>, rewritten when what
 * it reads changed (answer-evidence.ts), through the same writer `think --save` uses. Opt-in (MEMRAIN_DEEP_SYNTH),
 * USD-budget-capped, Sonnet injected via `sonnetFn`; NO live Bedrock in tests.
 */
import type { Storage } from "../storage.ts";
import type { SearchHit } from "../search/hybrid.ts";
import { resolveSonnetFn, type SonnetFn, type SonnetUsage } from "../llm/sonnet.ts";
import { resolveModel } from "../llm/resolve-model.ts";
import { BudgetTracker, BudgetExhausted, runAsPath, type BudgetHold } from "../budget.ts";
import { runThink, type ThinkSynthesis, type ThinkResult } from "./think.ts";
import { listConcepts } from "./reads.ts";
import { answeredFrom, removedAnswers } from "./answer-evidence.ts";
import { ownerReadsForPageIn, standingSynthesisSlug } from "./think-persist.ts";
import { MAX_SAVED_QUESTIONS, pinnedStandingSlugs, savedQuestionSlugs, saveStandingAnswer, StandingAnswerPinned } from "./standing-questions.ts";

export const DEEP_SYNTH_PROMPT_VERSION = "v1-sonnet";

const DEFAULT_MAX_QUESTIONS = 5;
const DEFAULT_BUDGET_USD = 1.0;
/** Per-question output-token cap for the pre-flight estimate — matches runThink's
 *  DEFAULT_OUTPUT_TOKENS so the guard prices the same envelope the call uses. */
const ESTIMATE_OUTPUT_TOKENS = 1500;
/** Conservative input-side allowance (chars) for the pre-flight budget guard:
 *  the think system prompt + a full <pages>/<takes> evidence blob. ~5K tokens at
 *  ~4 chars/token. A fixed floor so a near-empty budget can't slip one more paid
 *  question past. */
const ESTIMATE_INPUT_CHARS = 20_000;

export interface DeepSynthItem {
  question: string;
  synthesis: ThinkSynthesis;
  pagesGathered: number;
  takesGathered: number;
  unverified_quotes?: ThinkResult["unverified_quotes"];
  quote_check?: ThinkResult["quote_check"];
}

export interface DeepSynthOptions {
  /** Standing questions to synthesize. Default: top synth_concepts titles. */
  questions?: string[];
  /** Max questions per run (default 5; MEMRAIN_DEEP_SYNTH_MAX_QUESTIONS overrides). */
  maxQuestions?: number;
  /** USD ceiling for the whole run (default 1.0; MEMRAIN_DEEP_SYNTH_BUDGET_USD). */
  maxBudgetUsd?: number;
  /** Shared budget across questions. Default: a fresh cap from maxBudgetUsd/env. */
  budget?: BudgetTracker;
  /** Test seam — inject a fake model; bypasses the live-run env gate. */
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Page hits to gather per question (forwarded to runThink). */
  k?: number;
  /**
   * Test seam — inject the page retriever. hybridSearch has no offline
   * query-embedder, so tests supply a deterministic fake here (as in think.ts)
   * rather than hit Bedrock.
   */
  pagesFn?: (question: string, k: number) => Promise<SearchHit[]>;
  /** Stops the run before the next question (the cycle lock was lost). */
  signal?: AbortSignal;
  /**
   * Save each synthesis as its standing page (synthesis/<question-slug>) in this
   * source, rewritten when what it reads changed. Unset: the syntheses are only returned.
   */
  persistSourceId?: string;
  /** Ask again although nothing it reads changed. */
  force?: boolean;
}

export interface DeepSynthResult {
  ran: boolean;
  reason?: string;
  /** Standing questions actually dispatched (may be < available on budget-out). */
  questionsAsked: number;
  /** Questions whose saved answer still rests on the same notes: no model was asked. */
  unchanged: number;
  /** One entry per question that produced a non-empty synthesis. */
  syntheses: DeepSynthItem[];
  spentUsd: number;
  budgetExhausted: boolean;
  /** Slugs of the syntheses saved as pages (persistSourceId). */
  saved: string[];
}

function liveEnabled(): boolean {
  const v = (process.env["MEMRAIN_DEEP_SYNTH"] ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

function defaultBudget(): number {
  const raw = (process.env["MEMRAIN_DEEP_SYNTH_BUDGET_USD"] ?? "").trim();
  const n = Number(raw);
  // An explicit 0 is a real cap ("spend nothing"), not a fallback to the default.
  return raw !== "" && Number.isFinite(n) && n >= 0 ? n : DEFAULT_BUDGET_USD;
}

function defaultMaxQuestions(): number {
  const raw = (process.env["MEMRAIN_DEEP_SYNTH_MAX_QUESTIONS"] ?? "").trim();
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : DEFAULT_MAX_QUESTIONS;
}

/** Worst-case usage for the per-question pre-call budget gate, derived from a
 *  fixed evidence allowance + the question text (~4 chars/token). */
function estimateUsage(question: string): SonnetUsage {
  return {
    inputTokens: Math.ceil((ESTIMATE_INPUT_CHARS + question.length) / 4),
    outputTokens: ESTIMATE_OUTPUT_TOKENS,
  };
}

/**
 * Derive standing questions from the top synth_concepts titles (by atom_count).
 * Deterministic, no LLM. Fail-open to [] on a pre-045 brain (listConcepts already
 * swallows the missing-table error). Blank titles are dropped.
 */
async function deriveStandingQuestions(
  storage: Storage,
  limit: number,
): Promise<string[]> {
  const concepts = await listConcepts(storage.engine(), limit);
  return concepts
    .map((c) => (typeof c.title === "string" ? c.title.trim() : ""))
    .filter((t) => t.length > 0)
    .slice(0, limit);
}

/**
 * Run one deep-synthesis cadence pass. Default-OFF: a live (paid) run needs
 * MEMRAIN_DEEP_SYNTH=1; tests inject a sonnetFn, which both bypasses the gate and
 * avoids spend. The phase owns ONE BudgetTracker shared across every question:
 * a `reserve` pre-flight holds each question's estimate (or skips a question
 * that can't be afforded), and a recording wrapper around the model seam settles
 * that hold with each real call's usage (so runThink stays untouched).
 * Fail-open: a question whose synthesis is empty or whose model call errors is
 * skipped, not thrown.
 */
export function runDeepSynthPhase(
  storage: Storage,
  opts: DeepSynthOptions = {},
): Promise<DeepSynthResult> {
  return runAsPath("deep-synth", () => deepSynthRun(storage, opts));
}

async function deepSynthRun(
  storage: Storage,
  opts: DeepSynthOptions,
): Promise<DeepSynthResult> {
  if (!opts.sonnetFn && !liveEnabled()) {
    return blank("default-OFF: set MEMRAIN_DEEP_SYNTH=1 to run paid Sonnet deep synthesis");
  }

  const maxQuestions = opts.maxQuestions ?? defaultMaxQuestions();
  const supplied = (opts.questions ?? [])
    .map((q) => (typeof q === "string" ? q.trim() : ""))
    .filter((q) => q.length > 0);
  const engine = storage.engine();
  const named = (question: string) => ({ slug: standingSynthesisSlug(question), question });
  let candidates = supplied.map(named);
  if (supplied.length === 0) {
    const topics = (await deriveStandingQuestions(storage, maxQuestions + MAX_SAVED_QUESTIONS)).map(named);
    const asSaved = await savedQuestionSlugs(engine, topics.map((t) => t.slug));
    candidates = topics.filter((t) => !asSaved.has(t.slug)).slice(0, maxQuestions);
  }
  // One question per answer page, and none the owner pinned or removed.
  const slugs = candidates.map((c) => c.slug);
  const pinned = await pinnedStandingSlugs(engine, slugs);
  const removed = opts.persistSourceId === undefined ? new Set<string>() : await removedAnswers(engine, slugs);
  const bySlug = new Map<string, string>();
  for (const { slug, question } of candidates) {
    if (!pinned.has(slug) && !removed.has(slug) && !bySlug.has(slug)) bySlug.set(slug, question);
  }
  const questions = [...bySlug].slice(0, maxQuestions);

  if (questions.length === 0) {
    return { ...blank("no standing questions (empty synth_concepts, none supplied)"), ran: true };
  }

  const modelId = resolveModel("deep", opts.modelId);
  const cap = opts.maxBudgetUsd ?? defaultBudget();
  // Before the search, which has a price of its own.
  if (opts.budget === undefined && cap <= 0) return { ...blank("the limit is 0 (MEMRAIN_DEEP_SYNTH_BUDGET_USD)"), budgetExhausted: true };
  const budget = opts.budget ?? new BudgetTracker(cap, "deep-synth");

  // Recording wrapper: charge each real (paid) call to the SHARED phase budget
  // AFTER it returns, so the cap holds across questions without editing runThink.
  // The question's first call settles its hold; any further call starts from an empty one.
  // A ceiling hit is captured (not rethrown) so the current synthesis is still
  // returned and the loop stops cleanly on the next iteration.
  let budgetHit = false;
  let questionHold: BudgetHold | null = null;
  const baseSonnet = resolveSonnetFn(opts.sonnetFn, { modelId });
  const recordingSonnet: SonnetFn = async (input) => {
    const hold = questionHold && !questionHold.done ? questionHold : { usd: 0, done: false };
    const resp = await budget.track(hold, () => baseSonnet(input));
    try {
      budget.settle(hold, resp.modelId, resp.usage);
    } catch (e) {
      if (e instanceof BudgetExhausted) budgetHit = true;
      else throw e;
    }
    return resp;
  };

  // An answer that is not saved goes to the operator alone.
  const reads = opts.persistSourceId === undefined ? { fenceOwnerOnly: false } : await ownerReadsForPageIn(storage.engine(), opts.persistSourceId);
  const syntheses: DeepSynthItem[] = [];
  const saved: string[] = [];
  let questionsAsked = 0;
  let unchanged = 0;
  let budgetExhausted = false;

  for (const [slug, question] of questions) {
    if (opts.signal?.aborted) break;
    // Pre-flight: don't dispatch a paid think when the worst-case cost would
    // breach the shared cap (also stops unpriced models — reserve → null).
    const hold = budget.reserve(modelId, estimateUsage(question));
    if (hold === null) {
      budgetExhausted = true;
      break;
    }
    questionHold = hold;
    let res: Awaited<ReturnType<typeof runThink>>;
    try {
      res = await runThink(storage, {
        question,
        sonnetFn: recordingSonnet,
        modelId,
        ...reads,
        // No reader asked these questions: outside text (connector, GitHub,
        // webhook pages) stays out of an unattended paid prompt.
        minTrust: "agent",
        fenceModelOptOut: true,
        ...(opts.persistSourceId !== undefined ? { sameEvidence: async (hash: string) => opts.force !== true && await answeredFrom(engine, slug, hash) } : {}),
        ...(opts.k !== undefined ? { k: opts.k } : {}),
        ...(opts.pagesFn ? { pagesFn: opts.pagesFn } : {}),
      });
    } finally {
      // A question whose call failed before costing gives its hold back.
      budget.release(hold);
    }
    if (res.unchanged) {
      unchanged += 1;
      continue;
    }
    questionsAsked += 1;
    if (res.synthesis) {
      syntheses.push({
        question,
        synthesis: res.synthesis,
        pagesGathered: res.pagesGathered,
        takesGathered: res.takesGathered,
        ...(res.unverified_quotes !== undefined ? { unverified_quotes: res.unverified_quotes } : {}),
        ...(res.quote_check !== undefined ? { quote_check: res.quote_check } : {}),
      });
      if (opts.persistSourceId !== undefined) {
        try {
          // Pinned while the question ran: the owner's answer stays.
          if ((await saveStandingAnswer(storage, { question, slug, sourceId: opts.persistSourceId, result: res })).saved) saved.push(slug);
        } catch (e) {
          // The synthesis is paid for and still returned; a failed save must not end the run.
          if (!(e instanceof StandingAnswerPinned)) console.warn(`[deep-synth] saving "${question}" failed:`, e instanceof Error ? e.message : e);
        }
      }
    }
    // The wrapper tipped the shared ceiling on this question — its synthesis is
    // kept (already paid for); stop before spending on the next one.
    if (budgetHit) {
      budgetExhausted = true;
      break;
    }
  }

  return {
    ran: true,
    questionsAsked,
    unchanged,
    syntheses,
    spentUsd: Number(budget.totalSpent().toFixed(6)),
    budgetExhausted,
    saved,
  };
}

function blank(reason: string): DeepSynthResult {
  return {
    ran: false,
    reason,
    questionsAsked: 0,
    unchanged: 0,
    syntheses: [],
    spentUsd: 0,
    budgetExhausted: false,
    saved: [],
  };
}
