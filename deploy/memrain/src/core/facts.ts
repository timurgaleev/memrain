/**
 * Entity facts — append-only fact ledger per entity, plus the
 * `entityRecall` aggregator that returns the entity's page row +
 * top-confidence facts + most-recent timeline events in a single
 * call. The combined response is what the agent reaches for when
 * the operator asks "what do I know about X?".
 *
 * Schema: `entity_facts` (migration 018).
 *
 * Writes are append-only, but a RESTATEMENT is not a new claim: an identical
 * claim about the same subject, from the same source and the same writer,
 * refreshes the row already on file instead of stacking a twin (see
 * `findLiveClaim` — the same identity the consolidate phase promotes takes
 * under). Chunk-sourced facts keep their narrower index-backed idempotency on
 * (entity_slug, fact, source_chunk_id, speaker) on top of it (migration 132).
 */
import { andMemberLineage, currentIsolation, memberLineageWhere } from "./member-isolation.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { supersededValidUntilSql } from "./fact-validity.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { getWithdrawalDetail, type WithdrawalDetail } from "./fact-withdrawals.ts";
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { andSourceScope } from "./source-scope.ts";
import { embedText } from "./embedding.ts";
import { getPage, lockPageSlugs, validateSlug, type PageRow } from "./pages.ts";
import {
  getEntityTimeline,
  type TimelineEventRow,
} from "./timeline.ts";
import {
  DEFAULT_FACT_KIND,
  effectiveConfidence,
  factDecayEnabled,
} from "./facts-decay.ts";
import {
  classifyFact,
  defaultClassifierLlmFn,
  CHEAP_THRESHOLD,
  FALLBACK_THRESHOLD,
  type FactCandidate,
} from "./facts-classify.ts";
import type { LlmFn } from "./llm/haiku.ts";
import type { BudgetTracker } from "./budget.ts";
import { guardFields } from "./secret-scan.ts";
import { withdrawLockKey } from "./fact-withdrawals.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import { OperationError } from "./operation-error.ts";
import { flagRowAt, holdIfQuarantined, rowHoldVerdict, RowGateError, type ProspectiveFact, type RowHeld } from "./write-gate-rows.ts";
import { readEntityIdentity, type EntityIdentity } from "./person-identity.ts";
import { contestedWith } from "./typed-conflicts.ts";
import { knownAsOfLiveSql, normalizeSlot, readWithSlotEnds, slotValueHash, type SlotReadScope } from "./fact-slots.ts";
import { contestIfLessTrusted, type Contested } from "./trust-proposals.ts";

/**
 * Insert-time dedup / supersede knobs (migration 038 fact embedding + the
 * facts-classify cascade). Providing this object OPTS IN to the classify path
 * for this call regardless of env (the test seam); production callers leave it
 * undefined and let `MEMRAIN_FACTS_DEDUP` govern. All fields default sensibly.
 */
export interface FactDedupOptions {
  /** Embedder for the new fact (tests). Defaults to the Bedrock Titan path. */
  embed?: (text: string) => Promise<number[]>;
  /** Haiku seam for the classifier step (tests). Defaults to the shared helper
   *  ONLY when `MEMRAIN_FACTS_DEDUP_LLM` is on; otherwise the LLM step is skipped. */
  llmFn?: LlmFn;
  /** Budget guard for the paid classifier call. */
  budget?: BudgetTracker;
  /** Model id used for budget pricing. */
  modelId?: string;
  /** Cosine fast-path threshold (default 0.95). */
  cheapThreshold?: number;
  /** Classifier-failure fallback threshold (default 0.92). */
  fallbackThreshold?: number;
  /** Cap on entity-prefiltered candidates fetched (default 5). */
  candidateLimit?: number;
}

export interface AddFactInput {
  entity_slug: string;
  fact: string;
  confidence?: number;
  source_slug?: string;
  source_chunk_id?: string;
  /**
   * Who recorded the claim. Omitted -> the row is credited to
   * `UNATTRIBUTED_WRITER`: provenance is an invariant of the ledger, not a
   * courtesy of one caller, and "we never recorded it" is a fact worth stating
   * out loud rather than leaving as a NULL every reader has to interpret.
   */
  written_by?: string;
  /**
   * Tenant source scope (migration 047). Omitted -> the column DEFAULT
   * 'default' applies, preserving whole-brain behavior.
   */
  source_id?: string;
  /** Fact category (migration 037). Validated against the CHECK set; an
   *  omitted or unrecognized value floors to `DEFAULT_FACT_KIND` so the claim
   *  ages (a NULL kind is invisible to decay). */
  kind?: string;
  /** Notability ordinal (migration 037). Validated against the CHECK set; an
   *  unrecognized value is dropped to NULL. */
  notability?: string;
  /**
   * Validity anchor (migration 037 `valid_from`): the calendar date the claim
   * became true, which is NOT the same as when it was recorded. A backfilled
   * transcript carries the conversation's own date; omitted -> NULL, and the
   * decay/recency surfaces fall back to `written_at` as before. Accepts
   * `YYYY-MM-DD` or a full ISO timestamp (reduced to its UTC calendar date).
   */
  valid_from?: string;
  /**
   * Typed-claim metadata (migration 070). Present when the fact is a numeric
   * claim; drives the metric-trajectory regression + drift analysis. All
   * optional and free-form. `claim_metric` is normalized to lowercase
   * snake_case; a non-finite `claim_value` is dropped to NULL.
   */
  claim_metric?: string;
  claim_value?: number;
  claim_unit?: string;
  claim_period?: string;
  /** Event-shaped row marker (migration 070), e.g. `meeting`, `job_change`. */
  event_type?: string;
  /**
   * Lifecycle metadata (migration 085). `visibility` gates remote reads
   * ('private' default | 'world'); `context` is a free-text situational note;
   * `source_session` is the opaque capture-session id behind the recall
   * session filter. All optional; an unrecognized visibility falls back to
   * the column DEFAULT 'private'.
   */
  visibility?: string;
  context?: string;
  source_session?: string;
  /**
   * Who asserted the claim (migration 130): 'user' | 'assistant' | 'other'.
   * Anything else, or omitted, stores NULL — the speaker was not recorded.
   * Part of the claim's identity: an assistant's suggestion never refreshes
   * the user's own claim of the same words.
   */
  attributed_to?: string;
  /**
   * The authenticated principal behind the write (migration 134). Unlike
   * `written_by`, which a caller names, this comes from the caller's
   * credentials; it is audit-only and never part of the claim's identity.
   */
  written_by_principal?: string;
  /**
   * Insert-time dedup / supersede. Present -> opt in for this call; absent ->
   * governed by `MEMRAIN_FACTS_DEDUP` (default OFF, exact-tuple dedup only).
   */
  dedup?: FactDedupOptions;
  /**
   * The slot the fact states (migration 182): where the subject lives, who
   * employs them or their role. Normalized by `normalizeSlot`; anything else
   * stores no slot. A later value of the same slot ends this one at read time.
   */
  slot?: { dimension: string; value: string };
  /**
   * `throw`: a fact whose trust tier the write gate cannot read is refused
   * with RowGateError instead of being held (write-gate-rows.ts).
   */
  gate_on_error?: "throw";
  /**
   * `pass`: the caller already ran `rowHoldVerdict` on this row as part of a
   * batch it writes all-or-nothing, and the gate let it through; that decision
   * stands and the gate is not asked again mid-batch.
   */
  gate_precheck?: "pass";
  /**
   * Publication guard for a fact extracted from a page: write only while the
   * page still holds the body the extractor read (this content hash). Checked
   * first, and again under the page's write lock in the insert transaction, so
   * a late run over an older body never lands after a newer write. A stale
   * write stores nothing and returns `stale`.
   */
  publish_if?: { slug: string; source_id: string; content_hash: string };
  /**
   * The fact this one is about to replace: write only while that fact is on
   * the same entity, judged under the page's write lock. A rename at the same
   * moment moves both or neither. Else nothing is stored and `stale` returned.
   */
  beside_fact?: number;
}

/** Allowed `kind` values — mirrors the migration 037 CHECK constraint. */
const KIND_VALUES: ReadonlySet<string> = new Set([
  "event",
  "preference",
  "commitment",
  "belief",
  "fact",
]);
/** Allowed `notability` values — mirrors the migration 037 CHECK constraint. */
const NOTABILITY_VALUES: ReadonlySet<string> = new Set(["high", "medium", "low"]);
/** Allowed `visibility` values — mirrors the migration 085 CHECK constraint. */
const VISIBILITY_VALUES: ReadonlySet<string> = new Set(["private", "world"]);
/** Allowed `attributed_to` values — mirrors the migration 130 CHECK constraint. */
const ATTRIBUTION_VALUES: ReadonlySet<string> = new Set(["user", "assistant", "other"]);

