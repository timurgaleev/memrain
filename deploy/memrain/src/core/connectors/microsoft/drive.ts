/**
 * The OneDrive and SharePoint adapter: the files of the connected account's
 * OneDrive (`onedrive`) and of the document libraries of the SharePoint sites
 * the account lists (`sharepoint`), as one page per file keyed by the drive
 * and the item id. One stream per drive, each with its own delta cursor.
 *
 *   - Each drive is read with Graph's driveItem delta (`/me/drive/root/delta`,
 *     `/drives/{id}/root/delta`). The first round, started without a token,
 *     enumerates the whole drive; every `@odata.nextLink` is a resume point,
 *     and the last page's `@odata.deltaLink` is where the next run starts. The
 *     engine moves a cursor only once every item of a page is settled.
 *   - A large drive is enumerated over many runs, for days. Every run reads
 *     what changed first even so, from a delta link of its own kept beside the
 *     enumeration's (`live`): the one a new enumeration replaces, or, on a
 *     first one, the link of `token=latest`. What is new never waits for the
 *     enumeration. Its own last delta link still covers every change since it
 *     began, so a lost `live` link costs time and no change. An enumerated file
 *     that differs from what is stored may be older than what a change
 *     brought, so it is asked for by its id.
 *   - An item with the `deleted` facet goes through the engine's upstream
 *     deletion path, a recoverable soft delete, behind the mass-delete guard.
 *     Nothing else deletes a file (a failed download never does), except
 *     the end of a full enumeration that replaced a lost delta state or the
 *     weekly one: delta from no token lists every item of the drive, so
 *     whatever stored file of that drive it did not touch is missing
 *     (an item the account lost access to drops out of the feed without a
 *     `deleted` facet), and asked about by its id first (proveGone). Every
 *     entry of such a listing is either a known non-file, a deletion or a file that is processed or held; an entry Graph
 *     did not describe fails without a hold and the listing retires nothing.
 *     A file that once had a page and is now skipped (media) or refused
 *     (oversize, unsupported, encrypted) is held, which keeps its page.
 *   - A missing file, and a deleted one past the guard, is asked about. The
 *     OneDrive is the account's own, so `itemNotFound` there means deleted, as
 *     long as it is still the drive the page came from. In SharePoint a file
 *     the account may no longer open can answer the same: Microsoft's delta
 *     page (learn.microsoft.com/graph/api/driveitem-delta) offers the header
 *     `Prefer: deltashowremovedasdeleted` and does not say what the `deleted`
 *     facet covers without it. So a 404 there decides nothing, whatever the
 *     feed said: the page stays until a person decides.
 *   - Graph says a delta token is gone with `410 Gone` and a resync code
 *     (`resyncRequired`, `resyncChangesApplyDifferences`,
 *     `resyncChangesUploadDifferences`, or the sync-state codes): only then is
 *     the drive enumerated again from no token. Any other error fails the run
 *     and leaves the cursor where it was.
 *   - SharePoint never reads a site the account did not list: `config.
 *     sharepoint_sites` holds site URLs (`https://<tenant>.sharepoint.com/
 *     sites/<name>`) or Graph site ids, and each run resolves them to their
 *     document libraries (discoverStreams). Without the list, SharePoint
 *     reads nothing. A site Graph no longer finds is skipped with a warning;
 *     its pages stay. Files shared with the account from another drive are
 *     not read: they have no delta feed of their own.
 *   - `config.ms_excluded_folders` names folders whose files are not read,
 *     whatever lies under them included, as `<drive id>:<folder's item id>`. A
 *     file's place comes from its parent references: a folder's own is in the
 *     delta feed or read by its id (at most MAX_FOLDER_LOOKUPS a run, each kept
 *     for the run); a file whose place cannot be told is held unread. Every
 *     change of the set raises `config.drive_scope_revision` and lists each
 *     drive it touches again (changeMicrosoftDriveScope): a stored file the
 *     listing finds in an excluded folder is held under that revision and
 *     deleted only on the owner's confirm. Each drive's cursor carries the
 *     revision it reads under, so an older cursor written back by a run under
 *     way lists the drive again too, and so does a folder that moved into or
 *     out of an excluded one, since the feed does not name the files under it.
 *
 * Reading a file:
 *
 *   - Its content comes from `/content`, which Graph answers with a redirect
 *     to a pre-authenticated URL on a Microsoft storage host. The connector
 *     client follows it once, to an allowed host only, without the bearer
 *     token (client.ts `followDownload`).
 *   - PDF, Office, OpenDocument, RTF, HTML, CSV and text files are read by the
 *     document extractor (core/file-extract.ts) with its size, time, memory and
 *     character caps. Office files in SharePoint are plain files: no export.
 *   - Folders, the drive root, OneNote notebooks (packages), items shared from
 *     another drive, and media (images, audio, video, fonts) are not documents
 *     and are left out without a record.
 *   - Any other type, a file over MEMRAIN_FILE_EXTRACT_MAX_BYTES, one Microsoft
 *     flagged as malware, one Graph refuses to read, and an encrypted, damaged
 *     or textless file is one failing item held at once with its reason, until
 *     the file changes. An unchanged file is not downloaded again: the adapter
 *     reads its stored item back and sends it without a body (UnchangedSyncItem).
 *
 * Read-only: the adapter only ever sends GET requests, and the scopes it is
 * granted (Files.Read.All, Sites.Read.All) cannot change a file. Throttling
 * (429, 503 with Retry-After) is waited out and retried by the connector
 * client; past its cap the run stops partial and the next one resumes from the
 * same cursor.
 */
