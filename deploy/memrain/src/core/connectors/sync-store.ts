/**
 * Storage for the connector sync engine (migration 153): per-stream cursors,
 * the provider item → page map with failure counts and holds, and the notices
 * an owner sees.
 *
 * Every timestamp is passed in by the caller, so a run's notion of "now" is
 * one clock, and tests can drive it.
 *
 * `held_reason` carries three kinds of hold:
 *   - an item hold: an error code; the item failed `ITEM_HOLD_AFTER` runs in a
 *     row on the same version and waits out a back-off instead of blocking its
 *     stream's cursor. The held row is what names the item to fetch again once
 *     it is due (dueHeldItems), since its stream may never list it again;
 *   - a deletion state: `delete_pending` (seen deleted upstream, not applied
 *     yet), `mass_delete` (over the threshold, waiting for the owner) and
 *     `delete_confirmed` (the owner said yes; the next run applies it);
 *   - a retention state, for a live item whose page aged out of its window in
 *     a sweep past the mass-delete guard: `retention_held` (waiting for the
 *     owner), `retention_confirmed` (the owner said yes; the next sweep
 *     deletes it) and `retention_kept` (the owner said no; sweeps leave it
 *     until the item changes upstream, which clears every hold).
 *
 * `last_error` of a stored item can also say what became of the container it
 * lies in (a chat, a calendar, a shared drive), see containers.ts:
 * `left_out_kept`, `left_out_removed` (`left_out_removed_retained` for a page
 * that was `retention_kept`) and `left_out_back`.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { type ExtractLimits, refusalIsStale } from "../file-extract.ts";

export const DELETE_PENDING = "delete_pending";
export const MASS_DELETE = "mass_delete";
export const DELETE_CONFIRMED = "delete_confirmed";
/** Claimed by the run deleting it, so a folder save cannot release it under that run's feet. */
export const DELETE_APPLYING = "delete_applying";
export const RETENTION_HELD = "retention_held";
export const RETENTION_CONFIRMED = "retention_confirmed";
export const RETENTION_KEPT = "retention_kept";
export const RETENTION_STATES: readonly string[] = [RETENTION_HELD, RETENTION_CONFIRMED, RETENTION_KEPT];
/** Every hold that is not an item failing: none of these is retried, counted as held, or a hold code. */
export const DELETION_STATES: readonly string[] = [DELETE_PENDING, MASS_DELETE, DELETE_CONFIRMED, DELETE_APPLYING, ...RETENTION_STATES];

/** The item's container is left out and its page stays: what is not read any more is never taken for deleted. */
export const LEFT_OUT_KEPT = "left_out_kept";
/** The item's container was left out and its page removed with it, for as long as the person does not take it back. */
export const LEFT_OUT_REMOVED = "left_out_removed";
/** The same, of a page the person had said to keep past its window (`retention_kept`): that is said again when it comes back. */
export const LEFT_OUT_REMOVED_RETAINED = "left_out_removed_retained";
/** The marks of an item whose container is left out, in SQL. */
export const LEFT_OUT_MARKS = `'${LEFT_OUT_KEPT}', '${LEFT_OUT_REMOVED}', '${LEFT_OUT_REMOVED_RETAINED}'`;
/** The container is read again: the next run brings the page back before it reads anything (restoreTakenBack). */
export const LEFT_OUT_BACK = "left_out_back";

/** The account's current scope revision, in SQL; $1 is the account id. */
// scope: operator-only the sync worker and the operator's folder routes name the account by its own id
const CURRENT_SCOPE = `(SELECT COALESCE((config->>'drive_scope_revision')::int, 0) FROM connector_accounts WHERE id = $1)`;

/** Consecutive failed runs on one version before an item is held. */
export const ITEM_HOLD_AFTER = 3;
const HOUR_MS = 3_600_000;
/** Back-off of a held item by how many times it has failed: 1 h, 6 h, then a day. */
export function holdBackoffMs(failCount: number): number {
  if (failCount <= ITEM_HOLD_AFTER) return HOUR_MS;
  if (failCount === ITEM_HOLD_AFTER + 1) return 6 * HOUR_MS;
  return 24 * HOUR_MS;
}

/**
 * Failed tries at one version after which a held item is not read again on its
 * own (about a week of back-offs), by its id or when a listing names it. A new
 * version or the owner's retry starts them over; a provider outage is no try.
 */
export const HOLD_RETRY_MAX = 10;

const CODE_RE = /^[a-z0-9_]{1,40}$/;
/** An error code fit to store as a hold reason; never one of the deletion states. */
export function holdCode(code: string): string {
  return CODE_RE.test(code) && !DELETION_STATES.includes(code) ? code : "item_error";
}

/**
 * Run `fn` in the caller's transaction when `engine` is a transaction handle,
 * else in one of its own. Postgres refuses a nested transaction (PGLite joins it).
 */
export function inTransaction<T>(engine: Engine, fn: (tx: Engine) => Promise<T>): Promise<T> {
  return engine.root ? fn(engine) : engine.transaction(fn);
}

export type NoticeKind = "needs_reconnect" | "mass_delete_held" | "items_held" | "identity_changed";

export interface ItemRow {
  external_id: string;
  external_version: string | null;
  page_slug: string | null;
  dedupe_key: string | null;
  content_hash: string | null;
  deleted_upstream_at: Date | null;
  fail_count: number;
  held_reason: string | null;
  held_until: Date | null;
  /** Its page is stored, but its links, people and time are not done yet. */
  enrich_pending: boolean;
}

interface RawItemRow {
  external_id: string;
  external_version: string | null;
  page_slug: string | null;
  dedupe_key: string | null;
  content_hash: string | null;
  deleted_upstream_at: string | Date | null;
  fail_count: number | string;
  held_reason: string | null;
  held_until: string | Date | null;
  enrich_pending: boolean;
}

