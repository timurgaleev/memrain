/**
 * "What the brain learned": one note, built from what the background runs
 * already wrote, of things the owner may keep or undo by id. Kinds:
 *
 *   fact_added            a fact an extractor saved (written_by facts-extract,
 *                         facts-consolidate or connector-facts:*)
 *   conflict_found        a pair of claims the contradiction probe flagged
 *   take_proposed         a take the cycle proposed (queued, no fence row)
 *   page_filled           a page version the enrichment pass wrote
 *   duplicate_to_confirm  people or company pages that look like one entity,
 *                         at least one of them created in the window
 *
 * The note reads the window (default the last 24 hours), records a pointer
 * per target in learned_items (migration 233) so each item keeps a stable id,
 * and returns the pending ones joined to their live targets. Keep marks an
 * item (a proposed take is accepted); undo goes through the path that owns
 * the change, supplied by dispatch: a fact is withdrawn, a take rejected, a
 * filled page reverted to the version before it (refused when the page was
 * edited since), the newer fact of a conflicting pair withdrawn, a duplicate
 * pair recorded as different entities. No model is called; it reads outputs
 * that were already paid for. The owner's morning digest counts the same
 * items in one line (core/digest/content.ts).
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";
import { findDuplicateGroups, readRejections, scanEntityPages } from "../entity-duplicates.ts";
import { andMemberLineage } from "../member-isolation.ts";
import { takeOwnerFilterSql, takeOwnerSourceSql } from "../synthesis/takes-owner.ts";

export const LEARNED_KINDS = ["fact_added", "conflict_found", "take_proposed", "page_filled", "duplicate_to_confirm"] as const;
export type LearnedKind = typeof LEARNED_KINDS[number];
/** Things the brain changed: kept or undone. */
export const CHANGE_KINDS: readonly LearnedKind[] = ["fact_added", "take_proposed", "page_filled"];
export const LEARNED_DEFAULT_LIMIT = 15;
export const LEARNED_MAX_LIMIT = 100;
const DEFAULT_WINDOW_MS = 24 * 3600_000;
const MAX_WINDOW_MS = 30 * 24 * 3600_000;
/** Most targets of one kind recorded per read; the rest wait for the next read. */
export const LEARNED_KIND_CAP = 200;
/** written_by values of the automatic fact writers. */
const EXTRACTOR_WRITERS_SQL = `(f.written_by IN ('facts-extract', 'facts-consolidate') OR f.written_by LIKE 'connector-facts:%')`;

export interface LearnedItem {
  id: number;
  kind: LearnedKind;
  source_id: string;
  happened_at: string;
  subject: string | null;
  summary: string;
  target: Record<string, unknown>;
}

interface ItemRow {
  id: number;
  kind: LearnedKind;
  source_id: string;
  target_key: string;
  subject_slug: string | null;
  detail: Record<string, unknown> | null;
  happened_at: string;
  state: string;
}

export function parseSince(raw: unknown, now = Date.now()): Date {
  if (raw === undefined || raw === null) return new Date(now - DEFAULT_WINDOW_MS);
  const t = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(t)) throw new OperationError("invalid_params", `learned: \`since\` must be an ISO date or timestamp, got ${JSON.stringify(raw).slice(0, 60)}`, "Pass e.g. 2026-12-17, or omit it for the last 24 hours.");
  if (now - t > MAX_WINDOW_MS) throw new OperationError("invalid_params", "learned: `since` reaches back more than 30 days", "Pass a date within the last 30 days.");
  return new Date(t);
}

const clip = (s: string | null | undefined, n = 300) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Targets of `kind` not yet recorded, so a later read reaches older ones once the newest are on file. */
const unrecorded = (kind: LearnedKind, src: string, key: string) =>
  `NOT EXISTS (SELECT 1 FROM learned_items r WHERE r.kind = '${kind}' AND r.source_id = ${src} AND r.target_key = ${key})`;