import { extname } from "node:path";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { GENERATED_CODE, isGeneratedCode, isGeneratedName } from "../generated-code.ts";
import { driveFileSlug, renderDriveFile } from "../render.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { getItem, inTransaction, oversizeSkipMessage, priorSkip, releaseScopeHolds, skipStillHolds, triesSpent } from "../sync-store.ts";
import { refScope, shortHash, type ConnectorContext, type DriveFile } from "../model.ts";
import { settledOn, type ItemBudget, type PageResult, type RefetchContext, type RefetchResult, type StreamDiscovery, type SyncAccount, type SyncAdapter, type SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import { accountCursors } from "../older.ts";
import type { Engine } from "../../engine/interface.ts";
import { EXTRACT_FORMATS_REVISION, extractLimitsFromEnv, type ExtractFailureCode, type ExtractLimits, withFormatsRevision } from "../../file-extract.ts";
import { extractFailureIsFinal, fileText } from "../../folder-files.ts";
import { graphErrorCode, graphGet, graphInnerErrorCode, graphLinkPath, isGraphPath, GRAPH_ROOT } from "./graph-client.ts";

export const ONEDRIVE_SERVICE = "onedrive";
export const SHAREPOINT_SERVICE = "sharepoint";
export const ONEDRIVE_STREAM = "onedrive";
const SHAREPOINT_STREAM_PREFIX = "sharepoint:";
/** Every OneDrive item id starts with it; a full enumeration reconciles by it. */
export const ONEDRIVE_ITEM_PREFIX = "onedrive:";

/** A SharePoint library's stream. */
export function sharepointStream(driveId: string): string {
  return `${SHAREPOINT_STREAM_PREFIX}${driveId}`;
}

/** Every item id of one SharePoint library starts with it; the trailing colon keeps one library's prefix off another's. */
export function sharepointItemPrefix(driveId: string): string {
  return `${SHAREPOINT_STREAM_PREFIX}${driveId}:`;
}

const DAY_MS = 86_400_000;
/** Files per page: each one may be downloaded and extracted before the page is handed over. */
const PAGE_SIZE = 20;
const RELIST_EVERY_MS = 7 * DAY_MS;
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
/** At most this many SharePoint sites are read per account. */
export const MAX_SITES = 50;
const MAX_LIBRARIES = 200;
const MAX_DISCOVERY_PAGES = 5;
const MAX_SITE_ENTRY = 400;
/** Sites the admin picker lists at most, and the pages of Graph's site search it reads to get them. */
const MAX_SITE_LIST = 200;
const MAX_SITE_LIST_PAGES = 10;
const SITE_LIST_MAX_BYTES = 4 * 1024 * 1024;
/** Folders one account leaves out at most. */
export const MAX_MS_EXCLUDED_FOLDERS = 200;
/** Folder reads per run at most; past it the run ends and the next one goes on. */
const MAX_FOLDER_LOOKUPS = 1000;
/** Entries of a folder the picker reads at most: pages of Graph's children, files among them. */
const FOLDER_LIST_PAGES = 10;
const FOLDER_LIST_PAGE_SIZE = 200;
/** shortcut: folders a cursor remembers as left out; past it a folder's move is only noticed by the weekly listing, raise it when a drive leaves out more */
const MAX_KNOWN_OUT = 500;
const ITEM_FIELDS = "id,name,file,folder,package,bundle,root,deleted,remoteItem,malware,image,video,audio,size,createdDateTime,lastModifiedDateTime,webUrl,parentReference";

/** A Graph drive id: a personal drive's hex id, or a business drive's `b!` base64url id. */
const DRIVE_ID_RE = /^[\w!-]{1,200}$/;
/** A driveItem id: business ids are base32, personal ones `<drive>!<n>`. */
const ITEM_ID_RE = /^(?!\.+$)[\w!.-]{1,200}$/;
/** An excluded folder in the config: its drive's id and its own. */
const FOLDER_KEY_RE = /^([\w!-]{1,200}):((?!\.+$)[\w!.-]{1,200})$/;
const GUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** A Graph site id: `<host>,<site collection id>,<web id>`. */
const SITE_ID_RE = new RegExp(`^[a-z0-9-]{1,63}\\.sharepoint\\.com,${GUID},${GUID}$`, "i");
const SHAREPOINT_HOST_RE = /^[a-z0-9-]{1,63}\.sharepoint\.com$/i;
/** A site's server-relative path: plain segments, no colon (Graph's path addressing ends at one). */
const SITE_PATH_RE = /^(?:\/[^/:?#\\\s]+){1,8}$/;
/** The same separators percent-encoded, which Graph would decode inside its path addressing. */
const ENCODED_SEPARATOR_RE = /%(?:2f|3a|3f|23|5c)/i;

/**
 * Hosts Graph's `/content` redirects to: SharePoint and OneDrive for Business
 * (`<tenant>.sharepoint.com`, `<tenant>-my.sharepoint.com`) and personal
 * OneDrive's storage hosts.
 */
const DOWNLOAD_HOST_SUFFIXES = [".sharepoint.com", ".1drv.com", ".livefilestore.com", ".microsoftpersonalcontent.com"];

export function isDownloadHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return url.protocol === "https:" && url.port === "" && DOWNLOAD_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
}

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Types the extractor reads, by MIME type, with the extension a nameless file is read by. */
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

/** The same, by extension: Graph often types an Office or text file `application/octet-stream`. */
const READ_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pdf", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".doc", ".xls", ".ppt", ".msg", ".rtf", ".txt", ".text", ".md", ".markdown", ".csv", ".tsv", ".html", ".htm",
]);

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

/**
 * Graph's codes for a delta state it no longer holds: the driveItem delta
 * resync codes (learn.microsoft.com/graph/api/driveitem-delta, the `410 Gone`
 * table, and `resyncRequired` from the error code list) and the sync-state
 * codes other delta resources use, which may sit in `error.code` or in
 * `error.innerError.code`.
 */
const RESYNC_CODES: ReadonlySet<string> = new Set([
  "resyncrequired", "resyncchangesapplydifferences", "resyncchangesuploaddifferences",
  "resyncapplydifferences", "resyncuploaddifferences", "syncstatenotfound", "syncstateinvalid",
]);

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** Graph answered `410 Gone` with a resync code: the delta token is gone, and the drive is enumerated again. */
export function isDriveResync(res: ConnectorResponse): boolean {
  if (res.class === "ok" || res.status !== 410) return false;
  return [graphErrorCode(res), graphInnerErrorCode(res)].some((c) => c !== null && RESYNC_CODES.has(c.toLowerCase()));
}

/**
 * A stream's cursor: `link` is the next request (a nextLink of the round in
 * progress, or the deltaLink the next round starts from); `full` says the
 * round in progress enumerates the whole drive, `since`, on a full round that
 * replaces earlier state, when it began, for the reconcile at its end; and
 * `listedAt` when the last full round finished, so the weekly one knows when
 * it is due; `incomplete`, on a full round, says an entry came back whose
 * kind could not be told (not a file, folder or deletion), so the round
 * retires nothing at its end.
 */
export interface GraphDriveCursor {
  v: 1;
  link: string;
  full: boolean;
  since: string | null;
  listedAt: string | null;
  incomplete: boolean;
  /** On a delta cursor: the extractor formats revision the last full round read under (1 when absent). */
  formats?: number;
  /** On a full round: it reads again files skipped under an older formats revision (SyncAdapter.rereadListing). */
  reread?: boolean;
  /** The drive_scope_revision the stream reads under (0 when absent). */
  scope?: number;
  /** The scope revision whose listing has not completed yet: until then the drive's files may lie outside the scope. */
  retire?: number;
  /** That listing has begun; `since` is then when its first page was asked for, without the clock margin. */
  begun?: boolean;
  /** Folders known to lie in an excluded one, by a hash of their ids: one that is there no more, or newly is, has moved. */
  out?: string[];
  /** `out` is full: a folder missing from it says nothing. */
  outFull?: boolean;
  /** On a full round: the delta link every run reads first, so that what changed does not wait for the round's end. */
  live?: string;
  /** A SharePoint library's site, by every name the account lists it under (siteName) and its Graph id. */
  sites?: string[];
}

function isoOrNull(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : undefined;
}

/** The stored cursor; null for none, or one this version cannot read or would not request. */
export function parseGraphDriveCursor(cursor: string | null): GraphDriveCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.full !== "boolean") return null;
  if (!isGraphPath(raw.link) || !raw.link.toLowerCase().includes("delta")) return null;
  if (raw.live !== undefined && !(isGraphPath(raw.live) && raw.live.toLowerCase().includes("delta"))) return null;
  const since = isoOrNull(raw.since);
  const listedAt = isoOrNull(raw.listedAt);
  if (since === undefined || listedAt === undefined) return null;
  if (raw.incomplete !== undefined && typeof raw.incomplete !== "boolean") return null;
  if (raw.formats !== undefined && !(Number.isSafeInteger(raw.formats) && (raw.formats as number) > 0)) return null;
  if (raw.reread !== undefined && typeof raw.reread !== "boolean") return null;
  for (const k of ["scope", "retire"] as const) if (raw[k] !== undefined && !(Number.isSafeInteger(raw[k]) && (raw[k] as number) > 0)) return null;
  for (const k of ["out", "sites"] as const) if (raw[k] !== undefined && !(Array.isArray(raw[k]) && (raw[k] as unknown[]).every((v) => typeof v === "string"))) return null;
  return {
    v: 1, link: raw.link, full: raw.full, since, listedAt, incomplete: raw.incomplete === true,
    ...(raw.formats !== undefined ? { formats: raw.formats as number } : {}),
    ...(raw.reread === true ? { reread: true } : {}),
    ...(raw.scope !== undefined ? { scope: raw.scope as number } : {}),
    ...(raw.retire !== undefined ? { retire: raw.retire as number } : {}),
    ...(raw.begun === true ? { begun: true } : {}),
    ...(raw.out !== undefined ? { out: raw.out as string[] } : {}),
    ...(raw.outFull === true ? { outFull: true } : {}),
    ...(raw.live !== undefined ? { live: raw.live as string } : {}),
    ...(raw.sites !== undefined ? { sites: raw.sites as string[] } : {}),
  };
}

/** A delta cursor whose last full round read under an older extractor: the next round lists the drive again. */
function formatsStale(st: GraphDriveCursor): boolean {
  return !st.full && (st.formats ?? 1) < EXTRACT_FORMATS_REVISION;
}

/** Whether a value names a folder to leave out: `<drive id>:<item id>`. */
export function isMicrosoftFolderKey(v: unknown): v is string {
  return typeof v === "string" && FOLDER_KEY_RE.test(v);
}

/** The folders the account does not read, as saved. */
export function microsoftExcludedFolders(account: Pick<SyncAccount, "config">): string[] {
  const raw = account.config?.["ms_excluded_folders"];
  return Array.isArray(raw) ? [...new Set(raw.filter(isMicrosoftFolderKey))].slice(0, MAX_MS_EXCLUDED_FOLDERS) : [];
}

