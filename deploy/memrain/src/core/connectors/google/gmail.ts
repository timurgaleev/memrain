/**
 * The Gmail adapter: one stream per account, synced in two lanes that share
 * one cursor.
 *
 *   - The history anchor is taken first: before anything is listed, the
 *     mailbox's current `historyId` comes from `users.getProfile`. Mail that
 *     lands while the backfill runs is newer than the anchor, so the history
 *     feed replays it; nothing between the two is lost.
 *   - The walk drains a time window newest first with `messages.list`: the
 *     history window on the first sync (`config.gmail_history_days`, else
 *     `config.history_days`, default 90, never past mail retention), the
 *     window down to what was covered again when the history id has expired. Its query leaves out Spam, Trash, drafts and the Promotions
 *     and Social categories. One listing keeps its query and follows its page
 *     tokens; the cursor also keeps the oldest message settled so far, so a
 *     walk whose page token Google no longer takes starts a new listing below
 *     that floor instead of starting over. Listed messages are read per thread.
 *   - The history lane reads `history.list` from the anchor at the start of
 *     every run, current mail before the walk goes on. A record that only
 *     flips UNREAD or IMPORTANT, or takes a star away, is skipped: reading mail
 *     must not cost a thread read. A star put on is read, since it brings in a
 *     thread the bulk mail setting had left out. Every other touched thread is
 *     read again. A 404 on
 *     the anchor means Google no longer has that history (it keeps it for about
 *     a week): a new anchor is taken and the window is walked again, which
 *     rewrites nothing that did not change. A deletion during that gap is never
 *     reported, so the stored threads of the window that walk did not list are
 *     asked about by their ids (`relist`, proveGone).
 *     (developers.google.com/workspace/gmail/api/guides/sync)
 *
 * Nothing older than the window floor is ever stored: the floor is kept in
 * the cursor, and a thread a recent reply brings in keeps only its messages
 * from the floor on. The floor moves only when the Gmail window is widened,
 * and only through `config.gmail_history_days`, which the admin's Mail history
 * choice and `connectors gmail-widen --apply` write, both after a dry run. The shared `history_days` (the
 * calendar picker saves it) sets the first sync's window and never starts a
 * backfill:
 *
 *   - The cursor also keeps the oldest mail a listing has covered
 *     (`coveredLowMs`; a cursor written before it was kept reads its floor).
 *     When the window reaches more than a day below it and no walk is open, a
 *     backfill lists `[window, covered)` newest first, the same way the walk
 *     does. Meanwhile every thread read, the history lane's too, keeps its
 *     messages from the new window floor (`widenFloorMs`), so a reply to a
 *     backfilled thread never cuts it short again.
 *   - The floor itself drops only in the checkpoint that completes the
 *     backfill, together with `coveredLowMs`. (The Mail history choice raises
 *     that bound first when mail below it was deleted by age: gmail-widen.ts,
 *     reopenDeletedMail.) Code that predates these fields
 *     keeps the old floor and drops the rest, so after such a rollback the
 *     next run of this code finds the gap still uncovered and reopens it.
 *   - A backfilled thread carries the version `<historyId>:f<floor day>`: a
 *     thread already stored, with messages on both sides of the old floor,
 *     fails the engine's same-version skip and is rendered again with its
 *     older messages. It stays one item (its id is the thread id); if its
 *     first message moves it to another month's slug, the engine retires the
 *     old page.
 *   - Narrowing the window while a backfill is open ends it at what it has
 *     covered: `coveredLowMs` never moves up past mail a listing never read,
 *     and the floor drops no lower than the listing reached.
 *
 * A page of results (a listing page, or the threads one history page touched)
 * is handed to the engine in batches of at most BATCH_THREADS threads, never
 * more than one run may store (MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN): a batch
 * larger than the run cap could never reach its checkpoint, and every run
 * would read it again and stop at the same place.
 *
 * A thread is one page (render.ts renderMailThread), its version the thread's
 * `historyId`. Drafts, spam and trash never reach it. A thread whose every
 * message is in Trash or Spam is deleted: when it had a page, the page goes
 * through the upstream deletion path (a recoverable soft delete, under the
 * mass-delete guard). One Gmail does not find is missing, and asked about by
 * its id (proveGone); the mailbox is the account's own, so a 404 there, while
 * the mailbox itself answers, is a deletion. A thread with any other message
 * left (only drafts, only Promotions or Social, only mail below the floor)
 * exists: it gets no page, and one it already has stays. Attachments are
 * receipts only; nothing is downloaded. Every header and body is outside text.
 *
 * The account's own addresses are its label and its send-as aliases
 * (send-as.ts, refreshed at most daily on a run's first page): mail to an
 * alias is mail to the account. They decide reply state and who is linked,
 * never what a page says, so learning an alias rewrites no page.
 *
 * Size: a thread response past GMAIL_MAX_THREAD_BYTES is not read into
 * memory. The thread becomes a failed item held at once with the reason
 * `too_large` (the owner sees it among held items); it is never treated as
 * gone, so a page it already has stays as it is.
 *
 * Quota: Gmail meters 6,000 units a minute per user; a full thread read costs
 * 120 (developers.google.com/workspace/gmail/api/reference/quota), so the
 * Gmail client is paced by the provider (GMAIL_MIN_SPACING_MS). A rate limit
 * stops the run; the next one resumes from the cursor.
 */
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderMailThread } from "../render.ts";
import { applyNoneTier, hasStoredPage, knownPersonAddresses, mailTiersSetting, privateSendersFromEnv } from "../mail-tiers.ts";
import { accountMailDays, retentionDays } from "../retention.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { ownAddresses, refScope, SENDAS_ALIASES, type ConnectorContext, type MailMessage, type MailThread } from "../model.ts";
import type { PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import type { Engine } from "../../engine/interface.ts";
import { decodeEncodedWords } from "../mime-text.ts";
import { attachmentReceipts, calendarMethod, extractBody, isAutoSubmitted, parseAddress, parseAddressList, partHeader, type GmailMimePart } from "./gmail-mime.ts";
import { refreshSendAs, storedSendAs } from "./send-as.ts";

/** The account service this adapter syncs. */
export const GOOGLE_GMAIL_SERVICE = "gmail";
export const GMAIL_STREAM = "gmail";

const DAY_MS = 86_400_000;
export const DEFAULT_MAIL_HISTORY_DAYS = 90;
export const MAX_MAIL_HISTORY_DAYS = 3650;
/** Threads handed to the engine per page at most (fewer when the run cap is lower). */
export const BATCH_THREADS = 50;
const HISTORY_PAGE_SIZE = "100";
const DEFAULT_MAX_ITEMS_PER_RUN = 500;
const MAX_PENDING_THREADS = 1000;
/** A new walk's top: a little past now, so mail stamped by a clock slightly ahead is listed. */
const WALK_TOP_MARGIN_MS = 60_000;
const MAX_CURSOR_FIELD = 4096;
/** A thread response larger than this is not read; the thread is held instead. */
export const GMAIL_MAX_THREAD_BYTES = 10 * 1024 * 1024;
const API = "/gmail/v1/users/me";

/** Labels whose messages are never stored. */
const DROPPED_LABELS = new Set(["SPAM", "TRASH", "DRAFT"]);
/** Categories a thread is left out for when every message carries one. */
const EXCLUDED_CATEGORIES = new Set(["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"]);
/** Label flips that change nothing on the page; a star put on still counts (touchesPage). */
const VOLATILE_LABELS = new Set(["UNREAD", "STARRED", "IMPORTANT"]);
/** The account config key the admin's Mail history choice and `connectors gmail-widen --apply` write: the window a backfill widens to. */
export const GMAIL_HISTORY_DAYS = "gmail_history_days";

/** What every listing leaves out: Spam, Trash, drafts, Promotions and Social. */
export const GMAIL_LIST_EXCLUSIONS = "-in:spam -in:trash -in:draft -category:promotions -category:social";

type Json = Record<string, unknown>;

/**
 * A walk part-way through its window. `queryFloorMs` is the top of the
 * current listing and stays fixed while its page tokens are followed;
 * `resumeFloorMs` is the oldest listed message settled so far, where a new
 * listing starts when the token is refused.
 */
export interface GmailWalk {
  lowMs: number;
  queryFloorMs: number;
  resumeFloorMs: number;
  pageToken: string | null;
}

/** Threads a history page touched that are still to read, and where the history goes after them. */
export interface GmailPending {
  threads: string[];
  next: { page: string } | { historyId: string };
}

export interface GmailCursor {
  v: 1;
  historyId: string | null;
  /** A history listing part-way through its pages. */
  historyPage: string | null;
  pending: GmailPending | null;
  /** The window floor (ms): nothing older is stored. */
  floorMs: number | null;
  walk: GmailWalk | null;
  /** The oldest mail a listing has covered (ms); `floorMs` for a cursor written before it was kept. */
  coveredLowMs: number | null;
  /** While a backfill is open: the widened window's floor, which every thread read keeps its messages from. */
  widenFloorMs: number | null;
  /** The listing of a widened window below `coveredLowMs`, part-way through. */
  backfill: GmailWalk | null;
  /** The window is walked again because Google lost the history: since when, and how far back. Ends with the walk, in a reconcile. */
  relist?: { sinceMs: number; lowMs: number };
}

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

function field(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" && v !== "" && v.length <= MAX_CURSOR_FIELD ? v : undefined;
}

function ms(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** The stored cursor; null for none, or for one this version cannot read. */
export function parseGmailCursor(cursor: string | null): GmailCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1) return null;
  const historyId = field(raw.historyId);
  const historyPage = field(raw.historyPage);
  if (historyId === undefined || historyPage === undefined) return null;
  const floorMs = raw.floorMs === undefined || raw.floorMs === null ? null : ms(raw.floorMs);
  if (floorMs === null && raw.floorMs !== undefined && raw.floorMs !== null) return null;
  let pending: GmailPending | null = null;
  if (raw.pending !== undefined && raw.pending !== null) {
    const p = raw.pending;
    if (!isRecord(p) || !Array.isArray(p.threads) || p.threads.length > MAX_PENDING_THREADS || !isRecord(p.next)) return null;
    const threads = p.threads.map(field);
    if (threads.some(t => typeof t !== "string")) return null;
    const page = field(p.next.page);
    const hid = field(p.next.historyId);
    if (typeof page === "string") pending = { threads: threads as string[], next: { page } };
    else if (typeof hid === "string") pending = { threads: threads as string[], next: { historyId: hid } };
    else return null;
  }
  const walk = raw.walk === null ? null : parseWalk(raw.walk);
  if (walk === undefined) return null;
  // Fields added after the first cursors were written are optional.
  const backfill = raw.backfill === undefined || raw.backfill === null ? null : parseWalk(raw.backfill);
  const coveredLowMs = optionalMs(raw.coveredLowMs, floorMs);
  const widenFloorMs = optionalMs(raw.widenFloorMs, null);
  if (backfill === undefined || coveredLowMs === undefined || widenFloorMs === undefined) return null;
  const sinceMs = isRecord(raw.relist) ? ms(raw.relist.sinceMs) : null;
  const relistLow = isRecord(raw.relist) ? ms(raw.relist.lowMs) : null;
  return {
    v: 1, historyId, historyPage, pending, floorMs, walk, coveredLowMs, widenFloorMs, backfill,
    ...(sinceMs === null || relistLow === null ? {} : { relist: { sinceMs, lowMs: relistLow } }),
  };
}

