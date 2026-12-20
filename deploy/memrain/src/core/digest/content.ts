/**
 * What one person's morning digest says: today's calendar, the promises they
 * have not kept yet, and what waits on them, read only from what that person
 * may read now (core/chat/chat-access.ts chatOwnerAccess: the read set after
 * isolation, the folder rules, owner-only and member lineage), and written
 * as plain English text within one Telegram message.
 *
 * With the reply judge active (loops/daemon.ts replyJudgeActive) the promise
 * and waiting sections list only loops it found needed for their current
 * state, each with its short reason; loops it has not checked yet are one
 * count line, and loops it closed are gone. With the judge off or paused every
 * open loop is listed as before. Today's calendar leaves out the events the
 * owner declined and the ones the owner neither organizes nor attends.
 *
 * "Today" is a local day of the digest's time zone (Europe/Berlin unless the
 * daemon's control row says otherwise), so it is 23 or 25 hours long on a DST
 * change. A promise is a reminder on the day it turns 3 and 7 days old.
 *
 * Deterministic and free: three bounded queries, no model, no network.
 */
import type { Engine } from "../engine/interface.ts";
import type { ChatOwnerAccess } from "../chat/chat-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { andFolderPage, andFolderSlug } from "../folder-access.ts";
import { andSourceScope, type SourceScope } from "../source-scope.ts";
import { addDays, localDateTime, localDayStart } from "../daemons/cron.ts";
import { digestLoops, notDiaryPageSql, type DigestLoopRow } from "../loops/store.ts";
import { replyJudgeActive } from "../loops/daemon.ts";
import { shownReason } from "../loops/reply-judge.ts";
import { isLoopSignals, type CalendarLoopSignals } from "../loops/signals.ts";
import { cutText, TELEGRAM_MESSAGE_MAX } from "../telegram/reply.ts";

/** Items listed per section; the rest is counted. */
export const DIGEST_TOP = 5;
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
  /** Starts at 00:00 UTC: an all-day event (see isAllDay). */
  allDay: boolean;
  title: string;
  organizer: string | null;
}

export interface DigestLoop {
  /** The open loop's id; the digest's buttons and replies act on it. Absent in a digest built by hand. */
  id?: number;
  /** The loop's source, so the sender knows which items its reader may act on. */
  sourceId?: string;
  summary: string;
  loopType: string;
  openedAt: string;
  dueAt: string | null;
  remind: boolean;
  /** Why the reply judge kept it, as the owner reads it; null without a verdict. */
  reason?: string | null;
}

export interface DigestData {
  events: DigestEvent[];
  eventsTotal: number;
  promises: DigestLoop[];
  promisesTotal: number;
  waiting: DigestLoop[];
  waitingTotal: number;
  /** Open promises and waiting items the reply judge has not checked yet: counted, never listed. */
  unchecked?: number;
}

interface CalendarRow { page_slug: string; thread_ref: string; signals: unknown }

/**
 * Whether a start is an all-day event's. The stored signals carry no all-day
 * flag: the renderer turns an all-day date (`2026-12-11`) into its UTC
 * midnight, so an exact 00:00:00.000Z start is read as all day. A timed event
 * set to start at exactly 00:00 UTC is shown as all day too.
 */
export function isAllDay(at: string): boolean {
  return at.endsWith("T00:00:00.000Z");
}

/**
 * Whether the owner takes part in an event: not declined, and the organizer
 * or an attendee. An event with no organizer (a personal entry some providers
 * send without one) counts as the owner's own.
 */
export function ownerAttends(s: CalendarLoopSignals): boolean {
  if (s.myResponse === "declined") return false;
  return s.organizerMine || s.organizer === null || s.myResponse !== null;
}

