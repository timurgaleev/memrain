/**
 * The Teams meeting transcript adapter: transcripts of the signed-in user's
 * scheduled Teams meetings, one meeting page per transcript (the shared
 * meeting renderer, as Fireflies'), linked to the meeting's calendar event
 * page rather than writing a second one.
 *
 * Graph facts relied on (learn.microsoft.com/graph/api, v1.0, delegated,
 * work or school accounts only):
 *   - transcripts hang off an online meeting id, and the delegated way to the
 *     id is the meeting's join link: `GET /me/onlineMeetings?$filter=
 *     JoinWebUrl eq '<link, URL-encoded>'` (onlinemeeting-get,
 *     OnlineMeetings.Read). The links come from the calendars the Outlook
 *     calendar adapter syncs (the default one's `/me/calendarView` and each
 *     selected calendar's `/me/calendars/{id}/calendarView`, Calendars.Read;
 *     a selected calendar that answers 404 is skipped): the account-wide
 *     listing (getAllTranscripts) takes application permissions only;
 *   - `GET /me/onlineMeetings/{id}/transcripts` lists a meeting's transcripts
 *     and `.../transcripts/{tid}/content` returns one as WebVTT with
 *     `<v Speaker>` voice tags (onlinemeeting-list-transcripts,
 *     calltranscript-get, OnlineMeetingTranscript.Read.All, which needs an
 *     administrator's consent). It works for the organizer and for users on
 *     the meeting's calendar invite, until the meeting expires; a recurring
 *     meeting shares one join link and lists every occurrence's transcripts;
 *   - a tenant can turn Graph access to transcripts off: every request then
 *     answers 403 `GraphAccessToTranscriptsDisabled`, and no retry helps. It
 *     can also turn speaker attribution off: the WebVTT request answers 403
 *     `SpeakerAttributionNotAllowed`, and the same content without speakers
 *     is read with `Accept: application/vnd.microsoft.graph.transcript+text`.
 *
 * Each pass reads the calendar from the last scanned time less a 48-hour
 * lookback (a transcript is ready only after its meeting) to now, or from the
 * history floor (kept in the cursor as `floor`) on the first pass, one day per
 * stream page; the cursor's `pos` moves a day at a time, and `scannedTo` to
 * the run's start once the last day is through. A member's account reads at
 * most the last MEMBER_HISTORY_DAYS unless they chose a longer history, so a
 * team's first syncs stay small under the one Graph budget their organization
 * shares. A run fetches at most
 * MAX_TRANSCRIPTS_PER_RUN transcripts; the slice it stopped in is listed
 * again by the next run. A transcript belongs to the day it was started in,
 * and is found through the meetings that start in that day or the day
 * before (so a meeting that ran past midnight is covered); a transcript
 * started later than that after its meeting's start, by reusing an old join
 * link, is not found. Meeting ids and transcript lists are asked for once
 * per run. A day listing more events than MAX_EVENT_PAGES, or a meeting
 * listing more transcripts than MAX_TRANSCRIPT_PAGES, fails loudly instead of
 * being stored in part. A transcript without an `endDateTime` is still being
 * written and waits for a later run; one already stored at the same times,
 * or held by the engine, is not fetched again; one whose content has no cue
 * fails and is read again. A page cut by the item budget lists the same day
 * again.
 *
 * While a pass takes several runs, each run first reads the days up to now
 * from the last such read (`live` in the cursor) less the lookback, newest day
 * first, with at most half of the run's requests, and then goes on at `pos`; the
 * pass lists those days once more when it comes to them. A pass with no more
 * than the lookback left before it reads that rest as it is.
 *
 * A longer history chosen later (older.ts) reads the same day slices between
 * two times, newest day first, against the same per-run transcript limit, of
 * which half stays for new transcripts when the older turn comes first; a
 * member may choose more than MEMBER_HISTORY_DAYS that way. Graph's reference
 * names no limit on how far back calendarView reads, but it lists a meeting's
 * transcripts only until the meeting expires (a one-time meeting 60 days after
 * its scheduled time, unless it is joined or changed again), and an
 * organization may delete transcripts sooner: what Graph no longer has (404 or
 * 410) is passed over there, neither an item nor a failure.
 *
 * Nothing here reports a deletion: Graph has no feed that names a deleted
 * transcript, and one that is not listed any more may have expired with
 * its meeting instead. A stored page stays until a person removes it (the
 * service's `history.limit` says so where it is chosen).
 *
 * The meeting page's compiled truth names the calendar event page
 * (`calendar_event`, the slug the Outlook calendar adapter of the same
 * Microsoft account writes, keyed by the event's iCalUID, or its series
 * master's for an occurrence) and `event_dedupe_key`, and its body links it
 * with a wikilink. A tenant that turned transcripts off ends the run as
 * forbidden with that code; a meeting Graph will not show is one held item.
 *
 * Everything a transcript holds is outside text: meeting credentials are
 * removed from the title, every name and every line before the shared
 * renderer secret-scans and neutralizes it.
 */
