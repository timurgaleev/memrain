/**
 * The Teams chat adapter: the signed-in user's own 1:1, group and meeting
 * chats (delegated Chat.Read; channel messages are not read), one page per
 * chat and UTC day, drawn by the shared chat-day renderer (render.ts).
 *
 * Graph facts relied on (learn.microsoft.com/graph/api/chat-list and
 * chat-list-messages, v1.0):
 *   - `GET /me/chats` lists the user's chats, at most 50 a page, and expands
 *     `lastMessagePreview`, whose `createdDateTime` says when the chat last
 *     had a new message;
 *   - `GET /chats/{id}/messages` pages a chat's messages, at most 50 a page,
 *     ordered by `lastModifiedDateTime` or `createdDateTime`, descending only;
 *     a `$filter` applies only together with an `$orderby` on the same
 *     property: `lastModifiedDateTime gt|lt`, `createdDateTime lt`.
 *
 * One stream holds the whole account. Its cursor keeps, per chat, a
 * watermark: the newest `lastModifiedDateTime` Graph reported for it. A
 * round lists the chats and queues those whose last message is newer than
 * their watermark (or, with none, newer than the history floor); a list
 * longer than one page's cap carries on from its next link on the following
 * page. Each queued chat is then handled in two steps:
 *
 *   1. detect: the messages modified after the watermark, newest first, name
 *      the days that changed: a new message, an edit, a deletion. On the
 *      first sync the newest message alone fixes the watermark, before any
 *      backfill, so nothing modified during the backfill is missed, and
 *      every day back to the floor is rendered. Past MAX_DETECT_PAGES of
 *      changes, every day back to the floor is rendered again.
 *   2. walk: the messages by creation time, newest first, down to the start
 *      of the oldest changed day. A day is rendered once the walk has seen a
 *      message older than it, so a day page always holds the whole day (a
 *      single day is read on past MAX_WALK_PAGES, up to MAX_DAY_PAGES); a
 *      changed day left with no message is deleted.
 *
 * The watermark moves only when a chat's walk is through. A walk cut short
 * by the run's item budget or MAX_WALK_PAGES keeps `hi`, the start of the
 * oldest day it stored, and the next page resumes with `createdDateTime lt
 * hi`; no message text is ever kept in the cursor.
 *
 * A round can take many runs (a first sync, hundreds of busy chats). Each run
 * that finds one open first reads what the chats got since the last such look
 * (`live` in the cursor): the chats listed newest message first, down to that
 * time, and only the days changed since then. The round's own queue and
 * watermarks stay as they are, so it reads those days once more and nothing
 * depends on the look. An edit or a deletion waits for the next round.
 *
 * The listing only shows each chat's last message time, which an edit or a
 * deletion does not move. So once an hour a round also queues every chat
 * whose last message is at most EDIT_LOOKBACK_DAYS old; its detect step costs
 * one request and finds nothing unless something there changed. A chat quiet
 * for longer is asked the same once a week: each has its hour of the week, so
 * the requests spread over it, and hours without a run are made up in the next
 * one. A chat Graph will not show (left, removed: 403 or 404) is one held
 * item, not a stopped run; a refused chat list stops the run as forbidden with
 * the permission named.
 *
 * A waiting deletion of a day is proven by reading that day once more. A chat
 * the user left answers 403 or 404 as a whole, so its days are never deleted
 * for it: they are asked about again and then left to a person. Graph keeps
 * listing a deleted message, with its `deletedDateTime`, so a day of such
 * messages alone is gone. A day without any message at all is gone only when
 * the feed said so before: someone added to the chat again may be shown only
 * what came after.
 *
 * A longer history chosen later (older.ts) is the same walk between two days,
 * chat by chat, for the chats the list names. Its place is a chat (the chats
 * go by chatKey, which no new message reorders) and the day it is read down
 * to, so the live cursor is not touched. Both end days are rendered whole.
 * Graph states no limit on how far back a chat's messages are listed. A change
 * in a day loaded that way is followed like any other: the live stream still
 * queues chats from its own floor, and looks for changed days from the longer
 * history's start.
 *
 * `config.exclude_chats` lists the ids of chats left out: none of them is
 * queued, walked, loaded for a longer history or fetched by its id again, and
 * one an earlier run queued leaves the queue. Its watermark stays, so a chat
 * taken back is read on from where it was (containers.ts).
 *
 * Everything in a message is outside text: meeting credentials (join links,
 * passcodes) are removed (meeting-redact.ts) before the shared renderer
 * secret-scans and neutralizes it.
 */
import { readServesPolicy } from "../../caller-access.ts";
import type { Engine } from "../../engine/interface.ts";
import { ownerOnlySource } from "../../owner-only.ts";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { withForwards, type ChatForward } from "../chat-forward.ts";
import { redactMeetingCredentials } from "../meeting-redact.ts";
import { htmlToText, renderChatDay } from "../render.ts";
import { firstFloor, historyLow, type OlderItems, type OlderPageContext, type OlderPageResult } from "../older.ts";
import { accountKeepDays, retentionDays } from "../retention.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { PROVIDER_USER_ID, refScope, shortHash, type ChatMessage, type ConnectorContext } from "../model.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, StreamDiscovery, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import { graphGet, graphLinkPath, isGraphPath } from "./graph-client.ts";

/** The account service this adapter syncs. */
export const TEAMS_CHAT_SERVICE = "teams_chat";
export const TEAMS_CHAT_STREAM = "teams_chats";
/** How far back the first sync reads, unless the account's `history_from` or `history_days` says otherwise. */
export const TEAMS_HISTORY_DAYS = 30;
export const TEAMS_MAX_HISTORY_DAYS = 365;