/** Records a pointer for every target the window holds (idempotent), up to LEARNED_KIND_CAP new ones per kind. */
export async function deriveLearned(engine: Engine, since: Date, sourceIds: string[] | undefined, kinds: readonly LearnedKind[] = LEARNED_KINDS): Promise<void> {
  const insert = `INSERT INTO learned_items (source_id, kind, target_key, subject_slug, detail, happened_at)`;
  const tail = `ON CONFLICT (kind, source_id, target_key) DO NOTHING`;
  if (kinds.includes("fact_added")) {
    const params: unknown[] = [since];
    await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT f.source_id, 'fact_added', f.id::text, f.entity_slug, NULL, f.written_at
         FROM entity_facts f
        WHERE f.written_at >= $1 AND f.forgotten_at IS NULL AND ${EXTRACTOR_WRITERS_SQL}${andSourceScope("f.source_id", sourceIds, params)}
          AND ${unrecorded("fact_added", "f.source_id", "f.id::text")}
        ORDER BY f.written_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    );
  }
  if (kinds.includes("conflict_found")) {
    const params: unknown[] = [since];
    // A finding with no source (written before findings were scoped) is read by the unscoped operator only.
    const src = sourceIds === undefined ? "COALESCE(c.source_id, 'default')" : "c.source_id";
    await engine.query(
      // scope: the reader's sources via andSourceScope; unscoped findings only for the unscoped operator
      `${insert}
       SELECT ${src}, 'conflict_found', c.id::text, NULL, NULL, c.generated_at
         FROM synth_contradictions c
        WHERE c.generated_at >= $1 AND EXISTS (SELECT 1 FROM sources s WHERE s.id = ${src})${andSourceScope("c.source_id", sourceIds, params)}
          AND ${unrecorded("conflict_found", src, "c.id::text")}
        ORDER BY c.generated_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    );
  }
  if (kinds.includes("take_proposed")) {
    const params: unknown[] = [since];
    const owner = takeOwnerSourceSql("t");
    await engine.query(
      // scope: the reader's sources via takeOwnerFilterSql on the take's owning source
      `${insert}
       SELECT ${owner}, 'take_proposed', t.take_key, NULL, NULL, t.generated_at
         FROM synth_takes t
        WHERE t.generated_at >= $1 AND t.status = 'queued' AND t.row_num IS NULL AND ${owner} IS NOT NULL${takeOwnerFilterSql("t", params, { sourceIds })}
          AND ${unrecorded("take_proposed", owner, "t.take_key")}
        ORDER BY t.generated_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    );
  }
  if (kinds.includes("page_filled")) {
    const params: unknown[] = [since];
    await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT v.source_id, 'page_filled', v.slug || '#' || v.version_n, v.slug, jsonb_build_object('version', v.version_n), v.written_at
         FROM page_versions v
        WHERE v.written_at >= $1 AND v.written_by = 'enrichment'${andSourceScope("v.source_id", sourceIds, params)}
          AND ${unrecorded("page_filled", "v.source_id", "v.slug || '#' || v.version_n")}
        ORDER BY v.written_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    );
  }
  if (kinds.includes("duplicate_to_confirm")) await deriveDuplicates(engine, since, sourceIds);
}

async function deriveDuplicates(engine: Engine, since: Date, sourceIds: string[] | undefined): Promise<void> {
  const params: unknown[] = [since];
  const fresh = await engine.query<{ source_id: string; slug: string }>(
    // scope: the reader's sources via andSourceScope
    `SELECT p.source_id, p.slug FROM pages p
      WHERE p.created_at >= $1 AND p.deleted_at IS NULL AND lower(btrim(p.type)) IN ('person', 'company', 'organization')${andSourceScope("p.source_id", sourceIds, params)}
      LIMIT ${LEARNED_KIND_CAP}`,
    params,
  );
  if (fresh.rows.length === 0) return;
  const recent = new Set(fresh.rows.map((r) => `${r.source_id}\n${r.slug}`));
  const touched = [...new Set(fresh.rows.map((r) => r.source_id))];
  const scan = await scanEntityPages(engine, { sourceIds: touched });
  const groups = findDuplicateGroups(scan, await readRejections(engine, touched)).groups
    .filter((g) => g.class !== "conflict" && g.members.some((m) => recent.has(`${g.source_id}\n${m}`)))
    .slice(0, LEARNED_KIND_CAP);
  for (const g of groups) {
    await engine.query(
      // scope: one group the scan found in a source the reader holds
      `INSERT INTO learned_items (source_id, kind, target_key, subject_slug, detail, happened_at)
       VALUES ($1, 'duplicate_to_confirm', $2, $3, $4::text::jsonb, now())
       ON CONFLICT (kind, source_id, target_key) DO NOTHING`,
      [g.source_id, g.id, g.members[0] ?? null, JSON.stringify({ members: g.members, class: g.class })],
    );
  }
}

