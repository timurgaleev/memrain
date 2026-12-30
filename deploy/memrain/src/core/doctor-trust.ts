/**
 * Doctor checks over the write gate, trust tiers and derived rows. All three
 * read the database only and change nothing.
 *
 *   - write-gate-holds-stranded: a held fact, take or timeline row waits for a
 *     page (by slug, one slug redirect in the hold's source followed) that is soft-deleted:
 *     the hold protects nothing a reader can reach, and `memrain write-gate rows`
 *     is where the owner releases or drops it. A hold for a page that never
 *     existed is counted, not warned (a fact may name an entity with no page).
 *   - trust-tiers: stored trust tiers per table, and the trust proposals that
 *     still wait for the owner; warns while one has waited longer than a week.
 *   - derived-unpriced-model: synthesis rows (atoms, concepts, takes, grades,
 *     contradictions, worth verdicts, calibration) written by a model the price
 *     table does not know, so their spend is booked as unknown (NULL).
 */
import type { Engine } from "./engine/interface.ts";
import type { OpsCheckResult } from "./doctor-ops.ts";
import { priceFor } from "./budget.ts";

export async function checkWriteGateHoldsStranded(engine: Engine): Promise<OpsCheckResult> {
  const { rows } = await engine.query<{ page_deleted: number; no_page: number; held: number; sample: string[] | null }>(
    `WITH held AS (
       SELECT h.id, h.kind, h.source_id, h.slug,
              COALESCE((SELECT a.canonical_slug FROM slug_aliases a
                         WHERE a.source_id = h.source_id AND a.alias_slug = h.slug LIMIT 1), h.slug) AS target
         FROM write_gate_row_holds h
        WHERE h.status = 'held' AND h.slug <> ''
     ), judged AS (
       -- pages.slug is the global key: a hold written in one source may wait for a page in another.
       SELECT held.*,
              EXISTS (SELECT 1 FROM pages p WHERE p.slug = held.target AND p.deleted_at IS NULL) AS live,
              EXISTS (SELECT 1 FROM pages p WHERE p.slug = held.target AND p.deleted_at IS NOT NULL) AS deleted
         FROM held
     )
     SELECT count(*) FILTER (WHERE NOT live AND deleted)::int AS page_deleted,
            count(*) FILTER (WHERE NOT live AND NOT deleted)::int AS no_page,
            count(*)::int AS held,
            (array_agg(id::text || ' ' || kind || ' ' || source_id || ':' || slug ORDER BY id) FILTER (WHERE NOT live AND deleted))[1:5] AS sample
       FROM judged`,
  );
  const r = rows[0] ?? { page_deleted: 0, no_page: 0, held: 0, sample: null };
  const noPage = r.no_page > 0 ? `; ${r.no_page} wait for a page that does not exist (informational)` : "";
  if (r.page_deleted === 0) {
    return { ok: true, status: "ok", detail: `${r.held} held row(s); none waits for a deleted page${noPage}` };
  }
  return {
    ok: true,
    status: "warn",
    detail: `${r.page_deleted} of ${r.held} held row(s) wait for a soft-deleted page, so they hold back nothing a reader can reach ` +
      `(e.g. ${(r.sample ?? []).join(", ")})${noPage}; review them with memrain write-gate rows, then release or drop each; nothing was changed`,
  };
}

const TRUST_TABLES = ["pages", "documents", "entity_facts", "synth_takes", "synth_atoms", "timeline_events"] as const;
const PROPOSAL_WAIT_DAYS = 7;

