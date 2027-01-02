/**
 * "What the brain learned": one note, built from what the background runs
 * already wrote, of things the owner may keep or undo by id. Kinds:
 *
 *   fact_added            a fact an extractor saved (written_by facts-extract,
 *                         facts-consolidate or connector-facts:*)
 *   conflict_found        a pair of claims the contradiction probe flagged
 *   conflict_settled      such a pair the night decided by its dates: the
 *                         older fact ended where the newer one begins
 *   take_proposed         a take the cycle proposed (queued, no fence row)
 *   page_filled           a page version the enrichment pass wrote
 *   duplicate_to_confirm  people or company pages that look like one entity,
 *                         at least one of them created in the window
 *   night_page            a page a night step created: a takeaway, a theme, a
 *                         topic summary, an answer or a report
 *   promise_found         a promise read out of a message, still open
 *
 * The maintenance cycle records a pointer per target in learned_items
 * (migration 233, core/cycle/learned-note.ts), and so does a read of the note,
 * so each item keeps a stable id. The note returns the pending ones of its
 * window (default the last 7 days) joined to their live targets. Keep marks an
 * item (a proposed take is accepted); undo goes through the path that owns
 * the change, supplied by dispatch: a fact is withdrawn, a take rejected, a
 * filled page reverted to the version before it (refused when the page was
 * edited since), the newer fact of a conflicting pair withdrawn, the older
 * fact of a settled pair opened again, a duplicate
 * pair recorded as different entities, a night page deleted (also refused once
 * a person edited or pinned it, or the night wrote it again since it was
 * listed; the night never writes a page a person deleted), a promise dropped.
 * An answer and what it changes are saved in one transaction. No model is called; it reads outputs
 * that were already paid for. The owner's agent is told how many are new at
 * session start (learnedLine); the morning digest never mentions them.
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { type DuplicateGroup, duplicateTypes, findDuplicateGroups, readRejections, scanEntityNeighborhood } from "../entity-duplicates.ts";
import { andMemberLineage } from "../member-isolation.ts";
import { andFolderSlug } from "../folder-access.ts";
import { factRemoteEligibleSql } from "../fact-visibility.ts";
import { loopFolderSql } from "../loops/store.ts";
import { takeOwnerFilterSql, takeOwnerSourceSql } from "../synthesis/takes-owner.ts";
import { pageKinds } from "../kinds.ts";
import { SETTLED_NEWER, takeBackSettled } from "../conflict-settle.ts";

export const LEARNED_KINDS = ["fact_added", "conflict_found", "conflict_settled", "take_proposed", "page_filled", "duplicate_to_confirm", "night_page", "promise_found"] as const;
export type LearnedKind = typeof LEARNED_KINDS[number];
/** Things the brain changed: kept or undone. */
export const CHANGE_KINDS: readonly LearnedKind[] = ["fact_added", "conflict_settled", "take_proposed", "page_filled", "night_page", "promise_found"];
export const LEARNED_DEFAULT_LIMIT = 15;
export const LEARNED_MAX_LIMIT = 100;
const DEFAULT_WINDOW_MS = 7 * 24 * 3600_000;
const MAX_WINDOW_MS = 30 * 24 * 3600_000;
/** Nothing reads an item past MAX_WINDOW_MS, the days view included; the rest is room for a late undo by id. */
const KEEP_DAYS = 60;
/** Most targets of one kind recorded per read; the rest wait for the next read. */
export const LEARNED_KIND_CAP = 200;
/** Person and company pages one read compares with the others of their source; the rest wait for the next read. */
const DUPLICATE_BATCH = 100;
/** `config` key, per source: how far the look for duplicates has come, as {at, slug}. */
const DUPLICATES_AT = "learned.duplicates:";
/** written_by values of the automatic fact writers. */
const EXTRACTOR_WRITERS_SQL = `(f.written_by IN ('facts-extract', 'facts-consolidate') OR f.written_by LIKE 'connector-facts:%')`;

/** What each night step's pages are, by their written_by. A "think" page counts when a schedule asked the question, not a person. */
const NIGHT_PARTS = { reflection: "takeaway", patterns: "theme", "synthesize-concepts": "topic", "auto-think": "answer", think: "answer", drift: "report" } as const;
const NIGHT_WRITERS_SQL = Object.keys(NIGHT_PARTS).map((w) => `'${w}'`).join(", ");
const PROMISE_SQL = `l.detector = 'llm_extract' AND l.status = 'open' AND l.loop_type IN ('commitment_owed_by_me', 'commitment_owed_to_me')`;