/** A side of contradiction `c` that still stands: a page, or a fact nobody withdrew or a take, open to the reader and in the finding's source when it has one. */
const liveSide = (k: "a" | "b") => `(c.${k}_kind <> 'fact' OR EXISTS (
  SELECT 1 FROM entity_facts f WHERE f.id = CASE WHEN c.${k}_ref ~ '^[0-9]{1,18}$' THEN c.${k}_ref::bigint END
     AND f.source_id = COALESCE(c.source_id, f.source_id) AND f.forgotten_at IS NULL${andMemberLineage("fact", "f.id")}))
  AND (c.${k}_kind <> 'take' OR EXISTS (
  SELECT 1 FROM (SELECT t.id, ${takeOwnerSourceSql("t")} AS owner FROM synth_takes t WHERE t.take_key = c.${k}_ref) t
   WHERE t.owner = COALESCE(c.source_id, t.owner)${andMemberLineage("take", "t.id")}))`;

const ITEM_COLUMNS = `li.id::int AS id, li.kind, li.source_id, li.target_key, li.subject_slug, li.detail, li.happened_at::text AS happened_at, li.state`;

/** The pending items of the window whose target is still live: questions first (they ask the owner something), then changes, newest first within each. */
export async function readLearned(
  engine: Engine,
  opts: { since: Date; sourceIds: string[] | undefined; limit: number; kinds?: readonly LearnedKind[] },
): Promise<{ items: LearnedItem[]; counts: Record<string, number>; truncated: boolean; since: string }> {
  const params: unknown[] = [opts.since, opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : [...LEARNED_KINDS]];
  const rows = (await engine.query<ItemRow & { summary: string | null; target: Record<string, unknown> | null }>(
    // scope: the reader's sources via andSourceScope; each target joined live
    `SELECT ${ITEM_COLUMNS},
            CASE li.kind
              WHEN 'fact_added' THEN (SELECT f.fact FROM entity_facts f WHERE f.id = li.target_key::bigint AND f.source_id = li.source_id AND f.forgotten_at IS NULL${andMemberLineage("fact", "f.id")})
              WHEN 'take_proposed' THEN (SELECT t.claim_text FROM synth_takes t WHERE t.take_key = li.target_key AND t.status = 'queued'
                                          AND ${takeOwnerSourceSql("t")} = li.source_id${andMemberLineage("take", "t.id")})
              WHEN 'conflict_found' THEN (SELECT c.a_text || ' | vs | ' || c.b_text FROM synth_contradictions c
                                           WHERE c.id = li.target_key::bigint AND ${liveSide("a")} AND ${liveSide("b")})
              WHEN 'page_filled' THEN (SELECT COALESCE(NULLIF(v.change_reason, ''), 'filled in by the enrichment pass') FROM page_versions v
                                        JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND p.deleted_at IS NULL
                                       WHERE v.slug = li.subject_slug AND v.source_id = li.source_id AND v.version_n = (li.detail->>'version')::int)
              WHEN 'duplicate_to_confirm' THEN 'may be the same: ' || (SELECT string_agg(m, ', ') FROM jsonb_array_elements_text(li.detail->'members') m)
            END AS summary,
            CASE li.kind
              WHEN 'conflict_found' THEN (SELECT jsonb_build_object('a_kind', c.a_kind, 'a_ref', c.a_ref, 'b_kind', c.b_kind, 'b_ref', c.b_ref, 'severity', c.severity)
                                            FROM synth_contradictions c WHERE c.id = li.target_key::bigint)
              ELSE NULL
            END AS target
       FROM learned_items li
      WHERE li.state = 'pending' AND li.happened_at >= $1 AND li.kind = ANY($2::text[])${andSourceScope("li.source_id", opts.sourceIds, params)}
      ORDER BY (li.kind IN ('${CHANGE_KINDS.join("', '")}')), li.happened_at DESC, li.id DESC
      LIMIT ${LEARNED_MAX_LIMIT * 5}`,
    params,
  )).rows.filter((r) => r.summary !== null);
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.kind] = (counts[r.kind] ?? 0) + 1;
  const items = rows.slice(0, opts.limit).map((r): LearnedItem => ({
    id: r.id,
    kind: r.kind,
    source_id: r.source_id,
    happened_at: r.happened_at,
    subject: r.subject_slug,
    summary: clip(r.summary),
    target: targetOf(r, r.target),
  }));
  return { items, counts, truncated: rows.length > items.length, since: opts.since.toISOString() };
}

