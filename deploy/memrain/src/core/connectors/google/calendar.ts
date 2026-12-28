/**
 * The Google Calendar adapter: each selected calendar (primary, plus the ids
 * in the account's `config.calendars`) is one stream, synced with the Calendar
 * v3 incremental protocol.
 *
 *   - A full pass lists the whole calendar (`showDeleted=true`,
 *     `singleEvents=false`, paged by `nextPageToken`) and applies the window
 *     itself: a single event that ended before it is skipped, and so is a
 *     series with no occurrence inside it. Google's `timeMin` is not used,
 *     because it filters on an event's end and a series' end is its first
 *     occurrence's, which would drop a series that began long ago and still
 *     runs. The first pass's window is the history window
 *     (`config.history_from`, else `config.history_days`, default 90, never
 *     past retention). Only the last page carries `nextSyncToken`.
 *   - Later passes send the stored token as `syncToken` (Google refuses
 *     `timeMin`, `timeMax` and `updatedMin` next to it).
 *   - Between pages, and between runs when a run stops on its item cap, the
 *     cursor is the pass itself (mode, window, page token), so a calendar
 *     larger than one run finishes over several runs instead of starting over
 *     each time. A stored page token Google no longer takes (400/410) restarts
 *     that pass.
 *   - Every pass keeps the same window: from the first sync's floor, or from
 *     retention's edge once that is later. Nothing older is imported, and a
 *     delta that reports a change to an older event is skipped too.
 *   - A longer history or keep time chosen later moves the floor back, by a
 *     relist started at once instead of within the week (CalendarReach). The
 *     cursor keeps how far back the last full pass that went through reached,
 *     so what age deleted since is written again, and it takes the backfill
 *     caps. A shorter choice moves nothing.
 *   - A relist covers that whole window, and once it is through,
 *     every stored event of the calendar it did not touch is missing, and
 *     asked about by its id; pages still there match by content, so nothing is
 *     duplicated. It runs when Google answers 410 on a
 *     sync token (it wants the local copy wiped and a full sync, and deletions
 *     made while the token was dead are never reported), and once a week:
 *     occurrences of an unchanged series never show up in the change feed,
 *     so without it a series' listed occurrences and last activity would go
 *     stale and retention would sweep a meeting that still happens.
 *     (developers.google.com/workspace/calendar/api/guides/sync)
 *   - A first pass or a relist can take several runs. Beside its place the
 *     cursor keeps where the changes are read from (the sync token from before
 *     a relist; with none, `updatedMin`), and every run reads them before it
 *     lists on (loadsOld), so a new event does not wait for the listing to end.
 *     They are only read early: the token at the listing's end has them all.
 *   - `status: cancelled` reports an event deleted upstream; the engine routes
 *     it through the upstream deletion path (a recoverable soft delete) and its
 *     mass-delete guard.
 *   - A missing event is asked about by its id (proveGone). A cancelled one is
 *     gone. A 404 is a deletion only on the account's own calendars (its
 *     primary, or one it has the role owner on): on a shared one it can also
 *     mean that the account may no longer see the event, and the page stays
 *     until a person decides. An event of a calendar that is no longer selected
 *     cannot be asked about, as its id holds a hash of the calendar's.
 *   - A recurring series is one page. Its occurrences are expanded by Google
 *     (`events.instances`) inside that window and a 90-day horizon
 *     only, never the whole, possibly endless, series, the newest 500 of a
 *     window longer than OCCURRENCE_SLICE_MS. A changed or cancelled
 *     single occurrence re-renders its series page instead of making a page
 *     of its own.
 *   - Working-location entries are not meetings and are not stored.
 *
 * Rate limits (429, and 403 rateLimitExceeded / userRateLimitExceeded) are
 * waited out and retried by the connector client; past its cap the run stops
 * partial and the next slot resumes from the same cursor. A selected calendar
 * that answers 404 (deleted, or no longer shared) is one failing item, held
 * after repeated runs, so it neither stops the other calendars nor the
 * deletions they report.
 *
 * Calendar ids can be someone's address, so stream names and item ids carry a
 * hash of the id, never the id itself. Everything in an event is outside text
 * and goes through the shared calendar renderer (render.ts).
 */
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderCalendarEvent } from "../render.ts";
import { firstFloor, historyFrom, keepEdge, type OlderItems } from "../older.ts";
import { accountKeepDays, retentionDays } from "../retention.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { livePages } from "../sync-store.ts";
import { refScope, shortHash, type CalendarAttendee, type CalendarEvent, type CalendarOccurrence, type ConnectorContext, type Person } from "../model.ts";
import type { Engine } from "../../engine/interface.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";

export const GOOGLE_API_ORIGIN = "https://www.googleapis.com";
/** The account service this adapter syncs. */
export const GOOGLE_CALENDAR_SERVICE = "calendar";

const DAY_MS = 86_400_000;
const PAGE_SIZE = "250";
export const DEFAULT_HISTORY_DAYS = 90;
export const MAX_HISTORY_DAYS = 3650;
/** How far ahead a series' occurrences are listed. */
const FORWARD_DAYS = 90;
const MAX_OCCURRENCES = 500;
/** A longer window is expanded in parts of this length, newest first, so the occurrences kept are the newest. */
const OCCURRENCE_SLICE_MS = 500 * DAY_MS;
const MAX_INSTANCE_PAGES = 10;
/** Calendars one account syncs, primary included. */
export const MAX_CALENDARS = 20;
const MAX_CALENDAR_ID = 1024;
const MAX_LIST_PAGES = 10;
const SKIPPED_EVENT_TYPES = new Set(["workingLocation"]);
const READABLE_ROLES = new Set(["reader", "writer", "owner"]);