/** How many times the account's set of excluded folders changed. */
export function microsoftScopeRevision(account: Pick<SyncAccount, "config">): number {
  const raw = account.config?.["drive_scope_revision"];
  return Number.isSafeInteger(raw) && (raw as number) > 0 ? raw as number : 0;
}

/** The excluded folders' drive and item ids. Ids are compared without case: Graph does not always repeat a personal drive's in the same one. */
function folderKeys(folders: readonly string[]): Array<{ drive: string; item: string }> {
  return folders.map((f) => FOLDER_KEY_RE.exec(f)!).map((m) => ({ drive: m[1]!.toLowerCase(), item: m[2]!.toLowerCase() }));
}

/** The document library a stream reads; null for OneDrive and any other stream. */
function libraryOf(stream: string): string | null {
  return stream.startsWith(SHAREPOINT_STREAM_PREFIX) ? stream.slice(SHAREPOINT_STREAM_PREFIX.length) : null;
}

type ScopeAccount = { id: string; config: Record<string, unknown>; services: string[] };

/**
 * The stored cursors of the drives the account reads: its OneDrive, and the
 * libraries whose site it still lists. A library's cursor from before cursors
 * named their site counts as read. A drive without a cursor has nothing stored.
 */
async function readDriveCursors(engine: Engine, account: ScopeAccount): Promise<Array<GraphDriveCursor | null>> {
  const listed = new Set(siteNames(account));
  const cursors: Array<GraphDriveCursor | null> = [];
  for (const [stream, cursor] of await accountCursors(engine, account.id)) {
    const service = stream === ONEDRIVE_STREAM ? ONEDRIVE_SERVICE : libraryOf(stream) !== null ? SHAREPOINT_SERVICE : null;
    if (service === null || !account.services.includes(service)) continue;
    const st = parseGraphDriveCursor(cursor);
    if (st?.sites === undefined || st.sites.some((s) => listed.has(s))) cursors.push(st);
  }
  return cursors;
}

/**
 * Whether every drive the account reads finished listing under its current
 * folder choice: only then is what is held for it complete, and may be
 * previewed and confirmed.
 */
export async function microsoftScopeReady(engine: Engine, account: ScopeAccount): Promise<boolean> {
  const revision = microsoftScopeRevision(account);
  return (await readDriveCursors(engine, account)).every((st) => st !== null && (st.scope ?? 0) === revision && st.retire === undefined);
}

/**
 * Since when an item must have been seen for its file to be known in scope, as
 * a timestamptz literal, over all the drives the account reads; the
 * counterpart of driveSeenSince in google/drive.ts. While a listing runs only
 * what it has listed so far counts; a drive that has not begun to list under
 * the current folders vouches for nothing. `-infinity` when nothing is open.
 */
export async function microsoftScopeSeenSince(account: ScopeAccount, engine: Engine): Promise<string> {
  const revision = microsoftScopeRevision(account);
  let since: string | null = null;
  for (const st of await readDriveCursors(engine, account)) {
    if (st === null ? revision > 0 : (st.scope ?? 0) !== revision) return "infinity";
    if (st === null) continue;
    if (st.retire !== undefined && (st.begun !== true || !st.full || st.since === null)) return "infinity";
    if (st.since !== null && (since === null || Date.parse(st.since) > Date.parse(since))) since = st.since;
  }
  return since ?? "-infinity";
}

/**
 * Save the account's excluded folders as a scope change, in one transaction
 * (the caller's, when `engine` is one): the set and a raised
 * drive_scope_revision go into its config, the earlier changes' holds read as
 * live again (releaseScopeHolds), and every drive with a folder left out
 * before or now is listed again, which holds under the new revision what is
 * out of scope. A drive without one goes on from its cursor. A run under way
 * that writes an older cursor back is caught by the adapter, which lists the
 * drive again whenever the cursor's revision is not the config's. Returns the
 * new revision, or null for no such account.
 */
export async function changeMicrosoftDriveScope(engine: Engine, accountId: string, folders: readonly string[]): Promise<number | null> {
  return inTransaction(engine, async (tx) => {
    // scope: operator-only the one account the caller named
    const cur = await tx.query<{ config: Record<string, unknown> }>(`SELECT config FROM connector_accounts WHERE id = $1 FOR UPDATE`, [accountId]);
    if (cur.rows.length === 0) return null;
    const before = microsoftExcludedFolders(cur.rows[0]!);
    const rev = microsoftScopeRevision(cur.rows[0]!) + 1;
    await tx.query(
      `UPDATE connector_accounts SET config = config || jsonb_build_object('ms_excluded_folders', $2::text::jsonb, 'drive_scope_revision', $3::int), updated_at = NOW()
        WHERE id = $1`,
      [accountId, JSON.stringify(folders), rev],
    );
    await releaseScopeHolds(tx, accountId);
    const stored = await accountCursors(tx, accountId);
    const libraries = new Set([...stored.keys()].flatMap((s) => libraryOf(s)?.toLowerCase() ?? []));
    const drives = new Set(folderKeys([...before, ...folders]).map((f) => f.drive));
    // OneDrive's own drive id is not stored: a folder of no known library may be one of its.
    const elsewhere = [...drives].some((d) => !libraries.has(d));
    for (const [stream, cursor] of stored) {
      const library = libraryOf(stream);
      if (stream !== ONEDRIVE_STREAM && library === null) continue;
      const st = parseGraphDriveCursor(cursor);
      if (st === null) continue;
      const { retire: _retire, begun: _begun, ...rest } = st;
      const touched = library === null ? elsewhere : drives.has(library.toLowerCase());
      // An untouched drive still listing for an earlier change has that listing to finish.
      const next: GraphDriveCursor = touched || st.retire !== undefined ? { ...rest, scope: rev, retire: rev } : { ...rest, scope: rev };
      // Its time stays: it says when the drive was last read.
      await tx.query(`UPDATE connector_cursors SET cursor = $3 WHERE account_id = $1 AND stream = $2`, [accountId, stream, JSON.stringify(next)]);
    }
    return rev;
  });
}

export interface MicrosoftFolderEntry {
  /** `<drive id>:<item id>`, as `ms_excluded_folders` names it. */
  key: string;
  name: string;
}

export interface MicrosoftDriveEntry {
  /** `<drive id>:root`: the parent whose folders are the drive's top ones. */
  key: string;
  name: string;
  service: typeof ONEDRIVE_SERVICE | typeof SHAREPOINT_SERVICE;
  /** The name of the library's site: libraries of two sites are often called the same. Absent when Graph did not say. */
  site?: string;
}

type Listed<T> = ({ ok: true } & T) | { ok: false; response: ConnectorResponse };

/** The drives whose folders can be left out: the account's OneDrive and the document libraries of its sites. GET only. */
export async function listMicrosoftDrives(client: ConnectorClient, account: SyncAccount): Promise<Listed<{ drives: MicrosoftDriveEntry[] }>> {
  const drives: MicrosoftDriveEntry[] = [];
  if ((account.services ?? []).includes(ONEDRIVE_SERVICE)) {
    const res = await client.get(`${GRAPH_ROOT}/me/drive?$select=id`);
    if (res.class !== "ok") return { ok: false, response: res };
    const id = isRecord(res.body) ? str(res.body.id) : null;
    if (id === null || !DRIVE_ID_RE.test(id)) return { ok: false, response: invalid(res, "drive") };
    drives.push({ key: `${id}:root`, name: "OneDrive", service: ONEDRIVE_SERVICE });
  }
  if ((account.services ?? []).includes(SHAREPOINT_SERVICE)) {
    const found = await siteLibraries(client, account, true);
    if (!found.ok) return found;
    for (const l of found.libraries) drives.push({ key: `${l.driveId}:root`, name: l.name, service: SHAREPOINT_SERVICE, ...(l.siteName === null ? {} : { site: l.siteName }) });
  }
  return { ok: true, drives };
}

/**
 * The folders directly under `parent` (`<drive id>:<item id>`, the item id
 * `root` for a drive's top), sorted by name. Graph lists files among them;
 * `complete` is false when it has more than the pages read. GET only.
 */
