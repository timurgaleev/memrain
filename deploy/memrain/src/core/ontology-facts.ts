/**
 * Per-entity dimensional ontology, riding the `entity_facts` table (migration
 * 097 adds dimension/value/value_hash/dim_status). A dimensional claim is just
 * a fact with an ontology tag, so the existing bi-temporal (valid_from/
 * valid_until) and lifecycle (forgotten_at, superseded_by, consolidated_into,
 * visibility) columns apply unchanged.
 *
 * Merge semantics (all under an advisory lock so concurrent writers on the same
 * axis serialize). "Stands" is: holds on the day the statement is for, today or later:
 *   (a) identical value that stands, same source             → idempotent noop
 *   (b) identical value from a DIFFERENT source              → corroboration
 *   (c) identical value with an earlier start                → its earlier stint is kept, closed
 *   (d) different value with a later start                   → ends every older one the writer may end, on the day it starts
 *   (e) different value from another source, older or of the same day → stands beside it: a conflict to review
 *   (f) different value from the same source                 → older: closed history; of the same day: a correction
 *   (g) a value with an end date                             → a period; ends nothing, except the same value's open stint
 *   (h) novel dimension (not a seed/alias)                   → quarantined
 *   (i) `confirmed`: a person said it is the right one       → ends the others that stand and the writer may end
 *
 * A value without a source counts as one more source ("manual"), wherever sources are told apart.
 */
import { andMemberLineage } from "./member-isolation.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import { applySlotEnds, SLOT_DIMENSIONS } from "./fact-slots.ts";
import { followedFromSql, holdsOnSql } from "./fact-validity.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { contestIfLessTrusted, noMoreTrustedThan, retireOutrankedValue } from "./trust-proposals.ts";
import { OperationError } from "./operation-error.ts";
import type { Engine } from "./engine/interface.ts";
import type { Storage } from "./storage.ts";
import { guardFields } from "./secret-scan.ts";
import { flagRowAt, holdIfQuarantined } from "./write-gate-rows.ts";
import {
  valueHash,
  normalizeDimension,
  isNovelDimension,
} from "./chronicle/ontology.ts";
import type {
  OntologyObservationInput,
  OntologyMergeResult,
  OntologyValue,
  OntologyDimensionStat,
  OntologyConflict,
  OntologyReadOpts,
} from "./chronicle/types.ts";

/** A distinct-source corroboration nudges the current row's confidence up. */
const CORROBORATION_BUMP = 0.05;

/** What writes a pair of disagreeing values into the review list (conflict-review.ts): no prompt and no model. */
export const ONTOLOGY_CONFLICT_WRITER = "trait-values-v1";

const MANUAL = "manual";

/** Remote read fence: only world-visible, non-diary-sourced rows reach an
 *  untrusted caller. Static SQL (no bound param), appended when worldOnly. */
const WORLD_FENCE =
  "AND visibility = 'world' AND entity_slug NOT LIKE 'life/diary/%' AND (source_slug IS NULL OR source_slug NOT LIKE 'life/diary/%') AND " +
  ownerOnlyLineageSql("fact", "entity_facts.id");

/** entity_facts.confidence is CHECK 0..1; default 0.7 when unset. */
function clampConfidence(c: number | undefined): number {
  if (typeof c !== "number" || !Number.isFinite(c)) return 0.7;
  return Math.min(1, Math.max(0, c));
}

function requireScope(sourceIds: readonly string[] | undefined): string[] {
  if (!sourceIds || sourceIds.length === 0) {
    throw new Error("ontology read requires an explicit sourceIds scope");
  }
  return [...sourceIds];
}

interface AxisRow { id: number; value_hash: string; valid_from: string | null; valid_until: string | null; source_slug: string | null }

/** Pair `(a, b)` of fact ids, either way round, was answered by a person. */
// scope: upstream only narrows rows the statement around it already keeps to the sources of the reader
const answeredSql = (a: string, b: string): string => `EXISTS (SELECT 1 FROM synth_contradictions c
  WHERE c.prompt_version = '${ONTOLOGY_CONFLICT_WRITER}' AND c.reviewed_at IS NOT NULL AND ((c.a_ref = ${a} AND c.b_ref = ${b}) OR (c.a_ref = ${b} AND c.b_ref = ${a})))`;