/** Graph's largest `$top` for chats and chat messages. */
const PAGE_SIZE = 50;
const MAX_CHAT_LIST_PAGES = 20;
/** An older load needs the whole chat list at once: 10,000 chats. */
const MAX_OLDER_LIST_PAGES = 200;
const MAX_DETECT_PAGES = 10;
/** The most days one detect step can name: one per message it reads. */
const MAX_CHANGED_DAYS = MAX_DETECT_PAGES * PAGE_SIZE;
const MAX_WALK_PAGES = 20;
/** A single UTC day is read whole up to this many pages (10,000 messages). */
const MAX_DAY_PAGES = 200;
const CHAT_LIST_PATH = `/v1.0/me/chats?$expand=lastMessagePreview&$top=${PAGE_SIZE}`;
/** Newest message first, the one order Graph has for chats (learn.microsoft.com/graph/api/chat-list). */
const NEWEST_CHATS_PATH = `${CHAT_LIST_PATH}&$orderby=${encodeURIComponent("lastMessagePreview/createdDateTime desc")}`;
/** How far before its start a look at the newest chats is taken to have read, for what Graph shows late. */
const LIVE_MARGIN_MS = 5 * 60_000;
/** Chats queued in one round; the rest wait for the next round. */
const MAX_QUEUE = 500;
const MAX_ID_CHARS = 512;
/** Chats an account can leave out (`config.exclude_chats`). */
export const MAX_EXCLUDED_CHATS = 2000;
/** Chats the picker asks Graph the members of, for a name nothing else gives. */
const MAX_NAME_LOOKUPS = 40;
const NAME_LOOKUPS_AT_ONCE = 5;
const MAX_TOPIC_CHARS = 200;
const GRAPH_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[0-9a-f]{16}$/;
/** How often a round also checks recently active chats for edits and deletions. */
const EDIT_CHECK_MS = 3_600_000;
/** A chat is checked for edits while its last message is at most this many days old. */
const EDIT_LOOKBACK_DAYS = 3;
/** A chat quiet for longer is checked once in this many hours. */
const QUIET_CHECK_HOURS = 7 * 24;

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** A Graph timestamp in ms; NaN when it is not one. */
function timeMs(v: unknown): number {
  return typeof v === "string" && v.length <= 64 ? Date.parse(v) : Number.NaN;
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

function dayOf(ms: number): string {
  return isoOf(ms).slice(0, 10);
}

function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

function enc(v: string): string {
  return encodeURIComponent(v);
}

export function chatKey(chatId: string): string {
  return shortHash(`tchat:${chatId}`);
}

/** Whether a quiet chat's hour of the week lies after `from` and up to `to`. */
function quietCheckDue(key: string, from: string | undefined, to: string | undefined): boolean {
  if (from === undefined || to === undefined) return false;
  const start = Math.floor(Date.parse(from) / EDIT_CHECK_MS);
  const hours = Math.floor(Date.parse(to) / EDIT_CHECK_MS) - start;
  const slot = Number.parseInt(key.slice(0, 8), 16) % QUIET_CHECK_HOURS;
  return (((slot - start - 1) % QUIET_CHECK_HOURS) + QUIET_CHECK_HOURS) % QUIET_CHECK_HOURS < hours;
}

/** Whether a value can be a chat's id. */
export function isTeamsChatId(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "" && v.length <= MAX_ID_CHARS;
}

/** The chats the account does not read (`config.exclude_chats`, by Graph chat id). */
export function excludedChats(account: Pick<SyncAccount, "config">): ReadonlySet<string> {
  const raw = account.config?.["exclude_chats"];
  return new Set(Array.isArray(raw) ? raw.filter(isTeamsChatId).slice(0, MAX_EXCLUDED_CHATS) : []);
}

// ---------------------------------------------------------------------------
// Message text.

const EMOJI_RE = /<emoji\b[^>]{0,500}?\salt="([^"<>]{0,40})"[^>]{0,500}>(?:<\/emoji>)?/gi;
const MENTION_RE = /<\/?at\b[^>]{0,200}>/gi;
const ATTACHMENT_RE = /<attachment\b[^>]{0,500}>(?:<\/attachment>)?/gi;

/**
 * A message body as text. HTML goes through the shared converter after
 * Teams' own tags: a mention keeps its name, an emoji its alt text and an
 * attachment (a file, a card, a quoted reply) becomes a marker; the file or
 * card itself is never fetched. A forwarded message among `attachments` takes
 * the place of its marker, under the text. Meeting credentials are removed.
 */
export function teamsMessageText(body: unknown, attachments?: unknown): string {
  if (!isRecord(body)) return "";
  const content = typeof body.content === "string" ? body.content : "";
  const forwards = (Array.isArray(attachments) ? attachments : []).map(forwardOf).filter(f => f !== null);
  const marker = (tag: string) => (forwards.some(f => tag.includes(`"${f.id}"`)) ? "" : " [attachment]");
  const text = body.contentType === "html"
    ? htmlToText(content.replace(EMOJI_RE, "$1").replace(MENTION_RE, "").replace(ATTACHMENT_RE, marker))
    : content;
  return withForwards(redactMeetingCredentials(text).text.trim(), forwards);
}

/** The original a `forwardedMessageReference` attachment carries as JSON (learn.microsoft.com/graph, chatMessage-get); null for any other or an unreadable one. */
function forwardOf(a: unknown): (ChatForward & { id: string }) | null {
  if (!isRecord(a) || a.contentType !== "forwardedMessageReference" || typeof a.content !== "string") return null;
  let original: unknown;
  try {
    original = JSON.parse(a.content);
  } catch {
    return null;
  }
  if (!isRecord(original)) return null;
  const text = teamsMessageText({ contentType: "html", content: original.originalMessageContent });
  if (text === "") return null;
  const sender = isRecord(original.originalMessageSender) ? original.originalMessageSender : {};
  const named = [sender.user, sender.application].map(x => (isRecord(x) ? str(x.displayName) : null)).find(n => n !== null) ?? null;
  return {
    id: str(a.id) ?? "", text, writtenAt: timeMs(original.originalSentDateTime),
    from: named === null ? null : str(redactMeetingCredentials(named).text.trim()),
  };
}

// ---------------------------------------------------------------------------
// The cursor.

/** A chat waiting in the current round. */
export interface QueuedChat {
  id: string;
  /** `oneOnOne`, `group` or `meeting`. */
  type: string;
  topic: string | null;
  detected: boolean;
  /** The watermark to commit once the chat is through. */
  mark: string | null;
  /** Days whose page is rendered again; null for every day down to `lo`. */
  days: string[] | null;
  /** Start of the oldest day the walk goes down to. */
  lo: string | null;
  /** Where a cut walk resumes: `createdDateTime lt hi`. */
  hi: string | null;
}

export interface TeamsChatState {
  v: 1;
  /** Where the first sync's history began. */
  floor: string;
  /** Per chat (chatKey): the newest lastModifiedDateTime stored. */
  marks: Record<string, string>;
  queue: QueuedChat[];
  /** The chat list's next page while a round is still listing; null once the list is through. */
  listing: string | null;
  /** When the last round that checked recent chats for edits began. */
  editsAt?: string;
  /** The round still listing is one that checks recent chats for edits. */
  editRound?: boolean;
  /** When the edit round before the one still listing began: the quiet chats due since then are checked. */
  editsFrom?: string;
  /** While a round takes several runs: up to when every chat's new messages were read apart from it. */
  live?: string;
}

