/**
 * The folders of an Outlook mailbox: which ones an account reads, where any
 * other folder lies, and what a new choice changes.
 *
 * A folder is one of three things to an account:
 *   - chosen: its mail is read. `config.mail_folder_ids` holds the chosen ids;
 *     an account without that list reads the well-known folders in
 *     `config.folders`, else Inbox and Sent Items. A saved list that is empty
 *     reads nothing: it is a choice, not a missing one;
 *   - not chosen: not read, but mail filed there after it was stored stays
 *     stored. Filing is not deleting;
 *   - gone: Junk, Deleted Items, Drafts, Outbox, and the folders left out with
 *     "remove" (`config.mail_left_out_ids`), each with the folders below it.
 *     What lies only there is taken out of the brain. A folder left out with
 *     "keep" (`config.mail_kept_ids`) stays filed also below one of the latter.
 * A folder below a chosen one is not chosen by that; it is chosen by its own id.
 *
 * Folder ids are constant in Graph, also after the folder is moved or renamed
 * (learn.microsoft.com/graph/outlook-immutable-id). A folder's place is found
 * by walking up its parents. One whose parents cannot be read has no known
 * place, and the caller then decides nothing about its mail.
 *
 * A saved choice is followed by a check (outlookCheckStream): what is stored
 * and may be decided differently now is read again, conversation by
 * conversation, before anything is removed or brought back.
 */
import type { Engine } from "../../engine/interface.ts";
import { setAccountConfig, type ConnectorAccount } from "../accounts.ts";
import { BACKFILL_DONE_KEY, BACKFILL_STARTED_KEY, backfillStreams } from "../backfill.ts";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { shortHash } from "../model.ts";
import { olderStream } from "../older.ts";
import type { SyncAccount } from "../sync-engine.ts";
import { readCursor, writeCursor } from "../sync-store.ts";
import { graphGet, graphLinkPath, preferHeader } from "./graph-client.ts";

export const MAIL_FOLDER_IDS = "mail_folder_ids";
export const MAIL_LEFT_OUT_IDS = "mail_left_out_ids";
export const MAIL_KEPT_IDS = "mail_kept_ids";
export const MAX_MAIL_FOLDERS = 30;

export const DEFAULT_OUTLOOK_FOLDERS: readonly string[] = ["inbox", "sentitems"];
/** The well-known names `config.folders` may hold. */
export const OUTLOOK_SYNCABLE_FOLDERS: readonly string[] = ["inbox", "sentitems", "archive"];
/** Never read, nor any folder below them. */
export const OUTLOOK_GONE_FOLDERS: readonly string[] = ["junkemail", "deleteditems", "drafts", "outbox"];

const STREAM_PREFIX = "outlook_mail:";
/** The stream that reads stored conversations again after the folders changed. */
export const OUTLOOK_CHECK_STREAM = "outlook_mail_check";

const API = "/v1.0/me/mailFolders";
/** A stream name is a folder id with a prefix, and holds at most 300 characters. */
const FOLDER_ID_RE = /^[\w+/=-]{1,250}$/;
const FOLDER_SELECT = "id,displayName,parentFolderId,childFolderCount,isHidden";
const LIST_PAGE = 100;
const MAX_LIST_PAGES = 10;
const MAX_DEPTH = 50;
const PREFER = preferHeader({ immutableIds: true });

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);

export function isOutlookFolderId(v: unknown): v is string {
  return typeof v === "string" && FOLDER_ID_RE.test(v);
}

export function outlookMailStream(folder: string): string {
  return `${STREAM_PREFIX}${folder}`;
}

/** The folder a live stream reads; null for any other stream. */
export function folderOfStream(stream: string): string | null {
  return stream.startsWith(STREAM_PREFIX) ? stream.slice(STREAM_PREFIX.length) : null;
}

/** A folder's mark in the version of a stored conversation. */
export function outlookFolderRef(id: string): string {
  return shortHash(`outlook-folder:${id}`);
}

const idList = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter(isOutlookFolderId))] : []);

/** The folders someone chose, by id; null while the account still reads its well-known folders. */
export function chosenFolders(account: Pick<SyncAccount, "config">): string[] | null {
  const raw = account.config?.[MAIL_FOLDER_IDS];
  return Array.isArray(raw) ? idList(raw).slice(0, MAX_MAIL_FOLDERS) : null;
}

export function leftOutFolders(account: Pick<SyncAccount, "config">): string[] {
  return idList(account.config?.[MAIL_LEFT_OUT_IDS]);
}

/** The folders left out whose mail someone chose to keep. */
export function keptFolders(account: Pick<SyncAccount, "config">): string[] {
  return idList(account.config?.[MAIL_KEPT_IDS]);
}

