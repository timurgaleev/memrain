/**
 * A person's predictions, as the Predictions page lists them: what can be
 * answered now, what is not due yet, what has a result, and, apart from these,
 * what names no day by which it can be checked.
 *
 * A person sees here only what they may also answer: predictions in their
 * write scope (telegram/actions.ts actorFor).
 */
import { createHash } from "node:crypto";
import { escapeLike } from "../links.ts";
import type { Engine } from "../engine/interface.ts";
import { linkReaderOf, sourceLinks } from "../connectors/source-link.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { mirrorPageSlugSql } from "../model-read-opt-out.ts";
import type { Actor } from "../telegram/actions.ts";
import { getCalibrationProfile, getTakesRecord, type TakesRecord } from "./reads.ts";
import { parseStatedHorizon, takeHorizonSql, takeStateSql } from "./take-horizon.ts";
import { AUTO_RESOLVED_BY, countedTakeSql, currentTakeGradeSql, latestVerdictSql, takeOwnerFilterSql, takePageEligibleSql, takePageOpenSql, takeRevisionSql, takeUnansweredSql } from "./takes-owner.ts";
import type { TakeQuality } from "./takes-fence.ts";

export const PREDICTION_PAGE = 50;
/** Words of a search that count; more only make it slower. */
const MAX_WORDS = 8;

/** `answer`: the deadline has passed, or Memrain's own check has an opinion on one that never had a deadline. */
export const PREDICTION_STATES = ["answer", "open", "resolved", "undated"] as const;
export type PredictionState = (typeof PREDICTION_STATES)[number];

export interface Prediction {
  id: number;
  /** This prediction as it is shown: an answer given to an older one is refused. */
  revision: string;
  claim: string;
  /** Who said it: people/<name>, companies/<name>, `brain` for Memrain itself; null for what nobody named said. */
  holder: string | null;
  /** How sure they were, 0 to 1. */
  weight: number;
  since: string | null;
  /** The last day it can come true (YYYY-MM-DD). */
  until: string | null;
  quality: TakeQuality | null;
  resolved_at: string | null;
  /** Who recorded the result; null without one. */
  by: "you" | "memrain" | "other" | null;
  /** What Memrain's own check says while nobody has answered. */
  check: { verdict: TakeQuality; confidence: number; at: string } | null;
  page: string | null;
  title: string | null;
  /** The original mail, chat, event or document, when it lies in the person's own account. */
  source_url: string | null;
}
export interface PredictionPage { items: Prediction[]; next_cursor: string | null }

const DECIDED = "('correct', 'incorrect', 'partial')";
const DAY = takeHorizonSql("t.until_date");

function stateSql(state: PredictionState): string {
  if (state === "open" || state === "resolved") return takeStateSql("t", state);
  const judged = `COALESCE(${latestVerdictSql("t")} IN ${DECIDED}, false)`;
  return state === "undated" ? `(${takeStateSql("t", "undated")} AND NOT ${judged})`
    : `(${takeStateSql("t", "overdue")} OR (${takeStateSql("t", "undated")} AND ${judged}))`;
}

/** The key a page of `state` is ordered by: the day due, soonest first, or when it was answered or found, newest first. */
const ORDER: Record<PredictionState, { key: string; dir: "ASC" | "DESC" }> = {
  answer: { key: `COALESCE(to_char(${DAY}, 'YYYY-MM-DD'), '9999-12-31')`, dir: "ASC" },
  open: { key: `to_char(${DAY}, 'YYYY-MM-DD')`, dir: "ASC" },
  resolved: { key: `COALESCE(to_char(t.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '')`, dir: "DESC" },
  undated: { key: `to_char(t.generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`, dir: "DESC" },
};

/** `<key>_<id>` of the last row shown; null for anything else. */
export function parsePredictionCursor(raw: string): { key: string; id: number } | null {
  const m = /^([0-9T:.-]{0,26})_(\d{1,15})$/.exec(raw);
  return m ? { key: m[1]!, id: Number(m[2]) } : null;
}