/**
 * Puts the values of one axis that disagree today in front of a person: each one beside the newest that says otherwise
 * and was not answered yet, every pair once. True when the row `mine` is in such a pair.
 */
async function askAboutStanding(tx: Pick<Engine, "query">, axis: { sourceId: string; entitySlug: string; dimension: string }, mine: number | null): Promise<boolean> {
  const rows = (await tx.query<{ id: number; fact: string; value_hash: string; source: string }>(
    `SELECT id, fact, value_hash, COALESCE(source_slug, '${MANUAL}') AS source FROM entity_facts
      WHERE source_id = $1 AND entity_slug = $2 AND dimension = $3 AND forgotten_at IS NULL AND (dim_status IS NULL OR dim_status = 'active')
        AND ${holdsOnSql("CURRENT_DATE")}
      ORDER BY valid_from DESC NULLS LAST, id DESC`, [axis.sourceId, axis.entitySlug, axis.dimension])).rows.map((r) => ({ ...r, id: Number(r.id) }));
  if (new Set(rows.map((r) => r.value_hash)).size < 2) return false;
  const pair = (a: number, b: number) => `${Math.min(a, b)}:${Math.max(a, b)}`;
  const known = new Map((await tx.query<{ a: string; b: string; answered: boolean }>(
    // scope: upstream pairs of the rows just read in the source being written
    `SELECT a_ref AS a, b_ref AS b, reviewed_at IS NOT NULL AS answered FROM synth_contradictions
      WHERE prompt_version = '${ONTOLOGY_CONFLICT_WRITER}' AND a_ref = ANY($1::text[]) AND b_ref = ANY($1::text[])`,
    [rows.map((r) => String(r.id))])).rows.map((r) => [pair(Number(r.a), Number(r.b)), r.answered]));
  let disagrees = false;
  for (const [i, older] of rows.entries()) {
    // One source that says two things is its own history, unless this write left the other standing.
    const open = rows.slice(0, i).filter((o) => o.value_hash !== older.value_hash && (o.source !== older.source || [o.id, older.id].includes(mine ?? 0)) && known.get(pair(o.id, older.id)) !== true);
    if (open.some((o) => o.id === mine) || (older.id === mine && open.length > 0)) disagrees = true;
    const newer = open[0];
    if (!newer || known.has(pair(newer.id, older.id))) continue;
    await tx.query(
      `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, source_id, prompt_version, model_id)
       VALUES ($1, $2, 'fact', $3, $4, 'fact', $5, 'medium', 'value', 1, $6, '${ONTOLOGY_CONFLICT_WRITER}', 'none') ON CONFLICT (pair_key) DO NOTHING`,
      [`${ONTOLOGY_CONFLICT_WRITER}:${older.id}:${newer.id}`, String(older.id), older.fact, String(newer.id), newer.fact, axis.sourceId]);
  }
  return disagrees;
}

