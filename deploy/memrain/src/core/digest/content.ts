/**
 * What one person's morning digest says: today's calendar, the promises they
 * have not kept yet, and what waits on them, read only from what that person
 * may read now (core/chat/chat-access.ts chatOwnerAccess: the read set after
 * isolation, the folder rules, owner-only and member lineage), and written
 * as English Telegram HTML (parse_mode HTML) within one Telegram message.
 * Every string from outside (names, subjects, reasons, event titles) is
 * HTML-escaped: it is untrusted mail and calendar text.
 *
 * With the reply judge active (loops/daemon.ts replyJudgeActive) the promise
 * and waiting sections list only loops it found needed for their current
 * state, each with its short reason; loops it has not checked yet are one
 * count line, and loops it closed are gone. With the judge off or paused every
 * open loop is listed as before. Today's calendar leaves out the events the
 * owner declined and the ones the owner neither organizes nor attends.
 *
 * "Today" is a local day of the reader's digest time zone (their own, else
 * the brain's; core/digest/daemon.ts), so it is 23 or 25 hours long on a DST
 * change. A promise is a reminder on the day it turns 3 and 7 days old.
 *
 * Deterministic and free: three bounded queries, no model, no network.
 */
import type { Engine } from "../engine/interface.ts";
import type { ChatOwnerAccess } from "../chat/chat-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { ownerMemberId } from "../brain-owner.ts";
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
  /** The counterparty's label as stored ("Name <addr>"), for the item's bold name; absent: the summary is shown as is. */
  counterparty?: string | null;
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
  engine: Engine, access: ChatOwnerAccess, date: string, tz: string, opts: { judged?: boolean; reader?: string | null } = {},
): Promise<DigestData> {
  if (!access.live) return { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 };
  const judged = opts.judged ?? await replyJudgeActive(engine);
  // A promise read out of a conversation is its source's person's own: the reader's digest lists only theirs.
  const reader = opts.reader === undefined ? undefined : { member: opts.reader, ownerMember: opts.reader === null ? await ownerMemberId(engine) : null };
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
      const rows = await digestLoops(engine, scope, { cap: PAGE_ROWS, offset, remindWindows, excludeDiary: access.remote, judged, ...(reader ? { reader } : {}) });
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
      id: l.id, sourceId: l.source_id, summary: l.summary, counterparty: l.counterparty, loopType: l.loop_type, openedAt: l.opened_at, dueAt: l.due_at, remind: l.remind,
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

/** Whole days from local day `date` to the local day of `iso` in `tz` (negative: before). */
function daysUntil(iso: string, date: string, tz: string): number {
  const day = localDateTime(new Date(iso), tz).date;
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 86_400_000);
}

