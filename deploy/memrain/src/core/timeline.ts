/**
 * Timeline events — per-page append-only event log over migrations
 * 017_timeline + 079 (manual dedup, summary/detail split, source label).
 *
 * Writes are append-only with idempotency on
 * (slug, occurred_at, source_chunk_id) for chunk-sourced events and on
 * (slug, occurred_at, event, source_label, source_id) for manual/API events
 * (mig079 — a retried `timeline_add` no longer duplicates).
 *
 * Chunk-keyed provenances that own and replace their rows by source_chunk_id:
 * `meeting-timeline:<slug>` (timeline-meetings.ts) and
 * `body-timeline:<slug>:<hash>` (timeline-body.ts, dated lines in page bodies).
 *
 * No update or delete surface — corrections become new events. A
 * future dream-cycle phase can mark superseded events but it never
 * mutates existing rows.
 */
import { memberLineageWhere } from "./member-isolation.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import { quarantineFilterFragment } from "./quarantine.ts";
import type { Storage } from "./storage.ts";
import { lockPageSlugForWrite, validateSlug } from "./pages.ts";
import { guardFields } from "./secret-scan.ts";
import { stripNul } from "./well-form.ts";
import { OperationError, PageNotFoundError } from "./operation-error.ts";
import { isCalendarDate } from "./effective-date.ts";
import { flagRowAt, holdIfQuarantined, type RowHeld, type RowOrigin } from "./write-gate-rows.ts";

export interface AddTimelineEventInput {
  slug: string;
  /**
   * The page the entry's text was drawn from, when it is not `slug` (a meeting
   * title written onto an attendee's page): the write gate weighs it too.
   */
  drawn_from_slug?: string;
  /** ISO-8601 timestamp string OR a Date. */
  occurred_at: string | Date;
  /** One-line summary. */
  event: string;
  /** Longer narrative under the summary (mig079; '' when omitted). */
  detail?: string;
  /** Provenance label — an importer name, 'manual', … (mig079; '' when
   *  omitted). Part of the manual dedup key so distinct provenance survives. */
  source_label?: string;
  source_chunk_id?: string;
  /**
   * Tenant source scope (migration 047). Omitted -> the column DEFAULT
   * 'default' applies, preserving whole-brain behavior.
   */
  source_id?: string;
  /** The authenticated principal behind the write (migration 134); audit-only. */
  written_by_principal?: string;
  /** Return the stored row, including the original row on an idempotent retry. */
  includeRow?: boolean;
}

export interface TimelineEventRow {
  id: number;
  slug: string;
  occurred_at: string;
  event: string;
  detail: string;
  source_label: string;
  source_chunk_id: string | null;
  written_at: string;
}

export interface AddTimelineEventResult {
  id: number | null;
  slug: string;
  occurred_at: string;
  /** False when the (slug, occurred_at, source_chunk_id) tuple already existed. */
  inserted: boolean;
  row?: TimelineEventRow | null;
  /** Set when the write gate held the entry for the owner: nothing was stored. */
  held?: RowHeld;
}

const TIMELINE_ROW_COLUMNS = `id, slug, occurred_at::text AS occurred_at, event,
  detail, source_label, source_chunk_id, written_at::text AS written_at`;

async function timelineWriteResult(
  storage: Storage, input: AddTimelineEventInput, occurred: string,
  event: string, sourceLabel: string, insertedRow?: TimelineEventRow,
): Promise<AddTimelineEventResult> {
  const result = { id: insertedRow?.id ?? null, slug: input.slug, occurred_at: occurred, inserted: !!insertedRow };
  if (!input.includeRow) return result;
  let row = insertedRow;
  if (!row) {
    const params: unknown[] = [input.slug, occurred, input.source_id || "default"];
    const key = input.source_chunk_id === undefined
      ? "source_chunk_id IS NULL AND md5(event) = md5($4) AND source_label = $5"
      : "source_chunk_id = $4";
    params.push(...(input.source_chunk_id === undefined ? [event, sourceLabel] : [input.source_chunk_id]));
    row = (await storage.engine().query<TimelineEventRow>(
      `SELECT ${TIMELINE_ROW_COLUMNS} FROM timeline_events
       WHERE slug = $1 AND occurred_at = $2::timestamptz AND source_id = $3 AND ${key}`, params,
    )).rows[0];
  }
  return { ...result, row: row ? { ...row,
    occurred_at: new Date(row.occurred_at).toISOString(), written_at: new Date(row.written_at).toISOString(),
  } : null };
}

