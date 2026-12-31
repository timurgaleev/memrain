import type { Engine } from "./engine/interface.ts";
import { andMemberLineage } from "./member-isolation.ts";
import { andSourceScope } from "./source-scope.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { RELAXED_STOPWORDS } from "./search/keyword.ts";
import { applySlotEnds, buildSlotHistory, deriveSlotEnds, factTypesEnabled, knownAsOfLiveSql, readSlotRows, readWithSlotEnds, type SlotReadScope } from "./fact-slots.ts";
import { factKindSql, type PageKind } from "./meetings.ts";
import { slotHistoryDimensions } from "./fact-slot-history.ts";
import { slugCandidatesForPath } from "./search/page-slug.ts";

export interface QueryFact {
  fact_id: number;
  entity_slug: string;
  fact: string;
  valid_from: string | null;
  follow_up: "entity_facts";
  trust?: "external";
  /** A history question kept a slot value a later one ended: when it ended. */
  valid_until?: string;
}

/**
 * The terms a fact is matched on under typed facts: its text, the words of its
 * entity key, and the first word of the key's last segment (`people/ora-lee`
 * adds `ora`, which the key's own `people/ora` token hides). The same
 * expression as migration 265's idx_entity_facts_terms, so the index serves it.
 */
export function factTermsSql(f: string): string {
  return `(to_tsvector('simple'::regconfig, memrain_fold_accents(${f}.fact || ' ' || replace(COALESCE(${f}.entity_slug, ''), '-', ' ')))
    || to_tsvector('simple'::regconfig, memrain_fold_accents(COALESCE(substring(${f}.entity_slug from '/([^/-]+)(?:-[^/]*)?$'), ''))))`;
}

/** Facts the block shows, and the rows it reads so ended slot values never shorten it. */
const QUERY_FACTS = 3;
const QUERY_FACTS_READ = 12;

const EXTRA_STOPWORDS = new Set(["is", "it", "an", "as", "at", "be", "by", "in", "of", "on", "or", "to", "we",
  "\u0447\u0442\u043E", "\u043A\u0430\u043A", "\u043A\u043E\u0433\u0434\u0430", "\u0433\u0434\u0435", "\u043A\u0442\u043E", "\u044D\u0442\u043E", "\u0434\u043B\u044F", "\u0438\u043B\u0438", "\u0435\u0441\u0442\u044C", "\u043F\u0440\u043E", "\u043F\u0440\u0438", "\u0447\u0435\u043C", "\u0435\u0433\u043E", "\u043E\u043D\u0430", "\u043E\u043D\u0438", "\u043D\u0430\u043C", "\u043D\u0430\u0441", "\u043F\u043E", "\u043D\u0430", "\u0438\u0437", "\u043E\u0442", "\u0434\u043E"]);

/**
 * A query's date bounds as ISO instants (search/filters.ts resolveDateBoundary).
 * `until` reads the ledger as it stood then: a fact written later, or dated
 * after it, is left out, and one a later fact replaced still counts. `since`
 * leaves out a fact whose date (valid_from, else when it was first written)
 * is earlier.
 */
export interface QueryFactBounds {
  since?: string;
  until?: string;
}

/** The bound clauses over alias `f`, appending their values to `params`. */
function factBoundsSql(f: string, bounds: QueryFactBounds, params: unknown[]): { live: string; window: string } {
  let live = `${f}.forgotten_at IS NULL`;
  let window = "";
  if (bounds.until !== undefined) {
    params.push(bounds.until);
    const n = params.length;
    live = knownAsOfLiveSql(n, f);
    window += ` AND COALESCE(${f}.first_written_at, ${f}.written_at) <= $${n}::timestamptz
      AND (${f}.valid_from IS NULL OR ${f}.valid_from <= $${n}::timestamptz)`;
  }
  if (bounds.since !== undefined) {
    params.push(bounds.since);
    window += ` AND COALESCE(${f}.valid_from::timestamptz, ${f}.first_written_at, ${f}.written_at) >= $${params.length}::timestamptz`;
  }
  return { live, window };
}

