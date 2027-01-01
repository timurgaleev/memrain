/**
 * Trust proposals (migration 185): a write whose tier is lower than the fact
 * it would supersede, or the ontology value it would close, does not change
 * that fact. The new fact is stored beside it (an ontology value as
 * quarantined, so readers keep the current one) and a proposal links the two.
 *
 * The owner decides, from the local CLI (`memrain trust`) or the admin
 * Approvals page:
 *   accept  the replacement the writer asked for is applied now
 *   reject  the lower-tier fact is retired in favour of the old one
 * Both re-read the two facts under lock; a proposal whose facts changed in
 * the meantime goes `stale` and changes nothing.
 *
 * A page write that would change a more trusted writer's row in the page's
 * facts or takes table files one too, naming the page and the row instead of
 * two facts (guard `page_row`, core/fence-guard.ts). Accepting it writes the
 * page as the owner; what the writer wanted is cleared once it is decided.
 *
 * Tiers are compared by the readers' own effective rank (factRankSql), so a
 * fact written before migration 158 counts at the tier its evidence gives it.
 */
import type { Engine } from "./engine/interface.ts";
import { followedFromSql, supersededValidUntilSql } from "./fact-validity.ts";
import { factRankSql, principalTier, tierOfRank, trustRank, type TrustTier } from "./trust-tier.ts";
import { forgetInTx } from "./facts-recall.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { readFence, renderFence, rowHash } from "./fence-guard.ts";
import { escapeFenceCell, type FenceKind } from "./fence-shared.ts";
import type { ParsedFact } from "./facts-fence.ts";
import type { ParsedFenceTake } from "./synthesis/takes-fence.ts";
import { escapeLike } from "./links.ts";
import { putPage, VersionConflictError } from "./pages.ts";
import { reconcileFactsForPage } from "./facts-reconcile.ts";
import { syncTakesForPage } from "./synthesis/takes-canon.ts";
import { Storage } from "./storage.ts";

type Queryable = Pick<Engine, "query">;

export type TrustProposalGuard = "conflict" | "replaces" | "ontology" | "remote_forget" | "page_row";
export type TrustProposalAction = "supersede_fact" | "forget";
export type TrustProposalStatus = "pending" | "accepted" | "rejected" | "stale";
export type TrustDecisionStatus = "accepted" | "rejected" | "stale" | "already_decided" | "not_found";

export interface Contested {
  proposal_id: number;
  /** The more trusted fact the write left in place. */
  fact_id: number;
}

const FACT_RANK = factRankSql("r", "tt_p.slug IN (r.source_slug, r.source_markdown_slug)");

/** Effective tiers of facts by id. */
async function factTiers(q: Queryable, ids: readonly number[]): Promise<Map<number, TrustTier>> {
  const r = await q.query<{ id: number; rank: number }>(
    // scope: upstream two fact ids the calling writer already resolved in its own scope
    `SELECT r.id, (${FACT_RANK})::int AS rank FROM entity_facts r WHERE r.id = ANY($1::bigint[])`,
    [[...ids]],
  );
  return new Map(r.rows.map(x => [Number(x.id), tierOfRank(Number(x.rank))]));
}

/**
 * Inside the writer's transaction, after the new fact landed: when it is less
 * trusted than the fact it would replace, record (or reuse) the pending
 * proposal and return it; null when the replacement may go ahead.
 */
