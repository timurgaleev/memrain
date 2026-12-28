/**
 * The Outlook mail adapter (Microsoft Graph): one stream per synced folder,
 * each a chain of delta rounds, and one page per conversation.
 *
 *   - Folders are the ones someone chose, by id (mail-folders.ts), else Inbox
 *     and Sent Items by their well-known names (`config.folders` may add
 *     Archive). Only they are read. A stored message filed to any other folder
 *     stays in its conversation; one in Junk, Deleted Items, Drafts, Outbox, a
 *     folder left out, or a folder below one of these is dropped from it. When
 *     such a folder's place cannot be read, the conversation is held as it is
 *     (`folder_unread`) and read again by its id later.
 *   - A folder's first round is a messages delta filtered to the history window
 *     (`receivedDateTime ge`, the only filter delta takes; `config.history_days`,
 *     default 90, never past mail retention), selecting only what grouping
 *     needs. Graph pages it with `@odata.nextLink`; each link is the stream's
 *     checkpoint, so a round cut short resumes where it stopped. The last page
 *     hands over an `@odata.deltaLink`, and every later run starts from it.
 *     (learn.microsoft.com/graph/delta-query-messages)
 *   - A filtered delta returns at most 5,000 messages (same page), so a
 *     folder with more inside the window would come back short. Once the
 *     first round ends, one backfill pass lists the folder's messages over
 *     the same floor (the plain list has no such cap; conversation ids only,
 *     1,000 a page) and reads each conversation not stored yet. The delta
 *     link waits until the backfill is through.
 *   - A changed message names its conversation; the conversation is read whole
 *     (`$filter=conversationId eq …`, bodies as text, attachments expanded to
 *     name, type and size only) and rendered by the same MailThread renderer as
 *     Gmail. A delta entry that names no conversation (a property flip Graph
 *     reports on its own) reads nothing: it cannot change a page.
 *   - An `@removed` entry names a message that left the folder, deleted or
 *     moved. Ids are immutable (`Prefer: IdType="ImmutableId"` on every
 *     request), so a moved message is looked up to find its conversation,
 *     which is read again: rendered without it when it is gone, or, when
 *     nothing of the conversation is left, handed to the engine: as deleted
 *     when its stored messages are found in Deleted Items or Junk, as left out
 *     when they lie in a folder left out with "remove", as missing when none
 *     of them is found at all. The engine deletes the page (a recoverable soft
 *     delete), a missing one, or one of more deleted ones than the mass-delete
 *     guard lets through, only after proveGone.
 *     A purged message Graph can no longer look up (404) is found in
 *     the account's stored items instead: an item's version carries a short
 *     hash of every message id it rendered, so the conversation that held the
 *     message is read again all the same. It also carries one of every folder
 *     those messages lie in, for a later choice of folders.
 *   - A delta token Graph no longer holds (410, syncStateNotFound) starts a
 *     new first round over the window; unchanged conversations rewrite
 *     nothing. A deletion during that gap is never reported, so the stored
 *     conversations of the folder that round did not name are asked about by
 *     their ids (`relist`, proveGone).
 *   - A round can take several runs: the first one, one that starts over, or
 *     one with many changes. Each run then first lists the messages received
 *     since the last one, newest first (`live`, livePage), and reads their
 *     conversations, so new mail does not wait for the round to end. It is
 *     only read early: the round reports it too, with what was moved, changed
 *     or deleted meanwhile.
 *   - After a folder was left out or taken back, or a chosen one deleted in
 *     Outlook, a first stream (outlook_mail_check) reads the stored
 *     conversations this can change again before any folder is read.
 *
 * The floor of a folder's first sync (`config.history_from`, else
 * `config.history_days`) is kept in the cursor and never moves; a round that
 * starts over starts there. A longer history chosen later is loaded beside
 * the live rounds (older.ts): the folder's messages of those days, newest
 * first, from the plain list, and each conversation they name read whole
 * unless it is stored with those messages already. From then on every read of
 * a conversation keeps its messages back to the chosen start, so new mail on
 * an old conversation does not drop its older text. Nothing before that, or
 * before the first sync's floor when no history was chosen, is ever stored.
 *
 * The proof of a deletion that waits asks for the conversation's messages in
 * the whole mailbox. All in Deleted Items or below it: gone. None at all: gone
 * while the newest stored message is younger than ARCHIVE_AFTER_DAYS; an older
 * one may lie in the online archive, a mailbox Graph does not read. One
 * anywhere else: still there. A conversation that is only in a folder someone
 * left out is the person's to decide.
 *
 * Size: a conversation response past OUTLOOK_MAIL_MAX_CONVERSATION_BYTES (or
 * more than MAX_CONVERSATION_PAGES pages of messages) is not read into memory;
 * the conversation becomes a failed item held at once with the reason
 * `too_large`, never treated as gone.
 *
 * Throttling: Outlook allows 10,000 requests per 10 minutes and four
 * concurrent requests per app and mailbox (learn.microsoft.com/graph/
 * throttling-limits); one run reads serially, paced by the client, and a 429
 * or 503 is waited out per its Retry-After or stops the run with its cursor
 * kept.
 *
 * Every header and body is outside text written by whoever sent the mail.
 */
import { createHash } from "node:crypto";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderMailThread } from "../render.ts";
import { applyNoneTier, hasStoredPage, knownPersonAddresses, mailTiersSetting, privateSendersFromEnv } from "../mail-tiers.ts";
import { accountCursors, firstFloor, historyLow, keepEdge, olderStream, parseOlderCursor, type OlderItems, type OlderPageContext, type OlderPageResult } from "../older.ts";
import { accountKeepDays, retentionDays } from "../retention.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { LONG_HISTORY, MAX_LINK_CHARS, ownAddresses, refScope, shortHash, type ConnectorContext, type MailAttachment, type MailMessage, type MailThread, type Person } from "../model.ts";
import type { Engine } from "../../engine/interface.ts";
import type { AdapterContext, ProviderService } from "../providers.ts";
import { getItem, livePages, RETENTION_STATES } from "../sync-store.ts";
import type { ItemLinksPage, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import { GMAIL_MIME_LIMITS, isAutoSubmitted } from "../google/gmail-mime.ts";
import { graphGet, graphLinkPath, isGraphPath, isSyncStateLost, preferHeader } from "./graph-client.ts";
import {
  chosenFolders, conversationsToCheck, FolderReader, FolderReadStopped, folderOfStream, keptFolders, leftOutFolders, OUTLOOK_CHECK_STREAM, outlookFolderRef, outlookFolders,
  outlookMailStream, parseFolderCheck, restartCheck, type FolderPlace,
} from "./mail-folders.ts";

export { OUTLOOK_CHECK_STREAM, outlookFolders, outlookMailStream } from "./mail-folders.ts";

/** The account service this adapter syncs. */
export const OUTLOOK_MAIL_SERVICE = "outlook_mail";
/** What the service asks for: read-only mail, into a mailbox source. */
export const outlookMailService: ProviderService = { scopes: ["Mail.Read"], sourceKinds: ["mailbox"], history: { kind: "mail", defaultDays: 90, choices: LONG_HISTORY } };

const SENT_FOLDER = "sentitems";
const DELETED_FOLDER = "deleteditems";
/** Older mail may have been moved to the online archive by the organization's rules, so finding none of it says nothing. */
const ARCHIVE_AFTER_DAYS = 365;

const DAY_MS = 86_400_000;
export const DEFAULT_OUTLOOK_HISTORY_DAYS = 90;
const MAX_HISTORY_DAYS = 3650;
/** Messages per delta page and conversations per engine batch, at most. */
export const OUTLOOK_BATCH = 50;
const DEFAULT_MAX_ITEMS_PER_RUN = 500;
/** A conversation response larger than this is not read; the conversation is held instead. */
export const OUTLOOK_MAIL_MAX_CONVERSATION_BYTES = 10 * 1024 * 1024;
const CONVERSATION_PAGE_SIZE = 50;
const MAX_CONVERSATION_PAGES = 10;
const MAX_DELTA_ENTRIES = 1000;
const MAX_PENDING = 2000;
const MAX_ID_CHARS = 500;
const MAX_HEADERS = 200;
const MAX_HEADER_CHARS = 2000;
const MAX_CATEGORIES = 25;
const MAX_REPLY_TO = 10;
const MAX_RECIPIENTS = 100;
const API = "/v1.0/me";

const DELTA_SELECT = "conversationId,receivedDateTime,parentFolderId";
/** Messages per backfill listing page: conversation ids only, so Graph's largest page. */
const BACKFILL_PAGE = 1000;
/** How far before a read of the new mail the next one starts, for mail Graph lists late. */
const LIVE_MARGIN_MS = 5 * 60_000;
/** Messages per page of the listing that fills in links. */
const LINKS_PAGE = 200;
const MESSAGE_SELECT = [
  "conversationId", "parentFolderId", "receivedDateTime", "sentDateTime", "isDraft", "subject", "from", "sender",
  "toRecipients", "ccRecipients", "replyTo", "body", "internetMessageId", "internetMessageHeaders", "categories", "changeKey", "flag", "webLink",
].join(",");
const ATTACHMENT_EXPAND = "attachments($select=name,contentType,size,isInline)";

/** Graph's meeting message types as the iCalendar METHOD the loop detector reads. */
const MEETING_METHOD: Readonly<Record<string, string>> = {
  "#microsoft.graph.eventMessageRequest": "REQUEST",
  "#microsoft.graph.eventMessageResponse": "REPLY",
  // The base type carries cancellations; requests and responses have their own.
  "#microsoft.graph.eventMessage": "CANCEL",
};

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, max = MAX_ID_CHARS): string | null {
  return typeof v === "string" && v !== "" && v.length <= max ? v : null;
}

