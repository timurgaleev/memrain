/**
 * Older items: what lies before a stream's first sync.
 *
 * A live stream starts at the floor its first sync set, and that floor never
 * moves. When someone chooses a longer history, the account remembers the date
 * (`config.history_from`), and the engine loads the days between it and the
 * live floor beside the live streams, for every adapter that says how
 * (SyncAdapter.older). Gmail and the calendars widen inside their own cursors.
 *
 *   - One cursor row per live stream, `older:<stream>`: down to where
 *     everything is loaded (`covered`), and the range under way with the
 *     adapter's place in it. A longer history chosen while a range is under
 *     way waits for it and goes on from where it ended, so nothing is read
 *     twice and no row is left behind.
 *   - `covered` never lies before the edge of the keep time (currentCursor):
 *     what age deleted counts as not loaded.
 *   - It only adds. OlderPageResult has no way to report a deletion, so an
 *     older load can never mark anything as gone at the provider.
 *   - It runs after the live streams, inside the backfill caps (backfill.ts),
 *     so it holds up neither new items nor another stream's first listing.
 *     A run with a request allowance may spend all of it on the live streams
 *     (hundreds of chats), so in one of OLDER_FIRST_EVERY they stop at half of
 *     it, the older items follow, and the live streams take what is left.
 */
import type { Engine } from "../engine/interface.ts";
import type { ConnectorClient, ConnectorResponse } from "./client.ts";
import type { ConnectorDataKind } from "./model.ts";
import { accountKeepDays, retentionDays } from "./retention.ts";
import type { ItemBudget, SyncAccount, SyncItem } from "./sync-engine.ts";

const DAY_MS = 86_400_000;
/** The last time a Date can hold. */
const MAX_TIME_MS = 8.64e15;
const PREFIX = "older:";
/** The date (ISO) an account's history was chosen to start at. */
export const HISTORY_FROM = "history_from";

/** One run in this many starts with the older items where requests are limited. Times of day are counted in OLDER_TURN_MS, so any usual schedule meets its turn. */
const OLDER_FIRST_EVERY = 5;
const OLDER_TURN_MS = 15 * 60_000;

/** Whether the older items have their turn in a run that starts `now` (ms). */
export const olderFirst = (now: number): boolean => Math.floor(now / OLDER_TURN_MS) % OLDER_FIRST_EVERY === 0;

export interface OlderPageContext {
  client: ConnectorClient;
  account: SyncAccount;
  /** The live stream whose past is read. */
  stream: string;
  /** The range to read: `from` included, `to` left out (ms). */
  from: number;
  to: number;
  /** Where the page before ended, in the adapter's own words; null at the start of a range. */
  pos: string | null;
  budget: ItemBudget;
}

export type OlderPageResult =
  /** `pos`: where the next page starts, null once the range is through. `spent`: no more pages in this run; `skip`: this stream cannot be read now, its place is kept. */
  | { ok: true; items: SyncItem[]; pos: string | null; spent?: boolean; skip?: boolean }
  | { ok: false; response: ConnectorResponse };

/** How an adapter reads what lies before a stream's first sync. */
export interface OlderItems {
  kind: ConnectorDataKind;
  /**
   * Where the live stream starts (ms), read from its stored cursor; null when
   * that is not known yet. For an adapter without `page`: how far back it has
   * listed everything so far.
   */
  floor(stream: string, cursor: string): Promise<number | null> | number | null;
  /** Left out by an adapter that widens inside its own live cursor (the calendars): the engine then loads nothing for it. */
  page?(ctx: OlderPageContext): Promise<OlderPageResult>;
}

export interface OlderCursor {
  v: 1;
  /** Everything from here on is loaded (ms). */
  covered: number;
  range: { from: number; pos: string | null } | null;
  /** The earliest start any range ever had (ms). Unlike `covered` it never moves later: a re-read conversation keeps its text back to here. */
  low?: number;
}

export const olderStream = (stream: string): string => `${PREFIX}${stream}`;

