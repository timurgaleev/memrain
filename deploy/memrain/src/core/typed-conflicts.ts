import type { Engine } from "./engine/interface.ts";
import { andMemberLineage } from "./member-isolation.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { andSourceScope } from "./source-scope.ts";
import { applySlotEnds } from "./fact-slots.ts";

export interface TypedConflictClaim {
  id: string;
  fact: string;
  value: string;
  valid_from: string;
  valid_until: string | null;
  source_slug: string | null;
  source_markdown_slug: string | null;
}

export interface TypedConflictGroup {
  entity_slug: string;
  source_id: string | null;
  attributed_to: string | null;
  metric: string;
  unit: string;
  period: string;
  month: string;
  claims: TypedConflictClaim[];
  truncated: boolean;
}

const GROUP_KEY = "entity_slug, source_id, attributed_to, metric, unit, period, month";

function sameGroup(a: string, b: string): string {
  return GROUP_KEY.split(", ").map((key) => `${a}.${key} IS NOT DISTINCT FROM ${b}.${key}`).join(" AND ");
}

/**
 * Two claims of one group conflict when their values differ over a shared half-open interval. Two figures one page gives
 * for one day are two figures: two offers, a line and its total.
 */
function conflicting(a: string, b: string, group = sameGroup(a, b)): string {
  const page = (k: string) => `COALESCE(${k}.source_markdown_slug, ${k}.source_slug)`;
  return `${group} AND ${a}.claim_value <> ${b}.claim_value
           AND NOT (${a}.valid_from = ${b}.valid_from AND COALESCE(${page(a)} = ${page(b)}, FALSE))
           AND (${a}.valid_until IS NULL OR ${b}.valid_from < ${a}.valid_until)
           AND (${b}.valid_until IS NULL OR ${a}.valid_from < ${b}.valid_until)`;
}

/** Live typed claims the caller may see, normalized to their group key. */
function eligibleClaimsSql(scope: string, remote: boolean | undefined): string {
  return `SELECT f.id, f.fact, f.source_id, f.entity_slug, f.attributed_to,
              trim(both '_' from regexp_replace(lower(btrim(f.claim_metric)), '[^a-z0-9]+', '_', 'g')) AS metric,
              lower(btrim(f.claim_unit)) AS unit, lower(btrim(f.claim_period)) AS period,
              to_char(f.valid_from::timestamp, 'YYYY-MM') AS month,
              f.claim_value, f.valid_from, f.valid_until, f.source_slug, f.source_markdown_slug
         FROM entity_facts f
        WHERE f.forgotten_at IS NULL AND f.superseded_by IS NULL
          AND NOT f.consolidated AND f.consolidated_into IS NULL AND f.dimension IS NULL
          AND f.claim_value IS NOT NULL AND f.claim_value::text NOT IN ('NaN', 'Infinity', '-Infinity')
          AND btrim(f.claim_metric) <> '' AND btrim(f.claim_unit) <> '' AND btrim(f.claim_period) <> ''
          AND f.valid_from IS NOT NULL AND isfinite(f.valid_from)
          AND (f.valid_until IS NULL OR (isfinite(f.valid_until) AND f.valid_until > f.valid_from))
          AND ${factSourceEligibleSql("f")}${scope}
          ${remote ? `AND f.visibility = 'world' AND ${factRemoteEligibleSql("f")}` : ""}${andMemberLineage("fact", "f.id")}`;
}

export const CONTESTED_WITH_MAX = 5;

/**
 * For facts already chosen for a response, the ids of the claims each one
 * conflicts with: the rule and visibility of `findTypedConflicts`, at most
 * five per fact, smallest first. One query for the whole set; a fact with no
 * conflict is absent from the map.
 */
export async function contestedWith(
  engine: Engine,
  factIds: readonly number[],
  opts: { sourceIds?: string[]; remote?: boolean } = {},
): Promise<Map<number, number[]>> {
  const ids = [...new Set(factIds)];
  if (ids.length === 0) return new Map();
  const params: unknown[] = [];
  const scope = andSourceScope("f.source_id", opts.sourceIds, params);
  params.push(ids);
  const idsParam = `$${params.length}::bigint[]`;
  const { rows } = await engine.query<{ id: string; peers: string[] }>(
    `WITH eligible AS MATERIALIZED (
       ${eligibleClaimsSql(scope, opts.remote)}
          AND f.entity_slug IN (SELECT t.entity_slug FROM entity_facts t WHERE t.id = ANY(${idsParam}))
     )
     SELECT a.id::text AS id, peers.ids AS peers
       FROM eligible a CROSS JOIN LATERAL (
         SELECT array_agg(p.id::text ORDER BY p.id) AS ids FROM (
           SELECT b.id FROM eligible b WHERE ${conflicting("a", "b")} ORDER BY b.id LIMIT ${CONTESTED_WITH_MAX}
         ) p
       ) peers
      WHERE a.id = ANY(${idsParam}) AND a.metric <> '' AND peers.ids IS NOT NULL`,
    params,
  );
  return new Map(rows.map((r) => [Number(r.id), r.peers.map(Number)]));
}