export interface LearnedItem {
  id: number;
  kind: LearnedKind;
  source_id: string;
  happened_at: string;
  subject: string | null;
  summary: string;
  /** No list showed it before this one. */
  new: boolean;
  /** How often a connected app opened the page; 0 for an item that is no page. */
  opens: number;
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
  shown: boolean;
  opens: number;
}

/** Where the note starts when nobody named a date. */
export const learnedWindowStart = (now: Date = new Date()): Date => new Date(now.getTime() - DEFAULT_WINDOW_MS);

export function parseSince(raw: unknown, now = Date.now()): Date {
  if (raw === undefined || raw === null) return learnedWindowStart(new Date(now));
  const t = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(t)) throw new OperationError("invalid_params", `learned: \`since\` must be an ISO date or timestamp, got ${JSON.stringify(raw).slice(0, 60)}`, "Pass e.g. 2026-12-17, or omit it for the last 7 days.");
  if (now - t > MAX_WINDOW_MS) throw new OperationError("invalid_params", "learned: `since` reaches back more than 30 days", "Pass a date within the last 30 days.");
  return new Date(t);
}

const clip = (s: string | null | undefined, n = 300) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Targets of `kind` not yet recorded, so a later read reaches older ones once the newest are on file. */
const unrecorded = (kind: LearnedKind, src: string, key: string) =>
  `NOT EXISTS (SELECT 1 FROM learned_items r WHERE r.kind = '${kind}' AND r.source_id = ${src} AND r.target_key = ${key})`;

