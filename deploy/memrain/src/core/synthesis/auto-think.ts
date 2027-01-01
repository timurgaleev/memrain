/**
 * The night's answers to saved questions (standing-questions.ts): the owner's
 * and each member's. Every question keeps one page, synthesis/<question>, which
 * is rewritten when something it reads changed; an unchanged one costs a search
 * and asks no model (answer-evidence.ts).
 *
 * The answers of everyone share one limit and one number of questions a night;
 * people take turns (dueQuestions). The owner's are answered from the brain's
 * own sources, a member's under that member's access and from nothing else,
 * and saved in the member's own source.
 *
 * Uses the think engine (runThink) as it is: one model call per question, each
 * handed what is left of the limit. Pages it writes are of a type and under a
 * prefix the facts backfill, the takeaways and the themes never read.
 *
 * Paid, off unless MEMRAIN_AUTO_THINK is on. An injected `sonnetFn` bypasses
 * the switch in tests.
 */
import type { Engine } from "./../engine/interface.ts";
import type { Storage } from "../storage.ts";
import type { SearchHit } from "../search/hybrid.ts";
import { memberChatOwnerFor } from "../chat/chat-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { answeredFrom, removedAnswers } from "./answer-evidence.ts";
import { runThink, type ThinkOptions, type ThinkResult } from "./think.ts";
import { ownerReadsForPageIn, readsForPageIn, standingSynthesisSlug } from "./think-persist.ts";
import { resolveSonnetFn, resolveFactsModel, type SonnetFn } from "../llm/sonnet.ts";
import { slugInSource } from "./over-sources.ts";
import { reflectionsSourceId } from "./reflections.ts";
import { adoptQuestionsSetting, dueQuestions, markAsked, saveStandingAnswer, StandingAnswerPinned, type DueQuestion } from "./standing-questions.ts";
import { phaseFenceCheck } from "../cycle/phase-context.ts";

export interface AutoThinkPhaseResult {
  ran: boolean;
  reason?: string;
  /** Questions looked at, paid for or not. */
  questionsConsidered: number;
  /** Of them, the ones whose saved answer still rests on the same notes: no model was asked. */
  unchanged: number;
  answersWritten: number;
  spentUsd: number;
  budgetExhausted: boolean;
  pagesHeld: number;
  errors: string[];
}

export interface AutoThinkPhaseOptions {
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Questions to answer instead of the saved ones, from `sourceId` alone and for its readers. */
  questions?: string[];
  /** Goes with `questions`. Default "default". */
  sourceId?: string;
  /** Most questions the model is asked in one run, everyone's together. Default 5. */
  maxQuestions?: number;
  /** USD ceiling for the whole run. Default 2.0. */
  budgetUsd?: number;
  /** A question looked at within this many hours waits. Default 12. */
  cooldownHours?: number;
  /** Test seams forwarded into runThink. */
  pagesFn?: (question: string, k: number) => Promise<SearchHit[]>;
  embedFn?: ((text: string) => Promise<number[]>) | null;
}

/** Questions looked at per one the model may be asked: a look costs a search, so a quiet night still ends. */
const LOOKS_PER_QUESTION = 10;