/** The FROM and WHERE of `t`, the predictions the actor may see and answer. */
const mineSql = (actor: Actor, params: unknown[]): string =>
  `FROM synth_takes t WHERE ${countedTakeSql("t")}${takeOwnerFilterSql("t", params, { sourceIds: actor.writeScope, excludeDiary: actor.access.remote })}`;
const asActor = <T>(actor: Actor, fn: () => Promise<T>): Promise<T> => runWithIsolation(actor.access.isolation, actor.access.folder, fn);

type Row = {
  id: number; revision: string; claim_text: string; holder: string; weight: number; since_date: string | null; until: string | null;
  quality: TakeQuality | null; resolved_at: string | null; resolved_by: string | null; verdict: TakeQuality | null; confidence: number | null;
  checked_at: string | null; page: string | null; title: string | null; cursor: string;
};

/** One page of the actor's predictions in `state`, narrowed by words. */
export async function listPredictions(
  engine: Engine, actor: Actor, state: PredictionState, opts: { q?: string; cursor?: string | null; limit?: number } = {},
): Promise<PredictionPage> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? PREDICTION_PAGE), 1), 100);
  const params: unknown[] = [limit + 1];
  const { key, dir } = ORDER[state];
  return asActor(actor, async () => {
    let where = mineSql(actor, params) + ` AND ${stateSql(state)}`;
    for (const w of (opts.q ?? "").split(/\s+/).filter(Boolean).slice(0, MAX_WORDS)) where += ` AND t.claim_text ILIKE $${params.push(`%${escapeLike(w)}%`)}`;
    const after = opts.cursor ? parsePredictionCursor(opts.cursor) : null;
    if (after) where += ` AND (${key} COLLATE "C", t.id) ${dir === "ASC" ? ">" : "<"} ($${params.push(after.key)}::text COLLATE "C", $${params.push(after.id)}::bigint)`;
    const at = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
    const { rows } = await engine.query<Row>(
      // scope: upstream mineSql holds the list to the person's own sources, without the diary for a remote reader
      `WITH shown AS MATERIALIZED (
         SELECT t.id, ${key} AS sort_key ${where} ORDER BY ${key} COLLATE "C" ${dir}, t.id ${dir} LIMIT $1
       )
       SELECT t.id, ${takeRevisionSql("t")} AS revision, t.claim_text, t.holder, t.weight, t.since_date, to_char(${DAY}, 'YYYY-MM-DD') AS until,
              t.resolved_quality AS quality, ${at("t.resolved_at")} AS resolved_at, t.resolved_by,
              g.verdict, g.confidence, ${at("g.generated_at")} AS checked_at,
              p.slug AS page, COALESCE(NULLIF(btrim(p.title), ''), NULLIF(btrim(d.title), '')) AS title,
              shown.sort_key || '_' || t.id AS cursor
         FROM shown JOIN synth_takes t ON t.id = shown.id
         LEFT JOIN documents d ON t.row_num IS NULL AND d.id = t.source_ref
         LEFT JOIN pages p ON p.deleted_at IS NULL AND p.slug = CASE WHEN t.row_num IS NOT NULL THEN t.source_ref
                                 WHEN d.source_path ~ '^page(-truth)?://' THEN ${mirrorPageSlugSql("d")} END
         LEFT JOIN LATERAL (
           SELECT g.verdict, g.confidence, g.generated_at FROM synth_take_grades g
            WHERE g.take_id = t.id AND ${currentTakeGradeSql("g", "t")} ORDER BY g.generated_at DESC, g.id DESC LIMIT 1
         ) g ON t.resolved_quality IS NULL AND g.verdict IN ${DECIDED}
        ORDER BY shown.sort_key COLLATE "C" ${dir}, t.id ${dir}`, params);
    const page = rows.slice(0, limit);
    const reader = await linkReaderOf(engine, null);
    const links = await sourceLinks(engine, reader, page.flatMap((r) => r.page ?? [])).catch((e: unknown) => {
      // The predictions matter more than their links.
      console.error("[predictions] links to the originals left out:", e instanceof Error ? e.message : e);
      return new Map<string, { url: string }>();
    });
    return {
      items: page.map((r): Prediction => ({
        id: Number(r.id), revision: r.revision, claim: r.claim_text, holder: r.holder === "world" ? null : r.holder, weight: Number(r.weight), since: r.since_date, until: r.until,
        quality: r.quality, resolved_at: r.resolved_at,
        by: r.quality === null ? null : r.resolved_by === AUTO_RESOLVED_BY ? "memrain" : r.resolved_by === actor.recipient ? "you" : "other",
        check: r.verdict === null ? null : { verdict: r.verdict, confidence: Number(r.confidence), at: r.checked_at! },
        page: r.page, title: r.title, source_url: r.page === null ? null : links.get(r.page)?.url ?? null,
      })),
      next_cursor: rows.length > limit ? page[limit - 1]!.cursor : null,
    };
  });
}