function normaliseOccurredAt(v: string | Date): string {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) {
      // The value arrived with the right type and failed to PARSE; a caller
      // discriminating on TypeError would then treat bad data as a programming
      // mistake.
      // eslint-disable-next-line unicorn/prefer-type-error
      throw new Error("occurred_at: invalid Date");
    }
    return v.toISOString();
  }
  if (typeof v !== "string" || v.length === 0) {
    throw new Error("occurred_at must be a non-empty ISO string or Date");
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(v) && !isCalendarDate(v)) {
    throw new OperationError("invalid_params", `occurred_at: ${v.slice(0, 10)} is not a calendar date`);
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) {
    // The value arrived with the right type and failed to PARSE; a caller
    // discriminating on TypeError would then treat bad data as a programming
    // mistake.
    // eslint-disable-next-line unicorn/prefer-type-error
    throw new Error(`occurred_at: cannot parse ${JSON.stringify(v)}`);
  }
  return d.toISOString();
}

/**
 * The columns stamped only when set — source_id so its NOT NULL DEFAULT
 * applies otherwise, written_by_principal so an internal write stays NULL —
 * appended to `params` with their placeholders.
 */
function optionalCols(
  params: unknown[],
  sourceId: string | null,
  principal: string | null,
): { cols: string; values: string } {
  let cols = "";
  let values = "";
  for (const [col, value] of [["source_id", sourceId], ["written_by_principal", principal]] as const) {
    if (value === null) continue;
    params.push(value);
    cols += `, ${col}`;
    values += `, $${params.length}`;
  }
  return { cols, values };
}

/**
 * Append an event. Idempotent on (slug, occurred_at, source_chunk_id)
 * — a recipe re-emitting the same event from the same chunk does
 * not create duplicate rows. Returns `inserted: false` in that case.
 */