/** The folders the account reads: the chosen ids, else the configured well-known names, else Inbox and Sent Items. */
export function outlookFolders(account: Pick<SyncAccount, "config">): string[] {
  const chosen = chosenFolders(account);
  if (chosen !== null) return chosen;
  const raw = account.config?.folders;
  const named = Array.isArray(raw) ? raw.filter((f): f is string => typeof f === "string").map(f => f.trim().toLowerCase()) : [];
  const allowed = [...new Set(named.filter(f => OUTLOOK_SYNCABLE_FOLDERS.includes(f)))];
  return allowed.length > 0 ? allowed : [...DEFAULT_OUTLOOK_FOLDERS];
}

export interface OutlookFolder {
  id: string;
  name: string;
  parentId: string | null;
  /** How many folders lie below it. */
  children: number;
  /** A search folder, whose mail lies elsewhere, or one Outlook does not show: never offered. */
  hidden: boolean;
}

export type FolderPlace =
  /** Not in any place that means gone: mail filed there stays. */
  | "filed"
  | "gone"
  /** Its place cannot be read, or it is not there any more. */
  | "unknown";

/** Thrown for an answer that says nothing about the folder (throttled, Graph down, sign-in refused): the caller stops. */
export class FolderReadStopped extends Error {
  constructor(readonly response: ConnectorResponse) {
    super("a mail folder could not be read");
  }
}

/** A mail folder as Graph sent it; null for an unreadable entry. */
function readFolder(v: unknown): OutlookFolder | null {
  if (!isRecord(v) || !isOutlookFolderId(v.id)) return null;
  return {
    id: v.id,
    name: typeof v.displayName === "string" && v.displayName.trim() !== "" ? v.displayName.trim().slice(0, 200) : v.id,
    parentId: isOutlookFolderId(v.parentFolderId) ? v.parentFolderId : null,
    children: typeof v.childFolderCount === "number" && v.childFolderCount > 0 ? Math.trunc(v.childFolderCount) : 0,
    hidden: v.isHidden === true || v["@odata.type"] === "#microsoft.graph.mailSearchFolder",
  };
}

/** What Graph says about single folders, each asked at most once. */
export class FolderReader {
  private readonly read = new Map<string, OutlookFolder | "missing" | "refused">();

  constructor(private readonly client: ConnectorClient) {}

  /** A folder by its id or well-known name; `missing` when the mailbox has none, `refused` when this account may not see it. */
  async folder(idOrName: string): Promise<OutlookFolder | "missing" | "refused"> {
    const known = this.read.get(idOrName);
    if (known !== undefined) return known;
    const res = await graphGet(this.client, `${API}/${encodeURIComponent(idOrName)}?$select=${FOLDER_SELECT}`, { prefer: PREFER });
    // A 4xx is about this folder; every other failure is about the whole run.
    if (res.class !== "ok" && (res.class !== "forbidden" || res.status < 400)) throw new FolderReadStopped(res);
    const got = res.class !== "ok" ? (res.status === 404 ? "missing" : "refused") : readFolder(res.body) ?? "refused";
    this.read.set(idOrName, got);
    return got;
  }

  /** The id behind a well-known name; null when the mailbox does not name one. */
  async wellKnown(name: string): Promise<string | null> {
    const got = await this.folder(name);
    return typeof got === "string" ? null : got.id;
  }

  /**
   * Where a folder lies: `decide` settles the first folder on the way up it
   * knows, `id` included; else the mailbox's own root or one of the places
   * that mean gone does.
   */
  async place(id: string, decide: (id: string) => FolderPlace | null = () => null): Promise<FolderPlace> {
    const seen = new Set<string>();
    for (let at = id; seen.size < MAX_DEPTH && !seen.has(at);) {
      seen.add(at);
      const settled = decide(at);
      if (settled !== null) return settled;
      for (const name of ["msgfolderroot", ...OUTLOOK_GONE_FOLDERS]) {
        const known = await this.folder(name);
        // Without the name's id nobody can say that this is not that folder.
        if (known === "refused") return "unknown";
        if (known !== "missing" && known.id === at) return name === "msgfolderroot" ? "filed" : "gone";
      }
      const folder = await this.folder(at);
      if (typeof folder === "string" || folder.parentId === null) return "unknown";
      at = folder.parentId;
    }
    return "unknown";
  }

  /** Where a chosen folder lies: "gone" when it was deleted in Outlook, or lies in Deleted Items with whatever holds it. */
  async chosenPlace(id: string): Promise<FolderPlace> {
    const folder = await this.folder(id);
    if (typeof folder === "string") return folder === "missing" ? "gone" : "unknown";
    return folder.parentId === null ? "filed" : this.place(folder.parentId);
  }
}