export async function contestIfLessTrusted(
  tx: Queryable,
  input: { oldId: number; newId: number; guard: TrustProposalGuard },
): Promise<Contested | null> {
  if (input.oldId === input.newId) return null;
  const tiers = await factTiers(tx, [input.oldId, input.newId]);
  const oldTier = tiers.get(input.oldId);
  const newTier = tiers.get(input.newId);
  if (oldTier === undefined || newTier === undefined || trustRank(newTier) >= trustRank(oldTier)) return null;
  const before = { old: { id: input.oldId, tier: oldTier }, new: { id: input.newId, tier: newTier } };
  const ins = await tx.query<{ id: number }>(
    // scope: upstream the new fact the calling writer just inserted in its own scope
    `INSERT INTO trust_proposals (action, guard, source_id, target_id, related_id, before_state, proposer_principal)
     SELECT 'supersede_fact', $1, f.source_id, $2, $3, $4::text::jsonb, f.written_by_principal
       FROM entity_facts f WHERE f.id = $3
     ON CONFLICT (target_id, related_id) WHERE status = 'pending' DO NOTHING
     RETURNING id`,
    [input.guard, input.oldId, input.newId, JSON.stringify(before)],
  );
  let id = ins.rows[0]?.id;
  if (id === undefined) {
    const found = await tx.query<{ id: number }>(
      // scope: upstream the pair of fact ids the calling writer already resolved
      `SELECT id FROM trust_proposals WHERE target_id = $1 AND related_id = $2 AND status = 'pending'`,
      [input.oldId, input.newId],
    );
    id = found.rows[0]?.id;
  }
  if (id === undefined) throw new Error("trust proposal insert conflicted but no pending row was found");
  return { proposal_id: Number(id), fact_id: input.oldId };
}

/** Of these facts, the ones no more trusted than a fact or a writer: what it may end. */
export async function noMoreTrustedThan(tx: Queryable, ids: readonly number[], by: { factId: number } | { principal: string | null }): Promise<number[]> {
  if (ids.length === 0) return [];
  const tiers = await factTiers(tx, "factId" in by ? [...ids, by.factId] : ids);
  const own = "factId" in by ? tiers.get(by.factId) : principalTier(by.principal);
  return ids.filter((id) => {
    const tier = tiers.get(id);
    return own !== undefined && tier !== undefined && trustRank(own) >= trustRank(tier);
  });
}

/**
 * Inside an ontology write, when an open quarantined row already holds the
 * value on the same key: a row less trusted than the writer is retired and its
 * proposal goes stale, so the writer's own statement can land. Returns the
 * retired id, or null when the row stays (as trusted as the writer, or decided
 * meanwhile). `currentId`'s row is locked with it, in the order a decision
 * takes the two.
 */
export async function retireOutrankedValue(
  tx: Queryable,
  key: { sourceId: string; entitySlug: string; dimension: string; valueHash: string; sourceSlug: string | null },
  currentId: number | null,
  principal: string | null,
): Promise<number | null> {
  const waiting = async (): Promise<number | undefined> => (await tx.query<{ id: number }>(
    // scope: upstream the axis the calling write holds locked, in its own source
    `SELECT id FROM entity_facts
      WHERE source_id = $1 AND entity_slug = $2 AND dimension = $3 AND value_hash = $4 AND source_slug IS NOT DISTINCT FROM $5
        AND valid_until IS NULL AND forgotten_at IS NULL AND dim_status = 'quarantined'`,
    [key.sourceId, key.entitySlug, key.dimension, key.valueHash, key.sourceSlug],
  )).rows[0]?.id;
  const found = await waiting();
  if (found === undefined) return null;
  await lockFacts(tx, currentId === null ? [Number(found)] : [currentId, Number(found)]);
  const id = await waiting();
  if (id === undefined) return null;
  const tier = (await factTiers(tx, [Number(id)])).get(Number(id));
  if (tier === undefined || trustRank(tier) >= trustRank(principalTier(principal))) return null;
  await tx.query(
    // scope: upstream the row just locked
    `UPDATE entity_facts SET forgotten_at = NOW(), forgotten_reason = 'stated by a more trusted writer', forgotten_cause = 'supersede' WHERE id = $1`, [id]);
  await tx.query(
    // scope: upstream the proposals that name the row just retired
    `UPDATE trust_proposals SET status = 'stale', decided_at = NOW(), decided_by = $2 WHERE related_id = $1 AND status = 'pending'`,
    [id, principal ?? "operator"]);
  return Number(id);
}

/**
 * Locks a fact and every live copy of its claim in its source (same
 * visibility and subject), in id order, and returns their ids. A remote forget
 * and the owner's decision on a forget proposal both lock through here before
 * anything else, so they take the same rows in the same order and cannot
 * deadlock each other.
 */
