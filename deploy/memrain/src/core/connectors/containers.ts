/**
 * Leaving a container out of what an account reads: a chat, a channel, a
 * calendar, a SharePoint site, a repository, a shared drive. One rule for all
 * of them, whatever setting names the container; which items a container holds
 * the caller says (http/connector-containers.ts).
 *
 *   left out   Nothing of it is read from the save on: a run under way ends at
 *              its settings fence. Its pages are kept, or removed.
 *   kept       Its items are marked `left_out_kept`, so no listing takes them
 *              for deleted at the provider, and nothing asks about one whose
 *              deletion waited before. Taken back, that one is asked about anew.
 *   removed    Its items become confirmed deletions marked `left_out_removed`,
 *              in the transaction that saves the choice and only when as many
 *              pages go as the person was shown. applyRemovals then deletes the
 *              pages, a recoverable soft delete; what it does not get to (it was
 *              interrupted, or out of time) the next sync applies like any other
 *              confirmed deletion.
 *   taken back `left_out_removed` becomes `left_out_back`; the next run brings
 *              those pages back before it reads anything (restoreTakenBack), then
 *              the stream lists the account's history again. A container whose
 *              pages were kept goes on from its cursor; one with no page left
 *              is forgotten, cursor and all, and read like a new one.
 *
 * A page an item outside the container is stored as too is not the container's
 * to remove: only the item's claim on it ends. An item held by a folder change
 * (`scope_revision`) is left alone: only that change's confirm settles it.
 */
import type { Engine } from "../engine/interface.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import type { EmbedFn } from "../indexer.ts";
import { mirrorPage } from "../page-index.ts";
import { reconcileFactsForPage } from "../facts-reconcile.ts";
import { OperationError } from "../operation-error.ts";
import { getPage, lockPageSlugs, restorePage } from "../pages.ts";
import type { Storage } from "../storage.ts";
import type { ConnectorAccount } from "./accounts.ts";
import { BACKFILL_DONE_KEY, BACKFILL_STARTED_KEY } from "./backfill.ts";
import { accountRef, refScope } from "./model.ts";
import { olderStream } from "./older.ts";
import { softDeleteUpstreamPage, type ConnectorScope } from "./retention.ts";
import {
  claimDelete, DELETE_APPLYING, DELETE_CONFIRMED, DELETE_PENDING, ENRICH_PENDING, KEPT, LEFT_OUT_BACK, LEFT_OUT_KEPT, LEFT_OUT_MARKS, LEFT_OUT_REMOVED,
  LEFT_OUT_REMOVED_RETAINED, MASS_DELETE, pageSharedByLiveItem, readCursor, recordDeleteApplied, releaseItemHolds, refreshHeldNotice, RETENTION_KEPT, RunEnded, unclaimDelete, writeCursor,
} from "./sync-store.ts";

/** The items of one or more containers of an account. */
export interface ContainerMatch {
  /** Every item whose id starts with one of these, up to its first `:` or to its last `:` or `#`. */
  prefixes: string[];
  /** Items by their exact ids: what a container that cannot be read is held under. */
  ids: string[];
  /** Google Drive files whose page names one of these shared drives; their ids do not. */
  driveIds?: string[];
  /** Teams transcripts filed under an event of the matched calendars, and of no other, belong to them too. */
  transcripts?: boolean;
}

export interface ContainerCount {
  /** Stored pages that come from the containers alone. */
  pages: number;
  /** Items of theirs whose removal is confirmed but not done yet. */
  removing: number;
}

/** The account's pages are found by its own ref, as in softDeleteUpstreamPage. */
function ownScope(account: ConnectorAccount): ConnectorScope {
  return { sourceId: account.source_id, accountRef: accountRef(account.account_label, account.provider, refScope(account.config)) };
}

/** Live, and not waiting for a folder change's confirm. */
const LIVE = `live AND NOT scoped AND page_slug IS NOT NULL`;
/** Gone at the provider, its deletion still waiting for an answer. */
const WAITING = `NOT live AND NOT scoped AND page_slug IS NOT NULL AND held_reason IN ('${DELETE_PENDING}', '${MASS_DELETE}')`;
const BEING_REMOVED = `NOT scoped AND held_reason IN ('${DELETE_CONFIRMED}', '${DELETE_APPLYING}')`;
/** Taken back a moment ago and not brought back yet: left out again, it is out as it was. */
const STILL_OUT = `back AND NOT stored`;

