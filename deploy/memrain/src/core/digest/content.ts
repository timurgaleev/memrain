/**
 * What one person's morning digest says: today's calendar, the promises they
 * have not kept yet, and what waits on them, read only from what that person
 * may read now (core/chat/chat-access.ts chatOwnerAccess: the read set after
 * isolation, the folder rules, owner-only and member lineage), and written
 * as English Telegram HTML (parse_mode HTML) within one Telegram message.
 * Every string from outside (names, subjects, reasons, event titles) is
 * HTML-escaped: it is untrusted mail and calendar text.
 *
 * With the reply judge switched on (MEMRAIN_LOOPS_REPLY_JUDGE) the promise and
 * waiting sections list the loops it found needed for their current state;
 * loops it closed are gone. Loops it has not checked yet are one count line
 * while it can still ask about them (loops/daemon.ts replyJudgeActive), and
 * are listed after the checked ones as "not checked" when it cannot: daemon
 * off, source paused, no money left today, or its last call there failed or
 * was unreadable. Its reason is shown only to the operator, since it can rest
 * on a page another reader may not see (any more). With
 * the switch off every open loop is listed. Today's calendar leaves out the events the
 * owner declined and the ones the owner neither organizes nor attends.
 *
 * "Today" is a local day of the reader's digest time zone (their own, else
 * the brain's; core/digest/daemon.ts), so it is 23 or 25 hours long on a DST
 * change. A promise is a reminder on the day it turns 3 and 7 days old.
 *
 * On top, when a model advises this person (core/digest/advice.ts writes it an
 * hour before, advice-store.ts reads it back): up to three things to do first
 * today, each resting on loops the other lists then leave out, and a line of
 * preparation under a meeting. Without it the digest is as it was.
 *
 * Short on purpose: at most DIGEST_ITEMS numbered items in all, what waits
 * first, then today's calendar. A promise that names nobody and has no due date
 * is not in it, nor is what the reader postponed. Where room is left it asks
 * once about promises nobody followed up ("Still open?") before they are set
 * aside (loops/freshness.ts), at most DIGEST_ASKS a day. What it could not
 * read, or an account that stopped syncing, it says in one line.
 *
 * Free: bounded queries, no model call and no network here.
 */
import type { Engine } from "../engine/interface.ts";
import type { ChatOwnerAccess } from "../chat/chat-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { andFolderPage, andFolderSlug } from "../folder-access.ts";
import { andSourceScope, type SourceScope } from "../source-scope.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { addDays, localDateTime, localDayStart } from "../daemons/cron.ts";
import { allDayEventSql, digestLoops, LOOPS_MAX_SYNC_AGE_HOURS, notDiaryPageSql, REOPENED_REASON, syncFreshness, type DigestLoopRow, type PromiseSection } from "../loops/store.ts";
import { providerName } from "../connectors/revocations.ts";
import { unreadablePages } from "../loops/extract.ts";
import { ASK_WAIT_DAYS } from "../loops/freshness.ts";
import { holderSql } from "../speaker-owner.ts";
import { replyJudgeActive, replyJudgeEnabled } from "../loops/daemon.ts";
import { shownReason } from "../loops/reply-judge.ts";
import { isLoopSignals, type CalendarLoopSignals } from "../loops/signals.ts";
import { adviceToShow, type AdviceItem } from "./advice-store.ts";
import { cutText, TELEGRAM_MESSAGE_MAX } from "../telegram/reply.ts";

/** Calendar events listed; the rest is counted. */
export const DIGEST_TOP = 5;
/** Numbered items in one digest, all sections together; the rest is counted. */
export const DIGEST_ITEMS = 7;
/** What waits on the reader keeps at least this many of them beside a long list of promises. */
const WAITING_MIN = 3;
/** Promises one digest asks "Still open?" about. */
export const DIGEST_ASKS = 3;
/** A promise is a reminder on the days it turns this old. */
export const REMIND_AFTER_DAYS: readonly number[] = [3, 7];
/** Rows one page of calendar events or of loops (per section) reads. */
const PAGE_ROWS = 200;
/**
 * Pages one digest reads at most. Rows its reader may not see are dropped
 * page by page, so they never push visible ones out of a page or into a
 * count.
 * shortcut: two limits. (1) Past PAGE_ROWS × MAX_PAGES = 2,000 rows in one
 * list the rest is neither listed nor counted. (2) Pages are ranked per query
 * (OFFSET), so a loop opened or closed between two page reads can shift the
 * ranks and be skipped or seen twice (twice is deduplicated by id or thread).
 * Revisit if a single list passes 2,000 rows or digests take > 10 min across
 * all recipients: then test visibility in SQL and read in one keyset pass.
 */