export async function lockClaimCopies(tx: Queryable, factId: number): Promise<number[]> {
  const r = await tx.query<{ id: number }>(
    // scope: upstream the named fact and copies of its claim in its own source, which the caller already resolved in its scope
    `SELECT c.id FROM entity_facts t
       JOIN entity_facts c ON c.source_id = t.source_id AND c.visibility = t.visibility AND c.entity_slug = t.entity_slug
                          AND memrain_fact_claim_key(c.fact) = memrain_fact_claim_key(t.fact)
                          AND (c.id = t.id OR (c.forgotten_at IS NULL AND c.dimension IS NULL AND t.dimension IS NULL))
      WHERE t.id = $1
      ORDER BY c.id
      FOR UPDATE OF c`,
    [factId],
  );
  return r.rows.map(x => Number(x.id));
}

/**
 * How many live copies of a fact's claim (other than the fact) that a remote
 * caller can read are more trusted than `tier`. A plain read: a remote forget
 * calls it while holding the withdraw lock, where it must not wait on a row lock.
 */
export async function claimCopiesAbove(tx: Queryable, factId: number, tier: TrustTier): Promise<number> {
  const r = await tx.query<{ id: number }>(
    // scope: upstream copies of the claim in the named fact's own source, which the calling forget already resolved in its scope
    `SELECT c.id FROM entity_facts t
       JOIN entity_facts c ON c.source_id = t.source_id AND c.visibility = t.visibility AND c.entity_slug = t.entity_slug
                          AND memrain_fact_claim_key(c.fact) = memrain_fact_claim_key(t.fact)
                          AND c.id <> t.id AND c.forgotten_at IS NULL AND c.dimension IS NULL
      WHERE t.id = $1 AND t.dimension IS NULL AND ${factRemoteEligibleSql("c")}`,
    [factId],
  );
  const tiers = await factTiers(tx, r.rows.map(x => Number(x.id)));
  return [...tiers.values()].filter(t => trustRank(t) > trustRank(tier)).length;
}

/** Of these fact ids, the ones a remote caller may read (no diary origin, no owner-only lineage). */
async function remoteReadable(tx: Queryable, ids: readonly number[]): Promise<Set<number>> {
  const r = await tx.query<{ id: number }>(
    // scope: upstream fact ids the calling forget already locked in its own scope
    `SELECT c.id FROM entity_facts c WHERE c.id = ANY($1::bigint[]) AND ${factRemoteEligibleSql("c")}`,
    [[...ids]],
  );
  return new Set(r.rows.map(x => Number(x.id)));
}

/**
 * Inside a remote forget's transaction, with the fact and its claim's copies
 * locked (lockClaimCopies). A forget withdraws the claim and retires every
 * live copy of it in the source, so the caller must outrank (or match) each
 * copy, not only the one it named. When a copy is more trusted than the
 * caller, record (or reuse) the pending `forget` proposal on the most trusted
 * copy and return it; null when the forget may go ahead. Only copies the
 * caller can read count: one it cannot read is never named to it, and the
 * forget's sweep leaves it alone (forgetInTx caps the sweep at its tier).
 */