/** The folders under `parent`, or the mailbox's top folders for null, without search and hidden ones. */
export async function listOutlookFolders(client: ConnectorClient, parent: string | null): Promise<{ folders: OutlookFolder[]; complete: boolean }> {
  const folders: OutlookFolder[] = [];
  let path: string | null = `${API}${parent === null ? "" : `/${encodeURIComponent(parent)}/childFolders`}?$select=${FOLDER_SELECT}&$top=${LIST_PAGE}`;
  for (let page = 0; page < MAX_LIST_PAGES && path !== null; page++) {
    const res = await graphGet(client, path, { prefer: PREFER });
    if (res.class !== "ok") throw new FolderReadStopped(res);
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) throw new FolderReadStopped({ ...res, class: "challenge", body: null, error: "unexpected mail folders response" });
    folders.push(...res.body.value.map(readFolder).filter((f): f is OutlookFolder => f !== null && !f.hidden));
    const next: unknown = res.body["@odata.nextLink"];
    path = next === undefined ? null : graphLinkPath(next);
    if (next !== undefined && path === null) return { folders, complete: false };
  }
  return { folders, complete: path === null };
}

/** What the check has still to read. */
export interface FolderCheck {
  v: 1;
  /** The last conversation it read; "" at the start, null once it is through. */
  after: string | null;
  /** Folders taken back (outlookFolderRef): their conversations are read again although their folder is chosen. */
  back: string[];
  /** Conversations already deleted are read too: a folder was taken back. */
  deleted: boolean;
  /** The chosen folders (outlookFolderRef, sorted) that were deleted in Outlook when it last looked. */
  gone: string[];
}

const NO_CHECK: FolderCheck = { v: 1, after: null, back: [], deleted: false, gone: [] };

export function parseFolderCheck(cursor: string | null): FolderCheck {
  try {
    const c = JSON.parse(cursor ?? "null") as Partial<FolderCheck> | null;
    const refs = (v: unknown): v is string[] => Array.isArray(v) && v.every(r => typeof r === "string");
    if (c?.v === 1 && (c.after === null || typeof c.after === "string") && refs(c.back) && refs(c.gone)) {
      return { v: 1, after: c.after, back: c.back, deleted: c.deleted === true, gone: c.gone };
    }
  } catch { /* read as none */ }
  return NO_CHECK;
}

/** The check started over: `back` and `deleted` join what an unfinished one still had to do. */
export function restartCheck(check: FolderCheck, more: { back?: readonly string[]; gone?: string[] }): FolderCheck {
  const open = check.after !== null;
  const back = [...new Set([...(open ? check.back : []), ...(more.back ?? [])])];
  return { v: 1, after: "", back, deleted: (open && check.deleted) || (more.back?.length ?? 0) > 0, gone: more.gone ?? check.gone };
}

/** The folder refs of a stored version, and nothing for one written before they were stored. */
const REFS = `string_to_array(split_part(COALESCE(i.external_version, ''), ':', 3), '.')`;
/** The folders left out from under a conversation that stayed. */
const DROPPED = `string_to_array(split_part(COALESCE(i.external_version, ''), ':', 4), '.')`;
const NO_REFS = `split_part(COALESCE(i.external_version, ''), ':', 3) = ''`;
const LIVE_PAGE = `EXISTS (SELECT 1 FROM pages p WHERE p.slug = i.page_slug AND p.source_id = $2 AND p.deleted_at IS NULL)`;

/**
 * The next stored conversations the check reads: those whose version names no
 * folders yet, a folder that is not in `settled`, or one taken back. A page someone
 * deleted here stays deleted.
 */
export async function conversationsToCheck(
  engine: Engine, account: Pick<SyncAccount, "id" | "sourceId">, check: FolderCheck, settled: readonly string[], limit: number,
): Promise<string[]> {
  const r = await engine.query<{ external_id: string }>(
    // scope: operator-only the one account this run syncs: which of its own items still have their page
    `SELECT i.external_id FROM connector_items i
      WHERE i.account_id = $1 AND i.page_slug IS NOT NULL AND i.external_id > $3
        AND (${NO_REFS} OR NOT ${REFS} <@ $4::text[] OR ${REFS} && $5::text[] OR ${DROPPED} && $5::text[])
        AND CASE WHEN i.deleted_upstream_at IS NULL THEN ${LIVE_PAGE} ELSE $6::boolean END
      ORDER BY i.external_id LIMIT $7`,
    [account.id, account.sourceId, check.after ?? "", settled.map(outlookFolderRef), check.back, check.deleted, limit],
  );
  return r.rows.map(row => row.external_id);
}

export interface FolderStock {
  /** Stored conversations with a message in the folder. */
  stored: number;
  /** Of those, the ones stored from that folder alone: what leaving it out with "remove" takes. */
  only: number;
}