/** Whether a round is under way: chats wait, or the list is not through. */
const roundOpen = (state: TeamsChatState): boolean => state.queue.length > 0 || state.listing !== null;

function writeCursorState(state: TeamsChatState): string {
  return JSON.stringify(roundOpen(state) ? state : { ...state, live: undefined });
}

function isoOrNull(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" && v.length <= 64 && Number.isFinite(Date.parse(v)) ? v : undefined;
}

function parseQueued(raw: unknown): QueuedChat | null {
  if (!isRecord(raw)) return null;
  const { id, type, topic, detected, days } = raw;
  const mark = isoOrNull(raw.mark);
  const lo = isoOrNull(raw.lo);
  const hi = isoOrNull(raw.hi);
  if (typeof id !== "string" || id === "" || id.length > MAX_ID_CHARS || typeof type !== "string" || type.length > 32) return null;
  if (topic !== null && (typeof topic !== "string" || topic.length > MAX_TOPIC_CHARS)) return null;
  if (typeof detected !== "boolean" || mark === undefined || lo === undefined || hi === undefined) return null;
  if (days !== null && (!Array.isArray(days) || days.length > MAX_CHANGED_DAYS || !days.every(d => typeof d === "string" && DAY_RE.test(d)))) return null;
  if (detected && lo === null && (days === null || days.length > 0)) return null;
  return { id, type, topic: topic as string | null, detected, mark, days: days as string[] | null, lo, hi };
}

/** The stored cursor as a state; null for none, or for one this version cannot read. */
export function parseTeamsChatCursor(cursor: string | null): TeamsChatState | null {
  if (cursor === null || !cursor.startsWith("{")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || typeof isoOrNull(raw.floor) !== "string" || !isRecord(raw.marks) || !Array.isArray(raw.queue)) return null;
  const marks: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.marks)) {
    if (!KEY_RE.test(k) || typeof isoOrNull(v) !== "string") return null;
    marks[k] = v as string;
  }
  if (raw.queue.length > MAX_QUEUE) return null;
  const queue: QueuedChat[] = [];
  for (const q of raw.queue) {
    const parsed = parseQueued(q);
    if (parsed === null) return null;
    queue.push(parsed);
  }
  const listing = raw.listing ?? null;
  if (listing !== null && !isGraphPath(listing)) return null;
  const editsAt = raw.editsAt === undefined ? undefined : isoOrNull(raw.editsAt);
  if (editsAt === null || (raw.editsAt !== undefined && editsAt === undefined)) return null;
  if (raw.editRound !== undefined && raw.editRound !== true) return null;
  const editsFrom = raw.editsFrom === undefined ? undefined : isoOrNull(raw.editsFrom);
  if (editsFrom === null || (raw.editsFrom !== undefined && editsFrom === undefined)) return null;
  const live = isoOrNull(raw.live);
  return {
    v: 1, floor: raw.floor as string, marks, queue, listing, ...(typeof live === "string" ? { live } : {}),
    ...(editsAt !== undefined ? { editsAt } : {}), ...(raw.editRound === true ? { editRound: true } : {}),
    ...(editsFrom !== undefined ? { editsFrom } : {}),
  };
}

/** The cursor without what it remembers of `chatIds`: the next round reads each like a new chat. The cursor as it is when it names none. */
export function forgetTeamsChats(cursor: string, chatIds: readonly string[]): string {
  const state = parseTeamsChatCursor(cursor);
  if (state === null) return cursor;
  const keys = new Set(chatIds.map(chatKey));
  return JSON.stringify({ ...state, marks: Object.fromEntries(Object.entries(state.marks).filter(([k]) => !keys.has(k))) });
}

// ---------------------------------------------------------------------------
// The adapter.