export async function contestForget(
  tx: Queryable,
  input: { factId: number; copies: readonly number[]; writerTier: TrustTier; principal: string | null; hasReason: boolean },
): Promise<{ proposal_id: number; fact_id: number; fact_tier: TrustTier } | null> {
  const others = input.copies.filter(id => id !== input.factId);
  const readable = others.length > 0 ? await remoteReadable(tx, others) : new Set<number>();
  const ids = [input.factId, ...others.filter(id => readable.has(id))];
  const tiers = await factTiers(tx, ids);
  let factId = input.factId;
  let factTier = tiers.get(input.factId);
  for (const id of ids) {
    const t = tiers.get(id);
    if (t !== undefined && (factTier === undefined || trustRank(t) > trustRank(factTier))) { factId = id; factTier = t; }
  }
  if (factTier === undefined || trustRank(input.writerTier) >= trustRank(factTier)) return null;
  const before = { old: { id: factId, tier: factTier }, new: { tier: input.writerTier }, ...(factId !== input.factId ? { asked_id: input.factId } : {}), ...(input.hasReason ? { has_reason: true } : {}) };
  const ins = await tx.query<{ id: number }>(
    // scope: upstream the fact the calling forget already locked in its own write scope
    `INSERT INTO trust_proposals (action, guard, source_id, target_id, related_id, before_state, proposer_principal)
     SELECT 'forget', 'remote_forget', f.source_id, $1, NULL, $2::text::jsonb, $3
       FROM entity_facts f WHERE f.id = $1
     ON CONFLICT (target_id) WHERE status = 'pending' AND action = 'forget' DO NOTHING
     RETURNING id`,
    [factId, JSON.stringify(before), input.principal],
  );
  let id = ins.rows[0]?.id;
  if (id === undefined) {
    const found = await tx.query<{ id: number }>(
      // scope: upstream the fact id the calling forget already resolved
      `SELECT id FROM trust_proposals WHERE target_id = $1 AND action = 'forget' AND status = 'pending'`,
      [factId],
    );
    id = found.rows[0]?.id;
  }
  if (id === undefined) throw new Error("forget proposal insert conflicted but no pending row was found");
  return { proposal_id: Number(id), fact_id: factId, fact_tier: factTier };
}

/** One field a proposal would change while the text stays the same. */
export interface ProposedChange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface TrustProposal {
  id: number;
  /** `forget`: a remote caller asked to forget the fact; accepting applies the forget. */
  action: TrustProposalAction;
  guard: TrustProposalGuard;
  source_id: string;
  entity_slug: string | null;
  dimension: string | null;
  /** Null when the proposal names a page row. */
  target_id: number | null;
  /** Null for a `forget` proposal and for a page row. */
  related_id: number | null;
  /** The row of the page's facts or takes table a `page_row` proposal names. */
  fence: FenceKind | null;
  row_num: number | null;
  old_tier: TrustTier;
  /** The replacing fact's tier; for a `forget`, the tier of the caller that asked. */
  new_tier: TrustTier;
  /** Fact text, for the owner's own review surfaces only. */
  old_fact: string | null;
  new_fact: string | null;
  /** Accepting ends the fact or take: it is forgotten, or its row is struck. */
  removes: boolean;
  /** What accepting changes besides the text. Holds stored values, so it is withheld wherever the text is. */
  changes: ProposedChange[];
  /** A pending forget: how many other live copies of the claim accepting forgets with it. Null for everything else, and for an ontology value, which is forgotten alone. */
  copies: number | null;
  /** The more trusted fact is still in use. False for one replaced since: accepting a forget then only withdraws its claim. */
  in_use: boolean;
  proposer_principal: string | null;
  status: TrustProposalStatus;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export interface ListTrustProposalsOptions {
  status?: "pending" | "all";
  limit?: number;
  /** Only proposals with a higher id. */
  after?: number;
  /** Part of the page name, dimension, source or either text, in any case. */
  query?: string;
  /** Sources whose text the caller withholds: a search never answers from it. */
  withheldSources?: readonly string[];
}

const stored = <T>(v: unknown): T | null => (typeof v === "string" ? JSON.parse(v) as T : (v as T | null) ?? null);

/** Every field that differs, except the text, the row's number and whether it is struck. */
function changedFields(from: object, to: object): ProposedChange[] {
  const a = from as Record<string, unknown>;
  const b = to as Record<string, unknown>;
  const text = (v: unknown) => (v === undefined || v === null ? null : String(v));
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(k => k !== "claim" && k !== "rowNum" && k !== "active" && text(a[k]) !== text(b[k]))
    .map(field => ({ field, from: text(a[field]), to: text(b[field]) }));
}

/** The fields of a stored fact its owner would want to see change, under the names a page's table uses. */
const factFieldsSql = (f: string) =>
  `jsonb_build_object('kind', ${f}.kind, 'confidence', ${f}.confidence, 'notability', ${f}.notability, 'visibility', ${f}.visibility, 'validFrom', ${f}.valid_from, 'validUntil', ${f}.valid_until)`;

/** Proposals, oldest first: pending only, or every one. */
export async function listTrustProposals(q: Queryable, opts: ListTrustProposalsOptions = {}): Promise<TrustProposal[]> {
  return (await trustProposalsPage(q, opts)).proposals;
}

/** One page of proposals, oldest first; `next` is the `after` of the page that follows, or null on the last. */
export async function trustProposalsPage(q: Queryable, opts: ListTrustProposalsOptions = {}): Promise<{ proposals: TrustProposal[]; next: number | null }> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const found: TrustProposal[] = [];
  let after = opts.after ?? 0;
  while (true) {
    const rows = await readProposals(q, opts, after, limit + 1);
    for (const r of rows) if (r.matches) found.push(r.proposal);
    if (found.length > limit) return { proposals: found.slice(0, limit), next: found[limit - 1]!.id };
    if (rows.length <= limit) return { proposals: found, next: null };
    after = rows.at(-1)!.proposal.id;
  }
}

