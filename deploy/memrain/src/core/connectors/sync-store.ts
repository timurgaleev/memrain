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
 *   - a deletion state: `delete_pending` (the provider called it deleted, not
 *     applied yet), `mass_delete` (missing at the provider, over the threshold
 *     or left out by a folder change: it waits) and `delete_confirmed` (shown
 *     to be gone, or the owner said yes; the next run applies it). What a
 *     `mass_delete` row waits for is in migration 258's columns:
 *     `deletion_evidence` says what it was marked on, `proof_state` what came
 *     of asking the provider (settle-held.ts), HELD_KINDS whom it waits for;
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
import { PART_ADDRESS_TAKEN } from "../part-pages.ts";

/** The cursor of the listing that fills in links of items stored before they were kept; no stream of the adapter's. */
export const LINKS_STREAM = "source_links";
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

/** `deletion_evidence`: the provider called the item deleted, or it was only missing. */
export const EXPLICIT = "explicit";
export const ABSENT = "absent";
/** `proof_state`: the provider does not say whether the item is gone, so a person decides. */
export const ACCESS_LOST = "access_lost";
/** `proof_state`: a person said to keep the page. Its deletion stands, so no relisting marks it again, until the item is seen again. */
export const KEPT = "kept";
/** A hold of no failure: the item turned out to be still there and is read again by its id, now. */
export const READ_AGAIN = "read_again";
/**
 * Sets a stored item to be written again by its next read. A count above 0 never
 * reads as settled, whatever the version; the version stays, because an adapter
 * may keep in it what the page holds (microsoft/mail.ts filedMessages).
 */
export const READ_UNSETTLED = "fail_count = 1";
const markedOn = (evidence: string): string => `deletion_evidence = ${evidence}, proof_state = NULL, proof_tries = 0`;
const NOT_MARKED = markedOn("NULL");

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
/**
 * The code of a file or mail whose folder could not be read. That says nothing
 * about the item, so it uses up no tries: it is asked for once a day until the
 * folder answers. Its count stops at the first one that waits a day.
 */
const FOLDER_UNREAD = "folder_unread";
const FOLDER_UNREAD_TRIES = ITEM_HOLD_AFTER + 2;

const CODE_RE = /^[a-z0-9_]{1,40}$/;
/** An error code fit to store as a hold reason; never one of the deletion states. */
export function holdCode(code: string): string {
  return CODE_RE.test(code) && !DELETION_STATES.includes(code) ? code : "item_error";
}

/**
 * Run `fn` in the caller's transaction when `engine` is a transaction handle,
 * else in one of its own.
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

/** `streams`, the one whose place was written longest ago first; one without a place comes before them all. */
export async function longestWaiting(engine: Engine, accountId: string, streams: readonly string[]): Promise<string[]> {
  const r = await engine.query<{ stream: string; at: string | Date }>(
    `SELECT stream, updated_at AS at FROM connector_cursors WHERE account_id = $1`, [accountId]);
  const at = new Map(r.rows.map((row) => [row.stream, new Date(row.at).getTime()]));
  return [...streams].sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0));
}

export async function getItem(engine: Engine, accountId: string, externalId: string): Promise<ItemRow | null> {
  const r = await engine.query<RawItemRow>(
    `SELECT ${ITEM_COLS} FROM connector_items WHERE account_id = $1 AND external_id = $2`,
    [accountId, externalId],
  );
  return r.rows[0] ? toItem(r.rows[0]) : null;
}