export async function listMicrosoftFolders(client: ConnectorClient, parent: string): Promise<Listed<{ folders: MicrosoftFolderEntry[]; complete: boolean }>> {
  const m = FOLDER_KEY_RE.exec(parent);
  if (m === null) throw new Error("listMicrosoftFolders: invalid parent");
  const [, drive, item] = m as unknown as [string, string, string];
  const at = item === "root" ? "root" : `items/${encodeURIComponent(item)}`;
  const folders = new Map<string, string>();
  let path: string | null = `${GRAPH_ROOT}/drives/${drive}/${at}/children?$select=id,name,folder&$top=${FOLDER_LIST_PAGE_SIZE}`;
  for (let page = 0; path !== null && page < FOLDER_LIST_PAGES; page++) {
    const res = await client.get(path, { maxBytes: SITE_LIST_MAX_BYTES });
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "folder list") };
    const next = res.body["@odata.nextLink"];
    path = next === undefined ? null : graphLinkPath(next);
    if (next !== undefined && path === null) return { ok: false, response: invalid(res, "folder list next link") };
    for (const f of res.body.value.filter(isRecord)) {
      const id = str(f.id);
      if (!isRecord(f.folder) || id === null || !ITEM_ID_RE.test(id)) continue;
      folders.set(`${drive}:${id}`, (str(f.name) ?? id).slice(0, 200));
    }
  }
  return { ok: true, folders: [...folders].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name)), complete: path === null };
}

/** A site the account lists: the Graph path that resolves it, or its id when it is one. */
export type SiteRef = { id: string } | { lookup: string };

/**
 * The SharePoint sites the account lists (`config.sharepoint_sites`), as site
 * URLs on `<tenant>.sharepoint.com` or Graph site ids; anything else is
 * dropped. An absent or empty list reads no site.
 */
export function sharepointSites(account: SyncAccount): SiteRef[] {
  const raw = account.config?.["sharepoint_sites"];
  if (!Array.isArray(raw)) return [];
  const out: SiteRef[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.length > MAX_SITE_ENTRY) continue;
    const ref = siteRef(entry.trim());
    if (ref === null) continue;
    const key = "id" in ref ? ref.id.toLowerCase() : ref.lookup.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
    if (out.length >= MAX_SITES) break;
  }
  return out;
}

const refName = (ref: SiteRef): string => ("id" in ref ? ref.id : ref.lookup).toLowerCase();

/** One name for a saved site entry however it is spelled, as a library's cursor keeps it; null for an entry that is no site. */
export function siteName(entry: string): string | null {
  const ref = entry.length > MAX_SITE_ENTRY ? null : siteRef(entry.trim());
  return ref === null ? null : refName(ref);
}

/** The names of the sites the account lists. */
function siteNames(account: Pick<SyncAccount, "config">): string[] {
  return sharepointSites(account as SyncAccount).map(refName);
}

/**
 * The libraries of the sites named in `names` (siteName) that no site in
 * `still` holds, by the names their cursors keep; and whether the answer is
 * open: no library is known for one of the names while one read before cursors
 * kept them may be its.
 * shortcut: while a first sync after the update is under way, a site's libraries it has not reached are not counted; remove once no cursor lacks `sites`
 */
export async function librariesOfSites(
  engine: Engine, accountId: string, names: readonly string[], still: readonly string[],
): Promise<{ driveIds: string[]; unknown: boolean }> {
  const driveIds: string[] = [];
  const named = new Set<string>();
  let nameless = false;
  for (const [stream, cursor] of await accountCursors(engine, accountId)) {
    const driveId = libraryOf(stream);
    if (driveId === null) continue;
    const sites = parseGraphDriveCursor(cursor)?.sites;
    for (const s of sites ?? []) named.add(s);
    if (sites === undefined) nameless = true;
    else if (sites.some((s) => names.includes(s)) && !sites.some((s) => still.includes(s))) driveIds.push(driveId);
  }
  return { driveIds, unknown: nameless && names.some((n) => !named.has(n)) };
}

interface SiteLibrary {
  driveId: string;
  name: string;
  /** Every name of its site: the ones the account lists it under, and its Graph id. */
  sites: string[];
  /** What Graph calls its site, when that was asked for. */
  siteName: string | null;
}

/** The document libraries of the sites the account lists, with their sites' names on request. A site that is not found is passed over. */
async function siteLibraries(client: ConnectorClient, account: SyncAccount, named = false): Promise<Listed<{ libraries: SiteLibrary[] }>> {
  const libraries = new Map<string, SiteLibrary>();
  const missing = () => console.warn(`[connectors] microsoft account ${account.id}: a listed SharePoint site was not found; it is skipped`);
  for (const site of sharepointSites(account)) {
    let siteId: string;
    let siteName: string | null = null;
    if ("id" in site) {
      siteId = site.id;
      if (named) {
        // Without its name the library is still listed.
        const res = await client.get(`${GRAPH_ROOT}/sites/${siteId}?$select=displayName`);
        if (res.class === "ok" && isRecord(res.body)) siteName = str(res.body.displayName);
      }
    } else {
      const res = await client.get(`${site.lookup}?$select=id${named ? ",displayName" : ""}`);
      if (res.status === 404) {
        missing();
        continue;
      }
      if (res.class !== "ok") return { ok: false, response: res };
      const id = isRecord(res.body) ? str(res.body.id) : null;
      if (id === null || !SITE_ID_RE.test(id)) return { ok: false, response: invalid(res, "site") };
      siteId = id;
      siteName = isRecord(res.body) ? str(res.body.displayName) : null;
    }
    let path: string | null = `${GRAPH_ROOT}/sites/${siteId}/drives?$select=id,name,driveType`;
    for (let pages = 0; path !== null && pages < MAX_DISCOVERY_PAGES; pages++) {
      const res = await client.get(path);
      if (res.status === 404 && pages === 0) {
        missing();
        break;
      }
      if (res.class !== "ok") return { ok: false, response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "drives") };
      for (const drive of res.body.value.filter(isRecord)) {
        const id = str(drive.id);
        if (drive.driveType !== "documentLibrary" || id === null || !DRIVE_ID_RE.test(id)) continue;
        const known = libraries.get(id);
        if (known === undefined && libraries.size >= MAX_LIBRARIES) continue;
        const sites = [...new Set([...(known?.sites ?? []), refName(site), siteId.toLowerCase()])];
        libraries.set(id, { driveId: id, name: (str(drive.name) ?? id).slice(0, 200), sites, siteName: known?.siteName ?? siteName?.slice(0, 200) ?? null });
      }
      path = graphLinkPath(res.body["@odata.nextLink"]);
    }
  }
  return { ok: true, libraries: [...libraries.values()] };
}

/** A site the account can read, as the admin picker lists it. */
export interface SharepointSiteEntry {
  id: string;
  name: string;
  webUrl: string | null;
}

/** Whether a value is a Graph site id (`<host>,<site collection id>,<web id>`). */
export function isSharepointSiteId(v: unknown): v is string {
  return typeof v === "string" && SITE_ID_RE.test(v);
}

/**
 * The SharePoint sites the account can read, by Graph's site search
 * (`/sites?search=*`) with its own delegated access, following
 * `@odata.nextLink` up to MAX_SITE_LIST results. Entries without a Graph site
 * id are left out. `complete` is false when Graph has more than the list
 * holds, so a caller never takes a site missing from it for one the account
 * cannot read. GET only.
 */
export async function listSharepointSites(
  client: ConnectorClient,
): Promise<{ ok: true; sites: SharepointSiteEntry[]; complete: boolean } | { ok: false; response: ConnectorResponse }> {
  const sites: SharepointSiteEntry[] = [];
  const seen = new Set<string>();
  let path: string | null = `${GRAPH_ROOT}/sites?search=*`;
  let complete = true;
  for (let page = 0; path !== null && page < MAX_SITE_LIST_PAGES && complete; page++) {
    const res = await graphGet(client, path, { maxBytes: SITE_LIST_MAX_BYTES });
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "site list") };
    const next = res.body["@odata.nextLink"];
    path = next === undefined ? null : graphLinkPath(next);
    if (next !== undefined && path === null) return { ok: false, response: invalid(res, "site list next link") };
    for (const s of res.body.value.filter(isRecord)) {
      const id = str(s.id);
      if (id === null || !SITE_ID_RE.test(id) || seen.has(id.toLowerCase())) continue;
      if (sites.length >= MAX_SITE_LIST) {
        complete = false;
        break;
      }
      seen.add(id.toLowerCase());
      const webUrl = str(s.webUrl);
      const url = webUrl !== null && webUrl.length <= MAX_SITE_ENTRY && webUrl.startsWith("https://") ? webUrl : null;
      sites.push({ id, name: (str(s.displayName) ?? str(s.name) ?? url ?? id).slice(0, 200), webUrl: url });
    }
  }
  // Stopped at the cap or the page limit with pages left: Graph has more.
  if (path !== null) complete = false;
  return { ok: true, sites: sites.sort((a, b) => a.name.localeCompare(b.name)), complete };
}

