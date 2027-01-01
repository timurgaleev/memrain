/**
 * Pages — DB-canonical CRUD over the page store added in migration 015.
 *
 * Every write goes through this module: it computes the content hash,
 * decides whether the write is a no-op (idempotent re-put with identical
 * content) or a real edit, and appends a row to `page_versions`. Higher
 * layers (HTTP route, MCP dispatch) never touch the SQL directly.
 *
 * Indexing of the resulting page into the legacy `documents` / `chunks`
 * / `embeddings` store is a separate concern owned by a later wiring
 * commit — `putPage` returns enough information for a caller to drive
 * that step (slug + content_hash + chunkable body) without pulling
 * Bedrock into this module.
 */
import { purgedRootSql } from "./purged-root.ts";
import { auditSecrets, guardEchoes, guardSecrets, guardSecretsDeep, guardWrite, withSecretOriginals, type EchoDictionary, type SecretFinding, type SecretOriginal, type SecretOriginalsScope } from "./secret-scan.ts";
import { allowedSecretFingerprints, moveSecretOccurrences, sealPageOriginals } from "./secret-store.ts";
import { createHash } from "node:crypto";
import { storageWithin, type Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { bumpPageGeneration } from "./generation.ts";
import { removePageFromSearch } from "./page-index.ts";
import { heldAtSql, meetingAtSql, meetingPageSql, pageGroupFilterSql, pageKindFilterSql, recordedBySql, recorderFilterSql, type MeetingRecorder, type PageGroup, type PageKind } from "./meetings.ts";
import { renamedRecordingTruthSql } from "./webhooks/voicenotes-map.ts";
import { stripNul, wellFormJsonbValue } from "./well-form.ts";
import { extractAliasNorms, setPageAliases } from "./page-aliases.ts";
import { reconnectWantedLinks } from "./wanted-links.ts";
import { resolveSlugWithAlias, setSlugAlias } from "./slug-aliases.ts";
import { OperationError, PageNotFoundError, type PublicErrorEnvelope } from "./operation-error.ts";
import { andMemberLineage, assertMemberWritable, closedWriteSlugs, currentFolderAccess, currentWriteFence, writerRestricted } from "./member-isolation.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import { closedPlaceError, folderClosedPlaces } from "./folder-access.ts";
import { assertPageBodyWithinCap } from "./page-size.ts";
import { andSourceScope } from "./source-scope.ts";
import { carryFactWithdrawals } from "./fact-withdrawals.ts";
import { rekeyFacts } from "./facts-rekey.ts";
import { deadlockSafeTransaction } from "./retry.ts";
import { recordWriteRequest, type WriteRequestKey } from "./write-requests.ts";
import { applyPageEdits, assertScanKeptFences, pageEditResponse, type PageEdit } from "./page-edit.ts";
import { decodePageListCursor, encodePageListCursor, type PageListPosition } from "./page-list-cursor.ts";
import { leaveDeletedPageRows, restorePageFacts, retirePageFacts } from "./page-facts.ts";
import { fileKeptRows, keepTrustedRows, keptRowsNote, type GuardedWrite, type KeptRow } from "./fence-guard.ts";
import { hasFenceMarker } from "./fence-shared.ts";
import { revertKeepingRows, type SavedSince } from "./revert-rows.ts";
import { carryForwardFences, FenceCarryHeldError, OUTSIDE_NEUTRALIZED, preservesOutsideText } from "./fence-carry.ts";
import { importedPage, importsOf, importWithOwnText, notYetHere, ownTextLeft, ownTextOn, placeOwnText, sameImport, splitOwnText, TEXT_CARRIED, writtenOnSql } from "./own-text.ts";
import { prepareTakeMutation, takeMutationSummary, type PreparedTakeMutation, type TakePageMutation } from "./synthesis/takes-write-plan.ts";
import { assertTakeMutationHolder } from "./synthesis/takes-write.ts";
import { storedTakeRowMax, syncTakesFromFence } from "./synthesis/takes-canon.ts";
import { takePageEligibleSql, takePageOpenSql } from "./synthesis/takes-owner.ts";
import { atomPageMatches, lockAtomSource, tryLockAtomSlugs, type AtomPageExpectation, type AtomSourceExpectation } from "./synthesis/atoms-source.ts";
import { PAGE_BODY_MAX_BYTES } from "./page-window.ts";
import { trustRank, type TrustTier } from "./trust-tier.ts";
import { lockLoopMutes, pageThreadRef } from "./loops/conversations.ts";
import { inferPageType, pageKinds, withAllWords, type Kinds } from "./kinds.ts";

// Which kinds of pages exist, and the kind a folder gives a new page: core/kinds.ts.
export { inferPageType, KNOWN_PAGE_TYPES } from "./kinds.ts";

/** A search-mirror source_path pointing at a diary page. Mirror ids are
 *  `page://<slug>` (default tenant) or `page://<sourceId>/<slug>` (scoped), so a
 *  diary page (slug `life/diary/…`) appears either right after the scheme or
 *  after a tenant prefix — match the slug segment, not just the scheme. */
export function isDiarySourcePath(sourcePath: string): boolean {
  return (
    sourcePath.startsWith("page://life/diary/") ||
    sourcePath.startsWith("page-truth://life/diary/") ||
    sourcePath.includes("/life/diary/")
  );
}

// Slug grammar:
//   - lowercase/caseless letters of any script, combining marks, digits, hyphen
//     (\p{Ll}\p{Lm}\p{Lo}\p{M}\p{N} — ASCII slugs are a strict subset)
//   - optional `/` namespaces (each segment must satisfy the same rule)
//   - 1..256 chars total
// Keep in sync with the copies in links.ts / insights.ts.
const SLUG_WORD = "[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}\\p{N}]";
// Same set plus the hyphen, for every position after a segment's first char.
const SLUG_TAIL = "[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}\\p{N}-]";
const SLUG_RE = new RegExp(
  `^${SLUG_WORD}${SLUG_TAIL}*(?:\\/${SLUG_WORD}${SLUG_TAIL}*)*$`,
  "u",
);
const MAX_SLUG_LEN = 256;
const LARGE_PAGE_BYTES = 32 * 1024;

/** Static hint for an append whose target page is missing. */
const CREATE_IT_FIRST = "Create the page with page_put first.";

export function validateSlug(slug: string): void {
  if (typeof slug !== "string" || slug.length === 0) {
    throw new Error("page slug must be a non-empty string");
  }
  if (slug.length > MAX_SLUG_LEN) {
    throw new Error(`page slug exceeds ${MAX_SLUG_LEN} chars`);
  }
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `page slug must match kebab-case with optional / namespaces (got ${JSON.stringify(
        slug,
      )})`,
    );
  }
}

export interface PageInput {
  slug: string;
  /** Page type. OPTIONAL: when omitted it is inferred from the slug's first
   *  segment (`people/…` → person), falling back to `note`. An explicit type
   *  always wins. */
  type?: string;
  title?: string;
  compiled_truth?: Record<string, unknown>;
  markdown_body?: string;
  /** Internal neutralizing importers only; never accepted from page-tool arguments. */
  outsideText?: true;
  /** Internal importers only: what somebody wrote on the page stays on it, in a section of its own (own-text.ts). */
  keepOwnText?: true;
  /** With `keepOwnText`: somebody asked for the source's text, so it replaces what the page holds also when the source did not change. */
  takeImport?: true;
  /** A revert: the body to store, made of the page's body under its lock and the older one (revert-rows.ts). */
  mergeOlder?: (now: string, older: string) => string;
  /** With `keepOwnText`: the pages this item leaves for this one, whose notes come along. Empty: it moves, and none of them is for this page. */
  movedFrom?: readonly string[];
  /**
   * False keeps no original of what this write redacts (connector pages: their
   * provider text is not the operator's). Default: kept in the secret store.
   */
  sealSecrets?: boolean;
  /** Internal (secrets restore): fingerprints this write leaves unredacted. */
  allowSecretFingerprints?: readonly string[];
  /**
   * Internal: originals a caller redacted before this write (transcript ingest,
   * the transcript audit), sealed with those this write's own scans collect.
   * Only values whose marker the stored fields hold are kept.
   */
  secretOriginals?: ReadonlyMap<string, SecretOriginal>;
  /**
   * An explicit empty `markdown_body` over a page that has a body is refused
   * unless this is set: an empty string is far more often a caller bug than an
   * intent to wipe the page. (An OMITTED body keeps the page's current body.)
   */
  allowEmptyBody?: boolean;
  /** The body is meant to replace the page whole, however much shorter it is. */
  allowShrink?: boolean;
  /** Refuse a body that may be a part of a longer page that page_get gave out. MCP page_put sets it. */
  refusePart?: boolean;
  /**
   * Refuse (`trust_lowering_refused`) a change that would lower the page's
   * stored trust tier, instead of writing it and lowering the tier.
   */
  refuseLowering?: boolean;
  /**
   * Append this to the page's CURRENT body instead of replacing it. The body is
   * read under the slug's write lock, so concurrent appends each land after the
   * last — `appendPage` uses it; `markdown_body` is ignored when it is set.
   */
  appendContent?: string;
  /** Caller identifier for the audit trail. */
  written_by?: string;
  /** Optional explanation recorded only when this write creates a version. */
  change_reason?: string;
  /** Internal mirrors may replace only their own latest version. */
  onlyOverwriteWriter?: string;
  /** Internal atom publication guards; the source is locked before trying the slug. */
  expectedOriginDocument?: AtomSourceExpectation;
  expectedAtomPage?: AtomPageExpectation;
  /** Allow a type that is no kind of page (core/kinds.ts). Default false. */
  allowAdHocType?: boolean;
  /**
   * Owning source (tenant). Defaults to 'default'. A write to a slug already
   * owned by a different source is refused (no cross-tenant overwrite).
   */
  source_id?: string;
  /**
   * Optimistic concurrency: the version the caller last read (`page_get`'s
   * `version`, the top `page_versions` row). Checked under the slug lock; a
   * different current version refuses the write with `VersionConflictError`.
   * 0 means "the page must not exist yet". A soft-deleted slug keeps its
   * version counter, so it is not at 0: a write that resurrects it passes the
   * current version the conflict reports. Omitted = no check.
   */
  expectedVersion?: number;
  /** A claimed `request_id` (write-requests.ts): its receipt commits with this write. */
  receipt?: WriteRequestKey;
  /**
   * Replace exact spans of the CURRENT body instead of writing a whole one
   * (page_edit). Applied to the body read under the slug's write lock, after
   * the version check; `markdown_body` is ignored when it is set.
   */
  edits?: PageEdit[];
  /** Internal canonical takes mutation, projected within this page transaction. */
  takeMutation?: TakePageMutation;
  /**
   * What to do when this write would overwrite a live page without naming the
   * version it read (`expectedVersion`): `warn` writes and reports it, `refuse`
   * writes nothing. Unset = no check. Only MCP page_put sets it.
   */
  preconditionPolicy?: "warn" | "refuse";
  /** MCP page_put refuses repeated/trailing hyphens only when creating a slug. */
  requireCleanNewSlug?: boolean;
  /** The authenticated principal behind the write (page_versions.written_by_principal). */
  written_by_principal?: string;
  /**
   * The highest tier this write may leave the page at, set in the same
   * transaction as the write. It lowers a stored tier, never raises it.
   * In-process writers only; no tool argument reaches it.
   */
  trust_tier?: TrustTier;
  /**
   * Runs inside the page's write transaction, after the row is written and
   * under its slug lock: a check that must hold at commit (an approval, a
   * source still owner-only, evidence still readable) and bookkeeping that
   * must commit with the page. Throwing rolls the whole write back. In-process
   * writers only; no tool argument reaches it.
   */
  withinWrite?: (tx: Engine, written: PutResult) => Promise<void>;
  /**
   * Runs inside the same transaction just before the row is written, so it
   * still sees the page as it was (who could read it). Throwing writes
   * nothing. In-process writers only.
   */
  beforeWrite?: (tx: Engine) => Promise<void>;
}

/**
 * An unconditional overwrite of a live page, refused by
 * MEMRAIN_REQUIRE_WRITE_PRECONDITION=refuse. Carries the current version so
 * the caller can retry with it.
 */
export class PreconditionRequiredError extends OperationError {
  constructor(
    slug: string,
    public readonly currentVersion: number,
  ) {
    super(
      "precondition_required",
      `page '${slug}' exists at version ${currentVersion}; this brain refuses an overwrite that does not name the version it read`,
      "Read the page (page_get), then pass its version as expected_version, or pass force: true to overwrite on purpose.",
    );
    this.name = "PreconditionRequiredError";
  }

  override toEnvelope(isPublic: boolean): PublicErrorEnvelope & { current_version: number } {
    return { ...super.toEnvelope(isPublic), current_version: this.currentVersion };
  }
}

export class PageShrinkRefusedError extends OperationError {
  constructor(public readonly storedBytes: number, public readonly contentBytes: number) {
    super(
      "page_shrink_refused",
      `refusing to replace a ${storedBytes}-byte page body with ${contentBytes} bytes`,
      "The text sent is shorter than the page and may be only a part of it. Change a part with page_edit, add text with page_append, or pass allow_shrink: true if the shorter text is the whole new page.",
    );
    this.name = "PageShrinkRefusedError";
  }

  override toEnvelope(isPublic: boolean): PublicErrorEnvelope & { stored_bytes: number; content_bytes: number } {
    return { ...super.toEnvelope(isPublic), stored_bytes: this.storedBytes, content_bytes: this.contentBytes };
  }
}

/**
 * The write's content matches a page an explicit purge removed from this
 * source, or an importer writes the purged item again. `invalid_params`, so a
 * connector sync holds the one item and goes on.
 */
export class PurgedContentError extends OperationError {
  constructor(slug: string) {
    super(
      "invalid_params",
      `the content written to '${slug}' matches a page purged from this source, so it was not saved`,
      "Do not resubmit the same content. Write it in new words if it is still true, or let the page in again: Deleted for good in the panel, or `memrain unpurge <slug>`.",
    );
    this.name = "PurgedContentError";
  }
}

/** The warning a `warn` precondition policy attaches to an unconditional overwrite. */
export const PRECONDITION_WARNING =
  "precondition_missing: this overwrote a live page without expected_version; read the page and pass its version to avoid losing a concurrent update";

/**
 * A conditional write lost the race: the page moved on since the caller read
 * it. Carries the current version in the envelope on every ingress — the
 * caller needs it to re-read and retry, and it is a counter, not content.
 */