/** Conversations a delta page touched that are still to read, and where the round goes after them. */
export interface OutlookMailPending {
  conversations: string[];
  /** Messages that left the folder; each is looked up for its conversation. */
  removed: string[];
  link: string;
  linkKind: "next" | "delta";
}

export interface OutlookMailCursor {
  v: 1;
  /** The first sync's window floor (ms); it never moves. */
  floorMs: number;
  /** Where the next request goes: a nextLink inside a round, the deltaLink between rounds, null before the first. */
  link: string | null;
  linkKind: "next" | "delta" | null;
  pending: OutlookMailPending | null;
  /** The round in progress is the first over the window (its delta was filtered, so capped). */
  firstRound?: true;
  /** The next page of the backfill listing that follows a first round. */
  backfill?: string;
  /** The round starts over because Graph lost its state: since when, and from how far back it lists. Ends with the round, in a reconcile. */
  relist?: { sinceMs: number; lowMs: number };
  /** The latest start the first listing was read from (ms), once that moved past `floorMs`: a shorter history chosen meanwhile, or a listing over several runs. */
  readFrom?: number;
  /** Inside a round: the mail received before this (ms) was read already. */
  live?: number;
}

/** Whether the folder's window is still being listed. */
const listing = (st: OutlookMailCursor): boolean => st.link === null || st.firstRound === true || st.backfill !== undefined;
/** Whether a round is part-way through. */
const midRound = (st: OutlookMailCursor): boolean => listing(st) || st.linkKind !== "delta" || st.pending !== null;

function linkField(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  return graphLinkPath(`https://graph.microsoft.com${v}`) === v ? v : undefined;
}

function idList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_PENDING) return null;
  const out = v.map(x => str(x));
  return out.every((x): x is string => x !== null) ? out : null;
}

/** The stored cursor; null for none, or for one this version cannot read. */
export function parseOutlookMailCursor(cursor: string | null): OutlookMailCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1) return null;
  const floorMs = raw.floorMs;
  if (typeof floorMs !== "number" || !Number.isSafeInteger(floorMs) || floorMs < 0) return null;
  const link = linkField(raw.link);
  const linkKind = raw.linkKind;
  if (link === undefined || !(linkKind === null || linkKind === "next" || linkKind === "delta") || (link === null) !== (linkKind === null)) return null;
  if (raw.firstRound !== undefined && raw.firstRound !== true) return null;
  const backfill = raw.backfill === undefined ? undefined : linkField(raw.backfill);
  if (backfill === null) return null;
  if (raw.backfill !== undefined && backfill === undefined) return null;
  const readFrom = raw.readFrom;
  if (readFrom !== undefined && (typeof readFrom !== "number" || !Number.isSafeInteger(readFrom) || readFrom < 0)) return null;
  let pending: OutlookMailPending | null = null;
  if (raw.pending !== null && raw.pending !== undefined) {
    const p = raw.pending;
    if (!isRecord(p)) return null;
    const conversations = idList(p.conversations);
    const removed = idList(p.removed);
    const plink = linkField(p.link);
    if (conversations === null || removed === null || typeof plink !== "string" || (p.linkKind !== "next" && p.linkKind !== "delta")) return null;
    pending = { conversations, removed, link: plink, linkKind: p.linkKind };
  }
  const relist = isRecord(raw.relist) && Number.isSafeInteger(raw.relist.sinceMs) && Number.isSafeInteger(raw.relist.lowMs)
    ? { sinceMs: raw.relist.sinceMs as number, lowMs: raw.relist.lowMs as number } : undefined;
  return { v: 1, floorMs, link, linkKind, pending, ...(relist === undefined ? {} : { relist }), ...(raw.firstRound === true ? { firstRound: true as const } : {}), ...(backfill !== undefined ? { backfill } : {}), ...(readFrom === undefined ? {} : { readFrom }), ...(Number.isSafeInteger(raw.live) ? { live: raw.live as number } : {}) };
}

function person(v: unknown): Person | null {
  const e = isRecord(v) && isRecord(v.emailAddress) ? v.emailAddress : null;
  if (e === null) return null;
  const rawAddress = typeof e.address === "string" ? e.address.trim().toLowerCase() : "";
  const email = rawAddress.includes("@") && !/\s/.test(rawAddress) ? rawAddress : null;
  const rawName = typeof e.name === "string" ? e.name.trim() : "";
  // Graph repeats the address as the name when there is none; Gmail reads that as no name.
  const name = rawName === "" || rawName.toLowerCase() === rawAddress ? null : rawName;
  if (email === null && rawAddress.includes("@")) return { name, email, unread: rawAddress };
  if (name === null && email === null) return null;
  return { name, email };
}

function people(v: unknown, max = MAX_RECIPIENTS): Person[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, max).map(person).filter((p): p is Person => p !== null);
}

/** The internet headers, lowercased name to first value, bounded. */
function headerMap(v: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(v)) return out;
  for (const h of v.slice(0, MAX_HEADERS)) {
    if (!isRecord(h) || typeof h.name !== "string" || typeof h.value !== "string") continue;
    const name = h.name.trim().toLowerCase();
    if (!out.has(name)) out.set(name, h.value.slice(0, MAX_HEADER_CHARS));
  }
  return out;
}

function attachments(v: unknown): MailAttachment[] {
  if (!Array.isArray(v)) return [];
  const out: MailAttachment[] = [];
  for (const a of v) {
    // An inline image is part of the body's layout, not something attached.
    if (!isRecord(a) || a.isInline === true) continue;
    const name = typeof a.name === "string" && a.name.trim() !== "" ? a.name.slice(0, 300) : "(unnamed)";
    const mime = (typeof a.contentType === "string" && a.contentType !== "" ? a.contentType : "application/octet-stream").split(";")[0]!.trim().toLowerCase().slice(0, 120);
    const size = typeof a.size === "number" && Number.isSafeInteger(a.size) && a.size >= 0 ? a.size : 0;
    out.push({ name, mime, size });
    if (out.length >= GMAIL_MIME_LIMITS.attachments) break;
  }
  return out;
}

