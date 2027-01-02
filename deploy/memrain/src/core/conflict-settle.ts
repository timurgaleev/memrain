/**
 * Pairs of statements that disagree and whose dates answer the question: the night ends the older fact on the day the
 * newer one begins, so nobody is asked. Nothing is deleted and no text is changed; the decision is listed under
 * "Written overnight" with an Undo (kind `conflict_settled`, learning/learned.ts). No model is called.
 *
 * Decided only when all of this holds, everything else waits for a person (conflict-review.ts):
 *   the newer fact has a later start, both facts stand, and neither has an end somebody gave it;
 *   the newer fact is no less trusted than the older one;
 *   everybody who may read the older fact may read the newer one;
 *   it is clear that one follows the other: two values of one trait (job, role, place), or a figure whose newer statement
 *   says, where it gives the figure, that it changed, or a pair the comparison itself called outdated.
 */
import type { Engine } from "./engine/interface.ts";
import { CUE_TEXT_CHARS, TYPED_CHANGE_CUE } from "./fact-slots.ts";
import { statesChange } from "./fact-change-words.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { ONTOLOGY_CONFLICT_WRITER } from "./ontology-facts.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import { noMoreTrustedThan } from "./trust-proposals.ts";
import { TYPED_CONFLICT_WRITER } from "./typed-conflicts.ts";

/** Most pairs one run decides; the rest wait for the next. */
const SETTLE_CAP = 500;
/** Pairs read at a time: those that stay a person's are read again each night. */
const SETTLE_PAGE = 2000;

interface DatedPair { id: number; writer: string; resolution: string | null; older: number; newer: number; newer_fact: string; value: string | null; from: string; dimension: string | null }

const side = (k: "a" | "b") => `CASE WHEN c.${k}_ref ~ '^[0-9]{1,18}$' THEN c.${k}_ref::bigint END`;
/** The newer fact of settled pair `c`. Joined by one equality, so each pair costs one look-up however many facts there are. */
export const SETTLED_NEWER = `CASE WHEN c.a_ref = c.settled_fact::text THEN ${side("b")} ELSE ${side("a")} END`;
const stands = (f: string) => `${f}.forgotten_at IS NULL AND ${f}.superseded_by IS NULL AND NOT ${f}.consolidated AND ${f}.consolidated_into IS NULL
          AND (${f}.dim_status IS NULL OR ${f}.dim_status = 'active') AND ${f}.valid_until IS NULL AND isfinite(${f}.valid_from) AND ${factSourceEligibleSql(f)}`;

/** Waiting pairs of two facts where one begins later and is open to every reader of the other, the earliest first. */
const DATED_PAIRS = `SELECT c.id::int AS id, c.prompt_version AS writer, c.resolution_kind AS resolution, o.id::int AS older, n.id::int AS newer,
          n.fact AS newer_fact, n.claim_value::text AS value, n.valid_from::text AS "from", o.dimension
     FROM synth_contradictions c
     CROSS JOIN LATERAL (VALUES (${side("a")}, ${side("b")}), (${side("b")}, ${side("a")})) AS s(o, n)
     JOIN entity_facts o ON o.id = s.o
     JOIN entity_facts n ON n.id = s.n AND n.valid_from > o.valid_from AND n.source_id = o.source_id AND n.visibility = o.visibility
    WHERE c.reviewed_at IS NULL AND c.a_kind = 'fact' AND c.b_kind = 'fact' AND o.source_id = COALESCE(c.source_id, 'default')
      AND ${stands("o")} AND ${stands("n")}
      AND o.row_num IS NULL
      AND (NOT (${factRemoteEligibleSql("o")}) OR (${factRemoteEligibleSql("n")}))
      AND NOT EXISTS (SELECT 1 FROM derived_origins d WHERE d.row_kind = 'fact' AND d.row_id = n.id::text AND d.origin_source_id <> n.source_id
                         AND NOT EXISTS (SELECT 1 FROM derived_origins e WHERE e.row_kind = 'fact' AND e.row_id = o.id::text AND e.origin_source_id = d.origin_source_id))
      AND NOT EXISTS (SELECT 1 FROM access_rules r WHERE r.source_id = o.source_id)
      AND NOT EXISTS (SELECT 1 FROM meeting_participant_sources p WHERE p.source_id = o.source_id)`;

