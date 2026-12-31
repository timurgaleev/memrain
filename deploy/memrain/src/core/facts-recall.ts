/**
 * Single-fact recall + forget (soft-delete) over the `entity_facts` ledger.
 *
 * The ledger itself is append-only (see facts.ts), and `entity_facts` is
 * dedup'd per (entity_slug, fact, source_chunk_id). The list/aggregate reads
 * live in facts.ts; this module is the by-id pair:
 *
 *   - `recallFact(id)` — read ONE fact row by its primary key. Returns null
 *     when the id is unknown OR the fact has been forgotten (tombstoned). A
 *     forgotten fact is invisible to recall, mirroring how a soft-deleted page
 *     is invisible to `getPage`.
 *   - `forgetFact(id)` — tombstone a fact by stamping `forgotten_at` (and an
 *     optional `forgotten_reason`). The row stays for audit, exactly like
 *     page soft-delete keeps the page + its version chain. Idempotent: a
 *     second forget on an already-forgotten row is a no-op (forgotten=false),
 *     and an unknown id reports found=false rather than throwing.
 *
 * `forgotten_at` is the tombstone column added by the accompanying migration
 * (ADD COLUMN IF NOT EXISTS, NULLABLE). Append-only writes never touch it; a
 * NULL `forgotten_at` is a live fact.
 *
 * Deterministic and LLM-free.
 */
import { andMemberLineage, worldOrOwnSql } from "./member-isolation.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import type { Storage } from "./storage.ts";
import { andSourceScope } from "./source-scope.ts";
import { lockWithdrawals } from "./fact-withdrawals.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import { normalizeFactRow } from "./facts.ts";
import type { SimilarActive } from "./facts-similar-active.ts";
import type { Engine } from "./engine/interface.ts";
import { factRankSql, trustRank, type TrustTier } from "./trust-tier.ts";
import { claimCopiesAbove, contestForget, lockClaimCopies } from "./trust-proposals.ts";

/** A more trusted copy of the claim appeared while a remote forget ran; it rolled back. */
class RemoteForgetRaced extends Error {
  constructor() {
    super("a more trusted copy of the claim appeared while it was being forgotten");
    this.name = "RemoteForgetRaced";
  }
}

/** A copy's effective rank in the duplicate sweep, over the unaliased entity_facts. */
const SWEEP_RANK_SQL = factRankSql("entity_facts", "tt_p.slug IN (entity_facts.source_slug, entity_facts.source_markdown_slug)");

/**
 * A single fact row as returned by `recallFact`. Mirrors the projection in
 * facts.ts `FactRow` plus the `forgotten_at` tombstone column. Always live
 * (recall filters out tombstoned rows), so `forgotten_at` is reported for
 * completeness but is NULL for any row this function returns.
 */
export interface RecalledFact {
  id: number;
  entity_slug: string;
  fact: string;
  confidence: number;
  source_slug: string | null;
  source_chunk_id: string | null;
  written_by: string | null;
  written_at: string;
  kind: string | null;
  notability: string | null;
  valid_from: string | null;
  valid_until: string | null;
  /** mig085 lifecycle metadata. */
  visibility: string;
  superseded_by: number | null;
  consolidated_into: number | null;
  context: string | null;
  source_session: string | null;
  /** mig130 speaker; NULL when not recorded. */
  attributed_to: string | null;
  /** Tombstone timestamp; NULL for every live row recall returns. */
  forgotten_at: string | null;
}

function normaliseId(id: unknown): number {
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) {
    throw new Error("id must be a positive integer");
  }
  return id;
}

/**
 * Read one fact by id. Returns null when the id is unknown or the fact has
 * been forgotten (`forgotten_at IS NOT NULL`) — a tombstoned fact is treated
 * as gone, the same posture `getPage` takes for a soft-deleted page.
 */