/** A small lexical ledger supplement, independent of chunk ranking and embeddings. */
export async function matchQueryFacts(
  engine: Engine, query: string, sourceIds?: string[], remote = false, bounds: QueryFactBounds = {}, kind?: PageKind,
): Promise<QueryFact[]> {
  if (sourceIds?.length === 0) return [];
  const parsed = await engine.query<{ lexeme: string }>(
    "SELECT lexeme FROM unnest(to_tsvector('simple', $1)) ORDER BY positions[1], lexeme", [query.slice(0, 4096)],
  );
  const words = parsed.rows.map(r => r.lexeme)
    .filter(w => w.length >= 2 && !RELAXED_STOPWORDS.has(w) && !EXTRA_STOPWORDS.has(w)).slice(0, 32);
  if (words.length === 0) return [];
  const minimum = Math.min(4, Math.ceil(words.length * 0.75));
  const params: unknown[] = [words, minimum];
  const scope = andSourceScope("f.source_id", sourceIds, params);
  const bounded = factBoundsSql("f", bounds, params);
  const orQuery = words.map((_, i) => `plainto_tsquery('simple', memrain_fold_accents(($1::text[])[${i + 1}]))`).join(" || ");
  const key = "entity_slug, COALESCE(attributed_to, ''), memrain_fact_claim_key(fact)";
  const typed = factTypesEnabled();
  // A history question ("who led X before") keeps the ended values of the slots it names, oldest first.
  const history = typed ? slotHistoryDimensions(query) : [];
  // The word queries and each row's terms are built once: per word and row, a long question cost seconds.
  const read = async (limit: number) => (await engine.query<QueryFact & { source_id: string; slot_dimension: string | null; valid_until: string | null }>(
    `WITH eligible AS (
       SELECT f.*, ${typed ? factTermsSql("f") : "to_tsvector('simple', memrain_fold_accents(f.fact))"} AS terms FROM entity_facts f
        WHERE ${bounded.live} AND f.dimension IS NULL${bounded.window}
          AND ${factSourceEligibleSql("f")}${scope}
          ${remote ? `AND f.visibility = 'world' AND ${factRemoteEligibleSql("f")}` : ""}${andMemberLineage("fact", "f.id")}
     ), hit AS MATERIALIZED (
       SELECT * FROM eligible WHERE terms @@ (${orQuery})
     ), asked AS MATERIALIZED (
       SELECT plainto_tsquery('simple', memrain_fold_accents(word)) AS q FROM unnest($1::text[]) word
     ), matching AS (
       SELECT *, (SELECT count(*)::int FROM asked WHERE terms @@ q) AS matched FROM hit${kind ? ` WHERE ${factKindSql("hit", kind)}` : ""}
     ), collapsed AS (
       SELECT DISTINCT ON (${key}) * FROM matching WHERE matched >= $2
        ORDER BY ${key}, written_at DESC, id DESC
     )
     SELECT id AS fact_id, entity_slug, fact, valid_from::text AS valid_from,
            'entity_facts'::text AS follow_up, source_id, slot_dimension, valid_until::text AS valid_until
       FROM collapsed ORDER BY matched DESC, written_at DESC, id DESC LIMIT $${params.length + 1}`, [...params, limit],
  )).rows.map(r => ({ ...r, id: Number(r.fact_id) }));
  // A slot value a later one ended is no longer current, like a lapsed valid_until.
  const slotScope: SlotReadScope = {
    ...(sourceIds !== undefined ? { sourceIds } : {}),
    ...(remote ? { visibility: ["world"], excludeDiary: true } : {}),
    ...(bounds.until !== undefined ? { knownAsOf: bounds.until } : {}),
  };
  const strip = <T extends { id: number; source_id: string; slot_dimension: string | null; valid_until: string | null; slot_end?: unknown }>(rows: T[]) =>
    rows.map(({ id, source_id: _s, slot_dimension: _d, valid_until: _v, slot_end: _e, ...r }) => ({ ...r, fact_id: id }));
  const current = async () =>
    strip(await readWithSlotEnds(engine, slotScope, read, { need: QUERY_FACTS, first: QUERY_FACTS_READ, activeOnly: true })).slice(0, QUERY_FACTS);
  if (history.length === 0) return current();
  // A history question anchors on every matched slot fact, an ended one included: the old value may be the only match.
  const all = (await applySlotEnds(engine, slotScope, await read(QUERY_FACTS_READ), { activeOnly: false })).rows;
  const stints = await slotHistoryRows(engine, slotScope, all, history, bounds, kind);
  if (stints.length === 0) return current();
  const now = bounds.until !== undefined ? new Date(bounds.until).getTime() : Date.now();
  const shown = strip(all.filter(r => !(r.slot_end && r.slot_end.at.getTime() <= now)));
  const listed = new Set(stints.map(f => f.fact_id));
  return [...stints, ...shown.filter(f => !listed.has(f.fact_id))].slice(0, QUERY_FACTS);
}

