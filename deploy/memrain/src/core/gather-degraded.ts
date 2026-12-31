import { SPEND_REASONS, type DegradedReason } from "./search/search-meta.ts";

export type GatherFailure = DegradedReason | "pages_failed" | "pages_over_budget" | "page_dates_failed" | "graph_failed"
  | "takes_keyword_failed" | "takes_vector_failed" | "take_embedding_failed" | "anchors_failed"
  | "trajectory_failed" | "trajectory_timeout" | "calibration_failed"
  | "entity_lookup_failed" | "alias_lookup_failed";

/** A failure here can hide a page or take that holds the answer; the other codes cost ranking or context only. */
const LOST_EVIDENCE: ReadonlySet<GatherFailure> = new Set([
  "pages_failed", "pages_over_budget", "embed_timeout", "vector_arm_failed", "keyword_timeout", "keyword_arm_failed",
  "keyword_candidates_incomplete", "title_arm_failed", ...SPEND_REASONS, "takes_keyword_failed", "takes_vector_failed", "take_embedding_failed",
]);

export function searchIncomplete(reasons: readonly GatherFailure[] | undefined): boolean {
  return reasons?.some((r) => LOST_EVIDENCE.has(r)) ?? false;
}

/** The one line an answer carries when part of its search was lost. */
export const PARTIAL_SEARCH_NOTE = "Part of the search did not finish, so this answer may miss something.";

export type OnGatherFailure = (reason: GatherFailure) => void;

/** Static stage codes only; never include database messages or corpus counts. */
export function gatherDiagnostics() {
  const reasons = new Set<GatherFailure>();
  return {
    note: (reason: GatherFailure): void => { reasons.add(reason); },
    fields: (): { gather_degraded?: GatherFailure[] } => reasons.size > 0
      ? { gather_degraded: [...reasons].sort() } : {},
  };
}