export async function recallFact(
  storage: Storage,
  id: number,
  sourceIds?: string[],
  opts: { remote?: boolean } = {},
): Promise<RecalledFact | null> {
  const factId = normaliseId(id);
  const params: unknown[] = [factId];
  // Tenant scope (mig047): filter whenever a list is given; `[]` matches nothing.
  // A non-owner remote read sees world facts only: none private, diary-derived
  // or derived from an owner-only source, like every other fact reader.
  const scopeFilter = andSourceScope("source_id", sourceIds, params) +
    (opts.remote ? ` AND ${worldOrOwnSql()} AND ${factRemoteEligibleSql()}` : "") +
    andMemberLineage("fact", "entity_facts.id");
  const r = await storage.engine().query<RecalledFact>(
    `SELECT id, entity_slug, fact, confidence,
            source_slug, source_chunk_id, written_by,
            written_at::text AS written_at,
            kind, notability,
            valid_from::text   AS valid_from,
            valid_until::text  AS valid_until,
            visibility, superseded_by, consolidated_into,
            context, source_session, attributed_to,
            forgotten_at::text AS forgotten_at
       FROM entity_facts
       WHERE id = $1 AND forgotten_at IS NULL${scopeFilter}`,
    params,
  );
  const row = r.rows[0];
  return row ? normalizeFactRow(row) : null;
}

/**
 * Structured tombstone cause (migration 062) — distinct from the free-text
 * `reason` audit note. A by-id operator forget is `forget`; an automatic
 * dedup/supersede retirement is `supersede`. A consumer that must not resurrect
 * a genuinely-forgotten fact honors ONLY `forget`.
 */
export type ForgetCause = "forget" | "supersede";

export interface ForgetFactInput {
  /** Optional audit note stored in `forgotten_reason`. */
  reason?: string;
  /**
   * Structured cause stamped in `forgotten_cause` (migration 062). Defaults to
   * `forget` — the by-id path is an explicit operator forget. A supersede/dedup
   * path passes `supersede` so a fence-reconcile skip-set can tell the two
   * apart and never suppress a superseded fence claim's legitimate re-insert.
   */
  cause?: ForgetCause;
  /** A remote (non-operator) caller reads only world facts, so it may only
   *  forget, or learn of, those. */
  worldOnly?: boolean;
  /**
   * The remote caller's tier. A fact more trusted than it is not forgotten:
   * a `forget` proposal waits for the owner instead (core/trust-proposals.ts).
   */
  writerTier?: TrustTier;
  /** The credential asking, recorded on a proposal. */
  principal?: string | null;
  /**
   * Forget this row only, as this writer's copy: no other copy of the claim
   * is swept, and the claim is withdrawn only when no live copy by another
   * writer remains in the source.
   */
  onlyWriter?: string;
}

export interface ForgetFactResult {
  /** The row was superseded or consolidated before, and this call withdrew its claim or retired live copies of it. Absent when nothing was left to do. */
  withdrawn?: true;
  reason?: "already_retired";
  id: number;
  /** False when no row matched the id. */
  found: boolean;
  /** True only when this call flipped a live fact to forgotten. */
  forgotten: boolean;
  /**
   * Other live copies of the same claim (same source, visibility, subject and
   * normalized text) this forget also retired. Always 0 for a supersede or an
   * unflipped call.
   */
  withdrawn_duplicates: number;
  /** Set when the fact is more trusted than the caller: nothing was forgotten and the owner decides. */
  contested?: { proposal_id: number; fact_id: number; fact_tier: TrustTier };
  /** Close live rewordings left behind; added by the MCP `forget_fact` handler
   *  after a flip (see facts-similar-active.ts). */
  similar_active?: SimilarActive;
}

/**
 * Tombstone a fact by id. Sets `forgotten_at = NOW()` (and `forgotten_reason`
 * when provided) on a live row; the row is retained for audit. Idempotent:
 *   - unknown id          -> { found: false, forgotten: false }
 *   - already-forgotten   -> { found: true,  forgotten: false }
 *   - live -> tombstoned  -> { found: true,  forgotten: true  }
 *
 * A `forget` (not a `supersede`) also withdraws the claim (migration 112): the
 * claim key is recorded in `fact_withdrawals`, every other live copy of it in
 * the row's source is retired, and any later insert of it lands forgotten.
 */