export interface PredictionSummary {
  counts: Record<PredictionState, number>;
  record: TakesRecord;
  /** What the nightly review says about the results, with the day it did and, when there are results from several, the source it speaks of. */
  statements: string[];
  statements_at: string | null;
  statements_source: string | null;
  /** The last report of opinions that may no longer hold (synthesis/drift.ts). */
  outdated: { slug: string; at: string } | null;
}

export async function predictionSummary(engine: Engine, actor: Actor): Promise<PredictionSummary> {
  return asActor(actor, async () => {
    const params: unknown[] = [];
    const { rows } = await engine.query<Record<PredictionState, number>>(
      `SELECT ${PREDICTION_STATES.map((s) => `COUNT(*) FILTER (WHERE ${stateSql(s)})::int AS ${s}`).join(", ")} ${mineSql(actor, params)}`, params);
    const sources = actor.writeScope === undefined ? undefined : [...actor.writeScope];
    const record = await getTakesRecord(engine, { sourceIds: sources, excludeDiary: actor.access.remote });
    const profile = await getCalibrationProfile(engine, sources);
    // Said of results that were taken back or changed since, it waits for the next review.
    const now = record.sources.find((s) => s.name === profile?.source_id);
    const stands = profile !== null && now !== undefined && now.right >= profile.correct && now.wrong >= profile.incorrect && now.partly >= profile.partial;
    const statements = stands && Array.isArray(profile.pattern_statements) ? profile.pattern_statements.filter((s): s is string => typeof s === "string") : [];
    const report = (await engine.query<{ slug: string; at: string }>(
      `SELECT p.slug, to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at FROM pages p
        WHERE p.type = 'drift-report' AND ($1::text[] IS NULL OR p.source_id = ANY($1)) AND ${takePageEligibleSql("p")}${takePageOpenSql("p", actor.access.remote)}
        ORDER BY p.created_at DESC, p.slug DESC LIMIT 1`, [sources ?? null])).rows[0] ?? null;
    return {
      counts: rows[0]!, record, outdated: report, statements,
      statements_at: statements.length > 0 ? profile!.generated_at : null,
      statements_source: statements.length > 0 && record.sources.length > 1 ? profile!.source_id : null,
    };
  });
}

export interface OwnPrediction {
  take_key: string; claim: string; revision: string;
  /** The page it stands on as it was at the same moment, and its row there; null for one found in a document. */
  page: { slug: string; row: number; source: string; body: string; version: number } | null;
}