const askedSlot = (dimension: string | null, dims: readonly string[]): boolean =>
  dimension !== null && dims.some(d => dimension === d || dimension.startsWith(`${d}:`));

/**
 * For a history question: the values, oldest first, of each asked slot a
 * matched fact carries, read under the reader's own scope and the query's
 * date bounds. One row per stint (a restatement does not take a place), the
 * newest QUERY_FACTS stints, each ended one with its `valid_until`; a stint
 * that ended before `since` is left out, the one current at `since` is kept.
 */
async function slotHistoryRows(
  engine: Engine, scope: SlotReadScope,
  matched: ReadonlyArray<{ source_id: string; entity_slug: string; slot_dimension: string | null }>,
  dims: readonly string[], bounds: QueryFactBounds, kind?: PageKind,
): Promise<QueryFact[]> {
  const asked = matched.filter(r => askedSlot(r.slot_dimension, dims));
  if (asked.length === 0) return [];
  const keys = new Map(asked.map(r => [`${r.source_id}\u0000${r.entity_slug}`, { source_id: r.source_id, entity_slug: r.entity_slug }]));
  const slots = new Set(asked.map(r => `${r.source_id}\u0000${r.entity_slug}\u0000${r.slot_dimension}`));
  const at = (d: Date | string) => new Date(d).getTime();
  const rows = (await readSlotRows(engine, scope, [...keys.values()]))
    .filter(r => bounds.until === undefined || at(r.valid_from) <= at(bounds.until));
  const ends = deriveSlotEnds(rows);
  let named = rows.filter(r => slots.has(`${r.source_id}\u0000${r.entity_slug}\u0000${r.dimension}`));
  if (kind) {
    // scope: upstream readSlotRows returned these ids within the caller's sources
    const ofKind = new Set((await engine.query<{ id: number | string }>(
      `SELECT f.id FROM entity_facts f WHERE f.id = ANY($1::bigint[]) AND ${factKindSql("f", kind)}`, [named.map(r => r.id)],
    )).rows.map(r => Number(r.id)));
    named = named.filter(r => ofKind.has(Number(r.id)));
  }
  const stints = buildSlotHistory(named, ends)
    .flatMap(h => h.stints.map(st => ({ h, st })))
    .filter(({ st }) => bounds.since === undefined || st.until === null || at(st.until) > at(bounds.since))
    .sort((a, b) => a.st.from.localeCompare(b.st.from) || a.st.fact_ids[0]! - b.st.fact_ids[0]!)
    .slice(-QUERY_FACTS);
  const byId = new Map(rows.map(r => [r.id, r]));
  return stints.map(({ h, st }) => ({
    fact_id: st.fact_ids[0]!, entity_slug: h.entity_slug, fact: byId.get(st.fact_ids[0]!)!.fact, valid_from: st.from,
    follow_up: "entity_facts" as const, ...(st.until !== null ? { valid_until: st.until } : {}),
  }));
}

/**
 * Which result pages state a claim a shown fact has replaced: hit index ->
 * the replacing fact's id. A page's claim counts as replaced when a fact
 * taken from that page (its origin page) is, for the same source and entity,
 * either retired with `superseded_by` pointing at a shown fact, or a slot
 * value whose derived end (fact-slots.ts: a later value, stated on the same
 * page or with a change cue, not less trusted) was set by a shown fact.
 *
 * Only what holds today counts: a correcting fact dated in the future, or a
 * slot end that has not arrived yet, marks nothing.
 *
 * Deterministic, no model call. Both the shown facts (already read under the
 * caller's policy) and the older ones are read under the same predicates as
 * matchQueryFacts, so a fact the caller cannot see never marks a page.
 */