export async function forgetFact(
  storage: Storage,
  id: number,
  input: ForgetFactInput = {},
  sourceIds?: string[],
): Promise<ForgetFactResult> {
  const factId = normaliseId(id);
  const reason = typeof input.reason === "string" ? input.reason : null;
  // Structured cause (mig062) — defaults to 'forget'; a supersede/dedup path
  // passes 'supersede'. The CHECK constraint rejects any other value.
  const cause: ForgetCause = input.cause === "supersede" ? "supersede" : "forget";
  const world = input.worldOnly === true ? ` AND visibility = 'world' AND ${ownerOnlyLineageSql("fact", "entity_facts.id")}` : "";
  // Tenant write scope (mig047): when a scope is given, the row lookup, the
  // tombstone UPDATE and the existence probe are confined to it. A fact owned by
  // another source neither flips nor reports found — a scoped caller can never
  // forget, or even prove the existence of, a sibling tenant's fact. An empty
  // scope touches nothing. Unset → whole-brain by id. The withdrawal and the
  // duplicate sweep take the flipped row's own source, so they can never reach
  // past what the scope already allowed.
  const attempt = () => deadlockSafeTransaction(storage.engine(), async (tx) => {
    if (input.writerTier !== undefined) {
      const eligibleParams: unknown[] = [factId];
      const eligibleFilter = andSourceScope("source_id", sourceIds, eligibleParams) + world;
      // scope: upstream the caller's write scope, applied by andSourceScope on the line above
      // Only a fact this forget would act on: live, or retired and not yet withdrawn.
      const eligible = await tx.query<{ id: number }>(
        `SELECT id FROM entity_facts WHERE id = $1
            AND (forgotten_at IS NULL OR (forgotten_cause IN ('supersede', 'consolidate') AND dimension IS NULL))${eligibleFilter}`,
        eligibleParams);
      if (eligible.rows[0]) {
        // Tiers are read with the fact and every live copy of its claim
        // locked, so one that becomes more trusted meanwhile is contested.
        const copies = await lockClaimCopies(tx, factId);
        const contested = await contestForget(tx, { factId, copies, writerTier: input.writerTier, principal: input.principal ?? null, hasReason: reason !== null });
        if (contested) return { contested };
      }
    }
    return forgetInTx(tx, factId, {
      reason, cause, sourceIds, world,
      ...(input.writerTier !== undefined ? { writerTier: input.writerTier } : {}),
      ...(input.onlyWriter !== undefined ? { onlyWriter: input.onlyWriter } : {}),
    });
  });
  let flipped: Awaited<ReturnType<typeof attempt>>;
  try {
    flipped = await attempt();
  } catch (e) {
    // A more trusted copy committed between the check and the withdrawal:
    // nothing was changed, and the next attempt contests it.
    if (!(e instanceof RemoteForgetRaced)) throw e;
    flipped = await attempt();
  }
  if (flipped !== null && "contested" in flipped) {
    return { id: factId, found: true, forgotten: false, withdrawn_duplicates: 0, contested: flipped.contested };
  }
  if (flipped !== null) {
    return {
      id: factId,
      found: true,
      forgotten: !flipped.retired,
      ...(flipped.retired && flipped.changed ? { withdrawn: true as const, reason: "already_retired" as const } : {}),
      withdrawn_duplicates: flipped.duplicates,
    };
  }
  // No flip: either the id is unknown (or out of scope), or it was already
  // forgotten. One cheap, same-scope existence probe tells the two apart so the
  // caller gets an honest envelope without leaking another tenant's row.
  const probeParams: unknown[] = [factId];
  const probeFilter = andSourceScope("source_id", sourceIds, probeParams) + world;
  const exists = await storage.engine().query<{ id: number }>(
    `SELECT id FROM entity_facts WHERE id = $1${probeFilter}`,
    probeParams,
  );
  return {
    id: factId,
    found: exists.rows.length > 0,
    forgotten: false,
    withdrawn_duplicates: 0,
  };
}

/**
 * The forget itself, inside the caller's transaction: flip the row, then for a
 * `forget` record the withdrawal and retire every other live copy of the claim
 * in the row's source. Null when no row in scope matched.
 */