type Json = Record<string, unknown>;

/** A calendar id's stand-in in stream names and item ids. */
export function calendarKey(calendarId: string): string {
  return shortHash(`gcal:${calendarId}`);
}

export function calendarStream(calendarId: string): string {
  return `gcal:${calendarKey(calendarId)}`;
}

function itemKey(calendarId: string, eventId: string): string {
  return `${calendarKey(calendarId)}:${eventId}`;
}

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** primary, then the account's selected calendars, de-duplicated and bounded. */
export function selectedCalendars(account: Pick<SyncAccount, "config">): string[] {
  const out = ["primary"];
  const raw = account.config?.["calendars"];
  if (Array.isArray(raw)) {
    for (const id of raw) {
      // eslint-disable-next-line no-control-regex
      if (typeof id !== "string" || id === "" || id.length > MAX_CALENDAR_ID || /[\u0000-\u001F\u007F]/.test(id)) continue;
      if (!out.includes(id)) out.push(id);
      if (out.length >= MAX_CALENDARS) break;
    }
  }
  return out;
}

function configInt(account: SyncAccount, key: string, min: number, max: number): number | null {
  const v = account.config?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** What a calendar's cursor keeps about how far back it was listed; both are left out when unknown (a cursor from before they were kept). */
export interface ListedWindow {
  /** Where the last full pass that went through started (ISO). */
  listedFrom?: string;
  /** The latest start any page of the pass under way was judged by (ISO): what the pass has listed whole. */
  passFrom?: string;
}

/** The ListedWindow fields of a stored cursor; null when one is malformed. */
export function listedWindow(raw: Readonly<Record<string, unknown>>): ListedWindow | null {
  const out: ListedWindow = {};
  for (const key of ["listedFrom", "passFrom"] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v.length > 64 || Number.isNaN(Date.parse(v))) return null;
    out[key] = v;
  }
  return out;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * How far back a calendar is listed, wanted and kept, for both calendar
 * adapters. They widen inside their own cursor: a relist from the earlier
 * start, never the older loader (older.ts).
 */
export class CalendarReach {
  constructor(private readonly account: SyncAccount, private readonly now: () => number, private readonly env: NodeJS.ProcessEnv, private readonly engine: Engine | null) {}

  firstFloor(): number {
    const days = configInt(this.account, "history_days", 1, MAX_HISTORY_DAYS) ?? DEFAULT_HISTORY_DAYS;
    return firstFloor(this.account, "calendar", days, this.env, this.now());
  }

  /** `floor` (ms), or retention's edge once that is later. */
  within(floor: number): number {
    const keep = retentionDays("calendar", accountKeepDays("calendar", this.account.config), this.env);
    return keep === null ? floor : Math.max(floor, this.now() - keep * DAY_MS);
  }

  /** The floor of a new listing (ISO): the stored one, or a longer history chosen since. */
  floor(timeMin: string | null): string {
    return iso(Math.min(timeMin === null ? this.firstFloor() : Date.parse(timeMin), historyFrom(this.account.config) ?? Number.POSITIVE_INFINITY));
  }

  /**
   * How far back everything is listed (ms); null when that is not known. What
   * lies past the keep time was deleted by age, so it does not count. A cursor
   * from before `listedFrom` was kept, past its first pass, was listed from its floor.
   */
  covered(st: ListedWindow & { timeMin: string | null }, through: boolean): number | null {
    const from = st.listedFrom ?? (through ? st.timeMin : null);
    return from === null ? null : Math.max(Date.parse(from), keepEdge(this.account, "calendar", this.env, this.now()));
  }

  /** `covered` as a cursor's field. */
  listedFrom(st: ListedWindow & { timeMin: string | null }, through: boolean): ListedWindow {
    const from = this.covered(st, through);
    return from === null ? {} : { listedFrom: iso(from) };
  }

  /** Whether more is wanted than was listed, by over a day: retention's edge moves by less on every run. */
  widens(st: ListedWindow & { timeMin: string | null }, through: boolean): boolean {
    const covered = this.covered(st, through);
    if (covered === null) return historyFrom(this.account.config) !== null;
    return this.within(Date.parse(this.floor(st.timeMin))) < covered - DAY_MS;
  }

  /**
   * `items` with those of `aged` whose page age deleted sent without a
   * version, so that the engine writes them again: their rows outlived the pages.
   */
  async withAged(items: SyncItem[], aged: ReadonlySet<string>): Promise<SyncItem[]> {
    if (this.engine === null || aged.size === 0) return items;
    const r = await this.engine.query<{ external_id: string; page_slug: string }>(
      `SELECT external_id, page_slug FROM connector_items WHERE account_id = $1 AND external_id = ANY($2::text[]) AND page_slug IS NOT NULL`,
      [this.account.id, [...aged]],
    );
    const live = await livePages(this.engine, r.rows.map(row => row.page_slug));
    const gone = new Set(r.rows.filter(row => !live.has(row.page_slug)).map(row => row.external_id));
    return items.map(item => ("slug" in item && item.unchanged === undefined && gone.has(item.externalId) ? { ...item, version: null } : item));
  }
}

/** When a rendered event was last active (ms), as the calendar renderer has it. */
export function lastActive(item: SyncItem): number {
  const at = "truth" in item ? item.truth?.["last_activity_at"] : undefined;
  return typeof at === "string" ? Date.parse(at) : Number.NaN;
}

/** A series' occurrences in a window, oldest first, each with its version. */
export interface Occurrences { list: CalendarOccurrence[]; versions: string[]; truncated: boolean }

/** The newest of a series' occurrences between `lo` and `hi` (ms), read by `slice` a part of a long window at a time, newest part first. */
export async function newestOccurrences(
  lo: number, hi: number, startsAt: number, slice: (lo: number, hi: number) => Promise<Occurrences | { response: ConnectorResponse }>,
): Promise<Occurrences | { response: ConnectorResponse }> {
  let from = Math.max(lo, hi - OCCURRENCE_SLICE_MS);
  const newest = await slice(from, hi);
  if ("response" in newest) return newest;
  let out: Occurrences = newest;
  // Nothing lies before the series' own start; a day is left for one moved ahead of it.
  const end = Number.isFinite(startsAt) ? Math.max(lo, startsAt - DAY_MS) : lo;
  while (from > end && !out.truncated) {
    const next = Math.max(lo, from - OCCURRENCE_SLICE_MS);
    const part = await slice(next, from);
    if ("response" in part) return part;
    const list = [...part.list, ...out.list];
    const versions = [...part.versions, ...out.versions];
    out = { list: list.slice(-MAX_OCCURRENCES), versions: versions.slice(-MAX_OCCURRENCES), truncated: part.truncated || list.length > MAX_OCCURRENCES };
    from = next;
  }
  return out;
}

/**
 * A pass part-way through its pages, stored as the stream's cursor. Google's
 * own sync tokens are opaque strings that never start with `{`, so a stored
 * cursor is one or the other.
 *
 *   full  — listing everything and keeping what touches the window;
 *           `since` is set on a relist and is when it began, for the
 *           reconcile at its end;
 *   delta — reading the changes after sync token `token`.
 *
 * `timeMin` is the stream's floor: where the first sync's history window
 * began, or a longer history chosen since. Every later pass carries it, so the
 * window is never widened past what the owner asked for, and retention only
 * narrows it. `listedAt` is when
 * the last full pass finished, so the weekly relist knows when it is due.
 * Both are unknown for a bare token. `changes` is where the changes are read
 * from in every run a full pass takes: the delta a relist was begun from, or
 * one without a token, which asks for what was modified since `updatedMin`
 * and keeps in `since` when it asked, the next one's `updatedMin`.
 */
interface PassState extends ListedWindow {
  v: 1;
  mode: "full" | "delta";
  timeMin: string | null;
  token: string | null;
  pageToken: string | null;
  since: string | null;
  listedAt: string | null;
  updatedMin?: string;
  changes?: PassState;
}

const MAX_CURSOR_FIELD = 4096;
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
const RELIST_EVERY_MS = 7 * DAY_MS;

function cursorField(v: unknown): string | null | undefined {
  if (v === null) return null;
  return typeof v === "string" && v !== "" && v.length <= MAX_CURSOR_FIELD ? v : undefined;
}

/** The stored cursor as a pass; null for none, or for one this version cannot read. */
export function parsePassCursor(cursor: string | null): PassState | null {
  if (cursor === null || cursor === "") return null;
  if (!cursor.startsWith("{")) return { v: 1, mode: "delta", timeMin: null, token: cursor, pageToken: null, since: null, listedAt: null };
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || (raw.mode !== "full" && raw.mode !== "delta")) return null;
  const timeMin = cursorField(raw.timeMin);
  const token = cursorField(raw.token);
  const pageToken = cursorField(raw.pageToken);
  const since = cursorField(raw.since);
  const listedAt = raw.listedAt === undefined ? null : cursorField(raw.listedAt);
  if (timeMin === undefined || token === undefined || pageToken === undefined || since === undefined || listedAt === undefined) return null;
  const updatedMin = typeof raw.updatedMin === "string" && !Number.isNaN(Date.parse(raw.updatedMin)) ? raw.updatedMin : undefined;
  if (raw.mode === "full" ? timeMin === null : token === null && updatedMin === undefined) return null;
  if (timeMin !== null && Number.isNaN(Date.parse(timeMin))) return null;
  if ((since !== null && Number.isNaN(Date.parse(since))) || (listedAt !== null && Number.isNaN(Date.parse(listedAt)))) return null;
  const listed = listedWindow(raw);
  // One this version cannot read is only left out: the relist goes on, and its end reads everything.
  const changes = raw.mode === "full" && isRecord(raw.changes) ? parsePassCursor(JSON.stringify(raw.changes)) : null;
  const kept = changes?.mode === "delta" ? { changes } : {};
  return listed === null ? null : { v: 1, mode: raw.mode, timeMin, token, pageToken, since, listedAt, ...listed, ...(updatedMin === undefined ? {} : { updatedMin }), ...kept };
}

