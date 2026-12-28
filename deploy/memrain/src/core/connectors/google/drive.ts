/**
 * The Google Drive adapter: every file the connected account can read (its
 * own drive, files shared with it, and the shared drives it belongs to) as
 * one page per file, keyed by the file id. One stream per account.
 *
 *   - The first pass takes the Changes API start token before anything is
 *     listed, then lists every file that is not trashed (`files.list`, all
 *     drives, paged). Once the listing is through, the stream rests on that
 *     token, so nothing changed during the listing is missed.
 *   - Later passes read `changes.list` from the stored token. Each page's
 *     `nextPageToken` is a resume point and the last page's
 *     `newStartPageToken` is the next run's start; the engine moves the
 *     cursor only once every item of a page is settled.
 *   - A large drive is listed over many runs, for days. Every run reads
 *     `changes.list` first even so, and moves the token kept in the listing's
 *     cursor: what is new never waits for the listing. A listed file that
 *     differs from what is stored may be an older copy than a change brought,
 *     so it is asked for by its id. When Google refuses the token in the
 *     middle of a listing, the listing goes on with a new one and counts as
 *     incomplete (below), as a change between the two tokens may be missed.
 *   - A change that says the file is trashed goes through the engine's
 *     upstream deletion path, a recoverable soft delete, behind the
 *     mass-delete guard. One that says it was removed does not say why:
 *     deleted, or no longer shared with the account. Such a file is missing.
 *   - Once a week, and whenever Google says the stored token is not a valid
 *     page token, the whole drive is listed again; every stored file the
 *     relist did not touch is missing. Any other error of the change feed
 *     fails the run like any other request. An unchanged file is not downloaded again: the adapter reads
 *     its stored item back and sends it without a body (UnchangedSyncItem).
 *   - A missing file is asked about by its id (proveGone). One in the trash is
 *     gone. Google answers 404 for a deleted file and for one the account may
 *     no longer read alike, and a file can change its owner, so a 404 proves
 *     nothing unless Google called the file trashed before: its page stays
 *     until a person decides.
 *   - The listing spans every drive (`corpora=allDrives`), where Google may
 *     answer `incompleteSearch` and leave files out. Such a listing still
 *     syncs the files it returned, but counts none it did not see as missing: the
 *     reconcile is skipped, a warning is logged and the relist is tried again
 *     a day later. (`corpora=user` would not list a shared drive's files that
 *     were never shared with the account itself, and one listing per shared
 *     drive would need a cursor per drive; the skipped reconcile keeps the
 *     single listing safe.) A listing entry without its id or type counts the
 *     same: it fails without a hold and the listing retires nothing. A file
 *     that once had a page and is now left out or refused is held, which
 *     keeps its page.
 *
 * Reading a file:
 *
 *   - Google Docs and Slides are exported as text/plain; Sheets as an xlsx
 *     workbook, read by the document extractor so every sheet is kept (a CSV
 *     export holds only the first sheet).
 *   - PDF, Office, OpenDocument, RTF and text files are downloaded
 *     (`alt=media`) and read by the document extractor (core/file-extract.ts),
 *     which runs documents in a child process with size, time and memory caps.
 *   - Folders, shortcuts, other Google types (Forms, Sites, Drawings, Maps)
 *     and media (images, audio, video, fonts) are not documents and are left
 *     out without a record.
 *   - Minified or generated code (generated-code.ts), any other type, a file over MEMRAIN_FILE_EXTRACT_MAX_BYTES, one its
 *     owner blocked from download, an export Google refuses as too large, and
 *     an encrypted, damaged or textless file is one failing item held at once
 *     with its reason (the connector's refusal ledger), until the file changes.
 *
 * `config.shared_drives`, when set, is the list of shared drive ids to read;
 * files of the account's own drive and files shared with it are always read,
 * and an empty list reads no shared drive. Unset (or null) reads every shared
 * drive the account can. The Connections page picks them from listSharedDrives.
 * The pages of a shared drive left out are kept or removed as the person chose
 * (containers.ts): the relist never deletes the kept ones, and reading a drive
 * again lists the drive anew (widerListingCursor), since the change feed only
 * names what changes from then on. A file moved into a drive left out is there
 * and out of scope, like one in a folder left out (below).
 *
 * `config.drive_excluded_folders` lists folder ids not to read. A file is out
 * of scope when every chain of its parents reaches one of them (a file also
 * placed in a folder that is read stays). Parents are read with files.get per
 * folder, cached for the run and counted in its request allowance; a file
 * whose folders Google does not describe is held without its content, until
 * they can be read (an outage stops the page instead). An out-of-scope file is
 * neither deleted nor missing: the change feed and the weekly relist hold it
 * for the owner's confirm of the current scope change (scopeDeletions), so a
 * folder moved into an excluded one takes its files out as each of them
 * changes, and the next relist takes out the rest. An account whose folder
 * choice was never saved has nothing to confirm, and keeps the page. Saving
 * another set (changeDriveScope)
 * raises `config.drive_scope_revision`; the stream then lists the drive again,
 * and the files that listing no longer shows are held for the owner, tagged
 * with that revision, instead of deleted.
 *
 * Read-only: the adapter only ever sends GET requests, and the scope it asks
 * for (drive.readonly) cannot change a file. Rate limits and server errors are
 * waited out and retried by the connector client; past its cap the run stops
 * partial and the next one resumes from the same cursor.
 */