/** What is stored from each folder, and how many conversations do not say yet which folders they came from. */
export async function folderStock(engine: Engine, account: Pick<ConnectorAccount, "id" | "source_id">, ids: readonly string[]): Promise<{ folders: Map<string, FolderStock>; unplaced: number }> {
  const r = await engine.query<{ ref: string | null; stored: number; only: number }>(
    // scope: operator-only counts of one account's own items, for the person whose account it is
    `SELECT f.ref, count(*)::int AS stored, count(*) FILTER (WHERE cardinality(${REFS}) = 1)::int AS only
       FROM connector_items i
       LEFT JOIN LATERAL unnest(${REFS}) AS f(ref) ON TRUE
      WHERE i.account_id = $1 AND i.page_slug IS NOT NULL AND i.deleted_upstream_at IS NULL AND ${LIVE_PAGE}
      GROUP BY f.ref`,
    [account.id, account.source_id],
  );
  const byRef = new Map(r.rows.map(row => [row.ref ?? "", { stored: Number(row.stored), only: Number(row.only) }]));
  return {
    folders: new Map(ids.map(id => [id, byRef.get(outlookFolderRef(id)) ?? { stored: 0, only: 0 }])),
    unplaced: byRef.get("")?.stored ?? 0,
  };
}

export interface FolderChange {
  chosen: readonly string[];
  /** The folders this choice drops are left out, and what is stored from them alone is removed. */
  remove: boolean;
  /** The account's well-known folders by name, for one that chose none by id before. */
  names: ReadonlyMap<string, string>;
}

/** What the account reads now, by id. */
export function currentFolders(account: Pick<SyncAccount, "config">, names: ReadonlyMap<string, string>): string[] {
  return chosenFolders(account) ?? [...new Set(outlookFolders(account).map(n => names.get(n)).filter((id): id is string => id !== undefined))];
}

/**
 * Save a choice of folders on the locked row `account`. Cursors kept under a
 * well-known name move to the folder's id, so nothing is read a second time; a
 * folder no longer chosen keeps its cursor, so taking it back reads only what
 * changed meanwhile. A sync that is running stops writing by itself: its
 * settings are not the account's any more.
 */
export async function changeOutlookFolders(tx: Engine, account: ConnectorAccount, change: FolderChange, now: Date): Promise<{ dropped: string[]; back: string[] }> {
  const before = currentFolders(account, change.names);
  const leftOut = leftOutFolders(account);
  const dropped = before.filter(id => !change.chosen.includes(id));
  const back = change.chosen.filter(id => leftOut.includes(id));
  const markers = { [BACKFILL_STARTED_KEY]: backfillStreams(account.config, BACKFILL_STARTED_KEY), [BACKFILL_DONE_KEY]: backfillStreams(account.config, BACKFILL_DONE_KEY) };

  if (chosenFolders(account) === null) {
    for (const [name, id] of change.names) {
      const [from, to] = [outlookMailStream(name), outlookMailStream(id)];
      for (const [a, b] of [[from, to], [olderStream(from), olderStream(to)]] as const) {
        await tx.query(
          `UPDATE connector_cursors c SET stream = $3 WHERE c.account_id = $1 AND c.stream = $2
              AND NOT EXISTS (SELECT 1 FROM connector_cursors x WHERE x.account_id = $1 AND x.stream = $3)`, [account.id, a, b]);
      }
      for (const m of Object.values(markers)) if (m[from] !== undefined) {
        m[to] ??= m[from]!;
        delete m[from];
      }
    }
  }
  // A first listing nobody continues is not one the account is still in (notifications/health.ts).
  for (const id of dropped) if (markers[BACKFILL_DONE_KEY]![outlookMailStream(id)] === undefined) delete markers[BACKFILL_STARTED_KEY]![outlookMailStream(id)];

  const check = parseFolderCheck(await readCursor(tx, account.id, OUTLOOK_CHECK_STREAM));
  const recheck = back.length > 0 || (change.remove && dropped.length > 0);
  await writeCursor(tx, account.id, OUTLOOK_CHECK_STREAM, JSON.stringify(recheck ? restartCheck(check, { back: back.map(outlookFolderRef) }) : check), now);
  await setAccountConfig(tx, account.id, {
    [MAIL_FOLDER_IDS]: [...change.chosen],
    [MAIL_LEFT_OUT_IDS]: [...leftOut.filter(id => !back.includes(id)), ...(change.remove ? dropped : [])],
    [MAIL_KEPT_IDS]: [...keptFolders(account).filter(id => !change.chosen.includes(id)), ...(change.remove ? [] : dropped)],
    ...markers,
  });
  return { dropped, back };
}
