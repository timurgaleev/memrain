/**
 * Fireflies: meeting transcripts read through the Fireflies GraphQL API with
 * the owner's API key, rendered as meeting pages.
 *
 * Provider facts this module relies on (docs.fireflies.ai, read 2026-11-14):
 *   - one endpoint, POST https://api.fireflies.ai/graphql, the key sent as
 *     `Authorization: Bearer <key>` (fundamentals/authorization);
 *   - errors come back in an `errors` array, each with a `code` and
 *     `extensions.status`, often inside an HTTP 200 (fundamentals/errors,
 *     miscellaneous/error-codes); a bad key is `auth_failed`;
 *   - `transcripts(fromDate, toDate, limit, skip)` filters on creation time,
 *     at most 50 per call, paged by `skip` (graphql-api/query/transcripts);
 *     `transcript(id)` answers `object_not_found` for a transcript that is
 *     gone or no longer shared with the key's owner, so it proves a deletion
 *     only for a meeting the key's owner organized (proveGone);
 *   - `date` is epoch milliseconds, `duration` minutes, `summary.action_items`
 *     and `keywords` single strings, `topics_discussed` a list, a sentence's
 *     `start_time` a string (schema/transcript, schema/summary, schema/sentence);
 *   - the key error is not on the error-codes page; it is answered as
 *     `auth_failed`, with a 200, 401 or 500 status, so all three are read;
 *   - `user` without an id describes the key's owner (graphql-api/query/user);
 *   - limits are per key: 30 requests a minute and 500 a day on the free plan
 *     (Pro 60 and 5,000; Business and Enterprise no daily cap), the daily count
 *     resetting at 00:00 UTC; a refusal is HTTP 429 with Retry-After
 *     (fundamentals/limits).
 *
 * The key is read-only by nature (Fireflies has no scoped keys); this module
 * only ever sends queries, never a mutation.
 *
 * Everything a transcript holds is outside text from whoever spoke in the
 * meeting. It is rendered by the shared meeting renderer (untrusted frame,
 * secret scan, neutralized) and never acted on.
 */
import { createHash } from "node:crypto";
import type { ConnectorClient, ConnectorResponse, FetchFn } from "./client.ts";
import type { Engine } from "../engine/interface.ts";
import { BACKFILL_TODAY_KEY, itemsTakenOn } from "./backfill.ts";
import { refScope, type MeetingSentence, type MeetingTranscript, type Person } from "./model.ts";
import { firstFloor, type OlderPageContext, type OlderPageResult } from "./older.ts";
import type { ApiKeyProvider } from "./providers.ts";
import { renderMeeting } from "./render.ts";
import type { ItemBudget, ItemLinksPage, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem } from "./sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "./settle-held.ts";
import { syncItemFromPage } from "./sync-item.ts";
import { HOLD_RETRY_MAX, liveItemIds, readCursor, settledItemVersions, settledWithPage } from "./sync-store.ts";
import type { ResponseClass } from "./types.ts";

export const FIREFLIES_PROVIDER_ID = "fireflies";
export const FIREFLIES_SERVICE = "fireflies";
export const FIREFLIES_API_ORIGIN = "https://api.fireflies.ai";
export const FIREFLIES_GRAPHQL_PATH = "/graphql";

/** 30 a minute on the free plan, so one request every two seconds fits every plan. */
export const FIREFLIES_MIN_SPACING_MS = 2_000;
/** The free plan's daily allowance; a paid plan has more, and a refusal is still handled as a rate limit. */
export const FIREFLIES_DAILY_QUOTA = 500;

/**
 * Transcripts listed per call: the provider's maximum, so a window that fits
 * one page needs no confirming pass (nothing can shift under a single page).
 */
export const LIST_PAGE_SIZE = 50;
/** Ids listed per call when reconciling deletions: the provider's maximum. */
export const ID_PAGE_SIZE = 50;
/** The first sync reads this far back when nobody chose, and never further: a longer history is loaded behind it (olderPage). */
export const BACKFILL_DAYS = 90;
/**
 * Transcripts a day's older loads may fetch, one request each, out of
 * FIREFLIES_DAILY_QUOTA. The rest stays for new meetings: a run every 15
 * minutes lists 96 times a day before it reads anything.
 */
export const OLDER_FETCHES_PER_DAY = 200;
/**
 * Each incremental run re-lists this window before its cursor: a transcript is
 * created at the meeting's time but processed (and summarized) later, so a
 * pure created-after cursor would step over it.
 */
export const LOOKBACK_MS = 48 * 60 * 60_000;
/** A transcript with no summary this long after its meeting began is stored without one. */
export const SUMMARY_WAIT_MS = 48 * 60 * 60_000;
/** A deferred (still processing) transcript older than this is stored as it is. */
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/**
 * Deferred transcripts are asked about again at most this often: runs come
 * every few minutes, and each ask is a request against the key's daily quota.
 */
export const PENDING_RECHECK_MS = 60 * 60_000;
/** Deferred transcripts asked about per run, at most; the rest wait for the next check. */
export const MAX_PENDING_CHECKS = 50;
/** Failed fetches of one deferred transcript before it leaves the queue (held for the owner to see). */
export const MAX_PENDING_FAILURES = 3;
/** Listing passes per window before the walk counts as unstable and the window stays open. */
export const MAX_LISTING_PASSES = 3;
/** Listing pages in one pass past which the listing is treated as endless. */
export const MAX_LISTING_PAGES = 400;
/** Deletions are reconciled at most this often; listing every id costs requests. */
export const RECONCILE_EVERY_MS = 24 * 60 * 60_000;
/** Transcripts probed for deletion per run; the rest wait for the next reconcile. */
export const MAX_DELETE_PROBES = 50;
/** A turn longer than this starts a new one: the renderer keeps 4000 characters per line. */
export const MAX_TURN_CHARS = 3_000;

const MAX_PARTICIPANTS = 200;
const MAX_ACTION_ITEMS = 200;
const VERIFY_TIMEOUT_MS = 15_000;
const MAX_VERIFY_BODY = 64 * 1024;
/** The version of a transcript that failed when fetched by its id, before a listing gave it one. */
const UNLISTED_VERSION = "pending";
/** Set on the page of a meeting the key's owner organized: nobody else can take that transcript away. */
const OWN_MEETING = "organized_by_account";
const CODE_RE = /^[a-z_]{1,64}$/;
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+$/;
const UNNAMED_SPEAKER_RE = /^speaker(?: \d{1,4})?$/i;

export const STREAM_TRANSCRIPTS = "transcripts";
export const STREAM_RECONCILE = "transcripts.reconcile";