export class VersionConflictError extends OperationError {
  constructor(
    slug: string,
    public readonly currentVersion: number,
    public readonly expectedVersion: number,
  ) {
    super(
      "version_conflict",
      `page '${slug}' is at version ${currentVersion}, not the expected ${expectedVersion}; nothing was written`,
      "Re-read the page (page_get or page_versions), reconcile, and retry with its current version, or pass force: true to overwrite on purpose.",
    );
    this.name = "VersionConflictError";
  }

  override toEnvelope(isPublic: boolean): PublicErrorEnvelope & { current_version: number; expected_version: number } {
    return {
      ...super.toEnvelope(isPublic),
      current_version: this.currentVersion,
      expected_version: this.expectedVersion,
    };
  }
}

function checkExpectedVersion(slug: string, current: number, expected: number | undefined): void {
  if (expected !== undefined && current !== expected) {
    throw new VersionConflictError(slug, current, expected);
  }
}

/** The page's current version number — the top of its version chain, 0 when none. */
export async function currentPageVersion(db: Engine, slug: string): Promise<number> {
  const r = await db.query<{ n: number }>(
    "SELECT COALESCE(MAX(version_n), 0)::int AS n FROM page_versions WHERE slug = $1",
    [slug],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Give a page without version rows its first one, holding the page as it is,
 * so a write can name the version it replaces (0 names a page that is not
 * there). Returns the page's version.
 */
export async function seedFirstVersion(storage: Storage, slug: string, sourceId: string): Promise<number> {
  return storage.engine().transaction(async (tx) => {
    await lockPageSlugs(tx, slug);
    await tx.query(
      `INSERT INTO page_versions (slug, version_n, hash_prev, hash_new, body_snapshot, compiled_truth_snapshot, source_id)
       SELECT slug, 1, NULL, content_hash, markdown_body, compiled_truth, source_id FROM pages
        WHERE slug = $1 AND source_id = $2 AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = $1)`,
      [slug, sourceId],
    );
    return currentPageVersion(tx, slug);
  });
}

export interface PageRow {
  slug: string;
  type: string;
  title: string | null;
  compiled_truth: Record<string, unknown>;
  markdown_body: string;
  content_hash: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** Owning source (tenant). Carried so the search mirror propagates it. */
  source_id: string;
  /** Top of the version chain, read in the same statement as the row. Set only
   *  when read with `withVersion`. */
  version?: number;
  /** A list of meetings only: when it took place, and the service that recorded it (null: written by hand). */
  held_at?: string;
  recorded_by?: string | null;
}

export interface PutResult {
  take_mutation?: ReturnType<typeof takeMutationSummary>;
  held?: "authored_edit" | "unproven_fences" | "source_busy";
  slug: string;
  /** New version number assigned to this write (>=1). */
  version_n: number;
  /** SHA-256 of the body after the write. */
  content_hash: string;
  /** True when the body actually changed compared to the prior version. */
  changed: boolean;
  /** True when the row didn't exist before. */
  created: boolean;
  /** Credentials found in the write (redacted unless the disposition is `flag`). */
  secrets_found?: number;
  /** Advisories about a write that went ahead (the `warn` precondition policy). */
  warnings?: string[];
  /** For an `edits` write: the body before and after, for the caller's diff. */
  edited?: { before: string; after: string };
  /** Append boundary from the locked original body; internal extraction context. */
  append_start?: number;
  /** Fact and take rows of a more trusted writer this write asked to change; they stayed as they were. */
  kept_rows?: KeptRow[];
  /** Exact locked importer result for its deferred mirror, including carried fences. */
  outside_body?: string;
}

export interface PageVersionRow {
  slug: string;
  source_id: string | null;
  version_n: number;
  hash_prev: string | null;
  hash_new: string;
  body_snapshot: string;
  compiled_truth_snapshot: Record<string, unknown>;
  written_by: string | null;
  change_reason: string | null;
  written_at: string;
  /** Only when read with `withPrincipal` (operator/admin views). */
  written_by_principal?: string | null;
}

export type PageMetadata = Omit<PageRow, "markdown_body" | "compiled_truth">;
export type PageVersionMetadata = Omit<PageVersionRow, "body_snapshot" | "compiled_truth_snapshot">;

export function normalizeChangeReason(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") throw new OperationError("invalid_params", "reason must be a string");
  const reason = value.trim();
  if (!reason) return null;
  if (/[\r\n\u2028\u2029]/u.test(value) || value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)) {
    throw new OperationError("invalid_params", "reason must be one line of valid Unicode text");
  }
  if ([...reason].length > 500) throw new OperationError("invalid_params", "reason must contain at most 500 Unicode code points");
  return reason;
}

/** JSON with every object's keys sorted, for an order-free comparison. */
function sortedKeysJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

export function hashBody(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

const EMPTY_BODY_HASH = hashBody("");

/** The advisory lock a purge tombstone and a write of the same content in a source share. */
export function tombstoneLockKey(sourceId: string, contentHash: string): string {
  return `memrain:page-purge:${sourceId}:${contentHash}`;
}

/** The stored word for a type a caller named: a kind's own name for any of its words. */
function normaliseType(type: string, allowAdHoc: boolean | undefined, kinds: Kinds): string {
  const t = type.trim().toLowerCase();
  if (allowAdHoc) return t;
  const kind = kinds.byWord.get(t);
  if (kind) return kind.name;
  throw new OperationError("invalid_params", `no kind of page is called ${JSON.stringify(t)}`,
    `Use one of: ${kinds.list.map((k) => k.name).join(", ")}. Leave type out to get the kind of the page's folder.`);
}

/**
 * Idempotent upsert. Two paths:
 *   1. row exists, body+truth+title+type identical → no-op, returns
 *      `changed: false`, no new version row.
 *   2. row exists with different content OR row missing → upsert pages,
 *      append `page_versions` with version_n = max(existing) + 1.
 *
 * A soft-deleted slug takes path 2: the write clears `deleted_at` and the
 * page comes back in place with its version history continued — unless the
 * slug was merged away, in which case the write is refused rather than allowed
 * to shadow the canonical page (see the merge fence below).
 *
 * The whole thing runs in one transaction so a Bedrock failure later in
 * a caller's pipeline cannot leave a page row without its matching
 * version row.
 */
/**
 * Take the per-slug write lock for each slug, in a fixed order so two writers
 * locking the same pair (a rename, a merge) cannot deadlock. Every writer of a
 * page row or its version chain holds it for its transaction: without it two
 * writers read the same row and the same `MAX(version_n)` — an append was lost,
 * a version number reused, a delete flipped under a put. It is transaction-
 * scoped, releases itself at commit or rollback, and covers a slug that has no
 * row yet, which a row lock cannot.
 */
export async function lockPageSlugs(tx: Engine, ...slugs: string[]): Promise<void> {
  if (slugs.length === 0) return;
  // unnest gives the keys back in the order of the array.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext(k)) FROM unnest($1::text[]) AS k", [[...new Set(slugs)].sort().map((slug) => `memrain:page:${slug}`)]);
}

/**
 * lockPageSlugs for a write of rows hung on this page (tags, timeline, raw
 * data, links): judged under the lock, so the page judged is the one the
 * write lands on. For a caller whose access is narrowed (writerRestricted), a
 * page closed to it (closedWriteSlugs) and a missing one are refused alike.
 */
export async function lockPageSlugForWrite(tx: Engine, slug: string): Promise<void> {
  await lockPageSlugs(tx, slug);
  await assertPageOpenForWrite(tx, slug);
}

/**
 * The same for both ends of a link in `sourceId`. The target may name a page
 * not written yet, so a closed target is refused as an address: the words are
 * the same whether or not a page is there.
 */
export async function lockLinkEndsForWrite(tx: Engine, source: string, target: string, sourceId: string | undefined): Promise<void> {
  await lockPageSlugs(tx, source, target);
  await assertPageOpenForWrite(tx, source);
  if ((await closedWriteSlugs(tx, [target], sourceId)).has(target)) throw closedPlaceError(target);
}

async function assertPageOpenForWrite(tx: Engine, slug: string): Promise<void> {
  if (!writerRestricted()) return;
  // scope: upstream whether the one page the caller named exists, never what it holds
  const found = await tx.query(`SELECT 1 FROM pages WHERE slug = $1`, [slug]);
  if (found.rows.length === 0 || (await closedWriteSlugs(tx, [slug])).has(slug)) throw new PageNotFoundError(slug);
}

/** Reconnect wanted links to `slug` with the aliases it already declares. */
async function reconnectWithStoredAliases(tx: Engine, slug: string, sourceId: string): Promise<void> {
  const aliases = await tx.query<{ alias_norm: string }>(
    `SELECT alias_norm FROM page_aliases WHERE slug = $1`,
    [slug],
  );
  await reconnectWantedLinks(tx, slug, sourceId, aliases.rows.map((a) => a.alias_norm));
}

/**
 * Postgres text and jsonb cannot hold U+0000, so one pasted NUL used to fail
 * the whole write. It is removed from the text this write authors; old_text is
 * left alone because stored text never holds a NUL, so it simply fails to match.
 */
function withoutPageTextNul(input: PageInput): PageInput {
  let removed = 0;
  const strip = (s: string): string => {
    const r = stripNul(s);
    removed += r.removed;
    return r.text;
  };
  const out: PageInput = {
    ...input,
    ...(typeof input.title === "string" ? { title: strip(input.title) } : {}),
    ...(typeof input.markdown_body === "string" ? { markdown_body: strip(input.markdown_body) } : {}),
    ...(typeof input.appendContent === "string" ? { appendContent: strip(input.appendContent) } : {}),
    ...(input.edits !== undefined ? { edits: input.edits.map((e) => ({ ...e, new_text: strip(e.new_text) })) } : {}),
    ...(input.compiled_truth !== undefined ? { compiled_truth: wellFormJsonbValue(input.compiled_truth) as Record<string, unknown> } : {}),
  };
  if (removed > 0) {
    console.warn(`[nul_removed] page '${input.slug}': removed ${removed} U+0000 character(s); the page is stored without them`);
  }
  return out;
}

export async function putPage(
  storage: Storage,
  rawInput: PageInput,
): Promise<PutResult> {
  validateSlug(rawInput.slug);
  if (rawInput.sealSecrets === false) return putPageScanned(storage, rawInput, null);
  // The source a credential would be allowed in: the caller's, else the page's owner.
  const owner = typeof rawInput.source_id === "string" && rawInput.source_id.trim().length > 0 ? rawInput.source_id
    // scope: upstream an unscoped (operator) write; only the page's own source id is read
    : (await storage.engine().query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = $1`, [rawInput.slug])).rows[0]?.source_id ?? "default";
  const allow = await allowedSecretFingerprints(storage.engine(), owner);
  for (const fingerprint of rawInput.allowSecretFingerprints ?? []) allow.add(fingerprint);
  const scope: SecretOriginalsScope = { originals: new Map(rawInput.secretOriginals ?? []), allow };
  return withSecretOriginals(scope, () => putPageScanned(storage, rawInput, scope));
}

async function putPageScanned(
  storage: Storage,
  rawInput: PageInput,
  secretScope: SecretOriginalsScope | null,
): Promise<PutResult> {
  const input = withoutPageTextNul(rawInput);
  const changeReason = normalizeChangeReason(input.change_reason);
  if (input.takeMutation && (input.expectedVersion === undefined || !Number.isInteger(input.expectedVersion) || input.expectedVersion < 1 ||
      input.markdown_body !== undefined || input.appendContent !== undefined || input.edits !== undefined || input.outsideText !== undefined ||
      input.compiled_truth !== undefined || input.title !== undefined || input.type !== undefined ||
      input.written_by_principal !== input.takeMutation.actor.principal)) {
    throw new OperationError("invalid_params", "Take mutation requires an existing version, authenticated principal and no other page edits");
  }
  // An explicit (non-blank) type always wins; a blank/omitted type is resolved
  // INSIDE the transaction (below), where the existing row is known — so an
  // omitted-type re-put PRESERVES the page's current type rather than
  // re-inferring it. Inference (slug prefix → type, default `note`) applies
  // only when creating a page with no explicit type.
  const kinds = await pageKinds(storage.engine());
  const explicitType =
    typeof input.type === "string" && input.type.trim() !== ""
      ? normaliseType(input.type, input.allowAdHocType, kinds)
      : null;
  // Credentials never reach the page, its title, its truth, its versions or
  // its search mirror.
  const where = `page '${input.slug}'`;
  const callerSourceForAudit = typeof input.source_id === "string" && input.source_id.trim().length > 0 ? input.source_id : null;
  const secretFindings: SecretFinding[] = [];
  const echo: EchoDictionary = new Map();
  const scanned = await guardWrite(storage.engine(), input.slug, callerSourceForAudit, () => {
    // One echo dictionary for the whole write: a token claimed in the title is
    // also redacted where the body repeats it bare, and the other way round.
    const guard = (text: string): string => {
      const r = guardSecrets(text, where, { echo });
      secretFindings.push(...r.findings);
      return r.text;
    };
    return guardEchoes({
      body: guard(input.markdown_body ?? ""),
      append: input.appendContent !== undefined ? guard(input.appendContent) : undefined,
      // Only the replacement text is new content; old_text must keep matching the stored body.
      newTexts: input.edits?.map((e) => guard(e.new_text)),
      title: typeof input.title === "string" ? guard(input.title) : (input.title ?? null),
      truth: guardSecretsDeep(input.compiled_truth ?? {}, where, secretFindings, echo) as Record<string, unknown>,
      changeReason: changeReason === null || input.takeMutation ? null : guard(changeReason),
    }, echo, secretFindings);
  });
  const appendContent = scanned.append;
  const edits = input.edits?.map((e, i) => ({ ...e, new_text: scanned.newTexts![i]! }));
  const writtenByPrincipal = input.written_by_principal ?? null;
  let edited: PutResult["edited"];
  let takePrepared: PreparedTakeMutation | undefined;
  let kept: GuardedWrite["kept"] = [];
  let appendStart: number | undefined;
  const warnings: string[] = [];
  let body = input.markdown_body === undefined ? "" : scanned.body;
  const truth = scanned.truth;
  let title = scanned.title;
  const writtenBy = input.written_by ?? null;
  // An OMITTED source means "operator, unscoped" — the local CLI, the internal
  // token, the cycle. It is not the `default` tenant. Coercing it to `default`
  // before the ownership check below turned every unscoped write onto a
  // named-source page into permission_denied, which is every page on a brain
  // whose content was moved off `default` (`tenant add` + move). `default` is
  // still the stamp for a NEW page, because the column is NOT NULL.
  // Presence, not truthiness: an omitted/null source is the operator, but an
  // explicitly EMPTY string is a caller that meant to name a source and sent
  // nothing. Treating it as "unscoped" would walk it straight through the
  // ownership fence below, so it is refused instead.
  if (typeof input.source_id === "string" && input.source_id.trim().length === 0) {
    throw new OperationError(
      "invalid_params",
      "source_id must be a non-empty source name when supplied",
      "Omit source_id for an operator write, or name the source.",
    );
  }
  const callerSource = typeof input.source_id === "string" ? input.source_id : null;
  const sourceId = callerSource ?? "default";
  let hashNew = hashBody(body);
  // Sanitize lone UTF-16 surrogates + NUL ONCE, then derive both the jsonb
  // payload and the alias norms from the sanitized value — otherwise a NUL /
  // lone surrogate inside `aliases` would reach the page_aliases TEXT insert
  // (which Postgres rejects) and abort the whole page write (see well-form.ts).
  const safeTruth = wellFormJsonbValue(truth) as Record<string, unknown>;
  let aliasNorms = extractAliasNorms(safeTruth);
  let truthJson = JSON.stringify(safeTruth);

  const engine = storage.engine();
  const memberFence = currentWriteFence();
  const writeLocked = async (tx: Engine): Promise<PutResult> => {
    if (input.expectedOriginDocument) {
      if (input.expectedOriginDocument.sourceId === null || input.expectedOriginDocument.sourceId !== sourceId) {
        throw new OperationError("conflict", "Atom publication requires the source's explicit owner.");
      }
      await lockAtomSource(tx, input.expectedOriginDocument);
      if (!await tryLockAtomSlugs(tx, input.slug)) {
        return { slug: input.slug, version_n: 0, content_hash: "", changed: false, created: false, held: "source_busy" };
      }
    } else {
      await lockPageSlugs(tx, input.slug);
    }
    const existing = await tx.query<{
      content_hash: string;
      markdown_body: string;
      type: string;
      title: string | null;
      compiled_truth: unknown;
      source_id: string;
      deleted_at: string | null;
      version_n: number;
      written_on?: boolean;
    }>(
      // Soft-deleted rows are IN scope here: `pages.slug` is the PK, so a
      // re-put of a deleted slug has nowhere to insert. It resurrects the
      // existing row (deleted_at cleared below), keeping the version chain
      // and the owning source intact.
      `SELECT p.content_hash, p.markdown_body, p.type, p.title, p.compiled_truth, p.source_id,
              p.deleted_at::text AS deleted_at,
              COALESCE(MAX(v.version_n), 0) AS version_n${input.keepOwnText === true ? `, ${writtenOnSql("p.slug", "$2", "$3")} AS written_on` : ""}
       FROM pages p
       LEFT JOIN page_versions v ON v.slug = p.slug
       WHERE p.slug = $1
       GROUP BY p.slug, p.content_hash, p.markdown_body, p.type, p.title, p.compiled_truth,
                p.source_id, p.deleted_at`,
      [input.slug, ...(input.keepOwnText === true ? [writtenBy, writtenByPrincipal] : [])],
    );

    // Before any answer that depends on what is there. A new page is judged by
    // its place alone. An edit answers as for a missing page.
    const notOpen = () => input.takeMutation !== undefined ? new OperationError("permission_denied", "Take page is outside the permitted scope")
      : edits !== undefined || appendContent !== undefined ? new PageNotFoundError(input.slug, CREATE_IT_FIRST) : closedPlaceError(input.slug);
    const closed = existing.rows.length > 0
      ? await closedWriteSlugs(tx, [input.slug], sourceId)
      : await folderClosedPlaces(tx, [input.slug], sourceId);
    if (closed.has(input.slug)) throw notOpen();

    // No cross-tenant overwrite: a slug owned by another source is off-limits.
    // Only a caller that NAMES a source is fenced — the same exemption
    // `indexer-tx.ts` grants its trusted local callers, and for the same
    // reason: fencing the unscoped path breaks re-index, sync and the cycle.
    const owner = existing.rows[0]?.source_id;
    // Rows written ALONGSIDE an existing page (versions, aliases, the redirect
    // probe) carry that page's own source, never the caller's `default`
    // fallback — otherwise an unscoped operator write re-homes a tenant's
    // aliases and version chain into `default`, where the owner's scoped reads
    // no longer see them. On a brand-new page there is no owner and the stamp
    // is the caller's.
    if (callerSource !== null && owner !== undefined && owner !== callerSource) {
      // To a caller whose access is narrowed, a name another source holds reads like a closed one.
      if (writerRestricted()) throw notOpen();
      throw new OperationError(
        "permission_denied",
        `page '${input.slug}' is owned by another source`,
        "Use a slug within your own source, or request access.",
      );
    }
    // A new page lands in the caller's write source, so that is the source judged.
    assertMemberWritable(memberFence, input.slug, owner ?? sourceId);
    if (input.takeMutation) {
      const scope = input.takeMutation.sourceIds;
      const eligible = await tx.query(`SELECT slug FROM pages p WHERE p.slug = $1 AND ${takePageEligibleSql("p", input.takeMutation.excludeDiary)}${takePageOpenSql("p", input.takeMutation.excludeDiary)}`, [input.slug]);
      if (owner === undefined || (scope !== undefined && !scope.includes(owner)) || eligible.rows.length !== 1) {
        throw new OperationError("permission_denied", "Take page is outside the permitted scope");
      }
      assertTakeMutationHolder(existing.rows[0]!.markdown_body, input.takeMutation.mutation, input.takeMutation.actor);
    }
    const currentVersion = Number(existing.rows[0]?.version_n ?? 0);
    if (input.expectedVersion === 0 && existing.rows.length > 0) {
      throw new VersionConflictError(input.slug, currentVersion, 0);
    }
    checkExpectedVersion(input.slug, currentVersion, input.expectedVersion);

    const current = existing.rows[0];
    // An importer that finds its item again writes the page of that item: the tables added to it and their facts are
    // that page's. Any other write on a deleted name starts a new page.
    const imports = current?.written_on === true ? await importsOf(tx, input.slug, writtenBy, writtenByPrincipal) : null;
    // A page somebody wrote on lost the mark that its outside text was made safe; its importer's own version has it.
    const safe = (current?.compiled_truth as Record<string, unknown> | null | undefined)?.[OUTSIDE_NEUTRALIZED] === 1 || imports?.marked === true;
    const returns = current !== undefined && current.deleted_at !== null && input.outsideText === true && safe;
    if (input.expectedAtomPage && !await atomPageMatches(tx, input.slug, input.expectedAtomPage, sourceId)) {
      return { slug: input.slug, version_n: currentVersion, content_hash: current?.content_hash ?? "",
        changed: false, created: false, held: "authored_edit" };
    }
    if (input.requireCleanNewSlug && current === undefined && /--|-(?:\/|$)/.test(input.slug)) {
      throw new OperationError("invalid_params", "New page slugs cannot have repeated or trailing hyphens.",
        "Use single hyphens between words in each slug segment. Existing slugs remain writable.");
    }
    if (input.onlyOverwriteWriter !== undefined && current !== undefined) {
      const latest = await tx.query<{ written_by: string | null }>(
        "SELECT written_by FROM page_versions WHERE slug = $1 ORDER BY version_n DESC LIMIT 1",
        [input.slug],
      );
      if (latest.rows[0]?.written_by !== input.onlyOverwriteWriter) {
        return {
          slug: input.slug, version_n: Number(current.version_n), content_hash: current.content_hash,
          changed: false, created: false, held: "authored_edit",
        };
      }
    }
    if (
      input.preconditionPolicy !== undefined &&
      input.expectedVersion === undefined &&
      current !== undefined &&
      current.deleted_at === null
    ) {
      if (input.preconditionPolicy === "refuse") {
        throw new PreconditionRequiredError(input.slug, Number(current.version_n));
      }
      warnings.push(PRECONDITION_WARNING);
    }
    if (input.takeMutation) {
      if (!current || current.deleted_at !== null) throw new PageNotFoundError(input.slug, CREATE_IT_FIRST);
      takePrepared = prepareTakeMutation(current.markdown_body, input.slug, currentVersion, current.source_id,
        input.takeMutation, changeReason, input.source_id, await storedTakeRowMax(tx, input.slug));
      body = takePrepared.body;
      hashNew = takePrepared.after_hash;
      secretFindings.push(...takePrepared.findings);
      title = current.title;
      const lockedTruth = wellFormJsonbValue(current.compiled_truth ?? {}) as Record<string, unknown>;
      aliasNorms = extractAliasNorms(lockedTruth);
      truthJson = JSON.stringify(lockedTruth);
    } else if (edits !== undefined) {
      if (current === undefined || current.deleted_at !== null) {
        throw new PageNotFoundError(input.slug, CREATE_IT_FIRST);
      }
      // Each new_text was scanned alone; a credential split across edits, or
      // completed by text already on the page, only exists in the result.
      const applied = applyPageEdits(current.markdown_body, edits);
      const guarded = guardSecrets(applied, where, changeReason === null ? {} : { echo });
      assertScanKeptFences(applied, guarded.text);
      secretFindings.push(...guarded.findings);
      body = guarded.text;
      hashNew = hashBody(body);
      edited = { before: current.markdown_body, after: body };
      // Like an append, an edit changes the body only: title and truth come
      // from the row read under the lock.
      title = current.title;
      const lockedTruth = wellFormJsonbValue(current.compiled_truth ?? {}) as Record<string, unknown>;
      aliasNorms = extractAliasNorms(lockedTruth);
      truthJson = JSON.stringify(lockedTruth);
    } else if (appendContent !== undefined) {
      if (current === undefined || current.deleted_at !== null) {
        throw new PageNotFoundError(input.slug, CREATE_IT_FIRST);
      }
      const sep =
        current.markdown_body.length > 0 && !current.markdown_body.endsWith("\n") ? "\n" : "";
      appendStart = current.markdown_body.length;
      body = `${current.markdown_body}${sep}${appendContent}`;
      hashNew = hashBody(body);
      // An append changes the body only. Title and truth come from the row read
      // under the lock too, or a title/truth edit that landed between the
      // caller's read and this write would be silently reverted.
      title = current.title;
      const lockedTruth = wellFormJsonbValue(current.compiled_truth ?? {}) as Record<string, unknown>;
      aliasNorms = extractAliasNorms(lockedTruth);
      truthJson = JSON.stringify(lockedTruth);
    } else if (current !== undefined && current.deleted_at === null && input.markdown_body === undefined) {
      // An omitted body keeps the page's own — a title or truth update must not
      // blank the page underneath it.
      body = current.markdown_body;
      hashNew = current.content_hash;
    } else if (
      current !== undefined &&
      current.deleted_at === null &&
      body.trim() === "" &&
      current.markdown_body.trim() !== "" &&
      input.allowEmptyBody !== true
    ) {
      throw new OperationError(
        "invalid_params",
        `refusing to replace the body of '${input.slug}' with an empty one`,
        "Pass allowEmptyBody (allow_empty_body) to clear a page on purpose, or omit markdown_body to keep it.",
      );
    }

    let own: string[] = [];
    // The source says what it said at the last import: the page stays as somebody left it. Moving an old note to its
    // place would be a new text, which is embedded and read for facts again, for money.
    const brought = input.movedFrom === undefined ? null : await ownTextLeft(tx, input.movedFrom, sourceId, writtenBy, writtenByPrincipal, body);
    const unchanged = !brought?.length && input.keepOwnText === true && input.takeImport !== true && current?.deleted_at === null && imports !== null && sameImport(imports.last, body);
    if (unchanged) {
      body = current!.markdown_body;
      hashNew = current!.content_hash;
    } else if (input.keepOwnText === true) {
      // Deleting a page takes back what was changed in its text; the notes of their own come along.
      // A deleted page at the address an item moves to has older notes than the page the item comes from.
      if (current !== undefined && (current.deleted_at === null || brought === null)) own = ownTextOn(current.markdown_body, current.deleted_at === null ? imports?.base ?? null : null, body);
      if (brought !== null) own.push(...notYetHere(brought, own));
      if (input.outsideText !== true) body = importWithOwnText(current?.markdown_body ?? null, body, own);
      hashNew = hashBody(body);
    }
    if (input.outsideText === true && !unchanged) {
      try {
        body = carryForwardFences(current === undefined ? null : {
          slug: input.slug, markdown_body: input.keepOwnText === true ? splitOwnText(current.markdown_body).rest : current.markdown_body,
          compiled_truth: { ...wellFormJsonbValue(current.compiled_truth ?? {}) as Record<string, unknown>, ...(safe ? { [OUTSIDE_NEUTRALIZED]: 1 } : {}) },
        }, body);
        body = importWithOwnText(current?.markdown_body ?? null, body, own);
      } catch (error) {
        if (!(error instanceof FenceCarryHeldError) || current === undefined) throw error;
        return { slug: input.slug, version_n: currentVersion, content_hash: current.content_hash,
          changed: false, created: false, held: error.reason };
      }
      const guarded = guardSecrets(body, where, changeReason === null ? {} : { echo });
      assertScanKeptFences(body, guarded.text);
      secretFindings.push(...guarded.findings);
      body = guarded.text;
      hashNew = hashBody(body);
    }
    if (input.mergeOlder !== undefined && current?.deleted_at === null) {
      body = input.mergeOlder(current.markdown_body, body);
      hashNew = hashBody(body);
    }
    // Somebody else's write on an import's page: what it adds is not the import's text.
    if (input.outsideText !== true && input.keepOwnText !== true && input.takeMutation === undefined && input.mergeOlder === undefined && current !== undefined && current.deleted_at === null
      && body !== current.markdown_body && await importedPage(tx, input.slug, current.compiled_truth)) {
      const placed = placeOwnText(current.markdown_body, body);
      if (placed !== body) {
        body = placed;
        hashNew = hashBody(body);
        if (edited !== undefined) edited = { before: current.markdown_body, after: body };
        if (appendContent !== undefined) appendStart = Math.max(0, body.lastIndexOf(appendContent.trim()));
      }
    }
    // No body gets past this point with a more trusted writer's fact or take row changed.
    if (current !== undefined && (current.deleted_at === null || returns)) {
      const guarded = await keepTrustedRows(tx, { slug: input.slug, writtenBy, principal: writtenByPrincipal, body },
        { markdown_body: current.markdown_body, version_n: currentVersion });
      kept = guarded.kept;
      if (takePrepared?.supersededRow !== undefined && kept.length > 0) {
        throw new OperationError("permission_denied", `Row ${takePrepared.supersededRow} was written by someone more trusted, so it was not replaced and nothing was written`,
          "Say your own view beside it with takes_add, or ask the brain owner to replace the row.");
      }
      if (guarded.body !== body) {
        body = guarded.body;
        hashNew = hashBody(body);
      }
    }
    // Only a body this write changes is measured, so a page already over the
    // cap can still have its title or truth edited.
    if (current === undefined || body !== current.markdown_body) assertPageBodyWithinCap(input.slug, body);
    const requestedTruth = JSON.parse(truthJson) as Record<string, unknown>;
    const { [OUTSIDE_NEUTRALIZED]: _untrustedMarker, [TEXT_CARRIED]: _versionMark, ...unmarkedTruth } = requestedTruth;
    const oldTruth = current?.compiled_truth as Record<string, unknown> | undefined;
    // When a recording was made is known from its importer alone: a save that leaves the header out keeps it.
    if (current?.deleted_at === null && oldTruth?.voicenotes_first_at !== undefined) unmarkedTruth.voicenotes_first_at ??= oldTruth.voicenotes_first_at;
    const proven = (input.outsideText === true && !unchanged) || (current?.deleted_at === null &&
      oldTruth?.[OUTSIDE_NEUTRALIZED] === 1 &&
      (body === current.markdown_body || preservesOutsideText(splitOwnText(current.markdown_body).rest, splitOwnText(body).rest)));
    truthJson = JSON.stringify(proven ? { ...unmarkedTruth, [OUTSIDE_NEUTRALIZED]: 1 } : unmarkedTruth);

    if (
      (input.preconditionPolicy !== undefined || input.refusePart === true) && input.allowShrink !== true &&
      current?.deleted_at === null && input.markdown_body !== undefined &&
      edits === undefined && appendContent === undefined
    ) {
      const storedBytes = Buffer.byteLength(current.markdown_body, "utf8");
      const contentBytes = Buffer.byteLength(body, "utf8");
      // As it was sent: `body` can hold table rows of a more trusted writer that were put back above.
      const sent = input.markdown_body.trim();
      const halved = input.preconditionPolicy !== undefined && storedBytes > LARGE_PAGE_BYTES && contentBytes < storedBytes / 2;
      // No page_get answers with a page over PAGE_BODY_MAX_BYTES at once, so any shorter text may come from a part of
      // it. A page over half of that may have been read in windows: a text that only leaves some of it out is one.
      const part = input.refusePart === true && (storedBytes > PAGE_BODY_MAX_BYTES
        ? contentBytes < storedBytes
        : storedBytes > PAGE_BODY_MAX_BYTES / 2 && sent !== "" && sent.length < current.markdown_body.trim().length && current.markdown_body.includes(sent));
      if (halved || part) throw new PageShrinkRefusedError(storedBytes, contentBytes);
    }

    // An explicit purge tombstoned this text: no write brings it back, under
    // this slug or another one of the source. An importer does not bring the
    // purged item back with another text either.
    const comesIn = input.outsideText === true && (current === undefined || current.deleted_at !== null);
    if (comesIn || (hashNew !== EMPTY_BODY_HASH && (current === undefined || current.deleted_at !== null || current.content_hash !== hashNew))) {
      const tombstoneSource = current?.source_id ?? sourceId;
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [tombstoneLockKey(tombstoneSource, hashNew)]);
      const partOf = requestedTruth["part_of"];
      const purged = await tx.query(
        `SELECT 1 WHERE EXISTS (SELECT 1 FROM page_purges WHERE source_id = $1 AND content_hash = $2) OR ${purgedRootSql("$3::text[]", "$1")} IS NOT NULL`,
        [tombstoneSource, hashNew, comesIn ? [input.slug, ...(typeof partOf === "string" ? [partOf] : [])] : []],
      );
      if (purged.rows.length > 0) throw new PurgedContentError(input.slug);
    }

    // Merge/rename fence — layered on top of the plain upsert below.
    // An id-keyed store would keep no row for a retired slug to bring back.
    // Here `pages.slug` IS the key, and two operations
    // retire a slug behind a `slug_aliases` redirect: `mergePage` folds the stub
    // into a soft-deleted row PLUS a stub→canonical redirect, and `renamePage`
    // deletes the old row outright and leaves old→new. Either way a write to the
    // retired slug would put a live page on a slug whose exact-match read beats
    // redirect resolution (see `getPage`), so it would shadow the canonical and
    // silently undo the merge/rename. Refuse instead — the same rule the
    // append/revert paths already follow: a write never revives a slug that now
    // only holds a redirect.
    //
    // Guards BOTH the resurrect branch and the create branch below, because a
    // rename leaves no row at all — fencing only the soft-deleted case would be
    // half a rule. Never fires for a live row (that is an ordinary update), and
    // only fires once the canonical is live, so a dangling redirect cannot
    // strand the slug forever. A plain soft-deleted slug with no redirect still
    // resurrects unconditionally, by design (see the upsert note below).
    const liveAtSlug = existing.rows[0]?.deleted_at === null;
    if (!liveAtSlug) {
      const redirect = await tx.query<{ canonical_slug: string }>(
        // The canonical must be live IN THE SAME SOURCE. A live page of that
        // slug under another tenant says nothing about this one, and counting
        // it would let a stale cross-source redirect refuse a legitimate write.
        `SELECT a.canonical_slug
           FROM slug_aliases a
           JOIN pages p ON p.slug = a.canonical_slug
                       AND p.deleted_at IS NULL
                       AND p.source_id = $2
          WHERE a.alias_slug = $1 AND a.source_id = $2
          LIMIT 1`,
        [input.slug, existing.rows[0]?.source_id ?? sourceId],
      );
      const canonical = redirect.rows[0]?.canonical_slug;
      if (canonical !== undefined) {
        // A canonical page the caller may not see is not named.
        if ((await closedWriteSlugs(tx, [canonical])).has(canonical)) throw notOpen();
        // Keyed on the redirect, not on how it got there, so a rename that left
        // one behind is fenced on the same terms as a merge.
        throw new OperationError(
          "invalid_params",
          `page '${input.slug}' now redirects to '${canonical}'; ` +
            `bringing it back would shadow the canonical page`,
          "Write to the canonical slug instead.",
        );
      }
    }

    // Resolve the type now that the existing row is known: explicit wins;
    // else preserve the existing page's type (an omitted-type update must NOT
    // re-type the page); else (new page) infer from the slug, default `note`.
    const prevType = existing.rows[0]?.type;
    const type =
      explicitType ??
      prevType ??
      inferPageType(input.slug, kinds) ?? "note";
    const versionReason = takePrepared ? takePrepared.reason : guardEchoes(scanned.changeReason, echo, secretFindings);

    if (existing.rows.length === 0) {
      // Brand new page.
      await tx.query(
        `INSERT INTO pages (slug, type, title, compiled_truth,
                            markdown_body, content_hash, source_id, trust_tier)
         VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8)`,
        [input.slug, type, title, truthJson, body, hashNew, sourceId, input.trust_tier ?? null],
      );
      await tx.query(
        `INSERT INTO page_versions
           (slug, version_n, hash_prev, hash_new,
            body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal, change_reason)
         VALUES ($1, 1, NULL, $2, $3, $4::text::jsonb, $5, $6, $7, $8)`,
        [input.slug, hashNew, body, truthJson, writtenBy, sourceId, writtenByPrincipal, versionReason],
      );
      await bumpPageGeneration(tx, input.slug);
      await setPageAliases(tx, input.slug, aliasNorms, sourceId);
      await reconnectWantedLinks(tx, input.slug, sourceId, aliasNorms);
      return {
        slug: input.slug,
        version_n: 1,
        content_hash: hashNew,
        changed: true,
        created: true,
      };
    }

    const prev = existing.rows[0]!;
    // JSONB stores object keys in its own order (shorter first), so the stored
    // truth is compared key-order-free; a raw stringify saw every truth whose
    // keys were written in another order as changed and versioned it again.
    const truthEq =
      typeof prev.compiled_truth === "object" &&
      prev.compiled_truth !== null &&
      sortedKeysJson(prev.compiled_truth) === sortedKeysJson(JSON.parse(truthJson));
    // A soft-deleted row is never idempotent however identical the content:
    // the write must reach the update branch below to clear `deleted_at`.
    const idempotent =
      prev.deleted_at === null &&
      prev.content_hash === hashNew &&
      prev.type === type &&
      prev.title === title &&
      truthEq;

    if (idempotent) {
      return {
        slug: input.slug,
        version_n: prev.version_n,
        content_hash: hashNew,
        changed: false,
        created: false,
      };
    }

    // Checked under the slug's write lock, before any version is written, so a
    // tier recorded by a concurrent write is the one compared.
    if (input.refuseLowering === true) {
      await refuseTrustLowering(tx, input.slug, prev.source_id ?? sourceId, writtenBy, writtenByPrincipal, input.trust_tier);
    }

    const nextVersion = prev.version_n + (returns ? 2 : 1);
    // An explicit re-put restores the page; guarded mirrors have already
    // refused a deletion or edit by another writer above.
    const updated = await tx.query(
      `UPDATE pages
         SET type = $2,
             title = $3,
             compiled_truth = $4::text::jsonb,
             markdown_body = $5,
             content_hash = $6,
             updated_at = NOW(),
             deleted_at = NULL,
             trust_tier = CASE WHEN $7::text IS NULL THEN trust_tier
                               ELSE memrain_min_trust_tier(COALESCE(trust_tier, 'owner'), $7::text) END
       WHERE slug = $1 RETURNING slug`,
      [input.slug, type, title, truthJson, body, hashNew, input.trust_tier ?? null],
    );
    if (updated.rows.length !== 1) {
      throw new OperationError("conflict", `page '${input.slug}' vanished during the write`, "Retry the write.");
    }
    if (returns) {
      await restorePageFacts(tx, input.slug);
      await insertRestoredVersion(tx, { slug: input.slug, content_hash: prev.content_hash, source_id: prev.source_id ?? sourceId }, nextVersion - 1, writtenBy, writtenByPrincipal);
      // A deletion at the provider removes the takes the table put into the index.
      if (hasFenceMarker(body, "takes")) await syncTakesFromFence(tx, input.slug, body);
    } else if (prev.deleted_at !== null) await leaveDeletedPageRows(tx, input.slug, writtenByPrincipal);
    await tx.query(
      `INSERT INTO page_versions
         (slug, version_n, hash_prev, hash_new,
          body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal, change_reason)
       VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8, $9, $10)`,
      [
        input.slug,
        nextVersion,
        prev.content_hash,
        hashNew,
        body,
        unchanged ? JSON.stringify({ ...JSON.parse(truthJson) as Record<string, unknown>, [TEXT_CARRIED]: 1 }) : truthJson,
        writtenBy,
        prev.source_id ?? sourceId,
        writtenByPrincipal,
        versionReason,
      ],
    );
    await bumpPageGeneration(tx, input.slug);
    // The page's OWN source, not the caller's fallback: a scoped caller can
    // only reach a page it owns (fenced above), and an unscoped operator must
    // leave the owner's aliases where the owner can read them.
    await setPageAliases(tx, input.slug, aliasNorms, prev.source_id ?? sourceId);
    // A live page already took every reference to its own slug; one coming
    // back, or declaring aliases, may answer references made meanwhile.
    if (prev.deleted_at !== null || aliasNorms.length > 0) {
      await reconnectWantedLinks(tx, input.slug, prev.source_id ?? sourceId, aliasNorms);
    }
    return {
      slug: input.slug,
      version_n: nextVersion,
      content_hash: hashNew,
      changed: true,
      created: false,
    };
  };
  const result = await engine.transaction(async (tx) => {
    if (input.beforeWrite) await input.beforeWrite(tx);
    const r = await writeLocked(tx);
    if (kept.length > 0) {
      // scope: upstream the page this write just judged and holds locked; its own source
      const owned = await tx.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = $1`, [input.slug]);
      r.kept_rows = await fileKeptRows(tx, { slug: input.slug, sourceId: owned.rows[0]!.source_id }, { writtenBy, principal: writtenByPrincipal }, kept);
      warnings.push(keptRowsNote(r.kept_rows));
    }
    if (input.withinWrite) await input.withinWrite(tx, r);
    if (takePrepared && r.changed) {
      const changedRowNums = takePrepared.changedRowNums.filter(n => !kept.some(k => k.fence === "takes" && k.row === n));
      const projected = await syncTakesFromFence(tx, input.slug, body, { changedRowNums, deactivateMissing: false });
      if (takePrepared.supersededRow !== undefined && projected.rowsHeld > 0) {
        throw new OperationError("permission_denied", "The new wording would have to wait for approval, so the old row was not replaced and nothing was written",
          "Add it with takes_add; once it is approved, retract the old row with takes_update.");
      }
      // A row the write gate held is accounted for: the page keeps it, the owner decides.
      if (projected.rowsUpserted + projected.rowsHeld !== changedRowNums.length) throw new OperationError("conflict", "Take mutation could not be projected");
    }
    if (r.changed && secretFindings.length > 0) await auditSecrets(tx, secretFindings, input.slug, callerSource);
    if (r.changed && secretScope !== null && secretScope.originals.size > 0) {
      // scope: upstream the page this write just stored under its slug lock; its own source
      const owned = await tx.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = $1`, [input.slug]);
      await sealPageOriginals(tx, {
        slug: input.slug,
        sourceId: owned.rows[0]?.source_id ?? sourceId,
        fields: { body, title: title ?? "", truth: truthJson },
      }, secretScope.originals);
    }
    if (input.receipt !== undefined) {
      // A retry replays this receipt when the derived work after the commit
      // failed, so an edit stores page_edit's response shape, not the row's.
      const receipt =
        edits !== undefined
          ? pageEditResponse(r, edits.length, edited, secretFindings.length > 0 ? secretFindings.length : undefined)
          : { ok: true, ...r, ...(warnings.length > 0 ? { warnings } : {}) };
      await recordWriteRequest(tx, input.receipt, receipt);
    }
    return r;
  });
  const extras = {
    ...(takePrepared ? { take_mutation: takeMutationSummary(takePrepared) } : {}),
    ...(input.outsideText === true && result.held === undefined ? { outside_body: body } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(edited !== undefined ? { edited } : {}),
    ...(result.changed && appendStart !== undefined ? { append_start: appendStart } : {}),
  };
  // A no-op stored nothing, so there is nothing new to audit; under `flag` the
  // credential sits in the unchanged body and would otherwise be re-audited on
  // every identical re-put.
  if (secretFindings.length === 0) return { ...result, ...extras };
  return { ...result, ...extras, secrets_found: secretFindings.length };
}

/**
 * The tier this write would leave the page at is the one the page_versions
 * trigger (migration 158) computes, capped by the in-process ceiling; a page
 * with no recorded tier is not refused.
 */
async function refuseTrustLowering(
  tx: Engine, slug: string, sourceId: string, writtenBy: string | null,
  principal: string | null, ceiling: TrustTier | undefined,
): Promise<void> {
  // scope: upstream the row putPage already fenced to the caller's source and holds locked
  const r = await tx.query<{ stored: TrustTier | null; writer: TrustTier }>(
    `SELECT p.trust_tier AS stored,
            memrain_min_trust_tier(CASE WHEN $3::text = 'connector-github' THEN 'external'
                                        ELSE memrain_write_trust_tier($4::text, $2::text) END, $5::text) AS writer
       FROM pages p WHERE p.slug = $1`,
    [slug, sourceId, writtenBy, principal, ceiling ?? null],
  );
  const row = r.rows[0];
  if (row?.stored == null || trustRank(row.writer) >= trustRank(row.stored)) return;
  throw new OperationError(
    "trust_lowering_refused",
    `refuse_lowering is set and this ${row.writer}-tier write would lower page '${slug}' from ${row.stored}; nothing was written`,
    `Leave ${slug} as it is, or ask the user before changing a ${row.stored}-tier page without refuse_lowering.`,
  );
}

export interface AppendInput {
  slug: string;
  /** Text to append. A leading newline is added between existing body and the
   *  new chunk only when needed (so callers don't have to worry about it). */
  content: string;
  written_by?: string;
  /**
   * Owning source (tenant). When set, the target page is resolved within this
   * source only — a caller cannot append to a page they do not own (it reads
   * as not found).
   */
  source_id?: string;
  /** A claimed `request_id` (write-requests.ts): its receipt commits with this write. */
  receipt?: WriteRequestKey;
  /** See PutPageInput.refuseLowering. */
  refuseLowering?: boolean;
  /** The authenticated principal behind the write (page_versions.written_by_principal). */
  written_by_principal?: string;
}

export async function appendPage(
  storage: Storage,
  input: AppendInput,
): Promise<PutResult> {
  validateSlug(input.slug);
  if (typeof input.content !== "string" || input.content.length === 0) {
    throw new Error("appendPage: content is required");
  }
  const scope = input.source_id ? [input.source_id] : undefined;
  // Exact read (NOT redirect-aware): a write must target the literal slug. If
  // this slug was renamed away, appending must fail (not found), never
  // silently resurrect the old slug that now only holds a redirect.
  const current = await getPageExact(storage, input.slug, scope);
  if (!current) {
    throw new PageNotFoundError(input.slug, CREATE_IT_FIRST);
  }
  // Tenant write scope (mig047): a scoped caller must NEVER adopt the found
  // row's source_id — that is how an unresolved/mis-scoped principal could
  // append into (and re-stamp) another tenant's page. The scoped getPage above
  // already confines resolution to `input.source_id`, so a mismatch here means
  // a source-blind row leaked through; fail closed rather than write across it.
  // Unscoped (local/CLI) keeps the found row's source_id, unchanged.
  if (input.source_id && current.source_id !== input.source_id) {
    throw new PageNotFoundError(input.slug, CREATE_IT_FIRST);
  }
  const writeSourceId = input.source_id ?? current.source_id;
  // The body itself is NOT built here: putPage appends to the body it reads
  // under the slug's write lock, so racing appends each land after the last
  // instead of all starting from the body read above.
  // Type, title and truth are taken from the locked row inside putPage.
  return putPage(storage, {
    slug: input.slug,
    appendContent: input.content,
    written_by: input.written_by,
    source_id: writeSourceId,
    allowAdHocType: true, // existing type, definitionally allowed
    ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    ...(input.refuseLowering === true ? { refuseLowering: true } : {}),
    ...(input.written_by_principal !== undefined ? { written_by_principal: input.written_by_principal } : {}),
  });
}

export interface GetPageOptions {
  /** Surface a soft-deleted page (deleted_at populated) instead of hiding it. */
  includeDeleted?: boolean;
  /**
   * Also read the page's current version, in the same statement as the body,
   * so the pair can serve as an `expected_version` precondition: a write that
   * commits between two separate reads would pair the old body with the new
   * version, and a conditional put would then overwrite an edit never seen.
   */
  withVersion?: boolean;
}

export async function getPage(
  storage: Storage,
  slug: string,
  sourceIds?: readonly string[],
  opts: GetPageOptions = {},
): Promise<PageRow | null> {
  validateSlug(slug);
  const row = await getPageExact(storage, slug, sourceIds, opts);
  if (row) return row;
  // Miss — the slug may be an OLD name a rename/merge left a redirect for
  // (migration 067). Resolve one hop through the redirect registry and re-read.
  // Zero-cost on the hot path (a live page never reaches here); the extra
  // round-trip is paid only on an actual miss. A redirect that doesn't move the
  // slug (none registered / pre-067 brain) short-circuits without a re-query.
  const canonical = await resolveSlugWithAlias(storage, slug, sourceIds);
  if (canonical === slug) return null;
  return getPageExact(storage, canonical, sourceIds, opts);
}

/** Exact `pages` read by slug, tenant-scoped. No redirect resolution — the
 *  single-hop primitive `getPage` layers the redirect on top of. */
/**
 * Read a page by its exact slug — no rename-redirect hop. A background job that
 * acts for one write uses this: the redirect registry spans every source, so
 * following it could land on another tenant's page.
 */
export async function getPageExact(
  storage: Storage,
  slug: string,
  sourceIds?: readonly string[],
  opts: GetPageOptions = {},
): Promise<PageRow | null> {
  const params: unknown[] = [slug];
  const scope = andSourceScope("source_id", sourceIds, params);
  const deletedFilter = opts.includeDeleted === true ? "" : " AND deleted_at IS NULL";
  const versionCol = opts.withVersion === true
    ? `,
            (SELECT COALESCE(MAX(v.version_n), 0) FROM page_versions v WHERE v.slug = pages.slug)::int AS version`
    : "";
  const r = await storage.engine().query<PageRow>(
    `SELECT slug, type, title, compiled_truth,
            markdown_body, content_hash, source_id,
            created_at::text AS created_at,
            updated_at::text AS updated_at,
            deleted_at::text AS deleted_at${versionCol}
       FROM pages
       WHERE slug = $1${deletedFilter}${scope}`,
    params,
  );
  return r.rows[0] ?? null;
}

export type PageFieldFilter = Readonly<Record<string, ReadonlyArray<string | number | boolean>>>;
const MAX_WHERE_FIELDS = 5;
const MAX_WHERE_VALUES = 20;

/** The `where` of a page list, checked: 1 to 5 fields, each with one value or a list of them. */
export function pageFieldFilter(raw: unknown): PageFieldFilter {
  const fields = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  const out: Record<string, Array<string | number | boolean>> = Object.create(null);
  for (const [key, value] of fields) {
    const values: unknown[] = Array.isArray(value) ? value : [value];
    if (key.length > 100 || values.length === 0 || values.length > MAX_WHERE_VALUES || values.some((v) => !["string", "number", "boolean"].includes(typeof v) || String(v).length > 500)) fields.length = 0;
    else out[key] = values as Array<string | number | boolean>;
  }
  if (fields.length === 0 || fields.length > MAX_WHERE_FIELDS) {
    throw new OperationError("invalid_params", "`where` must name 1 to 5 page fields, each with a value or a list of up to 20 values",
      'Pass e.g. {"status": "active"} or {"status": ["active", "planned"]}.');
  }
  return out;
}

export const LIST_PAGES_SORTS = [
  "updated_desc",
  "updated_asc",
  "created_desc",
  "slug",
] as const;
export type ListPagesSort = (typeof LIST_PAGES_SORTS)[number];

// Whitelisted ORDER BY per sort key — the enum is validated at the boundary
// AND mapped through this table so an unsupported string can never reach SQL.
const PAGE_SORT_SQL: Record<ListPagesSort, string> = {
  updated_desc: `pages.updated_at DESC, slug COLLATE "C" ASC`,
  updated_asc: `pages.updated_at ASC, slug COLLATE "C" ASC`,
  created_desc: `pages.created_at DESC, slug COLLATE "C" ASC`,
  slug: `slug COLLATE "C" ASC`,
};

export interface ListPagesOptions {
  includeBody?: boolean;
  /** Only these pages, each still under every other filter. */
  slugs?: readonly string[];
  slugPrefix?: string;
  /** Part of the title or of the last part of the address; with a `*`, a pattern over the whole title or address. */
  name?: string;
  /** Fields of the page (compiled_truth) that must hold one of these values, alone or in a list. */
  where?: PageFieldFilter;
  excludeDiary?: boolean;
  type?: string;
  since?: string;
  limit?: number;
  /** Meetings only, or everything else (meetings.ts). Meetings carry `held_at` and `recorded_by`, and are listed by when they took place unless `sort` says otherwise. */
  kind?: PageKind;
  /** One of the groups Home counts pages in. */
  group?: PageGroup;
  /** Meetings only: those this service recorded. */
  recordedBy?: MeetingRecorder;
  /** Filter to pages carrying this tag (normalized: trim + lowercase). */
  tag?: string;
  /** Sort order. Default `updated_desc` (the historical ordering). */
  sort?: ListPagesSort;
  /** Include soft-deleted pages (deleted_at populated). Default false. */
  includeDeleted?: boolean;
  /** Restrict to these owning sources. Omit → unscoped (whole brain); `[]` → nothing. */
  sourceIds?: readonly string[];
}

export function listPages(storage: Storage, opts: ListPagesOptions & { includeBody: false }): Promise<PageMetadata[]>;
export function listPages(storage: Storage, opts?: ListPagesOptions & { includeBody?: true }): Promise<PageRow[]>;
export function listPages(storage: Storage, opts: ListPagesOptions): Promise<Array<PageRow | PageMetadata>>;
export async function listPages(
  storage: Storage,
  opts: ListPagesOptions = {},
): Promise<Array<PageRow | PageMetadata>> {
  const limit =
    typeof opts.limit === "number" && opts.limit >= 1 && opts.limit <= 1000
      ? Math.floor(opts.limit)
      : 50;
  validateSlugPrefix(opts.slugPrefix);
  return queryPageList(storage, opts, limit);
}

export function validateSlugPrefix(prefix: string | undefined): void {
  if (prefix === undefined || prefix === "") return;
  try {
    if (prefix.length > MAX_SLUG_LEN) throw new Error("prefix too long");
    validateSlug(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix);
  } catch {
    throw new OperationError("invalid_params", "Invalid slug_prefix.",
      "Use a page slug prefix, optionally ending in /; wildcards and relative paths are not supported.");
  }
}

export async function listPagesPage(storage: Storage, opts: ListPagesOptions & { cursor?: string } = {}): Promise<{
  pages: Array<PageRow | PageMetadata>; next_cursor: string | null; complete: boolean;
}> {
  validateSlugPrefix(opts.slugPrefix);
  const sort = opts.sort ?? (opts.kind === "meeting" ? "held_desc" : "updated_desc");
  const context = createHash("sha256").update(JSON.stringify({
    sort, prefix: opts.slugPrefix ?? "", type: opts.type?.toLowerCase() ?? "", ...(opts.kind ? { kind: opts.kind } : {}), ...(opts.group ? { group: opts.group } : {}), ...(opts.recordedBy ? { by: opts.recordedBy } : {}), ...(opts.name ? { name: opts.name } : {}), ...(opts.where ? { where: opts.where } : {}),
    since: opts.since ?? "", tag: opts.tag?.replace(/\s+/g, " ").trim().toLowerCase() ?? "",
    includeDeleted: opts.includeDeleted === true, excludeDiary: opts.excludeDiary === true,
    sourceIds: opts.sourceIds === undefined ? null : [...new Set(opts.sourceIds)].sort(),
  })).digest("hex");
  const position = opts.cursor === undefined ? undefined : decodePageListCursor(opts.cursor, context, sort !== "slug");
  const limit = typeof opts.limit === "number" && opts.limit >= 1 && opts.limit <= 1000 ? Math.floor(opts.limit) : 50;
  const rows = await queryPageList(storage, opts, limit + 1, position);
  const pages = rows.slice(0, limit);
  const complete = rows.length <= limit;
  const last = pages.at(-1);
  return { pages, complete, next_cursor: complete || !last ? null : encodePageListCursor(context, {
    slug: last.slug, key: sort === "slug" ? null : sort === "held_desc" ? last.held_at! : sort === "created_desc" ? last.created_at : last.updated_at,
  }) };
}

/** How many pages of each type the list would show the reader, the largest first; every meeting counts as `meeting`, whatever its page's type. */
export async function countPagesByType(
  storage: Storage, opts: Pick<ListPagesOptions, "excludeDiary" | "sourceIds">,
): Promise<Array<{ type: string | null; pages: number }>> {
  const { where, lineage, params } = pageListFilter(opts);
  const r = await storage.engine().query<{ type: string | null; pages: number }>(
    // scope: upstream opts.sourceIds and the caller's isolation, as the page list
    `SELECT CASE WHEN ${meetingPageSql("pages")} THEN 'meeting' ELSE type END AS type, count(*)::int AS pages
       FROM pages WHERE ${where.join(" AND ")}${lineage} GROUP BY 1 ORDER BY 2 DESC, 1`,
    params,
  );
  return r.rows;
}

/** The filters of the page list, `types` being every word of the kind asked for; `lineage` closes the pages the reader may not see. */
function pageListFilter(opts: ListPagesOptions, types: readonly string[] = []): { where: string[]; lineage: string; params: unknown[] } {
  const params: unknown[] = [];
  const where: string[] = [];
  if (opts.includeDeleted !== true) where.push("deleted_at IS NULL");
  if (opts.slugPrefix) {
    params.push(opts.slugPrefix.replace(/([\\%_])/g, "\\$1") + "%");
    where.push(`slug LIKE $${params.length} ESCAPE '\\'`);
  }
  if (opts.name) {
    const pattern = opts.name.includes("*");
    const like = opts.name.slice(0, MAX_SLUG_LEN).replace(/([\\%_])/g, "\\$1").replaceAll("*", "%");
    params.push(pattern ? like : `%${like}%`);
    where.push(`(title ILIKE $${params.length} OR ${pattern ? "slug" : "substring(slug from '[^/]*$')"} ILIKE $${params.length})`);
  }
  for (const [key, values] of Object.entries(opts.where ?? {})) {
    // Containment, so the index on compiled_truth serves it.
    where.push(`(${values.flatMap((v) => [v, [v]]).map((v) => `compiled_truth @> $${params.push(JSON.stringify({ [key]: v }))}::text::jsonb`).join(" OR ")})`);
  }
  if (opts.excludeDiary) {
    // Match String.trim() in the dispatcher, including legacy whitespace around types.
    params.push(" \t\n\r\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF");
    where.push(`lower(btrim(COALESCE(type, ''), $${params.length})) NOT IN ('diary', 'journal') AND slug NOT LIKE 'life/diary/%'`);
  }
  if (types.length > 0) {
    params.push(types);
    where.push(`type = ANY($${params.length}::text[])`);
  }
  if (opts.kind) where.push(pageKindFilterSql("pages", opts.kind));
  if (opts.group) where.push(pageGroupFilterSql("pages", opts.group));
  if (opts.recordedBy) where.push(recorderFilterSql("pages", opts.recordedBy));
  if (opts.since) {
    params.push(opts.since);
    where.push(`updated_at >= $${params.length}::timestamptz`);
  }
  if (opts.tag) {
    // Same normalization as the tags CRUD boundary, so `Idea ` matches `idea`.
    params.push(opts.tag.replace(/\s+/g, " ").trim().toLowerCase());
    where.push(
      `EXISTS (SELECT 1 FROM tags t WHERE t.slug = pages.slug AND t.tag = $${params.length})`,
    );
  }
  if (opts.slugs !== undefined) {
    params.push([...opts.slugs]);
    where.push(`slug = ANY($${params.length}::text[])`);
  }
  if (opts.sourceIds !== undefined) {
    params.push([...opts.sourceIds]);
    where.push(`source_id = ANY($${params.length}::text[])`);
  }
  const lineage = `${opts.excludeDiary ? ` AND ${ownerOnlyLineageSql("page", "pages.slug")}` : ""}${andMemberLineage("page", "pages.slug")}`;
  return { where, lineage, params };
}

async function queryPageList(
  storage: Storage, opts: ListPagesOptions, limit: number, position?: PageListPosition,
): Promise<Array<PageRow | PageMetadata>> {
  // Closed pages go before the limit: the cursor names the last row and may not name one of them.
  const { where, lineage, params } = pageListFilter(
    opts, opts.type ? withAllWords(await pageKinds(storage.engine()), [opts.type.toLowerCase()]) : []);
  const meetings = opts.kind === "meeting";
  const byTime = meetings && opts.sort === undefined;
  const order = byTime ? `${meetingAtSql("pages")} DESC, slug COLLATE "C" ASC` : PAGE_SORT_SQL[opts.sort ?? "updated_desc"] ?? PAGE_SORT_SQL.updated_desc;
  if (position) {
    const slug = `$${params.push(position.slug)}`;
    if (opts.sort === "slug") where.push(`slug COLLATE "C" > ${slug} COLLATE "C"`);
    else {
      const column = byTime ? meetingAtSql("pages") : opts.sort === "created_desc" ? "created_at" : "updated_at";
      const direction = opts.sort === "updated_asc" ? ">" : "<";
      // Bind as text so postgres-js does not round the cursor to JS milliseconds.
      const key = `$${params.push(position.key)}::text::timestamptz`;
      where.push(`(${column} ${direction} ${key} OR (${column} = ${key} AND slug COLLATE "C" > ${slug} COLLATE "C"))`);
    }
  }
  params.push(limit);
  const sql = `
    SELECT slug, type, title,${opts.includeBody === false ? "" : " compiled_truth, markdown_body,"}
           content_hash, source_id,
           created_at::text AS created_at,
           updated_at::text AS updated_at,
           deleted_at::text AS deleted_at${meetings ? `,
           ${heldAtSql("pages")} AS held_at, ${recordedBySql("pages")} AS recorded_by` : ""}
      FROM pages
      WHERE ${where.join(" AND ") || "true"}${lineage}
      ORDER BY ${order}
      LIMIT $${params.length}`;
  const r = await storage.engine().query<PageRow | PageMetadata>(sql, params);
  return r.rows;
}

interface PageVersionOptions {
  withPrincipal?: boolean;
  includeBody?: boolean;
  version?: number;
  /** The latest version written at or before this ISO time. */
  knownAsOf?: string;
}

export function pageVersions(storage: Storage, slug: string, limit: number | undefined, sourceIds: readonly string[] | undefined, opts: PageVersionOptions & { includeBody: false }): Promise<PageVersionMetadata[]>;
export function pageVersions(storage: Storage, slug: string, limit?: number, sourceIds?: readonly string[], opts?: PageVersionOptions & { includeBody?: true }): Promise<PageVersionRow[]>;
export function pageVersions(storage: Storage, slug: string, limit: number | undefined, sourceIds: readonly string[] | undefined, opts: PageVersionOptions): Promise<Array<PageVersionRow | PageVersionMetadata>>;
export async function pageVersions(
  storage: Storage,
  slug: string,
  limit = 20,
  sourceIds?: readonly string[],
  opts: PageVersionOptions = {},
): Promise<Array<PageVersionRow | PageVersionMetadata>> {
  validateSlug(slug);
  const cap =
    typeof limit === "number" && limit >= 1 && limit <= 200
      ? Math.floor(limit)
      : 20;
  // Tenant scope (mig047): a scoped caller sees only versions stamped to its
  // own source(s). No-op when unset — the full version chain, as today.
  const params: unknown[] = [slug, cap];
  const sourceFilter = andSourceScope("source_id", sourceIds, params);
  const versionFilter = opts.version === undefined ? "" : ` AND version_n = $${params.push(opts.version)}`;
  const asOfFilter = opts.knownAsOf === undefined ? "" : ` AND written_at <= $${params.push(opts.knownAsOf)}::timestamptz`;
  const r = await storage.engine().query<PageVersionRow | PageVersionMetadata>(
    `SELECT slug, source_id, version_n, hash_prev, hash_new,${opts.includeBody === false ? "" : " body_snapshot, compiled_truth_snapshot,"}
            written_by, change_reason, written_at::text AS written_at${opts.withPrincipal === true ? ", written_by_principal" : ""}
       FROM page_versions
       WHERE slug = $1${sourceFilter}${versionFilter}${asOfFilter}
       ORDER BY version_n DESC
       LIMIT $2`,
    params,
  );
  return r.rows;
}

/**
 * True when a folder rule or participant mode closes any part of these
 * sources to the caller. The rules judge a page by where it is now, and a
 * stored version does not say which folder it was written in, so an old body
 * is open only where the caller passes every rule of the source.
 */
export async function historyClosedByRules(engine: Pick<Engine, "query">, sources: readonly string[]): Promise<boolean> {
  const access = currentFolderAccess();
  if (access === null) return false;
  const r = await engine.query<{ closed: boolean }>(
    // scope: operator-only rule test over the sources of rows the caller's read already returned
    `SELECT EXISTS (SELECT 1 FROM unnest($1::text[]) AS s(id)
       WHERE EXISTS (SELECT 1 FROM access_rules r WHERE r.source_id = s.id AND NOT COALESCE(r.readers && $2::text[], false))
          OR memrain_participant_denied(s.id, '', $2::text[])) AS closed`,
    [[...sources], [...access.identity]],
  );
  return r.rows[0]?.closed !== false;
}

export interface DeleteResult {
  slug: string;
  /** True if the row was already soft-deleted (or absent) — call is idempotent. */
  already_deleted: boolean;
  held?: "source_busy" | "authored_edit";
}

/**
 * Soft delete. The row remains in `pages` with `deleted_at` set so the
 * audit chain in `page_versions` stays intact. Hard delete (DROP-cascade)
 * is intentionally not exposed via MCP — a future GC job will sweep
 * pages whose `deleted_at` is older than retention.
 */
export async function deletePage(
  storage: Storage,
  slug: string,
  writtenBy?: string,
  writeSource?: string,
  opts: { expectedVersion?: number; writtenByPrincipal?: string; changeReason?: string; expectedOriginVersion?: { slug: string; version: number };
    expectedOriginDocument?: AtomSourceExpectation; expectedAtomPage?: AtomPageExpectation } = {},
): Promise<DeleteResult> {
  validateSlug(slug);
  const reason = normalizeChangeReason(opts.changeReason);
  // Tenant write scope (mig047): when a scoped caller supplies its write source,
  // a slug owned by another source reads as "not found" (no-op / already_deleted)
  // — a scoped delete can never soft-delete a sibling tenant's page. Unset
  // (undefined) → no filter, whole-brain by slug exactly as today.
  const scope =
    typeof writeSource === "string" && writeSource.length > 0 ? writeSource : null;
  const engine = storage.engine();
  const memberFence = currentWriteFence();
  const guardedReason = await guardWrite(engine, slug, scope, () => guardSecrets(reason ?? "", `page '${slug}'`));
  // Deadlock-safe: the page's facts are row-locked here, as a concurrent forget locks them.
  return deadlockSafeTransaction(engine, async (tx) => {
    const slugs = [slug, ...(opts.expectedOriginVersion ? [opts.expectedOriginVersion.slug] : [])];
    if (opts.expectedOriginDocument) {
      if (opts.expectedOriginDocument.sourceId === null || opts.expectedOriginDocument.sourceId !== scope) {
        throw new OperationError("conflict", "Atom retirement requires the source's explicit owner.");
      }
      await lockAtomSource(tx, opts.expectedOriginDocument);
      if (!await tryLockAtomSlugs(tx, ...slugs)) return { slug, already_deleted: false, held: "source_busy" };
    } else {
      await lockPageSlugs(tx, ...slugs);
    }
    if (opts.expectedAtomPage && (scope === null || !await atomPageMatches(tx, slug, opts.expectedAtomPage, scope))) {
      return { slug, already_deleted: false, held: "authored_edit" };
    }
    if (opts.expectedOriginVersion) {
      const origin = opts.expectedOriginVersion;
      const owns = await tx.query(`SELECT 1 FROM pages WHERE slug = $1 AND ($2::text IS NULL OR source_id = $2)`, [origin.slug, scope]);
      const version = owns.rows.length ? await currentPageVersion(tx, origin.slug) : 0;
      checkExpectedVersion(origin.slug, version, origin.version);
    }
    const params: unknown[] = [slug];
    let sourceFilter = "";
    if (scope !== null) {
      params.push(scope);
      sourceFilter = ` AND source_id = $${params.length}`;
    }
    const r = await tx.query<{ content_hash: string; deleted_at: string | null; source_id: string }>(
      `SELECT content_hash, deleted_at::text AS deleted_at, source_id
         FROM pages WHERE slug = $1${sourceFilter}`,
      params,
    );
    if ((await closedWriteSlugs(tx, [slug])).has(slug)) r.rows.length = 0;
    assertMemberWritable(memberFence, slug, r.rows[0]?.source_id);
    if (opts.expectedVersion !== undefined) {
      // A page outside the caller's scope reads as absent — version 0 — so the
      // conflict never reports another tenant's version chain.
      const current = r.rows.length === 0 ? 0 : await currentPageVersion(tx, slug);
      checkExpectedVersion(slug, current, opts.expectedVersion);
    }
    if (r.rows.length === 0 || r.rows[0]!.deleted_at !== null) {
      return { slug, already_deleted: true };
    }
    await softDeleteLockedPage(tx, { slug, content_hash: r.rows[0]!.content_hash, source_id: r.rows[0]!.source_id }, {
      writtenBy: writtenBy ?? null,
      writtenByPrincipal: opts.writtenByPrincipal ?? null,
      changeReason: reason === null ? null : guardedReason.text,
    });
    await auditSecrets(tx, guardedReason.findings, slug, scope);
    return { slug, already_deleted: false };
  });
}

/**
 * The soft delete itself, for a live page the caller has locked and read
 * inside `tx`: set `deleted_at`, mark the facts its table listed and append a
 * tombstone version, so the history shows the deletion and restorePage can undo
 * it. Returns the ids of the marked facts.
 */
export async function softDeleteLockedPage(
  tx: Engine,
  page: { slug: string; content_hash: string; source_id: string },
  by: { writtenBy: string | null; writtenByPrincipal: string | null; changeReason: string | null },
): Promise<string[]> {
  const ts = new Date().toISOString();
  const updated = await tx.query(
    `UPDATE pages SET deleted_at = NOW(), updated_at = NOW()
      WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL RETURNING slug`,
    [page.slug, page.source_id],
  );
  if (updated.rows.length !== 1) {
    throw new OperationError("conflict", `page '${page.slug}' vanished during the write`, "Retry the write.");
  }
  const factIds = await retirePageFacts(tx, page.slug);
  const nextN = await tx.query<{ n: number }>(
    `SELECT COALESCE(MAX(version_n), 0)::int + 1 AS n
       FROM page_versions WHERE slug = $1`,
    [page.slug],
  );
  const tombstone = JSON.stringify({ deleted_at: ts });
  // The marker belongs to the page's owner, so its own scoped history read
  // still sees the deletion.
  await tx.query(
    `INSERT INTO page_versions
       (slug, version_n, hash_prev, hash_new,
        body_snapshot, compiled_truth_snapshot, written_by, written_at, source_id, written_by_principal, change_reason)
     VALUES ($1, $2, $3, $3, '', $4::text::jsonb, $5, NOW(), $6, $7, $8)`,
    [page.slug, nextN.rows[0]!.n, page.content_hash, tombstone, by.writtenBy, page.source_id, by.writtenByPrincipal, by.changeReason],
  );
  await bumpPageGeneration(tx, page.slug);
  return factIds;
}

export interface RestoreResult {
  slug: string;
  /** True when a soft-deleted page was undeleted; false if missing or live. */
  restored: boolean;
}

/** The version that says the page came back: what stands before the deletion is the same page's history. */
async function insertRestoredVersion(
  tx: Engine, page: { slug: string; content_hash: string; source_id: string }, version: number, writtenBy: string | null, principal: string | null,
): Promise<void> {
  await tx.query(
    `INSERT INTO page_versions
       (slug, version_n, hash_prev, hash_new,
        body_snapshot, compiled_truth_snapshot, written_by, written_at, source_id, written_by_principal)
     VALUES ($1, $2, $3, $3, '', $4::text::jsonb, $5, NOW(), $6, $7)`,
    [page.slug, version, page.content_hash, JSON.stringify({ restored_at: new Date().toISOString() }), writtenBy, page.source_id, principal],
  );
}

/**
 * Undelete a soft-deleted page (clear `deleted_at`) with the facts its table
 * listed. The page row + its full
 * version history are kept on delete specifically so this is possible; without
 * it an accidental `page_delete` is unrecoverable. Records a restore event in
 * the version chain. No-op (restored:false) when the page is missing or live.
 */
export async function restorePage(
  storage: Storage,
  slug: string,
  writtenBy?: string,
  writeSource?: string,
  /** `tx`: the caller's transaction; it locks the slugs first when it restores several (lockPageSlugs). */
  opts: { writtenByPrincipal?: string; tx?: Engine } = {},
): Promise<RestoreResult> {
  validateSlug(slug);
  // Tenant write scope (mig047): a scoped caller can only undelete a page in its
  // own source; another tenant's soft-deleted page reads as "not found"
  // (restored:false). Unset → whole-brain by slug, unchanged.
  const scope =
    typeof writeSource === "string" && writeSource.length > 0 ? writeSource : null;
  const engine = storage.engine();
  const memberFence = currentWriteFence();
  const restore = async (tx: Engine): Promise<RestoreResult> => {
    await lockPageSlugs(tx, slug);
    const params: unknown[] = [slug];
    let sourceFilter = "";
    if (scope !== null) {
      params.push(scope);
      sourceFilter = ` AND source_id = $${params.length}`;
    }
    const r = await tx.query<{ content_hash: string; deleted_at: string | null; source_id: string }>(
      `SELECT content_hash, deleted_at::text AS deleted_at, source_id
         FROM pages WHERE slug = $1${sourceFilter}`,
      params,
    );
    if ((await closedWriteSlugs(tx, [slug])).has(slug)) r.rows.length = 0;
    assertMemberWritable(memberFence, slug, r.rows[0]?.source_id);
    if (r.rows.length === 0 || r.rows[0]!.deleted_at === null) {
      return { slug, restored: false };
    }
    const updated = await tx.query(
      `UPDATE pages SET deleted_at = NULL, updated_at = NOW() WHERE slug = $1${sourceFilter} RETURNING slug`,
      params,
    );
    if (updated.rows.length !== 1) {
      throw new OperationError("conflict", `page '${slug}' vanished during the write`, "Retry the write.");
    }
    await restorePageFacts(tx, slug);
    const nextN = await tx.query<{ n: number }>(
      `SELECT COALESCE(MAX(version_n), 0)::int + 1 AS n
         FROM page_versions WHERE slug = $1`,
      [slug],
    );
    await insertRestoredVersion(tx, { slug, content_hash: r.rows[0]!.content_hash, source_id: r.rows[0]!.source_id }, nextN.rows[0]!.n,
      writtenBy ?? null, opts.writtenByPrincipal ?? null);
    await bumpPageGeneration(tx, slug);
    // References written while it was deleted wait in wanted_links.
    await reconnectWithStoredAliases(tx, slug, r.rows[0]!.source_id);
    return { slug, restored: true };
  };
  return opts.tx === undefined ? deadlockSafeTransaction(engine, restore) : restore(opts.tx);
}

export interface RevertResult {
  slug: string;
  /** True when the body was rolled back (false = page missing/deleted, version
   *  not found, target is an event marker, or content already identical). */
  reverted: boolean;
  /** The target version reverted TO (null when not found). */
  from_version: number | null;
  /** The NEW version number created by the revert (null when no change). */
  new_version: number | null;
  reason?: string;
  /** Rows of a more trusted writer the old version did not have as they are now; they stayed. */
  kept_rows?: KeptRow[];
  /** Facts, takes and dated entries the old version did not have; they stayed. */
  saved_since?: SavedSince & { message: string };
  warnings?: string[];
}

const SAVED_SINCE_NOTE = "The text went back. These facts, takes and dated entries were saved after that version, so they stayed (row numbers for facts and takes, a count for entries). Remove one with forget_fact or page_edit.";

/**
 * Roll a page's body back to a prior `page_versions` snapshot. memrain keeps a
 * full body snapshot per version but offered no rollback until now. Reverting
 * creates a NEW version with the old content (history is append-only, never
 * rewritten); reuses `putPage` so type/title are preserved and the change flows
 * through the normal write path (generation bump, links, facts). Facts, takes
 * and dated entries saved since stay (revert-rows.ts).
 */
export async function revertPage(
  storage: Storage,
  slug: string,
  targetVersion: number,
  writtenBy?: string,
  writeSource?: string,
  opts: { expectedVersion?: number; writtenByPrincipal?: string; changeReason?: string } = {},
): Promise<RevertResult> {
  validateSlug(slug);
  normalizeChangeReason(opts.changeReason);
  // Tenant write scope (mig047): confine the page fetch, the version snapshot
  // read, and the re-put to the caller's write source. A slug owned by another
  // tenant resolves to "page not found" here — a scoped revert can never roll
  // back a sibling tenant's page. Unset → whole-brain by slug, unchanged.
  const scope =
    typeof writeSource === "string" && writeSource.length > 0 ? writeSource : null;
  // Exact read (NOT redirect-aware): revert re-puts under this literal slug, so
  // following a redirect here would resurrect a renamed-away slug. A revert of
  // an old slug correctly reports "page not found".
  const page = await getPageExact(storage, slug, scope !== null ? [scope] : undefined);
  if (!page || (await closedWriteSlugs(storage.engine(), [slug])).has(slug)) {
    return { slug, reverted: false, from_version: null, new_version: null, reason: "page not found or deleted" };
  }
  if (await historyClosedByRules(storage.engine(), [page.source_id ?? "default"])) {
    throw new OperationError("permission_denied", "page_revert: a folder rule in this page's source is closed to you, and an old version may come from that folder",
      "Write the text you want with page_put or page_edit, or ask the brain owner to revert it.");
  }
  const snapParams: unknown[] = [slug, targetVersion];
  let snapFilter = "";
  if (scope !== null) {
    snapParams.push(scope);
    snapFilter = ` AND source_id = $${snapParams.length}`;
  }
  const snap = await storage.engine().query<{
    body_snapshot: string;
    compiled_truth_snapshot: Record<string, unknown>;
  }>(
    `SELECT body_snapshot, compiled_truth_snapshot
       FROM page_versions WHERE slug = $1 AND version_n = $2${snapFilter}`,
    snapParams,
  );
  const row = snap.rows[0];
  if (!row) {
    return { slug, reverted: false, from_version: null, new_version: null, reason: `version ${targetVersion} not found` };
  }
  // An event marker (delete/restore) carries no real body — refuse to revert to
  // it (it would blank the page); use page_restore for deletion events.
  const truth = row.compiled_truth_snapshot ?? {};
  if (
    Object.hasOwn(truth, "deleted_at") ||
    Object.hasOwn(truth, "restored_at")
  ) {
    return { slug, reverted: false, from_version: targetVersion, new_version: null, reason: "target is a delete/restore event, not a content version" };
  }
  // Preserve the CURRENT title + type: page_versions has no title column, and
  // putPage does NOT preserve an omitted title (it nulls it). Passing the live
  // title keeps revert body-only — and keeps revert-to-identical idempotent
  // (omitting it would null the title, forcing a spurious version).
  let saved: SavedSince = {};
  const put = await putPage(storage, {
    slug,
    markdown_body: row.body_snapshot,
    mergeOlder: (now, older) => {
      const merged = revertKeepingRows(now, older);
      saved = merged.saved;
      return merged.body;
    },
    // Reverting to a version whose body was empty is a deliberate clear.
    allowEmptyBody: true,
    compiled_truth: truth,
    ...(opts.changeReason !== undefined ? { change_reason: opts.changeReason } : {}),
    ...(page.title != null ? { title: page.title } : {}),
    ...(writtenBy ? { written_by: writtenBy } : {}),
    // Stamp the re-put with the caller's write source so putPage's cross-tenant
    // guard accepts it (the page is owned by `scope`, not 'default').
    ...(scope !== null ? { source_id: scope } : {}),
    // Checked by putPage under the slug lock, so an edit that lands between
    // the snapshot read above and the re-put is caught, not reverted over.
    ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}),
    ...(opts.writtenByPrincipal !== undefined ? { written_by_principal: opts.writtenByPrincipal } : {}),
  });
  return {
    slug,
    reverted: put.changed,
    from_version: targetVersion,
    new_version: put.changed ? put.version_n : null,
    ...(put.kept_rows ? { kept_rows: put.kept_rows, warnings: put.warnings } : {}),
    ...(Object.keys(saved).length > 0 ? { saved_since: { ...saved, message: SAVED_SINCE_NOTE } } : {}),
  };
}

/**
 * What a page was built from follows it to its new slug, and rows built from
 * the page name it there; left behind, a page made from a closed source would
 * read as open after a rename.
 */
async function moveLineage(tx: Engine, fromSlug: string, toSlug: string): Promise<void> {
  // scope: upstream the page the rename locked and judged; lineage rows only
  await tx.query(
    `WITH gone AS (DELETE FROM derived_origins WHERE row_kind = 'page' AND row_id = $1 RETURNING origin_source_id, recorded_at)
     INSERT INTO derived_origins (row_kind, row_id, origin_source_id, recorded_at)
     SELECT 'page', $2, origin_source_id, recorded_at FROM gone ON CONFLICT DO NOTHING`,
    [fromSlug, toSlug],
  );
  await tx.query(
    `WITH gone AS (
       DELETE FROM derived_origin_refs WHERE (row_kind = 'page' AND row_id = $1) OR (ref_kind = 'ref' AND ref_id = $1)
       RETURNING row_kind, row_id, ref_kind, ref_id, recorded_at)
     INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id, recorded_at)
     SELECT row_kind, CASE WHEN row_kind = 'page' AND row_id = $1 THEN $2 ELSE row_id END,
            ref_kind, CASE WHEN ref_kind = 'ref' AND ref_id = $1 THEN $2 ELSE ref_id END, recorded_at
       FROM gone ON CONFLICT DO NOTHING`,
    [fromSlug, toSlug],
  );
}

export interface RenameResult {
  from_slug: string;
  to_slug: string;
  /** True when the page moved; false = source missing, target taken, same slug. */
  renamed: boolean;
  reason?: string;
  /** Per-table rows carried across (observability only). */
  moved?: Record<string, number>;
}

export interface RenameOptions {
  written_by?: string;
  writtenByPrincipal?: string;
  expectedVersion?: number;
  /** Interactive rename: refuse imported pages and remove the old search mirror atomically. */
  manual?: boolean;
  excludeDiary?: boolean;
  /** Owning source (tenant). When set, the rename resolves + carries ONLY within
   *  this source — a page owned by another tenant reads as "not found". */
  source_id?: string;
}

/** Run one statement of a rename and count the rows it returns under `label`. */
type MoveRows = (label: string, sql: string, params: unknown[]) => Promise<void>;

/**
 * Promises follow a renamed page with everything a person decided about them. A conversation's reference is made from
 * the page's name (`pageThreadRef`) and stands in each promise's key and in a mute, so it is made again: under the old
 * one the next change of the page would open every promise a second time. A mail thread's reference is the provider's.
 */
async function movePromises(tx: Engine, move: MoveRows, fromSlug: string, toSlug: string, sourceId: string): Promise<void> {
  const refs = [pageThreadRef(sourceId, fromSlug), pageThreadRef(sourceId, toSlug)];
  await move("loop_threads", `UPDATE loop_threads SET page_slug = $2 WHERE page_slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
  await move(
    "open_loops",
    `UPDATE open_loops
        SET page_slug = CASE WHEN page_slug = $1 THEN $2 ELSE page_slug END,
            thread_ref = CASE WHEN thread_ref = $3 THEN $4 ELSE thread_ref END,
            dedup_key = replace(dedup_key, $3, $4),
            evidence = (SELECT COALESCE(jsonb_agg(CASE WHEN x.e->>'page_slug' = $1 THEN jsonb_set(x.e, '{page_slug}', to_jsonb($2::text)) ELSE x.e END ORDER BY x.n), '[]'::jsonb)
                          FROM jsonb_array_elements(evidence) WITH ORDINALITY AS x(e, n))
      WHERE source_id = $5 AND (page_slug = $1 OR evidence @> jsonb_build_array(jsonb_build_object('page_slug', $1::text)))
      RETURNING 1 AS one`,
    [fromSlug, toSlug, ...refs, sourceId],
  );
  // No page has the new name, so a mute under it is left over from one that is gone.
  await tx.query(`DELETE FROM loop_suppressions WHERE source_id = $1 AND kind = 'thread' AND value_hash = $2`, [sourceId, refs[1]]);
  await move(
    "loop_mutes",
    `UPDATE loop_suppressions SET value_hash = $2 WHERE source_id = $3 AND kind = 'thread' AND value_hash = $1 RETURNING 1 AS one`,
    [...refs, sourceId],
  );
}