import { extname } from "node:path";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { GENERATED_CODE, isGeneratedCode, isGeneratedName } from "../generated-code.ts";
import { driveFileSlug, renderDriveFile } from "../render.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { getItem, inTransaction, LEFT_OUT_KEPT, oversizeSkipMessage, priorSkip, readCursor, releaseScopeHolds, skipStillHolds, triesSpent, writeCursor } from "../sync-store.ts";
import { refScope, shortHash, type ConnectorContext, type DriveFile } from "../model.ts";
import { settledOn, type FailedSyncItem, type ItemBudget, type PageResult, type RefetchContext, type RefetchResult, type SyncAccount, type SyncAdapter, type SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import type { Engine } from "../../engine/interface.ts";
import { EXTRACT_FORMATS_REVISION, extractLimitsFromEnv, type ExtractFailureCode, type ExtractLimits, withFormatsRevision } from "../../file-extract.ts";
import { extractFailureIsFinal, fileText } from "../../folder-files.ts";

/** The account service this adapter syncs. */
export const GOOGLE_DRIVE_SERVICE = "drive";
export const DRIVE_STREAM = "gdrive";
/** Every item id of this adapter starts with it; a relist reconciles by it. */
export const DRIVE_ITEM_PREFIX = "gdrive:";

const DAY_MS = 86_400_000;
/**
 * Files per page. Each one may be downloaded and extracted before the page
 * is handed to the engine, so a page stays small enough to finish well
 * inside the run lock.
 */
const PAGE_SIZE = 20;
const RELIST_EVERY_MS = 7 * DAY_MS;
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
const MAX_CURSOR_FIELD = 4096;
export const MAX_SHARED_DRIVES = 200;
const SHARED_DRIVE_ID_RE = /^[\w-]{1,200}$/;
const SHARED_DRIVE_LIST_PAGE_SIZE = 100;
const SHARED_DRIVE_LIST_PAGES = 10;
const SHARED_DRIVE_LIST_MAX_BYTES = 4 * 1024 * 1024;
/** How soon a relist is tried again after Google answered one incompletely. */
const INCOMPLETE_RETRY_MS = DAY_MS;
const FILE_FIELDS = "id,name,mimeType,createdTime,modifiedTime,size,md5Checksum,webViewLink,trashed,driveId,parents,capabilities/canDownload";
export const MAX_EXCLUDED_FOLDERS = 200;
/** Parent lookups one run may send; past it the run stops like a spent request allowance and the next one goes on. */
const MAX_FOLDER_LOOKUPS = 1000;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FOLDER_LIST_PAGE_SIZE = 100;
const FOLDER_LIST_PAGES = 10;
const ALL_DRIVES = { supportsAllDrives: "true", includeItemsFromAllDrives: "true" } as const;

const GOOGLE_APPS = "application/vnd.google-apps.";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Google's own formats and what each is exported as, with the extension the extractor reads it by. */
const EXPORTS: Readonly<Record<string, { mime: string; ext: string }>> = {
  "application/vnd.google-apps.document": { mime: "text/plain", ext: ".txt" },
  "application/vnd.google-apps.spreadsheet": { mime: XLSX, ext: ".xlsx" },
  "application/vnd.google-apps.presentation": { mime: "text/plain", ext: ".txt" },
};

/** Uploaded files the extractor reads, with the extension a nameless one is read by. */
const DOWNLOADS: Readonly<Record<string, string>> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  [XLSX]: ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "application/msword": ".doc",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.ms-outlook": ".msg",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/x-markdown": ".md",
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "text/html": ".html",
};

const MEDIA_PREFIXES = ["image/", "video/", "audio/", "font/"];

/** Fixed text per extraction failure: the extractor's own detail can quote the file, except `cut_short`'s, which names its caps. */
const EXTRACT_MESSAGES: Readonly<Record<Exclude<ExtractFailureCode, "cut_short">, string>> = {
  // Marked with the extractor's formats revision, so a skip under an older one is read again (skipStillHolds).
  unsupported: withFormatsRevision("the file is not in a format the extractor reads"),
  oversize: "the file is larger than the extraction cap",
  encrypted: "the file is password-protected",
  corrupt: "the file is damaged and could not be read",
  timeout: "reading the file ran past the extraction time limit; it is tried again",
  empty: "the file holds no text (a scanned PDF has no text layer)",
};

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * The stream's cursor.
 *
 *   full  — listing every file; `token` is the change token taken before the
 *           listing began, `pageToken` the listing's next page, `since`, on a
 *           relist, when it began, for the reconcile at its end, and
 *           `incomplete` whether Google left files out of any page so far;
 *   delta — reading changes from `token`; `listedAt` is when the last full
 *           listing finished, so the weekly relist knows when it is due.
 */
export interface DriveCursor {
  v: 1;
  mode: "full" | "delta";
  token: string;
  pageToken: string | null;
  since: string | null;
  listedAt: string | null;
  incomplete: boolean;
  /** On a delta cursor: the extractor formats revision the last full listing read under (1 when absent). */
  formats?: number;
  /** On a full listing: it reads again files skipped under an older formats revision (SyncAdapter.rereadListing). */
  reread?: boolean;
  /** The drive_scope_revision the stream reads under (0 when absent). */
  scope?: number;
  /** A scope change's revision whose relist has not completed yet: its reconcile holds what it did not list. */
  retire?: number;
  /** On a scope change's listing: `since` is when its first page was asked for, without the clock margin. */
  exact?: boolean;
  /** On a full listing: files listed since it last began at the first page. */
  listed?: number;
  /** On a full listing: the most files listed before it had to start over. */
  reached?: number;
  /** On a full listing: how many times in a row it started over without getting further than `reached`. */
  restarts?: number;
}

/** Restarts in a row that get no further before a listing counts as stalled. */
const STALLED_RESTARTS = 3;

function cursorField(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === "string" && v !== "" && v.length <= MAX_CURSOR_FIELD ? v : undefined;
}

/** The stored cursor; null for none, or for one this version cannot read. */
export function parseDriveCursor(cursor: string | null): DriveCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || (raw.mode !== "full" && raw.mode !== "delta")) return null;
  const token = cursorField(raw.token);
  const pageToken = cursorField(raw.pageToken);
  const since = cursorField(raw.since);
  const listedAt = cursorField(raw.listedAt);
  if (token === undefined || token === null || pageToken === undefined || since === undefined || listedAt === undefined) return null;
  if ((since !== null && Number.isNaN(Date.parse(since))) || (listedAt !== null && Number.isNaN(Date.parse(listedAt)))) return null;
  if (raw.incomplete !== undefined && typeof raw.incomplete !== "boolean") return null;
  if (raw.formats !== undefined && !(Number.isSafeInteger(raw.formats) && (raw.formats as number) > 0)) return null;
  if (raw.reread !== undefined && typeof raw.reread !== "boolean") return null;
  for (const k of ["scope", "retire"] as const) if (raw[k] !== undefined && !(Number.isSafeInteger(raw[k]) && (raw[k] as number) > 0)) return null;
  // A scope change's listing under way since an earlier version may count files a run under the former scope saw:
  // it starts over from its first page, which stores nothing twice.
  if (raw.mode === "full" && raw.retire !== undefined && pageToken !== null && raw.exact !== true) {
    return { v: 1, mode: "full", token, pageToken: null, since, listedAt, incomplete: false, ...(raw.reread === true ? { reread: true } : {}), ...scopeOf(raw as Partial<DriveCursor>) };
  }
  return {
    v: 1, mode: raw.mode, token, pageToken, since, listedAt, incomplete: raw.incomplete === true,
    ...(raw.formats !== undefined ? { formats: raw.formats as number } : {}),
    ...(raw.reread === true ? { reread: true } : {}),
    ...scopeOf(raw as Partial<DriveCursor>),
    ...(raw.exact === true ? { exact: true } : {}),
    ...Object.fromEntries((["listed", "reached", "restarts"] as const).filter((k) => isCount(raw[k])).map((k) => [k, raw[k]])),
  };
}

function isCount(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) >= 0;
}

/** A cursor's scope fields, to carry into the next one. */
function scopeOf(st: Partial<DriveCursor>): Pick<DriveCursor, "scope" | "retire"> {
  return { ...(st.scope ? { scope: st.scope } : {}), ...(st.retire ? { retire: st.retire } : {}) };
}

/** A delta cursor whose last full listing read under an older extractor: the next run lists the drive again. */
function formatsStale(st: DriveCursor): boolean {
  return st.mode === "delta" && (st.formats ?? 1) < EXTRACT_FORMATS_REVISION;
}

/** Whether a value has the shape of a shared drive id. */
export function isSharedDriveId(v: unknown): v is string {
  return typeof v === "string" && SHARED_DRIVE_ID_RE.test(v);
}