export async function forgetInTx(
  tx: Engine,
  factId: number,
  opts: {
    reason: string | null; cause: ForgetCause; sourceIds?: string[]; world?: string;
    /** A remote caller's tier: the duplicate sweep never retires a copy more trusted than it. */
    writerTier?: TrustTier;
    /** See ForgetFactInput.onlyWriter. */
    onlyWriter?: string;
  },
): Promise<{ duplicates: number; retired: boolean; changed: boolean } | null> {
  const { reason, cause, sourceIds } = opts;
  const world = opts.world ?? "";
  const rankCap = opts.writerTier === undefined ? "" : ` AND ${SWEEP_RANK_SQL} <= ${trustRank(opts.writerTier)}`;
  {
    // Flip first, lock after (the lock order in fact-withdrawals.ts): the
    // UPDATE may wait on a fence reconcile that deleted this row and is about
    // to insert under the shared lock, so it must not hold the exclusive one.
    const updParams: unknown[] = [factId, reason, cause];
    const updFilter = andSourceScope("source_id", sourceIds, updParams) + world;
    const upd = await tx.query<{
      source_id: string;
      visibility: string;
      entity_slug: string;
      dimension: string | null;
      claim_key: string;
    }>(
      `UPDATE entity_facts
          SET forgotten_at = NOW(), forgotten_reason = $2, forgotten_cause = $3
        WHERE id = $1 AND forgotten_at IS NULL${updFilter}
        RETURNING source_id, visibility, entity_slug, dimension,
                  memrain_fact_claim_key(fact) AS claim_key`,
      updParams,
    );
    const retiredParams: unknown[] = [factId];
    const retiredFilter = andSourceScope("source_id", sourceIds, retiredParams) + world;
    const retired = !upd.rows[0] && cause === "forget"
      ? await tx.query<{
        source_id: string; visibility: string; entity_slug: string; dimension: string | null; claim_key: string;
      }>(
        `SELECT source_id, visibility, entity_slug, dimension, memrain_fact_claim_key(fact) AS claim_key
           FROM entity_facts WHERE id = $1 AND forgotten_at IS NOT NULL
             AND forgotten_cause IN ('supersede', 'consolidate') AND dimension IS NULL${retiredFilter}
           FOR UPDATE`, retiredParams,
      )
      : null;
    const hit = upd.rows[0] ?? retired?.rows[0];
    if (!hit) return null;
    if (cause !== "forget" || hit.dimension !== null) return { duplicates: 0, retired: false, changed: true };
    if (opts.onlyWriter !== undefined) {
      // Under the exclusive lock no other writer's copy can commit unseen.
      await lockWithdrawals(tx, [hit.source_id]);
      const others = await tx.query(
        `SELECT 1 FROM entity_facts
          WHERE source_id = $1 AND entity_slug = $2 AND memrain_fact_claim_key(fact) = $3
            AND id <> $4 AND forgotten_at IS NULL AND written_by IS DISTINCT FROM $5
          LIMIT 1`,
        [hit.source_id, hit.entity_slug, hit.claim_key, factId, opts.onlyWriter],
      );
      let recorded = false;
      if (others.rows.length === 0) {
        recorded = (await tx.query(
          `INSERT INTO fact_withdrawals
             (source_id, visibility, entity_slug, claim_key, first_fact_id, reason)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING RETURNING 1`,
          [hit.source_id, hit.visibility, hit.entity_slug, hit.claim_key, factId, reason],
        )).rows.length > 0;
      }
      return { duplicates: 0, retired: !upd.rows[0], changed: upd.rows.length > 0 || recorded };
    }
    const recorded = await tx.query(
      `INSERT INTO fact_withdrawals
         (source_id, visibility, entity_slug, claim_key, first_fact_id, reason)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT DO NOTHING RETURNING 1`,
      [hit.source_id, hit.visibility, hit.entity_slug, hit.claim_key, factId, reason],
    );
    const sweep = async (): Promise<number> => {
      const swept = await tx.query<{ id: number }>(
        `UPDATE entity_facts
            SET forgotten_at = NOW(), forgotten_cause = 'forget',
                forgotten_reason = $6
          WHERE source_id = $1 AND visibility = $2 AND entity_slug = $3
            AND memrain_fact_claim_key(fact) = $4
            AND id <> $5
            AND forgotten_at IS NULL
            AND dimension IS NULL${rankCap}
          RETURNING id`,
        [
          hit.source_id,
          hit.visibility,
          hit.entity_slug,
          hit.claim_key,
          factId,
          `withdrawn with fact ${factId}`,
        ],
      );
      return swept.rows.length;
    };
    // The committed duplicates are retired before the lock, so their row locks
    // are never awaited while holding it. An insert of this claim that passed
    // its trigger check holds the lock shared until it commits; once the
    // exclusive lock is granted, the second sweep (a new statement) sees it.
    const early = await sweep();
    await lockWithdrawals(tx, [hit.source_id]);
    // Under the exclusive lock no new copy can commit: a more trusted copy
    // that committed after the caller's check would outlive the sweep while
    // the withdrawal shut out its future copies, so the whole forget rolls back.
    if (opts.writerTier !== undefined && await claimCopiesAbove(tx, factId, opts.writerTier) > 0) throw new RemoteForgetRaced();
    const duplicates = early + (await sweep());
    return { duplicates, retired: !upd.rows[0], changed: upd.rows.length > 0 || recorded.rows.length > 0 || duplicates > 0 };
  }
}