const toDate = (v: string | Date | null): Date | null => (v === null ? null : v instanceof Date ? v : new Date(v));

function toItem(r: RawItemRow): ItemRow {
  return {
    external_id: r.external_id,
    external_version: r.external_version,
    page_slug: r.page_slug,
    dedupe_key: r.dedupe_key,
    content_hash: r.content_hash,
    deleted_upstream_at: toDate(r.deleted_upstream_at),
    fail_count: Number(r.fail_count),
    held_reason: r.held_reason,
    held_until: toDate(r.held_until),
    enrich_pending: r.enrich_pending === true,
  };
}

/** The `last_error` of a stored item whose links and enrichment have not run through: a run cut off there does them again. */
export const ENRICH_PENDING = "enrich pending";

const ITEM_COLS = `external_id, external_version, page_slug, dedupe_key, content_hash, deleted_upstream_at,
                   fail_count, held_reason, held_until, (last_error IS NOT DISTINCT FROM '${ENRICH_PENDING}') AS enrich_pending`;

export async function readCursor(engine: Engine, accountId: string, stream: string): Promise<string | null> {
  const r = await engine.query<{ cursor: string }>(
    `SELECT cursor FROM connector_cursors WHERE account_id = $1 AND stream = $2`,
    [accountId, stream],
  );
  return r.rows[0]?.cursor ?? null;
}

export async function writeCursor(engine: Engine, accountId: string, stream: string, cursor: string, now: Date = new Date()): Promise<void> {
  await engine.query(
    `INSERT INTO connector_cursors (account_id, stream, cursor, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, stream) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at`,
    [accountId, stream, cursor, now.toISOString()],
  );
}

export async function getItem(engine: Engine, accountId: string, externalId: string): Promise<ItemRow | null> {
  const r = await engine.query<RawItemRow>(
    `SELECT ${ITEM_COLS} FROM connector_items WHERE account_id = $1 AND external_id = $2`,
    [accountId, externalId],
  );
  return r.rows[0] ? toItem(r.rows[0]) : null;
}

/**
 * The version each of `externalIds` is settled at: stored as a page, not
 * failing, not held (a retention hold rides on a settled item), not deleted
 * upstream. An adapter whose provider has no cheap change feed skips fetching
 * an item whose listed version matches.
 */
export async function settledItemVersions(engine: Engine, accountId: string, externalIds: readonly string[]): Promise<Map<string, string>> {
  if (externalIds.length === 0) return new Map();
  const r = await engine.query<{ external_id: string; external_version: string }>(
    `SELECT external_id, external_version FROM connector_items
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND external_version IS NOT NULL
        AND page_slug IS NOT NULL AND fail_count = 0 AND deleted_upstream_at IS NULL
        AND last_error IS DISTINCT FROM '${ENRICH_PENDING}'
        AND (held_reason IS NULL OR held_reason = ANY($3::text[]))`,
    [accountId, [...externalIds], [...RETENTION_STATES]],
  );
  return new Map(r.rows.map(row => [row.external_id, row.external_version]));
}

/** Those of `slugs` that still have a page (a deleted one keeps its page until it is purged; age deletes it at once). */
export async function livePages(engine: Engine, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const r = await engine.query<{ slug: string }>(
    // scope: operator-only pages of the one account this run syncs, by its items' own slugs
    `SELECT slug FROM pages WHERE slug = ANY($1::text[])`, [[...slugs]],
  );
  return new Set(r.rows.map((row) => row.slug));
}

/**
 * Of `externalIds`, those settled with their page still there, at any version:
 * what an older load leaves alone. Age deletes the page and leaves the item's row.
 */
export async function settledWithPage(engine: Engine, accountId: string, externalIds: readonly string[]): Promise<Set<string>> {
  const settled = await settledItemVersions(engine, accountId, externalIds);
  if (settled.size === 0) return new Set();
  const r = await engine.query<{ external_id: string }>(
    // scope: operator-only the one account this run syncs, by its id
    `SELECT ci.external_id FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug
      WHERE ci.account_id = $1 AND ci.external_id = ANY($2::text[])`,
    [accountId, [...settled.keys()]],
  );
  return new Set(r.rows.map(row => row.external_id));
}

/** Ids of the account's items stored as pages and not deleted upstream: what a deletion reconcile checks. */
export async function liveItemIds(engine: Engine, accountId: string): Promise<string[]> {
  const r = await engine.query<{ external_id: string }>(
    `SELECT external_id FROM connector_items
      WHERE account_id = $1 AND page_slug IS NOT NULL AND deleted_upstream_at IS NULL
      ORDER BY external_id`,
    [accountId],
  );
  return r.rows.map(row => row.external_id);
}

export interface ItemCopy {
  externalId: string;
  pageSlug: string;
  /** Whether the copy wrote the page itself, or only settled on it as a copy (no content hash). */
  wrote: boolean;
}

/** The account's other live items stored under `dedupeKey`: copies of the same event or message. */
export async function liveCopies(engine: Engine, accountId: string, dedupeKey: string, externalId: string): Promise<ItemCopy[]> {
  const r = await engine.query<{ external_id: string; page_slug: string; wrote: boolean }>(
    `SELECT external_id, page_slug, content_hash IS NOT NULL AS wrote FROM connector_items
      WHERE account_id = $1 AND dedupe_key = $2 AND external_id <> $3
        AND page_slug IS NOT NULL AND deleted_upstream_at IS NULL`,
    [accountId, dedupeKey, externalId],
  );
  return r.rows.map((row) => ({ externalId: row.external_id, pageSlug: row.page_slug, wrote: row.wrote === true }));
}