/** A trait of one entity (role, employer, …) with two or more values that hold now, newest first. */
export interface TraitConflict {
  trait: string;
  values: Array<{ value: string; facts: Array<{ id: number; fact: string; source_id: string; source_slug: string | null; from: string }> }>;
}

const MAX_TRAIT_FACTS = 500;
const FACTS_PER_VALUE = 5;

/**
 * The traits of one entity its facts disagree on, over the facts the caller
 * may see. A value that ended, by its own date or because a later fact says it
 * changed (fact-slots.ts), is history and not a disagreement.
 */
export async function findTraitConflicts(engine: Engine, entitySlug: string, opts: { sourceIds?: string[]; remote?: boolean } = {}): Promise<TraitConflict[]> {
  const params: unknown[] = [entitySlug];
  const scope = andSourceScope("f.source_id", opts.sourceIds, params);
  const { rows } = await engine.query<{
    id: number; source_id: string; entity_slug: string; valid_until: string | null; slot_dimension: string | null;
    trait: string; value: string; fact: string; source_slug: string | null; from: string;
  }>(
    `SELECT f.id, f.source_id, f.entity_slug, f.valid_until::text AS valid_until, f.slot_dimension, f.fact,
            COALESCE(f.dimension, f.slot_dimension) AS trait, CASE WHEN f.dimension IS NULL THEN f.slot_value ELSE f.value END AS value,
            COALESCE(f.source_markdown_slug, f.source_slug) AS source_slug, COALESCE(f.valid_from, f.written_at::date)::text AS "from"
       FROM entity_facts f
      WHERE f.entity_slug = $1 AND (f.dimension IS NOT NULL OR f.slot_dimension IS NOT NULL)
        AND btrim(CASE WHEN f.dimension IS NULL THEN f.slot_value ELSE f.value END) <> ''
        AND f.forgotten_at IS NULL AND f.superseded_by IS NULL AND NOT f.consolidated AND f.consolidated_into IS NULL
        AND (f.valid_from IS NULL OR f.valid_from <= CURRENT_DATE)
        AND (f.valid_until IS NULL OR f.valid_until > CURRENT_DATE) AND (f.dim_status IS NULL OR f.dim_status = 'active')
        AND ${factSourceEligibleSql("f")}${scope}
        ${opts.remote ? `AND f.visibility = 'world' AND ${factRemoteEligibleSql("f")}` : ""}${andMemberLineage("fact", "f.id")}
      ORDER BY COALESCE(f.valid_from, f.written_at::date) DESC, f.id DESC LIMIT ${MAX_TRAIT_FACTS}`,
    params,
  );
  const current = await applySlotEnds(engine, {
    ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}), ...(opts.remote ? { visibility: ["world"], excludeDiary: true } : {}),
  }, rows.map((r) => ({ ...r, id: Number(r.id) })), { activeOnly: true });
  const traits = new Map<string, Map<string, TraitConflict["values"][number]>>();
  for (const r of current.rows) {
    const values = traits.get(r.trait) ?? new Map<string, TraitConflict["values"][number]>();
    traits.set(r.trait, values);
    const key = r.value.trim().replace(/\s+/g, " ").toLowerCase();
    const value = values.get(key) ?? { value: r.value.trim(), facts: [] };
    values.set(key, value);
    if (value.facts.length < FACTS_PER_VALUE) value.facts.push({ id: r.id, fact: r.fact, source_id: r.source_id, source_slug: r.source_slug, from: r.from });
  }
  return [...traits].filter(([, values]) => values.size > 1).map(([trait, values]) => ({ trait, values: [...values.values()] }));
}