import { ownerMemberId } from "../../brain-owner.ts";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { redactMeetingCredentials } from "../meeting-redact.ts";
import { renderMeeting, type RenderedConnectorPage } from "../render.ts";
import { firstFloor, HISTORY_FROM, type OlderItems, type OlderPageContext, type OlderPageResult } from "../older.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { getItem, holdStands, livePages, settledItemVersions } from "../sync-store.ts";
import { accountRef, refScope, shortHash, type ConnectorContext, type MeetingSentence, type Person } from "../model.ts";
import type { Engine } from "../../engine/interface.ts";
import type { PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "../sync-engine.ts";
import type { AdapterContext } from "../providers.ts";
import { selectedCalendars } from "../google/calendar.ts";
import { calendarBase, graphTime, OUTLOOK_CALENDAR_SERVICE } from "./calendar.ts";
import { graphGet, graphInnerErrorCode, graphLinkPath } from "./graph-client.ts";
import { TEAMS_HISTORY_DAYS, TEAMS_MAX_HISTORY_DAYS } from "./teams-chat.ts";

/** The account service this adapter syncs. */
export const TEAMS_TRANSCRIPTS_SERVICE = "teams_transcripts";
export const TEAMS_TRANSCRIPTS_STREAM = "teams_transcripts";
export const TRANSCRIPTS_DISABLED = "GraphAccessToTranscriptsDisabled";
export const SPEAKERS_NOT_ALLOWED = "SpeakerAttributionNotAllowed";
export const UNATTRIBUTED_FORMAT = "application/vnd.microsoft.graph.transcript+text";

const LOOKBACK_MS = 48 * 3_600_000;
const DAY_MS = 86_400_000;
/** The calendar is read one slice of this length per stream page. */
const SLICE_MS = DAY_MS;
const PAGE_SIZE = 50;
/** Pages of one listing: two days of the calendar (a slice and the day before it), 1,000 events each. */
const MAX_EVENT_PAGES = 40;
const MAX_TRANSCRIPT_PAGES = 20;
export const MAX_TRANSCRIPTS_PER_RUN = 25;
export const MEMBER_HISTORY_DAYS = 14;
/** A transcript body past this is not read: no meeting produces one. */
const MAX_CONTENT_BYTES = 16 * 1024 * 1024;
const GRAPH_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** A turn longer than this starts a new line: the renderer keeps 4000 characters per line. */
const MAX_TURN_CHARS = 3_000;
const MAX_PARTICIPANTS = 200;
/** A transcript may start this long before its occurrence's scheduled start (a meeting opened early), or after its end (one that ran over). */
const OCCURRENCE_SLACK_MS = 15 * 60_000;
/** An event listed without an end may have run this long. */
const OPEN_END_MS = 4 * 3_600_000;
const TEAMS_JOIN_RE = /^https:\/\/teams\.(?:microsoft|live)\.com\/(?:l\/meetup-join|meet)\//i;
const CALENDAR_SELECT = "id,iCalUId,subject,start,end,isAllDay,isCancelled,isOnlineMeeting,onlineMeeting,organizer,attendees,type,seriesMasterId";

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function timeMs(v: unknown): number {
  return typeof v === "string" && v.length <= 64 ? Date.parse(v) : Number.NaN;
}

function enc(v: string): string {
  return encodeURIComponent(v);
}

/** A name or title is outside text that lands on the page: its meeting credentials go too. */
function redacted(v: string): string {
  return redactMeetingCredentials(v).text.trim();
}

// ---------------------------------------------------------------------------
// WebVTT.

// Graph may write a cue before the transcript's zero point with a negative offset.
const CUE_TIME_RE = /^\s*-?(?:\d{1,3}:)?\d{2}:\d{2}[.,]\d{3}\s+-->\s+/;
const VOICE_RE = /^<v(?:\.[^\s>]{0,40})?\s+([^>]{1,200})>/;
const TAG_RE = /<\/?[a-z][^<>]{0,200}>/gi;

/**
 * A WebVTT transcript as speaker turns: each cue's `<v Name>` voice tag names
 * its speaker, other inline tags go, and consecutive cues of one speaker join
 * into one turn up to MAX_TURN_CHARS. The unattributed format has the same
 * cues without voice tags and without the `WEBVTT` header, so cues are found
 * by their timing line alone. Linear in the text: line splits and bounded
 * patterns only.
 */
export function parseVtt(text: string): MeetingSentence[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: MeetingSentence[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!CUE_TIME_RE.test(lines[i]!)) continue;
    const payload: string[] = [];
    for (i++; i < lines.length && lines[i]!.trim() !== ""; i++) payload.push(lines[i]!.trim());
    const joined = payload.join(" ");
    const voice = VOICE_RE.exec(joined);
    const speaker = voice ? voice[1]!.trim() : "";
    const said = joined.replace(TAG_RE, "").replace(/\s+/g, " ").trim();
    if (said === "") continue;
    const last = out.at(-1);
    if (last !== undefined && last.speaker === speaker && last.text.length + said.length < MAX_TURN_CHARS) {
      out[out.length - 1] = { speaker, text: `${last.text} ${said}` };
    } else {
      out.push({ speaker, text: said });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The calendar side: which meetings had a Teams join link, and their pages.

interface OnlineEvent {
  joinUrl: string;
  subject: string;
  start: number;
  end: number | null;
  /** What Graph gives every copy of the event, on whichever calendar; each occurrence of a series has its own. */
  uid: string | null;
  /** The event's own iCalUID, or null when it is an occurrence (its series' is looked up). */
  iCalUID: string | null;
  seriesMasterId: string | null;
  people: Person[];
}

function person(v: unknown): Person | null {
  if (!isRecord(v) || !isRecord(v.emailAddress)) return null;
  const p = { name: str(v.emailAddress.name), email: str(v.emailAddress.address) };
  return p.name === null && p.email === null ? null : p;
}

function onlineEvent(ev: Json): OnlineEvent | null {
  if (ev.isCancelled === true) return null;
  const join = isRecord(ev.onlineMeeting) ? str(ev.onlineMeeting.joinUrl) : null;
  if (join === null || join.length > 2048 || !TEAMS_JOIN_RE.test(join)) return null;
  const allDay = ev.isAllDay === true;
  const start = Date.parse(graphTime(ev.start, allDay) ?? "");
  if (!Number.isFinite(start)) return null;
  const end = Date.parse(graphTime(ev.end, allDay) ?? "");
  const occurrence = ev.type === "occurrence" || ev.type === "exception";
  const people = [person(ev.organizer), ...(Array.isArray(ev.attendees) ? ev.attendees.filter(a => !isRecord(a) || a.type !== "resource").map(person) : [])];
  return {
    joinUrl: join,
    subject: str(ev.subject) ?? "",
    start,
    end: Number.isFinite(end) ? end : null,
    uid: str(ev.iCalUId) ?? str(ev.id),
    iCalUID: occurrence ? null : str(ev.iCalUId),
    seriesMasterId: occurrence ? str(ev.seriesMasterId) : null,
    people: people.filter((p): p is Person => p !== null),
  };
}

/** The page the Outlook calendar account of `accountLabel`, with its REF_SCOPE, writes for an event (render.ts renderCalendarEvent). */
export function calendarEventSlug(accountLabel: string, iCalUID: string, scope?: string): string {
  return `calendar/${accountRef(accountLabel, "microsoft", scope)}/${shortHash(`ical:${iCalUID}`)}`;
}

/**
 * Name the calendar event on the meeting page: its key, and its page in the
 * truth and as a wikilink under the heading. No `slug`, no page to name.
 */
function linkCalendarEvent(page: RenderedConnectorPage, slug: string | null, iCalUID: string): RenderedConnectorPage {
  const event_dedupe_key = shortHash(`ical:${iCalUID}`);
  if (slug === null) return { ...page, truth: { ...page.truth, event_dedupe_key } };
  const lines = page.body.split("\n");
  const at = lines.findIndex(l => l.startsWith("Meeting · "));
  lines.splice(at + 1, 0, "", `Calendar event: [[${slug}]]`);
  return {
    ...page,
    body: lines.join("\n"),
    truth: { ...page.truth, calendar_event: slug, event_dedupe_key },
  };
}

// ---------------------------------------------------------------------------
// The adapter.

/**
 * `scannedTo`: where the last whole pass ended (null before the first one).
 * `pos`: where the pass under way resumes, one day slice at a time; null
 * between passes.
 */
interface TranscriptState {
  v: 1;
  scannedTo: string | null;
  pos: string | null;
  /** In the slice at `pos`: the last meeting a run read through before its request allowance ran out. */
  after?: string;
  /** While a pass is under way: up to when the newest days were read apart from it. */
  live?: string;
  /** Where the first pass began; absent in a cursor written before this was kept. */
  floor?: string;
}

/** An older load's place: the end of the day slice it is in, and the last meeting read through in it. */
const OLDER_POS_RE = /^(\d{4}-\d{2}-\d{2}T[0-9:.]{8,12}Z)(?:\|(meeting:[0-9a-f]{16}))?$/;

/** What reading one day slice came to: read through, cut by the item or transcript limits, or out of requests. */
interface SliceRead {
  items: SyncItem[];
  end: "through" | "cut" | "spent";
  /** The last meeting read through, for a run that goes on in this slice. */
  after: string | null;
}

function parseCursor(cursor: string | null): TranscriptState | null {
  if (cursor === null || !cursor.startsWith("{")) return null;
  try {
    const raw = JSON.parse(cursor) as unknown;
    if (!isRecord(raw) || raw.v !== 1) return null;
    const scannedTo = raw.scannedTo ?? null;
    const pos = raw.pos ?? null;
    if (scannedTo !== null && !Number.isFinite(timeMs(scannedTo))) return null;
    if (pos !== null && !Number.isFinite(timeMs(pos))) return null;
    const after = typeof raw.after === "string" && raw.after.length <= 200 && pos !== null ? raw.after : null;
    const floor = Number.isFinite(timeMs(raw.floor)) ? raw.floor as string : null;
    const live = pos !== null && Number.isFinite(timeMs(raw.live)) ? raw.live as string : null;
    return { v: 1, scannedTo: scannedTo as string | null, pos: pos as string | null, ...(live === null ? {} : { live }), ...(after === null ? {} : { after }), ...(floor === null ? {} : { floor }) };
  } catch {
    return null;
  }
}

function configInt(account: SyncAccount, key: string, min: number, max: number): number | null {
  const v = account.config?.[key];
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** Graph's answer when the tenant turned transcripts off: the run stops, saying so. */
function transcriptsDisabled(res: ConnectorResponse): ConnectorResponse {
  return {
    ...res,
    class: "forbidden",
    error: `Microsoft Graph refused meeting transcripts for the whole organization (${TRANSCRIPTS_DISABLED}): `
      + "a Teams administrator has to allow Graph API access to transcripts; see docs/connectors/MICROSOFT.md, Teams",
  };
}

function badBody(res: ConnectorResponse, what: string): ConnectorResponse {
  return { ...res, class: "challenge", body: null, error: `unexpected ${what} response` };
}

/** A meeting or transcript Graph will not show: one held item, so the other meetings go on. */
function unavailable(externalId: string, res: ConnectorResponse, what: string, version: string | null = null): SyncItem {
  return { externalId, version, failure: { code: `${what}_unavailable`, message: `Graph did not show the ${what} (HTTP ${res.status})`, holdNow: true } };
}

/** Graph no longer has it: an expired meeting, a deleted transcript. */
function isGone(res: ConnectorResponse): boolean {
  return res.status === 404 || res.status === 410;
}

/** A response that ends the run (a rate limit, a server error, a lost credential), as opposed to one meeting's refusal. */
function endsRun(res: ConnectorResponse): boolean {
  return res.class !== "forbidden" || res.status === 0 || graphInnerErrorCode(res) === TRANSCRIPTS_DISABLED;
}

class TranscriptsAdapter implements SyncAdapter {
  readonly older: OlderItems = {
    kind: "meeting",
    floor: (_stream, cursor) => {
      const st = parseCursor(cursor);
      // The first pass is still under way.
      if (st === null || st.scannedTo === null) return null;
      // A cursor without its floor began at least as far back as a first pass without a choice would today.
      return st.floor === undefined ? this.defaultFloorMs() : Date.parse(st.floor);
    },
    page: (ctx) => this.olderPage(ctx),
  };

  /** Fixed once per run, so every page of a window asks the same question. */
  private readonly runAt: number;
  private readonly masters = new Map<string, string | null>();
  /** Per run: neighbouring days list the same meetings, which are asked about once. */
  private readonly meetingIds = new Map<string, { id: string | null }>();
  private readonly transcriptLists = new Map<string, { list: Transcript[]; truncated: boolean }>();
  /** The calendars the Outlook calendar adapter of this account syncs: a meeting may be on any of them. */
  private readonly calendars: string[];
  /** Transcript contents fetched this run, against MAX_TRANSCRIPTS_PER_RUN. */
  private fetched = 0;
  /** Whether new transcripts were read this run: an older turn before that leaves them half the limit. */
  private liveRead = false;
  /** Whether this run read the newest days a pass under way has not come to, or began the pass itself; and the end of the next of those days. */
  private newestRead = false;
  private newestEnd: number | null = null;
  /** The requests those days leave to the pass. */
  private newestLeave: number | null = null;

  constructor(
    private readonly account: SyncAccount,
    now: () => number,
    private readonly env: NodeJS.ProcessEnv,
    private readonly engine: Engine | undefined,
  ) {
    this.runAt = now();
    this.calendars = selectedCalendars(account);
  }

  streams(): string[] {
    return (this.account.services ?? []).includes(TEAMS_TRANSCRIPTS_SERVICE) ? [TEAMS_TRANSCRIPTS_STREAM] : [];
  }

  private historyDays(): number {
    const configured = configInt(this.account, "history_days", 1, TEAMS_MAX_HISTORY_DAYS) ?? TEAMS_HISTORY_DAYS;
    return this.account.memberId ? Math.min(configured, MEMBER_HISTORY_DAYS) : configured;
  }

  /** The earliest time a pass reads from: the chosen history, else this account's days back. */
  private floorMs(): number {
    return firstFloor(this.account, "meeting", this.historyDays(), this.env, this.runAt);
  }

  /** The same for an account nobody chose a history for. */
  private defaultFloorMs(): number {
    return firstFloor({ config: { ...this.account.config, [HISTORY_FROM]: undefined } }, "meeting", this.historyDays(), this.env, this.runAt);
  }

  loadsOld(_stream: string, cursor: string | null): boolean | undefined {
    return !this.newestRead && this.behind(parseCursor(cursor)) ? false : undefined;
  }

  /** Whether a pass under way has more left than the days read apart from it. */
  private behind(st: TranscriptState | null): st is TranscriptState & { pos: string } {
    return st !== null && st.pos !== null && Date.parse(st.pos) < this.runAt - LOOKBACK_MS;
  }

  /** One of the newest days a pass under way has not come to, the latest first. */
  private async newestPage(client: ConnectorClient, st: TranscriptState & { pos: string }, room: number): Promise<PageResult> {
    this.newestLeave ??= Math.floor((client.allowanceLeft?.() ?? 0) / 2);
    const from = Math.max(this.floorMs(), Date.parse(st.pos), (st.live === undefined ? this.runAt : Date.parse(st.live)) - LOOKBACK_MS);
    const end = this.newestEnd ?? this.runAt;
    const start = Math.max(from, end - SLICE_MS);
    const listed = await this.onlineEvents(client, start - DAY_MS, end);
    const read = "response" in listed ? listed : await this.readSlice(client, listed, { start, end, after: null, room, limit: MAX_TRANSCRIPTS_PER_RUN, older: false, leave: this.newestLeave });
    if ("response" in read) return read.response.allowanceSpent ? { ok: true, items: [], checkpoint: null, done: false, spent: true } : { ok: false, response: read.response };
    if (read.end !== "through") {
      // The next run starts with the newest again; what is stored costs no fetch.
      this.newestRead = true;
      return { ok: true, items: read.items, checkpoint: null, done: false, ...(client.allowanceSpent?.() || this.fetched >= MAX_TRANSCRIPTS_PER_RUN ? { spent: true } : {}) };
    }
    this.newestEnd = start;
    this.newestRead = start <= from;
    return { ok: true, items: read.items, checkpoint: this.newestRead ? JSON.stringify({ ...st, live: new Date(this.runAt).toISOString() }) : null, done: false };
  }

  async page({ client, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    this.liveRead = true;
    const st = parseCursor(cursor);
    if (!this.newestRead && this.behind(st)) return this.newestPage(client, st, budget?.remaining ?? Number.POSITIVE_INFINITY);
    this.newestRead = true;
    const live = st?.live ?? new Date(this.runAt).toISOString();
    const floor = this.floorMs();
    const start = st?.pos != null
      ? Math.max(floor, Date.parse(st.pos))
      : st?.scannedTo != null ? Math.max(floor, Date.parse(st.scannedTo) - LOOKBACK_MS) : floor;
    // The first pass's floor stays with the cursor: a longer history chosen later is loaded up to it. A shorter
    // one chosen during that pass skips days, so the pass starts where it went on.
    const skips = st !== null && st.scannedTo === null && st.pos !== null && floor > Date.parse(st.pos);
    const kept = st === null || skips ? { floor: new Date(floor).toISOString() } : st.floor === undefined ? {} : { floor: st.floor };
    const passDone = { ok: true as const, items: [], checkpoint: JSON.stringify({ v: 1, scannedTo: new Date(this.runAt).toISOString(), pos: null, ...kept }), done: true };
    if (start >= this.runAt) return passDone;
    // One day at a time, so no listing cap can step over a meeting. A
    // transcript belongs to the day it was started in; its meeting may have
    // begun the day before (a late meeting, a long one).
    const end = Math.min(start + SLICE_MS, this.runAt);
    const listed = await this.onlineEvents(client, start - DAY_MS, end);
    if ("response" in listed) return listed.response.allowanceSpent ? { ok: true, items: [], checkpoint: null, done: false, spent: true } : { ok: false, response: listed.response };

    const read = await this.readSlice(client, listed, { start, end, after: st?.after ?? null, room: budget?.remaining ?? Number.POSITIVE_INFINITY, limit: MAX_TRANSCRIPTS_PER_RUN, older: false });
    if ("response" in read) return { ok: false, response: read.response };
    const { items } = read;
    if (read.end === "spent") {
      return {
        ok: true, items, done: false, spent: true,
        checkpoint: JSON.stringify({ v: 1, scannedTo: st?.scannedTo ?? null, pos: new Date(start).toISOString(), live, ...(read.after === null ? {} : { after: read.after }), ...kept }),
      };
    }
    // Cut by the budget: the same slice is listed again, and what was stored is skipped.
    if (read.end === "cut") return { ok: true, items, checkpoint: null, done: false, ...(this.fetched >= MAX_TRANSCRIPTS_PER_RUN ? { spent: true } : {}) };
    if (end >= this.runAt) return { ...passDone, items };
    return { ok: true, items, checkpoint: JSON.stringify({ v: 1, scannedTo: st?.scannedTo ?? null, pos: new Date(end).toISOString(), live, ...kept }), done: false };
  }

  /** One day of an older range, the newest first. */
  private async olderPage({ client, from, to, pos, budget }: OlderPageContext): Promise<OlderPageResult> {
    const [, at, after] = OLDER_POS_RE.exec(pos ?? "") ?? [];
    const known = at !== undefined && Date.parse(at) > from && Date.parse(at) <= to;
    const end = known ? Date.parse(at) : to;
    const start = Math.max(from, end - SLICE_MS);
    const place = (time: number, meeting: string | null = null): string => `${new Date(time).toISOString()}${meeting === null ? "" : `|${meeting}`}`;
    const listed = await this.onlineEvents(client, start - DAY_MS, end);
    if ("response" in listed) return { ok: false, response: listed.response };
    const limit = this.liveRead ? MAX_TRANSCRIPTS_PER_RUN : Math.floor(MAX_TRANSCRIPTS_PER_RUN / 2);
    const read = await this.readSlice(client, listed, { start, end, after: known ? after ?? null : null, room: budget.remaining, limit, older: true });
    if ("response" in read) return { ok: false, response: read.response };
    const { items } = read;
    // Past the meetings read through: a transcript found gone leaves no trace, and would be asked for again each run.
    if (read.end !== "through") {
      return { ok: true, items, pos: place(end, read.after), ...(read.end === "spent" || this.fetched >= limit ? { spent: true } : {}) };
    }
    return { ok: true, items, pos: start > from ? place(start) : null };
  }

  /** The transcripts started in [start, end) of the meetings in `listed`, going on after the meeting `after`. */
  private async readSlice(
    client: ConnectorClient, listed: readonly OnlineEvent[],
    { start, end, after, room, limit, older, leave }: { start: number; end: number; after: string | null; room: number; limit: number; older: boolean; leave?: number },
  ): Promise<SliceRead | { response: ConnectorResponse }> {
    const byLink = new Map<string, OnlineEvent[]>();
    for (const ev of listed) byLink.set(ev.joinUrl, [...(byLink.get(ev.joinUrl) ?? []), ev]);
    const items: SyncItem[] = [];
    let cut = false;
    /** Room for one more item; false once the page is full. */
    const fits = (): boolean => {
      cut ||= items.length >= room || this.fetched >= limit;
      return !cut;
    };
    // A run that spent its request allowance in this slice goes on after the last meeting it read through.
    const keyOf = (joinUrl: string) => `meeting:${shortHash(`tmeet:${joinUrl}`)}`;
    let skipping = after !== null && [...byLink.keys()].some((j) => keyOf(j) === after);
    let lastRead = after;
    let current: string | null = null;
    const spentHere = (): SliceRead => ({ items, end: "spent", after: lastRead });
    // `leave`: the newest meetings first, as long as more than that many requests are left.
    for (const [joinUrl, occurrences] of leave === undefined ? byLink : [...byLink].reverse()) {
      if (cut) break;
      if (leave !== undefined && (client.allowanceLeft?.() ?? Number.POSITIVE_INFINITY) <= leave) return spentHere();
      const meetingKey = keyOf(joinUrl);
      if (skipping) {
        skipping = meetingKey !== after;
        continue;
      }
      // Reaching the next meeting means the one before was read through.
      if (current !== null) lastRead = current;
      current = meetingKey;
      const meeting = await this.meetingId(client, joinUrl);
      if ("response" in meeting) {
        if (meeting.response.allowanceSpent) return spentHere();
        if (endsRun(meeting.response)) return { response: meeting.response };
        if (!(await this.held(meetingKey, null)) && fits()) items.push(unavailable(meetingKey, meeting.response, "meeting"));
        continue;
      }
      if (meeting.id === null) continue;
      const transcripts = await this.transcripts(client, meeting.id);
      if ("response" in transcripts) {
        const res = transcripts.response;
        if (res.allowanceSpent) return spentHere();
        if (graphInnerErrorCode(res) === TRANSCRIPTS_DISABLED) return { response: transcriptsDisabled(res) };
        if (endsRun(res)) return { response: res };
        if (older && isGone(res)) continue;
        if (!(await this.held(meetingKey, null)) && fits()) items.push(unavailable(meetingKey, res, "meeting"));
        continue;
      }
      if (transcripts.truncated) {
        // Not stored in part: the item fails, and is held after repeated runs, rather than skip transcripts unseen.
        if (!(await this.held(meetingKey, null)) && fits()) {
          items.push({ externalId: meetingKey, version: null, failure: { code: "transcript_list_truncated", message: `the meeting lists more than ${MAX_TRANSCRIPT_PAGES} pages of transcripts` } });
        }
        continue;
      }
      // A recurring meeting lists every occurrence's transcripts: only those started in this day are due here.
      const due = transcripts.list.filter(t => t.created >= start && t.created < end);
      const settled = await this.settled(due.map(t => t.externalId), older);
      for (const t of due) {
        if (settled.get(t.externalId) === t.version || await this.held(t.externalId, t.version)) continue;
        if (!fits()) break;
        this.fetched++;
        const item = await this.transcriptItem(client, meeting.id, t, occurrenceOf(t, occurrences), older);
        if ("response" in item) {
          if (older && isGone(item.response)) continue;
          return item.response.allowanceSpent ? spentHere() : { response: item.response };
        }
        items.push(item);
      }
    }
    return { items, end: cut ? "cut" : "through", after: lastRead };
  }

  /**
   * The versions the engine has settled. In an older range one whose page is
   * gone does not count: age deletes the page and leaves the item's row.
   */
  private async settled(externalIds: readonly string[], older: boolean): Promise<Map<string, string>> {
    if (this.engine === undefined) return new Map();
    const versions = await settledItemVersions(this.engine, this.account.id, externalIds);
    if (!older) return versions;
    for (const id of versions.keys()) {
      const slug = (await getItem(this.engine, this.account.id, id))?.page_slug;
      if (slug == null || !(await livePages(this.engine, [slug])).has(slug)) versions.delete(id);
    }
    return versions;
  }

  /**
   * One held transcript: its meeting is found again through the calendar
   * around the time in its version, as Graph has no lookup by our hashed id.
   */
  async refetch({ client, externalId, version }: RefetchContext): Promise<RefetchResult | null> {
    const created = Date.parse((version ?? "").split("|")[0]!);
    if (!externalId.startsWith("transcript:") || !Number.isFinite(created)) return null;
    if (created < Math.min(this.floorMs(), this.defaultFloorMs())) return { kind: "released" };
    const events = await this.onlineEvents(client, created - DAY_MS, created + DAY_MS);
    if ("response" in events) return { kind: "failed", response: events.response };
    let refused: ConnectorResponse | null = null;
    for (const joinUrl of new Set(events.map(e => e.joinUrl))) {
      const meeting = await this.meetingId(client, joinUrl);
      const listed = "response" in meeting || meeting.id === null ? meeting : await this.transcripts(client, meeting.id);
      if ("response" in listed) {
        if (endsRun(listed.response)) return { kind: "failed", response: listed.response };
        refused = listed.response;
        continue;
      }
      const t = "list" in listed ? listed.list.find(x => x.externalId === externalId) : undefined;
      if (t === undefined || "response" in meeting) continue;
      const ev = occurrenceOf(t, events.filter(e => e.joinUrl === joinUrl));
      this.fetched++;
      return refetchOutcome(await this.transcriptItem(client, meeting.id!, t, ev));
    }
    return { kind: "failed", response: refused ?? { class: "forbidden", status: 404, body: null, next: null, error: "Graph no longer lists the transcript" } };
  }

  /**
   * The Teams meetings of every selected calendar that start in [from, to),
   * by start; one event on two of them is listed once, two events that share
   * a link and a start are both listed. A selected calendar that is gone (404)
   * is the Outlook calendar adapter's to report, so the others are still read.
   */
  private async onlineEvents(client: ConnectorClient, from: number, to: number): Promise<OnlineEvent[] | { response: ConnectorResponse }> {
    const out: OnlineEvent[] = [];
    const seen = new Set<string>();
    for (const calendarId of this.calendars) {
      const listed = await this.calendarEvents(client, calendarId, from, to);
      if ("response" in listed) {
        if (calendarId !== "primary" && listed.response.status === 404) continue;
        return listed;
      }
      for (const ev of listed) {
        const key = `${ev.uid}|${ev.start}|${ev.end}|${ev.joinUrl}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(ev);
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /**
   * One calendar's Teams meetings that start in [from, to). A listing longer
   * than MAX_EVENT_PAGES ends the run instead of skipping the rest of the
   * slice.
   */
  private async calendarEvents(client: ConnectorClient, calendarId: string, from: number, to: number): Promise<OnlineEvent[] | { response: ConnectorResponse }> {
    const q = `startDateTime=${enc(new Date(from).toISOString())}&endDateTime=${enc(new Date(to).toISOString())}`;
    let path: string | null = `${calendarBase(calendarId)}/calendarView?${q}&$select=${CALENDAR_SELECT}&$top=${PAGE_SIZE}`;
    const out: OnlineEvent[] = [];
    for (let p = 0; path !== null; p++) {
      const res = await graphGet(client, path, { prefer: `outlook.timezone="UTC", odata.maxpagesize=${PAGE_SIZE}`, maxBytes: GRAPH_MAX_RESPONSE_BYTES });
      if (res.class !== "ok") {
        if (res.class !== "forbidden") return { response: res };
        return {
          response: {
            ...res,
            error: `Microsoft Graph refused the calendar (HTTP ${res.status}): Teams transcripts find meetings through it and need `
              + "the delegated permission Calendars.Read; see docs/connectors/MICROSOFT.md, Teams",
          },
        };
      }
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: badBody(res, "calendar view") };
      for (const ev of (res.body.value as unknown[]).filter(isRecord)) {
        const o = onlineEvent(ev);
        // The view also returns meetings that began before `from`; they are not this listing's.
        if (o !== null && o.start >= from && o.start < to) out.push(o);
      }
      const next = res.body["@odata.nextLink"];
      path = next === undefined ? null : graphLinkPath(next);
      if (next !== undefined && path === null) return { response: badBody(res, "calendar view next link") };
      if (path !== null && p + 1 >= MAX_EVENT_PAGES) {
        return { response: { ...res, class: "challenge", body: null, error: `the calendar lists more than ${MAX_EVENT_PAGES * PAGE_SIZE} events in two days` } };
      }
    }
    return out;
  }

  private eventRef: { scope: string | undefined } | null | undefined;

  /**
   * The REF_SCOPE in the slugs of the Outlook calendar account with the same
   * address and the same owner; read once per run. Null when there is none and
   * an account of a different owner writes under the plain ref: those pages are
   * not this account's. An account with no member id is the owner's, as is one
   * stored under the owner's member id.
   */
  private async calendarRef(): Promise<{ scope: string | undefined } | null> {
    if (this.engine === undefined) return { scope: undefined };
    if (this.eventRef !== undefined) return this.eventRef;
    const found = (await this.engine.query<{ mine: boolean; config: Record<string, unknown> }>(
      // scope: operator-only the sync worker asks which ref an address's calendar accounts write under, never what they hold
      `SELECT COALESCE(member_id, $4::text) IS NOT DISTINCT FROM COALESCE($2::text, $4::text) AS mine, config FROM connector_accounts
        WHERE provider = 'microsoft' AND $3 = ANY(services) AND lower(btrim(account_label)) = lower(btrim($1))
        ORDER BY status = 'revoked', created_at, id`,
      [this.account.accountLabel ?? "", this.account.memberId ?? null, OUTLOOK_CALENDAR_SERVICE, await ownerMemberId(this.engine)],
    )).rows;
    const mine = found.find(a => a.mine);
    this.eventRef = mine === undefined && found.some(a => refScope(a.config) === undefined) ? null : { scope: refScope(mine?.config) };
    return this.eventRef;
  }

  /**
   * Whether the engine holds this item at this version for now: it would skip
   * it, and still count it against the run's items, so it is not sent again.
   */
  private async held(externalId: string, version: string | null): Promise<boolean> {
    if (this.engine === undefined) return false;
    const row = await getItem(this.engine, this.account.id, externalId);
    return row !== null && row.external_version === version && holdStands(row, this.runAt);
  }

  private async meetingId(client: ConnectorClient, joinUrl: string): Promise<{ id: string | null } | { response: ConnectorResponse }> {
    const known = this.meetingIds.get(joinUrl);
    if (known !== undefined) return known;
    const found = await this.lookUpMeeting(client, joinUrl);
    if (!("response" in found)) this.meetingIds.set(joinUrl, found);
    return found;
  }

  private async lookUpMeeting(client: ConnectorClient, joinUrl: string): Promise<{ id: string | null } | { response: ConnectorResponse }> {
    // The link itself goes URL-encoded inside the OData literal (onlinemeeting-get), a quote included.
    const literal = enc(joinUrl).replace(/'/g, "%27");
    const res = await graphGet(client, `/v1.0/me/onlineMeetings?$filter=${enc(`JoinWebUrl eq '${literal}'`)}`, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
    // A meeting of another organization, or one Graph no longer has: nothing to read.
    if (res.status === 404) return { id: null };
    if (res.class !== "ok") return { response: res };
    if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: badBody(res, "online meeting") };
    const first = (res.body.value as unknown[]).find(isRecord);
    const id = first === undefined ? null : str(first.id);
    return { id: id !== null && id.length <= 1024 ? id : null };
  }

  private async transcripts(client: ConnectorClient, meetingId: string): Promise<{ list: Transcript[]; truncated: boolean } | { response: ConnectorResponse }> {
    const known = this.transcriptLists.get(meetingId);
    if (known !== undefined) return known;
    const listed = await this.listTranscripts(client, meetingId);
    if (!("response" in listed)) this.transcriptLists.set(meetingId, listed);
    return listed;
  }

  private async listTranscripts(client: ConnectorClient, meetingId: string): Promise<{ list: Transcript[]; truncated: boolean } | { response: ConnectorResponse }> {
    let path: string | null = `/v1.0/me/onlineMeetings/${enc(meetingId)}/transcripts`;
    const list: Transcript[] = [];
    for (let p = 0; path !== null; p++) {
      if (p >= MAX_TRANSCRIPT_PAGES) return { list, truncated: true };
      const res = await graphGet(client, path, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
      if (res.class !== "ok") return { response: res };
      if (!isRecord(res.body) || !Array.isArray(res.body.value)) return { response: badBody(res, "transcript list") };
      for (const t of (res.body.value as unknown[]).filter(isRecord)) {
        const id = str(t.id);
        const created = timeMs(t.createdDateTime);
        const end = timeMs(t.endDateTime);
        // Still being written: a later run reads it whole.
        if (id === null || id.length > 1024 || !Number.isFinite(created) || !Number.isFinite(end)) continue;
        list.push({ id, created, end, externalId: `transcript:${shortHash(`${meetingId}:${id}`)}`, version: `${new Date(created).toISOString()}|${new Date(end).toISOString()}` });
      }
      const next = res.body["@odata.nextLink"];
      path = next === undefined ? null : graphLinkPath(next);
      if (next !== undefined && path === null) return { response: badBody(res, "transcript list next link") };
    }
    return { list, truncated: false };
  }

  /** The WebVTT text, read without speakers when the tenant keeps them out. */
  private async content(client: ConnectorClient, meetingId: string, transcriptId: string): Promise<{ text: string } | { response: ConnectorResponse }> {
    const base = `/v1.0/me/onlineMeetings/${enc(meetingId)}/transcripts/${enc(transcriptId)}/content`;
    let res = await graphGet(client, `${base}?$format=${enc("text/vtt")}`, { text: true, maxBytes: MAX_CONTENT_BYTES });
    if (res.class === "forbidden" && graphInnerErrorCode(res) === SPEAKERS_NOT_ALLOWED) {
      res = await graphGet(client, base, { text: true, accept: UNATTRIBUTED_FORMAT, maxBytes: MAX_CONTENT_BYTES });
    }
    if (res.class !== "ok" || typeof res.body !== "string") return { response: res.class === "ok" ? badBody(res, "transcript content") : res };
    return { text: res.body };
  }

  /**
   * The iCalUID the calendar page of an event is keyed by: its own, or its
   * series master's. A master Graph does not have (404, 403) has none; any
   * other failure ends the run, so a transcript is never stored without the
   * link only a passing outage kept from it.
   */
  private async eventICalUID(client: ConnectorClient, ev: OnlineEvent): Promise<{ uid: string | null } | { response: ConnectorResponse }> {
    if (ev.iCalUID !== null) return { uid: ev.iCalUID };
    if (ev.seriesMasterId === null) return { uid: null };
    const known = this.masters.get(ev.seriesMasterId);
    if (known !== undefined) return { uid: known };
    const res = await graphGet(client, `/v1.0/me/events/${enc(ev.seriesMasterId)}?$select=iCalUId`, { maxBytes: GRAPH_MAX_RESPONSE_BYTES });
    if (res.class !== "ok" && endsRun(res)) return { response: res };
    const uid = res.class === "ok" && isRecord(res.body) ? str(res.body.iCalUId) : null;
    this.masters.set(ev.seriesMasterId, uid);
    return { uid };
  }

  /** A transcript as its page or its failure; the answer itself when it ends the run or, in an older range, when the transcript is gone. */
  private async transcriptItem(client: ConnectorClient, meetingId: string, t: Transcript, ev: OnlineEvent, older = false): Promise<SyncItem | { response: ConnectorResponse }> {
    const got = await this.content(client, meetingId, t.id);
    if ("response" in got) {
      const res = got.response;
      if (graphInnerErrorCode(res) === TRANSCRIPTS_DISABLED) return { response: transcriptsDisabled(res) };
      if (endsRun(res) || (older && isGone(res))) return { response: res };
      // At the transcript's own version, so the held check before the next fetch matches it.
      return unavailable(t.externalId, res, "transcript", t.version);
    }
    const linked = await this.eventICalUID(client, ev);
    if ("response" in linked) return linked;
    const eventRef = await this.calendarRef();
    const sentences = parseVtt(got.text).map(s => ({ speaker: redacted(s.speaker), text: redactMeetingCredentials(s.text).text }));
    if (sentences.length === 0 && got.text.trim() !== "") {
      // Not settled on an empty page: the next run reads it again, and repeated failures hold it.
      return { externalId: t.externalId, version: t.version, failure: { code: "invalid_transcript", message: "the transcript content has no cue this reader understands" } };
    }
    const speakers = [...new Set(sentences.map(s => s.speaker).filter(s => s !== ""))];
    const people = ev.people.map(p => ({ name: p.name === null ? null : redacted(p.name), email: p.email }));
    const named = new Set(people.map(p => (p.name ?? "").trim().toLowerCase()));
    const participants = [...people, ...speakers.filter(s => !named.has(s.toLowerCase())).map(name => ({ name, email: null }))].slice(0, MAX_PARTICIPANTS);
    const label = this.account.accountLabel ?? "";
    const ctx: ConnectorContext = { service: TEAMS_TRANSCRIPTS_SERVICE, accountLabel: label, refScope: refScope(this.account.config) };
    const start = Math.abs(t.created - ev.start) < DAY_MS ? ev.start : t.created;
    try {
      let page = renderMeeting(ctx, {
        id: t.externalId,
        title: redactMeetingCredentials(ev.subject).text,
        start: new Date(start).toISOString(),
        end: new Date(t.end).toISOString(),
        participants,
        summary: null,
        actionItems: [],
        sentences,
      });
      if (linked.uid !== null) page = linkCalendarEvent(page, eventRef && calendarEventSlug(label, linked.uid, eventRef.scope), linked.uid);
      return syncItemFromPage(page, t.version, { enrich: true });
    } catch (e) {
      // The message can quote transcript text; only the error's kind is kept.
      return { externalId: t.externalId, version: t.version, failure: { code: "render_failed", message: `the transcript could not be rendered (${e instanceof Error ? e.name : "error"})` } };
    }
  }
}

interface Transcript {
  id: string;
  created: number;
  end: number;
  externalId: string;
  version: string;
}

/**
 * The occurrence a transcript was made in, of `occurrences` (sorted by start, never empty): the one that holds all of
 * it, else the one that certainly shares the most time with it, else the one that ended shortly before it or began
 * shortly after, else any of them. Where more than one fits, what they do not agree on is left out (unsureOccurrence):
 * a page must not name a meeting or people on a guess.
 */
function occurrenceOf(t: Transcript, occurrences: readonly OnlineEvent[]): OnlineEvent {
  // At least a millisecond long, so that one that ended as it started still lies in its meeting.
  const length = Math.max(t.end - t.created, 1);
  const shared = (ev: OnlineEvent, end: number) => Math.min(t.created + length, end) - Math.max(t.created, ev.start);
  const sure = (ev: OnlineEvent) => (ev.end === null ? 0 : shared(ev, ev.end));
  const most = Math.max(...occurrences.map(sure));
  let fits = occurrences.filter((ev) => {
    const may = shared(ev, ev.end ?? ev.start + OPEN_END_MS);
    return most === length ? sure(ev) === length : may > 0 && may >= most;
  });
  if (fits.length === 0) fits = occurrences.filter((ev) => ev.start - OCCURRENCE_SLACK_MS <= t.created && t.created - (ev.end ?? ev.start) <= OCCURRENCE_SLACK_MS);
  if (fits.length === 0) fits = [...occurrences];
  return fits.length > 1 ? unsureOccurrence(t, fits) : fits[0]!;
}

/** A call at the transcript's own time with only what every one of `fits` says: a title, people or calendar page they differ on is nobody's. */
function unsureOccurrence(t: Transcript, fits: readonly OnlineEvent[]): OnlineEvent {
  const first = fits[0]!;
  const agreed = (of: (ev: OnlineEvent) => string | null) => fits.every((ev) => of(ev) === of(first));
  return {
    ...first, start: t.created, end: t.end,
    subject: agreed((ev) => ev.subject) ? first.subject : "",
    people: agreed((ev) => ev.people.map((p) => p.email ?? "").sort().join(",")) ? first.people : [],
    iCalUID: agreed((ev) => ev.iCalUID) ? first.iCalUID : null,
    seriesMasterId: agreed((ev) => ev.seriesMasterId) ? first.seriesMasterId : null,
  };
}

export function teamsTranscriptsAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new TranscriptsAdapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine);
}