function configInt(account: SyncAccount, key: string, min: number, max: number): number | null {
  const v = account.config?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

interface Refused { ok: false; response: ConnectorResponse }

function invalid(res: ConnectorResponse, what: string): Refused {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

type Walked =
  /** `days`: how many days had a message of any kind, deleted ones included. */
  | { items: SyncItem[]; deletions: string[]; days: number; finished: boolean; hi: string | null }
  | { response: ConnectorResponse };

/** A chat as Graph describes it, not looked into yet. */
function queuedChat(id: string, c: Json): QueuedChat {
  // The topic is outside text that reaches the page's title: its meeting credentials go too.
  const topic = str(c.topic) === null ? null : str(redactMeetingCredentials(c.topic as string).text.trim());
  return {
    id, type: (str(c.chatType) ?? "unknown").slice(0, 32), topic: topic === null ? null : topic.slice(0, MAX_TOPIC_CHARS),
    detected: false, mark: null, days: null, lo: null, hi: null,
  };
}

/** The id a chat Graph refuses is held under; the chat's days have ids of their own. */
export function chatItemId(chatId: string): string {
  return `chat:${chatKey(chatId)}`;
}

/** Whether a message names the owner (an @mention) or answers one of their own (a quoted reply). */
function addressesOwner(m: Json, self: string): boolean {
  const userId = (v: unknown): string | null => (isRecord(v) && isRecord(v.user) ? str(v.user.id) : null);
  if (Array.isArray(m.mentions) && m.mentions.some(x => isRecord(x) && userId(x.mentioned) === self)) return true;
  return Array.isArray(m.attachments) && m.attachments.some((a) => {
    if (!isRecord(a) || a.contentType !== "messageReference" || typeof a.content !== "string") return false;
    try {
      const quoted: unknown = JSON.parse(a.content);
      return isRecord(quoted) && userId(quoted.messageSender) === self;
    } catch {
      return false;
    }
  });
}

/** A chat of the list, with the times that say whether a range can hold any of it (NaN when Graph names none). */
interface ListedChat {
  key: string;
  chat: QueuedChat;
  created: number;
  last: number;
  /** Who wrote its newest message, when Graph says. */
  lastFrom: { id: string | null; name: string } | null;
}

/** One page of the account's chat list, for the live rounds, the older loads and the picker alike. */
async function chatListPage(client: ConnectorClient, path: string): Promise<{ chats: ListedChat[]; next: string | null } | { response: ConnectorResponse }> {
  const res = await graphGet(client, path, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
  if (res.class !== "ok") {
    if (res.class !== "forbidden") return { response: res };
    return {
      response: {
        ...res,
        error: `Microsoft Graph refused the Teams chat list (HTTP ${res.status}): the app needs the delegated permission Chat.Read, `
          + "consented for this account; see docs/connectors/MICROSOFT.md, Teams",
      },
    };
  }
  if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat list response" } };
  const chats: ListedChat[] = [];
  for (const c of (res.body.value as unknown[]).filter(isRecord)) {
    const id = str(c.id);
    if (id === null || id.length > MAX_ID_CHARS) continue;
    const preview = isRecord(c.lastMessagePreview) ? c.lastMessagePreview : {};
    const user = isRecord(preview.from) && isRecord(preview.from.user) ? preview.from.user : {};
    const name = str(user.displayName);
    chats.push({
      key: chatKey(id), chat: queuedChat(id, c), created: timeMs(c.createdDateTime), last: timeMs(preview.createdDateTime),
      lastFrom: name === null ? null : { id: str(user.id), name },
    });
  }
  const link = res.body["@odata.nextLink"];
  const next = link === undefined ? null : graphLinkPath(link);
  if (link !== undefined && next === null) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat list next link" } };
  return { chats, next };
}

/** A chat as the picker lists it. */
export interface TeamsChatEntry {
  id: string;
  /** `oneOnOne`, `group` or `meeting`. */
  type: string;
  /** Its topic, or who is in it; null when neither is known. */
  name: string | null;
  /** When its newest message was written. */
  lastAt: string | null;
}

/** The people of a chat besides the owner, by name, as Graph lists its members; null when it does not say. */
async function memberNames(client: ConnectorClient, chatId: string, self: string | null): Promise<string | null> {
  const res = await graphGet(client, `/v1.0/chats/${enc(chatId)}/members`, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
  if (res.class !== "ok" || !isRecord(res.body) || !Array.isArray(res.body.value)) return null;
  const names = (res.body.value as unknown[]).filter(isRecord).filter((m) => self === null || m.userId !== self).map((m) => str(m.displayName)).filter((n) => n !== null);
  return names.length === 0 ? null : names.slice(0, 3).join(", ");
}

/**
 * The account's chats for the picker, the latest first, at most
 * MAX_CHAT_LIST_PAGES list pages of them; `complete` is false when Graph has
 * more. A chat without a topic is named by `known` (its stored pages), by who
 * wrote last when that is not the owner (`self`) and the chat is one to one,
 * or by its members, whom Graph is asked for one chat at a time, for
 * MAX_NAME_LOOKUPS chats at most. GET only.
 */
export async function listTeamsChats(
  client: ConnectorClient, self: string | null, known: ReadonlyMap<string, string>,
): Promise<{ ok: true; chats: TeamsChatEntry[]; complete: boolean } | Refused> {
  const byId = new Map<string, ListedChat>();
  let path: string | null = CHAT_LIST_PATH;
  for (let p = 0; p < MAX_CHAT_LIST_PAGES && path !== null; p++) {
    const listed = await chatListPage(client, path);
    if ("response" in listed) return { ok: false, response: listed.response };
    for (const c of listed.chats) byId.set(c.chat.id, c);
    path = listed.next;
  }
  const chats = [...byId.values()].sort((a, b) => (Number.isFinite(b.last) ? b.last : 0) - (Number.isFinite(a.last) ? a.last : 0));
  const clean = (name: string | null): string | null => (name === null ? null : str(redactMeetingCredentials(name).text.trim())?.slice(0, MAX_TOPIC_CHARS) ?? null);
  const entries = chats.map(({ chat, last, lastFrom }): TeamsChatEntry => ({
    id: chat.id,
    type: chat.type,
    name: chat.topic ?? clean(known.get(chat.id) ?? (chat.type === "oneOnOne" && lastFrom !== null && lastFrom.id !== null && lastFrom.id !== self ? lastFrom.name : null)),
    lastAt: Number.isFinite(last) ? isoOf(last) : null,
  }));
  const unnamed = entries.filter((e) => e.name === null).slice(0, MAX_NAME_LOOKUPS);
  for (let i = 0; i < unnamed.length; i += NAME_LOOKUPS_AT_ONCE) {
    await Promise.all(unnamed.slice(i, i + NAME_LOOKUPS_AT_ONCE).map(async (e) => {
      e.name = clean(await memberNames(client, e.id, self));
    }));
  }
  return { ok: true, chats: entries, complete: path === null };
}

/** An older load's place: the chat it is in (chatKey) and the day its walk has come down to, not yet read; no day at the chat's start. */
const OLDER_POS_RE = /^([0-9a-f]{16})(?:@(\d{4}-\d{2}-\d{2}))?$/;

/** A chat day's item id: the chat's id (which holds colons itself) and the day. */
const CHAT_DAY_RE = /^(.+):(\d{4}-\d{2}-\d{2})$/;

class ChatAdapter implements SyncAdapter {
  readonly older: OlderItems = {
    kind: "chat",
    floor: (_stream, cursor) => {
      const state = parseTeamsChatCursor(cursor);
      return state === null ? null : Date.parse(state.floor);
    },
    page: (ctx) => this.olderPage(ctx),
  };

  /** The whole chat list, read once per run for an older load. */
  private allChats: ListedChat[] | null = null;
  /** The chats with new messages an open round's run reads first, once listed, and up to when that list goes. */
  private newest: { queue: QueuedChat[]; to: string } | null = null;
  /** Whether this run read those, or began the round itself. */
  private newestRead = false;
  /** Chats left out: never queued, never walked, whatever an earlier run queued. */
  private readonly excluded: ReadonlySet<string>;

  constructor(private readonly account: SyncAccount, private readonly now: () => number, private readonly env: NodeJS.ProcessEnv, private readonly engine: Engine | null) {
    this.excluded = excludedChats(account);
  }

  streams(): string[] {
    return (this.account.services ?? []).includes(TEAMS_CHAT_SERVICE) ? [TEAMS_CHAT_STREAM] : [];
  }

  /** No streams of its own: it ends the owner's run before anything is read when other people may read the source. */
  async discoverStreams(): Promise<StreamDiscovery> {
    if (this.account.memberId == null && this.engine !== null && !(await ownerOnlySource(this.engine, this.account.sourceId))
      && (await readServesPolicy(this.engine)).several) {
      return { ok: false, response: { class: "forbidden", status: 0, body: null, next: null, error: "the owner's own Teams chats sync only into an owner-only source; turn the source owner-only on" } };
    }
    return { ok: true, streams: [] };
  }

  private retention(): number | null {
    return retentionDays("chat", accountKeepDays("chat", this.account.config), this.env);
  }

  private firstFloor(): string {
    const days = configInt(this.account, "history_days", 1, TEAMS_MAX_HISTORY_DAYS) ?? TEAMS_HISTORY_DAYS;
    return isoOf(firstFloor(this.account, "chat", days, this.env, this.now()));
  }

  /** The earliest time the live stream reads from: the first sync's floor, or retention's edge once later. */
  private floorMs(state: TeamsChatState): number {
    const keep = this.retention();
    const floor = Date.parse(state.floor);
    return keep === null ? floor : Math.max(floor, this.now() - keep * DAY_MS);
  }

  /** The earliest time a stored day may be from: the live floor, or the longer history chosen since. */
  private renderFloorMs(state: TeamsChatState): number {
    return Math.min(this.floorMs(state), historyLow(this.account, "chat", this.env, this.now()) ?? Number.POSITIVE_INFINITY);
  }

  private selfId(): string | null {
    const v = this.account.config?.[PROVIDER_USER_ID];
    return typeof v === "string" && v !== "" ? v : null;
  }

  loadsOld(_stream: string, cursor: string | null): boolean | undefined {
    const state = parseTeamsChatCursor(cursor);
    return state !== null && roundOpen(state) && !this.newestRead ? false : undefined;
  }

  async page({ client, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const stored: TeamsChatState = parseTeamsChatCursor(cursor)
      ?? { v: 1 as const, floor: this.firstFloor(), marks: {}, queue: [], listing: null };
    // A chat left out leaves the queue with its watermark where it was, so taken back it is read on from there.
    const state = { ...stored, queue: stored.queue.filter(q => !this.excluded.has(q.id)) };
    if (roundOpen(state) && !this.newestRead) return this.newestPage(client, state, budget);
    this.newestRead = true;
    // A list still under way goes on while the queue has room for one more page of chats.
    if (state.queue.length === 0 || (state.listing !== null && state.queue.length + PAGE_SIZE <= MAX_QUEUE)) {
      const listed = await this.listChats(client, state);
      if ("response" in listed) return { ok: false, response: listed.response };
      return { ok: true, items: [], checkpoint: writeCursorState(listed), done: !roundOpen(listed) };
    }
    const [head, ...rest] = state.queue as [QueuedChat, ...QueuedChat[]];
    const through = (chat: QueuedChat, items: SyncItem[], deletions: string[] = []): PageResult => {
      const marks = { ...state.marks };
      if (chat.mark !== null) marks[chatKey(chat.id)] = chat.mark;
      return {
        ok: true, items, deletions, checkpoint: writeCursorState({ ...state, marks, queue: rest }), done: rest.length === 0 && state.listing === null,
        // A chat that reads again settles the failure held for it.
        ...(items.some(i => i.externalId === chatItemId(chat.id)) ? {} : { cleared: [chatItemId(chat.id)] }),
      };
    };

    let chat = head;
    if (!chat.detected) {
      const res = await this.detect(client, chat, state);
      if ("response" in res) return this.chatFailed(res.response, chat, through);
      chat = res;
      if (chat.days !== null && chat.days.length === 0) return through(chat, []);
    }
    const walked = await this.walk(client, chat, budget);
    if ("response" in walked) return this.chatFailed(walked.response, chat, through);
    if (walked.finished) return through(chat, walked.items, walked.deletions);
    const queue = [{ ...chat, hi: walked.hi }, ...rest];
    return { ok: true, items: walked.items, deletions: walked.deletions, checkpoint: writeCursorState({ ...state, queue }), done: false };
  }

  /** One chat of those with messages newer than `live`: only its days changed since, before the open round goes on. */
  private async newestPage(client: ConnectorClient, state: TeamsChatState, budget: ItemBudget | undefined): Promise<PageResult> {
    const since = state.live ?? state.editsAt ?? isoOf(this.now() - DAY_MS);
    if (this.newest === null) {
      const to = isoOf(Math.max(Date.parse(since), this.now() - LIVE_MARGIN_MS));
      const queue = await this.newestChats(client, state, Date.parse(since));
      if ("response" in queue) {
        if (queue.response.class !== "forbidden" && queue.response.status !== 400) return { ok: false, response: queue.response };
        // Refused in this order: the round reads the chats in its own.
        this.newestRead = true;
        return { ok: true, items: [], checkpoint: null, done: false };
      }
      this.newest = { queue, to };
    }
    const { queue, to } = this.newest;
    let items: SyncItem[] = [];
    let deletions: string[] = [];
    const head = queue[0];
    if (head !== undefined) {
      let chat: QueuedChat | { response: ConnectorResponse } = head;
      if (!head.detected) {
        const key = chatKey(head.id);
        const mark = state.marks[key];
        const from = mark !== undefined && mark > since ? mark : since;
        chat = await this.detect(client, head, { ...state, marks: { [key]: from } });
        // More changes than one look reads: the days since then, not the whole chat.
        if (!("response" in chat) && chat.days === null) chat.lo = isoOf(dayStartMs(dayOf(Date.parse(from))));
      }
      const walked = "response" in chat ? chat : chat.days?.length === 0 ? null : await this.walk(client, chat, budget);
      // A chat Graph does not show is the round's to hold.
      if (walked !== null && "response" in walked) {
        if (walked.response.class !== "forbidden" || walked.response.status === 0) return { ok: false, response: walked.response };
      } else if (walked !== null) ({ items, deletions } = walked);
      if (walked !== null && "finished" in walked && !walked.finished) queue[0] = { ...(chat as QueuedChat), hi: walked.hi };
      else queue.shift();
    }
    this.newestRead = queue.length === 0;
    return { ok: true, items, deletions, checkpoint: this.newestRead ? writeCursorState({ ...state, live: to }) : null, done: false };
  }

  /** The chats whose last message is newer than `since` and than what is stored of them, the newest first. */
  private async newestChats(client: ConnectorClient, state: TeamsChatState, since: number): Promise<QueuedChat[] | { response: ConnectorResponse }> {
    const chats = new Map<string, QueuedChat>();
    let path: string | null = NEWEST_CHATS_PATH;
    for (let p = 0; p < MAX_CHAT_LIST_PAGES && path !== null; p++) {
      const listed = await chatListPage(client, path);
      if ("response" in listed) return listed;
      for (const { key, chat, last } of listed.chats) {
        const mark = state.marks[key];
        if (last > since && !(mark !== undefined && last <= Date.parse(mark)) && !this.excluded.has(chat.id)) chats.set(key, chat);
      }
      path = listed.chats.some(c => c.last <= since) ? null : listed.next;
    }
    return [...chats.values()];
  }

  /**
   * A chat Graph will not show any more (403 or 404: the owner left it, or it
   * is gone) is one held item and leaves the queue; anything else ends the
   * run the way the engine reads it.
   */
  private chatFailed<R>(res: ConnectorResponse, chat: QueuedChat, through: (c: QueuedChat, items: SyncItem[]) => R): R | Refused {
    if (res.class !== "forbidden" || res.status === 0) return res.class === "ok" ? invalid(res, "chat messages") : { ok: false, response: res };
    const item: SyncItem = {
      externalId: chatItemId(chat.id),
      version: null,
      failure: { code: "chat_unavailable", message: `Graph did not show the chat's messages (HTTP ${res.status})`, holdNow: true },
    };
    // The watermark stays where it was, so what the chat holds since then is read once Graph shows it again.
    return through({ ...chat, mark: null }, [item]);
  }

  /**
   * Queue the chats with something new since their watermark, MAX_CHAT_LIST_PAGES
   * list pages per stream page: a longer list carries on from its next link on
   * the following page, so no chat past the cap is starved. A fresh round
   * prunes the watermarks older than the floor.
   */
  private async listChats(client: ConnectorClient, state: TeamsChatState): Promise<TeamsChatState | { response: ConnectorResponse }> {
    const floor = this.floorMs(state);
    const fresh = state.listing === null;
    const marks = fresh ? Object.fromEntries(Object.entries(state.marks).filter(([, m]) => Date.parse(m) >= floor)) : state.marks;
    const queue: QueuedChat[] = fresh ? [] : [...state.queue];
    const queued = new Set(queue.map(q => q.id));
    const now = this.now();
    const editRound = fresh ? state.editsAt === undefined || now - Date.parse(state.editsAt) >= EDIT_CHECK_MS : state.editRound === true;
    const editsAt = fresh && editRound ? isoOf(now) : state.editsAt;
    const editsFrom = fresh ? state.editsAt : state.editsFrom;
    const recent = now - EDIT_LOOKBACK_DAYS * DAY_MS;
    const oldest = this.renderFloorMs(state);
    let path: string | null = state.listing ?? CHAT_LIST_PATH;
    for (let p = 0; p < MAX_CHAT_LIST_PAGES && path !== null && queue.length + PAGE_SIZE <= MAX_QUEUE; p++) {
      const listed = await chatListPage(client, path);
      if ("response" in listed) return listed;
      for (const { key, chat, last } of listed.chats) {
        if (queued.has(chat.id) || this.excluded.has(chat.id)) continue;
        const quietDue = editRound && quietCheckDue(key, editsFrom, editsAt);
        // The weekly check also reaches chats of the longer history, which end before the live floor.
        if (!Number.isFinite(last) || last < (quietDue ? oldest : floor)) continue;
        const mark = marks[key];
        if (mark !== undefined && last <= Date.parse(mark) && !(editRound && (last >= recent || quietDue))) continue;
        queue.push(chat);
        queued.add(chat.id);
        if (queue.length >= MAX_QUEUE) break;
      }
      path = listed.next;
    }
    // A full queue keeps the list's place: the listing resumes there once the queue drains.
    const listing = path;
    const { editRound: _, editsFrom: __, ...rest } = state;
    return {
      ...rest, marks, queue, listing, ...(fresh ? { live: isoOf(now - LIVE_MARGIN_MS) } : {}),
      ...(editsAt !== undefined ? { editsAt } : {}), ...(editRound && listing !== null ? { editRound: true, ...(editsFrom !== undefined ? { editsFrom } : {}) } : {}),
    };
  }

  /** Every chat of the account by its key, an order no new message changes. */
  private async listAllChats(client: ConnectorClient): Promise<ListedChat[] | { response: ConnectorResponse }> {
    if (this.allChats !== null) return this.allChats;
    const byKey = new Map<string, ListedChat>();
    let path: string | null = CHAT_LIST_PATH;
    for (let p = 0; path !== null; p++) {
      if (p >= MAX_OLDER_LIST_PAGES) {
        // Not read in part: the chats past the end would count as loaded.
        return { response: { class: "challenge", status: 200, body: null, next: null, error: `the account lists more than ${MAX_OLDER_LIST_PAGES * PAGE_SIZE} chats` } };
      }
      const listed = await chatListPage(client, path);
      if ("response" in listed) return listed;
      for (const c of listed.chats) byKey.set(c.key, c);
      path = listed.next;
    }
    return this.allChats = [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  /** One chat's days between `from` and `to`, or as many as the page has room for. */
  private async olderPage({ client, from, to, pos, budget }: OlderPageContext): Promise<OlderPageResult> {
    // The days both ends fall in are read whole, as a day page always holds its whole day.
    const lo = dayStartMs(dayOf(from));
    const top = dayStartMs(dayOf(to - 1)) + DAY_MS;
    const all = await this.listAllChats(client);
    if ("response" in all) return { ok: false, response: all.response };
    const [, key, day] = OLDER_POS_RE.exec(pos ?? "") ?? [];
    // A chat that ended before the range, or began after it, has nothing in it; one that is gone is not listed.
    const [head, next] = all.filter(c => !this.excluded.has(c.chat.id) && c.last >= lo && !(c.created >= top) && (key === undefined || c.key >= key));
    const through = (items: SyncItem[]): OlderPageResult => ({ ok: true, items, pos: next?.key ?? null });
    if (head === undefined) return through([]);
    const at = head.key === key && day !== undefined ? dayStartMs(day) : Number.NaN;
    const chat = { ...head.chat, detected: true, lo: isoOf(lo), hi: isoOf(at > lo && at < top ? at : top) };
    const walked = await this.walk(client, chat, budget);
    if ("response" in walked) {
      if (walked.response.status === 404 || walked.response.status === 410) return through([]);
      return this.chatFailed(walked.response, chat, (_chat, items) => through(items));
    }
    // A day with no message left to show is no deletion here: the live stream follows those.
    // Nor is anything left below the range's first day, however much that day holds.
    return walked.finished || Date.parse(walked.hi!) <= lo ? through(walked.items) : { ok: true, items: walked.items, pos: `${head.key}@${walked.hi!.slice(0, 10)}` };
  }

  /** One held chat day: that day of the chat is read again whole. */
  async refetch({ client, externalId, cursor }: RefetchContext): Promise<RefetchResult | null> {
    const [, chatId, day] = CHAT_DAY_RE.exec(externalId) ?? [];
    const state = parseTeamsChatCursor(await cursor(TEAMS_CHAT_STREAM));
    if (chatId === undefined || day === undefined || state === null) return null;
    if (this.excluded.has(chatId)) return { kind: "released" };
    const lo = dayStartMs(day);
    if (lo < dayStartMs(dayOf(this.renderFloorMs(state)))) return { kind: "released" };
    const res = await graphGet(client, `/v1.0/chats/${enc(chatId)}`, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    if (!isRecord(res.body)) return { kind: "failed", response: { ...res, class: "challenge", body: null, error: "unexpected chat response" } };
    const walked = await this.walkDay(client, queuedChat(chatId, res.body), day);
    if ("response" in walked) return { kind: "failed", response: walked.response };
    // Graph keeps listing a deleted message, so a day without any may only be one the account is not shown.
    if (walked.items[0] === undefined) return { kind: walked.days > 0 ? "deleted" : "missing" };
    return { kind: "item", item: walked.items[0] };
  }

  containerKey({ externalId }: ProofContext): string {
    return CHAT_DAY_RE.exec(externalId)?.[1] ?? "";
  }

  async proveContainer(ctx: ProofContext): Promise<ContainerVerdict> {
    const chatId = this.containerKey(ctx);
    // Nothing is asked of a chat left out; proveGone leaves its days to a person.
    if (chatId === "" || this.excluded.has(chatId)) return { verdict: "open" };
    return containerOpen(await graphGet(ctx.client, `/v1.0/chats/${enc(chatId)}?$select=id`));
  }

  async proveGone({ client, externalId, evidence }: ProofContext): Promise<ProofVerdict> {
    const [, chatId, day] = CHAT_DAY_RE.exec(externalId) ?? [];
    if (chatId === undefined || day === undefined || this.excluded.has(chatId)) return { verdict: "no_access" };
    const walked = await this.walkDay(client, queuedChat(chatId, {}), day);
    // The chat answered, so a 404 of its messages says nothing about them.
    if ("response" in walked) return proofRefusal(walked.response) ?? { verdict: "postponed", why: `http_${walked.response.status}` };
    if (walked.items.length > 0) return { verdict: "alive" };
    return { verdict: walked.days > 0 || evidence === "explicit" ? "gone" : "no_access" };
  }

  /** One day of a chat, read whole. */
  private walkDay(client: ConnectorClient, chat: QueuedChat, day: string): Promise<Walked> {
    const lo = dayStartMs(day);
    return this.walk(client, { ...chat, detected: true, days: [day], lo: isoOf(lo), hi: isoOf(lo + DAY_MS) }, undefined);
  }

  /** Which days of a chat changed since its watermark, and the watermark to commit after. */
  private async detect(client: ConnectorClient, chat: QueuedChat, state: TeamsChatState): Promise<QueuedChat | { response: ConnectorResponse }> {
    const liveFloor = this.floorMs(state);
    const floor = this.renderFloorMs(state);
    const base = `/v1.0/chats/${enc(chat.id)}/messages?$top=`;
    const order = `&$orderby=${enc("lastModifiedDateTime desc")}`;
    // A chat quiet since before the live floor has no watermark. Once older days of it may be stored, what
    // changed since that floor is looked up, not all of it read down to the longer history's start.
    const known = state.marks[chatKey(chat.id)];
    const since = known ?? (floor < liveFloor ? state.floor : null);
    // A chat read for the first time starts at the live floor; what lies before it is the older load's.
    const lowest = known === undefined ? liveFloor : floor;
    const everything = (mark: string | null): QueuedChat => ({ ...chat, detected: true, mark, days: null, lo: isoOf(dayStartMs(dayOf(lowest))), hi: null });
    if (since === null) {
      const res = await graphGet(client, `${base}1${order}`, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
      if (res.class !== "ok") return { response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat messages response" } };
      const newest = (res.body.value as unknown[]).filter(isRecord)[0];
      const t = timeMs(newest?.lastModifiedDateTime);
      return everything(Number.isFinite(t) ? isoOf(t) : null);
    }
    let path: string | null = `${base}${PAGE_SIZE}${order}&$filter=${enc(`lastModifiedDateTime gt ${since}`)}`;
    let mark = Date.parse(since);
    const days = new Set<string>();
    for (let p = 0; path !== null; p++) {
      if (p >= MAX_DETECT_PAGES) return everything(isoOf(mark));
      const res = await graphGet(client, path, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
      if (res.class !== "ok") return { response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat messages response" } };
      for (const m of (res.body.value as unknown[]).filter(isRecord)) {
        const modified = timeMs(m.lastModifiedDateTime);
        if (Number.isFinite(modified) && modified > mark) mark = modified;
        const created = timeMs(m.createdDateTime);
        if (Number.isFinite(created) && created >= floor && created <= this.now() + DAY_MS) days.add(dayOf(created));
      }
      const next = res.body["@odata.nextLink"];
      path = next === undefined ? null : graphLinkPath(next);
      if (next !== undefined && path === null) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat messages next link" } };
    }
    const sorted = [...days].sort();
    return { ...chat, detected: true, mark: isoOf(mark), days: sorted, lo: sorted.length > 0 ? isoOf(dayStartMs(sorted[0]!)) : null, hi: null };
  }

  /** Walk the chat by creation time from `hi` (or its newest message) down to `lo`, rendering whole days. */
  private async walk(client: ConnectorClient, chat: QueuedChat, budget: ItemBudget | undefined): Promise<Walked> {
    const lo = Date.parse(chat.lo!);
    const order = `&$orderby=${enc("createdDateTime desc")}`;
    let path: string | null = `/v1.0/chats/${enc(chat.id)}/messages?$top=${PAGE_SIZE}${order}`
      + (chat.hi === null ? "" : `&$filter=${enc(`createdDateTime lt ${chat.hi}`)}`);
    const hiMs = chat.hi === null ? Number.POSITIVE_INFINITY : Date.parse(chat.hi);
    const byDay = new Map<string, Json[]>();
    let oldest = Number.POSITIVE_INFINITY;
    let ended = false;
    for (let p = 0; path !== null; p++) {
      // Past MAX_WALK_PAGES the walk stops at the first whole day it holds; a
      // single day longer than that is read on to its start, up to MAX_DAY_PAGES.
      if (p >= MAX_DAY_PAGES || (p >= MAX_WALK_PAGES && byDay.size >= 2)) break;
      const res = await graphGet(client, path, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
      if (res.class !== "ok") return { response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat messages response" } };
      for (const m of (res.body.value as unknown[]).filter(isRecord)) {
        const created = timeMs(m.createdDateTime);
        if (!Number.isFinite(created) || created >= hiMs) continue;
        oldest = Math.min(oldest, created);
        if (created < lo) {
          ended = true;
          continue;
        }
        const day = dayOf(created);
        const list = byDay.get(day);
        if (list === undefined) byDay.set(day, [m]);
        else list.push(m);
      }
      if (ended) break;
      const next = res.body["@odata.nextLink"];
      if (next === undefined) {
        ended = true;
        break;
      }
      path = graphLinkPath(next);
      if (path === null) return { response: { ...res, class: "challenge", body: null, error: "unexpected chat messages next link" } };
    }

    // Pages that held nothing below `hi`: nothing more to read.
    if (!Number.isFinite(oldest)) ended = true;
    const seen = [...byDay.keys()].sort().reverse();
    let complete = ended ? seen : seen.filter(d => oldest < dayStartMs(d));
    // One day of more than MAX_DAY_PAGES pages: its newest messages are stored rather than none.
    if (!ended && complete.length === 0 && seen.length > 0) complete = [seen.at(-1)!];
    const wanted = chat.days === null ? complete : complete.filter(d => chat.days!.includes(d));
    const room = Math.max(1, budget?.remaining ?? Number.POSITIVE_INFINITY);
    const stored = wanted.slice(0, room);
    const cut = stored.length < wanted.length || !ended;
    // Every day at or above this boundary has been decided this page.
    const boundary = !cut ? lo : stored.length < wanted.length ? dayStartMs(stored.at(-1)!) : dayStartMs(complete.at(-1) ?? dayOf(oldest));

    const items: SyncItem[] = [];
    const deletions: string[] = [];
    for (const day of stored) {
      const item = this.renderDay(chat, day, byDay.get(day) ?? []);
      if (item === null) deletions.push(`${chat.id}:${day}`);
      else items.push(item);
    }
    // A changed day that has no message left: its page goes.
    for (const day of chat.days ?? []) {
      const at = dayStartMs(day);
      if (at >= boundary && at < hiMs && !byDay.has(day)) deletions.push(`${chat.id}:${day}`);
    }
    return { items, deletions, days: byDay.size, finished: !cut, hi: cut ? isoOf(boundary) : null };
  }

  private toMessage(m: Json, self: string | null): ChatMessage | null {
    if (m.messageType !== "message" || m.deletedDateTime !== null && m.deletedDateTime !== undefined) return null;
    const id = str(m.id);
    const created = timeMs(m.createdDateTime);
    if (id === null || !Number.isFinite(created)) return null;
    const text = teamsMessageText(m.body, m.attachments);
    if (text === "") return null;
    const earlierText = teamsMessageText(m.body);
    const from = isRecord(m.from) ? m.from : {};
    const userFrom = isRecord(from.user) ? from.user : null;
    const app = isRecord(from.application) ? from.application : null;
    const shown = str(userFrom?.displayName) ?? str(app?.displayName);
    // A display name is outside text too, and lands on the page.
    const name = shown === null ? null : str(redactMeetingCredentials(shown).text.trim());
    const authorId = str(userFrom?.id);
    return {
      id,
      author: { name, email: null },
      ts: isoOf(created),
      text,
      ...(earlierText === text ? {} : { earlierText }),
      threadId: str(m.replyToId),
      ...(self === null ? {} : { fromSelf: authorId === self }),
      ...(app !== null && userFrom === null ? { bot: true } : {}),
    };
  }

  /** One chat day as a page, or null when no message of the day is left to show. */
  private renderDay(chat: QueuedChat, day: string, raw: Json[]): SyncItem | null {
    const self = this.selfId();
    const messages = raw.map(m => this.toMessage(m, self)).filter((m): m is ChatMessage => m !== null);
    if (messages.length === 0) return null;
    const others = [...new Set(messages.filter(m => m.fromSelf !== true && m.author.name !== null).map(m => m.author.name!))].sort();
    const name = chat.topic ?? (others.length > 0 ? others.slice(0, 3).join(", ") : "Teams chat");
    const version = shortHash([chat.topic ?? "", ...raw.map(m => `${str(m.id) ?? ""}@${str(m.lastModifiedDateTime) ?? ""}`).sort()].join("|"));
    const ctx: ConnectorContext = { service: TEAMS_CHAT_SERVICE, accountLabel: this.account.accountLabel ?? "", member: this.account.memberId ?? null, refScope: refScope(this.account.config) };
    try {
      const page = renderChatDay(ctx, {
        workspace: "teams", channelId: chat.id, channelName: name, day, messages, direct: chat.type === "oneOnOne" || chat.type === "group",
      });
      for (const loop of [page.loop, page.earlier?.loop]) {
        if (loop?.kind !== "chat" || chat.type === "oneOnOne" || self === null) continue;
        // In a group nobody waits on the owner in particular: only a message that names or answers them is to them.
        const toOwner = new Map(raw.map(m => [str(m.id), addressesOwner(m, self)]));
        const inOrder = [...messages].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
        loop.messages.forEach((m, i) => { m.toMe = m.mine || toOwner.get(inOrder[i]!.id) === true; });
      }
      // learn.microsoft.com/microsoftteams/platform, deep link to a message: the day's first one.
      const first = messages.reduce((a, b) => (Date.parse(b.ts) < Date.parse(a.ts) ? b : a));
      const context = encodeURIComponent(JSON.stringify({ contextType: "chat" }));
      return {
        ...syncItemFromPage(page, version, { enrich: true }),
        sourceUrl: `https://teams.microsoft.com/l/message/${encodeURIComponent(chat.id)}/${encodeURIComponent(first.id)}?context=${context}`,
      };
    } catch (e) {
      // The message can quote chat text; only the error's kind is kept.
      return { externalId: `${chat.id}:${day}`, version, failure: { code: "render_failed", message: `the chat day could not be rendered (${e instanceof Error ? e.name : "error"})` } };
    }
  }
}

export function teamsChatAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new ChatAdapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}