/** Which items the containers name, as a condition on connector_items `ci` and the page `p` each is stored as. */
function namedSql(match: ContainerMatch, arg: (v: unknown, type: string) => string): string {
  const any = [`ci.external_id IN (SELECT unnest(${arg(match.ids, "text[]")}))`];
  if (match.prefixes.length > 0) {
    // Each item is looked up by its own two possible prefixes, never compared with every one named.
    const named = `IN (SELECT unnest(${arg(match.prefixes, "text[]")}))`;
    any.push(`split_part(ci.external_id, ':', 1) || ':' ${named}`, `COALESCE(substring(ci.external_id FROM '^.*[:#]'), '') ${named}`);
  }
  if (match.driveIds !== undefined && match.driveIds.length > 0) {
    any.push(`COALESCE(p.compiled_truth->>'drive_id', '') IN (SELECT unnest(${arg(match.driveIds, "text[]")}))`);
  }
  return `(${any.join(" OR ")})`;
}

/**
 * The items of the containers, one row each: `shared`, an item outside them is
 * stored as its page too (a live one, or one whose deletion still waits for an
 * answer that may keep it), and `stored`, its page is there now, written by
 * this account's connector. One pass over the account's items, compared by
 * window: joined with themselves they take minutes on an account the database
 * has no statistics of yet. Without `flags`, for a caller who needs neither,
 * both are false and the pass is a plain one.
 */
function contentsQuery(account: ConnectorAccount, match: ContainerMatch, flags = true): { sql: string; args: unknown[] } {
  const args: unknown[] = [account.id];
  const arg = (v: unknown, type: string): string => `$${args.push(v)}::${type}`;
  const scope = ownScope(account);
  const transcripts = match.transcripts === true;
  // scope: operator-only the one account the caller named, its items and the pages they point at
  let sql = `SELECT ci.external_id, ci.page_slug, ci.deleted_upstream_at IS NULL AS live, ci.held_reason, ci.fail_count > 0 AS failing,
      (ci.scope_revision IS NOT NULL AND ci.held_reason IS NOT NULL) AS scoped, ci.last_error IS NOT DISTINCT FROM '${LEFT_OUT_BACK}' AS back,
      COALESCE(p.source_id = ${arg(scope.sourceId, "text")} AND p.deleted_at IS NULL AND p.compiled_truth->>'origin' = 'connector'
        AND p.compiled_truth->>'account' = ${arg(scope.accountRef, "text")}, false) AS stored,
      ${transcripts ? `CASE WHEN left(ci.external_id, 11) = 'transcript:' THEN p.compiled_truth->>'calendar_event' END` : "NULL::text"} AS event,
      ${namedSql(match, arg)} AS inside
    FROM connector_items ci LEFT JOIN pages p ON p.slug = ci.page_slug WHERE ci.account_id = $1`;
  if (!flags && !transcripts) {
    return { sql: `SELECT external_id, page_slug, live, held_reason, failing, scoped, back, false AS stored, false AS shared FROM (${sql}) c WHERE inside`, args };
  }
  const compared = (from: string): string => `SELECT i.*, page_slug IS NOT NULL AND COALESCE(
      bool_or(NOT inside AND (live OR held_reason IN ('${DELETE_PENDING}', '${MASS_DELETE}'))) OVER (PARTITION BY page_slug COLLATE "C"), false) AS shared FROM (${from}) i`;
  if (transcripts) {
    sql = `SELECT external_id, page_slug, live, held_reason, failing, scoped, back, stored,
        inside OR (event IS NOT NULL AND bool_or(inside AND NOT shared) OVER (PARTITION BY COALESCE(event, page_slug) COLLATE "C")) AS inside FROM (${compared(sql)}) e`;
  }
  return { sql: `SELECT external_id, page_slug, live, held_reason, failing, scoped, back, stored, shared FROM (${compared(sql)}) c WHERE inside`, args };
}

