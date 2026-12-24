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
 *   - An item with the `deleted` facet goes through the engine's upstream
 *     deletion path, a recoverable soft delete, behind the mass-delete guard.
 *     Nothing else deletes a file (a failed download never does), except
 *     the end of a full enumeration that replaced a lost delta state or the
 *     weekly one: delta from no token lists every item of the drive, so
 *     whatever stored file of that drive it did not touch is gone upstream
 *     (an item the account lost access to drops out of the feed without a
 *     `deleted` facet). Every entry of such a listing is either a known
 *     non-file, a deletion or a file that is processed or held; an entry Graph
 *     did not describe fails without a hold and the listing retires nothing.
 *     A file that once had a page and is now skipped (media) or refused
 *     (oversize, unsupported, encrypted) is held, which keeps its page.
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
import { driveFileSlug, renderDriveFile } from "../render.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { getItem, oversizeSkipMessage, priorSkip, skipStillHolds, triesSpent } from "../sync-store.ts";
import { refScope, shortHash, type ConnectorContext, type DriveFile } from "../model.ts";
import { settledOn, type ItemBudget, type PageResult, type RefetchContext, type RefetchResult, type StreamDiscovery, type SyncAccount, type SyncAdapter, type SyncItem } from "../sync-engine.ts";
import type { AdapterContext } from "../providers.ts";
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
const ITEM_FIELDS = "id,name,file,folder,package,bundle,root,deleted,remoteItem,malware,image,video,audio,size,createdDateTime,lastModifiedDateTime,webUrl,parentReference";

/** A Graph drive id: a personal drive's hex id, or a business drive's `b!` base64url id. */
const DRIVE_ID_RE = /^[\w!-]{1,200}$/;
/** A driveItem id: business ids are base32, personal ones `<drive>!<n>`. */
const ITEM_ID_RE = /^(?!\.+$)[\w!.-]{1,200}$/;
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
  const since = isoOrNull(raw.since);
  const listedAt = isoOrNull(raw.listedAt);
  if (since === undefined || listedAt === undefined) return null;
  if (raw.incomplete !== undefined && typeof raw.incomplete !== "boolean") return null;
  if (raw.formats !== undefined && !(Number.isSafeInteger(raw.formats) && (raw.formats as number) > 0)) return null;
  if (raw.reread !== undefined && typeof raw.reread !== "boolean") return null;
  return {
    v: 1, link: raw.link, full: raw.full, since, listedAt, incomplete: raw.incomplete === true,
    ...(raw.formats !== undefined ? { formats: raw.formats as number } : {}),
    ...(raw.reread === true ? { reread: true } : {}),
  };
}