export async function mergeOntologyFact(
  storage: Storage,
  input: OntologyObservationInput & { sourceId: string },
): Promise<OntologyMergeResult> {
  // Guarded before the hash: a redacted value must dedup against itself, not
  // against the raw credential.
  const guarded = await guardFields(
    storage.engine(),
    `ontology:${input.entitySlug}`,
    input.sourceId,
    `ontology fact on '${input.entitySlug}'`,
    { value: input.value, dimension: input.dimension },
  );
  const obs = { ...input, ...guarded };
  const dimension = normalizeDimension(obs.dimension);
  const vh = valueHash(obs.value);
  const conf = clampConfidence(obs.confidence);
  const status = obs.status ?? (isNovelDimension(dimension) ? "quarantined" : "active");
  const visibility = obs.visibility ?? "private";
  const validFrom = obs.validFrom ?? null;
  const validTo = obs.validTo ?? null;
  const sourceSlug = obs.source_slug ?? null;
  const factText = `${dimension}: ${obs.value}`;
  const lockKey = `${obs.sourceId}:${obs.entitySlug}:${dimension}`;
  const confirmed = obs.confirmed === true;
  const principal = typeof obs.principal === "string" && obs.principal.length > 0 ? obs.principal : null;

  // A held observation is released as a new open row; it never closes the
  // current value on its own.
  const held = await holdIfQuarantined(storage.engine(), {
    table: "entity_facts",
    fields: [{ field: "fact", text: factText }, { field: "context", text: "" }],
    slug: obs.entitySlug,
    payload: {
      entity_slug: obs.entitySlug, fact: factText, kind: "fact", visibility, dimension, value: obs.value, value_hash: vh,
      dim_status: status, confidence: conf, source_slug: sourceSlug, valid_from: validFrom ?? new Date().toISOString().slice(0, 10),
      valid_until: validTo, source_id: obs.sourceId, written_by_principal: principal,
    },
  }, { newFact: { principal, sourceId: obs.sourceId, sourceSlug } });
  if (held !== null) return { action: "held", factId: null, supersededId: null };

  const merged = await storage.engine().transaction(async (tx): Promise<OntologyMergeResult> => {
    // Serialize concurrent writers on this (tenant, entity, dimension) axis so a
    // read-modify-write supersession can't interleave into a double-current.
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey]);

    const today = (await tx.query<{ d: string }>(`SELECT CURRENT_DATE::text AS d`)).rows[0]!.d;
    const start = validFrom ?? today;
    /** Dates are YYYY-MM-DD, so they compare as text; no start is the earliest. */
    const before = (a: string | null, b: string | null) => b !== null && (a === null || a < b);
    /** The day the statement is weighed on. */
    const day = before(start, today) ? today : start;

    // Every non-forgotten, active row on this axis that is not over, the newest first. mig097's dedup
    // index is narrowed to the open ones, so a value that once CLOSED can
    // legitimately reopen (A→B→A) without colliding with its historical row.
    const live = (await tx.query<AxisRow>(
      `SELECT id, value_hash, valid_from::text AS valid_from, valid_until::text AS valid_until, source_slug FROM entity_facts
        WHERE source_id = $1 AND entity_slug = $2 AND dimension = $3
          AND forgotten_at IS NULL AND (valid_until IS NULL OR valid_until > CURRENT_DATE)
          AND (dim_status IS NULL OR dim_status = 'active')
        ORDER BY valid_from DESC NULLS LAST, confidence DESC, id DESC`,
      [obs.sourceId, obs.entitySlug, dimension],
    )).rows.map((r) => ({ ...r, id: Number(r.id) }));
    const stand = live.filter((o) => !before(day, o.valid_from) && (o.valid_until === null || before(day, o.valid_until)));
    const planned = live.filter((o) => before(day, o.valid_from)).reverse();
    const sameSource = (row: { source_slug: string | null }) => (row.source_slug ?? MANUAL) === (sourceSlug ?? MANUAL);
    /** The newest value that says otherwise. */
    const rival = stand.find((o) => o.value_hash !== vh);

    /** Ends these rows where `next` begins: those that `by` may end. */
    const endAt = async (rows: readonly AxisRow[], next: { id: number; from: string | null }, by: { factId: number } | { principal: string | null }): Promise<number[]> => {
      const ids = await noMoreTrustedThan(tx, rows.map((o) => o.id), by);
      if (ids.length > 0) {
        await tx.query(
          // scope: upstream rows of the axis the calling write holds locked, in its own source
          `UPDATE entity_facts SET valid_until = ${followedFromSql(2)}, superseded_by = $3
            WHERE id = ANY($1::bigint[]) AND COALESCE(valid_until, 'infinity'::date) > ${followedFromSql(2)}`,
          [ids, next.from, next.id]);
      }
      return ids;
    };

    /** A row with an end: outside the open index, stored once. Null when it is there already, with this end or, unless `exact`, any. */
    const insertClosed = async (until: string, exact = false): Promise<number | null> => {
      const ins = await tx.query<{ id: number }>(
        `INSERT INTO entity_facts
           (entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status,
            confidence, source_slug, valid_from, valid_until, source_id, written_by_principal)
         SELECT $1, $2, 'fact', $3, $4, $5, $6, $7, $8::real, $9, $10::date, $11::date, $12, $13
          WHERE NOT EXISTS (SELECT 1 FROM entity_facts
            WHERE source_id = $12 AND entity_slug = $1 AND dimension = $4 AND value_hash = $6 AND forgotten_at IS NULL
              AND source_slug IS NOT DISTINCT FROM $9::text AND valid_from IS NOT DISTINCT FROM $10::date
              AND CASE WHEN $14::boolean THEN valid_until = $11::date ELSE valid_until IS NOT NULL END)
         RETURNING id`,
        [obs.entitySlug, factText, visibility, dimension, obs.value, vh, status, conf, sourceSlug, start, until, obs.sourceId, principal, exact],
      );
      return ins.rows[0] ? Number(ins.rows[0].id) : null;
    };

    /** What was written, and the row that now holds the value, when one does. */
    const write = async (): Promise<OntologyMergeResult & { kept?: AxisRow }> => {
      // (g) A period. It ends the same value's stint when it says when that one ended; any other value stays.
      if (validTo !== null) {
        const told = validFrom === null ? undefined : (await tx.query<AxisRow>(
          // scope: upstream the axis this write holds locked, in its own source
          `SELECT id, value_hash, valid_from::text AS valid_from, valid_until::text AS valid_until, source_slug FROM entity_facts
            WHERE source_id = $1 AND entity_slug = $2 AND dimension = $3 AND value_hash = $4 AND source_slug IS NOT DISTINCT FROM $5::text
              AND valid_from = $6::date AND valid_until IS NOT NULL AND forgotten_at IS NULL AND (dim_status IS NULL OR dim_status = 'active')
            ORDER BY valid_until = $7::date DESC, id DESC LIMIT 1`,
          [obs.sourceId, obs.entitySlug, dimension, vh, sourceSlug, validFrom, validTo])).rows[0];
        if (told?.valid_until === validTo) return { action: "noop", factId: Number(told.id), supersededId: null };
        // Told before with another end: that end is corrected.
        const stint = told ? { ...told, id: Number(told.id) } : live.find((o) => o.value_hash === vh && before(o.valid_from, validTo));
        if (stint && (await noMoreTrustedThan(tx, [stint.id], { principal })).length > 0) {
          await tx.query(`UPDATE entity_facts SET valid_until = $2::date WHERE id = $1 AND forgotten_at IS NULL`, [stint.id, validTo]);
          if (validFrom !== null && before(validFrom, stint.valid_from)) await insertClosed(stint.valid_from!);
          return { action: "ended", factId: stint.id, supersededId: null, kept: stint };
        }
        if (validFrom === null) {
          throw new OperationError("invalid_params", "an end date alone needs a value that is open and may be ended by this caller",
            "Pass `valid_from` too, so the value is kept as a period.");
        }
        const factId = await insertClosed(validTo, true);
        return { action: factId === null ? "noop" : "inserted", factId, supersededId: null };
      }

      // (a)-(c): the proposed value stands already. Same source →
      // idempotent noop; a DIFFERENT source → corroboration (a forgotten row +
      // a confidence bump). The narrowed unique index does not cover forgotten
      // rows, so corroboration dedup is an explicit check, not ON CONFLICT.
      const same = stand.find((o) => o.value_hash === vh && sameSource(o)) ?? stand.find((o) => o.value_hash === vh);
      // Said again with a later start than the value that followed it: a newer statement, handled as one below.
      // A confirmation without a date speaks of the value as it stands.
      const saidAnew = same !== undefined && rival !== undefined && !before(rival.valid_from, same.valid_from) && before(rival.valid_from, start) && !(confirmed && validFrom === null);
      if (same && !saidAnew) {
        if (before(start, same.valid_from)) {
          const factId = await insertClosed(same.valid_from!);
          if (factId !== null && !sameSource(same)) {
            await tx.query(`UPDATE entity_facts SET confidence = LEAST(1.0, confidence + $2) WHERE id = $1`, [same.id, CORROBORATION_BUMP]);
          }
          return { action: factId === null ? "noop" : "inserted", factId, supersededId: null, kept: same };
        }
        if (sameSource(same)) {
          return { action: "noop", factId: same.id, supersededId: null, kept: same };
        }
        const dup = await tx.query<{ id: number }>(
          `SELECT id FROM entity_facts
            WHERE source_id = $1 AND entity_slug = $2 AND dimension = $3 AND value_hash = $4
              AND forgotten_cause = 'consolidate'
              AND ((source_slug IS NULL AND $5::text IS NULL) OR source_slug = $5)
            LIMIT 1`,
          [obs.sourceId, obs.entitySlug, dimension, vh, sourceSlug],
        );
        if (dup.rows.length) {
          return { action: "noop", factId: Number(dup.rows[0]!.id), supersededId: null, kept: same };
        }
        const ins = await tx.query<{ id: number }>(
          `INSERT INTO entity_facts
             (entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status,
              confidence, source_slug, valid_from, valid_until, forgotten_at, forgotten_cause,
              consolidated_into, source_id, written_by_principal)
           VALUES ($1, $2, 'fact', $3, $4, $5, $6, $7, $8, $9,
                   COALESCE($10::date, CURRENT_DATE), NULL, NOW(), 'consolidate', $11, $12, $13)
           RETURNING id`,
          [obs.entitySlug, factText, visibility, dimension, obs.value, vh, status, conf,
            sourceSlug, validFrom, same.id, obs.sourceId, principal],
        );
        await tx.query(
          `UPDATE entity_facts SET confidence = LEAST(1.0, confidence + $2) WHERE id = $1`,
          [same.id, CORROBORATION_BUMP],
        );
        return { action: "corroborated", factId: Number(ins.rows[0]!.id), supersededId: null, kept: same };
      }
      if (saidAnew && sameSource(same)) {
        // The open index keeps one row per value and source, so the earlier stint ends where the other value began.
        if ((await endAt([same], { id: rival.id, from: rival.valid_from }, { principal })).length === 0) return { action: "noop", factId: same.id, supersededId: null, kept: same };
      }

      // (e)/(f) A different value older than the newest never rewrites it.
      const backdated = status === "active" && stand[0] !== undefined && before(start, stand[0].valid_from);
      if (backdated && sameSource(stand[0]!) && !confirmed) {
        const factId = await insertClosed(stand[0]!.valid_from!);
        return { action: factId === null ? "noop" : "inserted", factId, supersededId: null };
      }

      // New OPEN row (forward supersession or a first observation). The ON CONFLICT
      // arbiter is mig097's narrowed index — predicate must match it EXACTLY.
      const insertOpen = () => tx.query<{ id: number }>(
        `INSERT INTO entity_facts
           (entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status,
            confidence, source_slug, valid_from, valid_until, source_id, written_by_principal)
         VALUES ($1, $2, 'fact', $3, $4, $5, $6, $7, $8, $9,
                 COALESCE($10::date, CURRENT_DATE), $11::date, $12, $13)
         ON CONFLICT (source_id, entity_slug, dimension, value_hash, source_slug)
           WHERE dimension IS NOT NULL AND valid_until IS NULL AND forgotten_at IS NULL
         DO NOTHING
         RETURNING id`,
        [obs.entitySlug, factText, visibility, dimension, obs.value, vh, status, conf,
          sourceSlug, validFrom, null, obs.sourceId, principal],
      );
      // Planned for a later day by this source already: this is the stint before it, and the index has room for one open row.
      const later = planned.find((o) => o.value_hash === vh && sameSource(o));
      let newId = later ? await insertClosed(later.valid_from!) : Number((await insertOpen()).rows[0]?.id ?? 0) || null;
      if (newId === null && !later && status === "active") {
        // The same value may wait, quarantined, from a less trusted writer: this statement of it takes its place.
        const retired = await retireOutrankedValue(tx,
          { sourceId: obs.sourceId, entitySlug: obs.entitySlug, dimension, valueHash: vh, sourceSlug }, rival?.id ?? null, principal);
        if (retired !== null) {
          newId = Number((await insertOpen()).rows[0]?.id ?? 0) || null;
          await tx.query(`UPDATE entity_facts SET superseded_by = $2 WHERE id = $1`, [retired, newId]);
        }
      }
      if (newId === null) return { action: "noop", factId: null, supersededId: null };
      const added: AxisRow = { id: newId, value_hash: vh, valid_from: start, valid_until: null, source_slug: sourceSlug };
      // Only an ACTIVE observation supersedes; a quarantined novel value must not
      // silently close a confirmed current value.
      if (status !== "active") return { action: "inserted", factId: newId, supersededId: null };
      let ended: number[] = [];
      if (!backdated) {
        // A value less trusted than the current one does not close it: it waits,
        // quarantined, for the owner's decision on the trust proposal.
        const contested = rival ? await contestIfLessTrusted(tx, { oldId: rival.id, newId, guard: "ontology" }) : null;
        if (contested) {
          await tx.query(`UPDATE entity_facts SET dim_status = 'quarantined' WHERE id = $1`, [newId]);
          return { action: "inserted", factId: newId, supersededId: null, contested };
        }
        // What begins on the same day in another source is no older: the two disagree.
        ended = await endAt(stand.filter((o) => before(o.valid_from, start) || sameSource(o) || o.value_hash === vh), { id: newId, from: start }, { factId: newId });
      }
      // A value planned for later follows this one, as it followed the one before.
      for (const next of planned) if ((await endAt([added], { id: next.id, from: next.valid_from }, { factId: next.id })).length > 0) break;
      return { action: ended.length > 0 ? "superseded_prior" : "inserted", factId: newId, supersededId: stand.find((o) => ended.includes(o.id))?.id ?? null, kept: added };
    };

    const { kept, ...done } = await write();
    if (confirmed && kept) {
      const others = await endAt(stand.filter((o) => o.value_hash !== vh), { id: kept.id, from: kept.valid_from }, { principal });
      if (others.length > 0) {
        done.supersededId ??= others[0]!;
        if (done.action === "noop") done.action = "superseded_prior";
      }
    }
    const disagrees = await askAboutStanding(tx, { ...obs, dimension }, kept?.id ?? done.factId);
    return disagrees ? { ...done, conflict: true } : done;
  });
  if (merged.factId !== null && (merged.action === "inserted" || merged.action === "superseded_prior")) {
    await flagRowAt(storage.engine(), {
      table: "entity_facts", targetId: merged.factId, fields: [{ field: "fact", text: factText }, { field: "context", text: "" }],
    }, { fact: merged.factId });
  }
  return merged;
}