/** The containers' items as they are now, in a table of the transaction: the steps of a save work on it in the database. */
async function listContents(tx: Engine, account: ConnectorAccount, match: ContainerMatch, flags = true): Promise<void> {
  const { sql, args } = contentsQuery(account, match, flags);
  await tx.query(`CREATE TEMP TABLE IF NOT EXISTS container_items (external_id text PRIMARY KEY, page_slug text, live boolean, held_reason text, failing boolean,
                    scoped boolean, back boolean, stored boolean, shared boolean) ON COMMIT DROP`);
  await tx.query(`DELETE FROM container_items`);
  await tx.query(`INSERT INTO container_items ${sql}`, args);
  await tx.query(`ANALYZE container_items`);
}

const COUNTED = `SELECT count(DISTINCT page_slug) FILTER (WHERE ((${LIVE}) OR (${WAITING})) AND stored AND NOT shared)::int AS pages,
                        count(*) FILTER (WHERE ${BEING_REMOVED})::int AS removing`;
const counted = ({ pages, removing }: ContainerCount): ContainerCount => ({ pages: Number(pages), removing: Number(removing) });

/** How many stored pages come only from the containers: what removing them takes, and the number the person confirms. */
export async function previewContainers(engine: Engine, account: ConnectorAccount, match: ContainerMatch): Promise<ContainerCount> {
  const { sql, args } = contentsQuery(account, match);
  return counted((await engine.query<ContainerCount>(`${COUNTED} FROM (${sql}) AS found`, args)).rows[0]!);
}

/**
 * Leave the containers out, inside the transaction that saves the choice (or,
 * for containers left out before, that holds the account's row). Without
 * `remove` their pages stay. With it the pages are confirmed for deletion:
 * null, and nothing written, when `remove.count` is not how many go now.
 */
export async function leaveContainersOut(
  tx: Engine, account: ConnectorAccount, match: ContainerMatch, now: Date, remove?: { count: number },
): Promise<{ removing: string[] } | null> {
  await listContents(tx, account, match);
  if (remove !== undefined && counted((await tx.query<ContainerCount>(`${COUNTED} FROM container_items`)).rows[0]!).pages !== remove.count) return null;
  // Nothing of a container left out is tried again, and none of it counts as failing.
  const failing = await tx.query<{ external_id: string }>(
    `SELECT external_id FROM container_items WHERE live AND NOT scoped AND NOT (${STILL_OUT}) AND (failing OR held_reason IS NOT NULL)`);
  await releaseItemHolds(tx, account.id, failing.rows.map((r) => r.external_id));
  // Of a page another item has too, only the claim ends. Links and people still to be done are done over when the item is read again.
  await tx.query(
    `UPDATE connector_items ci SET
        external_version = CASE WHEN ci.last_error = '${ENRICH_PENDING}' THEN NULL ELSE ci.external_version END,
        last_error = CASE WHEN NOT f.goes THEN '${LEFT_OUT_KEPT}' WHEN ci.held_reason = '${RETENTION_KEPT}' THEN '${LEFT_OUT_REMOVED_RETAINED}' ELSE '${LEFT_OUT_REMOVED}' END,
        deleted_upstream_at = CASE WHEN f.goes THEN $2::timestamptz ELSE ci.deleted_upstream_at END,
        held_reason = CASE WHEN NOT f.goes THEN ci.held_reason WHEN f.stored AND NOT f.shared THEN '${DELETE_CONFIRMED}' END,
        held_until = CASE WHEN f.goes THEN NULL ELSE ci.held_until END,
        scope_revision = NULL
       FROM (SELECT external_id, stored, shared, (${STILL_OUT}) OR (stored AND $3::boolean) AS goes FROM container_items WHERE ${LIVE}) f
      WHERE ci.account_id = $1 AND ci.external_id = f.external_id`,
    [account.id, now.toISOString(), remove !== undefined],
  );
  if (remove === undefined) {
    // One gone at the provider and not removed yet keeps its page with the rest: nothing asks about it, or deletes it, while it is left out.
    await tx.query(
      `UPDATE connector_items ci SET held_reason = '${MASS_DELETE}', last_error = '${LEFT_OUT_KEPT}' FROM (SELECT external_id FROM container_items WHERE ${WAITING}) f
        WHERE ci.account_id = $1 AND ci.external_id = f.external_id`, [account.id]);
    await refreshHeldNotice(tx, account.id, now);
    return { removing: [] };
  }
  // Gone at the provider already: removed with the rest, but nothing to take back.
  await tx.query(
    `UPDATE connector_items ci SET held_reason = CASE WHEN NOT f.shared THEN '${DELETE_CONFIRMED}' END
       FROM (SELECT external_id, shared FROM container_items WHERE ${WAITING}) f
      WHERE ci.account_id = $1 AND ci.external_id = f.external_id`, [account.id]);
  await refreshHeldNotice(tx, account.id, now);
  const removing = await tx.query<{ external_id: string }>(
    `SELECT external_id FROM container_items WHERE (${LIVE} AND stored AND NOT shared) OR (${WAITING} AND NOT shared) OR (${BEING_REMOVED})`);
  return { removing: removing.rows.map((r) => r.external_id) };
}