export async function supersededClaims(
  engine: Engine,
  hits: ReadonlyArray<{ sourcePath: string; source_id?: string | null }>,
  shownFacts: ReadonlyArray<{ fact_id: number; valid_from: string | null }>,
  sourceIds?: string[],
  remote = false,
  now: Date = new Date(),
  knownAsOf?: string,
): Promise<Map<number, number>> {
  const marks = new Map<number, number>();
  const today = now.toISOString().slice(0, 10);
  const shownFactIds = shownFacts.filter((f) => f.valid_from === null || f.valid_from.slice(0, 10) <= today).map((f) => Number(f.fact_id));
  if (hits.length === 0 || shownFactIds.length === 0 || sourceIds?.length === 0) return marks;
  const pageKeys = hits.map((h) => ({
    source: h.source_id ?? "default",
    slugs: slugCandidatesForPath(h.sourcePath, h.source_id ?? null),
  }));
  const slugs = [...new Set(pageKeys.flatMap((p) => p.slugs))];
  if (slugs.length === 0) return marks;
  const params: unknown[] = [shownFactIds.map(Number), slugs];
  const scope = andSourceScope("o.source_id", sourceIds, params);
  // Read as of `knownAsOf` (a query's until): only facts known then, live then.
  let live = (alias: string) => `${alias}.forgotten_at IS NULL`;
  let known = "";
  let retiredBy = "";
  if (knownAsOf !== undefined) {
    params.push(knownAsOf);
    const n = params.length;
    live = (alias) => knownAsOfLiveSql(n, alias);
    known = ` AND COALESCE(o.first_written_at, o.written_at) <= $${n}::timestamptz`;
    // A replacement counts only once it had happened.
    retiredBy = ` AND o.forgotten_at <= $${n}::timestamptz`;
  }
  const readable = (alias: string) =>
    `${alias}.dimension IS NULL AND ${factSourceEligibleSql(alias)}` +
    (remote ? ` AND ${alias}.visibility = 'world' AND ${factRemoteEligibleSql(alias)}` : "") +
    andMemberLineage("fact", `${alias}.id`);
  const rows = (await engine.query<{
    id: number | string; source_id: string; entity_slug: string; page_slug: string;
    superseded_by: number | string | null; slot_dimension: string | null; valid_until: string | null;
  }>(
    `WITH shown AS (
       SELECT n.id, n.source_id, n.entity_slug FROM entity_facts n
        WHERE n.id = ANY($1::bigint[]) AND ${live("n")} AND ${readable("n")}
     )
     SELECT o.id, COALESCE(o.source_id, 'default') AS source_id, o.entity_slug, COALESCE(o.source_markdown_slug, o.source_slug) AS page_slug,
            o.superseded_by, o.slot_dimension, o.valid_until::text AS valid_until
       FROM entity_facts o
       JOIN shown s ON COALESCE(s.source_id, 'default') = COALESCE(o.source_id, 'default') AND s.entity_slug = o.entity_slug
      WHERE COALESCE(o.source_markdown_slug, o.source_slug) = ANY($2::text[])
        AND o.id <> ALL($1::bigint[])
        AND ((o.superseded_by = s.id${retiredBy}) OR (${live("o")} AND o.slot_dimension IS NOT NULL))
        AND (o.forgotten_at IS NULL OR o.forgotten_cause = 'supersede')
        AND ${readable("o")}${scope}${known}
      ORDER BY o.id`,
    params,
  )).rows.map((r) => ({ ...r, id: Number(r.id), superseded_by: r.superseded_by === null ? null : Number(r.superseded_by) }));
  if (rows.length === 0) return marks;

  const shown = new Set(shownFactIds.map(Number));
  const replacedBy = new Map<number, number>();
  for (const r of rows) if (r.superseded_by !== null && shown.has(r.superseded_by)) replacedBy.set(r.id, r.superseded_by);
  const slotRows = rows.filter((r) => !replacedBy.has(r.id) && r.slot_dimension !== null);
  if (slotRows.length > 0) {
    const ended = await applySlotEnds(engine, {
      ...(sourceIds !== undefined ? { sourceIds } : {}),
      ...(remote ? { visibility: ["world"], excludeDiary: true } : {}),
      ...(knownAsOf !== undefined ? { knownAsOf } : {}),
    }, slotRows, { activeOnly: false });
    for (const r of ended.rows) {
      if (r.slot_end && shown.has(r.slot_end.by) && r.slot_end.at.getTime() <= now.getTime()) replacedBy.set(r.id, r.slot_end.by);
    }
  }

  pageKeys.forEach((page, i) => {
    const old = rows.find((r) => replacedBy.has(r.id) && r.source_id === page.source && page.slugs.includes(r.page_slug));
    if (old) marks.set(i, replacedBy.get(old.id)!);
  });
  return marks;
}
