/**
 * Per-request search outcomes, rolled up into the existing search_telemetry
 * table under the reserved mode {@link SEARCH_OUTCOME_TELEMETRY_MODE}: no new
 * table, no new column. Each hybrid search, `recall` and `context_pack` call
 * lands in exactly one of five buckets:
 *   - normal:           hits, every arm answered, nothing failed open
 *   - recovered:        hits with every retrieval arm intact after an optional
 *                       stage failed open (exact query cache read, expansion)
 *   - partial_degraded: an arm timed out, failed or ran out of candidates
 *                       (with or without hits; never counted as empty), or an
 *                       optional stage failed and nothing was found
 *   - empty_legitimate: no hits and nothing degraded
 *   - failed:           the search threw (a 57014 nobody caught, a lost connection)
 *
 * Privacy: a record carries closed enums, counts, a latency and a sanitized
 * 5-char SQLSTATE or error class. Query text, slugs, titles, chunk text and raw
 * error messages never enter this module or the rows it writes.
 */
import { isStatementTimeoutError } from "../retry.ts";
import { DEGRADED_REASONS, SPEND_REASONS, type DegradedReason } from "./search-meta.ts";

export const SEARCH_OUTCOME_TELEMETRY_MODE = "search_outcome";

export const SEARCH_OUTCOME_KINDS = [
  "normal",
  "recovered",
  "partial_degraded",
  "empty_legitimate",
  "failed",
] as const;
export type SearchOutcomeKind = (typeof SEARCH_OUTCOME_KINDS)[number];

/** The shapes of a hybrid search, then the two reads that answer without one. */
export const SEARCH_QUERY_FAMILIES = [
  "broad_unfiltered", "broad_source_scoped", "narrowed_filtered", "recall", "context_pack",
] as const;
export type SearchQueryFamily = (typeof SEARCH_QUERY_FAMILIES)[number];

const LATENCY_BUCKETS = ["le_100", "le_500", "le_2000", "le_8000", "gt_8000"] as const;
type LatencyBucket = (typeof LATENCY_BUCKETS)[number];

/** An arm lost or cut short: the result may miss what that arm would have found. */
const RUNTIME_DEGRADED: ReadonlySet<DegradedReason> = new Set([
  "embed_timeout",
  "vector_arm_failed",
  "keyword_timeout",
  "keyword_arm_failed",
  "keyword_candidates_incomplete",
  "title_arm_failed",
  ...SPEND_REASONS,
  "vector_candidates_incomplete",
]);

/** An optional stage failed open; the retrieval arms still answered in full. */
const RECOVERED_STAGES: ReadonlySet<DegradedReason> = new Set(["expansion_failed", "rerank_skipped", "paid_step_skipped"]);

export interface SearchOutcomeRecord {
  outcome: SearchOutcomeKind;
  query_family: SearchQueryFamily;
  latency_ms: number;
  degraded: DegradedReason[];
  hard_error_code?: string;
}

/** The filters that narrow a search; read from the options, never from the query text. */
export interface QueryFamilyInput {
  sourceIds?: readonly string[] | undefined;
  types?: readonly string[] | undefined;
  slugPrefix?: string | undefined;
  kind?: string | undefined;
  lang?: string | undefined;
  symbolKind?: string | undefined;
  nearSymbol?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  minTrust?: string | undefined;
}

export function classifyQueryFamily(opts: QueryFamilyInput): SearchQueryFamily {
  const narrowed =
    (opts.types?.length ?? 0) > 0 ||
    [opts.slugPrefix, opts.kind, opts.lang, opts.symbolKind, opts.nearSymbol, opts.since, opts.until, opts.minTrust]
      .some((v) => typeof v === "string" && v.trim().length > 0);
  if (narrowed) return "narrowed_filtered";
  return opts.sourceIds?.length === 1 ? "broad_source_scoped" : "broad_unfiltered";
}

export interface ClassifySearchOutcomeInput {
  hardError: boolean;
  resultsCount: number;
  degraded: readonly DegradedReason[];
  /** The query-cache read threw and the search fell through to a full run. */
  cacheErrored?: boolean;
}

export function classifySearchOutcome(input: ClassifySearchOutcomeInput): SearchOutcomeKind {
  if (input.hardError) return "failed";
  // A refusal after the retrieval arms answered cost an optional stage, not an arm.
  const optional: readonly DegradedReason[] = input.degraded.includes("paid_step_skipped") ? SPEND_REASONS : [];
  if (input.degraded.some((r) => RUNTIME_DEGRADED.has(r) && !optional.includes(r))) return "partial_degraded";
  const stageFailed = input.degraded.some((r) => RECOVERED_STAGES.has(r));
  // Nothing found after a stage failed open: the lost stage may have held the match.
  if (input.resultsCount <= 0) return stageFailed ? "partial_degraded" : "empty_legitimate";
  return input.cacheErrored === true || stageFailed ? "recovered" : "normal";
}

/** A 5-char SQLSTATE, `timeout` or `error`; never the message. */
export function classifyOutcomeErrorCode(err: unknown, depth = 0): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  if (isStatementTimeoutError(err)) return "timeout";
  if (depth < 2 && err && typeof err === "object") {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && cause !== err) return classifyOutcomeErrorCode(cause, depth + 1);
  }
  return "error";
}