/** Whether the account has no item of any of these containers: nothing to take back one by one. */
export async function holdsNothing(tx: Engine, account: ConnectorAccount, match: ContainerMatch): Promise<boolean> {
  const args: unknown[] = [account.id];
  const named = namedSql(match, (v, type) => `$${args.push(v)}::${type}`);
  // scope: operator-only the one account the caller named
  return (await tx.query(`SELECT 1 FROM connector_items ci LEFT JOIN pages p ON p.slug = ci.page_slug WHERE ci.account_id = $1 AND ${named} LIMIT 1`, args)).rows.length === 0;
}

/**
 * Read the containers again, inside the transaction that saves the choice, and
 * how the caller goes on: `empty`, no page of theirs is left, their items are
 * forgotten and their streams start as new ones (forgetStreams); `removed`,
 * the next run restores the pages first (restoreTakenBack), and the streams
 * list the account's history again (listAgain), which writes what the purge or
 * the deletion took beside the page; `kept`, nothing was deleted and they go
 * on from their cursors.
 */
export async function takeContainersBack(tx: Engine, account: ConnectorAccount, match: ContainerMatch): Promise<"empty" | "removed" | "kept"> {
  // A save may take back many containers one by one, so each is one plain pass.
  await listContents(tx, account, match, false);
  // scope: operator-only the pages of the one account the caller locked; a deleted page counts until it is purged
  const { rows: left } = await tx.query(`SELECT 1 FROM container_items f JOIN pages p ON p.slug = f.page_slug LIMIT 1`);
  if (left.length === 0) {
    await tx.query(`DELETE FROM connector_items ci USING container_items f WHERE ci.account_id = $1 AND ci.external_id = f.external_id AND NOT f.scoped`, [account.id]);
    return "empty";
  }
  const { rows } = await tx.query<{ removed: boolean }>(
    `WITH back AS (
       UPDATE connector_items ci SET
          deleted_upstream_at = CASE WHEN ci.last_error = '${LEFT_OUT_KEPT}' THEN ci.deleted_upstream_at END,
          held_reason = CASE ci.last_error WHEN '${LEFT_OUT_KEPT}' THEN ci.held_reason WHEN '${LEFT_OUT_REMOVED_RETAINED}' THEN '${RETENTION_KEPT}' END,
          last_error = CASE WHEN ci.last_error <> '${LEFT_OUT_KEPT}' THEN '${LEFT_OUT_BACK}' END,
          held_until = NULL, proof_tries = 0, proof_state = CASE WHEN ci.proof_state = '${KEPT}' THEN ci.proof_state END
         FROM container_items f
        WHERE ci.account_id = $1 AND ci.external_id = f.external_id AND NOT f.scoped AND ci.last_error IN (${LEFT_OUT_MARKS})
        RETURNING ci.last_error IS NOT NULL AS removed)
     SELECT COALESCE(bool_or(removed), false) AS removed FROM back`,
    [account.id],
  );
  return rows[0]!.removed ? "removed" : "kept";
}

/**
 * Have `streams` read their whole window again. One whose cursor dates its
 * last full listing (calendars, SharePoint) finds that listing due, and at its
 * end what went at the provider meanwhile; any other starts as a new one.
 */
export async function listAgain(tx: Engine, accountId: string, streams: readonly string[]): Promise<void> {
  for (const stream of streams) {
    const stored = await readCursor(tx, accountId, stream);
    let cursor: unknown = null;
    try {
      cursor = JSON.parse(stored ?? "null");
    } catch { /* a bare token: no listing is dated */ }
    if (typeof cursor === "object" && cursor !== null && typeof (cursor as { listedAt?: unknown }).listedAt === "string") {
      const { wholeAt: _wholeAt, ...rest } = cursor as Record<string, unknown>;
      await writeCursor(tx, accountId, stream, JSON.stringify({ ...rest, listedAt: new Date(0).toISOString() }));
    } else await forgetStreams(tx, accountId, [stream]);
  }
}