/** Today's calendar events in `scope`, not cancelled, all-day first then by start, each event once. */
async function todaysEvents(
  engine: Engine, scope: SourceScope, from: string, to: string, excludeDiary: boolean, offset: number,
): Promise<{ events: Array<DigestEvent & { slug: string; thread: string }>; full: boolean }> {
  const params: unknown[] = [from, from, to];
  const r = await engine.query<CalendarRow>(
    // ISO instants in UTC compare as text; "C" keeps that byte order whatever the database collation.
    `SELECT t.page_slug, t.thread_ref, t.signals
       FROM loop_threads t JOIN pages p ON p.slug = t.page_slug AND p.deleted_at IS NULL
      WHERE t.kind = 'calendar' AND t.last_activity_at >= $1::timestamptz
        AND COALESCE(t.signals->>'status', '') <> 'cancelled'
        AND ((t.signals->>'start') COLLATE "C" >= $2::text AND (t.signals->>'start') COLLATE "C" < $3::text
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                          CASE WHEN jsonb_typeof(t.signals->'occurrences') = 'array' THEN t.signals->'occurrences' ELSE '[]'::jsonb END) AS o(at)
                         WHERE o.at COLLATE "C" >= $2::text AND o.at COLLATE "C" < $3::text))${excludeDiary ? ` AND ${notDiaryPageSql("p")}` : ""}${andSourceScope("t.source_id", scope, params)}${andFolderSlug("t.source_id", "t.page_slug")}${andFolderPage("t.page_slug")}
      ORDER BY t.thread_ref, t.page_slug
      LIMIT ${PAGE_ROWS} OFFSET ${Math.max(0, Math.trunc(offset))}`,
    params,
  );
  const events: Array<DigestEvent & { slug: string; thread: string }> = [];
  for (const row of r.rows) {
    const s = typeof row.signals === "string" ? JSON.parse(row.signals) as unknown : row.signals;
    if (!isLoopSignals(s) || s.kind !== "calendar" || s.status === "cancelled" || !ownerAttends(s)) continue;
    const at = [s.start, ...(s.occurrences ?? [])].filter(t => t >= from && t < to).sort()[0];
    if (at === undefined) continue;
    events.push({ at, allDay: isAllDay(at), title: s.title, organizer: s.organizerMine ? null : s.organizer, slug: row.page_slug, thread: row.thread_ref });
  }
  return { events, full: r.rows.length === PAGE_ROWS };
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
  engine: Engine, access: ChatOwnerAccess, date: string, tz: string, opts: { judged?: boolean } = {},
): Promise<DigestData> {
  if (!access.live) return { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 };
  const judged = opts.judged ?? await replyJudgeActive(engine);
  return runWithIsolation(access.isolation, access.folder, async () => {
    const scope = access.readSources;
    const [from, to] = dayWindow(date, tz);
    // One event per thread (an event two accounts see is one), from the first page of it this reader may see.
    const byThread = new Map<string, DigestEvent & { slug: string }>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const { events, full } = await todaysEvents(engine, scope, from, to, access.remote, page * PAGE_ROWS);
      const closed = await closedPageSlugs(engine, events.map(e => e.slug), access.remote);
      for (const { thread, ...ev } of events) if (!closed.has(ev.slug) && !byThread.has(thread)) byThread.set(thread, ev);
      if (!full) break;
    }
    const shownEvents = [...byThread.values()]
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.at.localeCompare(b.at) || a.title.localeCompare(b.title));

    const loops = new Map<number, DigestLoopRow>();
    const remindWindows = REMIND_AFTER_DAYS.map(d => dayWindow(addDays(date, -d), tz));
    for (let page = 0; page < MAX_PAGES; page++) {
      const offset = page * PAGE_ROWS;
      const rows = await digestLoops(engine, scope, { cap: PAGE_ROWS, offset, remindWindows, excludeDiary: access.remote, judged });
      const closed = await closedPageSlugs(engine, rows.map(l => l.page_slug).filter((s): s is string => s !== null), access.remote);
      for (const l of rows) if (l.page_slug === null || !closed.has(l.page_slug)) loops.set(l.id, l);
      if (!rows.some(l => l.rank === offset + PAGE_ROWS)) break;
    }
    // Counted after the visibility test, so "and N more" never counts a row this reader may not see.
    const section = (name: DigestLoopRow["section"]) => {
      const visible = [...loops.values()].filter(l => l.section === name && l.checked).sort((a, b) => a.rank - b.rank);
      return { kept: visible.filter((l, i) => i < DIGEST_TOP || l.remind), total: visible.length };
    };
    const promises = section("promise");
    const waiting = section("waiting");
    const unchecked = [...loops.values()].filter(l => !l.checked).length;
    const toLoop = (l: DigestLoopRow): DigestLoop => ({
      id: l.id, sourceId: l.source_id, summary: l.summary, loopType: l.loop_type, openedAt: l.opened_at, dueAt: l.due_at, remind: l.remind,
      reason: judged && l.reply_check === "needed" ? shownReason(l.reply_check_reason) : null,
    });
    return {
      events: shownEvents.map(({ slug: _slug, ...e }) => e),
      eventsTotal: shownEvents.length,
      promises: promises.kept.map(toLoop),
      promisesTotal: promises.total,
      waiting: waiting.kept.map(toLoop),
      waitingTotal: waiting.total,
      unchecked,
    };
  });
}

function oneLine(s: string): string {
  return cutText(s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim(), LINE_MAX);
}