const MAX_PAGES = 10;
const LINE_MAX = 160;

export interface DigestEvent {
  /** The start that falls today: the event's own, or one of its series' occurrences. */
  at: string;
  /** The event is a date, not a time; `at` is that date's UTC midnight. */
  allDay: boolean;
  title: string;
  organizer: string | null;
  /** What to have ready for it, in the advice's words. */
  prep?: string;
}

export interface DigestLoop {
  /** The open loop's id; the digest's buttons and replies act on it. Absent in a digest built by hand. */
  id?: number;
  /** The loop's source, so the sender knows which items its reader may act on. */
  sourceId?: string;
  summary: string;
  /** The counterparty's label as stored ("Name <addr>"), for the item's bold name; absent: the summary is shown as is. */
  counterparty?: string | null;
  loopType: string;
  openedAt: string;
  /** When it was said, for a promise: a conversation can be read long after. */
  saidAt?: string;
  /** Due today or before. */
  dueNow?: boolean;
  /** The reader postponed it to a day that has come. */
  postponed?: boolean;
  dueAt: string | null;
  /** `dueAt` is a day (its UTC midnight), not a time: the same day in every time zone. */
  dueIsDate?: boolean;
  remind: boolean;
  /** Why the reply judge kept it, as the owner reads it; null without a verdict. */
  reason?: string | null;
  /** The reply judge has not checked it and cannot now. */
  unchecked?: boolean;
  /** The advice's words for it, when it is one of the things to do first. */
  advice?: Pick<AdviceItem, "do" | "why" | "minutes">;
}

export interface DigestData {
  /** Today's priorities, chosen by the morning advice; in none of the lists and totals below. */
  first?: DigestLoop[];
  events: DigestEvent[];
  eventsTotal: number;
  promises: DigestLoop[];
  promisesTotal: number;
  waiting: DigestLoop[];
  waitingTotal: number;
  /** Of `promisesTotal` and `waitingTotal`, the items the reply judge has not checked and cannot now. */
  notChecked?: number;
  /** Open promises and waiting items the reply judge has yet to check: in neither list nor total. */
  unchecked?: number;
  /** Promises nobody followed up, the oldest first: asked about once. */
  ask?: DigestLoop[];
  /** Open promises without a person or a date: in no list and no total. */
  unnamed?: number;
  /** Conversations given up on since yesterday: no reading of them gave a usable answer. */
  unread?: number;
  /** Mail, chat or calendar accounts of the reader without a clean sync for a day. */
  behind?: Array<{ provider: string; since: string | null }>;
}

interface CalendarRow { page_slug: string; thread_ref: string; signals: unknown; all_day: boolean }

/**
 * Whether the owner takes part in an event: not declined, and the organizer
 * or an attendee. An event with no organizer (a personal entry some providers
 * send without one) counts as the owner's own.
 */
export function ownerAttends(s: CalendarLoopSignals): boolean {
  if (s.myResponse === "declined") return false;
  return s.organizerMine || s.organizer === null || s.myResponse !== null;
}

/**
 * Today's calendar events in `scope`, not cancelled, all-day first then by
 * start, each event once. A timed event is today's by its instant in the
 * reader's day, an all-day one by its date, whatever the time zone.
 */
async function todaysEvents(
  engine: Engine, scope: SourceScope, date: string, from: string, to: string, excludeDiary: boolean, offset: number, forModel: boolean,
): Promise<{ events: Array<DigestEvent & { slug: string; thread: string }>; full: boolean }> {
  const midnight = `${date}T00:00:00.000Z`;
  const params: unknown[] = [from < midnight ? from : midnight, from, to, midnight];
  const today = (at: string) => `((${at}) COLLATE "C" >= $2::text AND (${at}) COLLATE "C" < $3::text OR (${at}) = $4::text)`;
  const r = await engine.query<CalendarRow>(
    // ISO instants in UTC compare as text; "C" keeps that byte order whatever the database collation.
    `SELECT t.page_slug, t.thread_ref, t.signals, ${allDayEventSql("t", "p")} AS all_day
       FROM loop_threads t JOIN pages p ON p.slug = t.page_slug AND p.deleted_at IS NULL
      WHERE t.kind = 'calendar' AND t.last_activity_at >= $1::timestamptz
        AND COALESCE(t.signals->>'status', '') <> 'cancelled'
        AND (${today("t.signals->>'start'")}
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                          CASE WHEN jsonb_typeof(t.signals->'occurrences') = 'array' THEN t.signals->'occurrences' ELSE '[]'::jsonb END) AS o(at)
                         WHERE ${today("o.at")}))${excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${forModel ? ` AND ${modelReadablePageSql("p")}` : ""}${andSourceScope("t.source_id", scope, params)}${andFolderSlug("t.source_id", "t.page_slug")}${andFolderPage("t.page_slug")}
      ORDER BY t.thread_ref, t.page_slug
      LIMIT ${PAGE_ROWS} OFFSET ${Math.max(0, Math.trunc(offset))}`,
    params,
  );
  const events: Array<DigestEvent & { slug: string; thread: string }> = [];
  for (const row of r.rows) {
    const s = typeof row.signals === "string" ? JSON.parse(row.signals) as unknown : row.signals;
    if (!isLoopSignals(s) || s.kind !== "calendar" || s.status === "cancelled" || !ownerAttends(s)) continue;
    const allDay = row.all_day === true;
    const at = [s.start, ...(s.occurrences ?? [])].filter(t => (allDay ? t === midnight : t >= from && t < to)).sort()[0];
    if (at === undefined) continue;
    events.push({ at, allDay, title: s.title, organizer: s.organizerMine ? null : s.organizer, slug: row.page_slug, thread: row.thread_ref });
  }
  return { events, full: r.rows.length === PAGE_ROWS };
}