/** A copy of an event several of the account's items share, as sharedPageCopies reads it. */
export interface SharedCopy extends ItemCopy {
  version: string | null;
  dedupeKey: string;
  /** Not deleted upstream. */
  live: boolean;
  held: boolean;
}

/** The items stored under a `dedupeKey` that more than one item has, the deleted ones included, one list per key. */
export async function sharedPageCopies(engine: Engine, accountId: string): Promise<SharedCopy[][]> {
  const r = await engine.query<{ external_id: string; external_version: string | null; page_slug: string; dedupe_key: string; wrote: boolean; live: boolean; held: boolean }>(
    `SELECT external_id, external_version, page_slug, dedupe_key, content_hash IS NOT NULL AS wrote,
            deleted_upstream_at IS NULL AS live, held_reason IS NOT NULL AS held
       FROM connector_items
      WHERE account_id = $1 AND page_slug IS NOT NULL AND dedupe_key IN (
        SELECT dedupe_key FROM connector_items WHERE account_id = $1 AND page_slug IS NOT NULL GROUP BY dedupe_key HAVING COUNT(*) > 1)
      ORDER BY dedupe_key, external_id`,
    [accountId],
  );
  const groups = new Map<string, SharedCopy[]>();
  for (const row of r.rows) {
    const copies = groups.get(row.dedupe_key) ?? [];
    copies.push({
      externalId: row.external_id, version: row.external_version, pageSlug: row.page_slug, dedupeKey: row.dedupe_key,
      wrote: row.wrote === true, live: row.live === true, held: row.held === true,
    });
    groups.set(row.dedupe_key, copies);
  }
  return [...groups.values()];
}

/** Held items that never made a page, among them a calendar that could not be read at all. */
export async function heldWithoutPage(engine: Engine, accountId: string): Promise<ReadonlySet<string>> {
  const r = await engine.query<{ external_id: string }>(
    `SELECT external_id FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL AND page_slug IS NULL`,
    [accountId],
  );
  return new Set(r.rows.map((row) => row.external_id));
}

/** True when another item of the account, not deleted upstream, is stored as `pageSlug`. */
export async function pageSharedByLiveItem(engine: Engine, accountId: string, pageSlug: string, externalId: string): Promise<boolean> {
  const r = await engine.query(
    `SELECT 1 FROM connector_items
      WHERE account_id = $1 AND page_slug = $2 AND external_id <> $3 AND deleted_upstream_at IS NULL
      LIMIT 1`,
    [accountId, pageSlug, externalId],
  );
  return r.rows.length > 0;
}

export interface SettledItem {
  accountId: string;
  externalId: string;
  version: string | null;
  pageSlug: string;
  contentHash: string | null;
  dedupeKey: string | null;
  now: Date;
  /** Its links and enrichment still have to run: this version's failures so far stay counted until recordItemEnriched. */
  linksPending?: boolean;
  /** The item was fetched by its id, so no stream reads it again: it stays held and due until recordItemEnriched. */
  keepHold?: boolean;
  /** The page under its `dedupeKey` is this item's now: no other copy counts as having written it any more. */
  takesPage?: boolean;
}

/**
 * The item is in the brain as `pageSlug`: clear its failures, hold and any
 * deletion. Written again without a change of its own (the same version, or
 * one forgotten here), it stays `retention_kept`.
 */
export async function recordItemSettled(engine: Engine, s: SettledItem): Promise<void> {
  await engine.query(
    // One statement, so the page always has one writer on record, and an event without another copy costs nothing more.
    `WITH former AS (
       UPDATE connector_items SET content_hash = NULL
        WHERE $10::boolean AND account_id = $1 AND dedupe_key = $5 AND external_id <> $2 AND content_hash IS NOT NULL)
     INSERT INTO connector_items (account_id, external_id, external_version, page_slug, dedupe_key, content_hash,
                                  first_seen_at, last_seen_at, last_error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
     ON CONFLICT (account_id, external_id) DO UPDATE SET
       external_version = EXCLUDED.external_version, page_slug = EXCLUDED.page_slug,
       dedupe_key = EXCLUDED.dedupe_key, content_hash = EXCLUDED.content_hash,
       last_seen_at = EXCLUDED.last_seen_at, deleted_upstream_at = NULL,
       fail_count = CASE WHEN EXCLUDED.last_error IS NOT NULL
                          AND connector_items.external_version IS NOT DISTINCT FROM EXCLUDED.external_version
                         THEN connector_items.fail_count ELSE 0 END,
       last_error = EXCLUDED.last_error,
       held_reason = CASE WHEN $9 OR (connector_items.held_reason = '${RETENTION_KEPT}'
                                     AND COALESCE(connector_items.external_version = EXCLUDED.external_version, connector_items.external_version IS NULL))
                          THEN connector_items.held_reason END,
       held_until = CASE WHEN $9 THEN connector_items.held_until END`,
    [s.accountId, s.externalId, s.version, s.pageSlug, s.dedupeKey, s.contentHash, s.now.toISOString(), s.linksPending === true ? ENRICH_PENDING : null, s.keepHold === true, s.takesPage === true],
  );
}

/** The stored item's links and enrichment ran through (or its page is gone): its failures and its hold are over. */
export async function recordItemEnriched(engine: Engine, accountId: string, externalId: string): Promise<void> {
  await engine.query(
    `UPDATE connector_items SET fail_count = 0, last_error = NULL,
            held_reason = CASE WHEN held_reason = ANY($3::text[]) THEN held_reason END,
            held_until = CASE WHEN held_reason = ANY($3::text[]) THEN held_until END
      WHERE account_id = $1 AND external_id = $2 AND last_error = '${ENRICH_PENDING}'`,
    [accountId, externalId, [...DELETION_STATES]],
  );
}

