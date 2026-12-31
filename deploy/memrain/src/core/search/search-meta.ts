/**
 * Search meta — what a caller needs to tell "the brain has nothing" from "the
 * search ran degraded". `hybridSearch` reports it through the `onMeta` side
 * channel; the hits array itself never changes shape.
 *
 * The degraded vocabulary is closed on purpose. A non-operator caller gets
 * only the codes that describe the pipeline rather than the corpus: counts,
 * keyword_zero and budget_truncated are all computed before the dispatch-side
 * page and diary fences, so on an empty fenced result they would still tell
 * the caller that hidden content matched its query.
 */
import type { Intent } from "./intent.ts";
import type { RerankGateReason, SearchConfidence } from "./confidence-grade.ts";
import type { FanoutMeta } from "./alias-fanout.ts";
import { spendStopOf } from "../budget.ts";

export const DEGRADED_REASONS = [
  "embed_timeout",
  "vector_arm_failed",
  "keyword_timeout",
  "keyword_arm_failed",
  "keyword_candidates_incomplete",
  "title_arm_failed",
  "spend_limit_reached",
  "spend_off",
  "spend_request_too_large",
  "spend_stopped",
  "spend_unchecked",
  "paid_step_skipped",
  "keyword_zero",
  "expansion_failed",
  "budget_truncated",
  "rerank_skipped",
  "vector_candidates_incomplete",
] as const;

export type DegradedReason = (typeof DEGRADED_REASONS)[number];

/** "error": the cache read threw, so it was never consulted. */
export type SearchCacheState = "hit" | "miss" | "off" | "error";

export interface SearchMeta {
  /** A query vector was available, so the vector arm (or a cache built on one) served this call. */
  vectorEnabled: boolean;
  intent: Intent;
  /** The active search mode bundle name. */
  mode: string;
  cache: SearchCacheState;
  degraded: DegradedReason[];
  /** Candidates in the fused pool (or the cached ranked set on a cache hit), before hydrate, dedup and the k trim. */
  retrieved: number;
  returned: number;
  /** How sure the answer is, from the returned hits' evidence (operator-only); "unknown" on a cache hit. */
  confidence?: SearchConfidence;
  /** What the two-pass rerank did, when it was on (operator-only). */
  rerank?: RerankOutcome;
  /** What the alias fan-out searched, when the query named an entity (operator-only). */
  fanout?: FanoutMeta;
  /** Operator explain only. Stage intervals use a monotonic clock. */
  timings_ms?: Record<string, number>;
  pending_embeddings?: number | null;
}

/**
 * `ran`: the window holds the model's order. `failed`: the call failed, was
 * refused or answered nothing usable, and the window kept its fused order (the
 * search is `rerank_skipped`). `no_work`: fewer than two candidates.
 */
export interface RerankOutcome {
  outcome: "ran" | "failed" | "no_work";
  /** Relational pages the pin placed at the head of the rerank window. */
  pinned: number;
  /** MEMRAIN_RERANK_GATE=shadow only: whether the gate would have skipped the call, and on what. */
  would_skip?: boolean;
  gate_reason?: RerankGateReason;
}

export interface PublicSearchMeta {
  vectorEnabled: boolean;
  degraded: DegradedReason[];
}

/** Why a refused paid step was refused, in the order the notice picks one. */
export const SPEND_REASONS = ["spend_limit_reached", "spend_off", "spend_request_too_large", "spend_stopped", "spend_unchecked"] as const satisfies readonly DegradedReason[];

/** The reason a search reports for a refusal by the brain's own limit, prices or ledger. */
export function spendReason(refusal: unknown): (typeof SPEND_REASONS)[number] {
  switch (spendStopOf(refusal)) {
    case "day": return "spend_limit_reached";
    case "zero": return "spend_off";
    case "too_large": return "spend_request_too_large";
    case "no_price":
    case "path": return "spend_stopped";
    default: return "spend_unchecked";
  }
}

export function hasSpendReason(degraded: readonly string[]): boolean {
  return SPEND_REASONS.some((r) => degraded.includes(r));
}

/** Reason codes that do not depend on what the corpus holds. */
const CORPUS_INDEPENDENT_REASONS: ReadonlySet<DegradedReason> = new Set([
  "embed_timeout",
  "vector_arm_failed",
  "keyword_timeout",
  "keyword_arm_failed",
  "keyword_candidates_incomplete",
  "title_arm_failed",
  ...SPEND_REASONS,
  "paid_step_skipped",
]);

/**
 * The meta a non-operator caller (public ingress or an OAuth client) sees. A
 * refused rerank says that at least two pages matched, fenced ones included, so
 * its spending reason is left out with it: no match is missing, only an order.
 */
export function publicSearchMeta(meta: SearchMeta): PublicSearchMeta {
  const rerankRefused = meta.degraded.includes("rerank_skipped") && meta.degraded.includes("paid_step_skipped");
  return {
    vectorEnabled: meta.vectorEnabled,
    degraded: meta.degraded.filter((r) => CORPUS_INDEPENDENT_REASONS.has(r) && !(rerankRefused && (r === "paid_step_skipped" || hasSpendReason([r])))),
  };
}

const REASON_TEXT: Record<DegradedReason, string> = {
  embed_timeout: "vector arm unavailable (embed_timeout)",
  vector_arm_failed: "vector arm unavailable (vector_arm_failed)",
  keyword_timeout: "keyword arm timed out",
  keyword_arm_failed: "keyword arm unavailable",
  keyword_candidates_incomplete: "identifier keyword probe unavailable",
  title_arm_failed: "title arm unavailable",
  spend_limit_reached: "the daily spending limit is reached",
  spend_off: "the daily spending limit is zero",
  spend_request_too_large: "one request costs more than the daily spending limit",
  spend_stopped: "paid search is stopped (see the Spend page)",
  spend_unchecked: "the spending could not be checked",
  paid_step_skipped: "a paid step was skipped",
  keyword_zero: "keyword search found nothing",
  expansion_failed: "query expansion failed",
  budget_truncated: "token budget dropped hits",
  rerank_skipped: "rerank skipped",
  vector_candidates_incomplete: "vector arm ran out of candidates inside the filter",
};

const SPEND_CAUSE: Record<(typeof SPEND_REASONS)[number], string> = {
  spend_limit_reached: "Today's limit for paid searches is reached",
  spend_off: "Paid search is turned off",
  spend_request_too_large: "This search costs more than the daily limit allows",
  spend_stopped: "Paid search is stopped (the Spend page says why)",
  spend_unchecked: "Memrain could not check today's spending",
};

/** What a person reads when a paid step of a search was refused: why, and what is missing. Null for any other search. */
export function spendNotice(degraded: readonly string[] | undefined): string | null {
  const reason = SPEND_REASONS.find((r) => degraded?.includes(r));
  if (!reason) return null;
  const missing = degraded!.includes("paid_step_skipped") ? "one step of this search was skipped" : "only word matches are shown";
  return `${SPEND_CAUSE[reason]}, so ${missing}.${reason === "spend_unchecked" ? " Try again in a minute." : ""}`;
}

/** One-line explanation of an empty result, for the CLI's stderr. */
export function formatDegradedNotice(
  meta: Pick<SearchMeta, "degraded" | "vectorEnabled">,
): string {
  if (meta.degraded.length === 0) return "no results";
  const parts = meta.degraded.map((r) =>
    r === "keyword_zero" && !meta.vectorEnabled
      ? "keyword-only search found nothing"
      : REASON_TEXT[r],
  );
  return `no results - ${parts.join("; ")}`;
}