function latencyBucket(ms: number): LatencyBucket {
  if (ms <= 100) return "le_100";
  if (ms <= 500) return "le_500";
  if (ms <= 2000) return "le_2000";
  if (ms <= 8000) return "le_8000";
  return "gt_8000";
}

export interface SearchOutcomeTelemetryRow {
  intent: string;
  count: number;
  /** Latency sum, carried in sum_rank1_score (float8) on the outcome rows only. */
  sumMs?: number;
}

/** One record → bounded rows (at most ~50 distinct intents a day). */
export function encodeSearchOutcomeRows(record: SearchOutcomeRecord): SearchOutcomeTelemetryRow[] {
  const ms = Math.max(0, Math.round(record.latency_ms));
  const rows: SearchOutcomeTelemetryRow[] = [
    { intent: `outcome:${record.query_family}:${record.outcome}`, count: 1, sumMs: ms },
    { intent: `latency_ms:${latencyBucket(ms)}`, count: 1 },
  ];
  for (const r of new Set(record.degraded)) rows.push({ intent: `degraded:${r}`, count: 1 });
  if (record.outcome === "failed" && record.hard_error_code) {
    rows.push({ intent: `hard_error:${record.hard_error_code}`, count: 1 });
  }
  return rows;
}

export interface SearchOutcomeFamilyStats {
  total: number;
  avg_latency_ms: number | null;
  by_outcome: Partial<Record<SearchOutcomeKind, number>>;
}

export interface SearchOutcomeStats {
  total_requests: number;
  by_outcome: Record<SearchOutcomeKind, number>;
  by_query_family: Partial<Record<SearchQueryFamily, SearchOutcomeFamilyStats>>;
  avg_latency_ms: number | null;
  latency_buckets_ms: Record<LatencyBucket, number>;
  degraded: Partial<Record<DegradedReason, number>>;
  hard_errors_by_code: Record<string, number>;
}

export function emptySearchOutcomeStats(): SearchOutcomeStats {
  return {
    total_requests: 0,
    by_outcome: { normal: 0, recovered: 0, partial_degraded: 0, empty_legitimate: 0, failed: 0 },
    by_query_family: {},
    avg_latency_ms: null,
    latency_buckets_ms: { le_100: 0, le_500: 0, le_2000: 0, le_8000: 0, gt_8000: 0 },
    degraded: {},
    hard_errors_by_code: {},
  };
}

const VALID_OUTCOMES: ReadonlySet<string> = new Set(SEARCH_OUTCOME_KINDS);
const VALID_FAMILIES: ReadonlySet<string> = new Set(SEARCH_QUERY_FAMILIES);
const VALID_LATENCY: ReadonlySet<string> = new Set(LATENCY_BUCKETS);
const VALID_DEGRADED: ReadonlySet<string> = new Set(DEGRADED_REASONS);
const SAFE_ERROR_CODE = /^(?:[0-9A-Z]{5}|timeout|error)$/;

/** Folds reserved rows into stats; unknown intents are ignored, so a row never echoes free text. */
export class SearchOutcomeAccumulator {
  readonly stats = emptySearchOutcomeStats();
  private totalMs = 0;
  private familyMs: Partial<Record<SearchQueryFamily, number>> = {};

  add(intent: string, count: number, sumMs: number): void {
    const s = this.stats;
    const [kind, a, b] = intent.split(":");
    if (kind === "outcome" && a && b && VALID_FAMILIES.has(a) && VALID_OUTCOMES.has(b)) {
      const fam = a as SearchQueryFamily;
      const out = b as SearchOutcomeKind;
      s.total_requests += count;
      s.by_outcome[out] += count;
      this.totalMs += sumMs;
      const entry = s.by_query_family[fam] ?? { total: 0, avg_latency_ms: null, by_outcome: {} };
      entry.total += count;
      entry.by_outcome[out] = (entry.by_outcome[out] ?? 0) + count;
      s.by_query_family[fam] = entry;
      this.familyMs[fam] = (this.familyMs[fam] ?? 0) + sumMs;
    } else if (kind === "latency_ms" && a && VALID_LATENCY.has(a)) {
      s.latency_buckets_ms[a as LatencyBucket] += count;
    } else if (kind === "degraded" && a && VALID_DEGRADED.has(a)) {
      const r = a as DegradedReason;
      s.degraded[r] = (s.degraded[r] ?? 0) + count;
    } else if (kind === "hard_error" && a && SAFE_ERROR_CODE.test(a)) {
      s.hard_errors_by_code[a] = (s.hard_errors_by_code[a] ?? 0) + count;
    }
  }

  finish(): SearchOutcomeStats {
    const s = this.stats;
    s.avg_latency_ms = s.total_requests > 0 ? this.totalMs / s.total_requests : null;
    for (const [fam, entry] of Object.entries(s.by_query_family) as [SearchQueryFamily, SearchOutcomeFamilyStats][]) {
      entry.avg_latency_ms = entry.total > 0 ? (this.familyMs[fam] ?? 0) / entry.total : null;
    }
    return s;
  }
}