export async function addTimelineEvent(
  storage: Storage,
  input: AddTimelineEventInput,
): Promise<AddTimelineEventResult> {
  validateSlug(input.slug);
  // U+0000 cannot be stored in text; removed before the secret scan below.
  const rawEvent = typeof input.event === "string" ? stripNul(input.event) : null;
  if (rawEvent === null || rawEvent.text.length === 0) {
    throw new Error("event must be a non-empty string");
  }
  const occurred = normaliseOccurredAt(input.occurred_at);
  const chunkId = input.source_chunk_id ?? null;
  // mig079 columns — NOT NULL DEFAULT '' in the schema; normalize here so the
  // manual dedup key compares deterministically.
  const strippedDetail = stripNul(typeof input.detail === "string" ? input.detail : "");
  const rawDetail = strippedDetail.text;
  if (rawEvent.removed + strippedDetail.removed > 0) {
    console.warn(`[nul_removed] timeline event on '${input.slug}': removed ${rawEvent.removed + strippedDetail.removed} U+0000 character(s)`);
  }
  const sourceLabel =
    typeof input.source_label === "string" ? input.source_label.trim() : "";
  // Tenant scope (mig047): stamp source_id only when provided so the NOT NULL
  // column's DEFAULT 'default' applies otherwise (never pass NULL).
  const sourceId =
    typeof input.source_id === "string" && input.source_id.length > 0
      ? input.source_id
      : null;

  // Ownership guard: a scoped caller may only append to a page
  // its OWN source owns. The FK slug->pages only asserts the slug exists somewhere
  // (a global PK), so without this a scoped caller could write timeline events
  // onto a page of another source. An unscoped caller (source_id absent -> the
  // DEFAULT 'default') may append to any page, but the page must exist.
  const page = await storage
    .engine()
    .query(`SELECT 1 FROM pages WHERE slug = $1 AND ($2::text IS NULL OR source_id = $2)`, [
      input.slug,
      sourceId,
    ]);
  if (page.rows.length === 0) throw new PageNotFoundError(input.slug);
  const principal =
    typeof input.written_by_principal === "string" && input.written_by_principal.length > 0
      ? input.written_by_principal
      : null;
  const { event, detail } = await guardFields(
    storage.engine(),
    `timeline:${input.slug}`,
    sourceId,
    `timeline event on '${input.slug}'`,
    { event: rawEvent.text, detail: rawDetail },
  );

  const gateOrigin: RowOrigin = {
    newEvent: { principal, sourceId: sourceId ?? "default", slug: input.slug, chunkId, drawnFrom: input.drawn_from_slug ?? null },
  };
  // The slug lock, as every page writer takes it: the member write fence is
  // judged under it, against the page the event lands on.
  const stored = await storage.engine().transaction(async (tx): Promise<{ held: Awaited<ReturnType<typeof holdIfQuarantined>>; row?: TimelineEventRow }> => {
    await lockPageSlugForWrite(tx, input.slug);
    const held = await holdIfQuarantined(tx, {
      table: "timeline_events",
      fields: [{ field: "event", text: event! }, { field: "detail", text: detail! }],
      slug: input.slug,
      identity: `${occurred}|${sourceLabel}|${chunkId ?? ""}`,
      payload: {
        slug: input.slug, occurred_at: occurred, event, detail, source_label: sourceLabel, source_chunk_id: chunkId,
        ...(sourceId !== null ? { source_id: sourceId } : {}), ...(principal !== null ? { written_by_principal: principal } : {}),
      },
    }, gateOrigin);
    if (held !== null) return { held };

    // Manual/API events (no chunk id) dedup on the mig079 key (the wording
    // hashed since mig143, so a long event fits the index): a retried write
    // with identical (slug, time, wording, label, tenant) is a no-op. Distinct
    // provenance (source_label) still coexists — the key was widened for exactly
    // that.
    if (chunkId === null) {
      const params: unknown[] = [input.slug, occurred, event, detail, sourceLabel];
      const extra = optionalCols(params, sourceId, principal);
      const r = await tx.query<TimelineEventRow>(
        `INSERT INTO timeline_events
           (slug, occurred_at, event, detail, source_label, source_chunk_id${extra.cols})
         VALUES ($1, $2::timestamptz, $3, $4, $5, NULL${extra.values})
         ON CONFLICT (slug, occurred_at, md5(event), source_label, source_id)
           WHERE source_chunk_id IS NULL
           DO NOTHING
         RETURNING ${input.includeRow ? TIMELINE_ROW_COLUMNS : "id"}`,
        params,
      );
      return { held: null, row: r.rows[0] };
    }
    const params: unknown[] = [input.slug, occurred, event, detail, sourceLabel, chunkId];
    const extra = optionalCols(params, sourceId, principal);
    const r = await tx.query<TimelineEventRow>(
      `INSERT INTO timeline_events
         (slug, occurred_at, event, detail, source_label, source_chunk_id${extra.cols})
       VALUES ($1, $2::timestamptz, $3, $4, $5, $6${extra.values})
       ON CONFLICT (slug, occurred_at, source_chunk_id)
         WHERE source_chunk_id IS NOT NULL
         DO NOTHING
       RETURNING ${input.includeRow ? TIMELINE_ROW_COLUMNS : "id"}`,
      params,
    );
    return { held: null, row: r.rows[0] };
  }).catch((err: unknown) => {
    // The page was purged after the check above: the same answer, not the constraint's text.
    if ((err as { code?: string })?.code === "23503" && /timeline_events_slug_fkey/.test(String((err as Error).message))) {
      throw new PageNotFoundError(input.slug);
    }
    throw err;
  });
  if (stored.held !== null) return { id: null, slug: input.slug, occurred_at: occurred, inserted: false, held: stored.held, ...(input.includeRow ? { row: null } : {}) };
  await flagTimelineRow(storage, stored.row?.id, event!, detail!, gateOrigin);
  return timelineWriteResult(storage, input, occurred, event!, sourceLabel, stored.row);
}