export function parseOlderCursor(raw: string | null): OlderCursor | null {
  if (raw === null) return null;
  const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIME_MS;
  try {
    const c = JSON.parse(raw) as { v?: unknown; covered?: unknown; low?: unknown; range?: { from?: unknown; pos?: unknown } | null };
    if (c?.v !== 1 || !time(c.covered) || !(c.low === undefined || time(c.low))) return null;
    const low = c.low === undefined ? {} : { low: c.low };
    const r = c.range;
    if (r === null || r === undefined) return { v: 1, covered: c.covered, range: null, ...low };
    if (!time(r.from) || !(r.pos === null || typeof r.pos === "string")) return null;
    return { v: 1, covered: c.covered, range: { from: r.from, pos: r.pos }, ...low };
  } catch {
    return null;
  }
}

/** The start (ms) an account's history was chosen to have; null when nobody chose one. */
export function historyFrom(config: Readonly<Record<string, unknown>> | undefined): number | null {
  const v = config?.[HISTORY_FROM];
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return Number.isFinite(at) && at >= 0 ? at : null;
}

/** The earliest time an account's chosen history asks for (ms), never past its keep time; null when nobody chose one. */
export function historyLow(account: Pick<SyncAccount, "config">, kind: ConnectorDataKind, env: NodeJS.ProcessEnv, now: number): number | null {
  const from = historyFrom(account.config);
  // The same whole-day edge as currentCursor: a finer one would reopen a sliver of a day on every run.
  return from === null ? null : Math.max(from, keepEdge(account, kind, env, now));
}

/** Where a stream's first sync starts (ms): the chosen history, else `days` back; never past the keep time. */
export function firstFloor(account: Pick<SyncAccount, "config">, kind: ConnectorDataKind, days: number, env: NodeJS.ProcessEnv, now: number): number {
  const keep = retentionDays(kind, accountKeepDays(kind, account.config), env);
  return historyLow(account, kind, env, now) ?? now - (keep === null ? days : Math.min(days, keep)) * DAY_MS;
}

/** Where the keep time ends, rounded up to a whole day so that it moves at most once a day (ms); 0 when everything is kept. */
export function keepEdge(account: Pick<SyncAccount, "config">, kind: ConnectorDataKind, env: NodeJS.ProcessEnv, now: number): number {
  const keep = retentionDays(kind, accountKeepDays(kind, account.config), env);
  return keep === null ? 0 : Math.max(0, Math.ceil((now - keep * DAY_MS) / DAY_MS) * DAY_MS);
}

/**
 * The cursor as this run starts from it. What age deletes is not loaded any
 * more, so `covered` never lies before the keep time's edge: a longer keep
 * time chosen later then reads it again. A range someone cut short since is
 * started over at the later date.
 */
export function currentCursor(cursor: OlderCursor, edge: number, chosen: number | null): OlderCursor {
  if (cursor.covered < edge) return { ...cursor, covered: edge, range: null };
  if (cursor.range !== null && chosen !== null && cursor.range.from < chosen) return { ...cursor, range: null };
  return cursor;
}

/** The cursor with the next range opened when the wanted start lies before what is loaded; without one when nothing is left. */
export function nextRange(cursor: OlderCursor, low: number | null): OlderCursor {
  if (low === null || low >= cursor.covered) return cursor.range === null ? cursor : { ...cursor, range: null };
  return cursor.range === null ? { ...cursor, range: { from: low, pos: null }, low: Math.min(cursor.low ?? low, low) } : cursor;
}

/** Every cursor of the account by its stream. */
export async function accountCursors(engine: Engine, accountId: string): Promise<Map<string, string>> {
  const r = await engine.query<{ stream: string; cursor: string }>(
    // scope: operator-only the one account this run syncs, by its id
    `SELECT stream, cursor FROM connector_cursors WHERE account_id = $1 AND cursor IS NOT NULL`, [accountId],
  );
  return new Map(r.rows.map((row) => [row.stream, row.cursor]));
}

/** The older cursor of a live stream, or a new one at its floor; null while the live stream has not started. */
export async function olderCursorOf(cursors: ReadonlyMap<string, string>, stream: string, older: OlderItems): Promise<OlderCursor | null> {
  const stored = parseOlderCursor(cursors.get(olderStream(stream)) ?? null);
  if (stored !== null) return stored;
  const live = cursors.get(stream);
  const floor = live === undefined ? null : await older.floor(stream, live);
  return floor === null ? null : { v: 1, covered: floor, range: null };
}