function receivedMs(m: Json): number | null {
  const at = Date.parse(typeof m.receivedDateTime === "string" ? m.receivedDateTime : typeof m.sentDateTime === "string" ? m.sentDateTime : "");
  return Number.isFinite(at) && at > 0 ? at : null;
}

/** A Graph message as the provider-neutral shape. `sentFolderIds` are the Sent Items folder's ids. */
export function normalizeOutlookMessage(m: Json, sentFolderIds: ReadonlySet<string>): MailMessage {
  const headers = headerMap(m.internetMessageHeaders);
  const body = isRecord(m.body) ? m.body : {};
  const content = typeof body.content === "string" ? body.content : "";
  const isHtml = typeof body.contentType === "string" && body.contentType.toLowerCase() === "html";
  const precedence = (headers.get("precedence") ?? "").trim().toLowerCase();
  const at = receivedMs(m);
  const odataType = typeof m["@odata.type"] === "string" ? m["@odata.type"] : "";
  return {
    id: String(m.id),
    messageIdHeader: str(typeof m.internetMessageId === "string" ? m.internetMessageId.trim() : null, 1000),
    subject: typeof m.subject === "string" ? m.subject : "",
    from: person(m.from) ?? person(m.sender) ?? { name: null, email: null },
    to: people(m.toRecipients),
    cc: people(m.ccRecipients),
    date: new Date(at ?? 0).toISOString(),
    bodyText: isHtml ? null : content,
    bodyHtml: isHtml ? content : null,
    attachments: attachments(m.attachments),
    listUnsubscribe: headers.has("list-unsubscribe"),
    categories: Array.isArray(m.categories)
      ? m.categories.slice(0, MAX_CATEGORIES).filter((c): c is string => typeof c === "string" && c !== "").map(c => c.toLowerCase().slice(0, 100))
      : [],
    autoSubmitted: isAutoSubmitted(headers.get("auto-submitted") ?? ""),
    precedence: precedence === "" ? null : precedence,
    listId: headers.has("list-id"),
    sent: typeof m.parentFolderId === "string" && sentFolderIds.has(m.parentFolderId),
    flagged: isRecord(m.flag) && m.flag.flagStatus === "flagged",
    replyTo: people(m.replyTo, MAX_REPLY_TO).map(p => p.email).filter((a): a is string => a !== null),
    calendarMethod: MEETING_METHOD[odataType] ?? null,
  };
}

export interface ConversationFolders {
  /** Ids of the synced folders. */
  included: ReadonlySet<string>;
  /** Ids of the messages kept although they lie elsewhere: stored before, and filed since. */
  filed?: ReadonlySet<string>;
  /** Folders left out (outlookFolderRef) whose messages the conversation had: named in its version, so that taking one back finds it. */
  dropped?: readonly string[];
  /** Ids of Sent Items, when it is synced. */
  sent: ReadonlySet<string>;
  /** Where the account's mail starts (ms); older messages are left out. */
  floorMs: number | null;
}

/** A message's mark in its conversation's version: found again once Graph has purged it. */
export function outlookMessageRef(id: string): string {
  return shortHash(`outlook-message:${id}`);
}

/**
 * The conversation as the brain keeps it: drafts and messages outside the
 * synced folders dropped, but for the filed ones. Null when nothing is left.
 * The version moves when a kept message is added, removed or changed, and
 * names every kept message (outlookMessageRef) and the folders they lie in
 * (outlookFolderRef): `digest:messages:folders`, and `:dropped` when a folder
 * was left out from under it.
 */
export function normalizeOutlookConversation(conversationId: string, raws: readonly unknown[], folders: ConversationFolders): { thread: MailThread; newestMs: number; version: string } | null {
  const kept = raws.filter((m): m is Json => isRecord(m) && str(m.id) !== null && m.isDraft !== true
    && typeof m.parentFolderId === "string" && (folders.included.has(m.parentFolderId) || folders.filed?.has(String(m.id)) === true)
    && receivedMs(m) !== null && (folders.floorMs === null || receivedMs(m)! >= folders.floorMs));
  if (kept.length === 0) return null;
  kept.sort((a, b) => receivedMs(a)! - receivedMs(b)!);
  const labels = [...new Set(kept.flatMap(m => (Array.isArray(m.categories) ? m.categories.filter((c): c is string => typeof c === "string" && c !== "") : [])))];
  const digest = createHash("sha256")
    .update(kept.map(m => `${String(m.id)}:${typeof m.changeKey === "string" ? m.changeKey : ""}:${String(m.parentFolderId)}`).join("\n"))
    .digest("hex")
    .slice(0, 24);
  const lieIn = [...new Set(kept.map(m => outlookFolderRef(String(m.parentFolderId))))].sort();
  const version = `${digest}:${kept.map(m => outlookMessageRef(String(m.id))).join(".")}:${lieIn.join(".")}${folders.dropped?.length ? `:${folders.dropped.join(".")}` : ""}`;
  return {
    thread: { threadId: conversationId, messages: kept.map(m => normalizeOutlookMessage(m, folders.sent)), labels },
    newestMs: Math.max(...kept.map(m => receivedMs(m)!)),
    version,
  };
}