function parseWalk(v: unknown): GmailWalk | undefined {
  if (!isRecord(v)) return undefined;
  const lowMs = ms(v.lowMs);
  const queryFloorMs = ms(v.queryFloorMs);
  const resumeFloorMs = ms(v.resumeFloorMs);
  const pageToken = field(v.pageToken);
  if (lowMs === null || queryFloorMs === null || resumeFloorMs === null || pageToken === undefined) return undefined;
  return { lowMs, queryFloorMs, resumeFloorMs, pageToken };
}

/** An optional ms field: `absent` when missing or null, undefined when unreadable. */
function optionalMs(v: unknown, absent: number | null): number | null | undefined {
  if (v === undefined || v === null) return absent;
  return ms(v) ?? undefined;
}

function configInt(config: Readonly<Record<string, unknown>> | undefined, key: string, min: number, max: number): number | null {
  const v = config?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** The account's Gmail window in days: `gmail_history_days`, else the shared `history_days`, else 90. */
export function gmailHistoryDays(config: Readonly<Record<string, unknown>> | undefined): number {
  return configInt(config, GMAIL_HISTORY_DAYS, 1, MAX_MAIL_HISTORY_DAYS) ?? configInt(config, "history_days", 1, MAX_MAIL_HISTORY_DAYS) ?? DEFAULT_MAIL_HISTORY_DAYS;
}

/**
 * The earliest mail an account keeps, in ms: its history window
 * (`historyDays`, else gmailHistoryDays), never past mail retention.
 */
export function gmailWindowLow(config: Readonly<Record<string, unknown>> | undefined, env: NodeJS.ProcessEnv, now: number, historyDays?: number): number {
  const days = historyDays ?? gmailHistoryDays(config);
  const keep = retentionDays("mail", accountMailDays(config), env);
  return now - (keep === null ? days : Math.min(days, keep)) * DAY_MS;
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

interface RawMessage {
  id: string;
  labelIds: string[];
  internalDateMs: number;
  payload: GmailMimePart | undefined;
}

function rawMessage(v: unknown): RawMessage | null {
  if (!isRecord(v)) return null;
  const id = str(v.id);
  const at = Number(v.internalDate);
  if (id === null || !Number.isSafeInteger(at) || at <= 0) return null;
  const labelIds = Array.isArray(v.labelIds) ? v.labelIds.filter((l): l is string => typeof l === "string") : [];
  return { id, labelIds, internalDateMs: at, payload: isRecord(v.payload) ? (v.payload as GmailMimePart) : undefined };
}

/** A Gmail message as the provider-neutral shape. */
export function normalizeGmailMessage(m: RawMessage): MailMessage {
  const p = m.payload;
  const { text, isHtml, pieces } = extractBody(p);
  const precedence = partHeader(p, "Precedence").trim().toLowerCase();
  return {
    id: m.id,
    messageIdHeader: str(partHeader(p, "Message-ID").trim()),
    subject: decodeEncodedWords(partHeader(p, "Subject")),
    from: parseAddress(partHeader(p, "From")) ?? { name: null, email: null },
    to: parseAddressList(partHeader(p, "To")),
    cc: parseAddressList(partHeader(p, "Cc")),
    date: new Date(m.internalDateMs).toISOString(),
    bodyText: isHtml ? null : text,
    bodyHtml: isHtml ? text : null,
    ...(pieces === undefined ? {} : { bodyPieces: pieces }),
    attachments: attachmentReceipts(p),
    listUnsubscribe: partHeader(p, "List-Unsubscribe") !== "",
    categories: m.labelIds.filter(l => l.startsWith("CATEGORY_")).map(l => l.slice("CATEGORY_".length).toLowerCase()),
    autoSubmitted: isAutoSubmitted(partHeader(p, "Auto-Submitted")),
    precedence: precedence === "" ? null : precedence,
    listId: partHeader(p, "List-Id") !== "",
    sent: m.labelIds.includes("SENT"),
    flagged: m.labelIds.includes("STARRED") || m.labelIds.includes("IMPORTANT"),
    replyTo: parseAddressList(partHeader(p, "Reply-To"), 10).map(a => a.email).filter((a): a is string => a !== null),
    calendarMethod: calendarMethod(p),
  };
}

/**
 * The thread as the brain keeps it: drafts, spam and trash dropped. Null when
 * nothing is left, or when every remaining message sits in Promotions or Social.
 */
export function normalizeGmailThread(threadId: string, messages: readonly unknown[], floorMs: number | null = null): { thread: MailThread; newestMs: number } | null {
  const kept = messages.map(rawMessage).filter((m): m is RawMessage => m !== null && !m.labelIds.some(l => DROPPED_LABELS.has(l))
    && (floorMs === null || m.internalDateMs >= floorMs));
  if (kept.length === 0 || kept.every(m => m.labelIds.some(l => EXCLUDED_CATEGORIES.has(l)))) return null;
  const labels = [...new Set(kept.flatMap(m => m.labelIds).filter(l => !VOLATILE_LABELS.has(l)))];
  return {
    thread: { threadId, messages: kept.map(normalizeGmailMessage), labels },
    newestMs: Math.max(...kept.map(m => m.internalDateMs)),
  };
}

/** Whether a message is in Trash or Spam, in any format Gmail answers in. */
function binned(m: unknown): boolean {
  return isRecord(m) && Array.isArray(m.labelIds) && (m.labelIds.includes("TRASH") || m.labelIds.includes("SPAM"));
}

/** Whether a history record changes anything a page shows. */
function touchesPage(rec: Json): boolean {
  if (Array.isArray(rec.messagesAdded) && rec.messagesAdded.length > 0) return true;
  if (Array.isArray(rec.messagesDeleted) && rec.messagesDeleted.length > 0) return true;
  for (const key of ["labelsAdded", "labelsRemoved"]) {
    const changes = rec[key];
    if (!Array.isArray(changes)) continue;
    for (const c of changes) {
      const ids = isRecord(c) && Array.isArray(c.labelIds) ? c.labelIds : [];
      if (ids.some(l => typeof l !== "string" || !VOLATILE_LABELS.has(l) || (key === "labelsAdded" && l === "STARRED"))) return true;
    }
  }
  return false;
}

/** The thread ids a history page touched, in order, skipping read-state-only records. */
function touchedThreads(records: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const rec of records) {
    if (!isRecord(rec) || !touchesPage(rec)) continue;
    for (const key of ["messages", "messagesAdded", "messagesDeleted", "labelsAdded", "labelsRemoved"]) {
      const arr = rec[key];
      if (!Array.isArray(arr)) continue;
      for (const m of arr) {
        const tid = isRecord(m) ? str(m.threadId) ?? (isRecord(m.message) ? str(m.message.threadId) : null) : null;
        if (tid !== null) out.add(tid);
      }
    }
  }
  return [...out];
}

type ThreadOutcome =
  | { kind: "item"; item: SyncItem; listedAt: number[] }
  /** Every message is in Trash or Spam. */
  | { kind: "gone" }
  /** Gmail's 404. */
  | { kind: "missing"; response: ConnectorResponse }
  /** It exists, with nothing to store: its page, if it has one, stays as it is. */
  | { kind: "left" }
  | { kind: "stop"; response: ConnectorResponse };

/** The ids of threads that gave no item, as a page reports them. */
type Unstored = Record<"deletions" | "missing" | "seen", string[]>;
const UNSTORED = { gone: "deletions", missing: "missing", left: "seen" } as const;

class Adapter implements SyncAdapter {
  /** The account's send-as aliases for this run (send-as.ts); the stored list until the run's first page refreshes it. */
  private aliases: string[];
  /** The most one run can store (the engine's `perRun`, narrower while the stream backfills); null when not given. */
  private perRun: number | null = null;

  constructor(
    private readonly account: SyncAccount,
    private readonly now: () => number,
    private readonly env: NodeJS.ProcessEnv,
    private readonly engine: Engine | null,
  ) {
    this.aliases = storedSendAs(account.config);
  }

  streams(): string[] {
    return (this.account.services ?? []).includes(GOOGLE_GMAIL_SERVICE) ? [GMAIL_STREAM] : [];
  }

  /** The earliest mail this account keeps, in ms: the history window, never past retention. */
  private windowLow(): number {
    return gmailWindowLow(this.account.config, this.env, this.now());
  }

  /**
   * The floor of a cursor written before the floor was kept: the
   * `gmail_history_days` window or the default, never the shared
   * `history_days`, which must not widen mail.
   */
  private legacyFloor(): number {
    const days = configInt(this.account.config, GMAIL_HISTORY_DAYS, 1, MAX_MAIL_HISTORY_DAYS) ?? DEFAULT_MAIL_HISTORY_DAYS;
    return gmailWindowLow(this.account.config, this.env, this.now(), days);
  }

  /** The floor a backfill may widen to: the `gmail_history_days` window, or null when that key is not set. */
  private widenLow(): number | null {
    const days = configInt(this.account.config, GMAIL_HISTORY_DAYS, 1, MAX_MAIL_HISTORY_DAYS);
    return days === null ? null : gmailWindowLow(this.account.config, this.env, this.now(), days);
  }

  /**
   * Threads per page handed to the engine: never more than one run, or one
   * day under the account's item cap, may store, so a run that settles a
   * fetched page whole goes over its caps by little.
   */
  private batch(): number {
    const n = Number((this.env.MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN ?? "").trim());
    const daily = this.account.itemCapDaily > 0 ? this.account.itemCapDaily : BATCH_THREADS;
    return Math.min(BATCH_THREADS, daily, Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_ITEMS_PER_RUN, this.perRun ?? BATCH_THREADS);
  }

  private newWalk(): GmailWalk {
    const top = this.now() + WALK_TOP_MARGIN_MS;
    return { lowMs: this.windowLow(), queryFloorMs: top, resumeFloorMs: top, pageToken: null };
  }

  async page(ctx: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const res = await this.nextPage(ctx);
    const st = res.ok && res.done ? parseGmailCursor(res.checkpoint) : null;
    if (!res.ok || !st?.relist) return res;
    const { relist, ...rest } = st;
    // A thread id names no container, so the service does: an account can hold calendar events and files beside its mail.
    return {
      ...res, checkpoint: JSON.stringify(rest),
      reconcile: { prefix: "", within: { connector: GOOGLE_GMAIL_SERVICE }, unseenSince: new Date(relist.sinceMs).toISOString(), activeSince: new Date(relist.lowMs).toISOString() },
    };
  }

  private async nextPage({ client, stream, cursor, page, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    if (stream !== GMAIL_STREAM) throw new Error(`gmail adapter has no stream ${stream}`);
    this.perRun = budget?.perRun ?? null;
    if (page === 0 && this.engine !== null) this.aliases = await refreshSendAs(client, this.engine, this.account, this.now());
    const st = parseGmailCursor(cursor);
    if (st === null || st.historyId === null) return this.anchor(client, st);
    if (st.pending !== null) return this.pendingPage(client, st, st.pending);
    if (page === 0 || st.historyPage !== null) return this.historyPage(client, st);
    if (st.walk !== null) return this.listPage(client, st, st.walk, "walk");
    if (st.backfill !== null || this.widened(st)) return this.backfillPage(client, st);
    return { ok: true, items: [], checkpoint: JSON.stringify(st), done: true };
  }

  /** Old mail: a widened window's backfill, and the walk of a first listing. The history, read first in every run, is new mail; so is the walk that replaces an expired one. */
  loadsOld(_stream: string, cursor: string | null, page: number): boolean | undefined {
    const st = parseGmailCursor(cursor);
    if (st === null || st.historyId === null) return undefined;
    if (st.pending !== null || page === 0 || st.historyPage !== null) return false;
    return st.walk !== null ? undefined : st.backfill !== null || this.widened(st);
  }

  /** Whether the cursor has listing work left after its history: a walk, a backfill, or a widened window. */
  private more(st: GmailCursor): boolean {
    return st.walk !== null || st.backfill !== null || this.widened(st);
  }

  /** The widened window reaches more than a day below what the listings have covered, and no backfill is open yet. */
  private widened(st: GmailCursor): boolean {
    const covered = st.coveredLowMs ?? st.floorMs;
    const low = this.widenLow();
    return st.backfill === null && covered !== null && low !== null && low < covered - DAY_MS;
  }

  /**
   * The cursor with its backfill planned against the current window: opened
   * below `coveredLowMs`, carried lower when the window widened again,
   * re-listed from where it stands when the window narrowed, or closed at
   * what it covered when the window no longer reaches below that.
   */
  private planBackfill(st: GmailCursor): GmailCursor {
    // Without `gmail_history_days` an open backfill has no window left: it closes at what it covered.
    const low = this.widenLow() ?? this.now();
    const b = st.backfill;
    if (b === null) {
      const covered = st.coveredLowMs ?? st.floorMs ?? low;
      return { ...st, widenFloorMs: low, backfill: { lowMs: low, queryFloorMs: covered, resumeFloorMs: covered, pageToken: null } };
    }
    const relist = (lowMs: number): GmailWalk => ({ lowMs, queryFloorMs: b.resumeFloorMs, resumeFloorMs: b.resumeFloorMs, pageToken: null });
    if (low > b.lowMs + DAY_MS) return low >= b.resumeFloorMs ? this.closeBackfill(st, b.resumeFloorMs) : { ...st, widenFloorMs: low, backfill: relist(low) };
    if (low < b.lowMs - DAY_MS) return { ...st, widenFloorMs: Math.min(st.widenFloorMs ?? low, low), backfill: relist(low) };
    return st;
  }

  /**
   * The checkpoint that ends a backfill having listed mail down to
   * `coveredTo`: the floor and the covered bound drop to it, and neither
   * ever moves up.
   */
  private closeBackfill(st: GmailCursor, coveredTo: number): GmailCursor {
    const covered = st.coveredLowMs ?? st.floorMs;
    return {
      ...st,
      backfill: null,
      widenFloorMs: null,
      coveredLowMs: covered === null ? coveredTo : Math.min(covered, coveredTo),
      floorMs: st.floorMs === null ? coveredTo : Math.min(st.floorMs, coveredTo),
    };
  }

  private async backfillPage(client: ConnectorClient, st: GmailCursor): Promise<PageResult> {
    const planned = this.planBackfill(st);
    if (planned.backfill === null) return { ok: true, items: [], checkpoint: JSON.stringify(planned), done: !this.more(planned) };
    return this.listPage(client, planned, planned.backfill, "backfill");
  }

  /** The history anchor, taken before anything is listed; a walk of the window follows. */
  private async anchor(client: ConnectorClient, st: GmailCursor | null): Promise<PageResult> {
    const res = await client.get(`${API}/profile`);
    if (res.class !== "ok") return { ok: false, response: res };
    const historyId = isRecord(res.body) ? str(res.body.historyId) : null;
    if (historyId === null || historyId.length > MAX_CURSOR_FIELD) return invalid(res, "profile");
    const floorMs = st?.floorMs ?? this.windowLow();
    const next: GmailCursor = {
      v: 1, historyId, historyPage: null, pending: null, floorMs, walk: st?.walk ?? this.newWalk(),
      coveredLowMs: st?.coveredLowMs ?? floorMs, widenFloorMs: st?.widenFloorMs ?? null, backfill: st?.backfill ?? null,
    };
    return { ok: true, items: [], checkpoint: JSON.stringify(next), done: false };
  }

  /** Read up to one batch of `threads`: what became of each, or the response that stopped it. */
  private async readBatch(client: ConnectorClient, st: GmailCursor, threads: readonly string[]): Promise<{ items: SyncItem[] } & Unstored | { stop: ConnectorResponse }> {
    const items: SyncItem[] = [];
    const unstored: Unstored = { deletions: [], missing: [], seen: [] };
    for (const tid of threads) {
      const out = await this.readThread(client, st, tid, true);
      if (out.kind === "stop") return { stop: out.response };
      if (out.kind === "item") items.push(out.item);
      else unstored[UNSTORED[out.kind]].push(tid);
    }
    return { items, ...unstored };
  }

  /** The cursor once a history page's threads are all read. */
  private afterHistory(st: GmailCursor, next: GmailPending["next"]): { cursor: GmailCursor; done: boolean } {
    if ("page" in next) return { cursor: { ...st, historyPage: next.page, pending: null }, done: false };
    const cursor: GmailCursor = { ...st, historyId: next.historyId, historyPage: null, pending: null };
    return { cursor, done: !this.more(cursor) };
  }

  /** The next batch of threads a history page touched. */
  private async pendingPage(client: ConnectorClient, st: GmailCursor, pending: GmailPending): Promise<PageResult> {
    const take = pending.threads.slice(0, this.batch());
    const rest = pending.threads.slice(take.length);
    const read = await this.readBatch(client, st, take);
    if ("stop" in read) return { ok: false, response: read.stop };
    if (rest.length > 0) {
      return { ok: true, ...read, checkpoint: JSON.stringify({ ...st, pending: { threads: rest, next: pending.next } }), done: false };
    }
    const after = this.afterHistory(st, pending.next);
    return { ok: true, ...read, checkpoint: JSON.stringify(after.cursor), done: after.done };
  }

  private async historyPage(client: ConnectorClient, st: GmailCursor): Promise<PageResult> {
    const path = (pageToken: string | null) => {
      const q = new URLSearchParams({ startHistoryId: st.historyId!, maxResults: HISTORY_PAGE_SIZE });
      if (pageToken !== null) q.set("pageToken", pageToken);
      return `${API}/history?${q.toString()}`;
    };
    let res = await client.get(path(st.historyPage));
    if (st.historyPage !== null && res.status === 400) res = await client.get(path(null));
    if (res.status === 404) return this.expired(client, st);
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || (res.body.history !== undefined && !Array.isArray(res.body.history))) return invalid(res, "history");

    const touched = touchedThreads((res.body.history ?? []) as unknown[]);
    if (touched.length > MAX_PENDING_THREADS || touched.some(t => t.length > MAX_CURSOR_FIELD)) return invalid(res, "history (too many threads on one page)");
    const nextPage = str(res.body.nextPageToken);
    if (nextPage !== null && nextPage.length > MAX_CURSOR_FIELD) return invalid(res, "history (page token too long)");
    const historyId = str(res.body.historyId) ?? st.historyId;
    if (historyId === null || historyId.length > MAX_CURSOR_FIELD) return invalid(res, "history (no history id)");
    const next: GmailPending["next"] = nextPage !== null ? { page: nextPage } : { historyId };
    // The threads go through pendingPage in batches the run cap can settle.
    return this.pendingPage(client, { ...st, historyPage: null }, { threads: touched, next });
  }

  /** Google no longer has the history after the anchor: anchor anew and walk the window again. */
  private async expired(client: ConnectorClient, st: GmailCursor): Promise<PageResult> {
    const res = await client.get(`${API}/profile`);
    if (res.class !== "ok") return { ok: false, response: res };
    const historyId = isRecord(res.body) ? str(res.body.historyId) : null;
    if (historyId === null || historyId.length > MAX_CURSOR_FIELD) return invalid(res, "profile");
    // The history after the old anchor is gone, threads it named included.
    // An open backfill and the covered bound carry over: the walk relists the
    // window down to what was covered, and the backfill (open, or opened
    // after it for a widened window) lists the rest, so no thread is read twice.
    const floorMs = st.floorMs ?? this.legacyFloor();
    const coveredLowMs = st.coveredLowMs ?? floorMs;
    const walk = this.newWalk();
    const lowMs = Math.max(walk.lowMs, coveredLowMs);
    const next: GmailCursor = { ...st, historyId, historyPage: null, pending: null, floorMs, coveredLowMs, walk: { ...walk, lowMs }, relist: { sinceMs: this.now(), lowMs } };
    return { ok: true, items: [], checkpoint: JSON.stringify(next), done: false };
  }

  /**
   * Where a thread read keeps messages from: the cursor's floor (legacyFloor
   * for a cursor written before it was kept), or the widened floor while a
   * backfill is open.
   */
  private floorOf(st: GmailCursor): number {
    const floor = st.floorMs ?? this.legacyFloor();
    return st.widenFloorMs === null ? floor : Math.min(floor, st.widenFloorMs);
  }

  private listPath(walk: GmailWalk): string {
    const q = new URLSearchParams({
      maxResults: String(this.batch()),
      q: `after:${Math.floor(walk.lowMs / 1000)} before:${Math.ceil(walk.queryFloorMs / 1000)} ${GMAIL_LIST_EXCLUSIONS}`,
    });
    if (walk.pageToken !== null) q.set("pageToken", walk.pageToken);
    return `${API}/messages?${q.toString()}`;
  }

  /** One listing page of the walk, or of the backfill, and the threads it names. */
  private async listPage(client: ConnectorClient, st: GmailCursor, start: GmailWalk, lane: "walk" | "backfill"): Promise<PageResult> {
    let walk = start;
    let res = await client.get(this.listPath(walk));
    if (walk.pageToken !== null && res.status === 400) {
      // A page token Google no longer takes: a new listing below what is settled.
      walk = { ...walk, queryFloorMs: walk.resumeFloorMs, pageToken: null };
      res = await client.get(this.listPath(walk));
    }
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || (res.body.messages !== undefined && !Array.isArray(res.body.messages))) return invalid(res, "messages");
    const listed = new Map<string, Set<string>>();
    for (const m of (res.body.messages ?? []) as unknown[]) {
      const id = isRecord(m) ? str(m.id) : null;
      const tid = isRecord(m) ? str(m.threadId) : null;
      if (id === null || tid === null) continue;
      if (!listed.has(tid)) listed.set(tid, new Set());
      listed.get(tid)!.add(id);
    }

    const items: SyncItem[] = [];
    const unstored: Unstored = { deletions: [], missing: [], seen: [] };
    let oldest = walk.resumeFloorMs;
    const suffix = lane === "backfill" ? `:f${Math.floor((st.widenFloorMs ?? walk.lowMs) / DAY_MS)}` : undefined;
    for (const [tid, ids] of listed) {
      const out = await this.readThread(client, st, tid, false, ids, suffix);
      if (out.kind === "stop") return { ok: false, response: out.response };
      if (out.kind === "item") {
        items.push(out.item);
        for (const at of out.listedAt) oldest = Math.min(oldest, at);
      } else unstored[UNSTORED[out.kind]].push(tid);
    }

    const nextPage = str(res.body.nextPageToken);
    if (nextPage !== null && nextPage.length > MAX_CURSOR_FIELD) return invalid(res, "messages (page token too long)");
    const nextWalk: GmailWalk | null = nextPage === null ? null : { ...walk, resumeFloorMs: oldest, pageToken: nextPage };
    const next: GmailCursor = lane === "walk"
      ? { ...st, walk: nextWalk }
      : nextWalk === null ? this.closeBackfill(st, walk.lowMs) : { ...st, backfill: nextWalk };
    return { ok: true, items, ...unstored, checkpoint: JSON.stringify(next), done: !this.more(next) };
  }

  /** One held thread by its id, kept from the floor its cursor holds. */
  async refetch({ client, externalId, cursor }: RefetchContext): Promise<RefetchResult | null> {
    const st = parseGmailCursor(await cursor(GMAIL_STREAM));
    if (st === null) return null;
    const out = await this.readThread(client, st, externalId, true);
    if (out.kind === "item") return { kind: "item", item: out.item };
    if (out.kind === "gone") return { kind: "deleted" };
    if (out.kind === "left") return { kind: "released" };
    // Gmail's own 404 and nothing else: missing, and asked about by proveGone.
    return out.kind === "missing" && proofRefusal(out.response) === null ? { kind: "missing" } : { kind: "failed", response: out.response };
  }

  /** The mailbox itself. */
  async proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    return containerOpen(await client.get(`${API}/profile`));
  }

  async proveGone({ client, externalId }: ProofContext): Promise<ProofVerdict> {
    const res = await client.get(`${API}/threads/${encodeURIComponent(externalId)}?format=minimal`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    if (res.class !== "ok") return { verdict: "gone" };
    if (!isRecord(res.body) || res.body.id !== externalId || !Array.isArray(res.body.messages) || res.body.messages.length === 0) return { verdict: "postponed", why: "unreadable" };
    return { verdict: res.body.messages.every(binned) ? "gone" : "alive" };
  }

  /**
   * Read one thread. `fromHistory` threads older than the window are left
   * alone unless they are deleted (a stored page may still need deleting).
   * `versionSuffix` marks a backfill read (see the header).
   */
  private async readThread(
    client: ConnectorClient, st: GmailCursor, threadId: string, fromHistory: boolean, listedIds?: Set<string>, versionSuffix?: string,
  ): Promise<ThreadOutcome> {
    const res = await client.get(`${API}/threads/${encodeURIComponent(threadId)}?format=full`, { maxBytes: GMAIL_MAX_THREAD_BYTES });
    if (res.tooLarge === true) {
      const message = `the thread is larger than ${GMAIL_MAX_THREAD_BYTES / (1024 * 1024)} MiB and was not read`;
      return { kind: "item", item: { externalId: threadId, version: null, failure: { code: "too_large", message, holdNow: true } }, listedAt: [] };
    }
    if (res.status === 404) return { kind: "missing", response: res };
    if (res.class !== "ok") return { kind: "stop", response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.messages)) return { kind: "stop", response: { ...res, class: "challenge", body: null, error: "unexpected thread response" } };
    const historyId = str(res.body.historyId);
    const version = historyId !== null && versionSuffix !== undefined ? `${historyId}${versionSuffix}` : historyId;
    const messages = res.body.messages as unknown[];
    // An unreadable message must not read as a deleted thread.
    if (messages.length === 0 || messages.some(m => rawMessage(m)?.payload === undefined)) {
      return { kind: "stop", response: { ...res, class: "challenge", body: null, error: "unexpected thread response" } };
    }
    const normalized = normalizeGmailThread(threadId, messages, this.floorOf(st));
    if (normalized === null) return { kind: messages.every(binned) ? "gone" : "left" };
    if (fromHistory && normalized.newestMs < this.windowLow()) return { kind: "left" };
    const listedAt = listedIds === undefined
      ? []
      : messages.map(rawMessage).filter((m): m is RawMessage => m !== null && listedIds.has(m.id)).map(m => m.internalDateMs);
    const label = this.account.accountLabel ?? "";
    const own = ownAddresses(label, { ...this.account.config, [SENDAS_ALIASES]: this.aliases });
    const tiers = mailTiersSetting(this.account.config);
    const ctx: ConnectorContext = {
      service: "gmail", accountLabel: label, ownAddresses: own, member: this.account.memberId ?? null, refScope: refScope(this.account.config),
      privateSenders: privateSendersFromEnv(this.env), mailTiers: tiers,
      ...(tiers === "none" && this.engine ? { knownAddresses: await knownPersonAddresses(this.engine, normalized.thread.messages) } : {}),
    };
    try {
      const page = renderMailThread(ctx, normalized.thread);
      const stored = page.truth["ingest_tier"] === "none" && this.engine !== null && await hasStoredPage(this.engine, this.account.id, threadId);
      const skip = applyNoneTier(page, version, stored);
      if (skip) return { kind: "item", item: skip, listedAt };
      const item = syncItemFromPage(page, version, { enrich: true });
      return { kind: "item", item: item.enrich ? { ...item, enrich: { ...item.enrich, ownAddresses: own } } : item, listedAt };
    } catch (e) {
      // The message can quote mail text; only the error's kind is kept.
      return { kind: "item", item: { externalId: threadId, version, failure: { code: "render_failed", message: `the thread could not be rendered (${e instanceof Error ? e.name : "error"})` } }, listedAt };
    }
  }
}

export function googleGmailAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}