/** Forget how far `streams` were read, their older loads and first listings included: the next run starts each as a new one. */
export async function forgetStreams(tx: Engine, accountId: string, streams: readonly string[]): Promise<void> {
  if (streams.length === 0) return;
  await tx.query(`DELETE FROM connector_cursors WHERE account_id = $1 AND stream = ANY($2::text[])`, [accountId, [...streams, ...streams.map(olderStream)]]);
  const less = (key: string): string => `CASE WHEN jsonb_typeof(config -> '${key}') = 'object' THEN jsonb_build_object('${key}', (config -> '${key}') - $2::text[]) ELSE '{}'::jsonb END`;
  await tx.query(
    // scope: operator-only the one account whose row the caller locked
    `UPDATE connector_accounts SET config = config || ${less(BACKFILL_DONE_KEY)} || ${less(BACKFILL_STARTED_KEY)}
      WHERE id = $1 AND 'object' IN (jsonb_typeof(config -> '${BACKFILL_DONE_KEY}'), jsonb_typeof(config -> '${BACKFILL_STARTED_KEY}'))`,
    [accountId, [...streams]],
  );
}

/**
 * Delete the pages of confirmed removals, one transaction each, until
 * `deadline` (Date.now()): how many pages went, and how many items are left
 * for another call or the next sync. A container taken back meanwhile keeps
 * what was not deleted yet.
 */
export async function applyRemovals(
  storage: Storage, account: ConnectorAccount, externalIds: readonly string[], deadline: number,
): Promise<{ removed: number; remaining: number }> {
  const engine = storage.engine();
  const scope = ownScope(account);
  const due = await engine.query<{ external_id: string; page_slug: string | null; held_reason: string }>(
    `SELECT external_id, page_slug, held_reason FROM connector_items
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND scope_revision IS NULL AND held_reason IN ('${DELETE_CONFIRMED}', '${DELETE_APPLYING}')
      ORDER BY external_id`,
    [account.id, [...externalIds]],
  );
  let removed = 0;
  let remaining = due.rows.length;
  for (const { external_id: externalId, page_slug: slug, held_reason: from } of due.rows) {
    if (Date.now() >= deadline) break;
    if (!(await claimDelete(engine, account.id, externalId, from))) {
      remaining--;
      continue;
    }
    if (slug !== null && !(await pageSharedByLiveItem(engine, account.id, slug, externalId))) {
      try {
        const r = await softDeleteUpstreamPage(storage, scope, { slug, externalId }, async (tx) => {
          const still = await tx.query(
            `SELECT 1 FROM connector_items WHERE account_id = $1 AND external_id = $2 AND held_reason = '${DELETE_APPLYING}' FOR UPDATE`, [account.id, externalId]);
          if (still.rows.length === 0) throw new RunEnded();
        });
        if (r.deleted && r.pages > 0) removed++;
      } catch (e) {
        if (e instanceof RunEnded) {
          remaining--;
          continue;
        }
        if (!(e instanceof OperationError)) throw e;
        await unclaimDelete(engine, account.id, externalId, from);
        continue;
      }
    }
    await recordDeleteApplied(engine, account.id, externalId);
    remaining--;
  }
  return { removed, remaining };
}

/**
 * Bring one soft-deleted page of the account's source back, its parts before
 * it, as page_restore does: nothing when it is `found` no more. `fence` runs
 * last in the transaction and keeps the page deleted by throwing. `unsearchable`:
 * those of the pages search could not take in again.
 */