/** Normalize a caller-supplied kind to an allowed value, else the decay floor
 *  (never let a bad value reach — and abort on — the CHECK constraint, and
 *  never let a claim land with the blank kind decay cannot see). */
function normaliseKind(k: string | undefined): string {
  if (typeof k !== "string") return DEFAULT_FACT_KIND;
  const v = k.trim().toLowerCase();
  return KIND_VALUES.has(v) ? v : DEFAULT_FACT_KIND;
}

/** Normalize a caller-supplied notability to an allowed value, else NULL. */
function normaliseNotability(n: string | undefined): string | null {
  if (typeof n !== "string") return null;
  const v = n.trim().toLowerCase();
  return NOTABILITY_VALUES.has(v) ? v : null;
}

/** Normalize a caller-supplied visibility, else NULL (column DEFAULT applies). */
function normaliseVisibility(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return VISIBILITY_VALUES.has(s) ? s : null;
}

/** Normalize a caller-supplied speaker, else NULL (not recorded). */
function normaliseAttribution(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return ATTRIBUTION_VALUES.has(s) ? s : null;
}

/** Canonicalize a free-form label (metric / event_type) to lowercase
 *  snake_case so trajectory grouping is stable; empty/non-string → NULL. */
function normaliseLabel(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    // Measured linear through addFact: 0.3 ms net of the DB write at 128 K, on
    // a 128 K underscore run. The collapse above is the cap — it rewrites every
    // run of non-alphanumerics to a SINGLE `_`, so by the time this pattern runs
    // the string cannot hold `__`, and the `_+` attack string is unreachable.
    // eslint-disable-next-line regexp/no-super-linear-move
    .replace(/^_+|_+$/g, "");
  return s.length > 0 ? s : null;
}

/** An ISO calendar date or instant (`YYYY-MM-DD`, optional `T`/space time and
 *  zone); null for anything the date parser would only guess at ("03/04/2026",
 *  "next friday") or a day the calendar does not have ("2026-02-30"). */
export function parseFactInstant(text: string): Date | null {
  const day = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(text)?.[1];
  if (!day || new Date(day).toJSON()?.slice(0, 10) !== day) return null;
  // Postgres renders a whole-hour offset as `+00`, which the JS parser refuses.
  const date = new Date(text.replace(" ", "T").replace(/(T[\d:.]+[+-]\d{2})$/, "$1:00"));
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999 ? date : null;
}

/** Reduce a caller-supplied date to the `YYYY-MM-DD` the DATE column stores.
 *  A timestamp with a zone is anchored in UTC so the stored day never drifts
 *  with the process timezone; one without a zone keeps its written day. Blank
 *  is no date; anything that is not an ISO date is refused, never guessed. */
function normaliseDate(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (s.length === 0) return null;
  const d = parseFactInstant(s);
  if (d === null) {
    throw new OperationError(
      "invalid_params",
      `valid_from: ${JSON.stringify(s.slice(0, 64))} is not an ISO date`,
      "Pass YYYY-MM-DD or a full ISO timestamp such as 2026-03-04T12:00:00Z.",
    );
  }
  return /[T ]\d{2}:[\d:.]*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(s) ? d.toISOString().slice(0, 10) : s.slice(0, 10);
}