/** Run a newly stored event through the write gate (flag mode, best effort). */
async function flagTimelineRow(
  storage: Storage, id: number | undefined, event: string, detail: string, origin: RowOrigin,
): Promise<void> {
  if (id === undefined) return;
  await flagRowAt(storage.engine(), {
    table: "timeline_events",
    targetId: id,
    fields: [{ field: "event", text: event }, { field: "detail", text: detail }],
  }, origin);
}

export interface ListTimelineOptions {
  /** Inclusive ISO timestamp. */
  since?: string | Date;
  /** Inclusive ISO timestamp. */
  until?: string | Date;
  limit?: number;
  /**
   * Tenant source scope (migration 047). When non-empty, events are filtered
   * to `source_id = ANY(...)`. Omitted -> unscoped (whole-brain); `[]` -> nothing.
   */
  sourceIds?: string[];
  /** A non-owner remote read: rows derived from an owner-only source are left out (core/owner-only.ts). */
  excludeOwnerOnly?: boolean;
  /** An untrusted read: rows of a page held in quarantine are withheld, like its body. */
  excludeQuarantined?: boolean;
}

export async function getEntityTimeline(
  storage: Storage,
  slug: string,
  opts: ListTimelineOptions = {},
): Promise<TimelineEventRow[]> {
  validateSlug(slug);
  const params: unknown[] = [slug];
  const where: string[] = ["slug = $1", "(event_slug IS NULL OR EXISTS (SELECT 1 FROM pages ep WHERE ep.slug = te.event_slug AND ep.deleted_at IS NULL AND ep.source_id = te.source_id))"];
  if (opts.since !== undefined) {
    params.push(normaliseOccurredAt(opts.since));
    where.push(`occurred_at >= $${params.length}::timestamptz`);
  }
  if (opts.until !== undefined) {
    params.push(normaliseOccurredAt(opts.until));
    where.push(`occurred_at <= $${params.length}::timestamptz`);
  }
  if (opts.sourceIds !== undefined) {
    params.push(opts.sourceIds);
    where.push(`source_id = ANY($${params.length}::text[])`);
  }
  if (opts.excludeOwnerOnly) where.push(ownerOnlyLineageSql("timeline", "te.id"));
  if (opts.excludeQuarantined) {
    // A page is held through its search mirror (core/quarantine.ts); the row's
    // own page and the event page it projects from both count.
    const source = "COALESCE(te.source_id, 'default')";
    const mirror = (slug: string) => `CASE WHEN ${source} = 'default' THEN 'page://' || ${slug} ELSE 'page://' || ${source} || '/' || ${slug} END`;
    for (const slug of ["te.slug", "te.event_slug"]) {
      where.push(`NOT EXISTS (SELECT 1 FROM documents tq WHERE tq.source_path = ${mirror(slug)}
        AND COALESCE(tq.source_id, 'default') = ${source} AND NOT ${quarantineFilterFragment("tq")})`);
    }
  }
  const lineage = memberLineageWhere("timeline", "te.id");
  if (lineage !== null) where.push(lineage);
  const limit =
    typeof opts.limit === "number" && opts.limit >= 1 && opts.limit <= 1000
      ? Math.floor(opts.limit)
      : 100;
  params.push(limit);
  const r = await storage.engine().query<TimelineEventRow>(
    `SELECT id, slug, occurred_at::text AS occurred_at, event,
            detail, source_label,
            source_chunk_id, written_at::text AS written_at
       FROM timeline_events te
       WHERE ${where.join(" AND ")}
       ORDER BY occurred_at DESC
       LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}