function siteRef(entry: string): SiteRef | null {
  if (SITE_ID_RE.test(entry)) return { id: entry };
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !SHAREPOINT_HOST_RE.test(url.hostname)) return null;
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (path === "") return { lookup: `${GRAPH_ROOT}/sites/${url.hostname}` };
  // URL has already resolved any `.` and `..` segments.
  if (!SITE_PATH_RE.test(path) || ENCODED_SEPARATOR_RE.test(path)) return null;
  return { lookup: `${GRAPH_ROOT}/sites/${url.hostname}:${path}` };
}

/** How a file is read: downloaded with the extension the extractor reads it by, refused with a reason, or left out. */
type ReadPlan = { how: "download"; ext: string } | { how: "refuse" } | { how: "skip" };

export function graphDrivePlan(mimeType: string, name: string): ReadPlan {
  const mime = mimeType.toLowerCase();
  if (MEDIA_PREFIXES.some((p) => mime.startsWith(p))) return { how: "skip" };
  const ext = extname(name).toLowerCase();
  const byMime = DOWNLOADS[mime];
  if (byMime !== undefined) return { how: "download", ext: READ_EXTENSIONS.has(ext) ? ext : byMime };
  if (READ_EXTENSIONS.has(ext)) return { how: "download", ext };
  if (mime.startsWith("text/")) return { how: "download", ext: ".txt" };
  return { how: "refuse" };
}

const fileSize = (item: Json): number => (typeof item.size === "number" ? item.size : Number(str(item.size) ?? "0"));

/** A file's version: its content and what the page shows of it. */
function fileVersion(item: Json): string {
  const file = isRecord(item.file) ? item.file : {};
  const hashes = isRecord(file.hashes) ? file.hashes : {};
  return shortHash([
    str(item.lastModifiedDateTime) ?? "", String(fileSize(item)), str(hashes.quickXorHash) ?? "", str(hashes.sha256Hash) ?? "", str(hashes.sha1Hash) ?? "",
    str(item.name) ?? "", str(file.mimeType) ?? "application/octet-stream", str(item.webUrl) ?? "",
  ].join("|"));
}

function invalid(res: ConnectorResponse, what: string): ConnectorResponse {
  return { ...res, class: "challenge", body: null, error: `unexpected ${what} response` };
}

/** One drive this adapter reads: its stream, the path its delta starts from, and how its items are keyed. */
interface DriveTarget {
  service: typeof ONEDRIVE_SERVICE | typeof SHAREPOINT_SERVICE;
  root: string;
  itemPrefix: string;
  /** The path an item is read from; a file's content is at `/content` under it. */
  itemPath(itemId: string): string;
  /** The library's drive id; null for OneDrive, which is asked for without one. */
  driveId: string | null;
}

/** Where a file lies against the account's excluded folders; `unknown` when what lies above it could not be read. */
type FolderScope = "in" | "out" | "unknown";

/** The top of a drive, as a folder's parent. */
const TOP = "";

/** An item's parent folder: TOP for a drive's root, null when Graph did not name one. */
function parentId(item: Json): string | null {
  if (item.root !== undefined) return TOP;
  const id = isRecord(item.parentReference) ? str(item.parentReference.id) : null;
  return id !== null && ITEM_ID_RE.test(id) ? id : null;
}

/** The failure code of an entry Graph did not describe; it also keeps its round from retiring anything. */
const UNKNOWN_ENTRY = "unknown_entry";

/**
 * Extraction failures the same bytes always repeat: the file is skipped with
 * its reason until it changes. A timeout or a damaged file (which also stands
 * for a crashed or unavailable extractor) stays a failure and is retried.
 */
const PERMANENT_EXTRACT: ReadonlySet<ExtractFailureCode> = new Set(["unsupported", "oversize", "encrypted", "empty"]);

type FileOutcome = SyncItem | { deleted: string } | { out: string } | { response: ConnectorResponse } | null;

class Adapter implements SyncAdapter {
  private readonly ctx: Record<DriveTarget["service"], ConnectorContext>;
  private readonly limits: ExtractLimits;
  /** The SharePoint libraries this run's discovery found, by stream. */
  private readonly libraries = new Map<string, SiteLibrary>();
  private readonly excluded: ReadonlyArray<{ drive: string; item: string }>;
  private readonly scopeRevision: number;
  /** Each folder's parent, as listed or looked up this run, by its item id under the stream's prefix; null when it could not be read. */
  private readonly folderParents = new Map<string, string | null>();
  /** Where each folder lies against the excluded ones, as worked out this run. */
  private readonly folderScopes = new Map<string, FolderScope>();
  private folderLookups = 0;
  /** Streams whose changes this run has read to their end; a full round goes on after them. */
  private readonly changesRead = new Set<string>();
  /** The id of the account's own OneDrive now, as the proof's container read it. */
  private ownDriveId: string | null = null;

  constructor(
    private readonly account: SyncAccount,
    private readonly now: () => number,
    env: NodeJS.ProcessEnv,
    private readonly engine: Engine | null,
  ) {
    const label = account.accountLabel ?? "";
    const scope = refScope(account.config);
    this.ctx = { onedrive: { service: "onedrive", accountLabel: label, refScope: scope }, sharepoint: { service: "sharepoint", accountLabel: label, refScope: scope } };
    this.limits = extractLimitsFromEnv(env);
    this.excluded = folderKeys(microsoftExcludedFolders(account));
    this.scopeRevision = microsoftScopeRevision(account);
  }

  private has(service: string): boolean {
    return (this.account.services ?? []).includes(service);
  }

  streams(): string[] {
    return this.has(ONEDRIVE_SERVICE) ? [ONEDRIVE_STREAM] : [];
  }

  /** The document libraries of the listed sites, one stream each. */
  async discoverStreams({ client }: { client: ConnectorClient; account: SyncAccount }): Promise<StreamDiscovery> {
    this.libraries.clear();
    if (!this.has(SHAREPOINT_SERVICE)) return { ok: true, streams: [] };
    const found = await siteLibraries(client, this.account);
    if (!found.ok) return found;
    for (const l of found.libraries) this.libraries.set(sharepointStream(l.driveId), l);
    return { ok: true, streams: [...this.libraries.keys()] };
  }

  private target(stream: string): DriveTarget {
    if (stream === ONEDRIVE_STREAM && this.has(ONEDRIVE_SERVICE)) {
      return {
        service: ONEDRIVE_SERVICE,
        root: `${GRAPH_ROOT}/me/drive/root/delta`,
        itemPrefix: ONEDRIVE_ITEM_PREFIX,
        itemPath: (id) => `${GRAPH_ROOT}/me/drive/items/${encodeURIComponent(id)}`,
        driveId: null,
      };
    }
    const driveId = this.libraries.get(stream)?.driveId;
    // A library is read only when this run's discovery found it under a listed site.
    if (driveId === undefined || !this.has(SHAREPOINT_SERVICE)) throw new Error(`microsoft drive adapter has no stream ${stream}`);
    return {
      service: SHAREPOINT_SERVICE,
      root: `${GRAPH_ROOT}/drives/${driveId}/root/delta`,
      itemPrefix: sharepointItemPrefix(driveId),
      itemPath: (id) => `${GRAPH_ROOT}/drives/${driveId}/items/${encodeURIComponent(id)}`,
      driveId,
    };
  }