/** A day's event with its thread's reference, which every account's copy of it shares. */
export type DayEvent = DigestEvent & { thread: string };

/**
 * The events of local day `date` in `tz` that the holder of `access` may see,
 * all-day ones first, then by start; `forModel` leaves out pages no model may
 * read. Runs under the isolation its caller entered.
 */
export async function dayEvents(engine: Engine, access: ChatOwnerAccess, scope: SourceScope, date: string, tz: string, forModel = false): Promise<DayEvent[]> {
  const [from, to] = dayWindow(date, tz);
  // One event per thread (an event two accounts see is one), from the first page of it this reader may see.
  const byThread = new Map<string, DayEvent>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const { events, full } = await todaysEvents(engine, scope, date, from, to, access.remote, page * PAGE_ROWS, forModel);
    const closed = await closedPageSlugs(engine, events.map(e => e.slug), access.remote);
    for (const { slug, ...ev } of events) if (!closed.has(slug) && !byThread.has(ev.thread)) byThread.set(ev.thread, ev);
    if (!full) break;
  }
  return [...byThread.values()].sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.at.localeCompare(b.at) || a.title.localeCompare(b.title));
}

/**
 * What may be missing from this digest: conversations given up on in the last day, and the reader's own accounts that
 * stopped syncing (a member's belong to that member alone). A failure costs the line, never the digest.
 */
async function gaps(
  engine: Engine, scope: SourceScope, reader: { member: string | null; ownerMember: string | null } | undefined, now: Date,
): Promise<Pick<DigestData, "unread" | "behind">> {
  if (reader === undefined) return {};
  try {
    const params: unknown[] = [reader.member ?? reader.ownerMember];
    const holder = holderSql("s.id");
    const own = (await engine.query<{ id: string }>(
      `SELECT s.id FROM sources s WHERE (${reader.member === null ? `${holder} IS NULL OR ` : ""}${holder} = $1::text)${andSourceScope("s.id", scope, params)}`, params,
    )).rows.map((x) => x.id);
    if (own.length === 0) return {};
    const sync = await syncFreshness(engine, own, now, LOOPS_MAX_SYNC_AGE_HOURS);
    const behind = new Map(sync.stale.map((a) => [a.provider, { provider: a.provider, since: a.last_success_at }]));
    return { unread: await unreadablePages(engine, own, new Date(now.getTime() - 86_400_000).toISOString()), behind: [...behind.values()] };
  } catch (e) {
    console.error(`[digest] gaps: ${e instanceof Error ? e.name : "error"}`);
    return {};
  }
}

/** The `[from, to)` instants of local day `date` in `tz`. */
export function dayWindow(date: string, tz: string): [string, string] {
  return [localDayStart(date, tz).toISOString(), localDayStart(addDays(date, 1), tz).toISOString()];
}

/**
 * The digest of the chat owner whose current access is `access`, for local
 * day `date` in `tz`. Every read runs under that owner's isolation and folder
 * rules and within its read set; what a non-owner may not see by owner-only
 * or member lineage is dropped from the lists and the counts, and a member
 * never gets a diary page's loop or event (as a member's chat never reads one).
 */