/**
 * The live value per dimension for an entity, with `--asof` valid-time travel.
 * DISTINCT ON (dimension) picks the newest-valid, highest-confidence row.
 * Quarantined dimensions are excluded unless `includeQuarantined`.
 */
export async function getOntology(
  storage: Storage,
  /** One thing, or every spelling its facts may be stored under. */
  entity: string | readonly string[],
  opts: OntologyReadOpts,
): Promise<OntologyValue[]> {
  const scope = requireScope(opts.sourceIds);
  const asof = opts.asof ?? null;
  const minConf = opts.minConfidence ?? 0;
  const includeQ = opts.includeQuarantined ?? false;
  const worldOnly = opts.worldOnly ?? false;
  const r = await storage.engine().query<OntologyValue>(
    `SELECT DISTINCT ON (dimension)
        dimension, value, confidence, source_slug,
        valid_from::text AS valid_from, valid_until::text AS valid_to,
        COALESCE(dim_status, 'active') AS status, id AS fact_id
     FROM entity_facts
     WHERE entity_slug = ANY($1::text[]) AND dimension IS NOT NULL AND forgotten_at IS NULL
       AND source_id = ANY($2::text[])
       AND ${holdsOnSql("COALESCE($3::date, CURRENT_DATE)")}
       AND confidence >= $4
       AND ($5::boolean OR dim_status IS NULL OR dim_status = 'active')
       AND ($6::boolean = false OR (visibility = 'world' AND ${ownerOnlyLineageSql("fact", "entity_facts.id")}))${andMemberLineage("fact", "entity_facts.id")}
     ORDER BY dimension, valid_from DESC NULLS LAST, confidence DESC, id DESC`,
    [[entity].flat(), scope, asof, minConf, includeQ, worldOnly],
  );
  return r.rows.map((row) => ({
    ...row,
    confidence: Number(row.confidence),
    fact_id: Number(row.fact_id),
  }));
}