/** The shared drives to read: null for all of them. */
export function sharedDriveAllowlist(account: SyncAccount): ReadonlySet<string> | null {
  const raw = account.config?.["shared_drives"];
  if (!Array.isArray(raw)) return null;
  const ids = raw.filter(isSharedDriveId);
  return new Set(ids.slice(0, MAX_SHARED_DRIVES));
}

/** The folder ids the account does not read. */
export function driveExcludedFolders(account: Pick<SyncAccount, "config">): ReadonlySet<string> {
  const raw = account.config?.["drive_excluded_folders"];
  return new Set(Array.isArray(raw) ? raw.filter(isSharedDriveId).slice(0, MAX_EXCLUDED_FOLDERS) : []);
}

/** How many times the account's set of excluded folders changed. */
export function driveScopeRevision(account: Pick<SyncAccount, "config">): number {
  const raw = account.config?.["drive_scope_revision"];
  return Number.isSafeInteger(raw) && (raw as number) > 0 ? raw as number : 0;
}

/**
 * Since when an item must have been seen for its file to be known in scope, as
 * a timestamptz literal: while a relist runs, only what it has listed so far
 * counts, and a scope change of which no page is listed yet, or whose last
 * listing came back incomplete, vouches for nothing. `-infinity` when nothing
 * is open.
 */
export function driveSeenSince(account: Pick<SyncAccount, "config">, cursor: string | null): string {
  const revision = driveScopeRevision(account);
  const st = parseDriveCursor(cursor);
  if (st === null) return revision > 0 ? "infinity" : "-infinity";
  if ((st.scope ?? 0) !== revision) return "infinity";
  if (st.retire !== undefined && (st.since === null || st.pageToken === null)) return "infinity";
  return st.since ?? "-infinity";
}

/** Where a file lies against the account's excluded folders; `unknown` when what lies above it could not be read. */
type FolderScope = "in" | "out" | "unknown";

/** A file's parents, null when malformed. None at all is the top of a drive, or of what is shared with the account. */
function parentIds(file: Json): readonly string[] | null {
  if (file.parents === undefined) return [];
  return Array.isArray(file.parents) && file.parents.every(isSharedDriveId) ? file.parents : null;
}

/**
 * The cursor that starts a scope change of `revision` over a stored one: a
 * relist from its change token whose reconcile holds, tagged with the
 * revision, what it does not list. Null without a stored cursor: the first
 * listing reads the new scope anyway and has nothing to take out.
 */
export function scopeRelistCursor(cursor: string | null, revision: number, now: number): string | null {
  const st = parseDriveCursor(cursor);
  if (st === null) return null;
  const since = new Date(now - RECONCILE_CLOCK_MARGIN_MS).toISOString();
  const next: DriveCursor = {
    v: 1, mode: "full", token: st.token, pageToken: null, since, listedAt: null, incomplete: false,
    ...(st.reread === true || formatsStale(st) ? { reread: true } : {}),
    ...(revision > 0 ? { scope: revision, retire: revision } : {}),
  };
  return JSON.stringify(next);
}

/**
 * The cursor that lists every file again from the first page because the
 * account reads more shared drives than before. Like the weekly relist, it
 * marks as missing what it does not find; a listing already under way starts over, as
 * its earlier pages passed over the drives' files. Null without a stored
 * cursor: the first listing reads them anyway.
 */
export function widerListingCursor(cursor: string | null, now: number): string | null {
  const st = parseDriveCursor(cursor);
  if (st === null) return null;
  const since = st.mode === "full" ? st.since : new Date(now - RECONCILE_CLOCK_MARGIN_MS).toISOString();
  const next: DriveCursor = {
    v: 1, mode: "full", token: st.token, pageToken: null, since, listedAt: null, incomplete: false,
    ...(st.reread === true || formatsStale(st) ? { reread: true } : {}), ...scopeOf(st),
  };
  return JSON.stringify(next);
}

/**
 * Save the account's excluded folders as a scope change, in one transaction
 * (the caller's, when `engine` is one): the set and a raised
 * drive_scope_revision go into its config, the earlier changes' holds read as live again (releaseScopeHolds), and a stored gdrive
 * cursor becomes a relist (scopeRelistCursor), which holds again under the new
 * revision what is still out of scope. A run in flight that
 * writes its older cursor back is caught by the adapter, which starts the
 * same relist whenever the cursor's revision is not the config's. Returns the
 * new revision, or null for no such account.
 */
export async function changeDriveScope(engine: Engine, accountId: string, folders: readonly string[], now: Date): Promise<number | null> {
  return inTransaction(engine, async (tx) => {
    const r = await tx.query<{ rev: number | string }>(
      `UPDATE connector_accounts
          SET config = config || jsonb_build_object('drive_excluded_folders', $2::text::jsonb,
                'drive_scope_revision', COALESCE((config->>'drive_scope_revision')::int, 0) + 1),
              updated_at = NOW()
        WHERE id = $1 RETURNING (config->>'drive_scope_revision')::int AS rev`,
      [accountId, JSON.stringify(folders)],
    );
    if (r.rows.length === 0) return null;
    const rev = Number(r.rows[0]!.rev);
    await releaseScopeHolds(tx, accountId);
    const relist = scopeRelistCursor(await readCursor(tx, accountId, DRIVE_STREAM), rev, now.getTime());
    if (relist !== null) await writeCursor(tx, accountId, DRIVE_STREAM, relist, now);
    return rev;
  });
}

export interface DriveFolderEntry {
  id: string;
  name: string;
}

/**
 * The folders directly under `parent` (a folder id, or "root" for My Drive),
 * following `nextPageToken` for FOLDER_LIST_PAGES pages at most, sorted by
 * name. `complete` is false when Google has more. GET only.
 */
export async function listDriveFolders(
  client: ConnectorClient,
  parent: string,
): Promise<{ ok: true; folders: DriveFolderEntry[]; complete: boolean } | { ok: false; response: ConnectorResponse }> {
  if (!isSharedDriveId(parent)) throw new Error("listDriveFolders: invalid parent id");
  const folders: DriveFolderEntry[] = [];
  const seen = new Set<string>();
  let pageToken: string | null = null;
  for (let page = 0; page < FOLDER_LIST_PAGES; page++) {
    const q = new URLSearchParams({
      q: `'${parent}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`,
      corpora: "allDrives", ...ALL_DRIVES, pageSize: String(FOLDER_LIST_PAGE_SIZE), fields: "nextPageToken,files(id,name)",
    });
    if (pageToken !== null) q.set("pageToken", pageToken);
    const res = await client.get(`/drive/v3/files?${q.toString()}`, { maxBytes: SHARED_DRIVE_LIST_MAX_BYTES });
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.files) || !pageTokenField(res.body.nextPageToken)) {
      return { ok: false, response: { ...res, class: "challenge", body: null, error: "unexpected folder list response" } };
    }
    pageToken = str(res.body.nextPageToken);
    for (const f of res.body.files as unknown[]) {
      if (!isRecord(f) || !isSharedDriveId(f.id) || seen.has(f.id)) continue;
      seen.add(f.id);
      folders.push({ id: f.id, name: (str(f.name) ?? f.id).slice(0, 200) });
    }
    if (pageToken === null) break;
  }
  return { ok: true, folders: folders.sort((a, b) => a.name.localeCompare(b.name)), complete: pageToken === null };
}