export async function readDigest(
  engine: Engine, access: ChatOwnerAccess, date: string, tz: string, opts: { reader?: string | null; now?: Date } = {},
): Promise<DigestData> {
  if (!access.live) return { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 };
  const judged = replyJudgeEnabled();
  const now = opts.now ?? new Date();
  // A promise read out of a conversation is its source's person's own: the reader's digest lists only theirs.
  const reader = opts.reader === undefined ? undefined : { member: opts.reader, ownerMember: opts.reader === null ? await ownerMemberId(engine) : null };
  const advice = opts.reader === undefined ? null : await adviceToShow(engine, opts.reader, date).catch((e: unknown) => {
    // The day's lists matter more than the advice on top of them.
    console.error(`[digest] advice: ${e instanceof Error ? e.name : "error"}`);
    return null;
  });
  return runWithIsolation(access.isolation, access.folder, async () => {
    const scope = access.readSources;
    const [from, to] = dayWindow(date, tz);
    const shownEvents = await dayEvents(engine, access, scope, date, tz);

    const remindWindows = REMIND_AFTER_DAYS.map(d => dayWindow(addDays(date, -d), tz));
    const readLoops = async (unnamed: boolean): Promise<Map<number, DigestLoopRow>> => {
      const loops = new Map<number, DigestLoopRow>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const offset = page * PAGE_ROWS;
        const rows = await digestLoops(engine, scope, { cap: PAGE_ROWS, offset, remindWindows, excludeDiary: access.remote, judged, unnamed, ...(reader ? { reader, ask: { now, since: from } } : {}) });
        const closed = await closedPageSlugs(engine, rows.map(l => l.page_slug).filter((s): s is string => s !== null), access.remote);
        for (const l of rows) if ((l.page_slug === null || !closed.has(l.page_slug)) && !advice?.covered.has(l.id)) loops.set(l.id, l);
        if (!rows.some(l => l.rank === offset + PAGE_ROWS)) break;
      }
      return loops;
    };
    const loops = await readLoops(false);
    const unnamed = (await readLoops(true)).size;
    // An unchecked loop waits for the judge only where the judge can still ask; elsewhere, and where its last call
    // gave no verdict, it is listed as it is. A failed call ends the run early, so it stands for its whole source.
    const pending = new Set<string>();
    const unchecked = [...loops.values()].filter(l => !l.checked);
    const failed = new Set([...loops.values()].filter(l => l.judgeFailed).map(l => l.source_id));
    for (const source of new Set(unchecked.map(l => l.source_id))) {
      if (!failed.has(source) && await replyJudgeActive(engine, process.env, source)) pending.add(source);
    }
    const listed = [...loops.values()].filter(l => l.checked || !pending.has(l.source_id));
    // Counted after the visibility test, so "and N more" never counts a row this reader may not see.
    // What the reader asked to see again leads its list, the latest day first: it left "Later", so it must not vanish behind "and N more".
    const returned = (l: DigestLoopRow) => l.mine && l.snoozed_until !== null && l.snoozed_until <= now.toISOString() && l.reply_check_reason === REOPENED_REASON;
    const section = (name: DigestLoopRow["section"]) => {
      const visible = listed.filter(l => l.section === name)
        .sort((a, b) => Number(returned(b)) - Number(returned(a)) || (returned(a) ? b.snoozed_until!.localeCompare(a.snoozed_until!) : 0) || Number(b.checked) - Number(a.checked) || a.rank - b.rank);
      return { kept: visible.filter((l, i) => i < DIGEST_ITEMS || l.remind), total: visible.length };
    };
    const promises = section("promise");
    const waiting = section("waiting");
    // The one that would leave unasked first (freshness.ts ASK_WITHIN_DAYS) comes first.
    const lastWord = (l: DigestLoopRow) => (l.snoozed_until !== null && l.snoozed_until > l.last_activity_at ? l.snoozed_until : l.last_activity_at);
    const ask = listed.filter(l => l.section === "ask").sort((a, b) => lastWord(a).localeCompare(lastWord(b)) || a.id - b.id).slice(0, DIGEST_ASKS);
    const toLoop = (l: DigestLoopRow): DigestLoop => ({
      id: l.id, sourceId: l.source_id, summary: l.summary, counterparty: l.counterparty, loopType: l.loop_type, openedAt: l.opened_at, dueAt: l.due_at, dueIsDate: l.dueIsDate, remind: l.remind,
      reason: judged && l.checked && l.judgedForReader && l.reply_check === "needed" ? shownReason(l.reply_check_reason) : null,
      ...(l.checked ? {} : { unchecked: true }),
      ...(l.section === "ask" || (l.section === "promise" && l.kind !== "mail") ? { saidAt: l.last_activity_at } : {}),
      ...(l.due_at !== null && (l.dueIsDate ? l.due_at.slice(0, 10) <= date : l.due_at < to) ? { dueNow: true } : {}),
      ...(returned(l) ? { postponed: true } : {}),
    });
    return {
      ...(advice === null || advice.items.length === 0 ? {} : { first: advice.items.map(({ loop: l, due, do: what, why, minutes }): DigestLoop => ({
        id: l.id, sourceId: l.source_id, summary: l.summary, counterparty: l.counterparty, loopType: l.loop_type, openedAt: l.opened_at, saidAt: l.last_activity_at,
        dueAt: due?.due_at ?? null, dueIsDate: due !== undefined && due.kind !== "calendar", remind: false, advice: { do: what, why, minutes },
      })) }),
      events: shownEvents.map(({ thread, ...e }) => (advice?.prep.has(thread) ? { ...e, prep: advice.prep.get(thread)! } : e)),
      eventsTotal: shownEvents.length,
      promises: promises.kept.map(toLoop),
      promisesTotal: promises.total,
      waiting: waiting.kept.map(toLoop),
      waitingTotal: waiting.total,
      notChecked: listed.filter(l => !l.checked && l.section !== "ask").length,
      unchecked: loops.size - listed.length,
      ...(unnamed === 0 ? {} : { unnamed }),
      ask: ask.map(toLoop),
      ...(await gaps(engine, scope, reader, now)),
    };
  });
}