/** Records a pointer for every target the window holds (idempotent), up to LEARNED_KIND_CAP new ones per kind; returns how many. */
export async function deriveLearned(engine: Engine, since: Date, sourceIds: string[] | undefined, kinds: readonly LearnedKind[] = LEARNED_KINDS): Promise<number> {
  let recorded = 0;
  const insert = `INSERT INTO learned_items (source_id, kind, target_key, subject_slug, detail, happened_at)`;
  const tail = `ON CONFLICT (kind, source_id, target_key) DO NOTHING RETURNING id`;
  if (kinds.includes("fact_added")) {
    const params: unknown[] = [since];
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT f.source_id, 'fact_added', f.id::text, f.entity_slug, NULL, f.written_at
         FROM entity_facts f
        WHERE f.written_at >= $1 AND f.forgotten_at IS NULL AND ${EXTRACTOR_WRITERS_SQL}${andSourceScope("f.source_id", sourceIds, params)}
          AND ${unrecorded("fact_added", "f.source_id", "f.id::text")}
        ORDER BY f.written_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("conflict_found")) {
    const params: unknown[] = [since];
    // A finding with no source (written before findings were scoped) is read by the unscoped operator only.
    const src = sourceIds === undefined ? "COALESCE(c.source_id, 'default')" : "c.source_id";
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope; unscoped findings only for the unscoped operator
      `${insert}
       SELECT ${src}, 'conflict_found', c.id::text, NULL, NULL, c.generated_at
         FROM synth_contradictions c
        WHERE c.generated_at >= $1 AND c.reviewed_at IS NULL AND EXISTS (SELECT 1 FROM sources s WHERE s.id = ${src})${andSourceScope("c.source_id", sourceIds, params)}
          AND ${unrecorded("conflict_found", src, "c.id::text")}
        ORDER BY c.generated_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("conflict_settled")) {
    const params: unknown[] = [since];
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope on the fact that was ended
      `${insert}
       SELECT f.source_id, 'conflict_settled', c.id::text, f.entity_slug, NULL, c.reviewed_at
         FROM synth_contradictions c JOIN entity_facts f ON f.id = c.settled_fact
        WHERE c.reviewed_at >= $1${andSourceScope("f.source_id", sourceIds, params)}
          AND ${unrecorded("conflict_settled", "f.source_id", "c.id::text")}
        ORDER BY c.reviewed_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("take_proposed")) {
    const params: unknown[] = [since];
    const owner = takeOwnerSourceSql("t");
    recorded += (await engine.query(
      // scope: the reader's sources via takeOwnerFilterSql on the take's owning source
      `${insert}
       SELECT ${owner}, 'take_proposed', t.take_key, NULL, NULL, t.generated_at
         FROM synth_takes t
        WHERE t.generated_at >= $1 AND t.status = 'queued' AND t.row_num IS NULL AND ${owner} IS NOT NULL${takeOwnerFilterSql("t", params, { sourceIds })}
          AND ${unrecorded("take_proposed", owner, "t.take_key")}
        ORDER BY t.generated_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("page_filled")) {
    const params: unknown[] = [since];
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT v.source_id, 'page_filled', v.slug || '#' || v.version_n, v.slug, jsonb_build_object('version', v.version_n), v.written_at
         FROM page_versions v
        WHERE v.written_at >= $1 AND v.written_by = 'enrichment'${andSourceScope("v.source_id", sourceIds, params)}
          AND ${unrecorded("page_filled", "v.source_id", "v.slug || '#' || v.version_n")}
        ORDER BY v.written_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("night_page")) {
    const params: unknown[] = [since];
    // The time of the first version is part of the key: the same page written anew after it was purged is a new one.
    const key = "v.slug || '#' || floor(extract(epoch FROM v.written_at))::bigint";
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT v.source_id, 'night_page', ${key}, v.slug, jsonb_build_object('writer', v.written_by), v.written_at
         FROM page_versions v
        WHERE v.written_at >= $1 AND v.version_n = 1 AND v.written_by IN (${NIGHT_WRITERS_SQL})
          AND (v.written_by <> 'think' OR EXISTS (SELECT 1 FROM answer_evidence e WHERE e.slug = v.slug))${andSourceScope("v.source_id", sourceIds, params)}
          AND ${unrecorded("night_page", "v.source_id", key)}
        ORDER BY v.written_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("promise_found")) {
    const params: unknown[] = [since];
    recorded += (await engine.query(
      // scope: the reader's sources via andSourceScope
      `${insert}
       SELECT l.source_id, 'promise_found', l.id::text, NULL, NULL, LEAST(l.opened_at, now())
         FROM open_loops l
        WHERE l.opened_at >= $1 AND ${PROMISE_SQL}${andSourceScope("l.source_id", sourceIds, params)}
          AND ${unrecorded("promise_found", "l.source_id", "l.id::text")}
        ORDER BY l.opened_at DESC LIMIT ${LEARNED_KIND_CAP}
       ${tail}`,
      params,
    )).rows.length;
  }
  if (kinds.includes("duplicate_to_confirm")) recorded += await deriveDuplicates(engine, since, sourceIds);
  return recorded;
}

/**
 * Groups with a page created in the window. Pages are taken in the order they last changed, so one that gets an
 * address later is compared then, and each is read once. The place is kept five minutes behind now: a write that
 * commits late is still met.
 * shortcut: the other pages are found by one read over the source's contacts, and only when one of them changed;
 * give the keys their own indexed table when a source has far more than 100,000.
 */
async function deriveDuplicates(engine: Engine, since: Date, sourceIds: string[] | undefined): Promise<number> {
  const params: unknown[] = [since, duplicateTypes(await pageKinds(engine)), DUPLICATES_AT];
  const changed = (await engine.query<{ source_id: string; slug: string; at: string; settled: boolean }>(
    // scope: the reader's sources via andSourceScope
    `SELECT p.source_id, p.slug, p.updated_at::text AS at, p.updated_at < now() - interval '5 minutes' AS settled
       FROM pages p LEFT JOIN config c ON c.key = $3 || p.source_id
      WHERE p.updated_at >= $1 AND p.deleted_at IS NULL AND lower(btrim(p.type)) = ANY($2::text[])${andSourceScope("p.source_id", sourceIds, params)}
        AND (c.key IS NULL OR (p.updated_at, p.slug) > ((c.value::jsonb->>'at')::timestamptz, c.value::jsonb->>'slug'))
      ORDER BY p.updated_at, p.slug LIMIT ${DUPLICATE_BATCH}`,
    params,
  )).rows;
  const bySource = new Map<string, typeof changed>();
  for (const row of changed) bySource.set(row.source_id, [...(bySource.get(row.source_id) ?? []), row]);
  const found: DuplicateGroup[] = [];
  for (const [source, rows] of bySource) {
    const slugs = new Set(rows.map((r) => r.slug));
    found.push(...findDuplicateGroups(await scanEntityNeighborhood(engine, source, [...slugs]), await readRejections(engine, [source])).groups
      .filter((g) => g.class !== "conflict" && g.members.some((m) => slugs.has(m))));
  }
  const recorded = await recordDuplicates(engine, since, found);
  const reached = [...bySource].flatMap(([source, rows]) => {
    const last = rows.filter((r) => r.settled).at(-1);
    return last ? [{ key: DUPLICATES_AT + source, value: JSON.stringify({ at: last.at, slug: last.slug }) }] : [];
  });
  if (reached.length > 0) {
    await engine.query(
      `INSERT INTO config (key, value) SELECT r.key, r.value FROM jsonb_to_recordset($1::text::jsonb) AS r(key text, value text)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(reached)]);
  }
  return recorded;
}