function targetOf(r: ItemRow, extra: Record<string, unknown> | null): Record<string, unknown> {
  switch (r.kind) {
    case "fact_added": return { fact_id: Number(r.target_key), entity: r.subject_slug };
    case "take_proposed": return { take_key: r.target_key };
    case "page_filled": return { slug: r.subject_slug, version: Number(r.detail?.["version"]) };
    case "conflict_found": return { contradiction_id: Number(r.target_key), ...(extra ?? {}) };
    case "duplicate_to_confirm": return { group: r.target_key, members: r.detail?.["members"] ?? [] };
  }
}

/** The owning paths keep/undo call, supplied by dispatch with the owner's authority. */
export interface LearnedSteps {
  withdrawFact(factId: number, sourceId: string, reason: string): Promise<string | null>;
  setTake(takeKey: string, status: "accepted" | "rejected", sourceId: string): Promise<string | null>;
  revertFilledPage(slug: string, sourceId: string, filledVersion: number, reason: string, dryRun: boolean): Promise<string | null>;
  rejectDuplicate(sourceId: string, members: string[]): Promise<string | null>;
}

export type LearnedAction = "keep" | "undo";

export interface DecisionResult { id: number; kind?: LearnedKind; outcome: string; detail?: string }

/**
 * True when `row` is marked decided but what the decision does never happened:
 * the process stopped between the mark and the owning path. The same decision
 * made again then finishes it.
 */
async function decisionUnfinished(engine: Engine, row: ItemRow, action: LearnedAction): Promise<boolean> {
  if (row.state !== (action === "keep" ? "kept" : "undone")) return false;
  const queued = `SELECT EXISTS (SELECT 1 FROM synth_takes t WHERE t.take_key = $1 AND t.status = 'queued' AND ${takeOwnerSourceSql("t")} = $2) AS open`;
  const sql = action === "keep" ? (row.kind === "take_proposed" ? queued : null)
    : row.kind === "take_proposed" ? queued
    : row.kind === "fact_added" ? `SELECT EXISTS (SELECT 1 FROM entity_facts WHERE id::text = $1 AND source_id = $2 AND forgotten_at IS NULL) AS open`
    : row.kind === "page_filled" ? `SELECT (SELECT max(v.version_n) FROM page_versions v WHERE v.slug || '#' || $3::text = $1 AND v.source_id = $2)::text = $3::text AS open`
    : row.kind === "conflict_found" ? `SELECT count(*) = 2 AS open FROM synth_contradictions c JOIN entity_facts f ON f.id::text IN (c.a_ref, c.b_ref)
        WHERE c.id::text = $1 AND c.a_kind = 'fact' AND c.b_kind = 'fact' AND f.source_id = $2 AND f.forgotten_at IS NULL`
    : null;
  if (sql === null) return false;
  const params = [row.target_key, row.source_id, ...(row.kind === "page_filled" ? [String(row.detail?.["version"])] : [])];
  // scope: one item already resolved in the reader's sources, its target in the item's own source
  return (await engine.query<{ open: boolean | null }>(sql, params)).rows[0]?.open === true;
}