function oneLine(s: string): string {
  return cutText(s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim(), LINE_MAX);
}

/** Text for Telegram HTML: `&`, `<`, `>` and `"` escaped, so outside text can never open or close a tag. */
export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const noon = (date: string) => new Date(`${date}T12:00:00Z`);
const weekdayOf = (date: string) => WEEKDAYS[noon(date).getUTCDay()]!;
/** "18 Dec": fixed names, not the runtime's locale data (which writes "Sept" in some versions). */
const dayMonth = (date: string) => `${noon(date).getUTCDate()} ${MONTHS[noon(date).getUTCMonth()]!.slice(0, 3)}`;

/** Whole days from day `date` to day `day` (negative: before). */
function daysUntil(day: string, date: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
}

/** "18 Dec", with the year when `day` is in another year than `today` and half a year or more away: it would read as a few weeks off. */
const dayMonthNear = (day: string, today: string) =>
  `${dayMonth(day)}${day.slice(0, 4) === today.slice(0, 4) || Math.abs(daysUntil(day, today)) < 180 ? "" : ` ${day.slice(0, 4)}`}`;

/** Characters of the judge's reason shown under an item. */
const REASON_SHOWN = 80;

/**
 * The items a digest lists, in its order: what to do first, then promises (due by today or put off
 * till today first, then reminders), what waits on you, then the promises it asks about. At most
 * DIGEST_ITEMS in all. One place is kept for a question, so a full list never
 * lets a promise go unasked; more take only the room the others leave. Their place in this list, from 1, is the number the text gives them.
 */
export function shownLoops(data: DigestData): { first: DigestLoop[]; promises: DigestLoop[]; waiting: DigestLoop[]; ask: DigestLoop[] } {
  const first = (data.first ?? []).slice(0, DIGEST_ITEMS);
  const places = DIGEST_ITEMS - first.length;
  const order = (p: DigestLoop) => (p.dueNow || p.postponed ? 0 : p.remind ? 1 : 2);
  const room = Math.max(0, places - ((data.ask ?? []).length > 0 ? 1 : 0));
  const waiting = data.waiting.slice(0, Math.min(room, Math.max(WAITING_MIN, room - data.promises.length)));
  const promises = [...data.promises].sort((a, b) => order(a) - order(b)).slice(0, room - waiting.length);
  return { first, promises, waiting, ask: (data.ask ?? []).slice(0, Math.min(DIGEST_ASKS, places - waiting.length - promises.length)) };
}

/** The numbered items of a digest, item 1 first; the ids the delivery record keeps. */
export function digestItemLoops(data: DigestData): DigestLoop[] {
  const shown = shownLoops(data);
  return [...shown.first, ...shown.promises, ...shown.waiting, ...shown.ask];
}

/**
 * A counterparty label as a name: "Jonas Klatt <jk@x.de>" is "Jonas Klatt", a
 * bare "jk@x.de" is "jk" (the address's local part, only when there is no name).
 */
export function displayName(label: string): string {
  let name = label.trim();
  let addr = "";
  const m = /^(.*)(?<!\s)\s*<([^<>]*)>$/.exec(name);
  if (m) {
    name = m[1]!;
    addr = m[2]!.trim();
  }
  name = name.replace(/^["'\s]+|(?<!["'\s])["'\s]+$/g, "");
  if (name === "") name = addr;
  return /^[^\s@]+@[^\s@]+$/.test(name) ? name.slice(0, name.indexOf("@")) : name;
}