function configInt(account: SyncAccount, key: string, min: number, max: number): number | null {
  const v = account.config?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

function stopWith(res: ConnectorResponse, what: string): ConnectorResponse {
  return { ...res, class: "challenge", body: null, error: `unexpected ${what} response` };
}

/** A Graph date literal: whole seconds, UTC. */
function graphDate(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function conversationFilter(conversationId: string): string {
  return encodeURIComponent(`conversationId eq '${conversationId.replace(/'/g, "''")}'`);
}

type ConversationOutcome =
  | { kind: "item"; item: SyncItem }
  /** Nothing to keep is left; `found`: its stored messages were seen where that means gone, else none of them was; `leftOut`: in folders the person left out. */
  | { kind: "gone"; found: boolean; messages: Json[]; leftOut: boolean }
  | { kind: "old" }
  | { kind: "stop"; response: ConnectorResponse };

interface ResolvedFolders {
  /** The folders this run reads, by what their stream names (a well-known name or an id): ids. */
  ids: Map<string, string>;
  folders: ConversationFolders;
  reader: FolderReader;
  /** The chosen folders deleted in Outlook (outlookFolderRef, sorted). */
  gone: string[];
  /** The chosen folders whose place cannot be read now: neither read nor taken for deleted. */
  unknown: string[];
}

class Adapter implements SyncAdapter {
  private resolved: ResolvedFolders | null = null;
  /** The mailbox's folders, each asked at most once a run. */
  private places?: FolderReader;
  /** The most one run can store (the engine's `perRun`, narrower while the stream backfills); null when not given. */
  private perRun: number | null = null;
  /** Conversations an older load has read this run: one it could not store as listed is not read again. */
  private readonly olderRead = new Set<string>();
  /** The streams whose new mail this run has read. */
  private readonly liveRead = new Set<string>();
  /** Where that read stands: when it began, the conversations still to read, the listing's next page. Only its end is stored. */
  private livePass: { stream: string; asked: number; queue: string[]; next: string | null } | null = null;
  /** olderFloor as this run found it; a range opened since starts at the chosen history. */
  private loadedFrom: number | null = null;
  /** storedFloor as this run found it; infinite before any first sync. */
  private earliest: number | null = null;

  readonly older: OlderItems = {
    kind: "mail",
    floor: (_stream, cursor) => {
      const st = parseOutlookMailCursor(cursor);
      return st === null || listing(st) ? null : Math.max(st.floorMs, st.readFrom ?? 0);
    },
    page: ctx => this.olderPage(ctx),
  };

  constructor(
    private readonly account: SyncAccount,
    private readonly now: () => number,
    private readonly env: NodeJS.ProcessEnv,
    private readonly engine: Engine | null,
  ) {}

  /** The stored conversations whose last version rendered `messageId` (normally one). */
  private async storedConversationsOf(messageId: string): Promise<string[]> {
    if (this.engine === null) return [];
    const r = await this.engine.query<{ external_id: string }>(
      `SELECT external_id FROM connector_items
        WHERE account_id = $1 AND deleted_upstream_at IS NULL AND external_version IS NOT NULL
          AND strpos(external_version, $2) > 0
        ORDER BY external_id LIMIT 5`,
      [this.account.id, `${outlookMessageRef(messageId)}`],
    );
    return r.rows.map(row => row.external_id);
  }

  streams(): string[] {
    if (!(this.account.services ?? []).includes(OUTLOOK_MAIL_SERVICE)) return [];
    // The check goes first: what a folder taken back holds is there again before the folder is read.
    return [...(chosenFolders(this.account) === null ? [] : [OUTLOOK_CHECK_STREAM]), ...outlookFolders(this.account).map(outlookMailStream)];
  }

  firstListing(cursor: string): boolean {
    const st = parseOutlookMailCursor(cursor);
    return st !== null && listing(st);
  }

  /** Before a run goes on with a round, it reads the new mail. */
  loadsOld(stream: string, cursor: string | null): boolean | undefined {
    const st = stream === OUTLOOK_CHECK_STREAM ? null : parseOutlookMailCursor(cursor);
    if (st === null || !midRound(st)) return undefined;
    if (!this.liveRead.has(stream)) return false;
    return listing(st) ? true : undefined;
  }

  private historyDays(): number {
    return configInt(this.account, "history_days", 1, MAX_HISTORY_DAYS) ?? DEFAULT_OUTLOOK_HISTORY_DAYS;
  }

  /** The start of the history window as of now (ms), or of a longer chosen history: a conversation quiet since before it is not read in. */
  private windowLow(): number {
    const keep = retentionDays("mail", accountKeepDays("mail", this.account.config), this.env);
    const low = this.now() - Math.min(this.historyDays(), keep ?? Number.POSITIVE_INFINITY) * DAY_MS;
    return Math.min(low, this.historyLow() ?? low);
  }

  /** The same for a conversation that is stored: it stays until the keep time ends. */
  private storedLow(): number {
    return Math.min(this.windowLow(), keepEdge(this.account, "mail", this.env, this.now()));
  }

  private historyLow(): number | null {
    return historyLow(this.account, "mail", this.env, this.now());
  }

  /** What a conversation keeps its messages from (ms): the stored floor, or the longer history chosen since, or loaded by now: a shorter choice takes no stored text away. */
  private async renderFloor(floorMs: number): Promise<number> {
    this.loadedFrom ??= await this.olderFloor();
    return Math.min(floorMs, this.historyLow() ?? floorMs, this.loadedFrom);
  }

  /** The earliest start the older loads of the account's folders reached (ms), folders no longer read included: their text is kept. */
  private async olderFloor(): Promise<number> {
    const floors = [Number.POSITIVE_INFINITY];
    for (const [stream, cursor] of await this.cursors()) {
      const st = stream.startsWith(olderStream(outlookMailStream(""))) ? parseOlderCursor(cursor) : null;
      if (st !== null) floors.push(st.low ?? st.covered);
    }
    return Math.min(...floors);
  }

  /** The earliest floor any folder's cursor holds (ms), folders no longer read included; null before any first sync. */
  private async storedFloor(): Promise<number | null> {
    const floors: number[] = [];
    for (const [stream, cursor] of await this.cursors()) {
      const st = folderOfStream(stream) === null ? null : parseOutlookMailCursor(cursor);
      if (st !== null) floors.push(st.floorMs);
    }
    return floors.length === 0 ? null : Math.min(...floors);
  }

  private async cursors(): Promise<Map<string, string>> {
    return this.engine === null ? new Map() : accountCursors(this.engine, this.account.id);
  }

  /** Conversations per batch: never more than one run, or one day under the item cap, may store. */
  private batch(): number {
    const n = Number((this.env.MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN ?? "").trim());
    const daily = this.account.itemCapDaily > 0 ? this.account.itemCapDaily : OUTLOOK_BATCH;
    return Math.min(OUTLOOK_BATCH, daily, Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_ITEMS_PER_RUN, this.perRun ?? OUTLOOK_BATCH);
  }

  private prefer(textBody = false): string {
    return preferHeader({ maxPageSize: textBody ? CONVERSATION_PAGE_SIZE : this.batch(), textBody, immutableIds: true });
  }

  /** Every synced folder's id, once per run; a folder the mailbox lacks (no Archive, a chosen one deleted since) is left out. */
  private async folders(client: ConnectorClient): Promise<ResolvedFolders | ConnectorResponse> {
    if (this.resolved !== null) return this.resolved;
    const reader = this.places ??= new FolderReader(client);
    const ids = new Map<string, string>();
    const gone: string[] = [];
    const unknown: string[] = [];
    let sent: string | null | undefined;
    try {
      if (chosenFolders(this.account) === null) {
        for (const name of outlookFolders(this.account)) {
          const res = await graphGet(client, `${API}/mailFolders/${name}?$select=id`, { prefer: this.prefer() });
          if (res.status === 404) continue;
          if (res.class !== "ok") return res;
          const id = isRecord(res.body) ? str(res.body.id) : null;
          if (id === null) return stopWith(res, "mail folder");
          ids.set(name, id);
        }
        sent = ids.get(SENT_FOLDER);
      } else {
        const wasGone = parseFolderCheck((await this.cursors()).get(OUTLOOK_CHECK_STREAM) ?? null).gone;
        for (const id of outlookFolders(this.account)) {
          const [ref, place] = [outlookFolderRef(id), await reader.chosenPlace(id)];
          if (place === "filed") ids.set(id, id);
          else if (place === "gone" || wasGone.includes(ref)) gone.push(ref);
          else unknown.push(id);
        }
        // Also when Sent Items is not read: what was stored from it is still the account's own.
        sent = await reader.wellKnown(SENT_FOLDER);
      }
    } catch (e) {
      if (e instanceof FolderReadStopped) return e.response;
      throw e;
    }
    this.resolved = { ids, folders: { included: new Set(ids.values()), sent: new Set(sent == null ? [] : [sent]), floorMs: null }, reader, gone: gone.sort(), unknown };
    return this.resolved;
  }

  /**
   * Which of a conversation's messages outside the synced folders it keeps:
   * the ones stored before that were filed since. `dropped` names the folders
   * left out that hold others of them. `unread` when one lies in a folder whose
   * place cannot be read, with the stored version.
   */
  private async filedMessages(conversationId: string, messages: readonly Json[], { folders, reader, gone }: ResolvedFolders): Promise<{ filed: Set<string>; dropped: string[] } | { unread: string | null }> {
    const elsewhere = messages.filter(m => m.isDraft !== true && !folders.included.has(String(m.parentFolderId)));
    const filed = new Set<string>();
    const none = { filed, dropped: [] };
    if (this.engine === null || elsewhere.length === 0) return none;
    const row = await getItem(this.engine, this.account.id, conversationId);
    if (row === null) return none;
    const version = row.external_version?.split(":") ?? [];
    const refs = version[1]?.split(".");
    // A page whose version does not say what it holds may hold any of them.
    if (refs === undefined && row.page_slug === null) return none;
    const leftOut = new Set(leftOutFolders(this.account));
    const kept = new Set(keptFolders(this.account));
    const away = new Set([...gone, ...[...leftOut].map(outlookFolderRef)]);
    const dropped = new Set((version[3] ?? "").split(".").filter(ref => away.has(ref)));
    for (const m of elsewhere) {
      if (refs !== undefined && !refs.includes(outlookMessageRef(String(m.id)))) continue;
      let under: string | null = null;
      let keep = false;
      const decide = (id: string): FolderPlace | null => {
        if (folders.included.has(id)) return "filed";
        if (kept.has(id)) keep = true;
        const out = leftOut.has(id) && !keep;
        if (out || gone.includes(outlookFolderRef(id))) under ??= outlookFolderRef(id);
        return out ? "gone" : null;
      };
      const place = typeof m.parentFolderId === "string" ? await reader.place(m.parentFolderId, decide) : "unknown";
      if (place === "filed") filed.add(String(m.id));
      if (place === "gone" && under !== null) dropped.add(under);
      // A page already deleted is neither brought back for it nor held.
      if (place === "unknown" && row.deleted_upstream_at === null) return { unread: row.external_version };
    }
    return { filed, dropped: [...dropped].sort() };
  }

  /** The stored conversations a changed choice of folders can change, a batch at a time (mail-folders.ts). */
  private async checkPage(client: ConnectorClient, cursor: string | null): Promise<PageResult> {
    const resolved = await this.folders(client);
    if (!("ids" in resolved)) return { ok: false, response: resolved };
    let check = parseFolderCheck(cursor);
    if (check.gone.join() !== resolved.gone.join()) check = restartCheck(check, { back: check.gone.filter(ref => !resolved.gone.includes(ref)), gone: resolved.gone });
    const finished = JSON.stringify({ ...check, after: null, back: [], deleted: false });
    const floor = check.after === null || this.engine === null ? null : await this.storedFloor();
    // Nothing was ever read: nothing is stored.
    if (floor === null) return { ok: true, items: [], checkpoint: finished, done: true };
    const limit = this.batch();
    const ids = await conversationsToCheck(this.engine!, this.account, check, [...resolved.ids.values(), ...resolved.unknown], limit);
    const out = await this.readAll(client, ids, resolved, await this.renderFloor(floor), this.storedLow());
    if ("stop" in out) return { ok: false, response: out.stop };
    const more = ids.length === limit;
    return { ok: true, ...out, checkpoint: more ? JSON.stringify({ ...check, after: ids.at(-1)! }) : finished, done: !more };
  }

  /** The conversations as they are now, and which of them are deleted or not found any more. */
  private async readAll(client: ConnectorClient, ids: readonly string[], resolved: ResolvedFolders, floorMs: number, low = this.windowLow()): Promise<{ items: SyncItem[]; deletions: string[]; leftOut: string[]; missing: string[] } | { stop: ConnectorResponse }> {
    const items: SyncItem[] = [];
    const deletions: string[] = [];
    const leftOut: string[] = [];
    const missing: string[] = [];
    for (const conv of ids) {
      const out = await this.readConversation(client, conv, resolved, floorMs, low);
      if (out.kind === "stop") return { stop: out.response };
      if (out.kind === "gone") (!out.found ? missing : out.leftOut ? leftOut : deletions).push(conv);
      if (out.kind === "item") items.push(out.item);
    }
    return { items, deletions, leftOut, missing };
  }

  /** Where a round over the whole folder starts (ms): the stored floor, or the window's start once that is later, as nothing before it would be read in. */
  private roundFloor(st: OutlookMailCursor): number {
    return Math.max(st.floorMs, this.windowLow());
  }

  private initialPath(folder: string, floorMs: number): string {
    const filter = encodeURIComponent(`receivedDateTime ge ${graphDate(floorMs)}`);
    return `${API}/mailFolders/${encodeURIComponent(folder)}/messages/delta?$select=${DELTA_SELECT}&$filter=${filter}`;
  }

  private backfillPath(folder: string, floorMs: number): string {
    const filter = encodeURIComponent(`receivedDateTime ge ${graphDate(floorMs)}`);
    return `${API}/mailFolders/${encodeURIComponent(folder)}/messages?$select=id,conversationId&$filter=${filter}&$top=${BACKFILL_PAGE}`;
  }

  /** The conversations a listing of messages names, each with the messages listed, and its next page. */
  private listedConversations(res: ConnectorResponse): { listed: Map<string, { ids: string[] }>; next: string | null } | PageResult {
    if (!isRecord(res.body) || !Array.isArray(res.body.value) || res.body.value.length > BACKFILL_PAGE) return invalid(res, "messages list");
    const rawNext = res.body["@odata.nextLink"];
    const next = rawNext === undefined ? null : graphLinkPath(rawNext);
    if (rawNext !== undefined && next === null) return invalid(res, "messages list next link");
    const listed = new Map<string, { ids: string[] }>();
    for (const m of res.body.value as unknown[]) {
      const [id, conv] = isRecord(m) ? [str(m.id), str(m.conversationId)] : [null, null];
      if (conv === null) continue;
      if (!listed.has(conv)) listed.set(conv, { ids: [] });
      if (id !== null) listed.get(conv)!.ids.push(id);
    }
    return { listed, next };
  }

  /** One page of the backfill listing: queue the conversations it names that are not stored with every message listed. */
  private async backfillPage(client: ConnectorClient, st: OutlookMailCursor & { backfill: string }, resolved: ResolvedFolders, floorMs: number): Promise<PageResult> {
    const res = await graphGet(client, st.backfill, { prefer: preferHeader({ immutableIds: true }) });
    if (res.class !== "ok") return { ok: false, response: res };
    const page = this.listedConversations(res);
    if ("ok" in page) return page;
    const { listed, next } = page;
    const done = await this.allStored(listed);
    const { backfill: _done, ...rest } = st;
    const after: OutlookMailCursor = next === null ? rest : { ...rest, backfill: next };
    const pending: OutlookMailPending = { conversations: [...listed.keys()].filter(conv => !done.has(conv)), removed: [], link: st.link!, linkKind: st.linkKind! };
    const drained = await this.drain(client, after, pending, resolved, floorMs);
    // Listed and not read again: there all the same, which only a round that starts over asks.
    return drained.ok && st.relist !== undefined ? { ...drained, seen: [...done] } : drained;
  }

  async page(ctx: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const res = await this.nextPage(ctx);
    const st = res.ok && res.done ? parseOutlookMailCursor(res.checkpoint) : null;
    const id = this.resolved?.ids.get(folderOfStream(ctx.stream) ?? "");
    if (!res.ok || st === null || id === undefined) return res;
    const { relist, live: _live, ...rest } = st;
    if (relist === undefined) return { ...res, checkpoint: JSON.stringify(rest) };
    return {
      ...res, checkpoint: JSON.stringify(rest),
      reconcile: {
        prefix: "", within: { connector: OUTLOOK_MAIL_SERVICE, versionPart: outlookFolderRef(id) },
        unseenSince: new Date(relist.sinceMs).toISOString(), activeSince: new Date(relist.lowMs).toISOString(),
      },
    };
  }

  private async nextPage({ client, stream, cursor, page, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    this.perRun = budget?.perRun ?? null;
    if (stream === OUTLOOK_CHECK_STREAM) return this.checkPage(client, cursor);
    const folder = folderOfStream(stream);
    if (folder === null || !outlookFolders(this.account).includes(folder)) throw new Error(`outlook mail adapter has no stream ${stream}`);
    const resolved = await this.folders(client);
    if (!("ids" in resolved)) return { ok: false, response: resolved };
    // Reported, and of this stream alone: the other folders go on.
    if (resolved.unknown.includes(folder)) {
      return { ok: false, response: { class: "challenge", status: 0, body: null, next: null, error: "the place of a chosen mail folder could not be read; its mail waits" } };
    }
    if (!resolved.ids.has(folder)) return { ok: true, items: [], checkpoint: null, done: true };

    const stored = parseOutlookMailCursor(cursor);
    const kept: OutlookMailCursor = stored ?? { v: 1, floorMs: firstFloor(this.account, "mail", this.historyDays(), this.env, this.now()), link: null, linkKind: null, pending: null, live: this.now() - LIVE_MARGIN_MS };
    // The window also moves on with the clock: a listing over several runs leaves out what it passed.
    const low = this.windowLow();
    const st = listing(kept) && low > (kept.readFrom ?? kept.floorMs) ? { ...kept, readFrom: low } : kept;
    // A folder added later starts later than the others: a conversation they share keeps its older messages.
    this.earliest ??= await this.storedFloor() ?? Number.POSITIVE_INFINITY;
    const floorMs = await this.renderFloor(Math.min(st.floorMs, this.earliest));
    if (stored !== null && midRound(st) && !this.liveRead.has(stream)) return this.livePage(client, stream, st, resolved, floorMs);
    this.liveRead.add(stream);
    if (st.pending !== null) return this.drain(client, st, st.pending, resolved, floorMs);
    if (st.backfill !== undefined && st.link !== null) return this.backfillPage(client, { ...st, backfill: st.backfill }, resolved, floorMs);
    // One delta round per run: the round that just ended is not asked again.
    if (st.linkKind === "delta" && page > 0) return { ok: true, items: [], checkpoint: JSON.stringify(st), done: true };

    const res = await graphGet(client, st.link ?? this.initialPath(folder, this.roundFloor(st)), { prefer: this.prefer() });
    if (isSyncStateLost(res)) {
      // Graph dropped the round's state: a new first round over the window.
      if (st.link === null) return { ok: false, response: res };
      this.liveRead.delete(stream);
      return { ok: true, items: [], checkpoint: JSON.stringify({ ...st, link: null, linkKind: null, pending: null, relist: { sinceMs: this.now(), lowMs: this.roundFloor(st) } }), done: false };
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value) || res.body.value.length > MAX_DELTA_ENTRIES) return invalid(res, "messages delta");
    const next = graphLinkPath(res.body["@odata.nextLink"]);
    const delta = graphLinkPath(res.body["@odata.deltaLink"]);
    if ((next === null) === (delta === null)) return invalid(res, "messages delta (no single next or delta link)");

    const conversations = new Set<string>();
    const removed = new Set<string>();
    for (const entry of res.body.value) {
      if (!isRecord(entry)) continue;
      const id = str(entry.id);
      if (entry["@removed"] !== undefined) {
        if (id !== null) removed.add(id);
        continue;
      }
      const conv = str(entry.conversationId);
      if (conv !== null) conversations.add(conv);
    }
    const pending: OutlookMailPending = { conversations: [...conversations], removed: [...removed], link: (next ?? delta)!, linkKind: next !== null ? "next" : "delta" };
    // A round that starts over the window is a first round; its end hands over to the backfill.
    const { firstRound: _first, backfill: _old, ...base } = st;
    const first = st.link === null || st.firstRound === true;
    const round: OutlookMailCursor = !first ? base : next !== null ? { ...base, firstRound: true } : { ...base, backfill: this.backfillPath(folder, this.roundFloor(st)) };
    return this.drain(client, round, pending, resolved, floorMs);
  }

  /** The conversations of the mail received since the last run, newest first, a batch at a time. */
  private async livePage(client: ConnectorClient, stream: string, st: OutlookMailCursor, resolved: ResolvedFolders, floorMs: number): Promise<PageResult> {
    // A round whose start did not note it: a day back.
    const from = Math.max(st.live ?? this.now() - DAY_MS, this.roundFloor(st));
    if (this.livePass?.stream !== stream) {
      const filter = encodeURIComponent(`receivedDateTime ge ${graphDate(from)}`);
      const folder = encodeURIComponent(folderOfStream(stream)!);
      this.livePass = {
        stream, asked: this.now() - LIVE_MARGIN_MS, queue: [],
        next: `${API}/mailFolders/${folder}/messages?$select=id,conversationId&$filter=${filter}&$orderby=${encodeURIComponent("receivedDateTime desc")}&$top=${BACKFILL_PAGE}`,
      };
    }
    const pass = this.livePass;
    if (pass.queue.length === 0 && pass.next !== null) {
      const res = await graphGet(client, pass.next, { prefer: preferHeader({ immutableIds: true }) });
      if (res.status === 400 || res.status === 410 || res.class === "forbidden") {
        // The round reports the new mail anyway, so it goes on.
        this.liveRead.add(stream);
        return { ok: true, items: [], checkpoint: null, done: false };
      }
      if (res.class !== "ok") return { ok: false, response: res };
      const page = this.listedConversations(res);
      if ("ok" in page) return page;
      const known = await this.allStored(page.listed);
      pass.queue = [...page.listed.keys()].filter(conv => !known.has(conv));
      pass.next = page.next;
    }
    const read = await this.readAll(client, pass.queue.splice(0, this.batch()), resolved, floorMs);
    if ("stop" in read) return { ok: false, response: read.stop };
    // A conversation gone meanwhile is the round's to report.
    if (pass.queue.length > 0 || pass.next !== null) return { ok: true, items: read.items, checkpoint: null, done: false };
    this.liveRead.add(stream);
    return { ok: true, items: read.items, checkpoint: JSON.stringify({ ...st, live: pass.asked }), done: false };
  }

  /** Look the removed messages up, then read up to one batch of conversations. */
  private async drain(client: ConnectorClient, st: OutlookMailCursor, start: OutlookMailPending, resolved: ResolvedFolders, floorMs: number): Promise<PageResult> {
    const queue = [...start.conversations];
    for (const id of start.removed) {
      const res = await graphGet(client, `${API}/messages/${encodeURIComponent(id)}?$select=conversationId`, { prefer: this.prefer() });
      if (res.status === 404) {
        // Purged: Graph no longer names its conversation, the stored items still do.
        for (const conv of await this.storedConversationsOf(id)) if (!queue.includes(conv)) queue.unshift(conv);
        continue;
      }
      if (res.class !== "ok") return { ok: false, response: res };
      const conv = isRecord(res.body) ? str(res.body.conversationId) : null;
      if (conv !== null && !queue.includes(conv)) queue.unshift(conv);
    }
    const take = queue.slice(0, this.batch());
    const rest = queue.slice(take.length);
    const read = await this.readAll(client, take, resolved, floorMs);
    if ("stop" in read) return { ok: false, response: read.stop };
    if (rest.length > 0) {
      const pending: OutlookMailPending = { ...start, conversations: rest, removed: [] };
      return { ok: true, ...read, checkpoint: JSON.stringify({ ...st, pending }), done: false };
    }
    const after: OutlookMailCursor = { ...st, link: start.link, linkKind: start.linkKind, pending: null };
    return { ok: true, ...read, checkpoint: JSON.stringify(after), done: start.linkKind === "delta" && after.backfill === undefined };
  }

  /**
   * Of the listed messages by conversation, the conversations a listing
   * need not read: stored with all of them and their page still there, left
   * out by the mail tiers, or held (a hold is retried by itself).
   */
  private async allStored(listed: ReadonlyMap<string, { ids: string[] }>): Promise<Set<string>> {
    if (this.engine === null) return new Set(this.olderRead);
    const r = await this.engine.query<{ external_id: string; external_version: string | null; page_slug: string | null; held: boolean }>(
      // A stored item's last_error is only ever that its links are not done yet.
      `SELECT external_id, external_version, page_slug, (held_reason IS NOT NULL AND held_reason <> ALL($3::text[])) AS held
         FROM connector_items
        WHERE account_id = $1 AND external_id = ANY($2::text[]) AND deleted_upstream_at IS NULL
          AND ((held_reason IS NOT NULL AND held_reason <> ALL($3::text[]))
            OR (fail_count = 0 AND (page_slug IS NULL OR last_error IS NULL)))`,
      [this.account.id, [...listed.keys()], [...RETENTION_STATES]],
    );
    const live = await livePages(this.engine, r.rows.map(row => row.page_slug).filter((slug): slug is string => slug !== null));
    const done = r.rows.filter(row => row.held || ((row.page_slug === null || live.has(row.page_slug))
      && listed.get(row.external_id)!.ids.every(id => row.external_version?.includes(outlookMessageRef(id)) === true)));
    return new Set([...this.olderRead, ...done.map(row => row.external_id)]);
  }

  /**
   * The folder's conversations with a message in [from, to), newest first.
   * `pos` is the time (ms) the walk has come down to: a listing page names far
   * more conversations than one budget holds, so the next page lists again
   * from the first one not read, and what is stored by then is passed over.
   */
  private async olderPage({ client, stream, from, to, pos, budget }: OlderPageContext): Promise<OlderPageResult> {
    this.perRun = budget.perRun;
    const folder = folderOfStream(stream)!;
    const resolved = await this.folders(client);
    if (!("ids" in resolved)) return { ok: false, response: resolved };
    // A chosen folder that is deleted or cannot be placed may be there again tomorrow; a well-known one the mailbox lacks has nothing.
    if (!resolved.ids.has(folder)) return chosenFolders(this.account) === null ? { ok: true, items: [], pos: null } : { ok: true, items: [], pos, skip: true };
    // Days that passed out of the keep time since the range was opened are not read in only to be deleted.
    const low = Math.max(from, this.historyLow() ?? from);
    const at = /^\d{1,15}$/.test(pos ?? "") ? Number(pos) : Number.NaN;
    const upper = at > low && at <= to ? at : to;
    if (upper <= low) return { ok: true, items: [], pos: null };
    // Graph takes whole seconds only: the second `upper` falls in is listed too.
    const filter = encodeURIComponent(`receivedDateTime ge ${graphDate(low)} and receivedDateTime lt ${graphDate(upper + 999)}`);
    const path = `${API}/mailFolders/${encodeURIComponent(folder)}/messages?$select=conversationId,receivedDateTime&$filter=${filter}&$orderby=${encodeURIComponent("receivedDateTime desc")}&$top=${BACKFILL_PAGE}`;
    const res = await graphGet(client, path, { prefer: preferHeader({ immutableIds: true }) });
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value) || res.body.value.length > BACKFILL_PAGE) return { ok: false, response: stopWith(res, "messages list") };
    const listed = new Map<string, { newest: number; ids: string[] }>();
    let last = upper;
    for (const m of res.body.value as unknown[]) {
      const row = isRecord(m) ? { id: str(m.id), conv: str(m.conversationId), at: receivedMs(m) } : null;
      if (row === null || row.id === null || row.conv === null || row.at === null) continue;
      last = Math.min(last, row.at);
      const known = listed.get(row.conv);
      if (known === undefined) listed.set(row.conv, { newest: row.at, ids: [row.id] });
      else known.ids.push(row.id);
    }
    const done = await this.allStored(listed);
    const open = [...listed].filter(([conv]) => !done.has(conv)).sort(([, a], [, b]) => b.newest - a.newest);
    const take = open.slice(0, Math.max(1, Math.min(this.batch(), budget.remaining)));
    const floorMs = await this.renderFloor(await this.storedFloor() ?? low);
    const items: SyncItem[] = [];
    for (const [conv] of take) {
      const out = await this.readConversation(client, conv, resolved, floorMs);
      if (out.kind === "stop") return { ok: false, response: out.response };
      this.olderRead.add(conv);
      // A conversation gone meanwhile is the live rounds' to report.
      if (out.kind === "item") items.push(out.item);
    }
    const second = (ms: number): string => String((Math.floor(ms / 1000) + 1) * 1000);
    if (open.length > take.length) return { ok: true, items, pos: second(open[take.length]![1].newest) };
    if (res.body["@odata.nextLink"] === undefined) return { ok: true, items, pos: null };
    // shortcut: past 1,000 messages of one second the rest of that second is skipped; follow the next link if a mailbox ever has that.
    return { ok: true, items, pos: String(Math.min(Number(second(last)), upper - 1000)) };
  }

  /** One held conversation by its id, kept from the earliest floor its folders' cursors hold. */
  async refetch({ client, externalId }: RefetchContext): Promise<RefetchResult | null> {
    const floor = await this.storedFloor();
    if (floor === null) return null;
    const resolved = await this.folders(client);
    if (!("ids" in resolved)) return { kind: "failed", response: resolved };
    const stored = this.engine !== null && await hasStoredPage(this.engine, this.account.id, externalId);
    const out = await this.readConversation(client, externalId, resolved, await this.renderFloor(floor), stored ? this.storedLow() : this.windowLow());
    if (out.kind === "item") return { kind: "item", item: out.item };
    if (out.kind === "stop") return { kind: "failed", response: out.response };
    if (out.kind === "old") return { kind: "released" };
    // Messages the page never held may be all that is left: whether they keep it is asked as in the proof.
    if (out.messages.length === 0) return { kind: "missing" };
    try {
      // What the proof calls alive (mail in Junk) must not come back from here as deleted: the two would answer each other for ever.
      const place = await this.whereabouts(client, out.messages);
      return place === "elsewhere" ? { kind: "released" } : { kind: "deleted", leftOut: place === "left_out" };
    } catch (e) {
      if (e instanceof FolderReadStopped) return { kind: "failed", response: e.response };
      throw e;
    }
  }

  /**
   * Where the messages of a conversation lie: `elsewhere` once one is outside
   * Deleted Items, `left_out` when no such one is but in folders someone left
   * out, `unknown` when a folder's place cannot be read.
   */
  private async whereabouts(client: ConnectorClient, messages: readonly Json[]): Promise<"deleted" | "left_out" | "elsewhere" | "unknown"> {
    const places = this.places ??= new FolderReader(client);
    const deletedItems = await places.wellKnown(DELETED_FOLDER);
    if (deletedItems === null) return "unknown";
    const leftOut = leftOutFolders(this.account);
    const read = new Set([...chosenFolders(this.account) ?? [], ...keptFolders(this.account)]);
    let all: "deleted" | "left_out" | "unknown" = "deleted";
    for (const folder of new Set(messages.map(m => m.parentFolderId))) {
      let deleted = false;
      let readHere = false;
      let out = false;
      const place = typeof folder !== "string" ? "unknown" : await places.place(folder, (id) => {
        deleted = id === deletedItems;
        readHere ||= read.has(id);
        out ||= !readHere && leftOut.includes(id);
        return deleted ? "gone" : null;
      });
      if (deleted) continue;
      if (place === "unknown") all = "unknown";
      else if (!out) return "elsewhere";
      else if (all === "deleted") all = "left_out";
    }
    return all;
  }

  async proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    return containerOpen(await graphGet(client, `${API}/mailFolders/inbox?$select=id`, { prefer: this.prefer() }));
  }

  /** Whether a conversation is gone from the mailbox, but for folders a person left out with "remove", whatever the folders the account reads. */
  async proveGone({ client, externalId, page }: ProofContext): Promise<ProofVerdict> {
    const messages: Json[] = [];
    let path: string | null = `${API}/messages?$filter=${conversationFilter(externalId)}&$select=id,parentFolderId&$top=${BACKFILL_PAGE}`;
    for (let pageNo = 0; path !== null; pageNo++) {
      const res = await graphGet(client, path, { prefer: preferHeader({ immutableIds: true }) });
      const refused = proofRefusal(res);
      if (refused !== null) return refused;
      const body = isRecord(res.body) ? res.body : {};
      const next = body["@odata.nextLink"];
      path = graphLinkPath(next);
      if (!Array.isArray(body.value) || !body.value.every((m): m is Json => isRecord(m) && str(m.id) !== null)
        || (next !== undefined && (path === null || pageNo + 1 >= MAX_CONVERSATION_PAGES))) return { verdict: "postponed", why: "unreadable" };
      messages.push(...body.value);
    }
    if (messages.length === 0) {
      const newest = Date.parse(String(page.truth["last_activity_at"]));
      return { verdict: this.now() - newest < ARCHIVE_AFTER_DAYS * DAY_MS ? "gone" : "no_access" };
    }
    try {
      switch (await this.whereabouts(client, messages)) {
        case "deleted": return { verdict: "gone" };
        // Leaving a folder out with "remove" is the person's own yes.
        case "left_out": return { verdict: "gone", leftOut: true };
        case "elsewhere": return { verdict: "alive" };
        case "unknown": return { verdict: "postponed", why: "folder_unread" };
      }
    } catch (e) {
      if (e instanceof FolderReadStopped) return proofRefusal(e.response) ?? { verdict: "postponed", why: "folder_unread" };
      throw e;
    }
  }

  /** Messages newest first, with no more than their conversation and their link: the newest message's link is its conversation's. */
  async itemLinks({ client, cursor }: { client: ConnectorClient; cursor: string | null }): Promise<ItemLinksPage> {
    const path = isGraphPath(cursor) ? cursor : `${API}/messages?$select=conversationId,webLink,isDraft&$orderby=receivedDateTime%20desc&$top=${LINKS_PAGE}`;
    const res = await graphGet(client, path, { prefer: preferHeader({ immutableIds: true }) });
    if (res.class !== "ok" || !isRecord(res.body) || !Array.isArray(res.body.value)) {
      // Graph refuses a page link it no longer holds; a throttle, an outage or a lost sign-in says nothing about it.
      return { ok: false, restart: cursor !== null && (res.status === 400 || res.status === 404 || res.status === 410) };
    }
    const links = new Map<string, unknown>();
    for (const m of res.body.value) {
      const conversation = isRecord(m) && m.isDraft !== true ? str(m.conversationId) : null;
      if (conversation !== null && !links.has(conversation)) links.set(conversation, (m as Json).webLink);
    }
    return { ok: true, service: OUTLOOK_MAIL_SERVICE, links, next: graphLinkPath(res.body["@odata.nextLink"]) };
  }

  private conversationPath(conversationId: string): string {
    return `${API}/messages?$filter=${conversationFilter(conversationId)}&$select=${MESSAGE_SELECT}&$expand=${encodeURIComponent(ATTACHMENT_EXPAND)}&$top=${CONVERSATION_PAGE_SIZE}`;
  }

  private async readConversation(client: ConnectorClient, conversationId: string, resolved: ResolvedFolders, floorMs: number, low = this.windowLow()): Promise<ConversationOutcome> {
    const tooLarge = async (): Promise<ConversationOutcome> => ({
      kind: "item",
      // The version stays: it says which messages the kept page holds (filedMessages).
      item: { externalId: conversationId, version: this.engine === null ? null : (await getItem(this.engine, this.account.id, conversationId))?.external_version ?? null, failure: { code: "too_large", message: `the conversation is larger than ${OUTLOOK_MAIL_MAX_CONVERSATION_BYTES / (1024 * 1024)} MiB and was not read`, holdNow: true } },
    });
    const messages: Json[] = [];
    let budget = OUTLOOK_MAIL_MAX_CONVERSATION_BYTES;
    let path: string | null = this.conversationPath(conversationId);
    for (let pageNo = 0; path !== null; pageNo++) {
      if (pageNo >= MAX_CONVERSATION_PAGES || budget <= 0) return tooLarge();
      const res = await graphGet(client, path, { prefer: this.prefer(true), maxBytes: budget });
      if (res.tooLarge === true) return tooLarge();
      if (res.class !== "ok") return { kind: "stop", response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { kind: "stop", response: stopWith(res, "conversation") };
      // An unreadable message must not read as a gone conversation: that would delete its page.
      if (res.body.value.some(m => !isRecord(m) || str(m.id) === null)) return { kind: "stop", response: stopWith(res, "conversation") };
      budget -= Buffer.byteLength(JSON.stringify(res.body.value));
      messages.push(...res.body.value as Json[]);
      const nextRaw = res.body["@odata.nextLink"];
      path = nextRaw === undefined ? null : graphLinkPath(nextRaw);
      if (nextRaw !== undefined && path === null) return { kind: "stop", response: stopWith(res, "conversation (next link)") };
    }
    let elsewhere: Awaited<ReturnType<typeof this.filedMessages>>;
    let leftOut = false;
    try {
      elsewhere = await this.filedMessages(conversationId, messages, resolved);
      leftOut = "dropped" in elsewhere && elsewhere.dropped.length > 0
        && !messages.some(m => resolved.folders.included.has(String(m.parentFolderId)))
        && await this.whereabouts(client, messages) === "left_out";
    } catch (e) {
      if (e instanceof FolderReadStopped) return { kind: "stop", response: e.response };
      throw e;
    }
    if ("unread" in elsewhere) {
      return { kind: "item", item: { externalId: conversationId, version: elsewhere.unread, failure: { code: "folder_unread", message: "a message lies in a mail folder whose place could not be read; the page is kept as it is", holdNow: true } } };
    }
    const normalized = normalizeOutlookConversation(conversationId, messages, { ...resolved.folders, ...elsewhere, floorMs });
    if (normalized === null) {
      const refs = this.engine === null ? undefined : (await getItem(this.engine, this.account.id, conversationId))?.external_version?.split(":")[1]?.split(".");
      return { kind: "gone", found: messages.some(m => refs === undefined || refs.includes(outlookMessageRef(String(m.id)))), messages, leftOut };
    }
    if (normalized.newestMs < low) return { kind: "old" };
    const label = this.account.accountLabel ?? "";
    const tiers = mailTiersSetting(this.account.config);
    const ctx: ConnectorContext = {
      service: "outlook_mail", accountLabel: label, ownAddresses: ownAddresses(label, this.account.config), member: this.account.memberId ?? null, refScope: refScope(this.account.config),
      privateSenders: privateSendersFromEnv(this.env), mailTiers: tiers,
      ...(tiers === "none" && this.engine ? { knownAddresses: await knownPersonAddresses(this.engine, normalized.thread.messages) } : {}),
    };
    try {
      const page = renderMailThread(ctx, normalized.thread);
      const stored = page.truth["ingest_tier"] === "none" && this.engine !== null && await hasStoredPage(this.engine, this.account.id, conversationId);
      const newest = normalized.thread.messages.at(-1)?.id;
      return { kind: "item", item: applyNoneTier(page, normalized.version, stored)
        ?? { ...syncItemFromPage(page, normalized.version, { enrich: true }), sourceUrl: str(messages.find(m => m.id === newest)?.webLink, MAX_LINK_CHARS) } };
    } catch (e) {
      // The message can quote mail text; only the error's kind is kept.
      return { kind: "item", item: { externalId: conversationId, version: normalized.version, failure: { code: "render_failed", message: `the conversation could not be rendered (${e instanceof Error ? e.name : "error"})` } } };
    }
  }
}

export function outlookMailAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}