/** A role, employer or location read out of notes by the fact reader; nobody recorded it as such. */
export interface LearnedTrait { dimension: string; value: string; source_slug: string | null; valid_from: string | null; valid_to: string | null; fact_id: number }

/** The newest value of each slot (fact-slots.ts) that held on `asof`, under the rules `getOntology` reads by. */
export async function getLearnedTraits(storage: Storage, entity: string | readonly string[], opts: OntologyReadOpts): Promise<LearnedTrait[]> {
  const scope = requireScope(opts.sourceIds);
  const day = opts.asof ?? new Date().toISOString().slice(0, 10);
  const { rows } = await storage.engine().query<LearnedTrait & { id: number; source_id: string; entity_slug: string; valid_until: string | null; slot_dimension: string }>(
    `SELECT f.id, f.source_id, f.entity_slug, f.slot_dimension, f.slot_value AS value, f.valid_until::text AS valid_until,
            COALESCE(f.source_markdown_slug, f.source_slug) AS source_slug, COALESCE(f.valid_from, f.first_written_at::date, f.written_at::date)::text AS valid_from
       FROM entity_facts f
      WHERE f.entity_slug = ANY($1::text[]) AND f.source_id = ANY($2::text[]) AND f.dimension IS NULL AND f.slot_dimension = ANY($3::text[])
        AND btrim(COALESCE(f.slot_value, '')) <> '' AND f.forgotten_at IS NULL AND f.confidence >= $4 AND ${factSourceEligibleSql("f")}
        ${opts.worldOnly ? `AND f.visibility = 'world' AND ${factRemoteEligibleSql("f")}` : ""}${andMemberLineage("fact", "f.id")}`,
    [[entity].flat(), scope, [...SLOT_DIMENSIONS], opts.minConfidence ?? 0],
  );
  const ended = await applySlotEnds(storage.engine(), {
    sourceIds: scope, ...(opts.worldOnly ? { visibility: ["world"], excludeDiary: true } : {}),
  }, rows.map((r) => ({ ...r, id: Number(r.id) })), { activeOnly: false });
  const newest = new Map<string, LearnedTrait>();
  const held = ended.rows.filter((r) => r.valid_from! <= day && (!r.valid_until || r.valid_until > day));
  for (const r of held.sort((a, b) => b.valid_from!.localeCompare(a.valid_from!) || b.id - a.id)) {
    if (!newest.has(r.slot_dimension)) {
      newest.set(r.slot_dimension, { dimension: r.slot_dimension, value: r.value, source_slug: r.source_slug, valid_from: r.valid_from, valid_to: r.valid_until || null, fact_id: r.id });
    }
  }
  return [...newest.values()].sort((a, b) => a.dimension.localeCompare(b.dimension));
}