/**
 * An item's name and subject, read from its counterparty and its summary
 * (loops/detect.ts writes `<prefix> <label>: "<title>"`); null when the loop
 * has no counterparty or its summary is not in that form (a loop made by hand,
 * a model's own summary), and the summary is shown as it is.
 */
export function itemParts(l: Pick<DigestLoop, "summary" | "counterparty">): { name: string; subject: string } | null {
  const label = l.counterparty;
  if (!label) return null;
  const at = l.summary.indexOf(`${label}: "`);
  if (at === -1) return null;
  const name = displayName(label);
  if (name === "") return null;
  let subject = l.summary.slice(at + label.length + 3);
  if (subject.endsWith("\"")) subject = subject.slice(0, -1);
  return { name, subject };
}

/** The reason as the digest shows it; the stored reopen reason is the reader's own act. */
function shownReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  // A reason never starts like a numbered item line, which the buttons and replies read by its number.
  const text = oneLine(reason).slice(0, REASON_SHOWN).replace(/^\d+\.\s*/, "");
  if (text === "") return null;
  return text === REOPENED_REASON ? "kept by you" : text;
}

/** The page of promises in the person's panel at `list` (listUrl), on one of its parts. */
export const promisesUrl = (list: string | null, section?: PromiseSection): string | null =>
  (list === null ? null : `${list}#promises${section === undefined ? "" : `/${section}`}`);

/** A numbered list of a digest. */
export interface DigestList {
  icon: string;
  title: string;
  items: DigestItemView[];
  /** Items of this list the digest does not show. */
  more: number;
  /** Where the page of promises shows the whole list; absent when it is drawn from several of its parts. */
  section?: PromiseSection;
  /** An italic line under the list. */
  foot?: string;
}

/** One numbered item as every renderer shows it: plain text, one line each, not escaped yet. */
export interface DigestItemView {
  n: number;
  loop: DigestLoop;
  /** The bold name; null when the item shows its summary as it is (`text`). */
  name: string | null;
  /** The subject after the name ("" for none), or the whole summary when `name` is null. */
  text: string;
  /** The italic line: the reason, "not checked" where it is so, then since when or when due. */
  meta: string;
}

/** A digest as every renderer shows it: the same copy in Telegram, Slack, Teams, Google Chat and email. */
export interface DigestView {
  /** "Friday", for the closing line. */
  weekday: string;
  /** "Friday, 11 December". */
  dateLine: string;
  /** Nothing to show: the calm "Nothing waits for you today." */
  empty: boolean;
  /** "3 things wait for you · 2 meetings" (after "Good morning."). */
  headline: string;
  /** Today's priorities, Your promises, Waiting on you, Still open?: the ones with something in them, in this order, before the calendar. */
  lists: DigestList[];
  /** An italic line after the lists, with the link to the whole list: the open promises no list shows. */
  unlisted: string | null;
  events: { lines: Array<{ time: string; title: string; organizer: string | null; prep: string | null }>; more: number } | null;
  /** Italic lines at the end: items not checked yet, what may be missing. */
  notes: string[];
}

export const EMPTY_HEADLINE = "Nothing waits for you today.";
export const QUIET_LINE = "Enjoy the quiet.";
export const closingLine = (v: Pick<DigestView, "weekday">) => `That's everything. Have a good ${v.weekday}.`;

/** One numbered item's view: its title (bold name and subject, or the summary) and its italic line. */
function itemView(n: number, l: DigestLoop, date: string, tz: string, asks = false): DigestItemView {
  const parts = l.advice ? null : itemParts(l);
  const saidDay = localDateTime(new Date(l.saidAt ?? l.openedAt), tz).date;
  const said = dayMonthNear(saidDay, date);
  let when = asks ? `you said it on ${said}` : `since ${said}`;
  if (l.dueAt !== null) {
    const dueDay = l.dueIsDate ? l.dueAt.slice(0, 10) : localDateTime(new Date(l.dueAt), tz).date;
    const d = daysUntil(dueDay, date);
    when = `${d < 0 ? "was due" : "due"} ${d === 0 ? "today" : d === 1 ? "tomorrow" : d > 1 && d < 7 ? weekdayOf(dueDay) : dayMonthNear(dueDay, date)}`;
  }
  if (l.advice) {
    return {
      n, loop: l, name: null, text: oneLine(l.advice.do),
      meta: [oneLine(l.advice.why), when, l.advice.minutes === null ? null : `about ${l.advice.minutes} min`].filter((s) => s !== null).join(" · "),
    };
  }
  const reason = l.postponed ? "you asked to see it again" : shownReasonText(l.reason) ?? (l.loopType === "rsvp_owed" ? "asks for your answer" : null);
  return {
    n, loop: l,
    name: parts === null ? null : oneLine(parts.name),
    text: parts === null ? oneLine(l.summary) : oneLine(parts.subject),
    meta: [reason, l.unchecked ? "not checked" : null, when].filter((s) => s !== null).join(" · "),
  };
}