export interface SharedDriveEntry {
  id: string;
  name: string;
}

/**
 * The shared drives the account is a member of (`drives.list` with its own
 * access), following `nextPageToken` up to MAX_SHARED_DRIVES of them. Entries
 * without a usable id are left out. `complete` is false when Google has more
 * than the list holds, so a caller never takes a drive missing from it for
 * one the account cannot read. GET only.
 */
export async function listSharedDrives(
  client: ConnectorClient,
): Promise<{ ok: true; drives: SharedDriveEntry[]; complete: boolean } | { ok: false; response: ConnectorResponse }> {
  const drives: SharedDriveEntry[] = [];
  const seen = new Set<string>();
  let pageToken: string | null = null;
  let complete = true;
  for (let page = 0; page < SHARED_DRIVE_LIST_PAGES; page++) {
    const q = new URLSearchParams({ pageSize: String(SHARED_DRIVE_LIST_PAGE_SIZE), fields: "nextPageToken,drives(id,name)" });
    if (pageToken !== null) q.set("pageToken", pageToken);
    const res = await client.get(`/drive/v3/drives?${q.toString()}`, { maxBytes: SHARED_DRIVE_LIST_MAX_BYTES });
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.drives) || !pageTokenField(res.body.nextPageToken)) {
      return { ok: false, response: { ...res, class: "challenge", body: null, error: "unexpected shared drive list response" } };
    }
    pageToken = str(res.body.nextPageToken);
    for (const d of res.body.drives as unknown[]) {
      if (!isRecord(d) || !isSharedDriveId(d.id) || seen.has(d.id)) continue;
      if (drives.length >= MAX_SHARED_DRIVES) {
        complete = false;
        break;
      }
      seen.add(d.id);
      drives.push({ id: d.id, name: (str(d.name) ?? d.id).slice(0, 200) });
    }
    if (pageToken === null || !complete) break;
  }
  // Stopped at the cap or the page limit with pages left: Google has more.
  if (pageToken !== null) complete = false;
  return { ok: true, drives: drives.sort((a, b) => a.name.localeCompare(b.name)), complete };
}

/** How a file of this type is read: exported, downloaded, refused with a reason, or left out. */
type ReadPlan =
  | { how: "export"; mime: string; ext: string }
  | { how: "download"; ext: string }
  | { how: "refuse" }
  | { how: "skip" };

export function drivePlan(mimeType: string): ReadPlan {
  const exported = EXPORTS[mimeType];
  if (exported) return { how: "export", ...exported };
  if (mimeType.startsWith(GOOGLE_APPS)) return { how: "skip" };
  if (MEDIA_PREFIXES.some(p => mimeType.startsWith(p))) return { how: "skip" };
  const ext = DOWNLOADS[mimeType];
  if (ext !== undefined) return { how: "download", ext };
  if (mimeType.startsWith("text/")) return { how: "download", ext: ".txt" };
  return { how: "refuse" };
}

/** A file's version: its content and what the page shows of it; a sharing change alone does not re-read the file. */
function fileVersion(file: Json): string {
  return shortHash([
    str(file.modifiedTime) ?? "", str(file.md5Checksum) ?? "", str(file.size) ?? "", str(file.name) ?? "", str(file.mimeType) ?? "", str(file.driveId) ?? "", str(file.webViewLink) ?? "",
  ].join("|"));
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

/**
 * Google's answer that the page token sent is not one it takes: an `errors`
 * entry located at the `pageToken` parameter, or, with one of `bareStatuses`,
 * errors none of which names a location (what Google answers, as a bare
 * `badRequest`, for a token issued under a grant that has since lapsed).
 * Callers read it only for a request that sent a token, and start over once.
 * Nothing else (a missing file, a revoked scope, an API that is off) is read as
 * a token to start over from.
 */
export function invalidPageToken(res: ConnectorResponse, bareStatuses: readonly number[] = [400, 410]): boolean {
  if (res.status !== 400 && res.status !== 404 && res.status !== 410) return false;
  const body = res.errorBody;
  if (!isRecord(body) || !isRecord(body.error) || !Array.isArray(body.error.errors)) return false;
  const errors = body.error.errors.filter(isRecord);
  if (errors.some(e => e.location === "pageToken")) return true;
  if (!bareStatuses.includes(res.status) || errors.length === 0) return false;
  return errors.every(e => e.location === undefined);
}

/** A page token field: absent, or a non-empty string. */
function pageTokenField(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v !== "");
}

/** The reason Google gives in an error body (`errors[0].reason`), when it gives one. */
function errorReason(body: unknown): string | null {
  if (!isRecord(body) || !isRecord(body.error) || !Array.isArray(body.error.errors)) return null;
  const first: unknown = body.error.errors[0];
  return isRecord(first) ? str(first.reason) : null;
}

/**
 * Extraction failures the same bytes always repeat: the file is skipped with
 * its reason until it changes. A timeout or a damaged file (which also stands
 * for a crashed or unavailable extractor) stays a failure and is retried.
 */
const PERMANENT_EXTRACT: ReadonlySet<ExtractFailureCode> = new Set(["unsupported", "oversize", "encrypted", "empty"]);

type FileOutcome = SyncItem | { deleted: string } | { response: ConnectorResponse } | null;

class Adapter implements SyncAdapter {
  private readonly ctx: ConnectorContext;
  private readonly allowlist: ReadonlySet<string> | null;
  private readonly limits: ExtractLimits;
  private readonly excludedFolders: ReadonlySet<string>;
  private readonly scopeRevision: number;
  /** Each folder's parents, as listed or looked up this run; null when they could not be read. */
  private readonly folderParents = new Map<string, readonly string[] | null>();
  /** Where each folder lies against the excluded ones, as worked out this run. */
  private readonly folderScopes = new Map<string, FolderScope>();
  private listingRestarted = false;
  /** Whether this run has read the change feed to its end; the listing waits for it. */
  private changesRead = false;
  private folderLookups = 0;

  constructor(
    private readonly account: SyncAccount,
    private readonly now: () => number,
    env: NodeJS.ProcessEnv,
    private readonly engine: Engine | null,
  ) {
    this.ctx = { service: "google_drive", accountLabel: account.accountLabel ?? "", refScope: refScope(account.config) };
    this.allowlist = sharedDriveAllowlist(account);
    this.limits = extractLimitsFromEnv(env);
    this.excludedFolders = driveExcludedFolders(account);
    this.scopeRevision = driveScopeRevision(account);
  }

  streams(): string[] {
    return (this.account.services ?? []).includes(GOOGLE_DRIVE_SERVICE) ? [DRIVE_STREAM] : [];
  }