/** Keep or undo items by id. Each result says what happened; nothing is decided twice. */
export async function decideLearned(
  engine: Engine,
  opts: { ids: number[]; action: LearnedAction; sourceIds: string[] | undefined; decidedBy: string; reason: string | null; dryRun: boolean },
  steps: LearnedSteps,
): Promise<DecisionResult[]> {
  const params: unknown[] = [opts.ids];
  const rows = (await engine.query<ItemRow>(
    // scope: the reader's sources via andSourceScope
    `SELECT ${ITEM_COLUMNS} FROM learned_items li WHERE li.id = ANY($1::bigint[])${andSourceScope("li.source_id", opts.sourceIds, params)}`,
    params,
  )).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: DecisionResult[] = [];
  for (const id of opts.ids) {
    const row = byId.get(id);
    if (!row) { out.push({ id, outcome: "not_found" }); continue; }
    const resumed = row.state !== "pending" && await decisionUnfinished(engine, row, opts.action);
    if (row.state !== "pending" && !resumed) { out.push({ id, kind: row.kind, outcome: `already_${row.state}` }); continue; }
    const reason = (opts.reason ?? `undone from the learned note`).slice(0, 200);
    let error: string | null = null;
    let state: "kept" | "undone" | "answered" = opts.action === "keep" ? (CHANGE_KINDS.includes(row.kind) ? "kept" : "answered") : "undone";
    let detail: string | undefined;
    // Claimed before the side effect, so a concurrent keep and undo never both act.
    let claimed: string | null = null;
    if (!opts.dryRun) {
      const finalState = opts.action === "undo" && row.kind === "duplicate_to_confirm" ? "answered" : state;
      const c = await engine.query(
        // scope: the item row by primary key, already resolved in the reader's sources
        `UPDATE learned_items SET state = $2, decided_at = now(), decided_by = $3, note = $4 WHERE id = $1 AND state = $5 RETURNING id`,
        [id, finalState, opts.decidedBy, opts.reason ? opts.reason.slice(0, 500) : null, row.state],
      );
      if (c.rows.length === 0) { out.push({ id, kind: row.kind, outcome: "already_decided" }); continue; }
      claimed = finalState;
    }
    try {
      if (opts.action === "keep") {
        if (row.kind === "take_proposed" && !opts.dryRun) error = await steps.setTake(row.target_key, "accepted", row.source_id);
      } else {
        switch (row.kind) {
          case "fact_added":
            if (!opts.dryRun) error = await steps.withdrawFact(Number(row.target_key), row.source_id, reason);
            detail = "the fact is withdrawn; its history stays";
            break;
          case "take_proposed":
            if (!opts.dryRun) error = await steps.setTake(row.target_key, "rejected", row.source_id);
            detail = "the take is rejected";
            break;
          case "page_filled":
            error = await steps.revertFilledPage(row.subject_slug!, row.source_id, Number(row.detail?.["version"]), reason, opts.dryRun);
            detail = "the page goes back to the version before it was filled";
            break;
          case "conflict_found": {
            const c = (await engine.query<{ a_kind: string; a_ref: string; b_kind: string; b_ref: string }>(
              // scope: operator-only (learned is owner-only): the contradiction row an item already resolved in the reader's sources points at
              `SELECT a_kind, a_ref, b_kind, b_ref FROM synth_contradictions WHERE id = $1::bigint`, [row.target_key],
            )).rows[0];
            const refs = c && c.a_kind === "fact" && c.b_kind === "fact" ? [Number(c.a_ref), Number(c.b_ref)].filter(Number.isSafeInteger) : [];
            if (refs.length !== 2) { error = "only a conflict between two facts can be undone here; read both sides and fix the wrong one with correct or forget_fact"; break; }
            // One side may have been withdrawn or corrected since the probe ran; the other is then the only one left.
            const live = await engine.query(
              // scope: the item's own source
              `SELECT id FROM entity_facts WHERE id = ANY($1::bigint[]) AND source_id = $2 AND forgotten_at IS NULL`, [refs, row.source_id],
            );
            if (live.rows.length !== 2) { error = "one of the two facts is no longer on file, so there is no conflict left; nothing was withdrawn"; break; }
            const newer = Math.max(...refs);
            if (!opts.dryRun) error = await steps.withdrawFact(newer, row.source_id, reason);
            detail = `the newer fact (${newer}) is withdrawn`;
            break;
          }
          case "duplicate_to_confirm": {
            const members = Array.isArray(row.detail?.["members"]) ? (row.detail!["members"] as unknown[]).filter((m): m is string => typeof m === "string") : [];
            if (!opts.dryRun) error = await steps.rejectDuplicate(row.source_id, members);
            detail = "recorded as different entities; the dedupe finder stops pairing them";
            state = "answered";
            break;
          }
        }
      }
    } catch (e) {
      if (!(e instanceof OperationError)) console.error("[learned] decision failed:", e instanceof Error ? e.message : e);
      error = e instanceof OperationError ? `${e.code}: ${e.message}` : "storage error; the brain host's log has the detail";
    }
    if (error) {
      // The claim is released, so the item can be decided again.
      if (claimed) await engine.query(
        // scope: the item row by primary key, claimed above
        `UPDATE learned_items SET state = 'pending', decided_at = NULL, decided_by = NULL, note = NULL WHERE id = $1 AND state = $2`, [id, claimed]);
      out.push({ id, kind: row.kind, outcome: "refused", detail: error });
      continue;
    }
    if (opts.dryRun) { out.push({ id, kind: row.kind, outcome: `would_${opts.action}`, ...(detail ? { detail } : {}) }); continue; }
    out.push({ id, kind: row.kind, outcome: state, ...(detail ? { detail } : {}) });
  }
  return out;
}