/**
 * Rename (or merge-forward) a page to a new slug, preserving its history WITHIN
 * the current global-slug-PK model — NO composite-PK / integer-page-id schema
 * change (that overhaul stays deferred; see composite_pk_precursor test).
 *
 * The move is transactional: a new `pages` row is inserted at `toSlug`, every
 * substrate table that keys on the slug is re-pointed old→new, the old row is
 * deleted, and a durable `old→new` redirect is written to `slug_aliases`
 * (migration 067) so stale `[[old-slug]]` wikilinks and direct `page_get
 * old-slug` calls still resolve. Carried tables: page_versions, links
 * (source+target), tags, timeline_events, entity_facts, hot_memory,
 * page_aliases.
 *
 * SEARCH MIRROR: the `documents`/`chunks`/`embeddings` projection is NOT moved
 * here — its ids are derived from the mirror `source_path`, so re-keying it in
 * place would fight the FK graph. Instead the existing cycle backstop
 * (`reconcilePageMirrors`) re-mirrors the new slug and drops the old orphan on
 * its next pass — the same self-healing path a normal page_put relies on. The
 * manual rename removes the old mirror in this transaction instead.
 *
 * No-op results (renamed:false): source page missing/deleted, target slug
 * already taken (live OR soft-deleted — the global PK forbids a second row), or
 * from==to.
 */