/** Where one statement ends and the next begins; the point and comma inside a number do not count. */
const CLAUSE_END = /[;!?\n]|[.,](?=\s|$)|\s(?:and|but|while|und|aber|sowie|и|а|но)\s/iu;
/** What follows is the reason or the time of the figure, not the figure itself. */
const REASON = /(?:^|\s)(?:because|since|after|when|once|as|weil|da|nachdem|seit|wenn|als|потому|после|когда|поскольку|из-за)\s/iu;
/** A number as written: 1200, 1,200.50, 1.200,50, 1 200. */
const NUMBER = /\d+(?:[.,'’ \u00A0\u202F]\d+)*/gu;

/** Whether a number written as `text` can be `value`, with either mark as the decimal one. */
function isValue(text: string, value: number): boolean {
  const plain = text.replace(/['’ \u00A0\u202F]/gu, "");
  return [plain.replace(/,/g, ""), plain.replace(/\./g, "").replace(",", ".")].some((n) => Number(n) === value);
}

/** Whether `fact` says that the figure `value` itself changed: the change word leads up to the figure ("raised to 120"), and is not about something else ("120 because we raised the seats"). */
function figureChanged(fact: string, value: string | null): boolean {
  if (value === null) return false;
  return fact.slice(0, CUE_TEXT_CHARS).split(CLAUSE_END).some((clause) => [...clause.matchAll(NUMBER)].some((n) => {
    const upTo = clause.slice(0, n.index + n[0].length);
    return isValue(n[0], Number(value)) && !REASON.test(upTo) && statesChange(upTo, TYPED_CHANGE_CUE, { dimension: "figure" });
  }));
}

function follows(p: DatedPair): boolean {
  if (p.writer === ONTOLOGY_CONFLICT_WRITER) return true;
  if (p.writer === TYPED_CONFLICT_WRITER) return figureChanged(p.newer_fact, p.value);
  return p.resolution === "supersede";
}

/** Decides the waiting pairs whose dates answer them, and takes back decisions whose newer fact was withdrawn since. Returns how many were decided. */
export async function settleByDate(engine: Engine): Promise<number> {
  await reopenWithdrawn(engine);
  const pairs: DatedPair[] = [];
  for (let last: DatedPair | undefined; pairs.length < SETTLE_CAP;) {
    // scope: operator-only the night's own pass; both facts are in the pair's own source
    const { rows } = await engine.query<DatedPair>(
      `${DATED_PAIRS} AND ($1::date IS NULL OR (n.valid_from, c.id) > ($1::date, $2::bigint)) ORDER BY n.valid_from, c.id LIMIT ${SETTLE_PAGE}`,
      [last?.from ?? null, last?.id ?? 0]);
    pairs.push(...rows.filter(follows));
    last = rows.at(-1);
    if (rows.length < SETTLE_PAGE) break;
  }
  let settled = 0;
  for (const p of pairs.slice(0, SETTLE_CAP)) {
    if (await deadlockSafeTransaction(engine, async (tx) => {
      // scope: upstream the two facts of a pair the night read, in its own source
      await tx.query(`SELECT id FROM entity_facts WHERE id IN ($1, $2) ORDER BY id FOR UPDATE`, [p.older, p.newer]);
      // Read again under the lock: a pair decided, a fact corrected or ended meanwhile is left alone.
      // scope: upstream one pair by id
      const now = (await tx.query<DatedPair>(`${DATED_PAIRS} AND c.id = $1 FOR UPDATE OF c`, [p.id])).rows[0];
      if (!now || now.older !== p.older || !follows(now) || (await noMoreTrustedThan(tx, [now.older], { factId: now.newer })).length === 0) return false;
      await tx.query(
        // scope: upstream the older fact of the pair, locked above
        `UPDATE entity_facts SET valid_until = $2::date, superseded_by = CASE WHEN dimension IS NULL THEN NULL ELSE $3::bigint END WHERE id = $1`,
        [now.older, now.from, now.newer]);
      await tx.query(
        // scope: upstream one pair by id, locked above
        `UPDATE synth_contradictions SET reviewed_at = now(), settled_fact = $2, settled_until = $3::date WHERE id = $1`, [now.id, now.older, now.from]);
      return true;
    })) settled++;
  }
  return settled;
}

/**
 * Takes one decision back: the older fact is open again, and the pair counts as answered, so it is neither decided nor
 * asked about again. Returns why nothing was changed, or null.
 */
export async function takeBackSettled(tx: Engine, pairId: number, sourceId: string, dryRun = false): Promise<string | null> {
  const pair = (await tx.query<{ fact: number; a_ref: string; b_ref: string; until: string }>(
    // scope: the item's own source
    `SELECT settled_fact AS fact, a_ref, b_ref, settled_until::text AS until FROM synth_contradictions
      WHERE id = $1 AND settled_fact IS NOT NULL AND COALESCE(source_id, 'default') = $2`, [pairId, sourceId])).rows[0];
  if (!pair) return "the decision was taken back already";
  const newer = Number(Number(pair.a_ref) === Number(pair.fact) ? pair.b_ref : pair.a_ref);
  // scope: upstream the older fact of the pair, in the item's own source
  const open = (await tx.query<{ said_again: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM entity_facts s WHERE f.dimension IS NOT NULL AND s.id <> f.id AND s.source_id = f.source_id AND s.entity_slug = f.entity_slug
                       AND s.dimension = f.dimension AND s.value_hash = f.value_hash AND s.source_slug IS NOT DISTINCT FROM f.source_slug
                       AND s.valid_until IS NULL AND s.forgotten_at IS NULL) AS said_again
       FROM entity_facts f WHERE f.id = $1 AND f.source_id = $2 AND f.forgotten_at IS NULL AND f.valid_until = $3::date FOR UPDATE OF f`,
    [pair.fact, sourceId, pair.until])).rows[0];
  if (!open) return "the older fact was changed or forgotten since";
  if (open.said_again) return "the older value was said again since, so it holds already";
  if (dryRun) return null;
  await tx.query(
    // scope: upstream the row just locked
    `UPDATE entity_facts SET valid_until = NULL, superseded_by = CASE WHEN superseded_by = $2 THEN NULL ELSE superseded_by END WHERE id = $1`, [pair.fact, newer]);
  // scope: upstream one pair by id
  await tx.query(`UPDATE synth_contradictions SET settled_fact = NULL, settled_until = NULL WHERE id = $1`, [pairId]);
  return null;
}

/** A fact ended by one that was wrong holds again. One replaced by a corrected statement stays ended. */
async function reopenWithdrawn(engine: Engine): Promise<void> {
  const { rows } = await engine.query<{ id: number; source_id: string }>(
    // scope: operator-only the night's own pass over its own decisions
    `SELECT c.id::int AS id, COALESCE(c.source_id, 'default') AS source_id FROM synth_contradictions c
      WHERE c.settled_fact IS NOT NULL AND NOT EXISTS (SELECT 1 FROM entity_facts n
        WHERE n.id = ${SETTLED_NEWER}
          AND (n.forgotten_at IS NULL OR n.forgotten_cause IN ('supersede', 'consolidate')))
      ORDER BY c.id LIMIT ${SETTLE_CAP}`);
  for (const r of rows) {
    await deadlockSafeTransaction(engine, async (tx) => {
      if ((await takeBackSettled(tx, r.id, r.source_id)) === null) return;
      // Nothing left to take back: the decision is not looked at again.
      // scope: upstream one pair by id
      await tx.query(`UPDATE synth_contradictions SET settled_fact = NULL, settled_until = NULL WHERE id = $1`, [r.id]);
    });
  }
}