/** What may be missing, one line each. */
function gapNotes(data: DigestData, tz: string): string[] {
  const unread = data.unread ?? 0;
  return [
    ...(data.behind ?? []).map(({ provider, since }) =>
      `${providerName(provider)} has not synced ${since === null ? "yet" : `since ${dayMonth(localDateTime(new Date(since), tz).date)}`}, so something may be missing.`),
    ...(unread === 0 ? [] : [`I could not read ${unread} conversation${unread === 1 ? "" : "s"}, so a promise may be missing.`]),
  ];
}

/** The digest's content, section by section, before any format is applied. */
export function digestView(data: DigestData, date: string, tz: string): DigestView {
  const weekday = weekdayOf(date);
  const dateLine = `${weekday}, ${noon(date).getUTCDate()} ${MONTHS[noon(date).getUTCMonth()]}`;
  const unchecked = data.unchecked ?? 0;
  const unnamed = data.unnamed ?? 0;
  const things = data.promisesTotal + data.waitingTotal;
  const shown = shownLoops(data);
  const gapLines = gapNotes(data, tz);
  const empty = data.events.length === 0 && shown.first.length + shown.promises.length + shown.waiting.length + shown.ask.length === 0 && unchecked === 0 && unnamed === 0 && gapLines.length === 0;
  const counts: string[] = [];
  // Only what the judge (or the owner) stands behind "waits"; an unchecked item "may".
  const sure = things - (data.notChecked ?? 0);
  const may = (data.notChecked ?? 0) + (sure > 0 ? 0 : unchecked);
  const first = shown.first.length;
  if (first > 0) counts.push(`${first} thing${first === 1 ? "" : "s"} to do first`);
  if (first > 0 && things > 0) counts.push(`${things} more on your list`);
  if (first === 0) counts.push(sure > 0 ? `${sure} thing${sure === 1 ? " waits" : "s wait"} for you${may > 0 ? `, ${may} more may` : ""}`
    : may > 0 ? `${may} thing${may === 1 ? "" : "s"} may wait for you`
      : unnamed > 0 ? `${unnamed} promise${unnamed === 1 ? "" : "s"} without a name or date` : "Nothing waits for you");
  if (shown.ask.length > 0) counts.push(`${shown.ask.length} to confirm`);
  if (data.eventsTotal > 0) counts.push(`${data.eventsTotal} meeting${data.eventsTotal === 1 ? "" : "s"}`);
  const shownEvents = data.events.slice(0, DIGEST_TOP);
  let n = 0;
  const list = (icon: string, title: string, section: PromiseSection | null, loops: DigestLoop[], total: number, foot?: string): DigestList[] =>
    (loops.length === 0 ? [] : [{
      icon, title, items: loops.map(l => itemView(++n, l, date, tz, foot !== undefined)), more: Math.max(0, total - loops.length), ...(section === null ? {} : { section }), ...(foot === undefined ? {} : { foot }),
    }]);
  return {
    weekday, dateLine, empty,
    headline: empty ? EMPTY_HEADLINE : counts.join(" · "),
    lists: [
      ...list("🎯", "Today's priorities", null, shown.first, shown.first.length),
      ...list("🤝", "Your promises", "owe", shown.promises, data.promisesTotal),
      ...list("✉️", "Waiting on you", "waiting", shown.waiting, data.waitingTotal),
      ...list("❓", "Still open?", "ask", shown.ask, shown.ask.length, `No answer: ${shown.ask.length === 1 ? "this leaves" : "these leave"} the list in ${ASK_WAIT_DAYS} days.`),
    ],
    unlisted: unnamed === 0 ? null : `${unnamed} open promise${unnamed === 1 ? "" : "s"} without a name or date ${unnamed === 1 ? "is" : "are"} not listed here.`,
    events: shownEvents.length === 0 ? null : {
      lines: shownEvents.map(e => ({ time: e.allDay ? "All day" : localDateTime(new Date(e.at), tz).clock, title: oneLine(e.title), organizer: e.organizer ? oneLine(e.organizer) : null, prep: e.prep ? oneLine(e.prep) : null })),
      more: Math.max(0, data.eventsTotal - shownEvents.length),
    },
    notes: [
      ...(unchecked === 0 ? [] : [things + shown.first.length > 0
        ? `Plus ${unchecked} more I haven't checked yet.`
        : `${unchecked} thing${unchecked === 1 ? "" : "s"} I haven't checked yet.`]),
      ...gapLines,
    ],
  };
}