/** A delta cursor whose last full round read under an older extractor: the next round lists the drive again. */
function formatsStale(st: GraphDriveCursor): boolean {
  return !st.full && (st.formats ?? 1) < EXTRACT_FORMATS_REVISION;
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

function invalid(res: ConnectorResponse, what: string): ConnectorResponse {
  return { ...res, class: "challenge", body: null, error: `unexpected ${what} response` };
}

/** One drive this adapter reads: its stream, the path its delta starts from, and how its items are keyed. */
interface DriveTarget {
  service: typeof ONEDRIVE_SERVICE | typeof SHAREPOINT_SERVICE;
  root: string;
  itemPrefix: string;
  /** The path a file's content is read from. */
  contentPath(itemId: string): string;
}

/** The failure code of an entry Graph did not describe; it also keeps its round from retiring anything. */
const UNKNOWN_ENTRY = "unknown_entry";

/**
 * Extraction failures the same bytes always repeat: the file is skipped with
 * its reason until it changes. A timeout or a damaged file (which also stands
 * for a crashed or unavailable extractor) stays a failure and is retried.
 */
const PERMANENT_EXTRACT: ReadonlySet<ExtractFailureCode> = new Set(["unsupported", "oversize", "encrypted", "empty"]);

type FileOutcome = SyncItem | { deleted: string } | { response: ConnectorResponse } | null;

class Adapter implements SyncAdapter {
  private readonly ctx: Record<DriveTarget["service"], ConnectorContext>;
  private readonly limits: ExtractLimits;
  /** The SharePoint libraries this run's discovery found, by stream. */
  private readonly libraries = new Map<string, string>();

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
    for (const site of sharepointSites(this.account)) {
      let siteId: string;
      if ("id" in site) {
        siteId = site.id;
      } else {
        const res = await client.get(`${site.lookup}?$select=id`);
        if (res.status === 404) {
          console.warn(`[connectors] microsoft account ${this.account.id}: a listed SharePoint site was not found; it is skipped`);
          continue;
        }
        if (res.class !== "ok") return { ok: false, response: res };
        const id = isRecord(res.body) ? str(res.body.id) : null;
        if (id === null || !SITE_ID_RE.test(id)) return { ok: false, response: invalid(res, "site") };
        siteId = id;
      }
      let path: string | null = `${GRAPH_ROOT}/sites/${siteId}/drives?$select=id,name,driveType`;
      for (let pages = 0; path !== null && pages < MAX_DISCOVERY_PAGES; pages++) {
        const res = await client.get(path);
        if (res.status === 404 && pages === 0) {
          console.warn(`[connectors] microsoft account ${this.account.id}: a listed SharePoint site was not found; it is skipped`);
          break;
        }
        if (res.class !== "ok") return { ok: false, response: res };
        if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "drives") };
        for (const drive of res.body.value.filter(isRecord)) {
          const id = str(drive.id);
          if (drive.driveType !== "documentLibrary" || id === null || !DRIVE_ID_RE.test(id)) continue;
          if (this.libraries.size < MAX_LIBRARIES) this.libraries.set(sharepointStream(id), id);
        }
        path = graphLinkPath(res.body["@odata.nextLink"]);
      }
    }
    return { ok: true, streams: [...this.libraries.keys()] };
  }

  private target(stream: string): DriveTarget {
    if (stream === ONEDRIVE_STREAM && this.has(ONEDRIVE_SERVICE)) {
      return {
        service: ONEDRIVE_SERVICE,
        root: `${GRAPH_ROOT}/me/drive/root/delta`,
        itemPrefix: ONEDRIVE_ITEM_PREFIX,
        contentPath: (id) => `${GRAPH_ROOT}/me/drive/items/${encodeURIComponent(id)}/content`,
      };
    }
    const driveId = this.libraries.get(stream);
    // A library is read only when this run's discovery found it under a listed site.
    if (driveId === undefined || !this.has(SHAREPOINT_SERVICE)) throw new Error(`microsoft drive adapter has no stream ${stream}`);
    return {
      service: SHAREPOINT_SERVICE,
      root: `${GRAPH_ROOT}/drives/${driveId}/root/delta`,
      itemPrefix: sharepointItemPrefix(driveId),
      contentPath: (id) => `${GRAPH_ROOT}/drives/${driveId}/items/${encodeURIComponent(id)}/content`,
    };
  }

  /** One held file by its id; a library no longer listed is not read any more. */
  async refetch({ client, externalId }: RefetchContext): Promise<RefetchResult | null> {
    const stream = externalId.startsWith(ONEDRIVE_ITEM_PREFIX) && this.has(ONEDRIVE_SERVICE)
      ? ONEDRIVE_STREAM
      : [...this.libraries].find(([, driveId]) => externalId.startsWith(sharepointItemPrefix(driveId)))?.[0];
    if (stream === undefined) return { kind: "released" };
    const t = this.target(stream);
    const id = externalId.slice(t.itemPrefix.length);
    const res = await client.get(`${t.contentPath(id).replace(/\/content$/, "")}?$select=${ITEM_FIELDS}`);
    if (res.class !== "ok") return { kind: "failed", response: res };
    if (!isRecord(res.body) || str(res.body.id) !== id) return { kind: "failed", response: invalid(res, "file") };
    return refetchOutcome(await this.fileItem(client, t, externalId, id, res.body));
  }

  private startPath(t: DriveTarget, budget: ItemBudget | undefined): string {
    const top = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
    return `${t.root}?$select=${ITEM_FIELDS}&$top=${top}`;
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

  /** A full round from no token; with `replace`, what it does not touch is deleted at its end. */
  private fullRound(t: DriveTarget, budget: ItemBudget | undefined, replace: boolean): GraphDriveCursor {
    // Set early, so a touch stamped after a small clock step back still reads as seen.
    const since = replace ? new Date(this.now() - RECONCILE_CLOCK_MARGIN_MS).toISOString() : null;
    return { v: 1, link: this.startPath(t, budget), full: true, since, listedAt: null, incomplete: false };
  }

  async page({ client, stream, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const t = this.target(stream);
    const stored = parseGraphDriveCursor(cursor);
    let st = stored ?? this.fullRound(t, budget, false);
    if (stored !== null && formatsStale(stored)) {
      // Files skipped as unreadable may read now: the drive is listed again, paced like a backfill.
      st = { ...this.fullRound(t, budget, true), listedAt: stored.listedAt, reread: true };
    } else if (stored !== null && !stored.full && stored.listedAt !== null && this.now() - Date.parse(stored.listedAt) >= RELIST_EVERY_MS) {
      st = { ...this.fullRound(t, budget, true), listedAt: stored.listedAt };
    }
    let res = await client.get(st.link);
    if (stored !== null && isDriveResync(res)) {
      // Graph no longer holds the delta state: changes since it are lost, so
      // the drive is enumerated again and what that lacks is deleted.
      st = { ...this.fullRound(t, budget, true), ...(st.reread === true ? { reread: true } : {}) };
      res = await client.get(st.link);
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { ok: false, response: invalid(res, "delta") };

    // The same item may appear more than once in a feed; its last occurrence wins.
    const outcomes = new Map<string, FileOutcome>();
    let incomplete = st.incomplete;
    for (const item of res.body.value as unknown[]) {
      const id = isRecord(item) ? str(item.id) : null;
      // An entry that names no item cannot be kept or marked seen: the round retires nothing.
      if (!isRecord(item) || id === null || !ITEM_ID_RE.test(id)) {
        incomplete = true;
        continue;
      }
      const key = `${t.itemPrefix}${id}`;
      const out = await this.fileItem(client, t, key, id, item);
      if (out !== null && "failure" in out && out.failure?.code === UNKNOWN_ENTRY) incomplete = true;
      outcomes.delete(key);
      outcomes.set(key, out);
    }
    const items: SyncItem[] = [];
    const deletions: string[] = [];
    for (const out of outcomes.values()) {
      if (out === null) continue;
      if ("deleted" in out) deletions.push(out.deleted);
      else if ("response" in out) return { ok: false, response: out.response };
      else items.push(out);
    }

    const next = res.body["@odata.nextLink"];
    if (next !== undefined) {
      const link = graphLinkPath(next);
      if (link === null) return { ok: false, response: invalid(res, "delta (nextLink)") };
      return { ok: true, items, deletions, checkpoint: JSON.stringify({ ...st, link, incomplete }), done: false };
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
    const rest: GraphDriveCursor = { v: 1, link: delta, full: false, since: null, listedAt, incomplete: false, ...(formats !== undefined ? { formats } : {}) };
    // Only a listing that described every entry may say what is gone.
    const reconcile = st.full && st.since !== null && !doubtful ? { prefix: t.itemPrefix, unseenSince: st.since } : null;
    return { ok: true, items, deletions, checkpoint: JSON.stringify(rest), done: true, ...(reconcile ? { reconcile } : {}) };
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
   * reason, deleted, left out (null), or the response that stops the page.
   */
  private async fileItem(client: ConnectorClient, t: DriveTarget, externalId: string, id: string, item: Json): Promise<FileOutcome> {
    if (item.deleted !== undefined && item.deleted !== null) return { deleted: externalId };
    // Not files: folders, the root, OneNote notebooks, albums, items of another drive.
    if (item.folder !== undefined || item.root !== undefined || item.package !== undefined || item.bundle !== undefined || item.remoteItem !== undefined) return null;
    // Anything else is a file; one Graph did not describe as one blocks the round instead of going unseen.
    if (!isRecord(item.file)) {
      return { externalId, version: null, failure: { code: UNKNOWN_ENTRY, message: "Graph returned the item without saying what it is; it is read again", holdNow: false } };
    }
    const name = str(item.name) ?? "";
    const mimeType = str(item.file.mimeType) ?? "application/octet-stream";
    const plan = graphDrivePlan(mimeType, name);
    const media = item.image !== undefined || item.video !== undefined || item.audio !== undefined;
    if (plan.how === "skip" || media) return this.noLongerRead(externalId, shortHash([str(item.lastModifiedDateTime) ?? "", name, mimeType].join("|")));
    const modifiedTime = str(item.lastModifiedDateTime);
    const hashes = isRecord(item.file.hashes) ? item.file.hashes : {};
    const size = typeof item.size === "number" ? item.size : Number(str(item.size) ?? "0");
    const parent = isRecord(item.parentReference) ? item.parentReference : {};
    const driveId = str(parent.driveId);
    const webUrl = str(item.webUrl);
    // Content and what the page shows of it.
    const version = shortHash([
      modifiedTime ?? "", String(size), str(hashes.quickXorHash) ?? "", str(hashes.sha256Hash) ?? "", str(hashes.sha1Hash) ?? "",
      name, mimeType, webUrl ?? "",
    ].join("|"));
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
      if (row !== null && row.external_version === version && settledOn(row, slug)) return { externalId, version, slug, unchanged: true };
      // Tried often enough at this version: named without its body, and the engine leaves its hold as it is.
      if (row !== null && row.external_version === version && triesSpent(row)) return fail(row.held_reason!, "the file could not be read at this version");
    }
    if (Number.isFinite(size) && size > this.limits.maxBytes) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    // Skipped at this very version for a reason that still holds: skipped again, not downloaded again.
    if (this.engine !== null) {
      const prior = await priorSkip(this.engine, this.account.id, externalId, version);
      if (prior !== null && skipStillHolds(prior, this.limits)) return skip(prior.code, prior.message);
    }

    const res = await client.get(t.contentPath(id), { binary: true, maxBytes: this.limits.maxBytes, followDownload: isDownloadHost });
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