const UNTIL_RE = /(?:^|;)UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?(?:;|$)/;

/**
 * Whether a series' rule ended before `lo` (ms), read from its RRULE UNTIL.
 * Anything it cannot be sure of (no UNTIL, a COUNT, an RDATE, a rule it
 * cannot read) is false: the series is then expanded and judged by its
 * occurrences instead.
 */
export function seriesEndedBefore(recurrence: readonly string[], lo: number): boolean {
  let rules = 0;
  for (const line of recurrence) {
    if (line.length > 2048) return false;
    const upper = line.toUpperCase();
    if (upper.startsWith("EXRULE:") || upper.startsWith("EXDATE")) continue;
    if (!upper.startsWith("RRULE:")) return false;
    const m = UNTIL_RE.exec(upper.slice("RRULE:".length));
    if (m === null) return false;
    const [, y, mo, d, h = "00", mi = "00", s = "00"] = m;
    const until = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    // A date-only UNTIL still allows an occurrence that day.
    const last = m[4] === undefined ? until + DAY_MS : until;
    if (!Number.isFinite(last) || last >= lo) return false;
    rules++;
  }
  return rules > 0;
}

function invalid(res: ConnectorResponse, what: string): PageResult {
  return { ok: false, response: { ...res, class: "challenge", body: null, error: `unexpected ${what} response` } };
}