async function recordDuplicates(engine: Engine, since: Date, found: readonly DuplicateGroup[]): Promise<number> {
  if (found.length === 0) return 0;
  const recent = new Set((await engine.query<{ slug: string }>(
    // scope: upstream pages the scan found in sources the reader holds; names only
    `SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND created_at >= $2`, [found.flatMap((g) => g.members), since],
  )).rows.map((r) => r.slug));
  const groups = found.filter((g) => g.members.some((m) => recent.has(m)))
    .map((g) => ({ source_id: g.source_id, target_key: g.id, subject_slug: g.members[0] ?? null, detail: { members: g.members, class: g.class } }));
  if (groups.length === 0) return 0;
  return (await engine.query(
    // scope: groups the scan found in sources the reader holds
    `INSERT INTO learned_items (source_id, kind, target_key, subject_slug, detail, happened_at)
     SELECT g.source_id, 'duplicate_to_confirm', g.target_key, g.subject_slug, g.detail, now()
       FROM jsonb_to_recordset($1::text::jsonb) AS g(source_id text, target_key text, subject_slug text, detail jsonb)
     ON CONFLICT (kind, source_id, target_key) DO NOTHING RETURNING id`,
    [JSON.stringify(groups)],
  )).rows.length;
}

/** A side of contradiction `c` that still stands: a page, or a fact nobody withdrew or a take, open to the reader and in the finding's source when it has one. */
const liveSide = (k: "a" | "b") => `(c.${k}_kind <> 'fact' OR EXISTS (
  SELECT 1 FROM entity_facts f WHERE f.id = CASE WHEN c.${k}_ref ~ '^[0-9]{1,18}$' THEN c.${k}_ref::bigint END
     AND f.source_id = COALESCE(c.source_id, f.source_id) AND f.forgotten_at IS NULL${andMemberLineage("fact", "f.id")}))
  AND (c.${k}_kind <> 'take' OR EXISTS (
  SELECT 1 FROM (SELECT t.id, ${takeOwnerSourceSql("t")} AS owner FROM synth_takes t WHERE t.take_key = c.${k}_ref) t
   WHERE t.owner = COALESCE(c.source_id, t.owner)${andMemberLineage("take", "t.id")}))`;

/** FROM and WHERE of settled pair `c`, its older fact `o` and newer fact `n`, both still on file and open to the reader. */
const settledFacts = (member: boolean) => `FROM synth_contradictions c JOIN entity_facts o ON o.id = c.settled_fact
                 JOIN entity_facts n ON n.id = ${SETTLED_NEWER}
                WHERE c.id = li.target_key::bigint AND o.source_id = li.source_id AND n.source_id = li.source_id
                  ${["o", "n"].map((f) => `AND ${f}.forgotten_at IS NULL${andMemberLineage("fact", `${f}.id`)}${member ? ` AND ${factRemoteEligibleSql(f)}` : ""}`).join(" ")}`;

const ITEM_COLUMNS = `li.id::int AS id, li.kind, li.source_id, li.target_key, li.subject_slug, li.detail, li.happened_at::text AS happened_at, li.state, li.shown_at IS NOT NULL AS shown, li.opens`;