const USER_QUERY = "query FirefliesUser { user { user_id email name } }";
/** Fireflies' id for a user: stays with the person when an address is reused. */
const FIREFLIES_USER_ID_RE = /^[\w-]{1,128}$/;
const LIST_QUERY = `query FirefliesTranscripts($fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int) {
  transcripts(fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip) {
    id title date duration organizer_email participants meeting_info { summary_status }
  }
}`;
const IDS_QUERY = `query FirefliesTranscriptIds($limit: Int, $skip: Int) {
  transcripts(limit: $limit, skip: $skip) { id }
}`;
const TRANSCRIPT_QUERY = `query FirefliesTranscript($id: String!) {
  transcript(id: $id) {
    id title date dateString duration organizer_email participants
    meeting_attendees { displayName email name }
    speakers { id name }
    sentences { index speaker_name text raw_text start_time }
    summary { overview short_summary action_items keywords topics_discussed }
    meeting_info { summary_status }
    transcript_url
  }
}`;
/** Only ids and links, for the transcripts stored before links were kept. */
const LINKS_QUERY = `query FirefliesTranscriptLinks($limit: Int, $skip: Int) {
  transcripts(limit: $limit, skip: $skip) { id transcript_url }
}`;
const EXISTS_QUERY = `query FirefliesTranscriptExists($id: String!) { transcript(id: $id) { id } }`;

// ---------------------------------------------------------------------------
// GraphQL over the connector client.

export type GraphqlResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: ConnectorResponse; code: string | null };

const AUTH_CODES = new Set(["auth_failed", "unauthenticated", "unauthorized", "invalid_api_key"]);
const FORBIDDEN_CODES = new Set([
  "forbidden", "paid_required", "not_in_team", "require_elevated_privilege", "account_cancelled", "feature_disabled",
]);

interface GraphqlError {
  code: string | null;
  status: number | null;
}

function firstError(body: unknown): GraphqlError | null {
  if (body === null || typeof body !== "object") return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  const e = errors[0] as { code?: unknown; extensions?: { code?: unknown; status?: unknown } } | null;
  const raw = e?.code ?? e?.extensions?.code;
  const status = Number(e?.extensions?.status);
  return {
    code: typeof raw === "string" && CODE_RE.test(raw) ? raw : null,
    status: Number.isInteger(status) ? status : null,
  };
}

function classOf(err: GraphqlError): { class: ResponseClass; reauth?: true } {
  if ((err.code !== null && AUTH_CODES.has(err.code)) || err.status === 401) return { class: "auth_required", reauth: true };
  if (err.code === "too_many_requests" || err.status === 429) return { class: "rate_limited" };
  if ((err.code !== null && FORBIDDEN_CODES.has(err.code)) || err.status === 403) return { class: "forbidden" };
  // object_not_found is the caller's to read; invalid arguments, timeouts and
  // internal errors may pass on the next run.
  return { class: "server_error" };
}

function failure(err: GraphqlError, status: number): GraphqlResult<never> {
  const cls = classOf(err);
  return {
    ok: false,
    code: err.code,
    response: {
      class: cls.class,
      status,
      body: null,
      next: null,
      // Built from the code only: provider messages can quote meeting text.
      error: `Fireflies error ${err.code ?? "unrecognised"} (${cls.class})`,
      ...(cls.reauth ? { reauth: true } : {}),
    },
  };
}

/** Run one GraphQL query; errors in a 200 body are classified like HTTP failures. */
export async function firefliesQuery<T>(client: ConnectorClient, query: string, variables: Record<string, unknown>): Promise<GraphqlResult<T>> {
  const res = await client.post(FIREFLIES_GRAPHQL_PATH, { query, variables });
  if (res.class !== "ok") {
    // A refusal the client could not renew its way past already says reconnect.
    if (res.reauth) return { ok: false, response: res, code: null };
    const err = firstError(res.errorBody);
    if (err !== null && classOf(err).class === "auth_required") return failure(err, res.status);
    return { ok: false, response: res, code: err?.code ?? null };
  }
  const err = firstError(res.body);
  if (err !== null) return failure(err, res.status);
  const data = (res.body as { data?: unknown } | null)?.data;
  if (data === null || data === undefined || typeof data !== "object") {
    return { ok: false, code: null, response: { class: "server_error", status: res.status, body: null, next: null, error: "Fireflies answer has no data" } };
  }
  return { ok: true, data: data as T };
}

// ---------------------------------------------------------------------------
// The key check when the owner saves a key.

export type FirefliesKeyErrorCode = "key_rejected" | "provider_unavailable" | "identity";

export class FirefliesKeyError extends Error {
  constructor(readonly code: FirefliesKeyErrorCode) {
    super({
      key_rejected: "Fireflies refused the API key",
      provider_unavailable: "Fireflies could not be reached to check the API key; try again",
      identity: "Fireflies did not say which account the API key belongs to",
    }[code]);
    this.name = "FirefliesKeyError";
  }
}

/** Ask Fireflies who owns `apiKey`: the owner's email becomes the account label, its user id the account's pin. */
export async function verifyFirefliesKey(ctx: { fetch: FetchFn; apiKey: string }): Promise<{ label: string; userId: string }> {
  let res: Response;
  let text: string;
  try {
    res = await ctx.fetch(`${FIREFLIES_API_ORIGIN}${FIREFLIES_GRAPHQL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${ctx.apiKey}` },
      body: JSON.stringify({ query: USER_QUERY, variables: {} }),
      redirect: "manual",
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    throw new FirefliesKeyError("provider_unavailable");
  }
  let body: unknown = null;
  if (text.length <= MAX_VERIFY_BODY) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  const err = firstError(body);
  if (res.status === 401 || (err !== null && classOf(err).class === "auth_required")) throw new FirefliesKeyError("key_rejected");
  if (!res.ok || err !== null) throw new FirefliesKeyError(res.status === 403 || err?.status === 403 ? "key_rejected" : "provider_unavailable");
  const user = (body as { data?: { user?: { email?: unknown; user_id?: unknown } } } | null)?.data?.user;
  const email = user?.email;
  if (typeof email !== "string" || !EMAIL_RE.test(email.trim()) || email.length > 320) throw new FirefliesKeyError("identity");
  // The user id pins the account: an answer without one cannot tell this key's user from another's.
  if (typeof user?.user_id !== "string" || !FIREFLIES_USER_ID_RE.test(user.user_id)) throw new FirefliesKeyError("identity");
  return { label: email.trim().toLowerCase(), userId: user.user_id };
}

// ---------------------------------------------------------------------------
// Normalizing a transcript.