/** One prediction the actor may answer; null for any other, and for one that does not exist. */
export async function ownPrediction(engine: Engine, actor: Actor, id: number): Promise<OwnPrediction | null> {
  return asActor(actor, async () => {
    const params: unknown[] = [];
    const { rows } = await engine.query<{
      take_key: string; claim_text: string; revision: string; row_num: number | null; source_ref: string;
      source_id: string | null; markdown_body: string | null; version_n: number | null;
    }>(
      // scope: upstream mineSql holds it to the person's own sources; the page is the one it stands on
      `WITH mine AS MATERIALIZED (
         SELECT t.take_key, t.claim_text, ${takeRevisionSql("t")} AS revision, t.row_num, t.source_ref ${mineSql(actor, params)} AND t.id = $${params.push(id)}
       )
       SELECT mine.*, p.source_id, p.markdown_body, (SELECT MAX(v.version_n) FROM page_versions v WHERE v.slug = p.slug)::int AS version_n
         FROM mine LEFT JOIN pages p ON mine.row_num IS NOT NULL AND p.slug = mine.source_ref AND p.deleted_at IS NULL`, params);
    const r = rows[0];
    if (r === undefined) return null;
    return {
      take_key: r.take_key, claim: r.claim_text, revision: r.revision,
      page: r.row_num === null ? null : { slug: r.source_ref, row: r.row_num, source: r.source_id ?? "default", body: r.markdown_body ?? "", version: r.version_n ?? 0 },
    };
  });
}

const SCAN_BATCH = 1000;
const EXAMPLES = 3;
export interface FoundDates { found: number; examples: Array<{ claim: string; until: string }>; /** Names exactly what was found. */ plan: string; saved?: number }

/**
 * Reads the day each of the actor's predictions names in its own words, for
 * those without one. No model is asked. Without `plan` it only says what it
 * found; with the one it gave, it saves that and nothing else. Null when
 * something changed meanwhile, and then nothing is saved.
 */
export async function findDeadlines(engine: Engine, actor: Actor, plan?: string): Promise<FoundDates | null> {
  return asActor(actor, async () => {
    const dated: Array<{ id: number; claim: string; since: string | null; until: string }> = [];
    for (let after = 0; ;) {
      const params: unknown[] = [];
      const { rows } = await engine.query<{ id: number; claim_text: string; since_date: string | null }>(
        `SELECT t.id, t.claim_text, t.since_date ${mineSql(actor, params)} AND ${takeUnansweredSql("t")} AND NULLIF(btrim(t.until_date), '') IS NULL
            AND t.claim_text ~* '\\m(by|before|within)\\M' AND t.id > $${params.push(after)} ORDER BY t.id LIMIT ${SCAN_BATCH}`, params);
      for (const r of rows) {
        const until = parseStatedHorizon(r.claim_text, r.since_date);
        if (until !== null) dated.push({ id: Number(r.id), claim: r.claim_text, since: r.since_date, until });
      }
      if (rows.length < SCAN_BATCH) break;
      after = Number(rows.at(-1)!.id);
    }
    const found: FoundDates = {
      found: dated.length, examples: dated.slice(0, EXAMPLES).map(({ claim, until }) => ({ claim, until })),
      plan: createHash("sha256").update(JSON.stringify(dated.map((d) => [d.id, d.claim, d.since, d.until]))).digest("hex"),
    };
    if (plan === undefined) return found;
    if (plan !== found.plan) return null;
    const saved = await engine.transaction(async (tx) => {
      const { rows } = await tx.query(
        `UPDATE synth_takes t SET until_date = f.until FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[]) AS f(id, claim, since, until)
          WHERE t.id = f.id AND t.claim_text = f.claim AND t.since_date IS NOT DISTINCT FROM f.since AND NULLIF(btrim(t.until_date), '') IS NULL
            AND ${countedTakeSql("t")} AND ${takeUnansweredSql("t")} RETURNING t.id`,
        [dated.map((d) => d.id), dated.map((d) => d.claim), dated.map((d) => d.since), dated.map((d) => d.until)]);
      if (rows.length !== dated.length) throw new PlanChanged();
      return rows.length;
    }).catch((e: unknown) => {
      if (e instanceof PlanChanged) return null;
      throw e;
    });
    return saved === null ? null : { ...found, saved };
  });
}
/** Takes back every date of a save that did not fit all of them. */
class PlanChanged extends Error {}