/** Characters of the judge's reason shown under an item. */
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
 * A counterparty label as a name: "Jonas Klatt <jk@x.de>" is "Jonas Klatt", a
 * bare "jk@x.de" is "jk" (the address's local part, only when there is no name).
 */
export function displayName(label: string): string {
  let name = label.trim();
  let addr = "";
  const m = /^(.*?)\s*<([^<>]*)>$/.exec(name);
  if (m) {
    name = m[1]!;
    addr = m[2]!.trim();
  }
  name = name.replace(/^["'\s]+|["'\s]+$/g, "");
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
  return text === "reopened by the owner" ? "reopened by you" : text;
}

/** One numbered item as every renderer shows it: plain text, one line each, not escaped yet. */
export interface DigestItemView {
  n: number;
  loop: DigestLoop;
  /** The bold name; null when the item shows its summary as it is (`text`). */
  name: string | null;
  /** The subject after the name ("" for none), or the whole summary when `name` is null. */
  text: string;
  /** The italic line: the reason, then since when or when due. */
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
  /** "2 meetings · 3 things wait for you" (after "Good morning."). */
  headline: string;
  events: { lines: Array<{ time: string; title: string; organizer: string | null }>; more: number } | null;
  promises: { items: DigestItemView[]; more: number } | null;
  waiting: { items: DigestItemView[]; more: number } | null;
  /** The italic line about items not checked yet, or null. */
  unchecked: string | null;
}

export const EMPTY_HEADLINE = "Nothing waits for you today.";
export const QUIET_LINE = "Enjoy the quiet.";
export const closingLine = (v: Pick<DigestView, "weekday">) => `That's everything. Have a good ${v.weekday}.`;

/** One numbered item's view: its title (bold name and subject, or the summary) and its italic line. */
function itemView(n: number, l: DigestLoop, date: string, tz: string): DigestItemView {
  const parts = itemParts(l);
  let when = `since ${dayMonth(localDateTime(new Date(l.openedAt), tz).date)}`;
  if (l.dueAt !== null) {
    const d = daysUntil(l.dueAt, date, tz);
    const dueDay = localDateTime(new Date(l.dueAt), tz).date;
    when = `due ${d === 0 ? "today" : d === 1 ? "tomorrow" : d > 1 && d < 7 ? weekdayOf(dueDay) : dayMonth(dueDay)}`;
  }
  const reason = shownReasonText(l.reason) ?? (l.loopType === "rsvp_owed" ? "asks for your answer" : null);
  return {
    n, loop: l,
    name: parts === null ? null : oneLine(parts.name),
    text: parts === null ? oneLine(l.summary) : oneLine(parts.subject),
    meta: `${reason !== null ? `${reason} · ` : ""}${when}`,
  };
}

/** The digest's content, section by section, before any format is applied. */
export function digestView(data: DigestData, date: string, tz: string): DigestView {
  const weekday = weekdayOf(date);
  const dateLine = `${weekday}, ${noon(date).getUTCDate()} ${MONTHS[noon(date).getUTCMonth()]}`;
  const unchecked = data.unchecked ?? 0;
  const things = data.promisesTotal + data.waitingTotal;
  const empty = data.events.length === 0 && data.promises.length === 0 && data.waiting.length === 0 && unchecked === 0;
  const counts: string[] = [];
  if (data.eventsTotal > 0) counts.push(`${data.eventsTotal} meeting${data.eventsTotal === 1 ? "" : "s"}`);
  counts.push(things === 0 ? (counts.length > 0 ? "nothing waits for you" : "Nothing waits for you")
    : `${things} thing${things === 1 ? " waits" : "s wait"} for you`);
  const shownEvents = data.events.slice(0, DIGEST_TOP);
  const shown = shownLoops(data);
  let n = 0;
  const promises = shown.promises.map(p => itemView(++n, p, date, tz));
  const waiting = shown.waiting.map(w => itemView(++n, w, date, tz));
  const listed = data.promises.length + data.waiting.length > 0;
  return {
    weekday, dateLine, empty,
    headline: empty ? EMPTY_HEADLINE : counts.join(" · "),
    events: shownEvents.length === 0 ? null : {
      lines: shownEvents.map(e => ({ time: e.allDay ? "All day" : localDateTime(new Date(e.at), tz).clock, title: oneLine(e.title), organizer: e.organizer ? oneLine(e.organizer) : null })),
      more: Math.max(0, data.eventsTotal - shownEvents.length),
    },
    promises: promises.length === 0 ? null : { items: promises, more: Math.max(0, data.promisesTotal - promises.length) },
    waiting: waiting.length === 0 ? null : { items: waiting, more: Math.max(0, data.waitingTotal - waiting.length) },
    unchecked: unchecked === 0 ? null : listed
      ? `Plus ${unchecked} more I haven't checked yet.`
      : `${unchecked} thing${unchecked === 1 ? "" : "s"} I haven't checked yet.`,
  };
}

/** One numbered item in Telegram HTML: its title line, and its italic line. */
function itemLines(i: DigestItemView): string {
  const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
  return `${i.n}. ${title}\n<i>${escapeHtml(i.meta)}</i>`;
}

/**
 * The digest's text in Telegram HTML, at most one Telegram message. A day
 * with nothing in it still gets a short message: silence reads as a broken
 * bot. Promises and waiting items are numbered across both sections, so a
 * reply can name them ("not 2 and 3"). Too long a digest is cut between
 * whole items, never inside a tag, and ends with "…" instead of its closing
 * line.
 */
export function formatDigest(data: DigestData, date: string, tz: string): string {
  const v = digestView(data, date, tz);
  if (v.empty) return `☀️ <b>Good morning.</b> ${EMPTY_HEADLINE}\n${v.dateLine}\n\n${QUIET_LINE}`;

  // Blocks the cut keeps or drops whole; "" is a blank line.
  const blocks: string[] = [`☀️ <b>Good morning.</b> ${v.headline}\n${v.dateLine}`];
  const more = (n: number) => { if (n > 0) blocks.push(`and ${n} more`); };
  if (v.events) {
    blocks.push("", "<b>📅 Today</b>");
    for (const e of v.events.lines) blocks.push(`${e.time}  ${escapeHtml(e.title)}${e.organizer ? ` · ${escapeHtml(e.organizer)}` : ""}`);
    more(v.events.more);
  }
  if (v.promises) {
    blocks.push("", "<b>🤝 Your promises</b>");
    for (const p of v.promises.items) blocks.push(itemLines(p));
    more(v.promises.more);
  }
  if (v.waiting) {
    blocks.push("", "<b>✉️ Waiting on you</b>");
    for (const w of v.waiting.items) blocks.push(itemLines(w));
    more(v.waiting.more);
  }
  if (v.unchecked !== null) blocks.push("", `<i>${v.unchecked}</i>`);
  blocks.push("", closingLine(v));

  const full = blocks.join("\n");
  if (full.length <= TELEGRAM_MESSAGE_MAX) return full;
  // Cut between whole blocks: each one closes every tag it opens. The closing line would claim too much, so "…".
  let out = blocks[0]!;
  for (const b of blocks.slice(1)) {
    if (out.length + 1 + b.length + 2 > TELEGRAM_MESSAGE_MAX) break;
    out += `\n${b}`;
  }
  return `${out.trimEnd()}\n…`;
}

/** Items a digest names, for the delivery record. */
export function digestItems(data: DigestData): number {
  return data.eventsTotal + data.promisesTotal + data.waitingTotal;
}