type Raw = Record<string, unknown>;

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function email(v: unknown): string | null {
  const s = str(v);
  return s !== null && s.length <= 320 && EMAIL_RE.test(s) ? s.toLowerCase() : null;
}

function startOf(t: Raw): string {
  const fromString = typeof t.dateString === "string" ? Date.parse(t.dateString) : Number.NaN;
  const fromEpoch = typeof t.date === "number" ? t.date : typeof t.date === "string" ? Number(t.date) : Number.NaN;
  const at = Number.isFinite(fromString) ? fromString : fromEpoch;
  if (!Number.isFinite(at) || at <= 0) throw new Error("Fireflies transcript has no usable date");
  return new Date(at).toISOString();
}

function clock(seconds: unknown): string | null {
  // The schema types start_time as a String of seconds; answers also carry a number.
  const s = typeof seconds === "number" ? seconds : typeof seconds === "string" && seconds.trim() !== "" ? Number(seconds) : Number.NaN;
  if (!Number.isFinite(s) || s < 0) return null;
  const total = Math.floor(s);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

/** Consecutive sentences of one speaker as one turn, labelled with when it began. */
function turns(sentences: unknown): MeetingSentence[] {
  if (!Array.isArray(sentences)) return [];
  const rows = sentences
    .filter((s): s is Raw => s !== null && typeof s === "object")
    .map((s, i) => ({ s, i, index: typeof s.index === "number" ? s.index : i }))
    .sort((a, b) => a.index - b.index || a.i - b.i);
  const out: MeetingSentence[] = [];
  let speaker = "";
  let at: string | null = null;
  let text = "";
  const flush = () => {
    if (text !== "") out.push({ speaker: at === null ? speaker : `${speaker} (${at})`, text });
    text = "";
  };
  for (const { s } of rows) {
    const line = str(s.text) ?? str(s.raw_text);
    if (line === null) continue;
    const who = str(s.speaker_name) ?? "Speaker";
    if (who !== speaker) {
      flush();
      speaker = who;
      at = clock(s.start_time);
    }
    // A turn that would outgrow the limit continues as a new turn; a single
    // sentence past it is cut into pieces.
    for (let i = 0; i < line.length; i += MAX_TURN_CHARS) {
      const piece = line.slice(i, i + MAX_TURN_CHARS);
      if (text !== "" && text.length + 1 + piece.length > MAX_TURN_CHARS) {
        flush();
        at = clock(s.start_time);
      }
      text = text === "" ? piece : `${text} ${piece}`;
    }
  }
  flush();
  return out;
}

function participants(t: Raw): Person[] {
  const out: Person[] = [];
  const byEmail = new Set<string>();
  const byName = new Set<string>();
  const add = (name: string | null, mail: string | null) => {
    if (out.length >= MAX_PARTICIPANTS) return;
    if (mail !== null) {
      if (byEmail.has(mail)) return;
      byEmail.add(mail);
    } else {
      if (name === null || byName.has(name.toLowerCase())) return;
    }
    if (name !== null) byName.add(name.toLowerCase());
    out.push({ name, email: mail });
  };
  for (const a of Array.isArray(t.meeting_attendees) ? t.meeting_attendees : []) {
    if (a === null || typeof a !== "object") continue;
    const r = a as Raw;
    add(str(r.displayName) ?? str(r.name), email(r.email));
  }
  // Fireflies sometimes joins several addresses into one entry.
  for (const p of Array.isArray(t.participants) ? t.participants : []) {
    if (typeof p !== "string") continue;
    for (const part of p.split(/[,;]/)) {
      const mail = email(part);
      if (mail !== null) add(null, mail);
    }
  }
  const organizer = email(t.organizer_email);
  if (organizer !== null) add(null, organizer);
  for (const s of Array.isArray(t.speakers) ? t.speakers : []) {
    if (s === null || typeof s !== "object") continue;
    const name = str((s as Raw).name);
    // "Speaker 2" names nobody; as a participant it would only seed a wanted people/ entry.
    if (name !== null && !UNNAMED_SPEAKER_RE.test(name)) add(name, null);
  }
  return out;
}

function listText(v: unknown): string | null {
  if (Array.isArray(v)) {
    const items = v.map(str).filter((x): x is string => x !== null);
    return items.length ? items.join(", ") : null;
  }
  return str(v);
}

function summaryOf(raw: unknown): { summary: string | null; actionItems: string[] } {
  if (raw === null || typeof raw !== "object") return { summary: null, actionItems: [] };
  const s = raw as Raw;
  const parts: string[] = [];
  const overview = str(s.overview) ?? str(s.short_summary);
  if (overview) parts.push(overview);
  const topics = listText(s.topics_discussed);
  if (topics) parts.push(`Topics: ${topics}`);
  const keywords = listText(s.keywords);
  if (keywords) parts.push(`Keywords: ${keywords}`);
  const actionItems: string[] = [];
  const items = Array.isArray(s.action_items) ? s.action_items.join("\n") : (str(s.action_items) ?? "");
  for (const line of items.split(/\r?\n/)) {
    let item = line.trim().replace(/^[-*•]\s+/, "").trim();
    const bold = /^\*\*(.+)\*\*$/.exec(item);
    if (bold) item = `${bold[1]!.trim()}:`;
    if (item !== "" && actionItems.length < MAX_ACTION_ITEMS) actionItems.push(item);
  }
  return { summary: parts.length ? parts.join("\n\n") : null, actionItems };
}

/** A Fireflies `transcript` object as the shared meeting shape. Throws when it has no id or date. */
export function normalizeTranscript(raw: unknown): MeetingTranscript {
  if (raw === null || typeof raw !== "object") throw new Error("Fireflies transcript is not an object");
  const t = raw as Raw;
  const id = str(t.id);
  if (id === null || id.length > 200) throw new Error("Fireflies transcript has no id");
  const start = startOf(t);
  const minutes = typeof t.duration === "number" ? t.duration : Number.NaN;
  const end = Number.isFinite(minutes) && minutes > 0 ? new Date(Date.parse(start) + Math.round(minutes * 60_000)).toISOString() : null;
  const { summary, actionItems } = summaryOf(t.summary);
  return {
    id,
    title: str(t.title) ?? "",
    start,
    end,
    participants: participants(t),
    summary,
    actionItems,
    sentences: turns(t.sentences),
  };
}

/**
 * What a listing says about a transcript, hashed. Fireflies has no update
 * time, so a change of title, time, length, people or summary status is what
 * tells a run to fetch the transcript again; the summary arriving after the
 * meeting moves the status.
 */
export function transcriptVersion(listed: Raw, refreshDay: number | null = null): string {
  const people = Array.isArray(listed.participants) ? listed.participants.filter((p): p is string => typeof p === "string").sort() : [];
  const status = (listed.meeting_info as Raw | null | undefined)?.summary_status;
  const fields = [listed.title ?? null, listed.date ?? null, listed.duration ?? null, listed.organizer_email ?? null, people, status ?? null];
  const basis = JSON.stringify(refreshDay === null ? fields : [...fields, refreshDay]);
  return createHash("sha256").update(basis, "utf8").digest("hex").slice(0, 16);
}

/**
 * Whether Fireflies is done with a transcript: it has a summary (an overview
 * or action items), or its meeting began SUMMARY_WAIT_MS ago, after which it is
 * stored without one. One still processing is deferred, not stored half-done.
 */
export function isFinalTranscript(raw: unknown, now: number): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const t = raw as Raw;
  const s = t.summary !== null && typeof t.summary === "object" ? t.summary as Raw : null;
  if (s !== null && ((str(s.overview) ?? str(s.short_summary)) !== null || summaryOf(s).actionItems.length > 0)) return true;
  let start: number;
  try {
    start = Date.parse(startOf(t));
  } catch {
    return false;
  }
  return now - start >= SUMMARY_WAIT_MS;
}