/** Seen again unchanged. */
export async function touchItems(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<void> {
  if (externalIds.length === 0) return;
  await engine.query(
    `UPDATE connector_items SET last_seen_at = $3 WHERE account_id = $1 AND external_id = ANY($2::text[])`,
    [accountId, [...externalIds], now.toISOString()],
  );
}

/**
 * An item seen and left out by design (a type no extractor reads): no failure,
 * no hold, its reason kept as `skipped: <code>`. A row that points at a page
 * is left alone; the caller holds it instead.
 */
export async function recordItemSkipped(
  engine: Engine,
  f: { accountId: string; externalId: string; version: string; code: string; message: string; now: Date },
): Promise<void> {
  await engine.query(
    `INSERT INTO connector_items (account_id, external_id, external_version, fail_count, last_error, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, 0, $4, $5, $5)
     ON CONFLICT (account_id, external_id) DO UPDATE SET
       external_version = EXCLUDED.external_version, fail_count = 0, held_reason = NULL, held_until = NULL,
       last_error = EXCLUDED.last_error, last_seen_at = EXCLUDED.last_seen_at
     WHERE connector_items.page_slug IS NULL`,
    [f.accountId, f.externalId, f.version, `skipped: ${holdCode(f.code)}: ${f.message}`.slice(0, 500), f.now.toISOString()],
  );
}

/**
 * The reason an item was skipped at exactly this version, so an adapter can
 * skip it again without downloading it; null when it was not, or changed.
 */
export async function priorSkip(
  engine: Engine, accountId: string, externalId: string, version: string,
): Promise<{ code: string; message: string } | null> {
  const r = await engine.query<{ last_error: string | null }>(
    `SELECT last_error FROM connector_items
      WHERE account_id = $1 AND external_id = $2 AND external_version = $3 AND page_slug IS NULL
        AND fail_count = 0 AND held_reason IS NULL AND left(last_error, 9) = 'skipped: '`,
    [accountId, externalId, version],
  );
  const m = /^skipped: ([a-z0-9_]{1,40}): (.*)$/s.exec(r.rows[0]?.last_error ?? "");
  return m ? { code: m[1]!, message: m[2]! } : null;
}

/** Skips decided by the file's bytes alone: the same version always repeats them. */
const CONTENT_SKIPS: ReadonlySet<string> = new Set(["extract_encrypted", "extract_empty", "export_too_large"]);

/** The reason an oversize skip records: the cap it was measured against, so a raised cap reads the file again. */
export function oversizeSkipMessage(maxBytes: number): string {
  return `the file is larger than the extraction cap (${maxBytes} bytes)`;
}

/**
 * Whether a skip recorded at this version still holds without reading the
 * file: one decided by its bytes, or one measured against the extraction caps
 * in force now (oversize, no text before a cap). Anything else (a refused download, a malware flag, a declared
 * size) the listing says again on every run, so it is checked there instead.
 */
export function skipStillHolds(prior: { code: string; message: string }, limits: ExtractLimits): boolean {
  if (CONTENT_SKIPS.has(prior.code)) return true;
  // Decided by the bytes too, but only for the formats the extractor read then: one an update taught it is read again.
  if (prior.code === "extract_unsupported") return !refusalIsStale("unsupported", prior.message);
  if (prior.code === "extract_cut_short") return !refusalIsStale("cut_short", prior.message, limits);
  return prior.code === "oversize" && prior.message === oversizeSkipMessage(limits.maxBytes);
}

export interface FailureOutcome {
  failCount: number;
  held: boolean;
}

/**
 * Count one failed run for the item. A new version starts the count over and
 * drops an old hold (as in recordItemSettled, a version forgotten here is not
 * a new one to `retention_kept`). At `ITEM_HOLD_AFTER` the item is held with a back-off;
 * `holdNow` holds at once (a refusal no retry can change). `refused` leaves
 * the next try to the owner (HOLD_RETRY_MAX). An item marked left out loses
 * the mark: what a run still fetches lies in a container it reads (a file
 * moved to another drive). Only `enrich_failed` comes after the item was
 * settled, outside the run's fence: a mark it finds is newer, and stands.
 */
export async function recordItemFailure(
  engine: Engine,
  f: { accountId: string; externalId: string; version: string | null; code: string; message: string; now: Date; holdNow?: boolean; refused?: boolean },
): Promise<FailureOutcome> {
  const r = await engine.query<{ fail_count: number | string }>(
    `INSERT INTO connector_items (account_id, external_id, external_version, fail_count, last_error, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, 1, $4, $5, $5)
     ON CONFLICT (account_id, external_id) DO UPDATE SET
       fail_count = CASE WHEN connector_items.external_version IS NOT DISTINCT FROM EXCLUDED.external_version
                         THEN connector_items.fail_count + 1 ELSE 1 END,
       held_reason = CASE WHEN connector_items.external_version IS NOT DISTINCT FROM EXCLUDED.external_version
                            OR (connector_items.held_reason = '${RETENTION_KEPT}' AND connector_items.external_version IS NULL)
                          THEN connector_items.held_reason ELSE NULL END,
       held_until = CASE WHEN connector_items.external_version IS NOT DISTINCT FROM EXCLUDED.external_version
                         THEN connector_items.held_until ELSE NULL END,
       external_version = EXCLUDED.external_version,
       last_error = EXCLUDED.last_error, last_seen_at = EXCLUDED.last_seen_at
     WHERE NOT $6::boolean OR connector_items.last_error IS NULL OR connector_items.last_error NOT IN (${LEFT_OUT_MARKS})
     RETURNING fail_count`,
    [f.accountId, f.externalId, f.version, f.message.slice(0, 500), f.now.toISOString(), f.code === "enrich_failed"],
  );
  // Left out while the run worked on it: what the person chose for its page stands.
  if (r.rows.length === 0) return { failCount: 0, held: true };
  const failCount = Number(r.rows[0]!.fail_count);
  if (f.holdNow !== true && failCount < ITEM_HOLD_AFTER) return { failCount, held: false };
  await engine.query(
    `UPDATE connector_items SET held_reason = $3, held_until = $4, fail_count = GREATEST(fail_count, $5) WHERE account_id = $1 AND external_id = $2`,
    [f.accountId, f.externalId, holdCode(f.code), new Date(f.now.getTime() + holdBackoffMs(failCount)).toISOString(), f.refused === true ? HOLD_RETRY_MAX : 0],
  );
  return { failCount, held: true };
}

/**
 * Hold upstream deletions caused by the scope (a file moved into an excluded
 * folder) for the owner, tagged with scope change `revision`, like the relist
 * of that change does: they wait for its confirm, never for the guard's count.
 * The folder lies in a drive the run reads, so a mark that the item's container
 * is left out is over (recordItemFailure).
 */
export async function markScopeHeld(engine: Engine, accountId: string, externalIds: readonly string[], now: Date, revision: number): Promise<number> {
  if (externalIds.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET deleted_upstream_at = $3, held_reason = '${MASS_DELETE}', held_until = NULL, scope_revision = $4,
            last_error = CASE WHEN last_error IN (${LEFT_OUT_MARKS}) THEN NULL ELSE last_error END
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND deleted_upstream_at IS NULL AND page_slug IS NOT NULL
      RETURNING external_id`,
    [accountId, [...externalIds], now.toISOString(), revision],
  );
  return r.rows.length;
}

/** Record upstream deletions as pending. Unknown ids, rows already deleted and pages kept from a container left out are ignored. */
export async function markDeletesPending(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<number> {
  if (externalIds.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET deleted_upstream_at = $3, held_reason = '${DELETE_PENDING}', held_until = NULL, scope_revision = NULL
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND deleted_upstream_at IS NULL
        AND last_error IS DISTINCT FROM '${LEFT_OUT_KEPT}'
      RETURNING external_id`,
    [accountId, [...externalIds], now.toISOString()],
  );
  return r.rows.length;
}

/**
 * After a complete relisting of one stream: record as pending deletions the
 * stored items under `prefix` that the listing did not touch since `since`.
 * Every item a listing returns is touched, a held or failing one included
 * (the engine marks a held item seen while it waits out its back-off, and a
 * failure records the time it was seen), so an item left untouched was not
 * listed, held or not. An item that never made a page is never taken for gone,
 * nor one of a container that is left out with its pages kept.
 * The caller runs this only for a complete listing, and the deletions it
 * records still pass the mass-delete guard. After a scope change of
 * `scopeRevision` they skip the guard's count and are held for the owner at
 * once, tagged with the revision (confirmScopeDeletes). With `activeSince`
 * (where the listing's window began), an item whose page was last active
 * before it was never asked about: retention decides about that one, and one
 * whose page age deleted already is gone for that reason, not at the provider.
 */
export async function markUnseenDeletesPending(
  engine: Engine, accountId: string, prefix: string, since: Date, now: Date, scopeRevision?: number, activeSince?: string,
): Promise<number> {
  if (prefix === "" || Number.isNaN(since.getTime())) throw new Error("reconcile needs a prefix and a valid start time");
  const r = await engine.query<{ external_id: string }>(
    // scope: operator-only the sync worker reads the pages of the one account it syncs
    `UPDATE connector_items SET deleted_upstream_at = $4, held_reason = $5, held_until = NULL, scope_revision = $6
      WHERE account_id = $1 AND left(external_id, length($2::text)) = $2::text AND last_seen_at < $3
        AND deleted_upstream_at IS NULL AND page_slug IS NOT NULL AND last_error IS DISTINCT FROM '${LEFT_OUT_KEPT}'
        AND ($7::text IS NULL OR EXISTS (
          SELECT 1 FROM pages p WHERE p.slug = connector_items.page_slug
            AND (p.compiled_truth->>'last_activity_at' IS NULL OR p.compiled_truth->>'last_activity_at' >= $7::text)))
      RETURNING external_id`,
    [accountId, prefix, since.toISOString(), now.toISOString(), scopeRevision === undefined ? DELETE_PENDING : MASS_DELETE, scopeRevision ?? null, activeSince ?? null],
  );
  return r.rows.length;
}

/** Items still in the brain: not deleted upstream, or deleted but not applied yet. */
export async function itemsPresent(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM connector_items
      WHERE account_id = $1 AND page_slug IS NOT NULL
        AND (deleted_upstream_at IS NULL OR held_reason = ANY($2::text[]))`,
    [accountId, [...DELETION_STATES]],
  );
  return Number(r.rows[0]!.n);
}

export async function itemsInDeletionState(engine: Engine, accountId: string, state: string): Promise<ItemRow[]> {
  const r = await engine.query<RawItemRow>(
    `SELECT ${ITEM_COLS} FROM connector_items WHERE account_id = $1 AND held_reason = $2 ORDER BY external_id`,
    [accountId, state],
  );
  return r.rows.map(toItem);
}

/** Move every pending deletion of the account to `mass_delete`, waiting for the owner. */
export async function holdPendingDeletes(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET held_reason = '${MASS_DELETE}'
      WHERE account_id = $1 AND held_reason = '${DELETE_PENDING}' RETURNING external_id`,
    [accountId],
  );
  return r.rows.length;
}