/** The view keeping its first `keep` numbered items; the rest are added to "and N more" of their list. */
export function keepItems(v: DigestView, keep: number): DigestView {
  let room = keep;
  return {
    ...v,
    lists: v.lists.map((l) => {
      const items = l.items.slice(0, room);
      room -= items.length;
      // The line under a list speaks of the items above it.
      return { ...l, items, more: l.more + l.items.length - items.length, ...(items.length === 0 ? { foot: undefined } : {}) };
    }),
  };
}

/** The view with as many items as `fits` allows, dropping from the end. */
export function fitted(v: DigestView, fits: (v: DigestView) => boolean): DigestView {
  for (let keep = v.lists.reduce((n, l) => n + l.items.length, 0); keep > 0; keep--) {
    const kept = keepItems(v, keep);
    if (fits(kept)) return kept;
  }
  return keepItems(v, 0);
}

/** One numbered item in Telegram HTML: its title line, and its italic line. */
function itemLines(i: DigestItemView): string {
  const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
  return `${i.n}. ${title}\n<i>${escapeHtml(i.meta)}</i>`;
}

/**
 * The digest's text in Telegram HTML, at most one Telegram message. A day
 * with nothing in it still gets a short message: silence reads as a broken
 * bot. The items are numbered across all lists, so a
 * reply can name them ("not 2 and 3"). Too long a digest leaves out whole
 * meetings from the end (the calendar has them), then whole items, counts them
 * in "and N more", and ends with "…" instead of its closing line. A "Still
 * open?" item left out was not asked, so it comes another day. `list` is where
 * the person's whole list lives (listUrl).
 */
export function formatDigest(data: DigestData, date: string, tz: string, list: string | null = null): string {
  const v = digestView(data, date, tz);
  if (v.empty) return `☀️ <b>Good morning.</b> ${EMPTY_HEADLINE}\n${v.dateLine}\n\n${QUIET_LINE}`;

  const full = telegramText(v, list, `\n${closingLine(v)}`);
  if (full.length <= TELEGRAM_MESSAGE_MAX) return full;
  // The closing line would claim too much, so "…".
  const fits = (x: DigestView) => telegramText(x, list, "…").length <= TELEGRAM_MESSAGE_MAX;
  let short = v;
  while (short.events !== null && short.events.lines.length > 0 && !fits(short)) {
    short = { ...short, events: { lines: short.events.lines.slice(0, -1), more: short.events.more + 1 } };
  }
  return telegramText(fitted(short, fits), list, "…");
}

function telegramText(v: DigestView, list: string | null, end: string): string {
  const seeAll = (section?: PromiseSection) => {
    const url = promisesUrl(list, section);
    return url === null ? "" : ` <a href="${escapeHtml(url)}">See all</a>`;
  };
  const blocks: string[] = [`☀️ <b>Good morning.</b> ${v.headline}\n${v.dateLine}`];
  for (const l of v.lists) {
    blocks.push("", `<b>${l.icon} ${l.title}</b>`, ...l.items.map(itemLines));
    if (l.more > 0) blocks.push(`and ${l.more} more${seeAll(l.section)}`);
    if (l.foot) blocks.push(`<i>${escapeHtml(l.foot)}</i>`);
  }
  if (v.unlisted !== null) blocks.push("", `<i>${escapeHtml(v.unlisted)}</i>${seeAll("owe")}`);
  if (v.events) {
    blocks.push("", "<b>📅 Today</b>");
    for (const e of v.events.lines) blocks.push(`${e.time}  ${escapeHtml(e.title)}${e.organizer ? ` · ${escapeHtml(e.organizer)}` : ""}${e.prep ? `\n<i>→ ${escapeHtml(e.prep)}</i>` : ""}`);
    if (v.events.more > 0) blocks.push(`and ${v.events.more} more`);
  }
  if (v.notes.length > 0) blocks.push("", ...v.notes.map(n => `<i>${escapeHtml(n)}</i>`));
  return [...blocks, end].join("\n");
}

/** Items a digest names, for the delivery record. */
export function digestItems(data: DigestData): number {
  return (data.first ?? []).length + data.eventsTotal + data.promisesTotal + data.waitingTotal + shownLoops(data).ask.length;
}