function when(v: unknown): { at: string; allDay: boolean } | null {
  if (!isRecord(v)) return null;
  const dateTime = str(v.dateTime);
  if (dateTime !== null) return { at: dateTime, allDay: false };
  const date = str(v.date);
  return date === null ? null : { at: date, allDay: true };
}

/** Whether an event (or a series' first occurrence) ended before `lo` (ms); unknown times are kept. */
function endsBefore(ev: Json, lo: number): boolean {
  const t = when(ev.end) ?? when(ev.start);
  const at = t === null ? Number.NaN : Date.parse(t.at);
  return Number.isFinite(at) && at < lo;
}

function status(v: unknown): CalendarEvent["status"] {
  return v === "tentative" || v === "cancelled" ? v : "confirmed";
}

function person(v: unknown): Person | null {
  if (!isRecord(v)) return null;
  const p = { name: str(v.displayName), email: str(v.email) };
  return p.name === null && p.email === null ? null : p;
}

function attendees(v: unknown): CalendarAttendee[] {
  if (!Array.isArray(v)) return [];
  const out: CalendarAttendee[] = [];
  for (const a of v) {
    // A room or a piece of equipment is not a participant.
    if (!isRecord(a) || a.resource === true) continue;
    const p = person(a);
    if (p !== null) out.push({ ...p, response: str(a.responseStatus) });
  }
  return out;
}

/** A Google event as the provider-neutral shape; null when it has no start. */
export function normalizeGoogleEvent(calendarId: string, ev: Json, occurrences?: { list: CalendarOccurrence[]; truncated: boolean }): CalendarEvent | null {
  const id = str(ev.id);
  const start = when(ev.start);
  if (id === null || start === null) return null;
  const end = when(ev.end);
  const recurrence = Array.isArray(ev.recurrence) ? ev.recurrence.filter((r): r is string => typeof r === "string") : [];
  return {
    id: itemKey(calendarId, id),
    iCalUID: str(ev.iCalUID),
    title: str(ev.summary) ?? "",
    description: str(ev.description),
    location: str(ev.location),
    start: start.at,
    end: end?.at ?? null,
    allDay: start.allDay,
    status: status(ev.status),
    organizer: person(ev.organizer),
    attendees: attendees(ev.attendees),
    recurrence: recurrence.length > 0 ? recurrence : null,
    ...(occurrences ? { occurrences: occurrences.list, occurrencesTruncated: occurrences.truncated } : {}),
  };
}

/**
 * The selected calendar a held item belongs to, and its event; `eventId` null
 * for the hold of a calendar itself. Null when that calendar is not selected.
 */
export function calendarOfItem(externalId: string, selected: Iterable<string>, keyOf: (id: string) => string): { calendarId: string; eventId: string | null } | null {
  for (const calendarId of selected) {
    const key = keyOf(calendarId);
    if (externalId === `calendar:${key}`) return { calendarId, eventId: null };
    if (externalId.startsWith(`${key}:`)) return { calendarId, eventId: externalId.slice(key.length + 1) };
  }
  return null;
}

/** Where an item's calendar stands among the selected ones' keys; null for a calendar no longer selected, or held because it cannot be read. */
export function calendarOrder(externalId: string, keys: readonly string[], held: ReadonlySet<string>): number | null {
  const at = keys.findIndex((key) => externalId.startsWith(`${key}:`));
  return at < 0 || held.has(`calendar:${keys[at]}`) ? null : at;
}

class Adapter implements SyncAdapter {
  private readonly calendars: Map<string, string>;
  private readonly reach: CalendarReach;
  /** The calendars proveContainer found to be the account's own. */
  private readonly owned = new Set<string>();
  /** Streams whose changes this run has read. */
  private readonly changesRead = new Set<string>();

  /** Widened by a relist in the stream's own cursor, so there is nothing for the older loader to read. */
  readonly older: OlderItems = {
    kind: "calendar",
    floor: (_stream, cursor) => {
      const st = parsePassCursor(cursor);
      return st === null ? null : this.reach.covered(st, st.mode === "delta");
    },
  };

  constructor(private readonly account: SyncAccount, private readonly now: () => number, env: NodeJS.ProcessEnv, engine: Engine | null) {
    this.calendars = new Map(selectedCalendars(account).map(id => [calendarStream(id), id]));
    this.reach = new CalendarReach(account, now, env, engine);
  }