export async function renamePage(
  storage: Storage,
  fromSlug: string,
  toSlug: string,
  opts: RenameOptions = {},
): Promise<RenameResult> {
  validateSlug(fromSlug);
  validateSlug(toSlug);
  if (fromSlug === toSlug) {
    return { from_slug: fromSlug, to_slug: toSlug, renamed: false, reason: "from and to slugs are identical" };
  }
  const scope =
    typeof opts.source_id === "string" && opts.source_id.length > 0
      ? opts.source_id
      : null;
  const writtenBy = opts.written_by ?? null;
  const engine = storage.engine();
  const memberFence = currentWriteFence();
  // Deadlock-safe: the fact re-point holds row locks and `carryFactWithdrawals`
  // then takes the withdraw lock, the order a concurrent forget uses too, so
  // Postgres can pick either side as the victim (see retry.ts).
  return deadlockSafeTransaction(engine, async (tx) => {
    await lockPageSlugs(tx, fromSlug, toSlug);
    // Source page must exist, be live, and (when scoped) be owned by the caller.
    const srcParams: unknown[] = [fromSlug];
    let srcFilter = "";
    if (scope !== null) {
      srcParams.push(scope);
      srcFilter = ` AND source_id = $${srcParams.length}`;
    }
    // Before the page's row: whoever mutes a promise holds this lock when they reach for the row.
    // scope: upstream srcFilter holds the caller's source when there is one; the page is judged below
    const at = (await tx.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL${srcFilter}`, srcParams)).rows[0];
    if (at) await lockLoopMutes(tx, at.source_id);
    // The row stays locked to the end: whatever hangs a row on this page (a reading run, a rating) takes no address
    // lock, and one added after its table was moved would be deleted with the old page.
    const src = await tx.query<{ source_id: string; content_hash: string; type: string }>(
      `SELECT source_id, content_hash, type FROM pages
        WHERE slug = $1 AND deleted_at IS NULL${srcFilter} FOR UPDATE`,
      srcParams,
    );
    if (src.rows.length === 0 || (await closedWriteSlugs(tx, [fromSlug])).has(fromSlug)) {
      return { from_slug: fromSlug, to_slug: toSlug, renamed: false, reason: "source page not found or deleted" };
    }
    const ownerSource = src.rows[0]!.source_id;
    if ((await folderClosedPlaces(tx, [toSlug], ownerSource)).has(toSlug)) throw closedPlaceError(toSlug);
    assertMemberWritable(memberFence, fromSlug, ownerSource);
    if (opts.excludeDiary && (fromSlug.startsWith("life/diary/") || ["diary", "journal"].includes(src.rows[0]!.type.trim().toLowerCase()))) {
      throw new PageNotFoundError(fromSlug);
    }
    if (opts.expectedVersion !== undefined) {
      checkExpectedVersion(fromSlug, await currentPageVersion(tx, fromSlug), opts.expectedVersion);
    }
    if (opts.manual) {
      if (/--|-(?:\/|$)/.test(toSlug)) {
        throw new OperationError("invalid_params", "New page slugs cannot have repeated or trailing hyphens.");
      }
      const imported = await tx.query<{ managed: boolean }>(
        `SELECT (s.kind IN ('github', 'transcript', 'mailbox', 'calendar', 'code', 'webhook', 'chat', 'meeting', 'drive', 'folder')
          OR p.compiled_truth->>'provider' = 'github'
          OR (p.compiled_truth ? 'conversation_id' AND p.compiled_truth ? 'format')
          OR EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = p.slug
            AND v.written_by IN ('connector-github', 'transcripts-ingest'))) AS managed
         FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.slug = $1`,
        [fromSlug],
      );
      if (imported.rows[0]?.managed === true) {
        throw new OperationError("importer_managed", "An importer manages this page's slug.",
          "Rename it in the upstream source so the next import cannot recreate the old slug.");
      }
    }

    // Target slug must be globally free — the `pages.slug` PK forbids a second
    // row for it, even a soft-deleted one.
    const dst = await tx.query<{ slug: string }>(
      `SELECT slug FROM pages WHERE slug = $1`,
      [toSlug],
    );
    if (dst.rows.length > 0) {
      if ((await closedWriteSlugs(tx, [toSlug])).has(toSlug)) throw closedPlaceError(toSlug);
      return { from_slug: fromSlug, to_slug: toSlug, renamed: false, reason: "target slug already exists" };
    }

    // Insert the new row as a copy of the old (fresh generation/salience — the
    // cycle re-derives those; created_at carried so provenance survives).
    await tx.query(
      `INSERT INTO pages
         (slug, type, title, compiled_truth, markdown_body,
          content_hash, source_id, created_at, updated_at, trust_tier)
       SELECT $2, type, title, ${renamedRecordingTruthSql("p")}, markdown_body,
              content_hash, source_id, created_at, NOW(), trust_tier
         FROM pages p WHERE slug = $1`,
      [fromSlug, toSlug],
    );

    const moved: Record<string, number> = {};
    const move: MoveRows = async (label, sql, params) => {
      const r = await tx.query<{ one: number }>(sql, params);
      moved[label] = r.rows.length;
    };

    // FK children (ON DELETE CASCADE, no ON UPDATE) — re-point BEFORE deleting
    // the old row so the delete cascades nothing.
    await move(
      "page_versions",
      `UPDATE page_versions SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    // The hashes of pruned versions follow the page, so its purge still tombstones them.
    await move("page_version_pruned_hashes", `UPDATE page_version_pruned_hashes SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    await move("trust_proposals", `UPDATE trust_proposals SET page_slug = $2 WHERE page_slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    // The verdicts on competing links, and the owner's dismissals, follow too. Their evidence hash holds the old
    // name, so it is marked: the next edge-contradictions run gives them the hash under the new one.
    const renamed = (col: string) => `CASE WHEN ${col} = $1 THEN $2 ELSE ${col} END`;
    await move(
      "edge_contradiction_proposals",
      `UPDATE edge_contradiction_proposals
          SET subject_slug = ${renamed("subject_slug")}, a_slug = LEAST(${renamed("a_slug")}, ${renamed("b_slug")}),
              b_slug = GREATEST(${renamed("a_slug")}, ${renamed("b_slug")}),
              evidence_hash = CASE WHEN evidence_hash LIKE 'moved:%' THEN evidence_hash ELSE 'moved:' || evidence_hash END
        WHERE $1 IN (subject_slug, a_slug, b_slug) RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    // "These are different people", and what the owner was shown or decided about things a background run learned.
    // standing_questions stays: its key is made from the question, not from the page that answers it.
    await move(
      "entity_dedupe_rejections",
      `WITH gone AS (DELETE FROM entity_dedupe_rejections WHERE source_id = $3 AND $1 IN (a_slug, b_slug) RETURNING *),
            n AS (SELECT *, ${renamed("a_slug")} COLLATE "C" AS a, ${renamed("b_slug")} COLLATE "C" AS b FROM gone)
       INSERT INTO entity_dedupe_rejections (source_id, a_slug, b_slug, a_fingerprint, b_fingerprint, decided_by, decided_at)
       SELECT source_id, LEAST(a, b), GREATEST(a, b), CASE WHEN a < b THEN a_fingerprint ELSE b_fingerprint END,
              CASE WHEN a < b THEN b_fingerprint ELSE a_fingerprint END, decided_by, decided_at
         FROM n WHERE a <> b ON CONFLICT DO NOTHING RETURNING 1 AS one`,
      [fromSlug, toSlug, ownerSource],
    );
    await move(
      "learned_items",
      `UPDATE learned_items li SET subject_slug = ${renamed("subject_slug")},
              target_key = CASE WHEN kind IN ('page_filled', 'night_page') AND subject_slug = $1 AND NOT EXISTS (
                  SELECT 1 FROM learned_items x WHERE x.kind = li.kind AND x.source_id = $3 AND x.target_key = $2 || '#' || split_part(li.target_key, '#', 2))
                THEN $2 || '#' || split_part(target_key, '#', 2) ELSE target_key END,
              detail = CASE WHEN kind = 'duplicate_to_confirm' THEN jsonb_set(detail, '{members}',
                  (SELECT jsonb_agg(CASE WHEN m = $1 THEN $2 ELSE m END) FROM jsonb_array_elements_text(detail->'members') m)) ELSE detail END
        WHERE source_id = $3 AND (subject_slug = $1 OR (kind = 'duplicate_to_confirm' AND detail->'members' ? $1)) RETURNING 1 AS one`,
      [fromSlug, toSlug, ownerSource],
    );
    await move(
      "timeline_events",
      `UPDATE timeline_events SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    await move(
      "page_aliases",
      `UPDATE page_aliases SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    // Which revision the loops extractor read: the page is not paid for again under its new name. The target name
    // can hold no row of its own: a row goes with its page, and the target has none.
    await move("loop_extract_scans", `UPDATE loop_extract_scans SET page_slug = $2 WHERE page_slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    await movePromises(tx, move, fromSlug, toSlug, ownerSource);
    await move("timeline_event_pages", `UPDATE timeline_events SET event_slug = $2 WHERE event_slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    await move("links_origin", `UPDATE links SET origin_slug = $2 WHERE origin_slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    // People's ratings, and what the facts extractor read of this text: without them it is paid for again.
    for (const table of ["retrieval_feedback", "retrieval_weights", "facts_window_reads", "facts_page_cuts"]) {
      await move(table, `UPDATE ${table} SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`, [fromSlug, toSlug]);
    }
    // No row here goes with its page, so the new name can hold one of an earlier page.
    await move(
      "facts_backfill_scans",
      `UPDATE facts_backfill_scans s SET slug = $2 WHERE slug = $1 AND source_id = $3
          AND NOT EXISTS (SELECT 1 FROM facts_backfill_scans x WHERE x.source_id = $3 AND x.slug = $2
                             AND x.content_hash = s.content_hash AND x.extractor_version = s.extractor_version) RETURNING 1 AS one`,
      [fromSlug, toSlug, ownerSource],
    );
    // The recording keeps its page, so its next update lands under the new name. A name another recording was once
    // pinned to stays that recording's.
    await move(
      "webhook_recordings",
      `UPDATE webhook_recordings r SET slug = $2 WHERE slug = $1 AND source_id = $3
          AND NOT EXISTS (SELECT 1 FROM webhook_recordings x WHERE x.integration = r.integration AND x.source_id = $3 AND x.slug = $2) RETURNING 1 AS one`,
      [fromSlug, toSlug, ownerSource],
    );
    await move(
      "wanted_links",
      `UPDATE wanted_links SET from_slug = $2 WHERE from_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    await move(
      "links_out",
      `UPDATE links SET source_slug = $2 WHERE source_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    // Inbound edges: drop rows that would collide with an existing (source,
    // to, type, source_id, link_source) edge before re-pointing, so the UPDATE can't trip
    // the tenant-aware unique key.
    await tx.query(
      `DELETE FROM links l
        WHERE l.target_slug = $1
          AND EXISTS (
            SELECT 1 FROM links x
             WHERE x.source_slug = l.source_slug
               AND x.target_slug = $2
               AND x.type = l.type
               AND x.source_id = l.source_id
               AND x.link_source = l.link_source)`,
      [fromSlug, toSlug],
    );
    await move(
      "links_in",
      `UPDATE links SET target_slug = $2 WHERE target_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );

    // Non-FK data tables keyed by the slug.
    await move(
      "raw_data_replaced",
      `DELETE FROM raw_data r WHERE r.slug IN ($1, $2) AND EXISTS (
         SELECT 1 FROM raw_data o WHERE o.slug IN ($1, $2)
           AND o.slug <> r.slug AND o.source = r.source
           AND (o.created_at, o.id) > (r.created_at, r.id)
       ) RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    await move(
      "raw_data",
      `UPDATE raw_data SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    await move(
      "tags",
      `UPDATE tags SET slug = $2 WHERE slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    // A replacement waiting for approval is about the same person as its fact, so it follows with it. One whose fact
    // moved to somebody else before keeps the old name, and its approval refuses (rules/standing-rules.ts).
    await move(
      "waiting_replacements",
      `UPDATE standing_rules r SET entity_slug = lower($2) FROM entity_facts f
        WHERE r.status = 'proposed' AND r.fact_action = 'replace' AND r.entity_slug = lower($1)
          AND f.id = r.fact_id AND f.source_id = r.source_id AND f.entity_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    const facts = await rekeyFacts(tx, fromSlug, toSlug, null, `renamed to ${toSlug}`);
    moved.entity_facts = facts.moved;
    if (facts.retired > 0) moved.facts_retired = facts.retired;
    // Forgotten claims follow the facts to the new slug (migration 112).
    const withdrawnFacts = await carryFactWithdrawals(tx, fromSlug, toSlug, null);
    if (withdrawnFacts > 0) moved.withdrawn_facts = withdrawnFacts;
    await move(
      "hot_memory",
      `UPDATE hot_memory SET entity_slug = $2 WHERE entity_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );
    await move(
      "hot_memory_sources",
      `UPDATE hot_memory SET source_slug = $2 WHERE source_slug = $1 RETURNING 1 AS one`,
      [fromSlug, toSlug],
    );

    await moveLineage(tx, fromSlug, toSlug);

    if (opts.manual) {
      await removePageFromSearch(storageWithin(tx), fromSlug, ownerSource);
    }

    // Drop the old row — its FK children are already moved, so nothing cascades.
    await moveSecretOccurrences(tx, fromSlug, toSlug);
    await tx.query(`DELETE FROM pages WHERE slug = $1`, [fromSlug]);

    // Durable redirect old→new (source-scoped) + a tombstone version on the new
    // page so the move shows up in history.
    await setSlugAlias(tx, {
      alias_slug: fromSlug,
      canonical_slug: toSlug,
      source_id: scope ?? ownerSource,
      notes: "rename",
    });
    const nextN = await tx.query<{ n: number }>(
      `SELECT COALESCE(MAX(version_n), 0)::int + 1 AS n
         FROM page_versions WHERE slug = $1`,
      [toSlug],
    );
    const marker = JSON.stringify({ renamed_from: fromSlug, renamed_at: new Date().toISOString() });
    await tx.query(
      `INSERT INTO page_versions
         (slug, version_n, hash_prev, hash_new,
          body_snapshot, compiled_truth_snapshot, written_by, written_at, source_id, written_by_principal)
       VALUES ($1, $2, $3, $3, '', $4::text::jsonb, $5, NOW(), $6, $7)`,
      [toSlug, nextN.rows[0]!.n, src.rows[0]!.content_hash, marker, writtenBy, ownerSource, opts.writtenByPrincipal ?? null],
    );
    await bumpPageGeneration(tx, toSlug);
    // The new slug may be a name other pages already link to.
    await reconnectWithStoredAliases(tx, toSlug, ownerSource);

    return { from_slug: fromSlug, to_slug: toSlug, renamed: true, moved };
  });
}