/** The text of item `li`, or NULL once its target is withdrawn, decided, deleted or closed to the reader. `member`: the reader is not the owner. */
const liveSummary = (member = false) => `CASE li.kind
              WHEN 'fact_added' THEN (SELECT f.fact FROM entity_facts f WHERE f.id = li.target_key::bigint AND f.source_id = li.source_id AND f.forgotten_at IS NULL${andMemberLineage("fact", "f.id")}${member ? ` AND ${factRemoteEligibleSql("f")}` : ""})
              WHEN 'take_proposed' THEN (SELECT t.claim_text FROM synth_takes t WHERE t.take_key = li.target_key AND t.status = 'queued'
                                          AND ${takeOwnerSourceSql("t")} = li.source_id${andMemberLineage("take", "t.id")})
              WHEN 'conflict_found' THEN (SELECT c.a_text || ' | vs | ' || c.b_text FROM synth_contradictions c
                                           WHERE c.id = li.target_key::bigint AND c.reviewed_at IS NULL AND ${liveSide("a")} AND ${liveSide("b")})
              WHEN 'conflict_settled' THEN (SELECT n.fact || ' (since ' || c.settled_until || '; before: ' || o.fact || ')' ${settledFacts(member)})
              WHEN 'page_filled' THEN (SELECT COALESCE(NULLIF(v.change_reason, ''), 'filled in by the enrichment pass') FROM page_versions v
                                        JOIN pages p ON p.slug = v.slug AND p.source_id = v.source_id AND p.deleted_at IS NULL
                                       WHERE v.slug = li.subject_slug AND v.source_id = li.source_id AND v.version_n = (li.detail->>'version')::int${andFolderSlug("v.source_id", "v.slug")}${andMemberLineage("page", "v.slug")})
              WHEN 'night_page' THEN (SELECT COALESCE(NULLIF(p.title, ''), p.slug) FROM pages p
                                       WHERE p.slug = li.subject_slug AND p.source_id = li.source_id AND p.deleted_at IS NULL${andFolderSlug("p.source_id", "p.slug")}${andMemberLineage("page", "p.slug")})
              WHEN 'promise_found' THEN (SELECT l.summary FROM open_loops l
                                          WHERE l.id = li.target_key::bigint AND l.source_id = li.source_id AND ${PROMISE_SQL}${loopFolderSql("l")})
              WHEN 'duplicate_to_confirm' THEN 'may be the same: ' || (SELECT string_agg(m, ', ') FROM jsonb_array_elements_text(li.detail->'members') m)
            END`;

/** The pending items of the window whose target is still live: questions first (they ask the owner something), then changes, newest first within each. What it returns counts as shown from then on. */
export async function readLearned(
  engine: Engine,
  opts: { since: Date; sourceIds: string[] | undefined; limit: number; kinds?: readonly LearnedKind[]; member?: boolean },
): Promise<{ items: LearnedItem[]; counts: Record<string, number>; truncated: boolean; since: string }> {
  const params: unknown[] = [opts.since, opts.kinds && opts.kinds.length > 0 ? [...opts.kinds] : [...LEARNED_KINDS]];
  const rows = (await engine.query<ItemRow & { summary: string | null; target: Record<string, unknown> | null }>(
    // scope: the reader's sources via andSourceScope; each target joined live
    `SELECT ${ITEM_COLUMNS},
            ${liveSummary(opts.member)} AS summary,
            CASE li.kind
              WHEN 'conflict_found' THEN (SELECT jsonb_build_object('a_kind', c.a_kind, 'a_ref', c.a_ref, 'b_kind', c.b_kind, 'b_ref', c.b_ref, 'severity', c.severity)
                                            FROM synth_contradictions c WHERE c.id = li.target_key::bigint)
              WHEN 'conflict_settled' THEN (SELECT jsonb_build_object('older', o.fact, 'older_fact_id', o.id, 'newer', n.fact, 'newer_fact_id', n.id, 'from', c.settled_until) ${settledFacts(opts.member === true)})
              WHEN 'night_page' THEN (SELECT jsonb_build_object('version', max(v.version_n)) FROM page_versions v WHERE v.slug = li.subject_slug AND v.source_id = li.source_id)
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
    new: !r.shown,
    opens: r.opens,
    target: targetOf(r, r.target),
  }));
  const unseen = rows.slice(0, opts.limit).filter((r) => !r.shown).map((r) => r.id);
  if (unseen.length > 0) {
    await engine.query(
      // scope: rows by primary key, read above in the reader's sources
      `UPDATE learned_items SET shown_at = now() WHERE id = ANY($1::bigint[]) AND shown_at IS NULL`, [unseen]);
  }
  return { items, counts, truncated: rows.length > items.length, since: opts.since.toISOString() };
}

/** Whether the reader has item `id` before them: one of these kinds, in their sources, its target live and open to them. */
export async function learnedStands(engine: Engine, id: number, sourceIds: string[] | undefined, kinds: readonly LearnedKind[], member: boolean): Promise<boolean> {
  const params: unknown[] = [id, [...kinds]];
  return (await engine.query(
    // scope: the reader's sources via andSourceScope; its target joined live
    `SELECT 1 FROM learned_items li WHERE li.id = $1 AND li.kind = ANY($2::text[])${andSourceScope("li.source_id", sourceIds, params)} AND (${liveSummary(member)}) IS NOT NULL`,
    params,
  )).rows.length > 0;
}

/** Most items the session-start line counts. */
const LINE_COUNT_CAP = 20;

/**
 * The line an owner's session starts with: how many things were learned since
 * the note was last listed, and how many of them ask the owner something.
 * Counts only, never what was learned; null when there is nothing new.
 */
export async function learnedLine(engine: Engine, sourceIds: string[] | undefined, now: Date = new Date()): Promise<{ count: number; questions: number; more?: true; text: string } | null> {
  const params: unknown[] = [learnedWindowStart(now)];
  const r = (await engine.query<{ n: number; q: number }>(
    // scope: the reader's sources via andSourceScope; each target joined live, and only counted
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE x.question)::int AS q
       FROM (SELECT li.kind NOT IN ('${CHANGE_KINDS.join("', '")}') AS question
               FROM learned_items li
              WHERE li.state = 'pending' AND li.shown_at IS NULL AND li.happened_at >= $1${andSourceScope("li.source_id", sourceIds, params)}
                AND li.created_at > COALESCE((SELECT max(s.shown_at) FROM learned_items s WHERE TRUE${andSourceScope("s.source_id", sourceIds, params)}), '-infinity')
                AND (${liveSummary()}) IS NOT NULL
              ORDER BY 1 DESC LIMIT ${LINE_COUNT_CAP + 1}) x`,
    params,
  )).rows[0];
  const count = Math.min(r?.n ?? 0, LINE_COUNT_CAP);
  if (count === 0) return null;
  const more = r!.n > LINE_COUNT_CAP;
  const questions = Math.min(r!.q, LINE_COUNT_CAP);
  const things = count === 1 ? "1 new thing" : `${more ? "more than " : ""}${count} new things`;
  const ask = questions === 0 ? "" : questions === 1 ? " (1 needs a yes or no)" : ` (${questions} need a yes or no)`;
  return {
    count, questions, ...(more ? { more } : {}),
    text: `The brain learned ${things} on its own since the user last looked${ask}. Offer to go through them; on a yes call learned (request_tools pack "review" if you do not see it).`,
  };
}