  streams(): string[] {
    return (this.account.services ?? []).includes(GOOGLE_CALENDAR_SERVICE) ? [...this.calendars.keys()] : [];
  }

  /**
   * The earliest time anything of this stream is kept from (ms): its floor, or
   * retention's edge once that is later. Nothing older than the floor is ever
   * imported, whatever later passes see.
   */
  private windowLo(st: PassState): number {
    return this.reach.within(st.timeMin === null ? this.reach.firstFloor() : Date.parse(st.timeMin));
  }

  /** A new full pass over the first-sync window. */
  private firstPass(): PassState {
    return this.fullPass(iso(this.reach.firstFloor()), null);
  }

  /** A full pass from its first page. */
  private fullPass(timeMin: string, since: string | null): PassState {
    return {
      v: 1, mode: "full", timeMin, token: null, pageToken: null, since, listedAt: null, passFrom: iso(this.reach.within(Date.parse(timeMin))),
      changes: this.modifiedSince(timeMin, this.now() - RECONCILE_CLOCK_MARGIN_MS),
    };
  }

  /** The changes since `at` (ms), for a pass that has no sync token to read them with. */
  private modifiedSince(timeMin: string | null, at: number): PassState {
    return { v: 1, mode: "delta", timeMin, token: null, pageToken: null, since: null, listedAt: null, updatedMin: iso(at) };
  }

  /**
   * A relist over everything this stream keeps, or is to keep from now on;
   * once it is through, whatever it did not touch is missing.
   */
  private relist(st: PassState): PassState {
    // Set early so a touch stamped after a small clock step back still reads
    // as seen; runs are much further apart than the margin.
    const since = iso(this.now() - RECONCILE_CLOCK_MARGIN_MS);
    return { ...this.fullPass(this.reach.floor(st.timeMin), since), ...this.reach.listedFrom(st, st.mode === "delta") };
  }

  private relistDue(st: PassState): boolean {
    if (st.mode !== "delta" || st.pageToken !== null) return false;
    return (st.listedAt !== null && this.now() - Date.parse(st.listedAt) >= RELIST_EVERY_MS) || this.reach.widens(st, true);
  }

  /** A relist that reaches further back than the last one can bring in years of events: it takes the backfill caps. */
  rereadListing(cursor: string): boolean {
    const st = parsePassCursor(cursor);
    if (st === null || (st.mode === "full" ? st.since === null : st.pageToken !== null)) return false;
    return this.reach.widens(st, st.mode === "delta");
  }

  /** Before a run lists on, or begins a relist, it reads what changed. */
  loadsOld(stream: string, cursor: string | null): boolean | undefined {
    const st = parsePassCursor(cursor);
    return st !== null && (st.mode === "full" || this.relistDue(st)) ? this.changesRead.has(stream) : undefined;
  }

  /**
   * Events per listed page: never more than one run may store, or a run cap
   * below Google's default would stop every run inside the same first page.
   * The size follows the caps, not what is left of today's: Google pages a
   * listing by repeating one query with `pageToken`, so the size stays put
   * across a pass, and a page the day's leftover cannot hold is finished whole
   * by the next run.
   */
  private listPath(calendarId: string, st: PassState, budget: ItemBudget | undefined): string {
    const size = Math.min(Number(PAGE_SIZE), budget?.perRun ?? Number(PAGE_SIZE));
    const q = new URLSearchParams({ maxResults: String(size), showDeleted: "true", singleEvents: "false" });
    if (st.token !== null) q.set("syncToken", st.token);
    else if (st.mode === "delta") q.set("updatedMin", st.updatedMin!);
    if (st.pageToken !== null) q.set("pageToken", st.pageToken);
    return `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${q.toString()}`;
  }

  /** A selected calendar Google says is not there: one failing item, not a stopped run. */
  private calendarGone(calendarId: string): PageResult {
    const item: SyncItem = {
      externalId: `calendar:${calendarKey(calendarId)}`,
      version: null,
      failure: { code: "calendar_not_found", message: "the selected calendar was not found; it may have been deleted or unshared" },
    };
    return { ok: true, items: [item], deletions: [], checkpoint: null, done: true };
  }