// ---------------------------------------------------------------------------
// The sync adapter.

interface ListedTranscript extends Raw {
  id: string;
}

function timeOf(value: string | null): number | null {
  if (value === null) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/**
 * The transcripts cursor. With nothing deferred it is the end of the last
 * closed window as ISO text, the form older releases read; while transcripts
 * wait on Fireflies it is `{"v":2,"since":…,"pending":{"<id>":{…}},"checked":…}`,
 * `checked` being when the queue was last asked about by id. It is that form
 * too, with `live`, while a window longer than the lookback stays open: up to
 * when the newest transcripts were read apart from it.
 */
export interface PendingTranscript {
  /** When the meeting began. */
  at: string;
  /** The `summary_status` Fireflies reported when it was deferred; a change brings it back. */
  status: string | null;
  /** Fetches by id that failed in a row. */
  fails: number;
}

export interface TranscriptsState {
  since: string | null;
  pending: Readonly<Record<string, PendingTranscript>>;
  checked?: string | null;
  live?: string;
}

const STATUS_RE = /^[\w-]{1,40}$/;

/** A listed or fetched transcript's `meeting_info.summary_status`, when it is a plain word. */
export function summaryStatusOf(t: unknown): string | null {
  const status = t !== null && typeof t === "object" ? ((t as Raw).meeting_info as Raw | null | undefined)?.summary_status : null;
  return typeof status === "string" && STATUS_RE.test(status) ? status : null;
}

function pendingEntry(v: unknown): PendingTranscript | null {
  if (typeof v === "string") return timeOf(v) === null ? null : { at: v, status: null, fails: 0 };
  if (v === null || typeof v !== "object") return null;
  const e = v as { at?: unknown; status?: unknown; fails?: unknown };
  if (typeof e.at !== "string" || timeOf(e.at) === null) return null;
  return {
    at: e.at,
    status: typeof e.status === "string" && STATUS_RE.test(e.status) ? e.status : null,
    fails: typeof e.fails === "number" && Number.isInteger(e.fails) && e.fails >= 0 ? e.fails : 0,
  };
}

export function parseTranscriptsCursor(cursor: string | null): TranscriptsState {
  if (cursor === null) return { since: null, pending: {} };
  if (!cursor.startsWith("{")) return { since: timeOf(cursor) === null ? null : cursor, pending: {} };
  try {
    const v = JSON.parse(cursor) as { v?: unknown; since?: unknown; pending?: unknown; checked?: unknown; live?: unknown };
    if (v.v !== 2) return { since: null, pending: {} };
    const since = typeof v.since === "string" && timeOf(v.since) !== null ? v.since : null;
    const pending: Record<string, PendingTranscript> = {};
    if (v.pending !== null && typeof v.pending === "object" && !Array.isArray(v.pending)) {
      for (const [id, raw] of Object.entries(v.pending as Record<string, unknown>)) {
        const entry = pendingEntry(raw);
        if (idOf({ id }) !== null && entry !== null) pending[id] = entry;
      }
    }
    const checked = typeof v.checked === "string" && timeOf(v.checked) !== null ? v.checked : null;
    return { since, pending, checked, ...(typeof v.live === "string" && timeOf(v.live) !== null ? { live: v.live } : {}) };
  } catch {
    return { since: null, pending: {} };
  }
}

export function serializeTranscriptsCursor(state: TranscriptsState): string | null {
  // A transcript leaves the queue once final (SUMMARY_WAIT_MS after its meeting
  // at the latest), once gone, after MAX_PENDING_FAILURES failed fetches, or
  // PENDING_MAX_AGE_MS after its meeting whatever its fetches answer.
  if (Object.keys(state.pending).length === 0 && state.live === undefined) return state.since;
  return JSON.stringify({ v: 2, since: state.since, pending: state.pending, checked: state.checked ?? null, live: state.live });
}

/**
 * The reconcile cursor: the time of the last complete reconcile, or, while a
 * cycle has more unlisted transcripts than one run may probe, that time plus
 * the last id probed (`{"at":…,"probe_after":…}`), which keeps it due.
 */
function reconcileState(cursor: string | null): { at: number | null; probeAfter: string | null } {
  if (cursor === null) return { at: null, probeAfter: null };
  if (!cursor.startsWith("{")) return { at: timeOf(cursor), probeAfter: null };
  try {
    const v = JSON.parse(cursor) as { at?: unknown; probe_after?: unknown };
    return {
      at: typeof v.at === "string" ? timeOf(v.at) : null,
      probeAfter: typeof v.probe_after === "string" && v.probe_after !== "" ? v.probe_after : null,
    };
  } catch {
    return { at: null, probeAfter: null };
  }
}

/** An older load's place: the listing pass, the offset in it, and whether the pass has found anything not stored yet. */
const OLDER_POS_RE = /^([0-2]):(\d{1,6}):([01])$/;

/**
 * Of the listed `versions`, the ids held for failing at that very version and
 * not due again before `now`, or out of tries. One held before its version was
 * known (UNLISTED_VERSION) only waits out its hold: it is then read at the
 * version listed.
 */
async function heldIds(engine: Engine, accountId: string, versions: ReadonlyMap<string, string>, now: number): Promise<string[]> {
  if (versions.size === 0) return [];
  const r = await engine.query<{ external_id: string; external_version: string | null; waiting: boolean }>(
    `SELECT external_id, external_version, held_until > $3 AS waiting FROM connector_items
      WHERE account_id = $1 AND external_id = ANY($2::text[]) AND page_slug IS NULL
        AND held_reason IS NOT NULL AND (held_until > $3 OR fail_count >= ${HOLD_RETRY_MAX})`,
    [accountId, [...versions.keys()], new Date(now).toISOString()],
  );
  return r.rows
    .filter(row => row.external_version === versions.get(row.external_id) || (row.external_version === UNLISTED_VERSION && row.waiting === true))
    .map(row => row.external_id);
}

function rowsOf(data: { transcripts?: unknown }): unknown[] {
  return Array.isArray(data.transcripts) ? data.transcripts : [];
}

function idOf(row: unknown): string | null {
  const id = row !== null && typeof row === "object" ? (row as Raw).id : null;
  return typeof id === "string" && id !== "" && id.length <= 200 ? id : null;
}

/**
 * Two streams per account:
 *
 *   - `transcripts`: the listing over a creation-date window, fetching only
 *     the transcripts whose listed version is not already stored. The window
 *     starts BACKFILL_DAYS back on the first run (later when a shorter history
 *     was chosen or meetings are kept for less) and LOOKBACK_MS before the
 *     cursor afterwards, and ends when the run started. It is walked to a
 *     fixed point: listing passes repeat until a pass finds no transcript the
 *     run had not seen, so an offset shift from an arrival or a deletion during
 *     the walk cannot skip one; after MAX_LISTING_PASSES unstable passes the
 *     window stays open for the next run. The cursor moves to the window's end
 *     only once the walk is stable and every transcript in it is stored or
 *     deferred. While a window longer than LOOKBACK_MS is open over several
 *     runs, each run first lists the last LOOKBACK_MS (or since the last such
 *     look) and stores what is new there; the window is then walked from its
 *     start as before. A transcript Fireflies is still processing (no summary yet,
 *     meeting under SUMMARY_WAIT_MS old) is deferred: its id and summary
 *     status are kept in the cursor. A listing that shows its status changed
 *     fetches it again; one whose status is unknown, or whose meeting is old
 *     enough to be stored without a summary, is fetched by id at the start of
 *     a run, at most once per PENDING_RECHECK_MS. It leaves the queue once
 *     stored or gone; after MAX_PENDING_FAILURES failed fetches, or once
 *     PENDING_MAX_AGE_MS old with its fetch failing, it is held for the owner
 *     instead.
 *   - `transcripts.reconcile`: at most once per RECONCILE_EVERY_MS, every id
 *     the key can see is listed; a stored transcript missing from that list
 *     is probed by id, and only an `object_not_found` answer reports it
 *     missing. A listing that merely misses an item changes nothing, and a
 *     deferred transcript is never probed.
 *
 * A missing transcript is asked about once more (proveGone). It is gone when
 * the key's owner organized the meeting, which the page keeps since it was
 * stored. Anybody else's may as well have been unshared, and so may one whose
 * page was written before that was kept: the page stays until a person
 * decides, or until a listing names the transcript again.
 *
 * A history longer than BACKFILL_DAYS is loaded behind the live window
 * (older.ts), right after it closes, whether it was chosen before the first
 * sync or later: a first window of ten years would be listed from its start on
 * every run and spend the key's day before any new meeting is read. An older
 * load fetches only what has no page, OLDER_FETCHES_PER_DAY a day at most.
 */
export function firefliesAdapter(account: SyncAccount, ctx: { engine: Engine; now: () => number; env?: NodeJS.ProcessEnv }): SyncAdapter {
  if (!account.accountLabel) throw new Error(`Fireflies account ${account.id} has no label`);
  const render = { service: "fireflies", accountLabel: account.accountLabel, refScope: refScope(account.config) } as const;
  // Fixed once per run, so every page of a window asks the same question.
  const runAt = ctx.now();
  const seenIds = new Set<string>();

  /**
   * The listing says nothing about an edited sentence or summary. While a
   * transcript is young enough to sit in the lookback window, the UTC day joins
   * its version, so it is read again once a day; after that only a listed
   * field changing brings it back.
   */
  const refreshDayOf = (t: Raw): number | null => {
    const created = typeof t.date === "number" ? t.date : Number.NaN;
    return Number.isFinite(created) && runAt - created < LOOKBACK_MS ? Math.floor(runAt / 86_400_000) : null;
  };

  /** Transcripts this run asked for. */
  let fetches = 0;
  /** First-listing and older items the account took today before this run; read once. */
  let takenBefore: number | null = null;

  type Fetched =
    | { kind: "item"; item: SyncItem }
    | { kind: "deferred"; startedAt: string; status: string | null }
    | { kind: "gone" }
    | { kind: "stop"; response: ConnectorResponse };

  /**
   * One transcript fetched by id. `version` is the listed one, or null for a
   * deferred transcript fetched directly, whose version comes from the answer.
   * `deferredAt` is when a deferred transcript's meeting began: one still not
   * final is deferred again only while younger than PENDING_MAX_AGE_MS.
   */
  async function fetchItem(client: ConnectorClient, id: string, version: string | null, deferredAt: number | null): Promise<Fetched> {
    fetches++;
    const got = await firefliesQuery<{ transcript: unknown }>(client, TRANSCRIPT_QUERY, { id });
    const failed = (code: string, message: string): Fetched => ({ kind: "item", item: { externalId: id, version: version ?? UNLISTED_VERSION, failure: { code, message } } });
    if (!got.ok) {
      // Gone between the listing and the fetch: the reconcile decides that.
      if (got.code === "object_not_found") return { kind: "gone" };
      const cls = got.response.class;
      // No answer or a 5xx is an outage, whichever transcript was asked for; an error Fireflies names in a 200 answer is about this one.
      const down = got.response.status === 0 || got.response.status >= 500;
      if (down || cls === "auth_required" || cls === "forbidden" || cls === "rate_limited") return { kind: "stop", response: got.response };
      return failed(got.code ?? cls, got.response.error ?? "Fireflies fetch failed");
    }
    const raw = got.data.transcript;
    try {
      const meeting = normalizeTranscript(raw);
      if (meeting.id !== id) throw new Error("Fireflies answered with another transcript");
      if (!isFinalTranscript(raw, runAt) && (deferredAt === null || runAt - deferredAt < PENDING_MAX_AGE_MS)) {
        return { kind: "deferred", startedAt: meeting.start, status: summaryStatusOf(raw) };
      }
      const itemVersion = version ?? transcriptVersion(raw as Raw, refreshDayOf(raw as Raw));
      const page = renderMeeting(render, meeting);
      if (email((raw as Raw).organizer_email) === render.accountLabel.toLowerCase()) page.truth[OWN_MEETING] = true;
      return { kind: "item", item: { ...syncItemFromPage(page, itemVersion, { enrich: true }), sourceUrl: str((raw as Raw).transcript_url) } };
    } catch (e) {
      return failed("invalid_transcript", e instanceof Error ? e.message : "unreadable transcript");
    }
  }

  /**
   * Set once this run leaves a listed transcript unfetched for the item budget:
   * the window's end may not be committed after that, whatever later pages say.
   */
  let windowCut = false;
  /** The stream's state for this run: read from the cursor on its first page, then carried page to page. */
  let state: TranscriptsState | null = null;
  let drained = false;
  /** This run's walk of its window: the pass, the page within it, and every id listed so far. */
  let pass = 0;
  let passPage = 0;
  let addedThisPass = 0;
  const windowIds = new Set<string>();
  /** Whether this run read the newest transcripts of a window left open, or began the window itself. */
  let newestRead = false;

  /** Whether the cursor leaves a window longer than the lookback to walk; a first one that has not begun waits for its turn. */
  const behind = (cursor: string | null): boolean => {
    const since = timeOf(parseTranscriptsCursor(cursor).since);
    return since === null ? cursor !== null : runAt - since > LOOKBACK_MS;
  };

  const withPending = (s: TranscriptsState, id: string, entry: PendingTranscript | null): TranscriptsState => {
    const pending = { ...s.pending };
    if (entry === null) delete pending[id];
    else pending[id] = entry;
    // A transcript just found still processing was just asked about.
    return { ...s, pending, checked: s.checked ?? new Date(runAt).toISOString() };
  };

  /** A deferred transcript's fetch failed: kept for another try, or dropped and held at once when it is out of tries or too old. */
  const failedPending = (s: TranscriptsState, id: string, entry: PendingTranscript, item: SyncItem): { state: TranscriptsState; item: SyncItem | null } => {
    const fails = entry.fails + 1;
    const tooOld = runAt - Date.parse(entry.at) >= PENDING_MAX_AGE_MS;
    if (fails < MAX_PENDING_FAILURES && !tooOld && !(item.failure?.code === "invalid_transcript")) {
      return { state: withPending(s, id, { ...entry, fails }), item: null };
    }
    const failure = item.failure!;
    return { state: withPending(s, id, null), item: { externalId: id, version: item.version, failure: { ...failure, holdNow: true } } };
  };

  /** Deferred transcripts first, fetched by id whatever the listing window. */
  async function drainPending(client: ConnectorClient, from: TranscriptsState, budget: ItemBudget | undefined): Promise<PageResult> {
    let s = from;
    const room = budget?.remaining ?? Number.POSITIVE_INFINITY;
    const items: SyncItem[] = [];
    let asked = 0;
    for (const [id, entry] of Object.entries(from.pending)) {
      // The rest stay deferred for the next run.
      if (items.length >= room || asked >= MAX_PENDING_CHECKS) break;
      // One with a known status waits for a listing to show it changed, unless it is old enough to store as it is.
      if (entry.status !== null && runAt - Date.parse(entry.at) < SUMMARY_WAIT_MS) continue;
      asked++;
      const got = await fetchItem(client, id, null, Date.parse(entry.at));
      if (got.kind === "stop") return { ok: false, response: got.response };
      if (got.kind === "gone") s = withPending(s, id, null);
      else if (got.kind === "deferred") s = withPending(s, id, { at: entry.at, status: got.status, fails: 0 });
      else if (got.item.failure !== undefined) {
        // A failing fetch never blocks the queue: the checkpoint below is still written.
        const next = failedPending(s, id, entry, got.item);
        s = next.state;
        if (next.item !== null) items.push(next.item);
      } else {
        items.push(got.item);
        s = withPending(s, id, null);
      }
    }
    s = { ...s, checked: new Date(runAt).toISOString() };
    state = s;
    return { ok: true, items, checkpoint: serializeTranscriptsCursor(s), done: false };
  }

  /** Where the first window starts (ms): the chosen history or the keep time when they are shorter than BACKFILL_DAYS. */
  const firstWindow = () => Math.max(firstFloor(account, "meeting", BACKFILL_DAYS, ctx.env ?? process.env, runAt), runAt - BACKFILL_DAYS * 86_400_000);

  async function transcriptsPage(client: ConnectorClient, cursor: string | null, budget: ItemBudget | undefined): Promise<PageResult> {
    let s = state ?? parseTranscriptsCursor(cursor);
    state = s;
    if (!drained) {
      drained = true;
      const checked = timeOf(s.checked ?? null);
      const due = Object.values(s.pending).some(e => e.status === null || runAt - Date.parse(e.at) >= SUMMARY_WAIT_MS);
      if (due && (checked === null || runAt - checked >= PENDING_RECHECK_MS)) return drainPending(client, s, budget);
    }
    if (passPage >= MAX_LISTING_PAGES) {
      return { ok: false, response: {
        class: "server_error", status: 0, body: null, next: null,
        error: `Fireflies error listing_unbounded: the transcript listing did not end after ${MAX_LISTING_PAGES} pages`,
      } };
    }
    const since = timeOf(s.since);
    const windowStart = since === null ? firstWindow() : since - LOOKBACK_MS;
    const newest = !newestRead && behind(cursor);
    if (!newest) newestRead = true;
    const fromDate = new Date(newest ? Math.max(windowStart, (timeOf(s.live ?? null) ?? runAt) - LOOKBACK_MS) : windowStart).toISOString();
    const toDate = new Date(runAt).toISOString();
    const res = await firefliesQuery<{ transcripts?: unknown }>(client, LIST_QUERY, { fromDate, toDate, limit: LIST_PAGE_SIZE, skip: passPage * LIST_PAGE_SIZE });
    if (!res.ok) return { ok: false, response: res.response };
    passPage++;
    const rows = rowsOf(res.data);
    const listed = rows.filter((t): t is ListedTranscript => idOf(t) !== null);
    for (const t of listed) {
      if (windowIds.has(t.id)) continue;
      windowIds.add(t.id);
      addedThisPass++;
    }
    // A deferred transcript is fetched from the listing only when its summary status moved.
    const changed = listed.filter(t => s.pending[t.id] !== undefined && summaryStatusOf(t) !== s.pending[t.id]!.status);
    const versions = new Map(listed.filter(t => s.pending[t.id] === undefined).map(t => [t.id, transcriptVersion(t, refreshDayOf(t))]));
    const settled = await settledItemVersions(ctx.engine, account.id, [...versions.keys()]);
    // One held for failing (a deferred transcript dropped after its tries, say) waits out its hold
    // instead of costing a request every run.
    for (const id of await heldIds(ctx.engine, account.id, versions, runAt)) versions.delete(id);
    const items: SyncItem[] = [];
    // A transcript fetched past what the run may store would be dropped by the
    // engine, and its request still counts against the key's daily quota. The
    // ones left are unsettled, so the next run's listing fetches them. One
    // never stored goes before a stored one due a re-read (a recent transcript
    // is re-read daily), or a small daily cap would spend each day re-reading
    // the same recent transcripts while new ones wait.
    const room = budget?.remaining ?? Number.POSITIVE_INFINITY;
    const due = [...versions].filter(([id, version]) => settled.get(id) !== version);
    const ordered = due.length <= room ? due : [...due.filter(([id]) => !settled.has(id)), ...due.filter(([id]) => settled.has(id))];
    for (const t of changed) {
      if (items.length >= room) {
        windowCut = true;
        break;
      }
      const entry = s.pending[t.id]!;
      const got = await fetchItem(client, t.id, transcriptVersion(t, refreshDayOf(t)), Date.parse(entry.at));
      if (got.kind === "stop") return { ok: false, response: got.response };
      if (got.kind === "gone") s = withPending(s, t.id, null);
      else if (got.kind === "deferred") s = withPending(s, t.id, { at: entry.at, status: summaryStatusOf(t), fails: 0 });
      else if (got.item.failure !== undefined) {
        // The listed status is taken on, so a later pass of this run does not ask again.
        const next = failedPending(s, t.id, { ...entry, status: summaryStatusOf(t) }, got.item);
        s = next.state;
        if (next.item !== null) items.push(next.item);
      } else {
        items.push(got.item);
        s = withPending(s, t.id, null);
      }
    }
    for (const [id, version] of ordered) {
      if (items.length >= room) {
        windowCut = true;
        break;
      }
      const got = await fetchItem(client, id, version, null);
      if (got.kind === "stop") return { ok: false, response: got.response };
      if (got.kind === "deferred") s = withPending(s, id, { at: got.startedAt, status: summaryStatusOf(listed.find(t => t.id === id)) ?? got.status, fails: 0 });
      else if (got.kind === "item") items.push(got.item);
    }
    if (newest) {
      if (rows.length < LIST_PAGE_SIZE || windowCut) {
        newestRead = true;
        if (!windowCut) s = { ...s, live: toDate };
        windowCut = false;
        passPage = 0;
        addedThisPass = 0;
        windowIds.clear();
      }
      state = s;
      return { ok: true, items, checkpoint: serializeTranscriptsCursor(s), done: false };
    }
    if (since === null || runAt - since > LOOKBACK_MS) s = { ...s, live: s.live ?? toDate };
    state = s;
    // Never past the window's start, so every page is a resume point that keeps what was deferred.
    const keep = serializeTranscriptsCursor(s);
    if (rows.length >= LIST_PAGE_SIZE) return { ok: true, items, checkpoint: keep, done: false };

    // The pass ended. The first is stable when it fit one page (nothing could
    // shift under it); a later one when it listed nothing the run had not seen.
    const stable = pass === 0 ? windowIds.size < LIST_PAGE_SIZE : addedThisPass === 0;
    if (!stable && pass + 1 < MAX_LISTING_PASSES) {
      pass++;
      passPage = 0;
      addedThisPass = 0;
      return { ok: true, items, checkpoint: keep, done: false };
    }
    if (windowCut) {
      // The stream may get another turn in this run (its share of the first listings' cap): it lists from the top for what was left.
      windowCut = false;
      passPage = 0;
      addedThisPass = 0;
      return { ok: true, items, checkpoint: keep, done: false };
    }
    if (!stable) {
      console.warn(`[connectors] fireflies account ${account.id}: the transcript listing kept changing across ${MAX_LISTING_PASSES} passes; the window stays open for the next run`);
      return { ok: true, items, checkpoint: keep, done: true };
    }
    state = { ...s, since: toDate, live: undefined };
    return { ok: true, items, checkpoint: serializeTranscriptsCursor(state), done: true };
  }

  async function reconcilePage(client: ConnectorClient, cursor: string | null, page: number): Promise<PageResult> {
    const state = reconcileState(cursor);
    if (state.probeAfter === null && state.at !== null && runAt - state.at < RECONCILE_EVERY_MS) {
      return { ok: true, items: [], checkpoint: cursor, done: true };
    }
    const res = await firefliesQuery<{ transcripts?: unknown }>(client, IDS_QUERY, { limit: ID_PAGE_SIZE, skip: page * ID_PAGE_SIZE });
    if (!res.ok) return { ok: false, response: res.response };
    const rows = rowsOf(res.data);
    for (const row of rows) {
      const id = idOf(row);
      if (id !== null) seenIds.add(id);
    }
    if (rows.length >= ID_PAGE_SIZE) return { ok: true, items: [], checkpoint: null, done: false };

    // A cycle that needs several runs resumes after the last id it probed. Sorted
    // here, not by the database, whose collation need not agree with `>`.
    const after = state.probeAfter;
    const deferred = parseTranscriptsCursor(await readCursor(ctx.engine, account.id, STREAM_TRANSCRIPTS)).pending;
    const unlisted = (await liveItemIds(ctx.engine, account.id))
      .filter(id => !seenIds.has(id) && deferred[id] === undefined && (after === null || id > after))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const batch = unlisted.slice(0, MAX_DELETE_PROBES);
    const missing: string[] = [];
    for (const id of batch) {
      const probe = await firefliesQuery<{ transcript: unknown }>(client, EXISTS_QUERY, { id });
      if (probe.ok) continue;
      if (probe.code !== "object_not_found") return { ok: false, response: probe.response };
      missing.push(id);
    }
    const checkpoint = unlisted.length <= MAX_DELETE_PROBES
      ? new Date(runAt).toISOString()
      : JSON.stringify({ at: state.at === null ? null : new Date(state.at).toISOString(), probe_after: batch.at(-1)! });
    return { ok: true, items: [], missing, seen: [...seenIds], checkpoint, done: true };
  }

  /**
   * One listing page of what lies before the live window. The documentation
   * names no order for the listing, so the range is walked by offset, and
   * again until a pass finds nothing that was not stored (MAX_LISTING_PASSES).
   */
  async function olderPage({ client, from, to, pos, budget }: OlderPageContext): Promise<OlderPageResult> {
    const at = OLDER_POS_RE.exec(pos ?? "");
    const pass = Number(at?.[1] ?? 0);
    const skip = Number(at?.[2] ?? 0);
    let found = at?.[3] === "1";
    const place = (p: number, s: number, f: boolean) => `${p}:${s}:${f ? 1 : 0}`;
    takenBefore ??= await itemsTakenOn(ctx.engine, account.id, BACKFILL_TODAY_KEY, new Date(runAt).toISOString().slice(0, 10));
    const left = OLDER_FETCHES_PER_DAY - takenBefore - fetches;
    // Nothing is asked once the day's share is spent: the runs until midnight UTC cost it no request.
    if (left <= 0) return { ok: true, items: [], pos: place(pass, skip, found), spent: true };

    const res = await firefliesQuery<{ transcripts?: unknown }>(client, LIST_QUERY, {
      fromDate: new Date(from).toISOString(), toDate: new Date(to).toISOString(), limit: LIST_PAGE_SIZE, skip,
    });
    if (!res.ok) return { ok: false, response: res.response };
    const rows = rowsOf(res.data);
    const versions = new Map(rows.filter((t): t is ListedTranscript => idOf(t) !== null).map(t => [t.id, transcriptVersion(t, refreshDayOf(t))]));
    for (const id of await settledWithPage(ctx.engine, account.id, [...versions.keys()])) versions.delete(id);
    for (const id of await heldIds(ctx.engine, account.id, versions, runAt)) versions.delete(id);
    const items: SyncItem[] = [];
    let asked = 0;
    for (const [id, version] of versions) {
      // The rest of this page is listed again; what is stored by then is passed over.
      if (items.length >= budget.remaining || asked >= left) return { ok: true, items, pos: place(pass, skip, true) };
      asked++;
      // Older than any wait for a summary: stored as it is.
      const got = await fetchItem(client, id, version, 0);
      if (got.kind === "stop") {
        // What was fetched is kept, so its requests are not spent twice; the next page meets the failure again.
        return items.length > 0 ? { ok: true, items, pos: place(pass, skip, true) } : { ok: false, response: got.response };
      }
      if (got.kind === "item") items.push(got.item);
    }
    found ||= items.length > 0;
    if (rows.length >= LIST_PAGE_SIZE && skip / LIST_PAGE_SIZE + 1 < MAX_LISTING_PAGES) return { ok: true, items, pos: place(pass, skip + LIST_PAGE_SIZE, found) };
    // Nothing can shift under a single page; a longer walk is done once a pass found nothing new.
    const again = skip > 0 && found && pass + 1 < MAX_LISTING_PASSES;
    return { ok: true, items, pos: again ? place(pass + 1, 0, false) : null };
  }

  /** One held transcript by its id, stored as it is now even while Fireflies still works on its summary. */
  async function refetch({ client, externalId, version }: RefetchContext): Promise<RefetchResult> {
    const got = await fetchItem(client, externalId, null, 0);
    // A failure counts at the version that is held.
    if (got.kind === "item") return { kind: "item", item: got.item.failure !== undefined && version !== null ? { ...got.item, version } : got.item };
    if (got.kind === "stop") return { kind: "failed", response: got.response };
    return { kind: "missing" };
  }

  async function itemLinks({ client, cursor }: { client: ConnectorClient; cursor: string | null }): Promise<ItemLinksPage> {
    const skip = /^\d{1,6}$/.test(cursor ?? "") ? Number(cursor) : 0;
    const res = await firefliesQuery<{ transcripts?: unknown }>(client, LINKS_QUERY, { limit: ID_PAGE_SIZE, skip });
    if (!res.ok) return { ok: false, restart: false };
    const rows = rowsOf(res.data);
    const links = new Map(rows.flatMap((t) => {
      const id = idOf(t);
      return id === null ? [] : [[id, (t as Raw).transcript_url] as const];
    }));
    return { ok: true, service: "fireflies", links, next: rows.length < ID_PAGE_SIZE ? null : String(skip + rows.length) };
  }

  /** The key itself: it still reads its owner's account. */
  async function proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    const res = await firefliesQuery<{ user?: unknown }>(client, USER_QUERY, {});
    return res.ok ? { verdict: "open" } : containerOpen(res.response);
  }

  async function proveGone({ client, externalId, page }: ProofContext): Promise<ProofVerdict> {
    const res = await firefliesQuery<{ transcript?: unknown }>(client, EXISTS_QUERY, { id: externalId });
    if (res.ok) return idOf(res.data.transcript) === externalId ? { verdict: "alive" } : { verdict: "postponed", why: "unreadable" };
    // Fireflies' own words, whatever HTTP status carries them.
    if (res.code === "object_not_found") return { verdict: page.truth[OWN_MEETING] === true ? "gone" : "no_access" };
    return proofRefusal(res.response) ?? { verdict: "postponed", why: `http_${res.response.status}` };
  }

  return {
    refetch,
    itemLinks,
    proveContainer,
    proveGone,
    older: {
      kind: "meeting",
      // The cursor keeps only the end of the last closed window, not where the first one began. The window before
      // that end is certainly read, so older loads start there: what the first sync stored is listed, not fetched again.
      floor: (stream, cursor) => {
        const since = stream === STREAM_TRANSCRIPTS ? timeOf(parseTranscriptsCursor(cursor).since) : null;
        return since === null ? null : since - LOOKBACK_MS;
      },
      page: olderPage,
    },
    streams: () => [STREAM_TRANSCRIPTS, STREAM_RECONCILE],
    loadsOld: (stream, cursor) => (stream === STREAM_TRANSCRIPTS && !newestRead && behind(cursor) ? false : undefined),
    page: async ({ client, stream, cursor, page, budget }) => {
      if (stream === STREAM_TRANSCRIPTS) return transcriptsPage(client, cursor, budget);
      if (stream === STREAM_RECONCILE) return reconcilePage(client, cursor, page);
      throw new Error(`unknown Fireflies stream ${stream}`);
    },
  };
}

/** The Fireflies provider: an API key the owner pastes, read-only by nature. */
export function firefliesProvider(): ApiKeyProvider {
  return {
    id: FIREFLIES_PROVIDER_ID,
    services: { [FIREFLIES_SERVICE]: { scopes: [], sourceKinds: ["meeting"], history: { kind: "meeting", defaultDays: BACKFILL_DAYS, choices: [90, 365, 1095, 3650] } } },
    verifyKey: verifyFirefliesKey,
    sync: {
      apiOrigin: FIREFLIES_API_ORIGIN,
      limits: { minSpacingMs: FIREFLIES_MIN_SPACING_MS, dailyQuota: FIREFLIES_DAILY_QUOTA },
      adapter: firefliesAdapter,
    },
  };
}