  private pageSize(budget: ItemBudget | undefined): string {
    return String(Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE)));
  }

  /** The first listing of the drive: a full listing with no relist start. */
  firstListing(cursor: string): boolean {
    const st = parseDriveCursor(cursor);
    return st !== null && st.mode === "full" && st.since === null;
  }

  /** A listing of the drive again because the extractor reads more formats than when it was last listed. */
  rereadListing(cursor: string): boolean {
    const st = parseDriveCursor(cursor);
    return st !== null && (st.reread === true || formatsStale(st));
  }

  /** The listing reads old files; the change feed, read first in every run, what is new. */
  loadsOld(_stream: string, cursor: string | null): boolean | undefined {
    const st = parseDriveCursor(cursor);
    return st === null ? undefined : this.changesRead && this.listingDue(st);
  }

  /** Whether the drive is being listed, or is to be listed again. */
  private listingDue(st: DriveCursor): boolean {
    return st.mode === "full" || (st.scope ?? 0) !== this.scopeRevision || formatsStale(st) || this.relistDue(st);
  }

  /** A listing whose page token Google refused run after run, this one included, before it ever got past the same place. */
  stalledListing(cursor: string): string | null {
    if (!this.listingRestarted) return null;
    const st = parseDriveCursor(cursor);
    if (st === null || st.mode !== "full") return null;
    const { listed = 0, reached = 0, restarts = 0 } = st;
    if (restarts < STALLED_RESTARTS || listed > reached) return null;
    return `the file listing started over ${restarts} times in a row, because Google no longer took its page token, and got no further than about ${reached} files`;
  }

  private relistDue(st: DriveCursor): boolean {
    return st.mode === "delta" && st.listedAt !== null && this.now() - Date.parse(st.listedAt) >= RELIST_EVERY_MS;
  }

  /** A full listing that ends on `token`; for a relist (with `since`) what it did not touch is missing. */
  private listing(token: string, relist: boolean): DriveCursor {
    // Set early, so a touch stamped after a small clock step back still reads as seen.
    const since = relist ? new Date(this.now() - RECONCILE_CLOCK_MARGIN_MS).toISOString() : null;
    return { v: 1, mode: "full", token, pageToken: null, since, listedAt: null, incomplete: false };
  }

  private async startToken(client: ConnectorClient): Promise<string | ConnectorResponse> {
    const res = await client.get(`/drive/v3/changes/startPageToken?${new URLSearchParams(ALL_DRIVES).toString()}`);
    if (res.class !== "ok") return res;
    const token = isRecord(res.body) ? str(res.body.startPageToken) : null;
    if (token === null || token.length > MAX_CURSOR_FIELD) return { ...res, class: "challenge", body: null, error: "unexpected startPageToken response" };
    return token;
  }

  async page({ client, stream, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    if (stream !== DRIVE_STREAM) throw new Error(`google drive adapter has no stream ${stream}`);
    let st = parseDriveCursor(cursor);
    if (st === null) {
      const token = await this.startToken(client);
      if (typeof token !== "string") return { ok: false, response: token };
      this.changesRead = true;
      st = { ...this.listing(token, false), ...(this.scopeRevision > 0 ? { scope: this.scopeRevision } : {}) };
    } else if (!this.changesRead) {
      return this.changesPage(client, st, budget);
    } else if ((st.scope ?? 0) !== this.scopeRevision) {
      st = parseDriveCursor(scopeRelistCursor(JSON.stringify(st), this.scopeRevision, this.now()))!;
    } else if (formatsStale(st)) {
      // Files skipped as unreadable may read now: the drive is listed again, paced like a backfill.
      st = { ...this.listing(st.token, true), reread: true, ...scopeOf(st) };
    } else if (this.relistDue(st)) {
      st = { ...this.listing(st.token, true), ...scopeOf(st) };
    }
    if (st.mode === "full") return this.listPage(client, st, budget);
    return this.changesPage(client, st, budget);
  }

  private listPath(st: DriveCursor, budget: ItemBudget | undefined): string {
    const q = new URLSearchParams({
      q: "trashed = false",
      corpora: this.allowlist !== null && this.allowlist.size === 0 ? "user" : "allDrives",
      ...ALL_DRIVES,
      pageSize: this.pageSize(budget),
      fields: `nextPageToken,incompleteSearch,files(${FILE_FIELDS})`,
    });
    if (st.pageToken !== null) q.set("pageToken", st.pageToken);
    return `/drive/v3/files?${q.toString()}`;
  }

  private async listPage(client: ConnectorClient, start: DriveCursor, budget: ItemBudget | undefined): Promise<PageResult> {
    let st = start;
    if (st.pageToken === null && st.retire !== undefined) {
      // A scope change's listing vouches for what it lists itself. With the margin, a file a run under the former
      // scope saw minutes ago would pass as listed; after a clock step back a listed file is held, never deleted.
      st = { ...st, since: new Date(this.now()).toISOString(), exact: true };
    }
    let res = await client.get(this.listPath(st, budget));
    if (st.pageToken !== null && !this.listingRestarted && invalidPageToken(res, [400, 404, 410])) {
      // Once a run: a drive whose fresh tokens are refused too would list its first page for ever.
      this.listingRestarted = true;
      // A listing page token Google no longer takes: the listing starts over. The files it stored before are listed
      // again unchanged, which the item caps do not count, so it goes on to the new ones.
      console.warn(`[connectors] google drive account ${this.account.id}: Google no longer takes the listing's page token; the listing starts over`);
      const { listed = 0, reached = 0, restarts = 0 } = st;
      st = {
        ...st, pageToken: null, incomplete: false,
        listed: 0, reached: Math.max(listed, reached), restarts: listed > reached ? 1 : restarts + 1,
      };
      res = await client.get(this.listPath(st, budget));
    }
    if (res.class !== "ok") return { ok: false, response: res };
    // A page without its files, or with a page token that is not one, is no listing: read as empty or last it
    // would end a relist and retire every file it never showed.
    if (!isRecord(res.body) || !Array.isArray(res.body.files) || !pageTokenField(res.body.nextPageToken)) return invalid(res, "files");
    const items: SyncItem[] = [];
    const outDrives: string[] = [];
    const outFolders: string[] = [];
    let undescribed = false;
    for (const listed of res.body.files as unknown[]) {
      // An entry without its id or type cannot be told apart from a file: the listing retires nothing.
      if (!isRecord(listed) || str(listed.id) === null || str(listed.mimeType) === null) undescribed = true;
      if (!isRecord(listed)) continue;
      const file = await this.asItIsNow(client, listed);
      if (file === null) continue;
      if ("response" in file) return { ok: false, response: file.response as ConnectorResponse };
      this.noteFolder(file);
      const key = `${DRIVE_ITEM_PREFIX}${str(file.id) ?? ""}`;
      if (!this.driveAllowed(file)) {
        outDrives.push(key);
        continue;
      }
      const scope = await this.fileScope(client, file);
      if (typeof scope !== "string") return { ok: false, response: scope };
      if (scope === "out") {
        outFolders.push(key);
        continue;
      }
      const out = await this.fileItem(client, file, scope);
      if (out === null || "deleted" in out) continue;
      if ("response" in out) return { ok: false, response: out.response };
      items.push(out);
    }
    const incomplete = st.incomplete || res.body.incompleteSearch === true || undescribed;
    // The first listing has nothing to take out, and a scope change's own listing holds what it leaves out by its reconcile.
    const out = st.since === null || st.retire !== undefined ? {} : await this.outOfScope(outDrives, outFolders);
    const next = str(res.body.nextPageToken);
    if (next !== null) {
      if (next.length > MAX_CURSOR_FIELD) return invalid(res, "files (page token too long)");
      const listed = (st.listed ?? 0) + res.body.files.length;
      return { ok: true, items, ...out, checkpoint: JSON.stringify({ ...st, pageToken: next, incomplete, listed }), done: false };
    }
    if (incomplete) {
      console.warn(`[connectors] google drive account ${this.account.id}: Google returned an incomplete listing (or entries without their type); no file it left out counts as missing, and the drive is listed again in a day`);
    }
    // An incomplete listing counts as listed long enough ago that the next relist comes a day later.
    const listedAt = new Date(this.now() - (incomplete ? RELIST_EVERY_MS - INCOMPLETE_RETRY_MS : 0)).toISOString();
    const rest: DriveCursor = {
      v: 1, mode: "delta", token: st.token, pageToken: null, since: null, listedAt, incomplete: false, formats: EXTRACT_FORMATS_REVISION,
      // A scope change whose listing came back incomplete is retired by the next relist.
      ...scopeOf({ scope: st.scope, ...(incomplete ? { retire: st.retire } : {}) }),
    };
    // Files an incomplete listing left out are unknown, not gone.
    const reconcile = st.since !== null && !incomplete
      ? { prefix: DRIVE_ITEM_PREFIX, unseenSince: st.since, ...(st.retire ? { scopeRevision: st.retire } : {}) }
      : null;
    return { ok: true, items, ...out, checkpoint: JSON.stringify(rest), done: true, ...(reconcile ? { reconcile } : {}) };
  }

  /**
   * A listed file, or its metadata from files.get when what is stored differs:
   * the listing may name a file as it was before a change this stream already
   * read, and must not put the older copy, or a file deleted since, back. Null
   * for a file reported gone that Google does not return.
   */
  private async asItIsNow(client: ConnectorClient, listed: Json): Promise<Json | { response: ConnectorResponse } | null> {
    const id = str(listed.id);
    if (this.engine === null || id === null || str(listed.mimeType) === null || drivePlan(str(listed.mimeType)!).how === "skip") return listed;
    const key = `${DRIVE_ITEM_PREFIX}${id}`;
    const row = await getItem(this.engine, this.account.id, key);
    if (row === null || (row.deleted_upstream_at === null && (row.external_version === null || row.external_version === fileVersion(listed)))) return listed;
    const now = await this.fileById(client, id, key);
    if ("item" in now) return row.deleted_upstream_at === null ? listed : null;
    return "file" in now ? now.file : now;
  }

  private changesPath(token: string, budget: ItemBudget | undefined): string {
    const q = new URLSearchParams({
      pageToken: token,
      ...ALL_DRIVES,
      includeRemoved: "true",
      spaces: "drive",
      pageSize: this.pageSize(budget),
      fields: `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,file(${FILE_FIELDS}))`,
    });
    return `/drive/v3/changes?${q.toString()}`;
  }

  private async changesPage(client: ConnectorClient, st: DriveCursor, budget: ItemBudget | undefined): Promise<PageResult> {
    const res = await client.get(this.changesPath(st.token, budget));
    if (invalidPageToken(res)) {
      // Google no longer takes the stored token: changes since it are lost, so
      // the whole drive is listed again and what it lacks is missing. A listing
      // under way goes on, and is followed by another one a day later.
      const token = await this.startToken(client);
      if (typeof token !== "string") return { ok: false, response: token };
      this.changesRead = true;
      const next: DriveCursor = st.mode === "delta" ? { ...this.listing(token, true), ...scopeOf(st) } : { ...st, token, incomplete: st.incomplete || st.pageToken !== null };
      return { ok: true, items: [], checkpoint: JSON.stringify(next), done: false };
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.changes) || !pageTokenField(res.body.nextPageToken) || !pageTokenField(res.body.newStartPageToken)) {
      return invalid(res, "changes");
    }
    const items: SyncItem[] = [];
    const deletions = new Set<string>();
    const missing = new Set<string>();
    const outDrives = new Set<string>();
    const outFolders = new Set<string>();
    for (const change of (res.body.changes as unknown[]).filter(isRecord)) {
      // A shared drive's own changes (renamed, removed) are not about a file: ignored, whatever else they carry.
      if (change.changeType !== undefined && change.changeType !== "file") continue;
      const fileId = str(change.fileId) ?? (isRecord(change.file) ? str(change.file.id) : null);
      if (fileId === null) continue;
      const key = `${DRIVE_ITEM_PREFIX}${fileId}`;
      // Deleted, or no longer shared with the account: Google does not say which.
      if (change.removed === true) {
        missing.add(key);
        continue;
      }
      // A file change that came without its file is read with files.get rather than taken for a deletion.
      const read = isRecord(change.file) ? { file: change.file } : await this.fileById(client, fileId, key);
      if ("response" in read) return { ok: false, response: read.response };
      if ("item" in read) {
        items.push(read.item);
        continue;
      }
      const file = read.file;
      this.noteFolder(file);
      if (file.trashed === true) {
        deletions.add(key);
        continue;
      }
      if (!this.driveAllowed(file)) {
        outDrives.add(key);
        continue;
      }
      const scope = await this.fileScope(client, file);
      if (typeof scope !== "string") return { ok: false, response: scope };
      if (scope === "out") {
        outFolders.add(key);
        continue;
      }
      const out = await this.fileItem(client, file, scope);
      if (out === null) continue;
      if ("deleted" in out) deletions.add(out.deleted);
      else if ("response" in out) return { ok: false, response: out.response };
      else items.push(out);
    }
    const next = str(res.body.nextPageToken);
    const fresh = str(res.body.newStartPageToken);
    const token = next ?? fresh;
    // Without either the next run could only read this page again.
    if (token === null || token.length > MAX_CURSOR_FIELD) return invalid(res, "changes (no usable page token)");
    // A listing under way keeps its place; only the token moves.
    const rest: DriveCursor = { ...st, token };
    this.changesRead = next === null;
    return {
      ok: true, items, deletions: [...deletions], missing: [...missing], checkpoint: JSON.stringify(rest), done: next === null && !this.listingDue(rest),
      ...await this.outOfScope([...outDrives], [...outFolders]),
    };
  }

  /**
   * A file's metadata from files.get, for a change that came without it. A
   * 404 fails the item without a hold, so the page stays and the cursor waits
   * for the next run; any other error stops the page.
   */
  private async fileById(client: ConnectorClient, fileId: string, key: string): Promise<{ file: Json } | { item: FailedSyncItem } | { response: ConnectorResponse }> {
    const q = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: "true" });
    const res = await client.get(`/drive/v3/files/${encodeURIComponent(fileId)}?${q.toString()}`);
    if (res.status === 404) {
      const message = "a change named the file but Google could not return it; it is tried again";
      return { item: { externalId: key, version: null, failure: { code: "change_without_file", message, holdNow: false } } };
    }
    if (res.class !== "ok") return { response: res };
    if (!isRecord(res.body) || str(res.body.id) !== fileId) return { response: { ...res, class: "challenge", body: null, error: "unexpected file response" } };
    return { file: res.body };
  }

  /** One held file by its id, under the account's current drives and folders. */
  async refetch({ client, externalId, holds }: RefetchContext): Promise<RefetchResult | null> {
    if (!externalId.startsWith(DRIVE_ITEM_PREFIX)) return null;
    const fileId = externalId.slice(DRIVE_ITEM_PREFIX.length);
    const q = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: "true" });
    const res = await client.get(`/drive/v3/files/${encodeURIComponent(fileId)}?${q.toString()}`);
    // Google's own 404 and nothing else: missing, and asked about by proveGone.
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    if (!isRecord(res.body) || str(res.body.id) !== fileId) return { kind: "failed", response: { ...res, class: "challenge", body: null, error: "unexpected file response" } };
    if (res.body.trashed === true) return { kind: "deleted" };
    if (!this.driveAllowed(res.body)) return { kind: "released" };
    // The run ends on this answer whatever is returned here; what counts is that neither the folders nor the content are asked for.
    if (!(await holds())) return null;
    const scope = await this.fileScope(client, res.body);
    if (typeof scope !== "string") return { kind: "failed", response: scope };
    if (scope === "out") return { kind: "released" };
    if (!(await holds())) return null;
    return refetchOutcome(await this.fileItem(client, res.body, scope));
  }

  containerKey({ page }: ProofContext): string {
    return str(page.truth["drive_id"]) ?? "";
  }

  /** The shared drive the file was in, or, for any other file, that Drive answers this account at all. */
  async proveContainer(ctx: ProofContext): Promise<ContainerVerdict> {
    const driveId = this.containerKey(ctx);
    return containerOpen(await ctx.client.get(driveId === "" ? "/drive/v3/about?fields=kind" : `/drive/v3/drives/${encodeURIComponent(driveId)}?fields=id`));
  }

  async proveGone({ client, externalId, evidence }: ProofContext): Promise<ProofVerdict> {
    const fileId = externalId.slice(DRIVE_ITEM_PREFIX.length);
    const q = new URLSearchParams({ fields: "id,trashed", supportsAllDrives: "true" });
    const res = await client.get(`/drive/v3/files/${encodeURIComponent(fileId)}?${q.toString()}`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    // Also what a file answers whose sharing ended or whose owner changed: proof only where Google had called it trashed.
    if (res.class !== "ok") return { verdict: evidence === "explicit" ? "gone" : "no_access" };
    if (!isRecord(res.body) || str(res.body.id) !== fileId) return { verdict: "postponed", why: "unreadable" };
    return { verdict: res.body.trashed === true ? "gone" : "alive" };
  }

  private driveAllowed(file: Json): boolean {
    const driveId = str(file.driveId);
    return driveId === null || this.allowlist === null || this.allowlist.has(driveId);
  }

  /** A folder Google just described: its parents are known for the run without a lookup. */
  private noteFolder(file: Json): void {
    const id = str(file.id);
    if (id === null || file.mimeType !== FOLDER_MIME || this.excludedFolders.size === 0) return;
    const parents = parentIds(file);
    if (parents === null) return;
    const known = this.folderParents.get(id);
    if (known?.join("/") === parents.join("/")) return;
    this.folderParents.set(id, parents);
    // A folder that moved, or is readable now, changes what lies under it.
    if (known !== undefined) this.folderScopes.clear();
  }

  /**
   * What to say of files that are there but not read any more: those of a
   * drive left out (`drives`) and of excluded folders (`folders`). They are
   * held for the owner's confirm of the current scope change. Two stay as they
   * are, only named as seen: a file whose drive's pages the person chose to
   * keep, and any file while no scope change exists to confirm.
   */
  private async outOfScope(drives: readonly string[], folders: readonly string[]): Promise<{ seen?: string[]; scopeDeletions?: { ids: string[]; revision: number } }> {
    if (drives.length + folders.length === 0) return {};
    if (this.scopeRevision === 0) return { seen: [...drives, ...folders] };
    const kept = drives.length === 0 || this.engine === null ? [] : (await this.engine.query<{ external_id: string }>(
      `SELECT external_id FROM connector_items WHERE account_id = $1 AND external_id = ANY($2::text[]) AND last_error = '${LEFT_OUT_KEPT}'`,
      [this.account.id, [...drives]],
    )).rows.map((r) => r.external_id);
    const ids = [...drives.filter((id) => !kept.includes(id)), ...folders];
    return { seen: kept, ...(ids.length > 0 ? { scopeDeletions: { ids, revision: this.scopeRevision } } : {}) };
  }

  /** Where the file lies against the excluded folders, or the response that stops the page. Asks Google nothing when none is excluded. */
  private async fileScope(client: ConnectorClient, file: Json): Promise<FolderScope | ConnectorResponse> {
    return this.excludedFolders.size === 0 ? "in" : this.scopeUnder(client, parentIds(file), []);
  }

  /** `in` when one of the parents is, or there are none; `out` when each is; else `unknown`. */
  private async scopeUnder(client: ConnectorClient, parents: readonly string[] | null, path: readonly string[]): Promise<FolderScope | ConnectorResponse> {
    if (parents === null) return "unknown";
    let scope: FolderScope = parents.length === 0 ? "in" : "out";
    for (const id of parents) {
      const r = await this.folderScope(client, id, path);
      if (r === "in" || typeof r !== "string") return r;
      if (r === "unknown") scope = r;
    }
    return scope;
  }

  private async folderScope(client: ConnectorClient, id: string, path: readonly string[]): Promise<FolderScope | ConnectorResponse> {
    if (this.excludedFolders.has(id)) return "out";
    const known = this.folderScopes.get(id);
    if (known !== undefined) return known;
    // A cycle never reaches an excluded folder.
    if (path.includes(id)) return "in";
    const parents = await this.parentsOf(client, id);
    if (parents !== null && "class" in parents) return parents;
    const scope = await this.scopeUnder(client, parents, [...path, id]);
    if (typeof scope === "string") this.folderScopes.set(id, scope);
    return scope;
  }

  /** A folder's parents; null when Google refuses or garbles them, and the response when it failed for now: that stops the page. */
  private async parentsOf(client: ConnectorClient, id: string): Promise<readonly string[] | null | ConnectorResponse> {
    const known = this.folderParents.get(id);
    if (known !== undefined) return known;
    if (this.folderLookups >= MAX_FOLDER_LOOKUPS) {
      return { class: "rate_limited", status: 0, body: null, next: null, error: "this run's folder lookups are spent; the next run goes on", allowanceSpent: true };
    }
    this.folderLookups++;
    const res = await client.get(`/drive/v3/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: "id,parents", supportsAllDrives: "true" }).toString()}`);
    if (res.allowanceSpent === true || (res.class !== "ok" && res.class !== "forbidden")) return res;
    const parents = res.class === "ok" && isRecord(res.body) && str(res.body.id) === id ? parentIds(res.body) : null;
    if (parents === null) console.warn(`[connectors] google drive account ${this.account.id}: a folder's parents could not be read (${res.error ?? res.status}); its files are held`);
    this.folderParents.set(id, parents);
    return parents;
  }

  /**
   * A file this adapter leaves out (folders, shortcuts, other Google types,
   * media). Nothing is recorded for it, unless it once had a page: then it is
   * held with a reason, which keeps that page out of a relist's reconcile.
   * The page stays as it was: the file still exists, and only its removal or
   * trashing retires it.
   */
  private async noLongerRead(externalId: string, version: string): Promise<SyncItem | null> {
    if (this.engine === null) return null;
    const row = await getItem(this.engine, this.account.id, externalId);
    if (row === null || row.page_slug === null) return null;
    return { externalId, version, failure: { code: "not_read", message: "the file is now a type Memrain does not read; its earlier page is kept", holdNow: true } };
  }

  /**
   * One file as an item: rendered, sent as unchanged, refused with its
   * reason, deleted (trashed), left out (null), or the response that stops
   * the page. A failed download never deletes. A file whose `scope` is unknown
   * is held without its content: it may lie in an excluded folder.
   */
  private async fileItem(client: ConnectorClient, file: Json, scope: FolderScope): Promise<FileOutcome> {
    const id = str(file.id);
    const mimeType = str(file.mimeType);
    const modifiedTime = str(file.modifiedTime);
    if (id === null) return null;
    const externalId = `${DRIVE_ITEM_PREFIX}${id}`;
    // A file Google did not describe blocks the page instead of going unseen.
    if (mimeType === null) {
      return { externalId, version: null, failure: { code: "unknown_entry", message: "Google returned the file without its type; it is read again", holdNow: false } };
    }
    if (file.trashed === true) return { deleted: externalId };
    const plan = drivePlan(mimeType);
    if (plan.how === "skip") return this.noLongerRead(externalId, shortHash([modifiedTime ?? "", str(file.name) ?? "", mimeType].join("|")));
    const name = str(file.name) ?? "";
    const version = fileVersion(file);
    const fail = (code: string, message: string, holdNow = true): SyncItem => ({ externalId, version, failure: { code, message, holdNow } });
    // What cannot be read until the file itself changes is skipped with its reason, never held or retried; one that
    // had a page is held by the engine instead, which keeps the page (SkippedSyncItem).
    const skip = (code: string, message: string): SyncItem => ({ externalId, version, skipped: { code, message } });
    if (plan.how === "refuse") return skip("unsupported_type", "files of this type are not read");
    if (modifiedTime === null || Number.isNaN(Date.parse(modifiedTime))) return fail("invalid_file", "the file has no valid modified time");

    const slug = driveFileSlug(this.ctx, externalId);
    if (this.engine !== null) {
      const row = await getItem(this.engine, this.account.id, externalId);
      // An unchanged file of unknown scope is held below like any other; a retention hold on it stays as it is.
      if (row !== null && row.external_version === version && settledOn(row, slug) && (scope !== "unknown" || row.held_reason !== null)) {
        return { externalId, version, slug, unchanged: true };
      }
      // Tried often enough at this version: named without its body, and the engine leaves its hold as it is.
      if (row !== null && row.external_version === version && triesSpent(row)) return fail(row.held_reason!, "the file could not be read at this version");
    }
    if (scope === "unknown") {
      return fail("folder_unread", "a folder above the file could not be read, so it is not known whether the file lies in an excluded folder; it is tried again later");
    }
    if (isRecord(file.capabilities) && file.capabilities.canDownload === false) {
      return skip("download_refused", "the file's owner does not allow it to be downloaded");
    }
    const size = Number(str(file.size) ?? "0");
    if (isGeneratedName(name)) return skip(GENERATED_CODE.code, GENERATED_CODE.message);
    if (Number.isFinite(size) && size > this.limits.maxBytes) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    // Skipped at this very version for a reason that still holds: skipped again, not downloaded again.
    if (this.engine !== null) {
      const prior = await priorSkip(this.engine, this.account.id, externalId, version);
      if (prior !== null && skipStillHolds(prior, this.limits)) return skip(prior.code, prior.message);
    }

    const path = plan.how === "export"
      ? `/drive/v3/files/${encodeURIComponent(id)}/export?${new URLSearchParams({ mimeType: plan.mime }).toString()}`
      : `/drive/v3/files/${encodeURIComponent(id)}?${new URLSearchParams({ alt: "media", supportsAllDrives: "true" }).toString()}`;
    const res = await client.get(path, { binary: true, maxBytes: this.limits.maxBytes });
    // The listing or the change feed has the file, so one failed read is not a deletion: it fails
    // without a hold and is read again, and the cursor waits for it.
    if (res.status === 404) return fail("not_found", "Google could not find the file to read (HTTP 404); it is tried again", false);
    // Only a successful download past the cap is an oversized file; a capped error body (a large rate-limit or
    // server-error page) says nothing about the file and fails the page like any other error response.
    if (res.tooLarge === true && res.status >= 200 && res.status < 300) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    if (res.tooLarge === true) return { response: res };
    if (res.class === "forbidden") {
      const reason = errorReason(res.errorBody);
      if (reason === "exportSizeLimitExceeded") return skip("export_too_large", "Google refused to export the document: it is too large to export");
      if (reason === "cannotDownloadFile" || reason === "cannotExportFile") return skip("download_refused", "the file's owner does not allow it to be downloaded");
      return fail("forbidden", `Google refused to read the file (${res.error ?? "forbidden"})`);
    }
    if (res.class !== "ok") return { response: res };
    if (!(res.body instanceof Uint8Array)) return { response: { ...res, class: "challenge", body: null, error: "unexpected file download response" } };

    const filename = extname(name) === "" || plan.how === "export" ? `${name || "file"}${plan.ext}` : name;
    const text = await fileText(res.body, filename, this.limits);
    if (!text.ok) {
      const { code } = text;
      if (code === "cut_short") return skip("extract_cut_short", text.reason);
      if (PERMANENT_EXTRACT.has(code)) return skip(`extract_${code}`, EXTRACT_MESSAGES[code]);
      return fail(`extract_${code}`, EXTRACT_MESSAGES[code], extractFailureIsFinal(code));
    }
    if (isGeneratedCode(name, mimeType, text.text)) return skip(GENERATED_CODE.code, GENERATED_CODE.message);
    const driveFile: DriveFile = {
      id: externalId,
      name,
      mimeType,
      createdTime: str(file.createdTime),
      modifiedTime,
      webViewLink: str(file.webViewLink),
      driveId: str(file.driveId),
      format: plan.how === "export" && plan.mime === "text/plain" ? "export" : text.format,
      text: text.text,
      truncated: text.truncated === true,
    };
    try {
      return syncItemFromPage(renderDriveFile(this.ctx, driveFile), version);
    } catch (e) {
      // The message can quote file text; only the error's kind is kept.
      return fail("render_failed", `the file could not be rendered (${e instanceof Error ? e.name : "error"})`, false);
    }
  }
}

export function googleDriveAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}