/** Items past KEEP_DAYS, decided or not. Only the pointer goes: what was learned stays. The nightly purge runs it. */
export async function purgeLearned(engine: Engine): Promise<number> {
  // scope: operator-only retention over pointers, no content
  return (await engine.query(`DELETE FROM learned_items WHERE happened_at < now() - interval '${KEEP_DAYS} days' RETURNING id`)).rows.length;
}

export interface LearnedDay { day: string; learned: number; kept: number; undone: number; waiting: number; questions: number; answered: number }

/** What each day recorded and what the owner made of it, newest first; days are those of `zone`. */
export async function learnedDays(engine: Engine, since: Date, sourceIds: string[] | undefined, zone: string): Promise<LearnedDay[]> {
  const params: unknown[] = [since, zone];
  const change = `li.kind IN ('${CHANGE_KINDS.join("', '")}')`;
  return (await engine.query<LearnedDay>(
    // scope: the reader's sources via andSourceScope; counts of pointers only
    `SELECT (li.happened_at AT TIME ZONE $2)::date::text AS day,
            count(*) FILTER (WHERE ${change})::int AS learned,
            count(*) FILTER (WHERE ${change} AND li.state = 'kept')::int AS kept,
            count(*) FILTER (WHERE ${change} AND li.state = 'undone')::int AS undone,
            count(*) FILTER (WHERE ${change} AND li.state = 'pending')::int AS waiting,
            count(*) FILTER (WHERE NOT ${change})::int AS questions,
            count(*) FILTER (WHERE NOT ${change} AND li.state <> 'pending')::int AS answered
       FROM learned_items li
      WHERE li.happened_at >= $1${andSourceScope("li.source_id", sourceIds, params)}
      GROUP BY 1 ORDER BY 1 DESC`,
    params,
  )).rows;
}

/** The changes a "keep all" keeps: pending ones a list showed that still stand, so nothing is kept unseen; questions are never among them. Oldest shown first; `total` counts those past `limit` too. */
export async function shownChanges(engine: Engine, sourceIds: string[] | undefined, kinds: readonly LearnedKind[] | undefined, limit: number): Promise<{ ids: number[]; total: number }> {
  const params: unknown[] = [CHANGE_KINDS.filter((k) => !kinds || kinds.includes(k))];
  const rows = (await engine.query<{ id: number; total: number }>(
    // scope: the reader's sources via andSourceScope; ids only
    `SELECT li.id::int AS id, count(*) OVER ()::int AS total FROM learned_items li
      WHERE li.state = 'pending' AND li.shown_at IS NOT NULL AND li.kind = ANY($1::text[])${andSourceScope("li.source_id", sourceIds, params)} AND (${liveSummary()}) IS NOT NULL
      ORDER BY li.shown_at, li.id LIMIT ${limit}`,
    params,
  )).rows;
  return { ids: rows.map((r) => r.id), total: rows[0]?.total ?? 0 };
}