/**
 * Claim a deletion in state `from` for the run about to apply it. False when
 * the row left that state since it was read (a folder save released it), or
 * belongs to a scope change that is no longer the account's: the caller
 * deletes nothing.
 */
export async function claimDelete(engine: Engine, accountId: string, externalId: string, from: string): Promise<boolean> {
  const r = await engine.query(
    `UPDATE connector_items SET held_reason = '${DELETE_APPLYING}'
      WHERE account_id = $1 AND external_id = $2 AND held_reason = $3
        AND (scope_revision IS NULL OR scope_revision = ${CURRENT_SCOPE}) RETURNING external_id`,
    [accountId, externalId, from],
  );
  return r.rows.length > 0;
}

/** A claimed deletion that failed goes back to the state it was claimed from, for the next run. */
export async function unclaimDelete(engine: Engine, accountId: string, externalId: string, to: string): Promise<void> {
  await engine.query(
    `UPDATE connector_items SET held_reason = $3 WHERE account_id = $1 AND external_id = $2 AND held_reason = '${DELETE_APPLYING}'`,
    [accountId, externalId, to],
  );
}

/** The claimed deletion ran: the row stays as the record that the item is gone upstream. */
export async function recordDeleteApplied(engine: Engine, accountId: string, externalId: string): Promise<void> {
  await engine.query(
    `UPDATE connector_items SET held_reason = NULL, held_until = NULL
      WHERE account_id = $1 AND external_id = $2 AND held_reason = '${DELETE_APPLYING}'`,
    [accountId, externalId],
  );
}