/** Which dimensions exist across the (scoped) corpus, and how heavily used.
 *  `worldOnly` restricts the count to world-visible, non-diary rows so a
 *  private-only or diary-only axis name never surfaces to a remote caller. */
export async function discoverOntologyDimensions(
  storage: Storage,
  opts: { sourceIds: readonly string[]; worldOnly?: boolean },
): Promise<OntologyDimensionStat[]> {
  const scope = requireScope(opts.sourceIds);
  const fence = (opts.worldOnly ? WORLD_FENCE : "") + andMemberLineage("fact", "entity_facts.id");
  const r = await storage.engine().query<{
    dimension: string;
    entities: number;
    observations: number;
  }>(
    `SELECT dimension, count(DISTINCT entity_slug)::int AS entities, count(*)::int AS observations
     FROM entity_facts
     WHERE dimension IS NOT NULL AND forgotten_at IS NULL AND source_id = ANY($1::text[]) ${fence}
     GROUP BY dimension
     ORDER BY entities DESC, dimension`,
    [scope],
  );
  return r.rows.map((row) => ({
    dimension: row.dimension,
    entities: Number(row.entities),
    observations: Number(row.observations),
  }));
}

/**
 * Entities of which two sources say different things today: at least two values
 * that hold now, from two sources, that nobody answered with "both are right".
 * A value that ended, or begins later, is no side of a conflict.
 */