function targetOf(r: ItemRow, extra: Record<string, unknown> | null): Record<string, unknown> {
  switch (r.kind) {
    case "fact_added": return { fact_id: Number(r.target_key), entity: r.subject_slug };
    case "take_proposed": return { take_key: r.target_key };
    case "page_filled": return { slug: r.subject_slug, version: Number(r.detail?.["version"]) };
    case "night_page": return { slug: r.subject_slug, part: NIGHT_PARTS[r.detail?.["writer"] as keyof typeof NIGHT_PARTS] ?? "page", ...(extra ?? {}) };
    case "promise_found": return { loop_id: Number(r.target_key) };
    case "conflict_found": return { contradiction_id: Number(r.target_key), ...(extra ?? {}) };
    case "conflict_settled": return { contradiction_id: Number(r.target_key), ...(extra ?? {}) };
    case "duplicate_to_confirm": return { group: r.target_key, members: r.detail?.["members"] ?? [] };
  }
}

/** The owning paths keep/undo call inside the decision's transaction, supplied by dispatch with the owner's authority. Each returns why nothing was changed, or null. */
export interface LearnedSteps {
  withdrawFact(factId: number, sourceId: string, reason: string): Promise<string | null>;
  setTake(takeKey: string, status: "accepted" | "rejected", sourceId: string): Promise<string | null>;
  revertFilledPage(slug: string, sourceId: string, filledVersion: number, reason: string, dryRun: boolean): Promise<string | null>;
  rejectDuplicate(sourceId: string, members: string[]): Promise<string | null>;
  /** `listed`: who wrote the page, when it was made (seconds), and the version the person was shown, as they sent it back. */
  removeNightPage(slug: string, sourceId: string, listed: { writer: string; made: string; version: unknown }, reason: string, dryRun: boolean): Promise<string | null>;
  dropPromise(loopId: number, sourceId: string, dryRun: boolean): Promise<string | null>;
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
    : row.kind === "night_page" ? `SELECT EXISTS (SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL) AS open`
    : row.kind === "promise_found" ? `SELECT EXISTS (SELECT 1 FROM open_loops WHERE id::text = $1 AND source_id = $2 AND status = 'open') AS open`
    : row.kind === "page_filled" ? `SELECT (SELECT max(v.version_n) FROM page_versions v WHERE v.slug || '#' || $3::text = $1 AND v.source_id = $2)::text = $3::text AS open`
    : row.kind === "conflict_found" ? `SELECT count(*) = 2 AS open FROM synth_contradictions c JOIN entity_facts f ON f.id::text IN (c.a_ref, c.b_ref)
        WHERE c.id::text = $1 AND c.a_kind = 'fact' AND c.b_kind = 'fact' AND f.source_id = $2 AND f.forgotten_at IS NULL`
    : null;
  if (sql === null) return false;
  const params = [row.kind === "night_page" ? row.subject_slug : row.target_key, row.source_id, ...(row.kind === "page_filled" ? [String(row.detail?.["version"])] : [])];
  // scope: one item already resolved in the reader's sources, its target in the item's own source
  return (await engine.query<{ open: boolean | null }>(sql, params)).rows[0]?.open === true;
}

/** What follows a change once it is saved: search and links read it again. */
export type AfterDecision = Array<() => Promise<unknown>>;

/** Keep or undo items by id, each with what it changes in one transaction. Each result says what happened; nothing is decided twice. */
export async function decideLearned(
  engine: Engine,
  /** `versions`: of each night page to undo, the version its list showed. */
  opts: { ids: number[]; versions: Record<string, unknown>; action: LearnedAction; sourceIds: string[] | undefined; decidedBy: string; reason: string | null; dryRun: boolean },
  stepsWithin: (tx: Engine, after: AfterDecision) => LearnedSteps,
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
    let after: AfterDecision = [];
    try {
      out.push(await deadlockSafeTransaction(engine, (tx) => {
        after = [];
        return decideOne(tx, row, opts, stepsWithin(tx, after));
      }));
    } catch (e) {
      if (!(e instanceof OperationError)) console.error("[learned] decision failed:", e instanceof Error ? e.message : e);
      out.push({ id, kind: row.kind, outcome: "refused", detail: e instanceof OperationError ? `${e.code}: ${e.message}` : "storage error; the brain host's log has the detail" });
      continue;
    }
    for (const work of after) await work();
  }
  return out;
}