/**
 * Mark the live items behind `pageSlugs` as held by a retention sweep past the
 * guard. An item already in a deletion or retention state keeps it; an item
 * failure hold gives way, as the page it would retry is the aged one.
 */
export async function holdRetentionDeletes(engine: Engine, accountId: string, pageSlugs: readonly string[]): Promise<number> {
  if (pageSlugs.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET held_reason = '${RETENTION_HELD}', held_until = NULL
      WHERE account_id = $1 AND page_slug = ANY($2::text[]) AND deleted_upstream_at IS NULL
        AND (held_reason IS NULL OR NOT (held_reason = ANY($3::text[])))
      RETURNING external_id`,
    [accountId, [...pageSlugs], [...DELETION_STATES]],
  );
  return r.rows.length;
}

/** Thrown out of a write by the fence of a sync run that is over (sync-engine's Run.ended), so that nothing of it commits. */
export class RunEnded extends Error {}

/** external_id prefix of the stand-in row that carries a retention hold for a page no item maps to. */
export const ORPHAN_HOLD_PREFIX = "retention-orphan:";

/**
 * Hold pages past retention that no item of the account maps to (their sync
 * record was forgotten), so the owner confirms or keeps them like any other
 * held page. Each gets a stand-in item row holding it. The row has no provider
 * item behind it, so it is born deleted upstream: no reconcile, duplicate check
 * or live-item count ever reads it as a live item, and a run never fetches it.
 */
export async function holdOrphanRetentionDeletes(engine: Engine, accountId: string, pageSlugs: readonly string[], now: Date): Promise<number> {
  if (pageSlugs.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `INSERT INTO connector_items (account_id, external_id, page_slug, first_seen_at, last_seen_at, deleted_upstream_at, held_reason)
     SELECT $1, $2 || md5(s), s, $4, $4, $4, '${RETENTION_HELD}' FROM unnest($3::text[]) AS s
     ON CONFLICT (account_id, external_id) DO NOTHING
     RETURNING external_id`,
    [accountId, ORPHAN_HOLD_PREFIX, [...pageSlugs], now.toISOString()],
  );
  return r.rows.length;
}

/**
 * Release the retention holds and confirmations of the account whose pages are
 * not in `dueSlugs` any more (the window grew, or the page is gone). A stand-in
 * row for an orphan page is removed; a real item's hold is cleared.
 */
export async function releaseRetentionHolds(engine: Engine, accountId: string, dueSlugs: readonly string[]): Promise<void> {
  const stale = `account_id = $1 AND held_reason IN ('${RETENTION_HELD}', '${RETENTION_CONFIRMED}')
                 AND NOT (COALESCE(page_slug, '') = ANY($2::text[]))`;
  await engine.query(`DELETE FROM connector_items WHERE ${stale} AND left(external_id, length($3::text)) = $3::text`,
    [accountId, [...dueSlugs], ORPHAN_HOLD_PREFIX]);
  await engine.query(`UPDATE connector_items SET held_reason = NULL WHERE ${stale}`, [accountId, [...dueSlugs]]);
}

/**
 * Deletions waiting for the owner outside a scope change: held upstream and
 * retention deletions. A scope change's holds (scope_revision set) are settled
 * through its own preview and confirm only (confirmScopeDeletes).
 */
const OWNER_HELD = `held_reason IN ('${MASS_DELETE}', '${RETENTION_HELD}') AND scope_revision IS NULL`;
/** An item heldCounts counts, as items or as deletions. */
export const HELD_FOR_OWNER = `held_reason IS NOT NULL AND (NOT (held_reason IN (${DELETION_STATES.map((s) => `'${s}'`).join(", ")})) OR (${OWNER_HELD}))`;

/** Items whose deletion waits for the owner: held upstream deletions and held retention deletions. */
export async function heldDeleteCount(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM connector_items WHERE account_id = $1 AND ${OWNER_HELD}`,
    [accountId],
  );
  return Number(r.rows[0]!.n);
}

/** The mass-delete notice closes once no deletion of the account waits for the owner, a scope change's included. */
export async function resolveHeldNotice(engine: Engine, accountId: string): Promise<void> {
  const r = await engine.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM connector_items WHERE account_id = $1 AND held_reason IN ('${MASS_DELETE}', '${RETENTION_HELD}')`,
    [accountId],
  );
  if (Number(r.rows[0]!.n) === 0) await resolveNotice(engine, accountId, "mass_delete_held");
}

/** The owner confirmed the held deletions: the next run applies them whatever their number. */
export async function confirmHeldDeletes(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items
        SET held_reason = CASE held_reason WHEN '${MASS_DELETE}' THEN '${DELETE_CONFIRMED}' ELSE '${RETENTION_CONFIRMED}' END
      WHERE account_id = $1 AND ${OWNER_HELD} RETURNING external_id`,
    [accountId],
  );
  await resolveHeldNotice(engine, accountId);
  return r.rows.length;
}