  /** One held file by its id; a library no longer listed, or a folder left out, is not read any more. */
  async refetch({ client, externalId, holds }: RefetchContext): Promise<RefetchResult | null> {
    const stream = externalId.startsWith(ONEDRIVE_ITEM_PREFIX) && this.has(ONEDRIVE_SERVICE)
      ? ONEDRIVE_STREAM
      : [...this.libraries].find(([, { driveId }]) => externalId.startsWith(sharepointItemPrefix(driveId)))?.[0];
    if (stream === undefined) return { kind: "released" };
    const t = this.target(stream);
    const id = externalId.slice(t.itemPrefix.length);
    const res = await client.get(`${t.itemPath(id)}?$select=${ITEM_FIELDS}`);
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    if (!isRecord(res.body) || str(res.body.id) !== id) return { kind: "failed", response: invalid(res, "file") };
    // The run ends on this answer whatever is returned here; what counts is that neither the folders nor the content are asked for.
    if (!(await holds())) return null;
    const out = await this.fileItem(client, t, externalId, id, res.body, holds);
    return out === "ended" ? null : out !== null && "out" in out ? { kind: "released" } : refetchOutcome(out);
  }

  containerKey({ externalId }: ProofContext): string {
    return externalId.slice(0, externalId.lastIndexOf(":"));
  }

  async proveContainer(ctx: ProofContext): Promise<ContainerVerdict> {
    if (!ctx.externalId.startsWith(ONEDRIVE_ITEM_PREFIX)) return containerOpen(await ctx.client.get(`${this.libraryPath(ctx)}/root?$select=id`));
    const res = await ctx.client.get(`${GRAPH_ROOT}/me/drive?$select=id`);
    this.ownDriveId = isRecord(res.body) ? str(res.body.id) : null;
    return containerOpen(res);
  }