/** `matches` is false when only the page around the row holds the words searched for. */
async function readProposals(q: Queryable, opts: ListTrustProposalsOptions, after: number, limit: number): Promise<Array<{ proposal: TrustProposal; matches: boolean }>> {
  const words = opts.query?.trim().toLowerCase() ?? "";
  const like = (s: string) => `%${escapeLike(s)}%`;
  const r = await q.query<Record<string, unknown>>(
    // scope: operator-only the owner's review queue
    `SELECT * FROM (
       SELECT tp.id, tp.action, tp.guard, tp.source_id, tp.target_id, tp.related_id, tp.before_state, tp.proposer_principal, tp.status,
              tp.created_at::text AS created_at, tp.decided_at::text AS decided_at, tp.decided_by,
              tp.fence, tp.row_num, tp.proposed_row, pg.markdown_body,
              COALESCE(tp.page_slug, o.entity_slug) AS entity_slug, o.dimension, o.fact AS old_fact, n.fact AS new_fact,
              ${factFieldsSql("o")} AS old_fields, ${factFieldsSql("n")} AS new_fields, o.forgotten_at IS NULL AS in_use,
              CASE WHEN tp.action = 'forget' AND tp.status = 'pending' AND o.dimension IS NULL THEN (
                SELECT COUNT(*)::int FROM entity_facts c
                 WHERE c.source_id = o.source_id AND c.visibility = o.visibility AND c.entity_slug = o.entity_slug AND c.id <> o.id
                   AND memrain_fact_claim_key(c.fact) = memrain_fact_claim_key(o.fact) AND c.forgotten_at IS NULL AND c.dimension IS NULL
              ) END AS copies,
              ($4::text = '%%' OR LOWER(CONCAT_WS(' ', tp.page_slug, o.entity_slug, o.dimension)) LIKE $4 OR LOWER(tp.source_id) LIKE $4
                OR (tp.source_id <> ALL($6::text[]) AND (LOWER(o.fact) LIKE $4 OR LOWER(n.fact) LIKE $4 OR LOWER(tp.proposed_row->>'claim') LIKE $4))) AS hit
         FROM trust_proposals tp
         LEFT JOIN entity_facts o ON o.id = tp.target_id
         LEFT JOIN entity_facts n ON n.id = tp.related_id
         LEFT JOIN pages pg ON pg.slug = tp.page_slug AND pg.deleted_at IS NULL AND tp.status = 'pending'
        WHERE ($1::text = 'all' OR tp.status = 'pending') AND tp.id > $3::bigint
     ) p
      WHERE p.hit OR (p.source_id <> ALL($6::text[]) AND LOWER(p.markdown_body) LIKE $5)
      ORDER BY p.id
      LIMIT $2`,
    [opts.status ?? "pending", limit, after, like(words), like(escapeFenceCell(words)), [...(opts.withheldSources ?? [])]],
  );
  return r.rows.map((row) => {
    const before = stored<{ old: { tier: TrustTier }; new: { tier: TrustTier } }>(row.before_state)!;
    const fence = (row.fence as FenceKind | null) ?? null;
    const current = fence === null || typeof row.markdown_body !== "string" ? undefined
      : readFence(row.markdown_body, fence).rows.find(x => x.rowNum === Number(row.row_num));
    const proposed = stored<ParsedFact | ParsedFenceTake>(row.proposed_row);
    const old_fact = (row.old_fact as string | null) ?? current?.claim ?? null;
    const new_fact = (row.new_fact as string | null) ?? proposed?.claim ?? null;
    let changes: ProposedChange[] = [];
    if (current && proposed) {
      changes = changedFields(current, proposed);
      if (!current.active && proposed.active) changes.unshift({ field: "active", from: "no", to: "yes" });
    } else if (row.status === "pending" && old_fact !== null && new_fact !== null) {
      changes = changedFields(stored<object>(row.old_fields)!, stored<object>(row.new_fields)!);
    }
    const proposal: TrustProposal = {
      id: Number(row.id),
      action: row.action as TrustProposalAction,
      guard: row.guard as TrustProposalGuard,
      source_id: String(row.source_id),
      entity_slug: (row.entity_slug as string | null) ?? null,
      dimension: (row.dimension as string | null) ?? null,
      target_id: row.target_id === null ? null : Number(row.target_id),
      related_id: row.related_id === null || row.related_id === undefined ? null : Number(row.related_id),
      fence,
      row_num: row.row_num === null ? null : Number(row.row_num),
      old_tier: before.old.tier,
      new_tier: before.new.tier,
      old_fact,
      new_fact,
      removes: row.action === "forget" || (proposed?.active === false && current?.active !== false),
      changes,
      copies: row.copies === null ? null : Number(row.copies),
      in_use: row.in_use !== false,
      proposer_principal: (row.proposer_principal as string | null) ?? null,
      status: row.status as TrustProposalStatus,
      created_at: String(row.created_at),
      decided_at: (row.decided_at as string | null) ?? null,
      decided_by: (row.decided_by as string | null) ?? null,
    };
    return { proposal, matches: Boolean(row.hit) || (current?.claim.toLowerCase().includes(words) ?? false) };
  });
}