  async page({ client, stream, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const calendarId = this.calendars.get(stream);
    if (calendarId === undefined) throw new Error(`google calendar adapter has no stream ${stream}`);
    let st = parsePassCursor(cursor);
    if (st === null) {
      st = this.firstPass();
      this.changesRead.add(stream);
    } else if (this.relistDue(st)) {
      st = { ...this.relist(st), changes: st };
    }
    if (st.mode === "full" && !this.changesRead.has(stream)) return this.changesPage(client, stream, calendarId, st, budget);
    const res = await this.passPage(client, calendarId, st, budget);
    if (res !== "lost") return res;
    this.changesRead.add(stream);
    return await this.passPage(client, calendarId, this.relist(st), budget) as PageResult;
  }

  /** One page of what changed since the full pass `st` began, or since the last run read it. */
  private async changesPage(client: ConnectorClient, stream: string, calendarId: string, st: PassState, budget: ItemBudget | undefined): Promise<PageResult> {
    // A pass begun before the changes were kept: what it began with is a day back, or when the relist says.
    const { changes = this.modifiedSince(st.timeMin, st.since === null ? this.now() - DAY_MS : Date.parse(st.since)), ...listing } = st;
    const first = changes.token === null && changes.pageToken === null;
    const res = await this.passPage(client, calendarId, first ? { ...changes, since: iso(this.now() - RECONCILE_CLOCK_MARGIN_MS) } : changes, budget);
    if (res === "lost") {
      // The listing reads everything anyway, so it goes on.
      this.changesRead.add(stream);
      const fresh = this.modifiedSince(st.timeMin, this.now() - DAY_MS);
      return { ok: true, items: [], deletions: [], checkpoint: JSON.stringify({ ...listing, changes: fresh }), done: false };
    }
    if (!res.ok || res.checkpoint === null) return res;
    if (res.done) this.changesRead.add(stream);
    return { ...res, checkpoint: JSON.stringify({ ...listing, changes: parsePassCursor(res.checkpoint) }), done: false };
  }

  /** One page of the pass `st` stands in; "lost" when Google no longer reads changes from where it stands. */
  private async passPage(client: ConnectorClient, calendarId: string, st: PassState, budget: ItemBudget | undefined): Promise<PageResult | "lost"> {
    let res = await client.get(this.listPath(calendarId, st, budget));
    if (st.pageToken !== null && (res.status === 400 || res.status === 410)) {
      // A page token Google no longer takes: that pass starts over.
      st = { ...st, pageToken: null, ...(st.mode === "full" ? { passFrom: iso(this.windowLo(st)) } : {}) };
      res = await client.get(this.listPath(calendarId, st, budget));
    }
    if (st.mode === "delta" && (res.status === 410 || (st.token === null && (res.status === 400 || res.class === "forbidden")))) return "lost";
    if (res.status === 404 && calendarId !== "primary") return this.calendarGone(calendarId);
    if (res.class !== "ok") return { ok: false, response: res };
    if (!isRecord(res.body) || (res.body.items !== undefined && !Array.isArray(res.body.items))) return invalid(res, "events");
    const events = ((res.body.items ?? []) as unknown[]).filter(isRecord);
    const full = st.mode === "full";
    const lo = this.windowLo(st);
    if (full && st.passFrom !== undefined) st = { ...st, passFrom: iso(Math.max(lo, Date.parse(st.passFrom))) };

    const items: SyncItem[] = [];
    const deletions = new Set<string>();
    const missing = new Set<string>();
    // The whole calendar is listed: what is older than the window is there all the same, not gone.
    const seen: string[] = [];
    const rendered = new Set<string>();
    const touchedSeries = new Set<string>();
    for (const ev of events) {
      const id = str(ev.id);
      if (id === null) continue;
      const seriesId = str(ev.recurringEventId);
      if (seriesId !== null) {
        // A full listing carries every live series itself.
        if (!full) touchedSeries.add(seriesId);
        continue;
      }
      if (ev.status === "cancelled") {
        deletions.add(itemKey(calendarId, id));
        continue;
      }
      if (typeof ev.eventType === "string" && SKIPPED_EVENT_TYPES.has(ev.eventType)) continue;
      if (Array.isArray(ev.recurrence) && ev.recurrence.length > 0) {
        rendered.add(id);
        const ended = seriesEndedBefore(ev.recurrence.filter((r): r is string => typeof r === "string"), lo);
        const item = ended ? null : await this.seriesItem(client, calendarId, ev, lo);
        if (item === null) {
          seen.push(itemKey(calendarId, id));
          continue;
        }
        if ("response" in item) return { ok: false, response: item.response };
        items.push(item);
        continue;
      }
      if (endsBefore(ev, lo)) {
        seen.push(itemKey(calendarId, id));
        continue;
      }
      items.push(this.renderItem(calendarId, ev, typeof ev.etag === "string" ? ev.etag : null));
    }
    for (const seriesId of touchedSeries) {
      if (rendered.has(seriesId) || deletions.has(itemKey(calendarId, seriesId))) continue;
      const out = await this.reloadSeries(client, calendarId, seriesId, lo);
      if (out === null) continue;
      if ("response" in out) return { ok: false, response: out.response };
      if ("deleted" in out) deletions.add(out.deleted);
      else if ("missing" in out) missing.add(out.missing);
      else items.push(out);
    }
    const gone = { deletions: [...deletions], missing: [...missing] };

    // What was active only before the last listing's start may have been deleted by age.
    const before = full && st.listedFrom !== undefined ? Date.parse(st.listedFrom) : Number.NEGATIVE_INFINITY;
    const written = await this.reach.withAged(items, new Set(items.filter(i => lastActive(i) < before).map(i => i.externalId)));

    const nextPage = str(res.body.nextPageToken);
    if (nextPage !== null) {
      if (nextPage.length > MAX_CURSOR_FIELD) return invalid(res, "events (page token too long)");
      return { ok: true, items: written, ...gone, seen, checkpoint: JSON.stringify({ ...st, pageToken: nextPage }), done: false };
    }
    if (st.mode === "delta" && st.token === null) {
      const next: PassState = { ...st, pageToken: null, since: null, updatedMin: st.since! };
      return { ok: true, items: written, ...gone, seen, checkpoint: JSON.stringify(next), done: true };
    }
    const syncToken = str(res.body.nextSyncToken);
    // Without it the next run could only read this last page again.
    if (syncToken === null || syncToken.length > MAX_CURSOR_FIELD) return invalid(res, "events (no usable sync token on the last page)");
    const next: PassState = {
      v: 1, mode: "delta", timeMin: st.timeMin, token: syncToken, pageToken: null, since: null,
      listedAt: full ? new Date(this.now()).toISOString() : st.listedAt,
      ...(!full ? this.reach.listedFrom(st, true) : st.passFrom === undefined ? {} : { listedFrom: st.passFrom }),
    };
    const reconcile = full && st.since !== null ? { prefix: `${calendarKey(calendarId)}:`, unseenSince: st.since } : null;
    return {
      ok: true, items: written, ...gone, seen, checkpoint: JSON.stringify(next), done: true,
      cleared: [`calendar:${calendarKey(calendarId)}`], ...(reconcile ? { reconcile } : {}),
    };
  }

  /** An event on several of the account's calendars is written from the first selected one that can be read, the primary before all. */
  copyOrder(externalId: string, held: ReadonlySet<string>): number | null {
    return calendarOrder(externalId, [...this.calendars.values()].map(calendarKey), held);
  }

  /** One held event by its id, judged by the window its calendar's cursor keeps. */
  async refetch({ client, externalId, cursor }: RefetchContext): Promise<RefetchResult | null> {
    const named = calendarOfItem(externalId, this.calendars.values(), calendarKey);
    if (named === null) return { kind: "released" };
    const st = named.eventId === null ? null : parsePassCursor(await cursor(calendarStream(named.calendarId)));
    if (named.eventId === null || st === null) return null;
    const { calendarId, eventId } = named;
    const lo = this.windowLo(st);
    const res = await client.get(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`);
    // Google's own 404 and nothing else: missing, and asked about by proveGone.
    if (res.class !== "ok") return proofRefusal(res) === null ? { kind: "missing" } : { kind: "failed", response: res };
    const ev = res.body;
    if (!isRecord(ev) || str(ev.id) !== eventId) return { kind: "failed", response: { ...res, class: "challenge", body: null, error: "unexpected event response" } };
    if (ev.status === "cancelled") return { kind: "deleted" };
    if (typeof ev.eventType === "string" && SKIPPED_EVENT_TYPES.has(ev.eventType)) return { kind: "released" };
    if (Array.isArray(ev.recurrence) && ev.recurrence.length > 0) return refetchOutcome(await this.seriesItem(client, calendarId, ev, lo));
    return refetchOutcome(endsBefore(ev, lo) ? null : this.renderItem(calendarId, ev, typeof ev.etag === "string" ? ev.etag : null));
  }

  containerKey({ externalId }: ProofContext): string {
    return externalId.split(":")[0]!;
  }

  /** The calendar as the account has it listed, which also says whether it is its own. */
  async proveContainer({ client, externalId }: ProofContext): Promise<ContainerVerdict> {
    const named = calendarOfItem(externalId, this.calendars.values(), calendarKey);
    // No calendar to ask: proveGone says so for each of its events.
    if (named === null) return { verdict: "open" };
    const res = await client.get(`/calendar/v3/users/me/calendarList/${encodeURIComponent(named.calendarId)}?fields=id,accessRole`);
    if (named.calendarId === "primary" || (isRecord(res.body) && res.body.accessRole === "owner")) this.owned.add(named.calendarId);
    return containerOpen(res);
  }

  async proveGone({ client, externalId, evidence }: ProofContext): Promise<ProofVerdict> {
    const named = calendarOfItem(externalId, this.calendars.values(), calendarKey);
    if (named === null || named.eventId === null) return { verdict: "no_access" };
    const { calendarId, eventId } = named;
    const res = await client.get(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?fields=id,status`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    // A 404: only on the account's own calendar, or for an event Google had called cancelled, does nothing but a deletion answer so.
    if (res.class !== "ok") return { verdict: this.owned.has(calendarId) || evidence === "explicit" ? "gone" : "no_access" };
    if (!isRecord(res.body) || str(res.body.id) !== eventId) return { verdict: "postponed", why: "unreadable" };
    return { verdict: res.body.status === "cancelled" ? "gone" : "alive" };
  }

  private renderItem(calendarId: string, ev: Json, version: string | null, occurrences?: { list: CalendarOccurrence[]; truncated: boolean }): SyncItem {
    const externalId = itemKey(calendarId, str(ev.id) ?? "");
    const event = normalizeGoogleEvent(calendarId, ev, occurrences);
    if (event === null) return { externalId, version, failure: { code: "invalid_event", message: "the event has no start" } };
    const ctx: ConnectorContext = { service: "google_calendar", accountLabel: this.account.accountLabel ?? "", refScope: refScope(this.account.config) };
    try {
      return { ...syncItemFromPage(renderCalendarEvent(ctx, event), version, { enrich: true }), sourceUrl: str(ev.htmlLink) };
    } catch (e) {
      // The message can quote event text; only the error's kind is kept.
      return { externalId, version, failure: { code: "render_failed", message: `the event could not be rendered (${e instanceof Error ? e.name : "error"})` } };
    }
  }

  /**
   * A series master rendered with its occurrences inside the window; null
   * for a series that began before `lo` and has no occurrence in the window.
   */
  private async seriesItem(client: ConnectorClient, calendarId: string, master: Json, lo: number): Promise<SyncItem | { response: ConnectorResponse } | null> {
    const id = str(master.id)!;
    const starts = when(master.start);
    const occ = await newestOccurrences(lo, this.now() + FORWARD_DAYS * DAY_MS, starts === null ? Number.NaN : Date.parse(starts.at),
      (from, to) => this.occurrences(client, calendarId, id, from, to));
    if ("response" in occ) {
      if (occ.response.class !== "forbidden") return occ;
      return { externalId: itemKey(calendarId, id), version: null, failure: { code: "instances_unavailable", message: occ.response.error ?? "instances unavailable" } };
    }
    if (occ.list.length === 0 && !occ.truncated && endsBefore(master, lo)) return null;
    const version = shortHash([typeof master.etag === "string" ? master.etag : "", ...occ.versions, occ.truncated ? "+" : ""].join("|"));
    return this.renderItem(calendarId, master, version, { list: occ.list, truncated: occ.truncated });
  }

  /** Fetch a series whose occurrence changed: its page again, or that it is cancelled or not found. */
  private async reloadSeries(
    client: ConnectorClient,
    calendarId: string,
    seriesId: string,
    lo: number,
  ): Promise<SyncItem | { deleted: string } | { missing: string } | { response: ConnectorResponse } | null> {
    const res = await client.get(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(seriesId)}`);
    if (res.status === 404 || res.status === 410) return { missing: itemKey(calendarId, seriesId) };
    if (res.class !== "ok") {
      if (res.class !== "forbidden") return { response: res };
      return { externalId: itemKey(calendarId, seriesId), version: null, failure: { code: "series_unavailable", message: res.error ?? "series unavailable" } };
    }
    if (!isRecord(res.body)) return { response: { ...res, class: "challenge", body: null, error: "unexpected event response" } };
    if (res.body.status === "cancelled") return { deleted: itemKey(calendarId, seriesId) };
    if (typeof res.body.eventType === "string" && SKIPPED_EVENT_TYPES.has(res.body.eventType)) return null;
    return this.seriesItem(client, calendarId, res.body, lo);
  }

  private async occurrences(
    client: ConnectorClient,
    calendarId: string,
    seriesId: string,
    lo: number,
    hi: number,
  ): Promise<Occurrences | { response: ConnectorResponse }> {
    const window = { timeMin: new Date(lo).toISOString(), timeMax: new Date(hi).toISOString() };
    const list: CalendarOccurrence[] = [];
    const versions: string[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_INSTANCE_PAGES; page++) {
      const q = new URLSearchParams({ timeMin: window.timeMin, timeMax: window.timeMax, maxResults: PAGE_SIZE });
      if (pageToken !== null) q.set("pageToken", pageToken);
      const res = await client.get(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(seriesId)}/instances?${q.toString()}`);
      if (res.class !== "ok") return { response: res };
      if (!isRecord(res.body) || (res.body.items !== undefined && !Array.isArray(res.body.items))) {
        return { response: { ...res, class: "challenge", body: null, error: "unexpected instances response" } };
      }
      for (const inst of ((res.body.items ?? []) as unknown[]).filter(isRecord)) {
        const start = when(inst.start);
        const s = start === null ? Number.NaN : Date.parse(start.at);
        // Google bounds the expansion already; this keeps the window ours whatever it sends.
        if (!Number.isFinite(s) || s < lo || s >= hi || inst.status === "cancelled") continue;
        if (list.length >= MAX_OCCURRENCES) return { list, versions, truncated: true };
        list.push({ start: start!.at, end: when(inst.end)?.at ?? null, status: status(inst.status) });
        versions.push(`${str(inst.id) ?? ""}@${typeof inst.etag === "string" ? inst.etag : ""}`);
      }
      pageToken = str(res.body.nextPageToken);
      if (pageToken === null) return { list, versions, truncated: false };
    }
    return { list, versions, truncated: true };
  }
}