/** A finite numeric claim value, else NULL. */
function normaliseClaimValue(v: number | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A trimmed non-empty free-form string cell, else NULL. */
function normaliseText(v: string | undefined): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

/**
 * Insert-time dedup is opt-in. An explicit `input.dedup` enables it for the
 * call (tests / callers); otherwise `MEMRAIN_FACTS_DEDUP` governs. The paid Haiku
 * classifier step is separately gated by `MEMRAIN_FACTS_DEDUP_LLM` — with it off
 * only the free cosine fast-path runs.
 */
export function factsDedupEnabled(
  env: string | undefined = process.env.MEMRAIN_FACTS_DEDUP,
): boolean {
  const v = (env ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function factsDedupLlmEnabled(
  env: string | undefined = process.env.MEMRAIN_FACTS_DEDUP_LLM,
): boolean {
  const v = (env ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

interface ResolvedDedup {
  embed: (text: string) => Promise<number[]>;
  llmFn?: LlmFn;
  budget?: BudgetTracker;
  modelId?: string;
  cheapThreshold: number;
  fallbackThreshold: number;
  candidateLimit: number;
}

/** Resolve the effective dedup config, or null when the path is off. */
function resolveDedup(input: AddFactInput): ResolvedDedup | null {
  const d = input.dedup;
  if (d) {
    const llmFn = d.llmFn ?? (factsDedupLlmEnabled() ? defaultClassifierLlmFn() : undefined);
    return {
      embed: d.embed ?? ((t) => embedText(t)),
      ...(llmFn ? { llmFn } : {}),
      ...(d.budget ? { budget: d.budget } : {}),
      ...(d.modelId ? { modelId: d.modelId } : {}),
      cheapThreshold: d.cheapThreshold ?? CHEAP_THRESHOLD,
      fallbackThreshold: d.fallbackThreshold ?? FALLBACK_THRESHOLD,
      candidateLimit: d.candidateLimit ?? 5,
    };
  }
  if (!factsDedupEnabled()) return null;
  const llmFn = factsDedupLlmEnabled() ? defaultClassifierLlmFn() : undefined;
  return {
    embed: (t) => embedText(t),
    ...(llmFn ? { llmFn } : {}),
    cheapThreshold: CHEAP_THRESHOLD,
    fallbackThreshold: FALLBACK_THRESHOLD,
    candidateLimit: 5,
  };
}

/**
 * `entity_facts.id` is BIGSERIAL, and the Postgres driver hands int8 back as a
 * string while PGLite returns a number. Every id that leaves this module goes
 * through here so a client sees one JSON type on both engines and can pass the
 * id straight back to `recall` / `forget_fact`. Throws instead of returning NaN
 * so a corrupt value fails loudly rather than being written to a response.
 */
export function toFactId(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" || typeof v === "bigint" ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`fact id is not a positive safe integer: ${String(v).slice(0, 32)}`);
  }
  return n;
}

function toFactIdOrNull(v: unknown): number | null {
  return v === null || v === undefined ? null : toFactId(v);
}

/** Normalize the BIGINT id columns of a fact row (see `toFactId`). */
export function normalizeFactRow<
  T extends { id: number; superseded_by: number | null; consolidated_into: number | null },
>(row: T): T {
  return {
    ...row,
    id: toFactId(row.id),
    superseded_by: toFactIdOrNull(row.superseded_by),
    consolidated_into: toFactIdOrNull(row.consolidated_into),
  };
}

/**
 * Entity-prefiltered nearest-neighbour candidates for the classifier, scored by
 * cosine similarity (`1 - <=> distance`) and ordered best-first. Scoped to the
 * new fact's effective source so dedup never crosses a tenant boundary, and to
 * live (non-tombstoned) embedded rows.
 */
async function fetchDedupCandidates(
  storage: Storage,
  entitySlug: string,
  vecJson: string,
  effectiveSource: string,
  limit: number,
  attributedTo: string | null,
): Promise<FactCandidate[]> {
  const r = await storage.engine().query<{
    id: number;
    fact: string;
    kind: string | null;
    cos: number;
  }>(
    `SELECT id, fact, kind, 1 - (embedding <=> $2::vector) AS cos
       FROM entity_facts
      WHERE entity_slug = $1
        AND forgotten_at IS NULL
        AND embedding IS NOT NULL
        AND source_id = $3
        -- dimensional ontology rows have their own read path; never a dedup match.
        AND dimension IS NULL
        -- a row hidden with its page would swallow the new claim (findLiveClaim).
        AND ${factSourceEligibleSql()}
        -- one speaker's claim never collapses onto another's (mig130).
        AND attributed_to IS NOT DISTINCT FROM $5::text${andMemberLineage("fact", "entity_facts.id")}
      ORDER BY embedding <=> $2::vector
      LIMIT $4`,
    [entitySlug, vecJson, effectiveSource, limit, attributedTo],
  );
  return r.rows.map((row) => ({
    id: toFactId(row.id),
    fact: row.fact,
    kind: row.kind,
    cos: Number(row.cos),
  }));
}

/**
 * Writer credited to a claim whose caller named none. The MCP `add_fact` tool
 * credits its own identity, but it is one caller of many — the CLI, the
 * extractor and every future writer reach the ledger through `addFact`, so the
 * invariant "every fact names a writer" belongs here. A sentinel beats a NULL:
 * it says provenance was never recorded, which is a readable answer, where NULL
 * is a hole every read surface has to guess at.
 */
export const UNATTRIBUTED_WRITER = "unattributed";

/**
 * The ledger's identity for "this claim is already on file": one subject, one
 * tenant source, one writer, byte-identical text. It is the tuple the
 * consolidate phase already promotes takes under (cycle/consolidate-facts.ts),
 * shared so the two paths cannot drift into separate notions of the same claim.
 *
 * `source_id` is the EFFECTIVE source ('default' when a caller left the column
 * to its DEFAULT), so a re-save that omits the tenant still matches its own
 * earlier write.
 *
 * `attributed_to` (migration 130) is part of it: the assistant recommending
 * something is not the user claiming it, so one never refreshes the other.
 * Omitted means NULL — a claim with no recorded speaker, as every legacy row
 * and every consolidated take is.
 */
export interface ClaimIdentity {
  entity_slug: string;
  source_id: string;
  fact: string;
  written_by: string;
  attributed_to?: string | null;
}

/** The narrow query surface an Engine and an in-transaction handle both meet. */
type Queryable = Pick<Engine, "query">;

/**
 * Id of the LIVE row already holding this claim, or null. Tombstoned rows are
 * excluded on purpose: a forgotten claim stays forgotten, and re-asserting it
 * never quietly resurrects the row the operator retired (the withdrawal ledger,
 * migration 112, keeps it from landing live at all). Nor is a row closed to
 * the caller by a folder rule or its lineage: that one is neither refreshed nor
 * told of, and the caller's claim lands beside it. Nor is a row no read shows
 * because its source page is deleted or held (factSourceEligibleSql): settled
 * on it, the claim would be lost; a row that names no page is unaffected.
 * Dimensional ontology rows (mig097) have their own write path and are never a match here.
 */
export async function findLiveClaim(
  q: Queryable,
  id: ClaimIdentity,
): Promise<number | null> {
  const r = await q.query<{ id: number }>(
    `SELECT id FROM entity_facts
      WHERE entity_slug = $1 AND source_id = $2 AND fact = $3 AND written_by = $4
        AND attributed_to IS NOT DISTINCT FROM $5::text
        AND forgotten_at IS NULL
        AND dimension IS NULL AND ${factSourceEligibleSql()}${andMemberLineage("fact", "entity_facts.id")}
      ORDER BY id
      LIMIT 1`,
    [id.entity_slug, id.source_id, id.fact, id.written_by, id.attributed_to ?? null],
  );
  return toFactIdOrNull(r.rows[0]?.id);
}

/**
 * A claim with a speaker adopts the live row holding the same claim with no
 * speaker recorded (every row written before migration 130): the same identity,
 * or — for a chunk-sourced claim — the same (entity, fact, chunk) in the same
 * source. The row takes the speaker instead of a twin landing beside it, so a
 * re-extraction does not duplicate the legacy ledger. Only a NULL row is ever
 * adopted, so one speaker's claim never takes over another's. Returns the
 * adopted id, or null.
 */
export async function adoptUnattributedClaim(
  q: Queryable,
  id: ClaimIdentity & { attributed_to: string },
  chunkId: string | null,
): Promise<number | null> {
  const r = await q.query<{ id: number }>(
    `UPDATE entity_facts SET attributed_to = $5
      WHERE attributed_to IS NULL
        AND id = (
          SELECT e.id FROM entity_facts e
           WHERE e.entity_slug = $1 AND e.source_id = $2 AND e.fact = $3
             AND (e.written_by = $4 OR ($6::text IS NOT NULL AND e.source_chunk_id = $6))
             AND e.attributed_to IS NULL
             AND e.forgotten_at IS NULL
             AND e.dimension IS NULL AND ${factSourceEligibleSql("e")}${andMemberLineage("fact", "e.id")}
             -- never take a chunk tuple this speaker already holds
             AND NOT EXISTS (
               SELECT 1 FROM entity_facts o
                WHERE o.entity_slug = e.entity_slug AND o.fact = e.fact
                  AND o.source_chunk_id = e.source_chunk_id AND o.attributed_to = $5
             )
           ORDER BY e.id
           LIMIT 1)
      RETURNING id`,
    [id.entity_slug, id.source_id, id.fact, id.written_by, id.attributed_to, chunkId],
  );
  return toFactIdOrNull(r.rows[0]?.id);
}

export interface FactRow {
  id: number;
  source_id: string;
  /** Number of visible copies represented by this row; absent on audit reads. */
  collapsed_count?: number;
  entity_slug: string;
  fact: string;
  confidence: number;
  source_slug: string | null;
  source_chunk_id: string | null;
  written_by: string | null;
  written_at: string;
  /** mig037 metadata. NULL on legacy rows / a fence without these columns. */
  kind: string | null;
  notability: string | null;
  /** DATE text `YYYY-MM-DD` or NULL. */
  valid_from: string | null;
  valid_until: string | null;
  /** mig085 lifecycle. 'private' on every pre-085 row (backfilled DEFAULT). */
  visibility: string;
  superseded_by: number | null;
  consolidated_into: number | null;
  context: string | null;
  source_session: string | null;
  /** mig130 speaker ('user' | 'assistant' | 'other'); NULL when not recorded. */
  attributed_to: string | null;
  /** mig043 tombstone; NULL on every live row (the default read set). */
  forgotten_at: string | null;
  /** Ids of visible typed claims this one conflicts with (recall only; absent when none). */
  contested_with?: number[];
  /**
   * The slot the fact states (migration 182), present only on slotted rows:
   * when it was said (first written), and, once a later value of the same
   * slot ended it at read time, when and by which fact.
   */
  slot?: { dimension: string; value: string; said_at: string; ended_at?: string; ended_by?: number };
}

export interface AddFactResult {
  id: number | null;
  entity_slug: string;
  /** False when the claim was already on file — the row on file was refreshed
   *  (see `findLiveClaim`) or the chunk tuple collided — so nothing new landed. */
  inserted: boolean;
  /** Set when the claim was withdrawn by an earlier forget (migration 112):
   *  nothing was written and `id` is null. */
  withdrawn?: true;
  withdrawn_detail?: WithdrawalDetail;
  /** Set when the write gate held the claim for the owner: nothing was stored and `id` is null. */
  held?: RowHeld;
  /** Set when the fact would have replaced a more trusted one: that fact stays, and a trust proposal asks the owner. */
  contested?: Contested;
  /** Set when `publish_if` or `beside_fact` no longer matched: the page moved on and nothing was written. */
  stale?: true;
}

/** Whether the page still holds the body a publication was read from. */
export async function pageStillAt(engine: Engine, p: NonNullable<AddFactInput["publish_if"]>): Promise<boolean> {
  const r = await engine.query(
    `SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND content_hash = $3 AND deleted_at IS NULL`,
    [p.slug, p.source_id, p.content_hash],
  );
  return r.rows.length > 0;
}

/**
 * True when a forget has withdrawn this claim for this source, visibility and
 * subject (migration 112). The claim key is computed by the same SQL function
 * the insert trigger uses, so the two cannot disagree on what "the same claim"
 * means. A null visibility matches a withdrawal at any visibility: a writer
 * that narrows a claim's visibility must not bring back one forgotten at another.
 */
export async function isClaimWithdrawn(
  q: Queryable,
  key: { source_id: string; visibility: string | null; entity_slug: string; fact: string },
): Promise<boolean> {
  const r = await q.query<{ hit: number }>(
    `SELECT 1 AS hit FROM fact_withdrawals
      WHERE source_id = $1 AND ($2::text IS NULL OR visibility = $2) AND entity_slug = $3
        AND claim_key = memrain_fact_claim_key($4) LIMIT 1`,
    [key.source_id, key.visibility, key.entity_slug, key.fact],
  );
  return r.rows.length > 0;
}

function normaliseConfidence(c: number | undefined): number {
  if (c === undefined) return 1.0;
  if (typeof c !== "number" || Number.isNaN(c)) {
    throw new TypeError("confidence must be a number in [0, 1]");
  }
  if (c < 0 || c > 1) {
    throw new Error("confidence must be in [0, 1]");
  }
  return c;
}

/**
 * Append a fact about an entity.
 *
 * A claim already on file under the same identity (subject, tenant source,
 * writer, text — `findLiveClaim`) is REFRESHED, not duplicated: re-saving a page
 * re-asserts its claims, it does not add new ones, and the ledger used to grow a
 * copy per save. Chunk-sourced facts additionally keep the index-backed
 * idempotency on (entity_slug, fact, source_chunk_id, speaker), which still catches a
 * re-emit that changed writer; a re-emit carrying a different `valid_from`
 * corrects the stored date in place instead of being swallowed.
 */
export async function addFact(
  storage: Storage,
  input: AddFactInput,
): Promise<AddFactResult> {
  validateSlug(input.entity_slug);
  if (typeof input.fact !== "string" || input.fact.length === 0) {
    throw new Error("fact must be a non-empty string");
  }
  const conf = normaliseConfidence(input.confidence);
  const sourceSlug = input.source_slug ?? null;
  if (sourceSlug !== null) validateSlug(sourceSlug);
  const chunkId = input.source_chunk_id ?? null;
  // Provenance is an invariant of the ledger: a caller that names no writer is
  // credited to the sentinel rather than landing anonymous. Blank / whitespace
  // is not provenance either.
  const writtenBy = normaliseText(input.written_by) ?? UNATTRIBUTED_WRITER;
  const kind = normaliseKind(input.kind);
  const notability = normaliseNotability(input.notability);
  const validFrom = normaliseDate(input.valid_from);
  // Typed-claim metadata (mig070): normalized-or-NULL, stamped only when set.
  const claimMetric = normaliseLabel(input.claim_metric);
  const claimValue = normaliseClaimValue(input.claim_value);
  const claimUnit = normaliseText(input.claim_unit);
  const claimPeriod = normaliseText(input.claim_period);
  const eventType = normaliseLabel(input.event_type);
  // Lifecycle metadata (mig085): normalized-or-NULL, stamped only when set so
  // the columns' DEFAULTs apply otherwise.
  const visibility = normaliseVisibility(input.visibility);
  const sourceSession = normaliseText(input.source_session);
  const attributedTo = normaliseAttribution(input.attributed_to);
  // Tenant scope (mig047): stamp source_id only when provided so the NOT NULL
  // column's DEFAULT 'default' applies otherwise (never pass NULL).
  const sourceId =
    typeof input.source_id === "string" && input.source_id.length > 0
      ? input.source_id
      : null;
  const effectiveSource = sourceId ?? "default";
  // Credentials never reach the ledger — nor the dedup embed, which would send
  // them to the embedding provider.
  const requestedSlot = input.slot ? normalizeSlot(input.slot.dimension, input.slot.value, input.entity_slug) : null;
  const { fact, context, slot_value: slotValue } = await guardFields(
    storage.engine(),
    `fact:${input.entity_slug}`,
    sourceId,
    `fact on '${input.entity_slug}'`,
    { fact: input.fact, context: input.context, slot_value: requestedSlot?.value },
  );
  const factContext = normaliseText(context);
  // Judged on its own, before any path below stores it: the restatement paths
  // write the slot value onto a row that never passes the insert's gate.
  const slot = requestedSlot && slotValue && await slotValuePasses(storage.engine(), input.entity_slug, slotValue, {
    principal: input.written_by_principal ?? null, sourceId: effectiveSource, sourceSlug, chunkId,
  })
    ? { dimension: requestedSlot.dimension, value: slotValue }
    : null;
  const stale = { id: null, entity_slug: input.entity_slug, inserted: false, stale: true } as const;
  if (input.publish_if && !(await pageStillAt(storage.engine(), input.publish_if))) return stale;

  // A forgotten claim stays forgotten. Checked before the restatement lookup
  // and the paid embed/classify path: a withdrawn claim costs nothing and
  // writes nothing. The insert trigger enforces the same rule for every other
  // write path; this only spares the tombstone and the Bedrock call.
  const withdrawalKey = { source_id: effectiveSource, visibility: visibility ?? "private", entity_slug: input.entity_slug, fact };
  const withdrawnDetail = await getWithdrawalDetail(storage.engine(), withdrawalKey);
  if (withdrawnDetail) {
    return {
      id: null,
      entity_slug: input.entity_slug,
      inserted: false,
      withdrawn: true,
      withdrawn_detail: withdrawnDetail,
    };
  }

  // Restatement collapse. Free, deterministic and always on, so it runs BEFORE
  // the paid embed/classify path below: the same claim, same subject, same
  // source, same writer is the row already on file, and every re-save of an
  // eligible page used to mint another copy of it (the ledger only ever grew).
  // Provenance stays with the first sighting — a later page restating the claim
  // refreshes it rather than forking the ledger's account of it.
  const onFile = await findLiveClaim(storage.engine(), {
    entity_slug: input.entity_slug,
    source_id: effectiveSource,
    fact,
    written_by: writtenBy,
    attributed_to: attributedTo,
  });
  // A guarded publication refreshes or adopts a claim on file under the page's
  // write lock and only while the page still holds the body it was read from,
  // like the insert below.
  const { publish_if: page, beside_fact: beside } = input;
  const stillHolds = async (tx: Engine): Promise<boolean> => {
    await lockPageSlugs(tx, ...(page ? [page.slug] : []), ...(beside !== undefined ? [input.entity_slug] : []));
    if (page && !(await pageStillAt(tx, page))) return false;
    if (beside === undefined) return true;
    // scope: upstream the one fact the caller is replacing
    return (await tx.query(`SELECT 1 FROM entity_facts WHERE id = $1 AND entity_slug = $2`, [beside, input.entity_slug])).rows.length > 0;
  };
  const guarded = <T>(fn: (q: Queryable) => Promise<T>): Promise<T | "stale"> => {
    if (!page && beside === undefined) return fn(storage.engine());
    return deadlockSafeTransaction(storage.engine(), async (tx) => (await stillHolds(tx)) ? fn(tx) : "stale" as const);
  };
  if (onFile !== null) {
    const done = await guarded(async (q) => {
      await refreshClaim(q, onFile, {
        // An omitted confidence is "no opinion", never a reset to the 1.0
        // default — the same rule `valid_from` already follows below.
        confidence: input.confidence === undefined ? null : conf,
        validFrom,
        slot,
        narrowToPrivate: visibility === "private",
      });
      return true;
    });
    if (done === "stale") return stale;
    return { id: onFile, entity_slug: input.entity_slug, inserted: false };
  }
  if (attributedTo !== null) {
    const adopted = await guarded(async (q) => {
      const id = await adoptUnattributedClaim(
        q,
        { entity_slug: input.entity_slug, source_id: effectiveSource, fact, written_by: writtenBy, attributed_to: attributedTo },
        chunkId,
      );
      if (id !== null) {
        await refreshClaim(q, id, {
          confidence: input.confidence === undefined ? null : conf,
          validFrom,
          slot,
          narrowToPrivate: visibility === "private",
        });
      }
      return id;
    });
    if (adopted === "stale") return stale;
    if (adopted !== null) return { id: adopted, entity_slug: input.entity_slug, inserted: false };
  }

  // Build the INSERT dynamically: the always-present columns plus whichever of
  // notability / source_id / embedding are set. `embedding` needs a
  // ::vector cast; the rest are plain placeholders.
  const cols = [
    "entity_slug",
    "fact",
    "confidence",
    "source_slug",
    "source_chunk_id",
    "written_by",
    "kind",
  ];
  const params: unknown[] = [
    input.entity_slug,
    fact,
    conf,
    sourceSlug,
    chunkId,
    writtenBy,
    kind,
  ];
  if (notability !== null) {
    cols.push("notability");
    params.push(notability);
  }
  if (validFrom !== null) {
    cols.push("valid_from");
    params.push(validFrom);
  }
  if (claimMetric !== null) {
    cols.push("claim_metric");
    params.push(claimMetric);
  }
  if (claimValue !== null) {
    cols.push("claim_value");
    params.push(claimValue);
  }
  if (claimUnit !== null) {
    cols.push("claim_unit");
    params.push(claimUnit);
  }
  if (claimPeriod !== null) {
    cols.push("claim_period");
    params.push(claimPeriod);
  }
  if (eventType !== null) {
    cols.push("event_type");
    params.push(eventType);
  }
  if (visibility !== null) {
    cols.push("visibility");
    params.push(visibility);
  }
  if (factContext !== null) {
    cols.push("context");
    params.push(factContext);
  }
  if (sourceSession !== null) {
    cols.push("source_session");
    params.push(sourceSession);
  }
  if (attributedTo !== null) {
    cols.push("attributed_to");
    params.push(attributedTo);
  }
  if (typeof input.written_by_principal === "string" && input.written_by_principal.length > 0) {
    cols.push("written_by_principal");
    params.push(input.written_by_principal);
  }
  if (sourceId !== null) {
    cols.push("source_id");
    params.push(sourceId);
  }
  if (slot !== null) {
    cols.push("slot_dimension", "slot_value", "slot_value_hash");
    params.push(slot.dimension, slot.value, slotValueHash(slot.value));
  }
  // In quarantine mode an instruction-like claim from an agent or an outside
  // source is held for the owner instead, before the paid dedup path.
  const held = input.gate_precheck === "pass" ? null : await holdIfQuarantined(storage.engine(), {
    table: "entity_facts",
    fields: [{ field: "fact", text: fact }, { field: "context", text: factContext ?? "" }],
    slug: input.entity_slug,
    // publish_if is no column: a release stores the fact only while the page still holds the body it was read from.
    payload: { ...Object.fromEntries(cols.map((c, i) => [c, params[i]])), ...(input.publish_if ? { publish_if: input.publish_if } : {}) },
  }, { newFact: { principal: input.written_by_principal ?? null, sourceId: effectiveSource, sourceSlug, chunkId } },
  process.env, input.gate_on_error ? { onError: input.gate_on_error } : {});
  if (held !== null) return { id: null, entity_slug: input.entity_slug, inserted: false, held };

  // Insert-time dedup / supersede (opt-in). Embed the new fact, fetch its
  // entity-prefiltered nearest neighbours, and classify. A "duplicate" collapses
  // (return the matched id, inserted:false); a "supersede" tombstones the old
  // fact after the new one lands. Falls-open: an embed failure skips the whole
  // path and the fact inserts as usual.
  let supersededId: number | null = null;
  let embeddingJson: string | null = null;
  const dedup = resolveDedup(input);
  if (dedup) {
    let vec: number[] | null = null;
    try {
      vec = await dedup.embed(fact);
    } catch {
      vec = null;
    }
    if (vec && vec.length > 0) {
      embeddingJson = JSON.stringify(vec);
      const candidates = await fetchDedupCandidates(
        storage,
        input.entity_slug,
        embeddingJson,
        effectiveSource,
        dedup.candidateLimit,
        attributedTo,
      );
      const verdict = await classifyFact({ fact, kind }, candidates, {
        ...(dedup.llmFn ? { llmFn: dedup.llmFn } : {}),
        ...(dedup.budget ? { budget: dedup.budget } : {}),
        ...(dedup.modelId ? { modelId: dedup.modelId } : {}),
        cheapThreshold: dedup.cheapThreshold,
        fallbackThreshold: dedup.fallbackThreshold,
      });
      if (verdict.decision === "duplicate") {
        return {
          id: verdict.matchedId,
          entity_slug: input.entity_slug,
          inserted: false,
        };
      }
      if (verdict.decision === "supersede") supersededId = verdict.supersededId;
    }
  }

  if (embeddingJson !== null) {
    cols.push("embedding");
    params.push(embeddingJson);
  }
  const placeholders = cols.map((c, i) =>
    c === "embedding" ? `$${i + 1}::vector` : `$${i + 1}`,
  );
  // Chunk-sourced facts keep the exact-tuple idempotency guard; manual facts
  // (NULL chunk) always insert.
  const conflict =
    chunkId !== null
      ? `ON CONFLICT (entity_slug, md5(fact), source_chunk_id, (COALESCE(attributed_to, '')))
           WHERE source_chunk_id IS NOT NULL
           DO NOTHING`
      : "";
  // The ledger check above ran before the paid window, unlocked; a forget can
  // commit while the embed/classify call is in flight. Recheck under the same
  // shared lock the insert trigger takes, so either this sees the committed
  // withdrawal and writes nothing, or the forget's post-lock sweep sees this row.
  //
  // The insert and its two corrections commit together: a crash between them
  // would otherwise leave a superseded claim live beside its replacement, or the
  // corrected date lost while the row it belongs to stayed. Retried on a
  // deadlock, because the tombstone waits on an existing row's lock while this
  // transaction holds the withdraw lock shared.
  const landed = await deadlockSafeTransaction(storage.engine(), async (tx) => {
    // The page lock first, then the withdraw lock: the order a fence reconcile,
    // a rename and a merge take them in.
    if (!(await stillHolds(tx))) return "stale" as const;
    await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [
      withdrawLockKey(effectiveSource),
    ]);
    if (
      await isClaimWithdrawn(tx, {
        source_id: effectiveSource,
        visibility: visibility ?? "private",
        entity_slug: input.entity_slug,
        fact,
      })
    ) {
      return null;
    }
    // The lookup above ran unlocked, so a second writer of the same claim can
    // have landed since; one at a time from here, and the later one refreshes.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `fact-claim:${JSON.stringify([effectiveSource, input.entity_slug, fact, writtenBy, attributedTo])}`,
    ]);
    const twin = await findLiveClaim(tx, {
      entity_slug: input.entity_slug, source_id: effectiveSource, fact, written_by: writtenBy, attributed_to: attributedTo,
    });
    if (twin !== null) {
      await refreshClaim(tx, twin, {
        confidence: input.confidence === undefined ? null : conf, validFrom, slot, narrowToPrivate: visibility === "private",
      });
      return { id: twin, inserted: false, contested: null };
    }
    const r = await tx.query<{ id: number }>(
      `INSERT INTO entity_facts (${cols.join(", ")})
       VALUES (${placeholders.join(", ")})
       ${conflict}
       RETURNING id`,
      params,
    );
    const newId = toFactIdOrNull(r.rows[0]?.id);
    const inserted = chunkId === null ? true : r.rows.length > 0;

    // A re-emitted chunk fact collapses onto the row already on file, so a
    // CORRECTED validity date would otherwise never land — exactly the backfill
    // `valid_from` exists for. The identity stays (entity, fact, chunk): it is
    // the same claim, only its anchor moved, and widening the key would spawn a
    // second row per correction instead. Two rules keep the re-run honest: an
    // omitted date means "no opinion", never "erase the one on file", and an
    // unchanged date touches nothing.
    if (!inserted && validFrom !== null) {
      await tx.query(
        `UPDATE entity_facts
            SET valid_from = $4::date
          WHERE entity_slug = $1 AND fact = $2 AND source_chunk_id = $3
            AND attributed_to IS NOT DISTINCT FROM $5::text
            AND valid_from IS DISTINCT FROM $4::date`,
        [input.entity_slug, fact, chunkId, validFrom, attributedTo],
      );
    }

    // Retire the superseded fact only once the replacement actually landed. The
    // tombstone reuses the mig043 forget columns plus the mig085 `superseded_by`
    // pointer (so chains are SQL-traversable), and — paired with the reconcile
    // tombstone-preservation — survives a fence rebuild rather than resurrecting.
    const contested = inserted && supersededId !== null && newId !== null
      ? await contestIfLessTrusted(tx, { oldId: supersededId, newId, guard: "conflict" })
      : null;
    if (inserted && supersededId !== null && newId !== null && contested === null) {
      await tx.query(
        `UPDATE entity_facts
            SET forgotten_at = NOW(), forgotten_reason = $2,
                forgotten_cause = 'supersede', superseded_by = $3,
                valid_until = ${supersededValidUntilSql(4)}
          WHERE id = $1 AND forgotten_at IS NULL`,
        [supersededId, `superseded by fact ${newId}`, newId, validFrom],
      );
    }
    return { id: newId, inserted, contested };
  });
  if (landed === "stale") return stale;
  if (landed === null) {
    return {
      id: null,
      entity_slug: input.entity_slug,
      inserted: false,
      withdrawn: true,
      withdrawn_detail: await getWithdrawalDetail(storage.engine(), withdrawalKey),
    };
  }
  if (landed.inserted && landed.id !== null) {
    await flagRowAt(storage.engine(), {
      table: "entity_facts",
      targetId: landed.id,
      fields: [{ field: "fact", text: fact }, { field: "context", text: factContext ?? "" }],
    }, { fact: landed.id });
  }
  return { id: landed.id, entity_slug: input.entity_slug, inserted: landed.inserted, ...(landed.contested ? { contested: landed.contested } : {}) };
}

/** False when the write gate would hold this slot value, or cannot judge it: the fact is then stored without a slot. */
async function slotValuePasses(engine: Engine, entitySlug: string, value: string, newFact: ProspectiveFact): Promise<boolean> {
  try {
    return await rowHoldVerdict(engine, { table: "entity_facts", fields: [{ field: "slot_value", text: value }], slug: entitySlug }, { newFact }) === "pass";
  } catch (e) {
    if (!(e instanceof RowGateError)) throw e;
    return false;
  }
}

/**
 * Fold a restatement into the claim already on file. `written_at` always moves:
 * the claim WAS asserted again just now, and it is the anchor decay ages from —
 * leaving it would let a claim the operator keeps restating rot as though it had
 * been said once, a year ago. Confidence and `valid_from` move only when the
 * caller stated one, so an omitted field never overwrites what is on file with
 * an `addFact` default. Everything else — provenance, kind, notability,
 * visibility — stays as first recorded: this is the same claim, and the row on
 * file is the ledger's account of it.
 */
async function refreshClaim(
  q: Queryable,
  id: number,
  patch: {
    confidence: number | null;
    validFrom: string | null;
    slot?: { dimension: string; value: string } | null;
    /** A restatement asked to be private (a keep-quiet claim): visibility only ever narrows. */
    narrowToPrivate?: boolean;
  },
): Promise<void> {
  // first_written_at is filled here for a row written before migration 182:
  // its written_at is the earliest time still on file.
  await q.query(
    `UPDATE entity_facts
        SET first_written_at = COALESCE(first_written_at, written_at),
            visibility = CASE WHEN $7::boolean THEN 'private' ELSE visibility END,
            written_at = NOW(),
            confidence = COALESCE($2::real, confidence),
            valid_from = COALESCE($3::date, valid_from),
            slot_dimension = COALESCE(slot_dimension, $4::text),
            slot_value = CASE WHEN slot_dimension IS NULL THEN $5::text ELSE slot_value END,
            slot_value_hash = CASE WHEN slot_dimension IS NULL THEN $6::text ELSE slot_value_hash END
      WHERE id = $1`,
    [id, patch.confidence, patch.validFrom, patch.slot?.dimension ?? null, patch.slot?.value ?? null,
      patch.slot ? slotValueHash(patch.slot.value) : null, patch.narrowToPrivate === true],
  );
}

/**
 * Narrow every live copy of the claim fact `id` holds (same subject and
 * source, whoever wrote or said it) to private. For a claim its speaker asked
 * to keep quiet: one world copy left behind would still tell it.
 */
export async function narrowClaimCopies(q: Queryable, id: number): Promise<void> {
  await q.query(
    `UPDATE entity_facts SET visibility = 'private'
       FROM entity_facts k
      WHERE k.id = $1 AND entity_facts.id <> k.id
        AND entity_facts.entity_slug = k.entity_slug AND entity_facts.source_id = k.source_id
        AND memrain_fact_claim_key(entity_facts.fact) = memrain_fact_claim_key(k.fact)
        AND entity_facts.forgotten_at IS NULL AND entity_facts.dimension IS NULL
        AND entity_facts.visibility IS DISTINCT FROM 'private'${andMemberLineage("fact", "entity_facts.id")}`,
    [id],
  );
}

export interface ListFactsOptions {
  /** A non-owner remote read: facts derived from an owner-only source are left out (core/owner-only.ts). */
  excludeOwnerOnly?: boolean;
  /** ISO timestamp lower bound on written_at. */
  since?: string | Date;
  /** Filter to a single source page. */
  source_slug?: string;
  /** Sort by confidence DESC (default) or written_at DESC. */
  order?: "confidence" | "recency";
  /**
   * A pre-embedded query vector (1024-dim). When present, facts are ranked by
   * cosine similarity to it (migration 038) — embedded facts first, ordered by
   * distance, then unembedded facts by the normal confidence order. Overrides
   * `order`. The caller embeds the query (entityRecall does, falls-open).
   */
  queryVector?: number[];
  /** Optional cosine floor for a focused semantic read; unembedded rows are omitted. */
  minSimilarity?: number;
  excludeDiary?: boolean;
  limit?: number;
  /**
   * Apply confidence decay (migration 037 `kind`/`valid_until` consumer):
   * facts past `valid_until` are dropped and the rest are re-ranked by
   * `effectiveConfidence` (older facts of a short-lived kind sink). Deterministic
   * and LLM-free. Ignored when `queryVector` is set (semantic order wins) and
   * for `order: "recency"`. Default OFF; `entityRecall` defaults it from
   * `MEMRAIN_FACT_DECAY`.
   */
  decay?: boolean;
  /**
   * Tenant source scope (migration 047). When a list is given, facts are
   * filtered to `source_id = ANY(...)`; `[]` matches nothing. Omitted ->
   * unscoped (whole-brain), preserving current behavior.
   */
  sourceIds?: string[];
  /**
   * Include tombstoned rows (mig043 `forgotten_at IS NOT NULL`). Default
   * false — the mig043 contract: a forgotten fact is invisible to recall.
   */
  include_forgotten?: boolean;
  /** Filter to facts captured under this session id (mig085). */
  session?: string;
  /** Case-insensitive substring filter on the fact text. */
  grep?: string;
  /**
   * Visibility gate (mig085). When a non-empty list is given, only facts
   * whose visibility is in it are returned (a remote reader passes
   * ['world']). Omitted/empty -> all visibilities (operator view).
   */
  visibility?: string[];
  /**
   * Keep slot values a later value ended at read time, marked with their end
   * (`valid_until`, `slot.ended_at`, `slot.ended_by`). Default: dropped, so a
   * read with a limit still fills it with current facts.
   */
  includeEnded?: boolean;
  /**
   * What the brain knew at this instant (ISO): facts first written by then and
   * not forgotten by then, with slots ended as of then. Rows written before
   * migration 182 and restated since count from their latest restatement.
   */
  knownAsOf?: string | Date;
}

/** When decay re-ranks in TS we fetch a wide candidate set first, then trim. */
const DECAY_FETCH_CAP = 1000;

function normaliseSince(v: string | Date): string {
  // A bad value is the caller's to fix: invalid_params, not an internal error.
  const refuse = (message: string) => new OperationError(
    "invalid_params", message, "Pass YYYY-MM-DD or a full ISO timestamp such as 2026-03-04T12:00:00Z.",
  );
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw refuse("since: invalid Date");
    return v.toISOString();
  }
  if (typeof v !== "string" || v.length === 0) {
    throw refuse("since must be a non-empty ISO string or Date");
  }
  const d = parseFactInstant(v.trim());
  if (d === null) throw refuse(`since: cannot parse ${JSON.stringify(v.slice(0, 64))}`);
  return d.toISOString();
}