interface LockedFact { id: number; live: boolean; open: boolean; valid_from: string | null }

async function lockFacts(tx: Queryable, ids: readonly number[]): Promise<Map<number, LockedFact>> {
  const r = await tx.query<{ id: number; forgotten_at: string | null; open: boolean; valid_from: string | null }>(
    // scope: operator-only the two facts one proposal names
    `SELECT id, forgotten_at::text AS forgotten_at, valid_from::text AS valid_from,
            forgotten_at IS NULL AND (valid_until IS NULL OR valid_until > CURRENT_DATE) AS open
       FROM entity_facts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
    [[...ids]],
  );
  return new Map(r.rows.map(x => [Number(x.id), {
    id: Number(x.id), live: x.forgotten_at === null, open: x.open, valid_from: x.valid_from,
  }]));
}

/**
 * Applies the owner's decision on one proposal. `decidedBy` is recorded as
 * given (`operator` from the CLI, `admin` from the admin page).
 */
export async function decideTrustProposal(
  engine: Engine,
  id: number,
  decision: "accept" | "reject",
  decidedBy: string,
): Promise<{ id: number; status: TrustDecisionStatus }> {
  const named = await engine.query<PageRowProposal>(
    // scope: operator-only a decision names one proposal by id from the owner's queue
    `SELECT page_slug, fence, row_num, proposed_row, before_state->'old'->>'hash' AS old_hash, status
       FROM trust_proposals WHERE id = $1 AND guard = 'page_row'`, [id]);
  if (named.rows[0]) return { id, status: await decidePageRow(engine, id, named.rows[0], decision, decidedBy) };
  const status = await deadlockSafeTransaction(engine, async (tx): Promise<TrustDecisionStatus> => {
    // Facts first, then the proposal: the order a writer filing a proposal
    // takes them in (it holds the facts while it files), so the two never
    // deadlock. A forget proposal locks every live copy of its claim, as the
    // remote forget does (lockClaimCopies), since accepting it retires them.
    const peek = await tx.query<{ action: TrustProposalAction; target_id: number; related_id: number | null }>(
      // scope: operator-only a decision names one proposal by id from the owner's queue
      `SELECT action, target_id, related_id FROM trust_proposals WHERE id = $1`, [id]);
    const first = peek.rows[0];
    if (!first) return "not_found";
    if (first.action === "forget") await lockClaimCopies(tx, Number(first.target_id));
    else await lockFacts(tx, [first.target_id, first.related_id].filter((x): x is number => x !== null).map(Number));
    const p = await tx.query<{ action: TrustProposalAction; guard: TrustProposalGuard; status: string; target_id: number; related_id: number | null }>(
      // scope: operator-only a decision names one proposal by id from the owner's queue
      `SELECT action, guard, status, target_id, related_id FROM trust_proposals WHERE id = $1 FOR UPDATE`, [id]);
    const row = p.rows[0];
    if (!row) return "not_found";
    if (row.status !== "pending") return "already_decided";
    if (row.action === "forget") return decideForget(tx, id, Number(row.target_id), decision, decidedBy);
    const oldId = Number(row.target_id);
    const newId = Number(row.related_id);
    const facts = await lockFacts(tx, [oldId, newId]);
    const oldFact = facts.get(oldId);
    const newFact = facts.get(newId);
    const ontology = row.guard === "ontology";
    // The old value must still be what the write would replace, and the new
    // one still on file; anything else means the brain moved on.
    const applies = oldFact !== undefined && newFact !== undefined && newFact.live && (ontology ? oldFact.open : oldFact.live);
    const next: TrustProposalStatus = !applies ? "stale" : decision === "accept" ? "accepted" : "rejected";
    if (next === "accepted") {
      if (ontology) {
        await tx.query(`UPDATE entity_facts SET dim_status = 'active' WHERE id = $1`, [newId]);
        await tx.query(
          `UPDATE entity_facts SET valid_until = ${followedFromSql(2)}, superseded_by = $3 WHERE id = $1`,
          [oldId, newFact!.valid_from, newId],
        );
      } else {
        await tx.query(
          `UPDATE entity_facts
              SET forgotten_at = NOW(), forgotten_reason = $2, forgotten_cause = 'supersede', superseded_by = $3,
                  valid_until = ${supersededValidUntilSql(4)}
            WHERE id = $1 AND forgotten_at IS NULL`,
          [oldId, `superseded by fact ${newId} (owner accepted trust proposal ${id})`, newId, newFact!.valid_from],
        );
      }
    } else if (next === "rejected") {
      // A retirement, not a forget: the claim is not withdrawn, and the chain
      // points at the fact the owner kept.
      await tx.query(
        `UPDATE entity_facts
            SET forgotten_at = NOW(), forgotten_reason = $2, forgotten_cause = 'supersede', superseded_by = $3
          WHERE id = $1 AND forgotten_at IS NULL`,
        [newId, `kept fact ${oldId} (owner rejected trust proposal ${id})`, oldId],
      );
    }
    await tx.query(
      `UPDATE trust_proposals SET status = $2, decided_at = NOW(), decided_by = $3 WHERE id = $1 AND status = 'pending'`,
      [id, next, decidedBy],
    );
    return next;
  });
  return { id, status };
}

/**
 * A `forget` proposal: accepting forgets the fact as the caller asked (the
 * claim is withdrawn); rejecting keeps it. A fact no longer on file, or
 * already withdrawn, makes the proposal stale.
 */
async function decideForget(tx: Engine, id: number, factId: number, decision: "accept" | "reject", decidedBy: string): Promise<TrustDecisionStatus> {
  const fact = (await lockFacts(tx, [factId])).get(factId);
  let next: TrustProposalStatus = fact === undefined ? "stale" : decision === "accept" ? "accepted" : "rejected";
  if (next === "accepted") {
    const done = await forgetInTx(tx, factId, { reason: `forgotten by the owner (accepted trust proposal ${id})`, cause: "forget" });
    if (done === null) next = "stale";
  }
  await tx.query(
    `UPDATE trust_proposals SET status = $2, decided_at = NOW(), decided_by = $3 WHERE id = $1 AND status = 'pending'`,
    [id, next, decidedBy],
  );
  return next;
}

interface PageRowProposal {
  page_slug: string; fence: FenceKind; row_num: number; proposed_row: ParsedFact | ParsedFenceTake | string | null; old_hash: string; status: string;
}

class AlreadyDecided extends Error {}

/** Marks a page-row proposal decided and drops the text it held. */
async function closePageRow(tx: Queryable, id: number, status: TrustProposalStatus, decidedBy: string): Promise<void> {
  const r = await tx.query(
    // scope: operator-only the one proposal the owner decides
    `UPDATE trust_proposals SET status = $2, decided_at = NOW(), decided_by = $3, proposed_row = NULL
      WHERE id = $1 AND status = 'pending' RETURNING id`, [id, status, decidedBy]);
  if (r.rows.length === 0) throw new AlreadyDecided();
}

/**
 * A proposal on a page's facts or takes row. Rejecting keeps the page as it is.
 * Accepting writes the row the writer asked for, as the owner, through the
 * ordinary page write: the page lock first, then the proposal, both in one
 * transaction. A row that changed since makes the proposal stale.
 */
async function decidePageRow(engine: Engine, id: number, p: PageRowProposal, decision: "accept" | "reject", decidedBy: string): Promise<TrustDecisionStatus> {
  if (p.status !== "pending") return "already_decided";
  const storage = new Storage(engine);
  const rowNum = Number(p.row_num);
  const proposed = typeof p.proposed_row === "string" ? JSON.parse(p.proposed_row) as ParsedFact | ParsedFenceTake : p.proposed_row;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const page = (await engine.query<{ markdown_body: string; title: string | null; compiled_truth: Record<string, unknown> | null; version_n: number }>(
        // scope: operator-only the page of the one proposal the owner decides
        `SELECT p.markdown_body, p.title, p.compiled_truth, (SELECT MAX(version_n) FROM page_versions v WHERE v.slug = p.slug) AS version_n
           FROM pages p WHERE p.slug = $1 AND p.deleted_at IS NULL`, [p.page_slug])).rows[0];
      const fence = page ? readFence(page.markdown_body, p.fence) : null;
      const target = fence?.rows.find(r => r.rowNum === rowNum);
      if (!page || !fence?.block || !fence.readable || !target || rowHash(target) !== p.old_hash) {
        await closePageRow(engine, id, "stale", decidedBy);
        return "stale";
      }
      if (decision === "reject") {
        await closePageRow(engine, id, "rejected", decidedBy);
        return "rejected";
      }
      // A struck row, not a missing one: the row keeps its number and the claim leaves the index.
      const rows = fence.rows.map(r => (r !== target ? r : proposed === null ? { ...r, active: false } : { ...proposed, rowNum }));
      const body = page.markdown_body.slice(0, fence.block.start) + renderFence(p.fence, rows, fence.block.brand) + page.markdown_body.slice(fence.block.end);
      try {
        const put = await putPage(storage, {
          slug: p.page_slug, markdown_body: body, expectedVersion: Number(page.version_n),
          compiled_truth: page.compiled_truth ?? {}, ...(page.title !== null ? { title: page.title } : {}),
          written_by: "trust-proposal", written_by_principal: "operator", change_reason: `accepted trust proposal ${id}`,
          withinWrite: tx => closePageRow(tx, id, "accepted", decidedBy),
        });
        const owner = (await engine.query<{ source_id: string }>(
          // scope: operator-only the page just written, its own source
          `SELECT source_id FROM pages WHERE slug = $1`, [p.page_slug])).rows[0]?.source_id;
        // As after any page write: the decision stands, and the next write of the page repairs a projection that failed.
        await reconcileFactsForPage(storage, p.page_slug, put.content_hash, owner);
        await syncTakesForPage(storage, p.page_slug);
        return "accepted";
      } catch (e) {
        if (!(e instanceof VersionConflictError)) throw e;
      }
    }
  } catch (e) {
    if (e instanceof AlreadyDecided) return "already_decided";
    throw e;
  }
  throw new Error(`page '${p.page_slug}' kept changing; decide the proposal again`);
}