export function googleCalendarAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}

export interface GoogleCalendarEntry {
  id: string;
  /** The calendar's name as its owner set it: outside text, for display only. */
  summary: string;
  primary: boolean;
  accessRole: string;
}

/**
 * The calendars the account can read events of, primary first, for the owner
 * to pick from. Busy-only calendars carry no event details and are left out.
 */
export async function listGoogleCalendars(client: ConnectorClient): Promise<GoogleCalendarEntry[]> {
  const out: GoogleCalendarEntry[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const q = new URLSearchParams({ minAccessRole: "reader", maxResults: PAGE_SIZE });
    if (pageToken !== null) q.set("pageToken", pageToken);
    const res = await client.get(`/calendar/v3/users/me/calendarList?${q.toString()}`);
    if (res.class !== "ok") throw new Error(`calendar list failed: ${res.error ?? res.class}`);
    if (!isRecord(res.body)) throw new Error("calendar list failed: unexpected response");
    for (const c of (Array.isArray(res.body.items) ? res.body.items : []).filter(isRecord)) {
      const id = str(c.id);
      const role = str(c.accessRole);
      if (id === null || role === null || !READABLE_ROLES.has(role) || c.deleted === true) continue;
      out.push({ id, summary: (str(c.summary) ?? id).slice(0, 200), primary: c.primary === true, accessRole: role });
    }
    pageToken = str(res.body.nextPageToken);
    if (pageToken === null) break;
  }
  return out.sort((a, b) => Number(b.primary) - Number(a.primary));
}