export async function listFacts(
  storage: Storage,
  entitySlug: string | null | undefined,
  opts: ListFactsOptions = {},
): Promise<FactRow[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.excludeDiary) where.push(factRemoteEligibleSql());
  else if (opts.excludeOwnerOnly) where.push(ownerOnlyLineageSql("fact", "entity_facts.id"));
  const lineage = memberLineageWhere("fact", "entity_facts.id");
  if (lineage !== null) where.push(lineage);
  // entity_slug is OPTIONAL: omit it for a cross-entity "what did I learn"
  // recall (an entity-less filtered recall). The visibility floor
  // + source scoping applied by the caller still gate an entity-less scan.
  if (entitySlug !== null && entitySlug !== undefined && entitySlug !== "") {
    validateSlug(entitySlug);
    params.push(entitySlug);
    where.push(`entity_slug = $${params.length}`);
  }
  if (opts.since !== undefined) {
    // `since` is a record-time predicate (written_at), independent of decay's
    // validity-time anchoring (valid_from): "facts recorded since X, then
    // decay-ranked". A fact recorded before `since` is intentionally excluded
    // even if its valid_from is recent -- the two filters compose by design.
    params.push(normaliseSince(opts.since));
    where.push(`written_at >= $${params.length}::timestamptz`);
  }
  if (opts.source_slug !== undefined) {
    validateSlug(opts.source_slug);
    params.push(opts.source_slug);
    where.push(`source_slug = $${params.length}`);
  }
  if (opts.sourceIds !== undefined) {
    params.push(opts.sourceIds);
    where.push(`source_id = ANY($${params.length}::text[])`);
  }
  const knownAsOf = opts.knownAsOf !== undefined ? normaliseSince(opts.knownAsOf) : undefined;
  // Tombstones are invisible by default (the mig043 contract); the audit
  // surfaces opt in explicitly. A known-as-of read keeps a row a later fact
  // replaced, never one that was forgotten or purged: erased stays erased.
  if (knownAsOf !== undefined) {
    params.push(knownAsOf);
    where.push(`COALESCE(first_written_at, written_at) <= $${params.length}::timestamptz`);
    if (opts.include_forgotten !== true) {
      where.push(knownAsOfLiveSql(params.length));
      where.push(factSourceEligibleSql());
    }
  } else if (opts.include_forgotten !== true) {
    where.push("forgotten_at IS NULL");
    where.push(factSourceEligibleSql());
  }
  // Dimensional ontology rows (mig097) are read through getOntology, not the
  // free-text fact list — keep them out of every recall/list result.
  where.push("dimension IS NULL");
  if (typeof opts.session === "string" && opts.session.length > 0) {
    params.push(opts.session);
    where.push(`source_session = $${params.length}`);
  }
  if (typeof opts.grep === "string" && opts.grep.length > 0) {
    // Literal substring, not a pattern: escape LIKE metacharacters.
    params.push(`%${opts.grep.replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`fact ILIKE $${params.length} ESCAPE '\\'`);
  }
  if (opts.visibility && opts.visibility.length > 0) {
    params.push(opts.visibility);
    // The remote world floor: on a team brain a member also reads the private
    // facts of its own sources (core/member-isolation.ts).
    const own = opts.visibility.length === 1 && opts.visibility[0] === "world" ? currentIsolation()?.ownSources ?? [] : [];
    if (own.length === 0) where.push(`visibility = ANY($${params.length}::text[])`);
    else if (own.length === 1) {
      params.push(own[0]);
      where.push(`(visibility = ANY($${params.length - 1}::text[]) OR source_id = $${params.length})`);
    } else {
      params.push([...own]);
      where.push(`(visibility = ANY($${params.length - 1}::text[]) OR source_id = ANY($${params.length}::text[]))`);
    }
  }
  const hasQueryVector = !!(opts.queryVector && opts.queryVector.length > 0);
  // Decay re-ranks in TS, so it only applies to the plain confidence path:
  // a semantic query (cosine) or an explicit recency sort take precedence.
  // When `decay` is unset the global `MEMRAIN_FACT_DECAY` flag governs, so every
  // fact-reading surface (entity_facts + entity_recall) honors it uniformly.
  const decay = opts.decay ?? factDecayEnabled();
  // Decay ages from now, so a known-as-of read ranks without it; it would also
  // drop the ended slot values an include_ended read asks for.
  const wantDecay = decay && !hasQueryVector && opts.order !== "recency" && knownAsOf === undefined && opts.includeEnded !== true;

  // When decaying, drop rows that are definitely past their `valid_until` at the
  // SQL layer so they do not consume slots in the `DECAY_FETCH_CAP` candidate
  // window (a ledger full of expired rows could otherwise crowd out fresh facts,
  // returning too few). The bound is `>= CURRENT_DATE` (keep today + future):
  // `rankByDecay` makes the exact, timezone-correct expiry call in TS, and this
  // SQL bound is conservative enough that it never drops a row TS would keep,
  // regardless of session timezone.
  if (wantDecay) {
    where.push("(valid_until IS NULL OR valid_until >= CURRENT_DATE)");
  }

  // Semantic order when a query vector is supplied: rank by cosine distance,
  // embedded facts first (NULL distance sorts last), then the normal tiebreak.
  // Every ordering ends in `id DESC`: written_at is only millisecond-resolution
  // (DEFAULT NOW()), so facts written in the same millisecond tie and the row
  // order would otherwise be whatever the scan happens to produce.
  let order: string;
  if (hasQueryVector) {
    params.push(JSON.stringify(opts.queryVector));
    order = `embedding <=> $${params.length}::vector ASC NULLS LAST, confidence DESC, written_at DESC, id DESC`;
    if (opts.minSimilarity !== undefined) {
      const vectorParam = params.length;
      params.push(opts.minSimilarity);
      where.push(`1 - (embedding <=> $${vectorParam}::vector) >= $${params.length}`);
    }
  } else {
    order =
      opts.order === "recency"
        ? "written_at DESC, id DESC"
        : "confidence DESC, written_at DESC, id DESC";
  }
  const limit =
    typeof opts.limit === "number" && opts.limit >= 1 && opts.limit <= 1000
      ? Math.floor(opts.limit)
      : 100;
  // When decaying, fetch a wide candidate set (confidence-DESC, expired rows
  // already filtered above) then re-rank + trim in TS so the true top-N by
  // effective confidence is returned. A per-entity ledger is small, so the cap
  // is not a correctness risk in practice; the documented residual is an entity
  // with more than DECAY_FETCH_CAP live facts, where a fresh low-confidence fact
  // below the confidence-DESC window could be missed.
  const sqlLimit = wantDecay ? DECAY_FETCH_CAP : limit;
  const collapseKey = "entity_slug, COALESCE(attributed_to, ''), memrain_fact_claim_key(fact)";
  const eligible = `SELECT * FROM entity_facts WHERE ${where.join(" AND ")}`;
  const readSet = opts.include_forgotten === true ? eligible :
    `SELECT DISTINCT ON (${collapseKey}) *,
            (count(*) OVER (PARTITION BY ${collapseKey}))::int AS collapsed_count
       FROM (${eligible}) eligible
       ORDER BY ${collapseKey}, written_at DESC, id DESC`;
  const fetch = async (n: number) => (await storage.engine().query<SlottedFactRow>(
    `SELECT id, source_id, entity_slug, fact, confidence,
            source_slug, source_chunk_id, written_by,
            written_at::text AS written_at,
            kind, notability,
            valid_from::text  AS valid_from,
            valid_until::text AS valid_until,
            visibility, superseded_by, consolidated_into,
            context, source_session, attributed_to,
            forgotten_at::text AS forgotten_at${opts.include_forgotten === true ? "" : ", collapsed_count"},
            slot_dimension, slot_value, COALESCE(first_written_at, written_at)::text AS said_at
       FROM (${readSet}) facts
       ORDER BY ${order}
       LIMIT $${params.length + 1}`,
    [...params, n],
  )).rows.map(normalizeFactRow);
  // The audit read (include_forgotten) shows rows as stored.
  if (opts.include_forgotten === true) {
    const rows = (await fetch(sqlLimit)).map(withSlot);
    return wantDecay ? rankByDecay(rows, limit) : rows;
  }
  const scope: SlotReadScope = {
    ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}),
    ...(opts.visibility?.length ? { visibility: opts.visibility } : {}),
    ...(opts.excludeDiary ? { excludeDiary: true } : opts.excludeOwnerOnly ? { excludeOwnerOnly: true } : {}),
    ...(knownAsOf !== undefined ? { knownAsOf } : {}),
  };
  const rows = (await readWithSlotEnds(storage.engine(), scope, fetch, { need: sqlLimit, first: sqlLimit, activeOnly: opts.includeEnded !== true })).map(withSlot);
  return wantDecay ? rankByDecay(rows, limit) : rows.slice(0, limit);
}

type SlottedFactRow = FactRow & { slot_dimension: string | null; slot_value: string | null; said_at: string };

/** Fold the slot columns into the response's `slot` field, present only on slotted rows. */
function withSlot(row: SlottedFactRow & { slot_end?: { at: Date; by: number } }): FactRow {
  const { slot_dimension, slot_value, said_at, slot_end, ...rest } = row;
  if (!slot_dimension || slot_value === null) return rest;
  return { ...rest, slot: { dimension: slot_dimension, value: slot_value, said_at,
    ...(slot_end ? { ended_at: slot_end.at.toISOString().slice(0, 10), ended_by: slot_end.by } : {}) } };
}

/**
 * Re-rank a fetched fact set by `effectiveConfidence`: drop facts that have
 * decayed to 0 (expired / past `valid_until`), sort by effective confidence
 * DESC with the same `confidence`/`written_at` tiebreak as the SQL path, then
 * trim to `limit`. A single `now` is captured so all rows decay against one
 * clock.
 */
function rankByDecay(rows: FactRow[], limit: number): FactRow[] {
  const now = new Date();
  const scored: { row: FactRow; eff: number }[] = [];
  for (const row of rows) {
    const eff = effectiveConfidence(row, now);
    if (eff > 0) scored.push({ row, eff });
  }
  scored.sort((a, b) => {
    if (b.eff !== a.eff) return b.eff - a.eff;
    if (b.row.confidence !== a.row.confidence) {
      return b.row.confidence - a.row.confidence;
    }
    return b.row.written_at.localeCompare(a.row.written_at);
  });
  return scored.slice(0, limit).map((s) => s.row);
}

// ---------------------------------------------------------------------------
// Lifecycle read surface (mig085 consumers) — supersession audit + the
// pending-consolidation count.
// ---------------------------------------------------------------------------

export interface ListSupersessionsOptions {
  /** A non-owner remote read: facts derived from an owner-only source are left out. */
  remote?: boolean;
  /** Confine to one entity's ledger. Omitted -> brain/scope-wide. */
  entity_slug?: string;
  /** ISO lower bound on the retirement time (`forgotten_at`). */
  since?: string | Date;
  limit?: number;
  /** Tenant source scope (mig047). Omitted -> unscoped; `[]` -> nothing. */
  sourceIds?: string[];
}

/**
 * Supersession audit log: facts that were retired WITH a replacement pointer
 * (`forgotten_at` + `superseded_by` both set), newest retirement first.
 * Each row is the RETIRED fact; `superseded_by` points at its replacement.
 */
export async function listSupersessions(
  storage: Storage,
  opts: ListSupersessionsOptions = {},
): Promise<FactRow[]> {
  const params: unknown[] = [];
  const where: string[] = [
    "forgotten_at IS NOT NULL",
    "superseded_by IS NOT NULL",
    // Dimensional ontology rows have their own read path, not the fact audit.
    "dimension IS NULL",
  ];
  if (opts.entity_slug !== undefined) {
    validateSlug(opts.entity_slug);
    params.push(opts.entity_slug);
    where.push(`entity_slug = $${params.length}`);
  }
  if (opts.since !== undefined) {
    params.push(normaliseSince(opts.since));
    where.push(`forgotten_at >= $${params.length}::timestamptz`);
  }
  if (opts.sourceIds !== undefined) {
    params.push(opts.sourceIds);
    where.push(`source_id = ANY($${params.length}::text[])`);
  }
  // A non-owner remote read: world facts only, none diary-derived or derived
  // from an owner-only source.
  if (opts.remote) where.push("visibility = 'world'", factRemoteEligibleSql());
  const lineage = memberLineageWhere("fact", "entity_facts.id");
  if (lineage !== null) where.push(lineage);
  const limit =
    typeof opts.limit === "number" && opts.limit >= 1 && opts.limit <= 1000
      ? Math.floor(opts.limit)
      : 50;
  params.push(limit);
  const r = await storage.engine().query<FactRow>(
    `SELECT id, source_id, entity_slug, fact, confidence,
            source_slug, source_chunk_id, written_by,
            written_at::text AS written_at,
            kind, notability,
            valid_from::text  AS valid_from,
            valid_until::text AS valid_until,
            visibility, superseded_by, consolidated_into,
            context, source_session, attributed_to,
            forgotten_at::text AS forgotten_at
       FROM entity_facts
       WHERE ${where.join(" AND ")}
       ORDER BY forgotten_at DESC
       LIMIT $${params.length}`,
    params,
  );
  return r.rows.map(normalizeFactRow);
}

/**
 * Count live facts not yet folded into a consolidated take by the
 * consolidate-facts cycle phase (mig061 `consolidated = false`). Drives the
 * recall `include_pending` piggy-back.
 */
export async function countUnconsolidatedFacts(
  storage: Storage,
  sourceIds?: string[],
): Promise<number> {
  const params: unknown[] = [];
  const scopeFilter = andSourceScope("source_id", sourceIds, params);
  const r = await storage.engine().query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM entity_facts
      WHERE consolidated = false AND forgotten_at IS NULL
        AND dimension IS NULL${scopeFilter}`,
    params,
  );
  return r.rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// entityRecall — the combined "what do I know about X?" answer.
// ---------------------------------------------------------------------------

/** Max chars of `query` embedded for semantic focus (a topic, not a document). */
const MAX_QUERY_LEN = 512;

export interface EntityRecallOptions {
  fact_limit?: number;
  timeline_limit?: number;
  redact_body?: boolean;
  /**
   * Optional topic to focus the recalled facts on. When set, the entity's
   * facts are ranked by semantic similarity to it (migration 038) instead of by
   * confidence. Falls-open: if embedding the query fails (Bedrock down), recall
   * silently reverts to the confidence order.
   */
  query?: string;
  /** Injectable embedder (tests). Defaults to the Bedrock Titan path. */
  embed?: (text: string) => Promise<number[]>;
  /**
   * Apply confidence decay to the recalled facts (mig037 consumer). When
   * undefined, defaults to the `MEMRAIN_FACT_DECAY` env flag. Ignored when
   * `query` (semantic focus) is supplied.
   */
  decay?: boolean;
  /**
   * Tenant source scope (migration 047). Threaded to both the facts and
   * timeline reads. Omitted -> unscoped (whole-brain); `[]` -> nothing.
   */
  sourceIds?: string[];
  /**
   * Visibility gate (mig085), threaded to the facts read exactly as
   * `listFacts` applies it: a non-empty list keeps only facts whose visibility
   * is in it. Recall used to have NO way to express this, so the mig085 floor
   * `entity_facts` enforces was silently bypassed by the aggregator over the
   * same ledger. Omitted/empty -> all visibilities (operator view).
   */
  visibility?: string[];
  /**
   * Piggy-back the scope's pending-consolidation count on the response (one
   * round trip, the `recall --pending` surface). Best-effort: a count
   * failure leaves the field undefined rather than failing the recall.
   */
  include_pending?: boolean;
  /** Untrusted caller: conflict peers must also be world-visible and diary-free. */
  remote?: boolean;
  /** Non-operator ingress: timeline rows of a quarantined page are withheld. */
  untrusted?: boolean;
}

export interface EntityRecallResult {
  slug: string;
  identity?: EntityIdentity;
  /** null when the entity has no page row yet (soft-stub case). */
  page: PageRow | null;
  facts: FactRow[];
  timeline: TimelineEventRow[];
  /** Present only when `include_pending` was requested AND the count worked. */
  pending_consolidation_count?: number;
}

/**
 * One-shot recall: the page row (compiled_truth, body) plus top-N
 * highest-confidence facts plus most-recent-N timeline events. The
 * page may be null — facts and timeline can attach to entities that
 * have not yet been promoted into `pages`.
 *
 * `redact_body: true` strips `markdown_body` from the page so the
 * caller (typically a public-bearer HTTP path) gets the agent-safe
 * shape.
 */
export async function entityRecall(
  storage: Storage,
  slug: string,
  opts: EntityRecallOptions = {},
): Promise<EntityRecallResult> {
  validateSlug(slug);
  const factLimit =
    typeof opts.fact_limit === "number" &&
    opts.fact_limit >= 1 &&
    opts.fact_limit <= 200
      ? Math.floor(opts.fact_limit)
      : 25;
  const timelineLimit =
    typeof opts.timeline_limit === "number" &&
    opts.timeline_limit >= 1 &&
    opts.timeline_limit <= 200
      ? Math.floor(opts.timeline_limit)
      : 25;
  // Falls-open semantic focus: embed the query topic; on any failure recall
  // reverts to the confidence order (queryVector stays undefined).
  let queryVector: number[] | undefined;
  if (typeof opts.query === "string" && opts.query.trim()) {
    const embed = opts.embed ?? ((t: string) => embedText(t));
    // Cap the embedded text to bound Bedrock cost/latency (a topic, not a doc).
    const q = opts.query.trim().slice(0, MAX_QUERY_LEN);
    try {
      queryVector = await embed(q);
    } catch {
      queryVector = undefined;
    }
  }
  const listOpts: ListFactsOptions = { limit: factLimit, order: "confidence" };
  if (queryVector) listOpts.queryVector = queryVector;
  // Decay applies only to the plain confidence path (not semantic focus).
  // Pass the caller's flag through (undefined -> listFacts defaults from env).
  else if (opts.decay !== undefined) listOpts.decay = opts.decay;
  if (opts.visibility && opts.visibility.length > 0)
    listOpts.visibility = opts.visibility;
  const scoped = opts.sourceIds;
  if (scoped !== undefined) listOpts.sourceIds = scoped;
  if (opts.remote) listOpts.excludeOwnerOnly = true;
  const [page, facts, timeline] = await Promise.all([
    getPage(storage, slug, scoped),
    listFacts(storage, slug, listOpts),
    getEntityTimeline(storage, slug, { limit: timelineLimit, sourceIds: scoped, ...(opts.remote ? { excludeOwnerOnly: true } : {}),
      ...(opts.untrusted ? { excludeQuarantined: true } : {}) }),
  ]);
  let outPage = page;
  if (page && opts.redact_body) {
    const { markdown_body: _omit, ...rest } = page;
    outPage = rest as PageRow;
  }
  const peers = await contestedWith(storage.engine(), facts.map((f) => f.id), {
    ...(scoped !== undefined ? { sourceIds: scoped } : {}),
    remote: opts.remote === true,
  });
  const out: EntityRecallResult = {
    slug,
    page: outPage,
    facts: facts.map((f) => (peers.has(f.id) ? { ...f, contested_with: peers.get(f.id)! } : f)),
    timeline,
  };
  if (page && !opts.redact_body) out.identity = await readEntityIdentity(storage.engine(), page);
  if (opts.include_pending === true) {
    try {
      out.pending_consolidation_count = await countUnconsolidatedFacts(
        storage,
        scoped,
      );
    } catch (e) {
      // Best-effort: the recall payload still returns; an undefined field
      // tells the caller "couldn't ask" apart from "0 pending".
      console.warn(
        `entityRecall: countUnconsolidatedFacts failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
  return out;
}