export function autoThinkEnabled(): boolean {
  const v = (process.env.MEMRAIN_AUTO_THINK ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function defaultBudget(): number {
  const raw = (process.env.MEMRAIN_AUTO_THINK_BUDGET_USD ?? "").trim();
  const n = Number.parseFloat(raw);
  // An explicit 0 is a real cap ("spend nothing"), not a fallback to the default.
  return Number.isFinite(n) && n >= 0 ? n : 2.0;
}

function resolveIntConfig(v: number | undefined, envKey: string, def: number): number {
  if (typeof v === "number" && v > 0) return Math.floor(v);
  const n = Number.parseInt((process.env[envKey] ?? "").trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

/** Most questions the model is asked in one night, everyone's together. */
export const questionsPerNight = (given?: number): number => resolveIntConfig(given, "MEMRAIN_AUTO_THINK_MAX", 5);

/** Several ticks in one night must not look at the same question twice. */
const DEFAULT_COOLDOWN_HOURS = 12;
function resolveCooldownHours(v: number | undefined): number {
  if (typeof v === "number" && v >= 0) return v;
  const raw = (process.env.MEMRAIN_AUTO_THINK_COOLDOWN_HOURS ?? "").trim();
  if (raw === "") return DEFAULT_COOLDOWN_HOURS;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_COOLDOWN_HOURS;
}

interface Asked {
  question: string;
  slug: string;
  /** Where the answer is saved. */
  sourceId: string;
  /** On somebody's list, so it takes turns: what it looked like when its turn came. */
  revision?: string;
  /** Runs under the access of the person who asks, with what they may read. */
  as: <T>(fn: (reads: Reads) => Promise<T>) => Promise<T>;
}
type Reads = Pick<ThinkOptions, "sourceIds" | "fenceOwnerOnly" | "fenceDiary" | "takesHolders">;

/** The saved question as its person may ask it, or null while that person may not read. */
async function askedBy(engine: Engine, q: DueQuestion): Promise<Asked | null> {
  const { slug, question, revision } = q;
  if (q.member !== null) {
    const who = await memberChatOwnerFor(engine, q.member);
    if (who === null) return null;
    const { isolation, folder, remote, readSources } = who.access;
    // As their own chat reads (chat/chat-service.ts).
    const reads: Reads = { sourceIds: readSources ?? [who.owner.sourceId], fenceDiary: true, fenceOwnerOnly: remote, ...(remote ? { takesHolders: ["world"] } : {}) };
    return { slug, question, sourceId: who.owner.sourceId, revision, as: (fn) => runWithIsolation(isolation, folder, () => fn(reads)) };
  }
  const sourceId = reflectionsSourceId();
  const reads = await ownerReadsForPageIn(engine, sourceId);
  return { slug, question, sourceId, revision, as: (fn) => fn(reads) };
}

/** Answers the questions whose turn it is. */
export async function autoThinkPhase(
  storage: Storage,
  opts: AutoThinkPhaseOptions = {},
): Promise<AutoThinkPhaseResult> {
  const base: AutoThinkPhaseResult = {
    ran: false,
    questionsConsidered: 0,
    unchanged: 0,
    answersWritten: 0,
    spentUsd: 0,
    budgetExhausted: false,
    pagesHeld: 0,
    errors: [],
  };

  if (!opts.sonnetFn && !autoThinkEnabled()) {
    return { ...base, reason: "MEMRAIN_AUTO_THINK disabled" };
  }

  const engine = storage.engine();
  const maxQuestions = questionsPerNight(opts.maxQuestions);
  const given = [...new Set((opts.questions ?? []).map((q) => q.trim()).filter((q) => q.length > 0))];
  let questions: Array<() => Promise<Asked | null>>;
  if (given.length > 0) {
    const sourceId = opts.sourceId ?? "default";
    const reads = { ...(await readsForPageIn(engine, sourceId)), sourceIds: [sourceId] };
    questions = given.slice(0, maxQuestions).map((question) => async () =>
      ({ question, slug: slugInSource(standingSynthesisSlug(question), sourceId), sourceId, as: (fn) => fn(reads) }));
  } else {
    const waiting = await adoptQuestionsSetting(engine);
    if (waiting.length > 0) console.warn(`[auto-think] the list of saved questions is full; waiting for a free place: ${waiting.map((q) => `"${q}"`).join(", ")}`);
    const due = await dueQuestions(engine, resolveCooldownHours(opts.cooldownHours), maxQuestions * LOOKS_PER_QUESTION);
    const removed = await removedAnswers(engine, due.map((q) => q.slug));
    questions = due.map((q) => async () => {
      const asked = removed.has(q.slug) ? null : await askedBy(engine, q);
      if (asked === null) await markAsked(engine, q.slug, q.revision);
      return asked;
    });
  }
  if (questions.length === 0) {
    return { ...base, reason: "no saved question is due" };
  }

  const cap = opts.budgetUsd !== undefined && opts.budgetUsd >= 0 ? opts.budgetUsd : defaultBudget();
  const model = resolveFactsModel(opts.modelId);
  // Live mode hands runThink the real Sonnet fn so it is gated by MEMRAIN_AUTO_THINK,
  // not MEMRAIN_THINK; tests inject their fake through the same seam.
  const sonnetFn = resolveSonnetFn(opts.sonnetFn, { modelId: model });
  let spent = 0;
  let asked = 0;
  base.ran = true;

  for (const next of questions) {
    if (asked >= maxQuestions) break;
    const remaining = cap - spent;
    if (remaining <= 0) {
      base.budgetExhausted = true;
      break;
    }
    await phaseFenceCheck();
    const q = await next();
    if (q === null) continue;
    base.questionsConsidered += 1;

    let result: ThinkResult;
    try {
      result = await q.as((reads) => runThink(storage, {
        question: q.question,
        sonnetFn,
        modelId: model,
        maxBudgetUsd: remaining,
        ...reads,
        // Nobody is asking now: pages that opt out of model reads stay out of the prompt.
        fenceModelOptOut: true,
        sameEvidence: (hash) => answeredFrom(engine, q.slug, hash),
        ...(opts.pagesFn ? { pagesFn: opts.pagesFn } : {}),
        ...(opts.embedFn !== undefined ? { embedFn: opts.embedFn } : {}),
      }));
    } catch (e) {
      asked += 1;
      base.errors.push(`${q.slug}: ${String(e instanceof Error ? e.message : e)}`);
      await phaseFenceCheck();
      if (q.revision !== undefined) await markAsked(engine, q.slug, q.revision);
      continue;
    }

    await phaseFenceCheck();
    if (q.revision !== undefined && !(result.budgetExhausted && !result.synthesis)) await markAsked(engine, q.slug, q.revision);
    if (result.unchanged) {
      base.unchanged += 1;
      continue;
    }
    asked += 1;
    spent += result.spentUsd;
    base.spentUsd = Number(spent.toFixed(6));
    if (result.budgetExhausted) base.budgetExhausted = true;

    // An empty answer (malformed output, a failed call) is never saved.
    if (result.synthesis && result.synthesis.answer.trim().length > 0) {
      try {
        const page = await saveStandingAnswer(storage, { question: q.question, slug: q.slug, sourceId: q.sourceId, result, ...(q.revision !== undefined ? { revision: q.revision } : {}) });
        if (page.held) base.pagesHeld += 1;
        else if (page.saved) base.answersWritten += 1;
      } catch (e) {
        if (!(e instanceof StandingAnswerPinned)) base.errors.push(`${q.slug}: ${String(e instanceof Error ? e.message : e)}`);
      }
    }
    if (result.budgetExhausted) break;
  }

  return base;
}
