/**
 * The pages that went because their items were deleted at the provider, and a
 * person bringing them back while they are only soft-deleted.
 *
 * What went because a person said so (of those no longer to be opened, a
 * folder change, a container left out, a page deleted by hand) is not among
 * them. A page brought back is restored as page_restore does, and its item is
 * marked as one a person kept (keepHeld): no listing takes the page away
 * again, until the item is seen or changes at the provider. Each page goes in
 * its own transaction, so a stop leaves the rest as they were, for the next
 * request.
 */
import { randomUUID } from "node:crypto";
import { PAGE_SOFT_DELETE_TTL_HOURS } from "../destructive-guard.ts";
import type { Engine } from "../engine/interface.ts";
import { PAGE_MIRROR_JOB_KIND } from "../jobs/kinds.ts";
import { Queue } from "../jobs/queue.ts";
import type { EmbedFn } from "../indexer.ts";
import type { Storage } from "../storage.ts";
import { UPSTREAM_DELETE_WRITER } from "../synthesis/concepts.ts";
import type { ConnectorAccount } from "./accounts.ts";
import { restoreWithParts } from "./containers.ts";
import { idDigest, KEPT, MASS_DELETE, NOT_LEFT_OUT, RunEnded, type HeldSet } from "./sync-store.ts";

type Owned = Pick<ConnectorAccount, "id" | "source_id">;

export interface RemovedUpstream extends HeldSet {
  /** When the first of them cannot be restored any more. */
  until: Date;
  /** The pages, the one with the least time left first. */
  slugs: string[];
}

/** An item whose page went for its deletion at the provider alone. */
const WENT = `deleted_upstream_at IS NOT NULL AND held_reason IS NULL AND scope_revision IS NULL AND proof_state IS NULL AND ${NOT_LEFT_OUT}`;

/** The account's pages that can still be brought back; null when there is none. */
export async function removedUpstream(engine: Engine, account: Owned, now: Date = new Date()): Promise<RemovedUpstream | null> {
  const ttl = PAGE_SOFT_DELETE_TTL_HOURS * 3_600_000;
  const r = await engine.query<{ slug: string; deleted_at: string | Date }>(
    // scope: operator-only the one account the caller may act on; page names stay on the server
    `SELECT DISTINCT p.slug, p.deleted_at FROM connector_items JOIN pages p ON p.slug = page_slug
      WHERE account_id = $1 AND p.source_id = $2 AND p.deleted_at > $3 AND ${WENT}
        AND (SELECT v.written_by FROM page_versions v WHERE v.slug = p.slug ORDER BY v.version_n DESC LIMIT 1) = '${UPSTREAM_DELETE_WRITER}'
      ORDER BY p.deleted_at, p.slug`,
    [account.id, account.source_id, new Date(now.getTime() - ttl).toISOString()],
  );
  if (r.rows.length === 0) return null;
  const slugs = r.rows.map((x) => x.slug);
  return { count: slugs.length, digest: idDigest(slugs), until: new Date(new Date(r.rows[0]!.deleted_at).getTime() + ttl), slugs };
}

/**
 * Bring back the pages `shown`, at least one, until `deadline` (Date.now()):
 * how many came back, and which of them are left for another call. Null, with
 * nothing changed, when they are not the pages shown any more. `mine` locks
 * the account and says whether it is still the caller's.
 */
export async function bringBackRemoved(
  storage: Storage, account: Owned & Pick<ConnectorAccount, "provider">, shown: HeldSet,
  opts: { deadline: number; mine: (tx: Engine) => Promise<boolean>; now?: Date; embedFn?: EmbedFn },
): Promise<{ restored: number; left: HeldSet } | null> {
  const engine = storage.engine();
  const due = await removedUpstream(engine, account, opts.now);
  if (due === null || due.count !== shown.count || due.digest !== shown.digest) return null;
  const by = { writtenBy: `connector-${account.provider}`, ...(opts.embedFn ? { embedFn: opts.embedFn } : {}) };
  const left = new Set(due.slugs);
  let restored = 0;
  for (const slug of due.slugs) {
    if (restored > 0 && Date.now() >= opts.deadline) break;
    try {
      // The pages are locked first, then the account, then the item (lock order: sync-engine's `lost`).
      const { found, unsearchable } = await restoreWithParts(storage, { sourceId: account.source_id, provider: account.provider }, slug, by, async (tx) => {
        if (!(await opts.mine(tx))) throw new RunEnded();
        const live = await tx.query(
          // scope: operator-only the page the caller locked
          `SELECT 1 FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug]);
        const kept = await tx.query(
          `UPDATE connector_items SET held_reason = '${MASS_DELETE}', held_until = NULL, proof_state = '${KEPT}'
            WHERE account_id = $1 AND page_slug = $2 AND ${WENT} RETURNING external_id`, [account.id, slug]);
        // Seen again or brought back meanwhile, or closed to writes: it stays as it is.
        if (live.rows.length === 0 || kept.rows.length === 0) throw new RunEnded();
      });
      if (found) restored++;
      left.delete(slug);
      // No sync reads the item again, so the job queue retries what search could not take in.
      for (const s of unsearchable) {
        await new Queue(engine).enqueue({ kind: PAGE_MIRROR_JOB_KIND, payload: { slug: s, remote: true }, id: `page_mirror:${account.source_id}:${s}:${randomUUID()}`, timeoutMs: 300_000 });
      }
    } catch (e) {
      if (e instanceof RunEnded) continue;
      // A full brain refuses the rest as well. What is back is told first; the next request meets this again and says why.
      if (restored > 0) break;
      throw e;
    }
  }
  return { restored, left: { count: left.size, digest: idDigest([...left]) } };
}
