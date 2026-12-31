/**
 * The order of the captures (`POST /ingest`) of one page.
 *
 *   1. A capture's place is the time it was accepted, then its job's id. An operator's retry is accepted anew.
 *   2. The place of the last capture that left its text on the page is kept on the page's versions (migration 284):
 *      one that wrote marks the version it made, one that found its text there marks that version without having made it.
 *   3. A capture whose place is before any kept one never writes.
 *   4. A capture replaces the version that was there when it was accepted. It steps over newer ones only when captures
 *      before it made them all.
 *   5. The marks live as long as the versions: no job row or receipt is read, both may be gone.
 *   6. A capture that a release from before the marks accepted (its job has no `address`) has no place: it only creates a
 *      page that is not there. An operator's retry gives it one.
 *
 * Imports of one conversation are ordered by the same marks, kept on its first part (core/transcripts/ingest.ts).
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { OperationError } from "./operation-error.ts";
import { lockPageSlugs, type PutResult } from "./pages.ts";
import { keyMarkers } from "./secret-marker-key.ts";

/** `at` is Postgres's own text of the time, and goes back as text: a Date would lose the microseconds two captures may differ by. */
export interface CapturePlace { at: string; id: string }

const LATER = `(capture_accepted_at, capture_id COLLATE "C") > ($2::text::timestamptz, $3::text COLLATE "C")`;

/** Default capture slug: `inbox/YYYY-MM-DD-<hash6>` — stable for the same
 *  content from the same source on the day it arrived, and the triage
 *  convention a downstream review skill can promote from. The hash covers the
 *  source: a slug has one owner, so two sources sending the same bytes must
 *  not aim at the same page. The day is the arrival's, not the worker's. */
export function defaultSlugForEvent(event: { content_hash: string; source_id: string; received_at: string }): string {
  const day = new Date(event.received_at).toISOString().slice(0, 10);
  const hash = createHash("sha256").update(`${event.source_id}\n${event.content_hash}`).digest("hex");
  return `inbox/${day}-${hash.slice(0, 6)}`;
}

/** The page a queued capture is for. Admission stores it as `address`; for a job without one it is worked out here. */
export function captureAddress(payload: Record<string, unknown>): string {
  const event = payload["event"] as Parameters<typeof defaultSlugForEvent>[0] & { metadata?: Record<string, unknown> };
  const named = [payload["address"], payload["slug"], event.metadata?.["slug"]].find((s) => typeof s === "string" && s.length > 0);
  return (named as string | undefined) ?? defaultSlugForEvent(event);
}

/** The place of a job, and what tells it from an earlier job of the same id that was removed. */
export async function capturePlace(engine: Engine, jobId: string): Promise<CapturePlace & { queued: string }> {
  // No row (a handler called without a queue): accepted now.
  const r = await engine.query<{ at: string; queued: string }>(
    `SELECT COALESCE((j.progress->>'accepted_at')::timestamptz, j.created_at, now())::text AS at,
            COALESCE(extract(epoch FROM j.created_at)::text, '') AS queued
       FROM (SELECT 1) one LEFT JOIN jobs j ON j.id = $1`,
    [jobId],
  );
  // The id carries the credential's name, and the versions outlive the job: no plain secret marker is kept there.
  return { id: keyMarkers(jobId), ...r.rows[0]! };
}

/** What a capture may replace: the page's version when it was accepted (0: no page there), and that page's created_at. */
export interface CaptureTarget { slug: string; sourceId: string; version: number; page: string | null }

/**
 * Refuse, inside the write's transaction, a capture that comes before one already on the page, or whose page
 * was changed, purged or renamed since it was accepted.
 */
export async function assertCaptureInOrder(tx: Engine, place: CapturePlace, target: CaptureTarget): Promise<void> {
  // The page's lock first: a capture being written right now is waited for, and seen.
  await lockPageSlugs(tx, target.slug);
  // scope: upstream the page a write of the capture's own credential is about to replace; no text leaves it
  const r = await tx.query<{ elsewhere: boolean; later: boolean; moved: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pages WHERE slug = $1 AND source_id <> $5) AS elsewhere,
            EXISTS (SELECT 1 FROM page_versions WHERE slug = $1 AND ${LATER}) AS later,
            (SELECT COALESCE(MAX(version_n), 0) FROM page_versions WHERE slug = $1) <> $6::int
              OR EXISTS (SELECT 1 FROM pages WHERE slug = $1 AND $6::int = 0)
              OR ($4::text::timestamptz IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages WHERE slug = $1 AND created_at = $4::text::timestamptz)) AS moved`,
    [target.slug, place.at, place.id, target.page, target.sourceId, target.version],
  );
  const { elsewhere, later, moved } = r.rows[0]!;
  if (elsewhere) throw new OperationError("permission_denied", "the page is owned by another source");
  if (later) throw new OperationError("version_conflict", "a capture accepted later is already on this page");
  if (moved) throw new OperationError("version_conflict", "the page changed after this capture was accepted");
}

/** Whether a text accepted later than `place` is already on the page; asked under its lock. */
export async function laterTextOn(tx: Engine, slug: string, place: CapturePlace): Promise<boolean> {
  const r = await tx.query(
    // scope: upstream asks of the page the caller is about to write only whether it may
    `SELECT 1 FROM page_versions WHERE slug = $1 AND ${LATER} LIMIT 1`,
    [slug, place.at, place.id],
  );
  return r.rows.length > 0;
}

/** The page's version when captures before this one made every version since `from`, else `from`. */
export async function pastEarlierCaptures(engine: Engine, slug: string, place: CapturePlace, from: number): Promise<number> {
  // scope: upstream version numbers of the page this capture writes
  const r = await engine.query<{ now: number; ours: number; later: boolean | null }>(
    `SELECT COALESCE(MAX(version_n), 0)::int AS now,
            (COUNT(*) FILTER (WHERE version_n > $4 AND capture_wrote))::int AS ours,
            bool_or(${LATER}) AS later
       FROM page_versions WHERE slug = $1`,
    [slug, place.at, place.id, from],
  );
  const { now, ours, later } = r.rows[0]!;
  return later !== true && now > from && ours === now - from ? now : from;
}

/** Mark the version this capture left on the page, in the write's transaction (assertCaptureInOrder ran in it). */
export async function markCapture(tx: Engine, place: CapturePlace, written: PutResult): Promise<void> {
  if (written.held) return;
  await tx.query(
    `UPDATE page_versions SET capture_accepted_at = $2::text::timestamptz, capture_id = $3, capture_wrote = $4 OR COALESCE(capture_wrote, FALSE)
      WHERE slug = $1 AND version_n = $5`,
    [written.slug, place.at, place.id, written.changed, written.version_n],
  );
}
