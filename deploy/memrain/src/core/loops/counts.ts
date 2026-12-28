/**
 * How many conversations and mail threads the promises extractor read in the
 * last days and how many promises it left out, over the owner's own sources. In
 * a database moved over from Memrain Pro, what another member holds or feeds is
 * left out.
 *
 * A scan row holds a page's newest reading only, so a page read twice in the
 * window counts once, with what its last reading left out.
 */
import type { Engine } from "../engine/interface.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { holderSql } from "../speaker-owner.ts";
import { DROP_REASONS } from "./extract.ts";

export const COUNT_DAYS = 7;

export interface PromiseCounts {
  days: number;
  /** Conversations and mail threads read. */
  read: number;
  left_out: number;
  /** Left out by reason, the most frequent first. */
  reasons: Array<{ reason: typeof DROP_REASONS[number]; count: number }>;
}

export async function promiseCounts(engine: Pick<Engine, "query">): Promise<PromiseCounts> {
  const owner = await ownerMemberId(engine);
  const r = await engine.query<{ read: number; dropped: unknown }>(
    // scope: upstream bound to the owner: the sources they hold and those no member holds or connected into
    `WITH mine AS (
       SELECT s.source_id FROM (
         SELECT d.source_id, ${holderSql("d.source_id")} AS holder
           FROM (SELECT DISTINCT source_id FROM loop_extract_scans WHERE scanned_at >= now() - make_interval(days => $2)) d) s
        WHERE s.holder = $1
           OR (s.holder IS NULL AND (s.source_id = 'default'
               OR NOT EXISTS (SELECT 1 FROM connector_accounts a WHERE a.source_id = s.source_id AND a.member_id IS NOT NULL))))
     SELECT count(*)::int AS read, COALESCE(jsonb_agg(x.dropped) FILTER (WHERE x.dropped <> '{}'), '[]') AS dropped
       FROM loop_extract_scans x JOIN mine USING (source_id)
      WHERE x.scanned_at >= now() - make_interval(days => $2)
        AND COALESCE((SELECT bool_or(a.member_id IS NULL OR a.member_id IS NOT DISTINCT FROM $1)
                                   FROM connector_items ci JOIN connector_accounts a ON a.id = ci.account_id
                                  WHERE ci.page_slug = x.page_slug AND a.source_id = x.source_id), true)`,
    [owner, COUNT_DAYS],
  );
  const rows = (Array.isArray(r.rows[0]?.dropped) ? r.rows[0]!.dropped : []) as Array<Record<string, unknown> | null>;
  // The column is free JSON: only the reasons this code writes count.
  const reasons = DROP_REASONS.map((reason) => ({
    reason,
    count: rows.reduce((n, d) => n + (Number.isSafeInteger(d?.[reason]) && (d![reason] as number) > 0 ? d![reason] as number : 0), 0),
  })).filter((x) => x.count > 0).sort((a, b) => b.count - a.count);
  return { days: COUNT_DAYS, read: Number(r.rows[0]?.read ?? 0), left_out: reasons.reduce((n, x) => n + x.count, 0), reasons };
}