export async function restoreWithParts(
  storage: Storage, account: { sourceId: string; provider: string }, slug: string, by: { writtenBy: string; embedFn?: EmbedFn }, fence: (tx: Engine) => Promise<void>,
): Promise<{ found: boolean; unsearchable: string[] }> {
  const engine = storage.engine();
  const pages = await engine.query<{ slug: string }>(
    // scope: operator-only the account's own source; a part deleted on its own earlier keeps its own time and stays deleted
    `SELECT p.slug FROM pages p JOIN pages top ON top.slug = $1 AND top.source_id = $2
      WHERE p.source_id = $2 AND (p.slug = $1 OR (p.compiled_truth->>'part_of' = $1 AND (p.deleted_at IS NULL OR p.deleted_at = top.deleted_at)))
      ORDER BY p.slug = $1, p.slug`,
    [slug, account.sourceId],
  );
  const slugs = pages.rows.map((p) => p.slug);
  if (slugs.length === 0) return { found: false, unsearchable: [] };
  const restored = await deadlockSafeTransaction(engine, async (tx) => {
    await lockPageSlugs(tx, ...slugs);
    const done = new Set<string>();
    for (const s of slugs) if ((await restorePage(storage, s, by.writtenBy, account.sourceId, { tx })).restored) done.add(s);
    await fence(tx);
    return done;
  });
  const unsearchable: string[] = [];
  for (const s of slugs) {
    const page = await getPage(storage, s);
    if (page === null) continue;
    if (restored.has(s)) await reconcileFactsForPage(storage, s, page.content_hash, page.source_id);
    const mirrored = await mirrorPage(storage, page, { remote: true, timingLabel: `connector_${account.provider}`, ...(by.embedFn ? { embedFn: by.embedFn } : {}) });
    if (!mirrored) unsearchable.push(s);
  }
  return { found: true, unsearchable };
}

/**
 * At the start of a sync run: bring back the soft-deleted pages of containers
 * the account reads again, a page's parts before the page, as page_restore
 * does. Each item is written again when it is listed: a page purged since comes
 * new, and a restored one gets its links and chronicle rows, which went with
 * the deletion. Stops when the run may not go on (`holds`), or when a
 * page is refused (a full brain); the rest waits for the next run.
 */
export async function restoreTakenBack(
  storage: Storage,
  account: { id: string; sourceId: string; provider: string },
  run: { holds(): Promise<boolean>; writtenBy: string; embedFn?: EmbedFn },
): Promise<void> {
  const engine = storage.engine();
  const due = await engine.query<{ external_id: string; page_slug: string }>(
    `SELECT external_id, page_slug FROM connector_items
      WHERE account_id = $1 AND last_error = '${LEFT_OUT_BACK}' AND deleted_upstream_at IS NULL AND page_slug IS NOT NULL ORDER BY external_id`,
    [account.id],
  );
  const settle = (externalId: string, purged: boolean) => engine.query(
    `UPDATE connector_items SET last_error = NULL, external_version = NULL,
            content_hash = CASE WHEN $3::boolean THEN NULL ELSE content_hash END
      WHERE account_id = $1 AND external_id = $2 AND last_error = '${LEFT_OUT_BACK}'`,
    [account.id, externalId, purged],
  );
  /** Last in the transaction that restores (lock order: sync-engine's `lost`): a pause, or a container left out again meanwhile, brings nothing back. */
  const stillBack = async (tx: Engine, externalId: string): Promise<void> => {
    // scope: operator-only the one account the run syncs
    const reads = await tx.query(`SELECT 1 FROM connector_accounts WHERE id = $1 AND enabled AND status = 'active' FOR UPDATE`, [account.id]);
    const back = await tx.query(
      `SELECT 1 FROM connector_items WHERE account_id = $1 AND external_id = $2 AND last_error = '${LEFT_OUT_BACK}' AND deleted_upstream_at IS NULL FOR UPDATE`, [account.id, externalId]);
    if (reads.rows.length === 0 || back.rows.length === 0) throw new RunEnded();
  };
  for (const { external_id: externalId, page_slug: slug } of due.rows) {
    if (!(await run.holds())) return;
    let back: Awaited<ReturnType<typeof restoreWithParts>>;
    try {
      back = await restoreWithParts(storage, account, slug, run, (tx) => stillBack(tx, externalId));
    } catch (e) {
      if (e instanceof RunEnded) return;
      if (!(e instanceof OperationError)) throw e;
      console.warn(`[connector_sync] account ${account.id}: a page taken back could not be restored (${e.code}); the next run goes on`);
      return;
    }
    // Search finds the page again; a mirror that failed is tried again by the next run.
    if (back.unsearchable.length === 0) await settle(externalId, !back.found);
  }
}
