// The Predictions page (http/predictions.ts): what it lists, what its buttons
// answer and how a result reads. No DOM or React, so the root type check and
// test runner can load it.
import { sourceName } from "./collections.ts";

export type PredictionState = "answer" | "open" | "resolved" | "undated";
export type PredictionQuality = "correct" | "incorrect" | "partial" | "unresolvable";

export interface Prediction {
  id: number;
  /** Sent back with an answer, which is refused when somebody changed the prediction meanwhile. */
  revision: string;
  claim: string;
  /** people/<name>, companies/<name>, `brain` for Memrain; null when nobody is named. */
  holder: string | null;
  weight: number;
  since: string | null;
  until: string | null;
  quality: PredictionQuality | null;
  resolved_at: string | null;
  by: "you" | "memrain" | "other" | null;
  check: { verdict: PredictionQuality; confidence: number; at: string } | null;
  page: string | null;
  title: string | null;
  source_url: string | null;
}
export interface PredictionList { items: Prediction[]; next_cursor: string | null }
export interface PredictionAsk { state: PredictionState; q: string; cursor: string | null }

export interface RecordRow { name: string; known: number; right: number; wrong: number; partly: number; accuracy: number | null; few: boolean }
export interface PredictionSummary {
  counts: Record<PredictionState, number>;
  record: { all: Omit<RecordRow, "name"> & { by_person: number }; domains: RecordRow[]; holders: RecordRow[]; sources: RecordRow[] };
  statements: string[];
  statements_at: string | null;
  /** The source they speak of, when there are results from several. */
  statements_source: string | null;
  /** The last report of opinions that may no longer hold. */
  outdated: { slug: string; at: string } | null;
  /** The person may pay for checking again. */
  paid: boolean;
  judge_again: { started_at: string; finished_at: string | null; looked_at: number; judged: number; errors: number; stopped: boolean } | null;
}
export interface FoundDates { found: number; examples: Array<{ claim: string; until: string }>; plan: string; saved?: number }
export interface JudgePlan { takes: number; about_usd: number | null; max_usd: number | null }

export interface PredictionCalls {
  list: (ask: PredictionAsk, signal?: AbortSignal) => Promise<PredictionList>;
  summary: (signal?: AbortSignal) => Promise<PredictionSummary>;
  /** `waiting`: the page is the owner's, who decides about the answer. */
  resolve: (id: number, revision: string, quality: PredictionQuality) => Promise<{ state: "resolved" | "waiting"; quality: PredictionQuality; revision?: string }>;
  /** What it would save; with the `plan` of that, it saves it. */
  dates: (plan?: string) => Promise<FoundDates>;
  judgePlan: () => Promise<JudgePlan>;
  judgeAgain: (maxUsd: number) => Promise<{ started: true }>;
}

/** The five requests, sent with a panel's own `call`. */
export function predictionCalls(prefix: string, call: (path: string, init?: RequestInit) => Promise<unknown>): PredictionCalls {
  const post = (path: string, body: unknown) => call(`${prefix}${path}`, { method: "POST", body: JSON.stringify(body) });
  const withSignal = (signal?: AbortSignal) => (signal ? { signal } : undefined);
  return {
    list: ({ state, q, cursor }, signal) => call(`${prefix}?${new URLSearchParams({ state, ...(q && { q }), ...(cursor && { cursor }) })}`, withSignal(signal)) as Promise<PredictionList>,
    summary: (signal) => call(`${prefix}/summary`, withSignal(signal)) as Promise<PredictionSummary>,
    resolve: (id, revision, quality) => post("/resolve", { id, revision, quality }) as ReturnType<PredictionCalls["resolve"]>,
    dates: (plan) => post("/dates", plan === undefined ? {} : { plan }) as Promise<FoundDates>,
    judgePlan: () => post("/judge-again", {}) as Promise<JudgePlan>,
    judgeAgain: (maxUsd) => post("/judge-again", { max_usd: maxUsd }) as Promise<{ started: true }>,
  };
}

/** The parts of the page; `undated` has no tab, only a link under the first. */
export const PREDICTION_PARTS: ReadonlyArray<{ id: PredictionState; param: string; title: string; intro: string; empty: string }> = [
  { id: "answer", param: "answer", title: "To answer", intro: "Predictions you can answer now. Say how each one turned out.", empty: "Nothing to answer now. A prediction shows up here once its day has passed." },
  { id: "open", param: "open", title: "Not due yet", intro: "Predictions whose day is still to come, the next one first.", empty: "No prediction has a day still to come." },
  { id: "resolved", param: "results", title: "Results", intro: "How often the predictions came true.", empty: "No answers yet. Each prediction you answer shows up here." },
  { id: "undated", param: "undated", title: "Without a date", intro: "These name no day, so nothing reminds you of them. Answer the ones you know.", empty: "Every prediction has a date." },
];
export const predictionPart = (param: string | null) => PREDICTION_PARTS.find((p) => p.param === param) ?? PREDICTION_PARTS[0]!;

export const ANSWERS: ReadonlyArray<readonly [PredictionQuality, string]> = [["correct", "Came true"], ["incorrect", "Did not"], ["partial", "Partly"], ["unresolvable", "Cannot tell"]];
export const RESULT: Record<PredictionQuality, string> = { correct: "Came true", incorrect: "Did not come true", partial: "Partly came true", unresolvable: "Cannot be told" };

/** `people/mira-voss` as a name. */
export function holderName(holder: string): string {
  if (holder === "brain") return "Memrain";
  if (holder === "world") return "Nobody named";
  return holder.slice(holder.indexOf("/") + 1).split(/[-_]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") || holder;
}
/** Nobody is shown another person's own space, so the one listed is the reader's. */
export const spaceName = (id: string): string => (id.startsWith("person-") ? "Your personal space" : sourceName(id));

/** "8 of 10 right, 1 partly", or that there are too few results to say. */
export function recordText({ right, wrong, partly, few }: Omit<RecordRow, "name">): string {
  const sides = right + wrong;
  const also = partly > 0 ? `, ${partly} partly` : "";
  return few ? `too few to say (${sides} right or wrong${also})` : `${right} of ${sides} right${also}`;
}