export async function findTypedConflicts(engine: Engine, opts: {
  sourceIds?: string[];
  remote?: boolean;
  entitySlug?: string;
  limit?: number;
} = {}): Promise<{ groups: TypedConflictGroup[]; truncated: boolean }> {
  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 20)));
  if (!Number.isFinite(limit)) throw new Error("typed conflict limit must be finite");
  const params: unknown[] = [];
  let scope = andSourceScope("f.source_id", opts.sourceIds, params);
  if (opts.entitySlug !== undefined) {
    params.push(opts.entitySlug);
    scope += ` AND f.entity_slug = $${params.length}`;
  }
  params.push(limit + 1);
  const groupKey = GROUP_KEY;
  const { rows } = await engine.query<Omit<TypedConflictGroup, "truncated">>(
    `WITH eligible AS MATERIALIZED (
       ${eligibleClaimsSql(scope, opts.remote)}
     ), participating AS MATERIALIZED (
       SELECT a.* FROM eligible a WHERE a.metric <> '' AND EXISTS (
         SELECT 1 FROM eligible b WHERE ${conflicting("a", "b")}
       )
     ), groups AS (
       SELECT DISTINCT ${groupKey} FROM participating
        ORDER BY ${groupKey} LIMIT $${params.length}
     )
     SELECT g.*, evidence.claims
       FROM groups g CROSS JOIN LATERAL (
         WITH first_claim AS (
           SELECT a.* FROM participating a WHERE ${sameGroup("a", "g")} ORDER BY a.id LIMIT 1
         ), witness AS (
           SELECT b.id FROM participating b CROSS JOIN first_claim a
            WHERE ${conflicting("a", "b")}
            ORDER BY b.id LIMIT 1
         )
         SELECT jsonb_agg(jsonb_build_object(
           'id', p.id::text, 'fact', p.fact, 'value', p.claim_value::text,
           'valid_from', p.valid_from::text, 'valid_until', p.valid_until::text,
           'source_slug', p.source_slug, 'source_markdown_slug', p.source_markdown_slug
         ) ORDER BY p.witness DESC, p.id) AS claims
         FROM (SELECT a.*, a.id = (SELECT id FROM witness) AS witness
           FROM participating a WHERE ${sameGroup("a", "g")} ORDER BY witness DESC, a.id LIMIT 21) p
       ) evidence ORDER BY ${groupKey.split(", ").map((key) => `g.${key}`).join(", ")}`,
    params,
  );
  return {
    groups: rows.slice(0, limit).map((group) => ({
      ...group, claims: group.claims.slice(0, 20).sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1),
      truncated: group.claims.length > 20,
    })),
    truncated: rows.length > limit,
  };
}

/** What writes a pair below: no prompt and no model. */
export const TYPED_CONFLICT_WRITER = "claim-values-v1";
/** Most pairs one run records; the rest wait for the next. */
const RECORD_CAP = 500;
/**
 * Statements of one figure compared with each other, newest first: a figure said thousands of times costs no more. Of those
 * with one value and one first day only the longest counts. A figure is of one month, so more of them than it has days
 * hold two values from the same day: nothing that disagrees hides behind the newest.
 */
const NEWEST_STATEMENTS = 50;

/**
 * Records figures that disagree for a person to answer (conflict-review.ts), by the rule of `findTypedConflicts` over
 * every source, each compared within itself. One figure is asked about once at a time, its two newest values first: the
 * next pair comes when that one was answered or a side of it was withdrawn. A figure the night itself ended
 * (conflict-settle.ts) is history and is not compared again. Returns how many were recorded.
 */
export async function recordTypedConflicts(engine: Engine): Promise<number> {
  return (await engine.query(
    // scope: operator-only the night's own pass; a pair is written to the source both its facts are in
    `WITH eligible AS MATERIALIZED (
       ${eligibleClaimsSql("", false)}
     ), numbered AS MATERIALIZED (
       SELECT e.*, dense_rank() OVER (ORDER BY ${GROUP_KEY}) AS figure FROM eligible e WHERE e.metric <> ''
     ), known AS MATERIALIZED (
       SELECT c.a_ref, LEAST(c.a_ref, c.b_ref) AS one, GREATEST(c.a_ref, c.b_ref) AS other,
              c.reviewed_at IS NULL AND c.a_ref IN (SELECT id::text FROM eligible) AND c.b_ref IN (SELECT id::text FROM eligible) AS waits
         FROM synth_contradictions c WHERE c.a_kind = 'fact' AND c.b_kind = 'fact'
     ), said AS (
       SELECT DISTINCT ON (figure, claim_value, valid_from) n.* FROM numbered n
        WHERE figure NOT IN (SELECT w.figure FROM numbered w WHERE w.id::text IN (SELECT a_ref FROM known WHERE waits))
        ORDER BY figure, claim_value, valid_from, valid_until DESC NULLS FIRST, id DESC
     ), newest AS MATERIALIZED (
       SELECT * FROM (SELECT s.*, row_number() OVER (PARTITION BY figure ORDER BY id DESC) AS place FROM said s) r WHERE place <= ${NEWEST_STATEMENTS}
     ), pairs AS (
       SELECT DISTINCT ON (a.figure) b.id AS older, b.fact AS older_fact, a.id AS newer, a.fact AS newer_fact, a.source_id
         FROM newest a JOIN newest b ON b.id < a.id AND ${conflicting("a", "b", "a.figure = b.figure")}
        WHERE NOT EXISTS (SELECT 1 FROM known k WHERE k.one = LEAST(a.id::text, b.id::text) AND k.other = GREATEST(a.id::text, b.id::text))
          AND NOT EXISTS (SELECT 1 FROM synth_contradictions s WHERE s.settled_fact IN (a.id, b.id))
        ORDER BY a.figure, a.id DESC, b.id DESC
     )
     INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, source_id, prompt_version, model_id)
     SELECT '${TYPED_CONFLICT_WRITER}:' || older || ':' || newer, older::text, 'fact', older_fact, newer::text, 'fact', newer_fact,
            'medium', 'value', 1, source_id, '${TYPED_CONFLICT_WRITER}', 'none'
       FROM pairs ORDER BY newer DESC LIMIT ${RECORD_CAP}
     ON CONFLICT (pair_key) DO NOTHING RETURNING id`,
  )).rows.length;
}