export async function checkTrustTiers(engine: Engine): Promise<OpsCheckResult> {
  const { rows } = await engine.query<{ tbl: string; tier: string; n: number }>(
    TRUST_TABLES.map((t) => `SELECT '${t}' AS tbl, COALESCE(trust_tier, 'unset') AS tier, count(*)::int AS n FROM ${t} GROUP BY 2`).join(" UNION ALL "),
  );
  // scope: operator-only doctor counts waiting proposals, never reads them
  const proposals = await engine.query<{ pending: number; stale: number }>(
    `SELECT count(*)::int AS pending,
            count(*) FILTER (WHERE created_at < now() - make_interval(days => $1))::int AS stale
       FROM trust_proposals WHERE status = 'pending'`,
    [PROPOSAL_WAIT_DAYS],
  );
  const byTable = new Map<string, string[]>();
  for (const r of rows) byTable.set(r.tbl, [...(byTable.get(r.tbl) ?? []), `${r.tier}=${r.n}`]);
  const tiers = TRUST_TABLES.map((t) => `${t}: ${(byTable.get(t) ?? ["empty"]).sort().join(" ")}`).join("; ");
  const p = proposals.rows[0] ?? { pending: 0, stale: 0 };
  const waiting = p.pending > 0 ? `; ${p.pending} trust proposal(s) wait for the owner` : "; no trust proposal waits";
  if (p.stale === 0) return { ok: true, status: "ok", detail: `${tiers}${waiting} (unset = the tier is derived from source and writer at read time)` };
  return {
    ok: true,
    status: "warn",
    detail: `${tiers}${waiting}, ${p.stale} for over ${PROPOSAL_WAIT_DAYS} days: a less trusted writer asked to replace or withdraw a more trusted fact ` +
      `and nothing changes until the owner decides (memrain trust accept|reject <id>, or To review in the admin panel)`,
  };
}

/** Model ids that mark a row no model wrote. */
const NOT_A_MODEL = new Set(["", "deterministic", "unknown", "holder", "manual", "legacy", "none", "heuristic"]);

const DERIVED_MODEL_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ["synth_atoms", "model_id"],
  ["synth_concepts", "model_id"],
  ["synth_takes", "model_id"],
  ["synth_take_grades", "model_id"],
  ["synth_take_grades", "grader_model"],
  ["synth_contradictions", "model_id"],
  ["synth_contradiction_verdicts", "model_id"],
  ["synth_worth_verdicts", "model_id"],
  ["synth_contradiction_runs", "model_id"],
  ["synth_calibration_profile", "model_id"],
];

export async function checkUnpricedDerivedModels(engine: Engine): Promise<OpsCheckResult> {
  const { rows } = await engine.query<{ tbl: string; model: string; n: number }>(
    DERIVED_MODEL_COLUMNS.map(([t, c]) => `SELECT '${t}' AS tbl, ${c} AS model, count(*)::int AS n FROM ${t} WHERE ${c} IS NOT NULL GROUP BY ${c}`).join(" UNION ALL "),
  );
  const unpriced = new Map<string, { rows: number; tables: Set<string> }>();
  for (const r of rows) {
    const id = r.model.trim().toLowerCase();
    // `ensemble:N` in grader_model counts the graders of an ensemble grade.
    if (NOT_A_MODEL.has(id) || id.startsWith("ensemble:") || priceFor(r.model) !== null) continue;
    const e = unpriced.get(r.model) ?? { rows: 0, tables: new Set<string>() };
    e.rows += r.n;
    e.tables.add(r.tbl);
    unpriced.set(r.model, e);
  }
  if (unpriced.size === 0) return { ok: true, status: "ok", detail: "every model that wrote derived rows has a price" };
  const list = [...unpriced].sort((a, b) => b[1].rows - a[1].rows)
    .map(([m, e]) => `${m} (${e.rows} row(s) in ${[...e.tables].sort().join(", ")})`).join("; ");
  return {
    ok: true,
    status: "warn",
    detail: `derived rows written by a model with no price, so the spend ledger booked their calls at an unknown (NULL) cost ` +
      `and a configured daily cap refuses that model's next calls: ${list}; add the model to MODEL_PRICING in core/budget.ts ` +
      `(or switch the phase back to a priced model); nothing was changed`,
  };
}