/** Whole local days from `iso` to `date` in `tz`. */
function ageDays(iso: string, date: string, tz: string): number {
  const opened = localDateTime(new Date(iso), tz).date;
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${opened}T00:00:00Z`)) / 86_400_000);
}

const days = (n: number) => (n <= 0 ? "today" : n === 1 ? "1 day" : `${n} days`);

/** Characters of the judge's reason shown after an item. */
const REASON_SHOWN = 80;

/** The promises the message lists, in its order: reminders first, so a long list never pushes them out. */
export function shownPromises(data: DigestData): DigestLoop[] {
  const ordered = [...data.promises.filter(p => p.remind), ...data.promises.filter(p => !p.remind)];
  return ordered.slice(0, Math.max(DIGEST_TOP, data.promises.filter(p => p.remind).length));
}

/** The waiting items the message lists, in its order. */
export function shownWaiting(data: DigestData): DigestLoop[] {
  return data.waiting.slice(0, DIGEST_TOP);
}

/** The ids of the loops the message lists, promises first, in message order (for per-item actions). */
export function digestShownLoopIds(data: DigestData): number[] {
  return [...shownPromises(data), ...shownWaiting(data)].map(l => l.id).filter((id): id is number => typeof id === "number");
}

const why = (l: DigestLoop) => (l.reason ? ` - ${oneLine(l.reason).slice(0, REASON_SHOWN)}` : "");

/**
 * The promises and waiting items a digest lists, in its order: promises
 * (reminders first, at least the top 5), then what waits on you (top 5).
 * Their place in this list, from 1, is the number the text gives them.
 */
export function shownLoops(data: DigestData): { promises: DigestLoop[]; waiting: DigestLoop[] } {
  // Reminders first, so a long list never pushes them out of the message.
  const ordered = [...data.promises.filter(p => p.remind), ...data.promises.filter(p => !p.remind)];
  return {
    promises: ordered.slice(0, Math.max(DIGEST_TOP, data.promises.filter(p => p.remind).length)),
    waiting: data.waiting.slice(0, DIGEST_TOP),
  };
}

/** The numbered items of a digest, item 1 first; the ids the delivery record keeps. */
export function digestItemLoops(data: DigestData): DigestLoop[] {
  const shown = shownLoops(data);
  return [...shown.promises, ...shown.waiting];
}

/**
 * The digest's text, or null when the day has nothing in it (no message is
 * sent then). Plain text, no markup, at most one Telegram message. Promises
 * and waiting items are numbered across both sections, so a reply can name
 * them ("not 2 and 3").
 */
export function formatDigest(data: DigestData, date: string, tz: string): string | null {
  // Loops not checked yet still make a message: one count line, so a day whose loops all wait on the judge is not silent.
  if (data.events.length === 0 && data.promises.length === 0 && data.waiting.length === 0 && (data.unchecked ?? 0) === 0) return null;
  const weekday = new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" });
  const out: string[] = [`Good morning. Your day, ${weekday}.`];
  const more = (shown: number, total: number) => (total > shown ? [`and ${total - shown} more`] : []);
  const tomorrowEnds = localDayStart(addDays(date, 2), tz).toISOString();

  if (data.events.length > 0) {
    const shown = data.events.slice(0, DIGEST_TOP);
    out.push("", "Today");
    for (const e of shown) out.push(`${e.allDay ? "all day" : localDateTime(new Date(e.at), tz).clock} ${oneLine(e.title)}${e.organizer ? ` (${oneLine(e.organizer)})` : ""}`);
    out.push(...more(shown.length, data.eventsTotal));
  }
  const shown = shownLoops(data);
  let n = 0;
  if (shown.promises.length > 0) {
    out.push("", "Open promises");
    for (const p of shown.promises) {
      const age = ageDays(p.openedAt, date, tz);
      out.push(`${++n}. ${oneLine(p.summary)} (${days(age)}${p.remind ? ", reminder" : ""})${why(p)}`);
    }
    out.push(...more(shown.promises.length, data.promisesTotal));
  }
  if (shown.waiting.length > 0) {
    out.push("", "Waiting on you");
    for (const w of shown.waiting) {
      const urgent = w.loopType === "rsvp_owed" && w.dueAt !== null && w.dueAt < tomorrowEnds;
      out.push(`${++n}. ${urgent ? "URGENT " : ""}${oneLine(w.summary)} (${days(ageDays(w.openedAt, date, tz))})${why(w)}`);
    }
    out.push(...more(shown.waiting.length, data.waitingTotal));
  }
  const unchecked = data.unchecked ?? 0;
  const listed = data.promises.length + data.waiting.length > 0;
  if (unchecked > 0) out.push("", `${unchecked} ${listed ? "more " : ""}open item${unchecked === 1 ? "" : "s"} not checked yet`);
  return cutText(out.join("\n"), TELEGRAM_MESSAGE_MAX);
}

/** Items a digest names, for the delivery record. */
export function digestItems(data: DigestData): number {
  return data.eventsTotal + data.promisesTotal + data.waitingTotal;
}