async function decideOne(tx: Engine, row: ItemRow, opts: { versions: Record<string, unknown>; action: LearnedAction; decidedBy: string; reason: string | null; dryRun: boolean }, steps: LearnedSteps): Promise<DecisionResult> {
  const { id } = row;
  const resumed = row.state !== "pending" && await decisionUnfinished(tx, row, opts.action);
  if (row.state !== "pending" && !resumed) return { id, kind: row.kind, outcome: `already_${row.state}` };
  const reason = (opts.reason ?? `undone from the learned note`).slice(0, 200);
  let error: string | null = null;
  let state: "kept" | "undone" | "answered" = opts.action === "keep" ? (CHANGE_KINDS.includes(row.kind) ? "kept" : "answered") : "undone";
  let detail: string | undefined;
  // Claimed first: a second answer at the same time waits here for this one and then finds it decided.
  let claimed: string | null = null;
  if (!opts.dryRun) {
    const finalState = opts.action === "undo" && row.kind === "duplicate_to_confirm" ? "answered" : state;
    const c = await tx.query(
      // scope: the item row by primary key, already resolved in the reader's sources
      `UPDATE learned_items SET state = $2, decided_at = now(), decided_by = $3, note = $4 WHERE id = $1 AND state = $5 RETURNING id`,
      [id, finalState, opts.decidedBy, opts.reason ? opts.reason.slice(0, 500) : null, row.state],
    );
    if (c.rows.length === 0) return { id, kind: row.kind, outcome: "already_decided" };
    claimed = finalState;
  }
  if (opts.action === "keep") {
    if (row.kind === "take_proposed" && !opts.dryRun) error = await steps.setTake(row.target_key, "accepted", row.source_id);
    // scope: operator-only (learned is owner-only): the pair an item already resolved in the reader's sources points at
    if (row.kind === "conflict_found" && !opts.dryRun) await tx.query(`UPDATE synth_contradictions SET reviewed_at = now() WHERE id = $1::bigint AND reviewed_at IS NULL`, [row.target_key]);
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
      case "night_page":
        error = await steps.removeNightPage(row.subject_slug!, row.source_id, { writer: String(row.detail?.["writer"]), made: row.target_key.split("#")[1]!, version: opts.versions[row.id] }, reason, opts.dryRun);
        detail = "the page is deleted, and the night does not write it again";
        break;
      case "promise_found":
        error = await steps.dropPromise(Number(row.target_key), row.source_id, opts.dryRun);
        detail = "the promise is dropped";
        break;
      case "conflict_settled":
        error = await takeBackSettled(tx, Number(row.target_key), row.source_id, opts.dryRun);
        detail = "the older fact holds again beside the newer one, and the pair is not decided again";
        break;
      case "conflict_found": {
        const c = (await tx.query<{ a_kind: string; a_ref: string; b_kind: string; b_ref: string }>(
          // scope: operator-only (learned is owner-only): the contradiction row an item already resolved in the reader's sources points at
          `SELECT a_kind, a_ref, b_kind, b_ref FROM synth_contradictions WHERE id = $1::bigint`, [row.target_key],
        )).rows[0];
        const refs = c && c.a_kind === "fact" && c.b_kind === "fact" ? [Number(c.a_ref), Number(c.b_ref)].filter(Number.isSafeInteger) : [];
        if (refs.length !== 2) { error = "only a conflict between two facts can be undone here; read both sides and fix the wrong one with correct or forget_fact"; break; }
        // One side may have been withdrawn or corrected since the probe ran; the other is then the only one left.
        const live = await tx.query(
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
  if (error) {
    // Nothing changed, so the item can be decided again.
    if (claimed) await tx.query(
      // scope: the item row by primary key, claimed above
      `UPDATE learned_items SET state = 'pending', decided_at = NULL, decided_by = NULL, note = NULL WHERE id = $1 AND state = $2`, [id, claimed]);
    return { id, kind: row.kind, outcome: "refused", detail: error };
  }
  return { id, kind: row.kind, outcome: opts.dryRun ? `would_${opts.action}` : state, ...(detail ? { detail } : {}) };
}