export async function findOntologyConflicts(
  storage: Pick<Storage, "engine">,
  opts: { sourceIds: readonly string[]; minConfidence?: number; worldOnly?: boolean },
): Promise<OntologyConflict[]> {
  return (await readConflicts(storage, opts, null)).conflicts;
}

/** How many there are, with the values of the first `named` no side of which is a diary: advice is quoted in places a diary is not. */
export async function countOntologyConflicts(
  storage: Pick<Storage, "engine">,
  opts: { sourceIds: readonly string[]; minConfidence?: number; named: number },
): Promise<{ total: number; conflicts: OntologyConflict[] }> {
  return readConflicts(storage, opts, opts.named);
}

async function readConflicts(
  storage: Pick<Storage, "engine">,
  opts: { sourceIds: readonly string[]; minConfidence?: number; worldOnly?: boolean },
  named: number | null,
): Promise<{ total: number; conflicts: OntologyConflict[] }> {
  const scope = requireScope(opts.sourceIds);
  // Remote fence: only world-visible, non-diary values enter the conflict set,
  // so a private value never reaches a tenant via a disagreement surface.
  const fence = (opts.worldOnly ? WORLD_FENCE : "") + andMemberLineage("fact", "entity_facts.id");
  const r = await storage.engine().query<{ total: number; conflicts: OntologyConflict[] }>(
    `WITH cur AS (
        SELECT entity_slug, dimension, value, source_slug, COALESCE(source_slug, '${MANUAL}') AS said_by, confidence, id AS fact_id
        FROM entity_facts
        WHERE dimension IS NOT NULL AND forgotten_at IS NULL AND ${holdsOnSql("CURRENT_DATE")}
          AND (dim_status IS NULL OR dim_status = 'active')
          AND confidence >= $2 AND source_id = ANY($1::text[]) ${fence}
      ), several AS MATERIALIZED (
        SELECT * FROM (SELECT cur.*, min(value) OVER axis <> max(value) OVER axis AND min(said_by) OVER axis <> max(said_by) OVER axis AS differ
                         FROM cur WINDOW axis AS (PARTITION BY entity_slug, dimension)) w WHERE differ
      ), apart AS MATERIALIZED (
        SELECT * FROM several a WHERE EXISTS (SELECT 1 FROM several b
          WHERE b.entity_slug = a.entity_slug AND b.dimension = a.dimension AND b.value <> a.value AND b.said_by <> a.said_by
            AND NOT ${answeredSql("a.fact_id::text", "b.fact_id::text")})
      ), axes AS (
        SELECT entity_slug, dimension, bool_or(entity_slug LIKE 'life/diary/%' OR COALESCE(source_slug, '') LIKE 'life/diary/%') AS diary
        FROM apart GROUP BY entity_slug, dimension
      ), shown AS (
        SELECT entity_slug, dimension FROM axes WHERE $3::int IS NULL OR NOT diary ORDER BY entity_slug, dimension LIMIT $3::int
      )
      SELECT (SELECT count(*)::int FROM axes) AS total, COALESCE((SELECT json_agg(g ORDER BY g.entity_slug, g.dimension) FROM (
        SELECT entity_slug, dimension,
               json_agg(json_build_object(
                 'value', value, 'source_slug', source_slug,
                 'confidence', confidence, 'fact_id', fact_id) ORDER BY fact_id) AS values
        FROM apart JOIN shown USING (entity_slug, dimension)
        GROUP BY entity_slug, dimension) g), '[]'::json) AS conflicts`,
    [scope, opts.minConfidence ?? 0, named],
  );
  return r.rows[0]!;
}