/**
 * A scope change supersedes the holds of the earlier ones, held, confirmed or
 * claimed by a run that has not deleted the page yet (or stopped before it
 * did): every scope-tagged row whose revision is not the account's current
 * one reads as live again, as a reject leaves it, and the new change's relist
 * holds again, under its own revision, those it still does not list (the
 * reconcile takes every live item it did not touch). A claimed row also loses
 * its version and hash, so that relist writes its page again should the claim
 * have deleted it after all. Run in the transaction that saves the change, and
 * by a sync before it applies deletions.
 */
export async function releaseScopeHolds(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items
        SET external_version = CASE WHEN held_reason = '${DELETE_APPLYING}' THEN NULL ELSE external_version END,
            content_hash = CASE WHEN held_reason = '${DELETE_APPLYING}' THEN NULL ELSE content_hash END,
            held_reason = NULL, deleted_upstream_at = NULL, scope_revision = NULL
      WHERE account_id = $1 AND held_reason IN ('${MASS_DELETE}', '${DELETE_CONFIRMED}', '${DELETE_APPLYING}')
        AND scope_revision IS NOT NULL AND scope_revision IS DISTINCT FROM ${CURRENT_SCOPE}
      RETURNING external_id`,
    [accountId],
  );
  return r.rows.length;
}

/** What the owner is shown before confirming scope change `revision`: how many items it holds, and which. */
export interface ScopePreview {
  held: number;
  /** sha256 of the held items' external ids, sorted; the confirm releases exactly this set. */
  digest: string;
}

function scopeDigest(ids: readonly string[]): string {
  return createHash("sha256").update([...ids].sort().join("\n")).digest("hex");
}

const SCOPE_HELD = `account_id = $1 AND held_reason = '${MASS_DELETE}' AND scope_revision = $2`;

export async function scopeHeldPreview(engine: Engine, accountId: string, revision: number): Promise<ScopePreview> {
  const r = await engine.query<{ external_id: string }>(`SELECT external_id FROM connector_items WHERE ${SCOPE_HELD}`, [accountId, revision]);
  const ids = r.rows.map((row) => row.external_id);
  return { held: ids.length, digest: scopeDigest(ids) };
}

/**
 * The owner confirmed the scope change of `revision` as previewed: exactly
 * the previewed holds are applied by the next run. In one transaction (the
 * caller's, when `engine` is one) the account row is locked (no folder save
 * lands in between), the held rows are locked, and they are released only when
 * they are the very set the preview showed. Null, with nothing changed, when
 * `revision` is no longer the account's or the set differs in any row; a hold
 * a later sync added waits for a new preview.
 */
export async function confirmScopeDeletes(engine: Engine, accountId: string, revision: number, preview: ScopePreview): Promise<number | null> {
  return inTransaction(engine, async (tx) => {
    // scope: operator-only the operator's folder confirm route locks the one account it names
    const cur = await tx.query<{ rev: number | string | null }>(
      `SELECT (config->>'drive_scope_revision')::int AS rev FROM connector_accounts WHERE id = $1 FOR UPDATE`,
      [accountId],
    );
    if (cur.rows.length === 0 || Number(cur.rows[0]!.rev) !== revision) return null;
    const held = await tx.query<{ external_id: string }>(
      `SELECT external_id FROM connector_items WHERE ${SCOPE_HELD} ORDER BY external_id FOR UPDATE`, [accountId, revision]);
    const ids = held.rows.map((row) => row.external_id);
    if (ids.length !== preview.held || scopeDigest(ids) !== preview.digest) return null;
    const r = await tx.query<{ external_id: string }>(
      `UPDATE connector_items SET held_reason = '${DELETE_CONFIRMED}'
        WHERE ${SCOPE_HELD} AND external_id = ANY($3::text[]) RETURNING external_id`,
      [accountId, revision, ids],
    );
    await resolveHeldNotice(tx, accountId);
    return r.rows.length;
  });
}

/**
 * The owner refused the held deletions: the pages stay. A held upstream
 * deletion reads as live again; a held retention deletion is kept, so the
 * next sweep does not ask again. A scope change's holds are left alone: the
 * owner takes them back by changing the folders again (releaseScopeHolds).
 */
export async function rejectHeldDeletes(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items
        SET held_reason = CASE held_reason WHEN '${MASS_DELETE}' THEN NULL ELSE '${RETENTION_KEPT}' END,
            deleted_upstream_at = CASE held_reason WHEN '${MASS_DELETE}' THEN NULL ELSE deleted_upstream_at END
      WHERE account_id = $1 AND ${OWNER_HELD} RETURNING external_id`,
    [accountId],
  );
  await resolveHeldNotice(engine, accountId);
  return r.rows.length;
}

