/**
 * The facts a page's facts table put into the ledger follow the page when it is
 * deleted, restored, written again or purged. Each step runs inside the
 * transaction that changes the page, under its slug lock, so a crash leaves
 * both or neither. A fact stated elsewhere (no `source_markdown_slug`) is not
 * touched: its page being deleted hides it already.
 *
 * `page_delete` is a mark, not the owner's forget: the claim is not withdrawn.
 */
import type { Engine } from "./engine/interface.ts";
import { carryFactWithdrawals } from "./fact-withdrawals.ts";

/** The page is deleted: its live facts are marked and stop being read. Returns their ids. */
export async function retirePageFacts(tx: Engine, slug: string): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    // scope: upstream the page the caller locked and judged; a slug names one page brain-wide
    `UPDATE entity_facts SET forgotten_at = NOW(), forgotten_cause = 'page_delete', forgotten_reason = 'page deleted: ' || $1::text
      WHERE source_markdown_slug = $1 AND forgotten_at IS NULL RETURNING id::text AS id`,
    [slug],
  );
  return rows.map(r => r.id);
}

/** The page is back: so are the facts its deletion marked, except a claim forgotten meanwhile. */
export async function restorePageFacts(tx: Engine, slug: string): Promise<void> {
  const { rows } = await tx.query(
    // scope: upstream the page the caller locked and judged; a slug names one page brain-wide
    `UPDATE entity_facts SET forgotten_at = NULL, forgotten_cause = NULL, forgotten_reason = NULL
      WHERE source_markdown_slug = $1 AND forgotten_cause = 'page_delete' RETURNING id`,
    [slug],
  );
  // The withdrawal check runs on insert only, so it is made here for the rows that came back.
  if (rows.length > 0) await carryFactWithdrawals(tx, slug, slug, null);
}

/** The page is purged, or its slug holds a new page now: the marked facts go. Returns their ids. */
export async function dropRetiredPageFacts(tx: Engine, slugs: readonly string[]): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(
    // scope: upstream the pages the caller locked and judged; a slug names one page brain-wide
    `DELETE FROM entity_facts WHERE source_markdown_slug = ANY($1::text[]) AND forgotten_cause = 'page_delete' RETURNING id::text AS id`,
    [[...slugs]],
  );
  return rows.map(r => r.id);
}

/**
 * A new page is written on a deleted page's name: it starts with its own rows.
 * The deleted page's facts go, its table takes leave the index (rows and grades
 * stay), and what was asked about its rows is closed: an identical row on the
 * new page is not the one the owner would be deciding about.
 */
export async function leaveDeletedPageRows(tx: Engine, slug: string, by: string | null): Promise<void> {
  await dropRetiredPageFacts(tx, [slug]);
  // scope: upstream the page the caller locked and judged; a slug names one page brain-wide
  await tx.query(`UPDATE synth_takes SET active = false WHERE source_ref = $1 AND row_num IS NOT NULL AND active`, [slug]);
  // scope: upstream the page the caller locked and judged; its own open proposals
  await tx.query(
    `UPDATE trust_proposals SET status = 'stale', decided_at = NOW(), decided_by = $2, proposed_row = NULL
      WHERE page_slug = $1 AND guard = 'page_row' AND status = 'pending'`,
    [slug, by ?? "operator"],
  );
}