  async proveGone(ctx: ProofContext): Promise<ProofVerdict> {
    const { client, externalId, page } = ctx;
    const own = externalId.startsWith(ONEDRIVE_ITEM_PREFIX);
    const id = externalId.slice(externalId.lastIndexOf(":") + 1);
    const res = await client.get(`${own ? `${GRAPH_ROOT}/me/drive` : this.libraryPath(ctx)}/items/${encodeURIComponent(id)}?$select=id,deleted`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    if (res.class === "ok") return { verdict: isRecord(res.body) && isRecord(res.body.deleted) ? "gone" : "alive" };
    const stored = page.truth["drive_id"];
    // Not the drive the page came from: its files answer 404 here without being deleted.
    const sameDrive = own && typeof stored === "string" && stored.toLowerCase() === this.ownDriveId?.toLowerCase();
    if (!sameDrive) return { verdict: "no_access" };
    return graphErrorCode(res)?.toLowerCase() === "itemnotfound" ? { verdict: "gone" } : { verdict: "postponed", why: "unreadable" };
  }

  /** A SharePoint file's library, from its id alone: the run's discovery may not have listed it. */
  private libraryPath({ externalId }: ProofContext): string {
    return `${GRAPH_ROOT}/drives/${externalId.slice(SHAREPOINT_STREAM_PREFIX.length, externalId.lastIndexOf(":"))}`;
  }

  private startPath(t: DriveTarget, budget: ItemBudget | undefined): string {
    const top = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
    return `${t.root}?$select=${ITEM_FIELDS}&$top=${top}`;
  }

  /** A full round reads old files; the changes, read first in every run, what is new. */
  loadsOld(stream: string, cursor: string | null): boolean | undefined {
    const st = parseGraphDriveCursor(cursor);
    return st === null ? undefined : (this.changesRead.has(stream) || (st.full && st.live === undefined)) && this.listingDue(st);
  }

  /** The first round of the drive: a full round that replaces nothing. */
  firstListing(cursor: string): boolean {
    const st = parseGraphDriveCursor(cursor);
    return st !== null && st.full && st.since === null;
  }

  /** A round that lists the drive again because the extractor reads more formats than when it was last listed. */
  rereadListing(cursor: string): boolean {
    const st = parseGraphDriveCursor(cursor);
    return st !== null && (st.reread === true || formatsStale(st));
  }

  /** A full round from no token, asked for by startPath; with `replace`, what it does not touch is missing at its end. */
  private fullRound(t: DriveTarget, replace: boolean): GraphDriveCursor {
    // Set early, so a touch stamped after a small clock step back still reads as seen.
    const since = replace ? new Date(this.now() - RECONCILE_CLOCK_MARGIN_MS).toISOString() : null;
    return { v: 1, link: t.root, full: true, since, listedAt: null, incomplete: false };
  }

  /**
   * A full round over a stored cursor. While a scope change is open
   * (`retire`) it is that change's: it vouches for what it lists itself, from
   * the moment its first page is asked for.
   */
  private relist(t: DriveTarget, from: GraphDriveCursor, retire: boolean): GraphDriveCursor {
    const rev = this.scopeRevision;
    const live = from.full ? from.live : from.link;
    return {
      ...this.fullRound(t, true),
      listedAt: from.listedAt,
      ...(live !== undefined ? { live } : {}),
      ...(from.reread === true || formatsStale(from) ? { reread: true } : {}),
      ...(rev > 0 ? { scope: rev } : {}),
      ...(rev > 0 && (retire || from.retire !== undefined) ? { since: new Date(this.now()).toISOString(), retire: rev, begun: true } : {}),
    };
  }

  /** Whether the round's scope is not the account's any more, or its listing has not begun. */
  private scopeStale(st: GraphDriveCursor): boolean {
    return (st.scope ?? 0) !== this.scopeRevision || (st.retire !== undefined && st.begun !== true);
  }

  /** Whether a week passed since the drive was listed whole. */
  private relistDue(st: GraphDriveCursor): boolean {
    return !st.full && st.listedAt !== null && this.now() - Date.parse(st.listedAt) >= RELIST_EVERY_MS;
  }

  /** Whether the drive is being listed, or is to be listed again. */
  private listingDue(st: GraphDriveCursor): boolean {
    return st.full || this.scopeStale(st) || formatsStale(st) || this.relistDue(st);
  }

  /** The page's round: the stored one, a first one, or a full one because the scope changed, the extractor reads more, or a week passed. */
  private round(t: DriveTarget, stored: GraphDriveCursor | null): GraphDriveCursor {
    if (stored === null) return { ...this.fullRound(t, false), ...(this.scopeRevision > 0 ? { scope: this.scopeRevision } : {}) };
    if (this.scopeStale(stored)) return this.relist(t, stored, true);
    // Files skipped as unreadable may read now: the drive is listed again, paced like a backfill.
    return formatsStale(stored) || this.relistDue(stored) ? this.relist(t, stored, false) : stored;
  }

  /**
   * The folders a page names, against the ones the cursor knows to lie in an
   * excluded folder: the list to keep, and whether one moved in or out since,
   * which the feed says of the folder alone and not of the files under it.
   */
  private async folderMoves(client: ConnectorClient, t: DriveTarget, st: GraphDriveCursor, folders: ReadonlyMap<string, Json>):
  Promise<{ known: Pick<GraphDriveCursor, "out" | "outFull">; moved: boolean } | { response: ConnectorResponse }> {
    if (this.excluded.length === 0) return { known: {}, moved: false };
    const out = new Set(st.out);
    let outFull = st.outFull === true;
    let moved = false;
    for (const [id, item] of folders) {
      const scope = await this.folderScope(client, t, id);
      if (typeof scope !== "string") return { response: scope };
      const key = shortHash(id);
      if (scope === "out" && !out.has(key)) {
        // An empty one brings no file with it.
        moved ||= !st.full && !outFull && !(isRecord(item.folder) && item.folder.childCount === 0);
        if (out.size < MAX_KNOWN_OUT) out.add(key);
        else outFull = true;
      } else if (scope === "in" && out.delete(key)) {
        moved ||= !st.full;
      }
    }
    return { known: { ...(out.size > 0 ? { out: [...out] } : {}), ...(outFull ? { outFull } : {}) }, moved };
  }

  async page({ client, stream, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const t = this.target(stream);
    const stored = parseGraphDriveCursor(cursor);
    // What changed is read first in every run: the delta link itself, or the one kept beside a full round.
    const changes = stored !== null && !this.changesRead.has(stream) && (!stored.full || stored.live !== undefined);
    if (!changes) this.changesRead.add(stream);
    let st = changes ? stored! : this.round(t, stored);
    /** Reading changes in the middle of a full round, which keeps its own place. */
    const beside = changes && st.full;
    // A round's first page is asked for with the page size of its own budget, not of the changes read before it.
    const link = (): string => (st.link === t.root ? this.startPath(t, budget) : st.link);
    let res = await client.get(beside ? st.live! : link());
    if (stored !== null && isDriveResync(res)) {
      if (changes) {
        this.changesRead.add(stream);
        // Graph no longer holds the delta state: changes since it are lost, so the drive is enumerated again and what
        // that lacks is deleted. A full round under way goes on: its own delta link will bring those changes.
        const { live: _live, ...next } = beside ? st : { ...this.relist(t, st, false), listedAt: null };
        return { ok: true, items: [], checkpoint: JSON.stringify(next), done: false };
      }
      st = { ...this.relist(t, st, false), listedAt: null };
      res = await client.get(link());
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "delta") };

    // The same item may appear more than once in a feed; its last occurrence wins.
    const outcomes = new Map<string, FileOutcome>();
    const folders = new Map<string, Json>();
    for (const item of res.body.value.filter(isRecord)) {
      const id = str(item.id);
      if (id === null || !ITEM_ID_RE.test(id) || (item.folder === undefined && item.root === undefined) || (item.deleted !== undefined && item.deleted !== null)) continue;
      this.noteFolder(t, id, item);
      folders.set(id, item);
    }
    const moves = await this.folderMoves(client, t, st, folders);
    if ("response" in moves) return { ok: false, response: moves.response };
    let incomplete = st.incomplete;
    for (const item of res.body.value as unknown[]) {
      const id = isRecord(item) ? str(item.id) : null;
      // An entry that names no item cannot be kept or marked seen: the round retires nothing.
      if (!isRecord(item) || id === null || !ITEM_ID_RE.test(id)) {
        incomplete = true;
        continue;
      }
      const key = `${t.itemPrefix}${id}`;
      const file = changes ? item : await this.asItIsNow(client, t, key, id, item);
      if (file === null) continue;
      if ("response" in file) return { ok: false, response: file.response as ConnectorResponse };
      const out = await this.fileItem(client, t, key, id, file) as FileOutcome;
      if (out !== null && "failure" in out && out.failure?.code === UNKNOWN_ENTRY) incomplete = true;
      outcomes.delete(key);
      outcomes.set(key, out);
    }
    const items: SyncItem[] = [];
    const deletions: string[] = [];
    // In an excluded folder: held for the owner's confirm of the current scope change.
    const scoped: string[] = [];
    for (const out of outcomes.values()) {
      if (out === null) continue;
      if ("deleted" in out) deletions.push(out.deleted);
      else if ("out" in out) scoped.push(out.out);
      else if ("response" in out) return { ok: false, response: out.response };
      else items.push(out);
    }

    const page = { ok: true as const, items, deletions, ...(scoped.length > 0 ? { scopeDeletions: { ids: scoped, revision: this.scopeRevision } } : {}) };
    // A library's cursor names its site, by which a site left out is known to be its (librariesOfSites).
    const sites = this.libraries.get(stream)?.sites;
    const keep = { ...moves.known, ...(sites ? { sites } : {}) };
    const { out: _out, outFull: _outFull, ...round } = st;
    if (beside) {
      const link = graphLinkPath(res.body["@odata.nextLink"] ?? res.body["@odata.deltaLink"]);
      if (link === null) return { ok: false, response: invalid(res, "delta (no usable link)") };
      if (res.body["@odata.nextLink"] === undefined) this.changesRead.add(stream);
      // The folders seen here are left out of `out`: the round's own delta link names a moved one again, once every file is listed.
      return { ...page, checkpoint: JSON.stringify({ ...st, live: link }), done: false };
    }
    if (moves.moved) {
      this.changesRead.add(stream);
      // The next page starts the drive's listing: it finds the files the folder took with it.
      return { ...page, checkpoint: JSON.stringify({ ...round, ...keep, retire: this.scopeRevision, begun: undefined }), done: false };
    }

    const next = res.body["@odata.nextLink"];
    if (next !== undefined) {
      const link = graphLinkPath(next);
      if (link === null) return { ok: false, response: invalid(res, "delta (nextLink)") };
      const live = st.full && st.live === undefined ? await this.latestLink(client, t) : null;
      return { ...page, checkpoint: JSON.stringify({ ...round, ...keep, link, incomplete, ...(live !== null ? { live } : {}) }), done: false };
    }
    const delta = graphLinkPath(res.body["@odata.deltaLink"]);
    // Without either the next run could only read this page again.
    if (delta === null) return { ok: false, response: invalid(res, "delta (no usable deltaLink)") };
    const doubtful = st.full && incomplete;
    if (doubtful) {
      console.warn(`[connectors] microsoft account ${this.account.id}: a full listing of ${t.service} returned entries it did not describe; nothing was deleted for files it left out, and the drive is listed again in a day`);
    }
    // A doubtful listing counts as listed long enough ago that the next one comes a day later.
    const listedAt = st.full ? new Date(this.now() - (doubtful ? RELIST_EVERY_MS - DAY_MS : 0)).toISOString() : st.listedAt;
    const formats = st.full ? EXTRACT_FORMATS_REVISION : st.formats;
    const rest: GraphDriveCursor = {
      v: 1, link: delta, full: false, since: null, listedAt, incomplete: false, ...(formats !== undefined ? { formats } : {}),
      ...(st.scope !== undefined ? { scope: st.scope } : {}),
      // A scope change whose listing came back doubtful is settled by the next one.
      ...(st.retire !== undefined && (doubtful || !st.full) ? { retire: st.retire, ...(st.begun === true ? { begun: true } : {}) } : {}),
      ...keep,
    };
    this.changesRead.add(stream);
    // Only a listing that described every entry may say what is gone. A scope change's began without the clock margin.
    const unseenSince = st.begun === true && st.since !== null ? new Date(Date.parse(st.since) - RECONCILE_CLOCK_MARGIN_MS).toISOString() : st.since;
    const reconcile = st.full && unseenSince !== null && !doubtful ? { prefix: t.itemPrefix, unseenSince } : null;
    return { ...page, checkpoint: JSON.stringify(rest), done: !changes || !this.listingDue(rest), ...(reconcile ? { reconcile } : {}) };
  }

  /** The drive's delta link from now on; null when Graph gives none, and the next page of the listing asks again. */
  private async latestLink(client: ConnectorClient, t: DriveTarget): Promise<string | null> {
    const res = await client.get(`${t.root}?token=latest&$select=${ITEM_FIELDS}`);
    return res.class === "ok" && isRecord(res.body) ? graphLinkPath(res.body["@odata.deltaLink"]) : null;
  }

  /**
   * A listed item, or the file by its id when what is stored differs: the
   * listing may name it as it was before a change this stream already read,
   * and must not put the older copy, or a file deleted since, back. Null for a
   * file reported deleted that Graph does not return.
   */
  private async asItIsNow(client: ConnectorClient, t: DriveTarget, key: string, id: string, listed: Json): Promise<Json | { response: ConnectorResponse } | null> {
    if (this.engine === null || !isRecord(listed.file)) return listed;
    const row = await getItem(this.engine, this.account.id, key);
    if (row === null || (row.deleted_upstream_at === null && (row.external_version === null || row.external_version === fileVersion(listed)))) return listed;
    const res = await client.get(`${t.itemPath(id)}?$select=${ITEM_FIELDS}`);
    if (res.class === "ok" && isRecord(res.body) && str(res.body.id) === id) return res.body;
    if (res.class !== "ok" && res.class !== "forbidden" && res.status !== 404) return { response: res };
    return row.deleted_upstream_at === null ? listed : null;
  }

  /** A folder Graph just described: its parent is known for the run without a lookup. */
  private noteFolder(t: DriveTarget, id: string, item: Json): void {
    const parent = parentId(item);
    if (parent === null || this.excluded.length === 0) return;
    const key = `${t.itemPrefix}${id}`;
    const known = this.folderParents.get(key);
    this.folderParents.set(key, parent);
    // A folder that moved, or is readable now, changes what lies under it.
    if (known !== undefined && known !== parent) this.folderScopes.clear();
  }

  /** Whether the account names this folder as left out. OneDrive's is known by its item id alone, as its drive is asked for without an id. */
  private isExcluded(t: DriveTarget, id: string): boolean {
    const item = id.toLowerCase();
    return this.excluded.some((f) => f.item === item && (t.driveId === null || f.drive === t.driveId.toLowerCase()));
  }

  /**
   * Where a folder lies: up its parents to an excluded one, the drive's top or
   * one that could not be read; or the response that stops the page. Asks
   * Graph nothing when no folder is excluded.
   */
  private async folderScope(client: ConnectorClient, t: DriveTarget, folder: string | null): Promise<FolderScope | ConnectorResponse> {
    if (this.excluded.length === 0) return "in";
    const path: string[] = [];
    let scope: FolderScope | undefined;
    for (let id = folder; scope === undefined;) {
      const key = `${t.itemPrefix}${id}`;
      if (id === null) scope = "unknown";
      // A cycle never reaches an excluded folder.
      else if (id === TOP || path.includes(key)) scope = "in";
      else if (this.isExcluded(t, id)) scope = "out";
      else scope = this.folderScopes.get(key);
      if (scope !== undefined) break;
      path.push(key);
      const parent = await this.parentOf(client, t, id!);
      if (parent !== null && typeof parent !== "string") return parent;
      id = parent;
    }
    for (const key of path) this.folderScopes.set(key, scope);
    return scope;
  }

  /** A folder's parent; null when Graph refuses, no longer finds or garbles it, and the response when it failed for now: that stops the page. */
  private async parentOf(client: ConnectorClient, t: DriveTarget, id: string): Promise<string | null | ConnectorResponse> {
    const key = `${t.itemPrefix}${id}`;
    const known = this.folderParents.get(key);
    if (known !== undefined) return known;
    if (this.folderLookups >= MAX_FOLDER_LOOKUPS) {
      return { class: "rate_limited", status: 0, body: null, next: null, error: "this run's folder lookups are spent; the next run goes on", allowanceSpent: true };
    }
    this.folderLookups++;
    const res = await client.get(`${t.itemPath(id)}?$select=id,root,parentReference`);
    if (res.allowanceSpent === true || (res.class !== "ok" && res.class !== "forbidden" && res.status !== 404)) return res;
    const parent = res.class === "ok" && isRecord(res.body) && str(res.body.id) === id ? parentId(res.body) : null;
    if (parent === null) console.warn(`[connectors] microsoft account ${this.account.id}: a folder's parent could not be read (${res.error ?? res.status}); its files are held`);
    this.folderParents.set(key, parent);
    return parent;
  }

  /**
   * A file this adapter leaves out (media, a type it skips). Nothing is
   * recorded for it, unless it once had a page: then it is held with a
   * reason, which keeps that page out of a full round's reconcile. The page
   * stays as it was: the file still exists upstream, and only its deletion
   * there retires it.
   */
  private async noLongerRead(externalId: string, version: string): Promise<SyncItem | null> {
    if (this.engine === null) return null;
    const row = await getItem(this.engine, this.account.id, externalId);
    if (row === null || row.page_slug === null) return null;
    return { externalId, version, failure: { code: "not_read", message: "the file is now a type Memrain does not read; its earlier page is kept", holdNow: true } };
  }

  /**
   * One driveItem as an item: rendered, sent as unchanged, refused with its
   * reason, deleted, in an excluded folder (`out`), left out (null), or the
   * response that stops the page. A file whose folders could not be read is
   * held without its content. "ended" when `holds` says so before the content.
   */
  private async fileItem(
    client: ConnectorClient, t: DriveTarget, externalId: string, id: string, item: Json, holds?: () => Promise<boolean>,
  ): Promise<FileOutcome | "ended"> {
    if (item.deleted !== undefined && item.deleted !== null) return { deleted: externalId };
    // Not files: folders, the root, OneNote notebooks, albums, items of another drive.
    if (item.folder !== undefined || item.root !== undefined || item.package !== undefined || item.bundle !== undefined || item.remoteItem !== undefined) return null;
    // Anything else is a file; one Graph did not describe as one blocks the round instead of going unseen.
    if (!isRecord(item.file)) {
      return { externalId, version: null, failure: { code: UNKNOWN_ENTRY, message: "Graph returned the item without saying what it is; it is read again", holdNow: false } };
    }
    const scope = await this.folderScope(client, t, parentId(item));
    if (typeof scope !== "string") return { response: scope };
    if (scope === "out") return { out: externalId };
    const name = str(item.name) ?? "";
    const mimeType = str(item.file.mimeType) ?? "application/octet-stream";
    const plan = graphDrivePlan(mimeType, name);
    const media = item.image !== undefined || item.video !== undefined || item.audio !== undefined;
    if (plan.how === "skip" || media) return this.noLongerRead(externalId, shortHash([str(item.lastModifiedDateTime) ?? "", name, mimeType].join("|")));
    const modifiedTime = str(item.lastModifiedDateTime);
    const size = fileSize(item);
    const parent = isRecord(item.parentReference) ? item.parentReference : {};
    const driveId = str(parent.driveId);
    const webUrl = str(item.webUrl);
    const version = fileVersion(item);
    const fail = (code: string, message: string, holdNow = true): SyncItem => ({ externalId, version, failure: { code, message, holdNow } });
    // What cannot be read until the file itself changes is skipped with its reason, never held or retried; one that
    // had a page is held by the engine instead, which keeps the page (SkippedSyncItem).
    const skip = (code: string, message: string): SyncItem => ({ externalId, version, skipped: { code, message } });
    if (item.malware !== undefined && item.malware !== null) return skip("malware", "Microsoft flagged the file as malware; it is not downloaded");
    if (plan.how === "refuse") return skip("unsupported_type", "files of this type are not read");
    if (modifiedTime === null || Number.isNaN(Date.parse(modifiedTime))) return fail("invalid_file", "the file has no valid modified time");

    const ctx = this.ctx[t.service];
    const slug = driveFileSlug(ctx, externalId);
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
    if (isGeneratedName(name)) return skip(GENERATED_CODE.code, GENERATED_CODE.message);
    if (Number.isFinite(size) && size > this.limits.maxBytes) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    // Skipped at this very version for a reason that still holds: skipped again, not downloaded again.
    if (this.engine !== null) {
      const prior = await priorSkip(this.engine, this.account.id, externalId, version);
      if (prior !== null && skipStillHolds(prior, this.limits)) return skip(prior.code, prior.message);
    }

    if (holds !== undefined && !(await holds())) return "ended";
    const res = await client.get(`${t.itemPath(id)}/content`, { binary: true, maxBytes: this.limits.maxBytes, followDownload: isDownloadHost });
    // The feed lists the file, so one failed read is not a deletion: only a `deleted` facet or a complete
    // listing deletes. It fails without a hold and is read again, and the cursor waits for it.
    if (res.status === 404) return fail("not_found", "the file could not be read (HTTP 404); it is tried again", false);
    // Only a successful download past the cap is an oversized file; a capped error body (a large rate-limit or
    // server-error page) says nothing about the file and fails the page like any other error response.
    if (res.tooLarge === true && res.status >= 200 && res.status < 300) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    if (res.tooLarge === true) return { response: res };
    // A storage host Memrain does not know: not the file's fault, so it is tried again.
    if (res.redirectRefused === true) return fail("download_host", res.error ?? "the download redirect was not followed", false);
    if (res.class === "forbidden") return fail("forbidden", `Microsoft refused to read the file (HTTP ${res.status})`, res.redirected !== true);
    if (res.class !== "ok") return { response: res };
    if (!(res.body instanceof Uint8Array)) return { response: invalid(res, "file download") };

    const filename = extname(name) === "" ? `${name || "file"}${plan.ext}` : name;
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
      createdTime: str(item.createdDateTime),
      modifiedTime,
      webViewLink: webUrl,
      driveId,
      format: text.format,
      text: text.text,
      truncated: text.truncated === true,
    };
    try {
      return syncItemFromPage(renderDriveFile(ctx, driveFile), version);
    } catch (e) {
      // The message can quote file text; only the error's kind is kept.
      return fail("render_failed", `the file could not be rendered (${e instanceof Error ? e.name : "error"})`, false);
    }
  }
}

export function microsoftDriveAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}