/** The stored rows of one page's items, by external id: one statement, however many they are. */
export async function getItems(engine: Engine, accountId: string, externalIds: readonly string[]): Promise<Map<string, ItemRow>> {
  if (externalIds.length === 0) return new Map();
  const r = await engine.query<RawItemRow>(
    `SELECT ${ITEM_COLS} FROM connector_items WHERE account_id = $1 AND external_id = ANY($2::text[])`,
    [accountId, [...externalIds]],
  );
  return new Map(r.rows.map(toItem).map((row) => [row.external_id, row]));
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

/** True when another item of the account is stored as `pageSlug`: a live one, or one whose deletion still waits for an answer that may keep the page. */
export async function pageSharedByLiveItem(engine: Engine, accountId: string, pageSlug: string, externalId: string): Promise<boolean> {
  const r = await engine.query(
    `SELECT 1 FROM connector_items
      WHERE account_id = $1 AND page_slug = $2 AND external_id <> $3 AND (deleted_upstream_at IS NULL OR held_reason IN ('${MASS_DELETE}', '${RETENTION_HELD}'))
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
  /** The provider's link to the item (source-link.ts), "" when it gave none; undefined keeps what is stored. */
  sourceUrl?: string;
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
                                  first_seen_at, last_seen_at, last_error, source_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $11)
     ON CONFLICT (account_id, external_id) DO UPDATE SET
       external_version = EXCLUDED.external_version, page_slug = EXCLUDED.page_slug,
       dedupe_key = EXCLUDED.dedupe_key, content_hash = EXCLUDED.content_hash,
       last_seen_at = EXCLUDED.last_seen_at, deleted_upstream_at = NULL, ${NOT_MARKED},
       fail_count = CASE WHEN EXCLUDED.last_error IS NOT NULL
                          AND connector_items.external_version IS NOT DISTINCT FROM EXCLUDED.external_version
                         THEN connector_items.fail_count ELSE 0 END,
       last_error = EXCLUDED.last_error, source_url = COALESCE(EXCLUDED.source_url, connector_items.source_url),
       held_reason = CASE WHEN $9 OR (connector_items.held_reason = '${RETENTION_KEPT}'
                                     AND COALESCE(connector_items.external_version = EXCLUDED.external_version, connector_items.external_version IS NULL))
                          THEN connector_items.held_reason END,
       held_until = CASE WHEN $9 THEN connector_items.held_until END`,
    [s.accountId, s.externalId, s.version, s.pageSlug, s.dedupeKey, s.contentHash, s.now.toISOString(), s.linksPending === true ? ENRICH_PENDING : null, s.keepHold === true, s.takesPage === true, s.sourceUrl ?? null],
  );
}

/** Whether an item stored with a page still has no answer on its link: it was stored before links were kept. */
export async function linksMissing(engine: Engine, accountId: string): Promise<boolean> {
  const r = await engine.query(
    `SELECT 1 FROM connector_items WHERE account_id = $1 AND source_url IS NULL AND page_slug IS NOT NULL LIMIT 1`, [accountId]);
  return r.rows.length > 0;
}

/** Give the account's items their links where none is stored yet; nothing else of them, and no page, changes. */
export async function fillLinks(tx: Engine, accountId: string, links: ReadonlyMap<string, string>): Promise<void> {
  if (links.size === 0) return;
  await tx.query(
    `UPDATE connector_items ci SET source_url = l.url FROM unnest($2::text[], $3::text[]) AS l(id, url)
      WHERE ci.account_id = $1 AND ci.external_id = l.id AND ci.source_url IS NULL`,
    [accountId, [...links.keys()], [...links.values()]],
  );
}

/** The whole listing was read: what it did not name has no link. Its place is forgotten, so items without an answer later start a new one. */
export async function endLinkFill(tx: Engine, accountId: string): Promise<void> {
  await tx.query(`UPDATE connector_items SET source_url = '' WHERE account_id = $1 AND source_url IS NULL AND page_slug IS NOT NULL`, [accountId]);
  await tx.query(`DELETE FROM connector_cursors WHERE account_id = $1 AND stream = $2`, [accountId, LINKS_STREAM]);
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

/** Named by a listing that left it out by design (older than its window): it is there, so a deletion that waits is over. A folder change's hold is not. */
export async function markSeen(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<void> {
  if (externalIds.length === 0) return;
  await touchItems(engine, accountId, externalIds, now);
  await engine.query(
    `UPDATE connector_items SET held_reason = NULL, held_until = NULL, deleted_upstream_at = NULL, ${NOT_MARKED}
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND held_reason IN ('${MASS_DELETE}', '${DELETE_PENDING}') AND scope_revision IS NULL`,
    [accountId, [...externalIds]],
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
const CONTENT_SKIPS: ReadonlySet<string> = new Set(["extract_encrypted", "extract_empty", "export_too_large", "generated_code"]);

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
 * the next try to the owner (HOLD_RETRY_MAX); FOLDER_UNREAD never uses its
 * tries up. An item marked left out loses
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
    `UPDATE connector_items SET held_reason = $3, held_until = $4, fail_count = LEAST(GREATEST(fail_count, $5), $6) WHERE account_id = $1 AND external_id = $2`,
    [
      f.accountId, f.externalId, holdCode(f.code), new Date(f.now.getTime() + holdBackoffMs(failCount)).toISOString(), f.refused === true ? HOLD_RETRY_MAX : 0,
      f.code === FOLDER_UNREAD ? FOLDER_UNREAD_TRIES : 2 ** 31 - 1,
    ],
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
    `UPDATE connector_items SET deleted_upstream_at = $3, held_reason = '${MASS_DELETE}', held_until = NULL, scope_revision = $4, ${NOT_MARKED},
            last_error = CASE WHEN last_error IN (${LEFT_OUT_MARKS}) THEN NULL ELSE last_error END
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND deleted_upstream_at IS NULL AND page_slug IS NOT NULL
      RETURNING external_id`,
    [accountId, [...externalIds], now.toISOString(), revision],
  );
  return r.rows.length;
}

/** Record as pending what the provider called deleted. Unknown ids, rows already deleted and pages kept from a container left out are ignored. */
export async function markDeletesPending(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<number> {
  return markDeleted(engine, accountId, externalIds, now, DELETE_PENDING, EXPLICIT);
}

/** Record items that are only missing, by the same rules: they wait until the provider shows them gone (settle-held.ts), whatever their number. */
export async function markMissing(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<number> {
  return markDeleted(engine, accountId, externalIds, now, MASS_DELETE, ABSENT);
}

/** Record items that lie only in what the person left out with "remove": confirmed by that choice, and never counted as deleted at the provider. */
export async function markLeftOut(engine: Engine, accountId: string, externalIds: readonly string[], now: Date): Promise<number> {
  return markDeleted(engine, accountId, externalIds, now, DELETE_CONFIRMED, EXPLICIT, `, last_error = '${LEFT_OUT_REMOVED}'`);
}

async function markDeleted(engine: Engine, accountId: string, externalIds: readonly string[], now: Date, state: string, evidence: string, also = ""): Promise<number> {
  if (externalIds.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET deleted_upstream_at = $3, held_reason = $4, held_until = NULL, scope_revision = NULL, ${markedOn("$5")}${also}
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND deleted_upstream_at IS NULL
        AND last_error IS DISTINCT FROM '${LEFT_OUT_KEPT}'
      RETURNING external_id`,
    [accountId, [...externalIds], now.toISOString(), state, evidence],
  );
  return r.rows.length;
}

/**
 * After a complete relisting of one stream: record as missing (markMissing)
 * the stored items under `prefix` that the listing did not touch since `since`.
 * Every item a listing returns is touched, a held or failing one included
 * (the engine marks a held item seen while it waits out its back-off, and a
 * failure records the time it was seen), so an item left untouched was not
 * listed, held or not. An item that never made a page is never taken for gone,
 * nor one of a container that is left out with its pages kept.
 * The caller runs this only for a complete listing. After a scope change of
 * `scopeRevision` they are held for the owner instead, tagged with the
 * revision (confirmScopeDeletes). With `activeSince`
 * (where the listing's window began), an item whose page was last active
 * before it was never asked about: retention decides about that one, and one
 * whose page age deleted already is gone for that reason, not at the provider.
 * An empty prefix is taken only with `within`, which keeps the marks to the
 * pages one connector wrote, and to versions that name one place.
 */
export async function markUnseenMissing(
  engine: Engine, accountId: string, prefix: string, since: Date, now: Date, scopeRevision?: number, activeSince?: string,
  within?: { connector: string; versionPart?: string },
): Promise<number> {
  if ((prefix === "" && !within?.connector) || Number.isNaN(since.getTime())) throw new Error("reconcile needs a prefix and a valid start time");
  const r = await engine.query<{ external_id: string }>(
    // scope: operator-only the sync worker reads the pages of the one account it syncs
    `UPDATE connector_items SET deleted_upstream_at = $4, held_reason = '${MASS_DELETE}', held_until = NULL, ${markedOn("$5")}, scope_revision = $6
      WHERE account_id = $1 AND left(external_id, length($2::text)) = $2::text AND last_seen_at < $3
        AND deleted_upstream_at IS NULL AND page_slug IS NOT NULL AND last_error IS DISTINCT FROM '${LEFT_OUT_KEPT}'
        AND ($7::text IS NULL OR EXISTS (
          SELECT 1 FROM pages p WHERE p.slug = connector_items.page_slug
            AND (p.compiled_truth->>'last_activity_at' IS NULL OR p.compiled_truth->>'last_activity_at' >= $7::text)))
        AND ($8::text IS NULL OR EXISTS (
          SELECT 1 FROM pages p WHERE p.slug = connector_items.page_slug AND p.compiled_truth->>'connector' = $8::text))
        AND ($9::text IS NULL OR strpos(external_version, $9::text) > 0)
      RETURNING external_id`,
    [accountId, prefix, since.toISOString(), now.toISOString(), scopeRevision === undefined ? ABSENT : null, scopeRevision ?? null, activeSince ?? null,
      within?.connector ?? null, within?.versionPart ?? null],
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

/** Have pending deletions wait until the provider shows them gone: `all` of them, or those it never called deleted (marked before that was recorded). */
export async function holdPendingDeletes(engine: Engine, accountId: string, all: boolean): Promise<number> {
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET held_reason = '${MASS_DELETE}'
      WHERE account_id = $1 AND held_reason = '${DELETE_PENDING}' AND ($2::boolean OR deletion_evidence IS DISTINCT FROM '${EXPLICIT}') RETURNING external_id`,
    [accountId, all],
  );
  return r.rows.length;
}

/** A deletion that waits has nothing left to decide once its page is gone (deleted by hand, by age, or purged): it ends as one that ran. */
export async function endHoldsWithoutPage(engine: Engine, accountId: string): Promise<void> {
  await engine.query(
    // scope: operator-only the sync worker looks at the pages of the one account it syncs
    `UPDATE connector_items SET held_reason = NULL, held_until = NULL
      WHERE account_id = $1 AND held_reason = '${MASS_DELETE}' AND scope_revision IS NULL
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.slug = page_slug AND p.deleted_at IS NULL)`,
    [accountId],
  );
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

/** An item whose page stays although it may be gone at its provider, without anyone having said to keep it: age decides about it as about a live one. */
export const STAYS_BY_ITSELF = `held_reason = '${MASS_DELETE}' AND scope_revision IS NULL AND proof_state IS DISTINCT FROM '${KEPT}'
  AND (proof_state = '${ACCESS_LOST}' OR last_error IN (${LEFT_OUT_MARKS}))`;

/**
 * Mark the items behind `pageSlugs` that age decides about as held by a
 * retention sweep past the guard. An item already in a deletion or retention
 * state keeps it; an item failure hold gives way, as the page it would retry
 * is the aged one.
 */
export async function holdRetentionDeletes(engine: Engine, accountId: string, pageSlugs: readonly string[]): Promise<number> {
  if (pageSlugs.length === 0) return 0;
  const r = await engine.query<{ external_id: string }>(
    `UPDATE connector_items SET held_reason = '${RETENTION_HELD}', held_until = NULL
      WHERE account_id = $1 AND page_slug = ANY($2::text[])
        AND ((deleted_upstream_at IS NULL AND (held_reason IS NULL OR NOT (held_reason = ANY($3::text[])))) OR (${STAYS_BY_ITSELF}))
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
 * row for an orphan page is removed; a real item's hold is cleared, and one
 * whose deletion waited before waits again.
 */
export async function releaseRetentionHolds(engine: Engine, accountId: string, dueSlugs: readonly string[]): Promise<void> {
  const stale = `account_id = $1 AND held_reason IN ('${RETENTION_HELD}', '${RETENTION_CONFIRMED}')
                 AND NOT (COALESCE(page_slug, '') = ANY($2::text[]))`;
  await engine.query(`DELETE FROM connector_items WHERE ${stale} AND left(external_id, length($3::text)) = $3::text`,
    [accountId, [...dueSlugs], ORPHAN_HOLD_PREFIX]);
  await engine.query(`UPDATE connector_items SET held_reason = CASE WHEN deleted_upstream_at IS NOT NULL THEN '${MASS_DELETE}' END WHERE ${stale}`, [accountId, [...dueSlugs]]);
}

export const NOT_LEFT_OUT = `(last_error IS NULL OR last_error NOT IN (${LEFT_OUT_MARKS}))`;
const UPSTREAM_HELD = `held_reason = '${MASS_DELETE}' AND scope_revision IS NULL AND ${NOT_LEFT_OUT}`;

/**
 * What a held deletion waits for, as conditions on connector_items; a page a
 * person kept, or kept with its container, is none of them.
 *   checking  the provider's answer, in a next run: no person is needed;
 *   lost      a person: the provider does not say whether the item is gone;
 *   scope     the confirm of the folder change that left it out;
 *   aged      a person: its page is past the age limit.
 */
export const HELD_KINDS = {
  checking: `${UPSTREAM_HELD} AND proof_state IS NULL`,
  lost: `${UPSTREAM_HELD} AND proof_state = '${ACCESS_LOST}'`,
  scope: `held_reason = '${MASS_DELETE}' AND scope_revision IS NOT NULL`,
  aged: `held_reason = '${RETENTION_HELD}'`,
} as const;
export type HeldKind = keyof typeof HELD_KINDS;

const ITEM_HELD = `held_reason IS NOT NULL AND held_reason NOT IN (${[...DELETION_STATES, READ_AGAIN].map((s) => `'${s}'`).join(", ")})`;
/** An item that waits for a person: one held for failing, or a deletion only a person can decide. */
export const HELD_FOR_OWNER = `((${ITEM_HELD}) OR (${HELD_KINDS.lost}) OR (${HELD_KINDS.aged}))`;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The one writer of the account's `mass_delete_held` notice, called by whatever
 * marks, settles or answers a held deletion. It says how many of each kind
 * wait, and is open while a person is needed: what is only being checked opens
 * nothing. Locks the account's row, which the lock order puts before notices.
 */
export async function refreshHeldNotice(engine: Engine, accountId: string, now: Date = new Date()): Promise<void> {
  await inTransaction(engine, async (tx) => {
    await lockAccount(tx, accountId);
    const n = (await heldCounts(tx, [accountId])).get(accountId);
    const said = n === undefined ? [] : [
      n.lost > 0 ? plural(n.lost, "item Memrain can no longer open: its page stays until you remove it or keep it", "items Memrain can no longer open: their pages stay until you remove them or keep them") : null,
      n.scope > 0 ? plural(n.scope, "item outside the chosen folders waits for you", "items outside the chosen folders wait for you") : null,
      n.aged > 0 ? plural(n.aged, "page past the age limit waits for you", "pages past the age limit wait for you") : null,
    ].filter((x) => x !== null);
    if (said.length === 0) return resolveNotice(tx, accountId, "mass_delete_held", now);
    if (n!.checking > 0) said.push(plural(n!.checking, "item missing at the provider is being checked", "items missing at the provider are being checked"));
    await openNotice(tx, accountId, "mass_delete_held", said.join("; "), now);
  });
}

async function lockAccount(tx: Engine, accountId: string): Promise<void> {
  // scope: operator-only the caller names the one account whose held items it settles
  await tx.query(`SELECT 1 FROM connector_accounts WHERE id = $1 FOR UPDATE`, [accountId]);
}

/** The held deletions of one kind as they are now: what a person is shown, and sends back with the answer. */
export interface HeldSet {
  count: number;
  /** sha256 of their external ids, sorted. */
  digest: string;
}

/** The account's held deletions by kind. */
export async function heldByKind(engine: Engine, accountId: string): Promise<Record<HeldKind, HeldSet>> {
  const r = await engine.query<{ external_id: string; kind: HeldKind | null }>(
    `SELECT external_id, CASE ${Object.entries(HELD_KINDS).map(([kind, sql]) => `WHEN ${sql} THEN '${kind}'`).join(" ")} END AS kind
       FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL`,
    [accountId],
  );
  const set = (kind: HeldKind): HeldSet => {
    const ids = r.rows.filter((x) => x.kind === kind).map((x) => x.external_id);
    return { count: ids.length, digest: idDigest(ids) };
  };
  return { checking: set("checking"), lost: set("lost"), scope: set("scope"), aged: set("aged") };
}

/**
 * The person's answer about the held deletions of one kind: exactly those
 * shown. Null, with nothing changed, when the rows are not the set `shown`
 * any more, in number or in any id. A scope change's holds have their own
 * confirm (confirmScopeDeletes).
 */
async function answerHeld(engine: Engine, accountId: string, kind: Exclude<HeldKind, "scope">, shown: HeldSet, set: string, now: Date): Promise<number | null> {
  return inTransaction(engine, async (tx) => {
    await lockAccount(tx, accountId);
    const held = await tx.query<{ external_id: string }>(
      `SELECT external_id FROM connector_items WHERE account_id = $1 AND ${HELD_KINDS[kind]} ORDER BY external_id FOR UPDATE`, [accountId]);
    const ids = held.rows.map((r) => r.external_id);
    if (ids.length !== shown.count || idDigest(ids) !== shown.digest) return null;
    await tx.query(`UPDATE connector_items SET ${set} WHERE account_id = $1 AND external_id = ANY($2::text[])`, [accountId, ids]);
    await refreshHeldNotice(tx, accountId, now);
    return ids.length;
  });
}

const CONFIRM = `held_until = NULL, held_reason = CASE held_reason WHEN '${MASS_DELETE}' THEN '${DELETE_CONFIRMED}' ELSE '${RETENTION_CONFIRMED}' END`;
const KEEP = `held_until = NULL, proof_state = CASE held_reason WHEN '${MASS_DELETE}' THEN '${KEPT}' ELSE proof_state END,
  held_reason = CASE held_reason WHEN '${MASS_DELETE}' THEN held_reason ELSE '${RETENTION_KEPT}' END`;

/** Remove the held items `shown`: the next run deletes their pages, whatever their number. */
export async function confirmHeld(engine: Engine, accountId: string, kind: Exclude<HeldKind, "scope">, shown: HeldSet, now: Date = new Date()): Promise<number | null> {
  return answerHeld(engine, accountId, kind, shown, CONFIRM, now);
}

/** Keep the pages of the held items `shown`: nothing asks about them again until the item is seen or changes at the provider. */
export async function keepHeld(engine: Engine, accountId: string, kind: Exclude<HeldKind, "scope">, shown: HeldSet, now: Date = new Date()): Promise<number | null> {
  return answerHeld(engine, accountId, kind, shown, KEEP, now);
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

/** What a person was shown, as one value: sha256 of the ids, sorted. */
export function idDigest(ids: readonly string[]): string {
  return createHash("sha256").update([...ids].sort().join("\n")).digest("hex");
}

const SCOPE_HELD = `account_id = $1 AND held_reason = '${MASS_DELETE}' AND scope_revision = $2`;

export async function scopeHeldPreview(engine: Engine, accountId: string, revision: number): Promise<ScopePreview> {
  const r = await engine.query<{ external_id: string }>(`SELECT external_id FROM connector_items WHERE ${SCOPE_HELD}`, [accountId, revision]);
  const ids = r.rows.map((row) => row.external_id);
  return { held: ids.length, digest: idDigest(ids) };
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
    if (ids.length !== preview.held || idDigest(ids) !== preview.digest) return null;
    const r = await tx.query<{ external_id: string }>(
      `UPDATE connector_items SET held_reason = '${DELETE_CONFIRMED}'
        WHERE ${SCOPE_HELD} AND external_id = ANY($3::text[]) RETURNING external_id`,
      [accountId, revision, ids],
    );
    await refreshHeldNotice(tx, accountId);
    return r.rows.length;
  });
}

/** Items held for failing (deletion states excluded). */
export async function heldItemCount(engine: Engine, accountId: string): Promise<number> {
  return (await heldCounts(engine, [accountId])).get(accountId)?.items ?? 0;
}

/** Held deletions by kind; `items` are those held for failing. */
export interface HeldCounts extends Record<HeldKind, number> { items: number }

/** What each account holds, in one read; an account that holds nothing is left out. */
export async function heldCounts(engine: Engine, accountIds: readonly string[]): Promise<Map<string, HeldCounts>> {
  if (accountIds.length === 0) return new Map();
  const counted = { items: ITEM_HELD, ...HELD_KINDS };
  const r = await engine.query<{ account_id: string } & HeldCounts>(
    `SELECT account_id::text AS account_id, ${Object.entries(counted).map(([key, sql]) => `COUNT(*) FILTER (WHERE ${sql})::int AS ${key}`).join(", ")}
       FROM connector_items WHERE account_id = ANY($1::uuid[]) AND held_reason IS NOT NULL
      GROUP BY account_id`,
    [accountIds],
  );
  return new Map(r.rows.map(({ account_id, ...n }) => [account_id, n]));
}

/** For each account that holds a document only a person can let in: what to do about the first one, in a sentence. */
export async function heldAsks(engine: Engine, accountIds: readonly string[]): Promise<Map<string, string>> {
  if (accountIds.length === 0) return new Map();
  const r = await engine.query<{ account_id: string; ask: string }>(
    `SELECT DISTINCT ON (account_id) account_id::text AS account_id, last_error AS ask FROM connector_items
      WHERE account_id = ANY($1::uuid[]) AND ${ITEM_HELD} AND starts_with(last_error, $2)
      ORDER BY account_id, external_id`,
    [accountIds, PART_ADDRESS_TAKEN],
  );
  return new Map(r.rows.map((row) => [row.account_id, row.ask]));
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

/** Held items whose wait is over and whose tries are not spent, the longest waiting first; those that only wait for a folder come last. */
export async function dueHeldItems(engine: Engine, accountId: string, now: Date): Promise<Array<{ externalId: string; version: string | null }>> {
  const r = await engine.query<{ external_id: string; external_version: string | null }>(
    `SELECT external_id, external_version FROM connector_items
      WHERE account_id = $1 AND held_reason IS NOT NULL AND NOT (held_reason = ANY($2::text[]))
        AND held_until <= $3 AND fail_count < ${HOLD_RETRY_MAX}
      ORDER BY held_reason = '${FOLDER_UNREAD}', held_until, external_id`,
    [accountId, [...DELETION_STATES], now.toISOString()],
  );
  return r.rows.map((row) => ({ externalId: row.external_id, version: row.external_version }));
}

/**
 * End the failures and holds of `externalIds` whose cause is over: a calendar
 * or chat that reads again, an item the account no longer reads. A row with a page
 * keeps it and its version, and a later listing writes the item again.
 */
export async function releaseItemHolds(engine: Engine, accountId: string, externalIds: readonly string[]): Promise<void> {
  if (externalIds.length === 0) return;
  const held = `account_id = $1 AND external_id = ANY($2::text[])
    AND (held_reason IS NOT NULL OR fail_count > 0) AND NOT (COALESCE(held_reason, '') = ANY($3::text[]))`;
  const args = [accountId, [...externalIds], [...DELETION_STATES]];
  await engine.query(`DELETE FROM connector_items WHERE ${held} AND page_slug IS NULL`, args);
  await engine.query(
    `UPDATE connector_items SET ${READ_UNSETTLED}, last_error = NULL, held_reason = NULL, held_until = NULL WHERE ${held}`,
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