/** Items held for failing (deletion states excluded). */
export async function heldItemCount(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM connector_items
      WHERE account_id = $1 AND held_reason IS NOT NULL AND NOT (held_reason = ANY($2::text[]))`,
    [accountId, [...DELETION_STATES]],
  );
  return Number(r.rows[0]!.n);
}

/** heldItemCount and heldDeleteCount of each account, in one read; an account with neither is left out. */
export async function heldCounts(engine: Engine, accountIds: readonly string[]): Promise<Map<string, { items: number; deletes: number }>> {
  if (accountIds.length === 0) return new Map();
  const r = await engine.query<{ account_id: string; items: number | string; deletes: number | string }>(
    `SELECT account_id::text AS account_id,
            COUNT(*) FILTER (WHERE NOT (held_reason = ANY($2::text[])))::int AS items,
            COUNT(*) FILTER (WHERE ${OWNER_HELD})::int AS deletes
       FROM connector_items WHERE account_id = ANY($1::uuid[]) AND held_reason IS NOT NULL
      GROUP BY account_id`,
    [accountIds, [...DELETION_STATES]],
  );
  return new Map(r.rows.map((row) => [row.account_id, { items: Number(row.items), deletes: Number(row.deletes) }]));
}

/**
 * Make every held item of the account due now, its tries counted from the
 * hold again. It stays held, and the notice open, until a run has read it:
 * the count above 0 also keeps an older page from reading as settled at the
 * version that failed.
 */
export async function retryHeldItems(engine: Engine, accountId: string, now: Date = new Date()): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET held_until = $3, fail_count = GREATEST(1, LEAST(fail_count, ${ITEM_HOLD_AFTER}))
      WHERE account_id = $1 AND held_reason IS NOT NULL AND NOT (held_reason = ANY($2::text[]))
      RETURNING external_id`,
    [accountId, [...DELETION_STATES], now.toISOString()],
  );
  return r.rows.length;
}

/** Whether the item is held for failing and its tries at its stored version are spent: only a new version or the owner's retry opens it. */
export function triesSpent(row: ItemRow): boolean {
  return row.held_reason !== null && !DELETION_STATES.includes(row.held_reason) && row.fail_count >= HOLD_RETRY_MAX;
}

/** Whether the item is held for failing and not to be tried at its stored version now: its wait is not over, or its tries are spent. */
export function holdStands(row: ItemRow, now: number): boolean {
  return triesSpent(row) || (row.held_reason !== null && !DELETION_STATES.includes(row.held_reason) && row.held_until !== null && row.held_until.getTime() > now);
}

/** The provider or the database was down when a held item was asked for: it waits its turn again, and its tries stay as they were. False when it is not held. */
export async function postponeHeldItem(engine: Engine, accountId: string, externalId: string, now: Date): Promise<boolean> {
  const r = await engine.query(
    `UPDATE connector_items SET held_until = $3 WHERE account_id = $1 AND external_id = $2 AND held_reason IS NOT NULL RETURNING external_id`,
    [accountId, externalId, new Date(now.getTime() + HOUR_MS).toISOString()],
  );
  return r.rows.length > 0;
}

/** Held items whose wait is over and whose tries are not spent, the longest waiting first. */
export async function dueHeldItems(engine: Engine, accountId: string, now: Date): Promise<Array<{ externalId: string; version: string | null }>> {
  const r = await engine.query<{ external_id: string; external_version: string | null }>(
    `SELECT external_id, external_version FROM connector_items
      WHERE account_id = $1 AND held_reason IS NOT NULL AND NOT (held_reason = ANY($2::text[]))
        AND held_until <= $3 AND fail_count < ${HOLD_RETRY_MAX}
      ORDER BY held_until, external_id`,
    [accountId, [...DELETION_STATES], now.toISOString()],
  );
  return r.rows.map((row) => ({ externalId: row.external_id, version: row.external_version }));
}

/**
 * End the failures and holds of `externalIds` whose cause is over: a calendar
 * or chat that reads again, an item the account no longer reads. A row with a page
 * keeps it but loses its version, so a later listing writes the item again.
 */
export async function releaseItemHolds(engine: Engine, accountId: string, externalIds: readonly string[]): Promise<void> {
  if (externalIds.length === 0) return;
  const held = `account_id = $1 AND external_id = ANY($2::text[])
    AND (held_reason IS NOT NULL OR fail_count > 0) AND NOT (COALESCE(held_reason, '') = ANY($3::text[]))`;
  const args = [accountId, [...externalIds], [...DELETION_STATES]];
  await engine.query(`DELETE FROM connector_items WHERE ${held} AND page_slug IS NULL`, args);
  await engine.query(
    `UPDATE connector_items SET external_version = NULL, fail_count = 0, last_error = NULL, held_reason = NULL, held_until = NULL WHERE ${held}`,
    args,
  );
}

/** Open the account's notice of `kind`, or refresh the detail of the open one. */
export async function openNotice(engine: Engine, accountId: string, kind: NoticeKind, detail: string, now: Date = new Date()): Promise<void> {
  await engine.query(
    `INSERT INTO connector_notices (account_id, kind, detail, created_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, kind) WHERE resolved_at IS NULL DO UPDATE SET detail = EXCLUDED.detail`,
    [accountId, kind, detail.slice(0, 1000), now.toISOString()],
  );
}

export async function resolveNotice(engine: Engine, accountId: string, kind: NoticeKind, now: Date = new Date()): Promise<void> {
  await engine.query(
    `UPDATE connector_notices SET resolved_at = $3 WHERE account_id = $1 AND kind = $2 AND resolved_at IS NULL`,
    [accountId, kind, now.toISOString()],
  );
}

export interface OpenNotice {
  account_id: string;
  kind: NoticeKind;
  detail: string;
  created_at: string;
}

/**
 * Drop an account's cursors, items and notices once its pages are gone, so a
 * later reconnect backfills instead of skipping items it remembers storing.
 */
export async function forgetSyncState(engine: Engine, accountId: string): Promise<void> {
  await inTransaction(engine, async (tx) => {
    await tx.query(`DELETE FROM connector_items WHERE account_id = $1`, [accountId]);
    await tx.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [accountId]);
    await tx.query(`DELETE FROM connector_notices WHERE account_id = $1`, [accountId]);
  });
}

export async function listOpenNotices(engine: Engine): Promise<OpenNotice[]> {
  const r = await engine.query<OpenNotice>(
    `SELECT account_id::text AS account_id, kind, detail, created_at::text AS created_at
       FROM connector_notices WHERE resolved_at IS NULL ORDER BY created_at, id`,
  );
  return r.rows;
}
