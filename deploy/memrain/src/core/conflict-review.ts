/**
 * Statements that disagree, waiting for a person: one list, whoever found the pair. The night's arithmetic
 * (`recordTypedConflicts` in typed-conflicts.ts) and the paid comparison (synthesis/contradictions.ts) both write
 * synth_contradictions, a pair with two sides, each named by kind and reference. A pair is asked about once: it leaves
 * the list when a side is withdrawn or corrected, or when somebody says both are right (`reviewed_at`).
 *
 * A pair is shown only to who holds its source, with both sides open to them under the isolation the caller runs in.
 */
import type { Engine } from "./engine/interface.ts";
import { holdsOnSql } from "./fact-validity.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { andFolderSlug } from "./folder-access.ts";
import { andMemberLineage } from "./member-isolation.ts";
import { mirrorPageSlugSql } from "./model-read-opt-out.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { takeOwnerSourceSql } from "./synthesis/takes-owner.ts";

type Queryable = Pick<Engine, "query">;

/** Whose list it is: the sources they hold, as these or as all but these. */
export interface ConflictReader {
  held: { only: string[] } | { except: string[] };
  owner: boolean;
}

export interface ConflictSide {
  kind: "fact" | "take" | "page";
  /** A fact's id, a take's key or a page's slug. */
  ref: string;
  text: string;
  /** What the statement is about. */
  about: string | null;
  /** The page it was read from. */
  page: string | null;
  /** The day it holds from, or was written. */
  from: string | null;
}

export interface ConflictToReview {
  id: number;
  source_id: string;
  /** What they disagree on: "value", "timing". */
  axis: string;
  created_at: string;
  a: ConflictSide;
  b: ConflictSide;
}

/** A pair's rows under `x`, with the names the review queue sorts by. */
// scope: upstream every use adds conflictWaitsSql, which holds the reader's sources
export const CONFLICT_ROWS = `(SELECT c.*, c.generated_at AS created_at, c.reviewed_at AS decided_at FROM synth_contradictions c) x`;

const SOURCE = "COALESCE(x.source_id, 'default')";

/** Side `k` of pair `x` still stands and is open to the reader, in the pair's own source. */
function standing(k: "a" | "b", owner: boolean): string {
  const ref = `x.${k}_ref`;
  const remote = owner ? "" : ` AND ${factRemoteEligibleSql("f")}`;
  // scope: upstream every row below is in the pair's own source, which the reader holds
  return `CASE x.${k}_kind
    WHEN 'take' THEN EXISTS (SELECT 1 FROM synth_takes t WHERE t.take_key = ${ref} AND ${takeOwnerSourceSql("t")} = ${SOURCE}
      AND t.active AND t.status <> 'rejected' AND t.superseded_by IS NULL AND t.resolved_at IS NULL${andMemberLineage("take", "t.id")})
    WHEN 'page' THEN EXISTS (SELECT 1 FROM pages p WHERE p.slug = ${ref} AND p.source_id = ${SOURCE} AND p.deleted_at IS NULL${andFolderSlug("p.source_id", "p.slug")}${andMemberLineage("page", "p.slug")})
    ELSE EXISTS (SELECT 1 FROM entity_facts f WHERE f.id = CASE WHEN ${ref} ~ '^[0-9]{1,18}$' THEN ${ref}::bigint END AND f.source_id = ${SOURCE}
      AND f.forgotten_at IS NULL AND (CASE WHEN f.dimension IS NULL THEN f.superseded_by IS NULL ELSE ${holdsOnSql("CURRENT_DATE", "f")} END) AND NOT f.consolidated AND ${factSourceEligibleSql("f")}${remote}${andMemberLineage("fact", "f.id")})
  END`;
}

/** Pair `x` still waits and is this reader's; its values are pushed to `params`. */
export function conflictWaitsSql(reader: ConflictReader, params: unknown[]): string {
  const n = params.push("only" in reader.held ? reader.held.only : reader.held.except);
  return `x.reviewed_at IS NULL AND ${SOURCE} ${"only" in reader.held ? "= ANY" : "<> ALL"}($${n}::text[]) AND ${standing("a", reader.owner)} AND ${standing("b", reader.owner)}`;
}

/** The waiting pairs, newest first; with `ids`, those of them. */
export async function conflictsToReview(q: Queryable, reader: ConflictReader, opts: { limit: number; ids?: readonly number[] }): Promise<ConflictToReview[]> {
  const params: unknown[] = [];
  const waits = conflictWaitsSql(reader, params);
  const only = opts.ids === undefined ? "" : ` AND x.id = ANY($${params.push([...opts.ids])}::bigint[])`;
  const side = (k: "a" | "b") => `jsonb_build_object('kind', x.${k}_kind, 'ref', x.${k}_ref, 'text', x.${k}_text,
      'about', COALESCE(f${k}.entity_slug, t${k}.page, CASE WHEN x.${k}_kind = 'page' THEN x.${k}_ref END), 'page', COALESCE(f${k}.source_markdown_slug, f${k}.source_slug, t${k}.page),
      'from', COALESCE(COALESCE(f${k}.valid_from, f${k}.written_at::date)::text, t${k}.since)) AS ${k}`;
  // scope: upstream joins only the two sides of a pair conflictWaitsSql let through
  const join = (k: "a" | "b") => `LEFT JOIN entity_facts f${k} ON x.${k}_kind = 'fact' AND f${k}.id = CASE WHEN x.${k}_ref ~ '^[0-9]{1,18}$' THEN x.${k}_ref::bigint END
       LEFT JOIN LATERAL (SELECT COALESCE(t.since_date, t.generated_at::date::text) AS since,
                                 CASE WHEN t.row_num IS NOT NULL THEN t.source_ref WHEN d.source_path ~ '^page(-truth)?://' THEN ${mirrorPageSlugSql("d")} END AS page
                            FROM synth_takes t LEFT JOIN documents d ON t.row_num IS NULL AND d.id = t.source_ref
                           WHERE x.${k}_kind = 'take' AND t.take_key = x.${k}_ref LIMIT 1) t${k} ON TRUE`;
  // scope: upstream conflictWaitsSql keeps only pairs of sources the reader holds, both sides open to them
  const { rows } = await q.query<ConflictToReview & { id: number | string }>(
    `SELECT x.id, ${SOURCE} AS source_id, x.axis, x.created_at::text AS created_at, ${side("a")}, ${side("b")}
       FROM ${CONFLICT_ROWS} ${join("a")} ${join("b")}
      WHERE ${waits}${only} ORDER BY x.created_at DESC, x.id DESC LIMIT $${params.push(opts.limit)}`, params);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

export async function countConflicts(q: Queryable, reader: ConflictReader): Promise<number> {
  const params: unknown[] = [];
  // scope: upstream conflictWaitsSql keeps only pairs of sources the reader holds
  return Number((await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${CONFLICT_ROWS} WHERE ${conflictWaitsSql(reader, params)}`, params)).rows[0]?.n ?? 0);
}

/** "Both are right": nothing is changed and the pair is not asked about again. False when it does not wait for this reader. */
export async function markBothRight(q: Queryable, reader: ConflictReader, id: number): Promise<boolean> {
  const params: unknown[] = [id];
  // scope: upstream one pair by id, kept only when it waits for this reader
  return (await q.query(
    `UPDATE synth_contradictions SET reviewed_at = now() WHERE reviewed_at IS NULL
        AND id = (SELECT x.id FROM ${CONFLICT_ROWS} WHERE x.id = $1 AND ${conflictWaitsSql(reader, params)}) RETURNING id`, params)).rows.length > 0;
}
