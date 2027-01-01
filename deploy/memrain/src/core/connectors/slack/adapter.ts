/**
 * The Slack adapter: each channel on the account's allowlist
 * (`config.channels`) is one stream, stored as one page per channel per UTC
 * day through the shared chat renderer.
 *
 *   - A stream's cursor is the last day whose read finished
 *     (`{"v":1,"through":"YYYY-MM-DD","threads":"YYYY-MM-DD"}`). A run starts SLACK_LOOKBACK_DAYS
 *     before it, so edits, deletions and new replies to recent threads
 *     converge, and reads each day up to today with one
 *     `conversations.history` window per day. The first sync starts
 *     `config.history_days` (default 14) days back, or later when a shorter
 *     history was chosen, never past the days chat is kept for.
 *   - While that walk is days behind today (a long first sync), each run
 *     first reads the newest days, from `live` in the cursor less the
 *     lookback, and then goes on with the walk, which reads them once more.
 *   - A longer history (older.ts) is loaded behind that, newest days first,
 *     right after the live read of the same run. Whole days only, rendered as
 *     the live read renders them; a day that has a page is left alone. One
 *     window covers many days: twice as many after an empty one, so a quiet
 *     conversation costs a few requests for years, and half as many after a
 *     rate limit, so an app Slack allows one short page a minute still moves
 *     on. A conversation that cannot be read keeps its place.
 *   - A day's version is its fingerprint (text.ts) and the UTC day its
 *     threads were last read. A day whose version equals the one its stored
 *     page settled at costs that one history read: its threads are not read
 *     and nothing is written. A changed day, and once a day every day in the
 *     lookback, reads `conversations.replies` for its threads and is rendered
 *     again whole, so an edited or deleted thread reply (which leaves the
 *     top-level messages as they were) converges within a day.
 *   - Once a day (`threads` in the cursor), after its live days, a
 *     conversation's stored days in the THREAD_LOOKBACK_DAYS before the
 *     lookback are listed once more in one history window. A thread's first
 *     message carries its reply count and the newest reply's time, so a day
 *     whose fingerprint changed is read again whole and the others cost
 *     nothing more. Slack's rate limit puts the check off to the next day.
 *   - A stored day with no messages left upstream, on two reads in a row, is
 *     reported deleted; the engine soft-deletes its page past the mass-delete
 *     guard. A deletion the guard held is asked about again (proveGone): the
 *     conversation must be one the account can read, and the day empty on two
 *     reads. A conversation Slack no longer shows the account, or one taken
 *     off the list, proves nothing: its pages stay until a person decides.
 *     Nor does an empty day a free workspace may only hide (mayBeHidden): the
 *     read leaves its page alone, and the proof leaves it to a person.
 *   - User names come from `users.info`, cached per account for a day in this
 *     process, so a run asks once per person at most.
 *   - A channel the bot cannot read (not invited, not found), a private
 *     channel the account was not granted, and a direct conversation are each
 *     held as one failing item for the channel, so the other channels still
 *     sync; the hold is cleared once the channel reads again.
 *   - A channel taken off the allowlist is simply not read, from the next
 *     page of a run already under way: its pages stay.
 *   - A channel Slack reports private has its stored days that are not marked
 *     private yet re-stamped from their stored copy, at most RESTAMP_PER_RUN a
 *     run and at most half of the run's item budget, until none is left
 *     (restamp.ts); that holds for a channel this account is not granted to
 *     read too, and for one Slack no longer shows the bot (not found, or the
 *     bot not in it), which is how a channel turned private with the bot
 *     removed answers.
 *   - Slack's rate limits are the connector client's: a 429 is waited out up
 *     to its cap, past it the run ends partial and resumes from the cursor.
 *
 * A person's own Slack (`slack_user`, a user token) reads every conversation
 * the person is in instead of an allowlist: users.conversations is asked once
 * a run (public and private channels, group DMs, DMs), less the ids in
 * `config.exclude_channels` (and, when `config.channels` is a list, only
 * those). Each conversation is one stream as above, with its own cursor; the
 * run starts at another conversation every 15 minutes, so a run that spends
 * its request allowance (provider.ts) does not starve the same ones each
 * time, and stops at the last whole day it read. A page reads its days with
 * one history window instead of one per day, and a public channel's window
 * another person of the workspace read may be taken from that read
 * (shared-windows.ts). DMs, group DMs and private
 * channels are private pages; a DM is named after the other person, a group
 * DM after the others in it; each message says whether the person wrote it,
 * so her turns carry the speaker-owner marker with her member id.
 *
 * Coverage limits: nothing that happens to a message or thread older than the
 * two lookbacks together is seen, unless a reply was also sent to the channel
 * (a day an older load reads carries every reply its threads have by then); in
 * a thread older than the first lookback a new or deleted reply is seen, an
 * edited one is not, as its first message does not show it; a channel day longer than 25
 * listing pages (5,000 messages) is stored with its newest 5,000, and a
 * thread that long with its first 5,000 replies.
 */
import type { Engine } from "../../engine/interface.ts";
import { getAccount } from "../accounts.ts";
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { firstFloor, type OlderItems, type OlderPageContext, type OlderPageResult } from "../older.ts";
import { renderChatDay } from "../render.ts";
import { accountKeepDays, retentionDays } from "../retention.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import { refetchOutcome, syncItemFromPage } from "../sync-item.ts";
import { settledItemVersions, settledWithPage } from "../sync-store.ts";
import type { ItemBudget, PageResult, RefetchContext, RefetchResult, SyncAccount, SyncAdapter, SyncItem, StreamDiscovery } from "../sync-engine.ts";
import { PROVIDER_USER_ID, refScope } from "../model.ts";
import { ownerOnlySource } from "../../owner-only.ts";
import {
  channelHistory, conversationInfo, lastMessageBefore, threadReplies, userConversations, userInfo, workspaceUrl,
  type SlackApiMessage, type SlackChannelInfo, type SlackConversation, type SlackResult, type SlackUser,
} from "./api.ts";
import { RESTAMP_PER_RUN, restampItems } from "./restamp.ts";
import { _resetSharedWindowsForTesting, sharedWindowsOf } from "./shared-windows.ts";
import { addDays, addressedTo, dayFingerprint, dayStartSec, isDay, skippedMessage, toChatDay, userIds, utcDay } from "./text.ts";

export const SLACK_SERVICE = "slack";
export const SLACK_PRIVATE_SERVICE = "slack_private";
/** A person's own Slack, read with her user token. */
export const SLACK_USER_SERVICE = "slack_user";
/** Conversations one person's account syncs, at most. */
export const MAX_SLACK_CONVERSATIONS = 1000;
/** Days before the last finished one that every run reads again. */
export const SLACK_LOOKBACK_DAYS = 3;
/** Days before those whose stored threads are checked for new replies once a day. */
const THREAD_LOOKBACK_DAYS = 30;
export const DEFAULT_SLACK_HISTORY_DAYS = 14;
export const MAX_SLACK_HISTORY_DAYS = 365;
export const MAX_SLACK_CHANNELS = 100;
/** Days one page call reads, at most; the engine commits the cursor after each. */
const DAYS_PER_PAGE = 7;
/** A person's page reads its days in one history window, so it may take more of them. */
const USER_DAYS_PER_PAGE = 31;
/** Days an older load's first window covers, and the most one ever does. */
const OLDER_SPAN_DAYS = 31;
const MAX_OLDER_SPAN_DAYS = 992;
const CHANNEL_ID_RE = /^[CG][A-Z0-9]{2,30}$/;
const CONVERSATION_ID_RE = /^[CDG][A-Z0-9]{2,30}$/;
/** How often a person's run starts at another conversation. */
const ROTATE_MS = 15 * 60_000;
/** Days of messages a free workspace shows; older ones are hidden (slack.com/help/articles/27204752526611). */
const FREE_PLAN_DAYS = 90;
/** Slack's answers for a channel the bot cannot see or is not in. */
const NOT_READABLE = new Set(["channel_not_found", "not_in_channel"]);
const USER_CACHE_TTL_MS = 86_400_000;
const USER_CACHE_MAX = 5000;

export function slackStream(channelId: string): string {
  return `slack:${channelId}`;
}

export function isSlackChannelId(value: unknown): value is string {
  return typeof value === "string" && CHANNEL_ID_RE.test(value);
}

/** The allowlist as stored: valid channel ids, each once, at most MAX_SLACK_CHANNELS. */
export function selectedChannels(account: Pick<SyncAccount, "config">): string[] {
  const raw = account.config?.["channels"];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isSlackChannelId))].slice(0, MAX_SLACK_CHANNELS);
}

export function isSlackUserAccount(account: Pick<SyncAccount, "services">): boolean {
  return (account.services ?? []).includes(SLACK_USER_SERVICE);
}

/**
 * Whether a person's account reads a conversation: not in
 * `config.exclude_channels`, and in `config.channels` when that is a list
 * (unset or "all" reads everything).
 */
export function readsConversation(account: Pick<SyncAccount, "config">, id: string): boolean {
  const exclude = account.config?.["exclude_channels"];
  if (Array.isArray(exclude) && exclude.includes(id)) return false;
  const only = account.config?.["channels"];
  return !Array.isArray(only) || only.includes(id);
}

export function isSlackConversationId(value: unknown): value is string {
  return typeof value === "string" && CONVERSATION_ID_RE.test(value);
}

/** The person's own Slack user id, from the "<team>:<user>" the account is pinned to. */
function selfUserId(account: Pick<SyncAccount, "config">): string | null {
  const pinned = account.config?.[PROVIDER_USER_ID];
  if (typeof pinned !== "string") return null;
  const user = pinned.split(":")[1];
  return user !== undefined && /^[UW][A-Z0-9]{2,30}$/.test(user) ? user : null;
}

/** A group DM's name (mpdm-ana--ben--cy-1) as the others in it, without the person's own handle. */
function groupName(raw: string, own: string | null): string {
  const m = /^mpdm-(.+)-\d+$/.exec(raw);
  if (m === null) return raw;
  const names = m[1]!.split("--").filter((n) => n !== "" && n !== own);
  return names.length > 0 ? names.join(", ") : "group DM";
}

export function slackHistoryDays(account: Pick<SyncAccount, "config">): number {
  const v = account.config?.["history_days"];
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_SLACK_HISTORY_DAYS ? v : DEFAULT_SLACK_HISTORY_DAYS;
}

/** `live`: while the days up to today are still being walked, the day the newest ones were last read. */
export function parseSlackCursor(raw: string | null): { through: string; live?: string; threads?: string; threadsAt?: string } | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as { v?: unknown; through?: unknown; threads?: unknown; threadsAt?: unknown; live?: unknown };
    return v?.v === 1 && isDay(v.through)
      ? { through: v.through, ...(isDay(v.live) ? { live: v.live } : {}), ...(isDay(v.threads) ? { threads: v.threads } : {}), ...(isDay(v.threadsAt) ? { threadsAt: v.threadsAt } : {}) }
      : null;
  } catch {
    return null;
  }
}

/** An older load's place: the day everything from which on is read, and the days the next window covers. */
function parseOlderPos(pos: string | null): { until: string; span: number } | null {
  const [until, days, ...rest] = (pos ?? "").split(":");
  const span = Number(days);
  return isDay(until) && Number.isInteger(span) && span >= 1 && span <= MAX_OLDER_SPAN_DAYS && rest.length === 0 ? { until, span } : null;
}

const laterDay = (a: string, b: string) => (a > b ? a : b);
const dayItemId = (channel: string, day: string) => `${channel}:${day}`;
/** The item a channel the run cannot read is held under. */
export const channelAccessItemId = (channel: string) => `${channel}:access`;

/** Names per `<account>:<user>`, or per `team:<team>:<user>` for people's own accounts, shared by the runs of this process. */
const userCache = new Map<string, { user: SlackUser | null; at: number }>();

/** A person's name as a sync of a person's own account of `team` last read it, or null when none did. */
export function knownSlackName(team: string | null, user: string): string | null {
  return team === null ? null : userCache.get(`team:${team}:${user}`)?.user?.name ?? null;
}

export function _resetSlackUserCacheForTesting(): void {
  userCache.clear();
  _resetSharedWindowsForTesting();
}

type PageContext = { client: ConnectorClient; account: SyncAccount; stream: string; cursor: string | null; page: number; budget?: ItemBudget };

interface AdapterOptions {
  now?: () => number;
  engine?: Engine;
  env?: NodeJS.ProcessEnv;
}

class Adapter implements SyncAdapter {
  private workspaceUrl: Promise<string | null> | undefined;
  private readonly infos = new Map<string, SlackChannelInfo>();
  /** Channels Slack called private this run, whether or not this account may read them. */
  private readonly privateChannels = new Set<string>();
  /** A person's own Slack: every conversation she is in, found this run. */
  private readonly user: boolean;
  private readonly found = new Map<string, SlackConversation>();
  /** Conversations proveContainer found the account can read. */
  private readonly provable = new Set<string>();
  /** Whether Slack said this run that the workspace hides older messages, and the oldest message (epoch seconds) it showed. */
  private limited = false;
  private oldestShown = Number.POSITIVE_INFINITY;
  /** Per conversation, the latest day before which Slack shows nothing. */
  private readonly nothingBefore = new Map<string, string>();
  /** When this run's conversation list was asked for. */
  private listedAt = Number.POSITIVE_INFINITY;
  /** Per conversation, the last day this run read; behind the cursor while a run is inside the lookback. */
  private readonly readThrough = new Map<string, string>();
  /** Conversations whose newest days this run read, while the walk is still behind them. */
  private readonly liveRead = new Set<string>();
  /** Conversations whose page in progress was read from a shared window. */
  private readonly sharedTaken = new Set<string>();
  /** The oldest day with a page, per conversation; read once a run. */
  private oldestDays: Map<string, string> | null = null;

  readonly older: OlderItems = {
    kind: "chat",
    // The cursor holds no floor. The live read left no gap between its first day and `through`, so everything from
    // the oldest stored day on is read. With nothing stored (a quiet conversation, or age deleted it all) only
    // `through` is sure: the days before it are listed once more, which finds them as empty as before or loads them.
    floor: async (stream, cursor) => {
      const through = parseSlackCursor(cursor)?.through;
      if (through === undefined) return null;
      const oldest = (await this.oldestStored()).get(stream.slice("slack:".length));
      return dayStartSec(oldest !== undefined && oldest < through ? oldest : through) * 1000;
    },
    page: (ctx) => this.olderPage(ctx),
  };

  constructor(private readonly account: SyncAccount, private readonly now: () => number, private readonly engine: Engine | null, private readonly env: NodeJS.ProcessEnv = process.env) {
    this.user = isSlackUserAccount(account);
  }

  streams(account: SyncAccount): string[] {
    return this.user ? [] : selectedChannels(account).map(slackStream);
  }

  async discoverStreams(ctx: { client: ConnectorClient; account: SyncAccount }): Promise<StreamDiscovery> {
    if (!this.user) return { ok: true, streams: [] };
    // The owner's own Slack holds his DMs: never written into a source other people may read.
    if (this.account.memberId == null && this.engine !== null && !(await ownerOnlySource(this.engine, this.account.sourceId))) {
      return { ok: false, response: { class: "forbidden", status: 0, body: null, next: null, error: "the owner's own Slack syncs only into an owner-only source; turn the source owner-only again" } };
    }
    this.listedAt = this.now();
    const res = await userConversations(ctx.client);
    if (!res.ok) return { ok: false, response: res.response };
    const team = slackTeamOf(this.account);
    if (team !== null && this.engine !== null) {
      const shared = sharedWindowsOf(this.engine, this.env);
      for (const c of res.body) if (c.kind === "channel" && (c.isPrivate || c.isArchived)) shared.close(`${team}:${c.id}`, this.listedAt);
    }
    const kept = res.body.filter((c) => !c.isArchived && isSlackConversationId(c.id) && readsConversation(ctx.account, c.id))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, MAX_SLACK_CONVERSATIONS);
    for (const c of kept) this.found.set(c.id, c);
    const from = kept.length === 0 ? 0 : Math.floor(this.now() / ROTATE_MS) % kept.length;
    return { ok: true, streams: [...kept.slice(from), ...kept.slice(0, from)].map((c) => slackStream(c.id)) };
  }

  /** A walk that is days behind today: every run reads the newest days first, then goes on with it. */
  loadsOld(stream: string, cursor: string | null): boolean | undefined {
    return this.behind(parseSlackCursor(cursor)) ? this.liveRead.has(stream.slice("slack:".length)) : undefined;
  }

  private behind(cursor: ReturnType<typeof parseSlackCursor>): boolean {
    const today = utcDay(this.now());
    return cursor !== null && cursor.through < (cursor.live === undefined ? addDays(today, -1) : today);
  }

  /**
   * A page read from a shared window is read again with the person's own
   * token when another reader closed the channel while the page was read
   * (after the window was taken), before anything of it is returned.
   */
  async page(ctx: PageContext): Promise<PageResult> {
    const channelId = ctx.stream.slice("slack:".length);
    const from = this.readThrough.get(channelId);
    const live = this.liveRead.has(channelId);
    const result = await this.pageOnce(ctx, true);
    if (!this.sharedTaken.delete(channelId)) return result;
    const team = slackTeamOf(this.account);
    if (this.engine === null || team === null || !sharedWindowsOf(this.engine, this.env).isClosed(`${team}:${channelId}`, this.now())) return result;
    // The same days again, not the ones after them.
    if (from === undefined) this.readThrough.delete(channelId);
    else this.readThrough.set(channelId, from);
    if (!live) this.liveRead.delete(channelId);
    return this.pageOnce(ctx, false);
  }

  private async pageOnce(ctx: PageContext, share: boolean): Promise<PageResult> {
    const channelId = ctx.stream.slice("slack:".length);
    if (this.user && !this.found.has(channelId)) return { ok: true, items: [], checkpoint: null, done: true };
    if (!(await this.stillSelected(channelId))) return { ok: true, items: [], checkpoint: null, done: true };
    const info = await this.channel(ctx.client, channelId);
    // Once a run, before anything else of a private channel, even one this account may no longer read.
    const restamped = ctx.page === 0 && this.engine !== null && this.privateChannels.has(channelId)
      // At most half of what the run may still store, less the one item a held channel takes,
      // so the channel's own reads, or its access hold, keep room.
      ? await restampItems(this.engine, this.account, channelId, Math.floor(((ctx.budget?.remaining ?? 2 * RESTAMP_PER_RUN + 1) - 1) / 2))
      : [];
    if ("failure" in info) {
      const failed = info.failure;
      return failed.ok && restamped.length > 0 ? { ...failed, items: [...restamped, ...failed.items] } : failed;
    }

    const today = utcDay(this.now());
    const parsed = parseSlackCursor(ctx.cursor);
    const through = parsed === null ? null : parsed.through > today ? today : parsed.through;
    // The run that starts the walk leaves the newest days to the next one.
    if (parsed === null) this.liveRead.add(channelId);
    const live = this.behind(parsed) && !this.liveRead.has(channelId);
    const readTo = this.readThrough.get(channelId);
    const perPage = this.user ? USER_DAYS_PER_PAGE : DAYS_PER_PAGE;
    const first = through === null
      ? this.firstDay(today)
      : live ? [addDays(through, 1), addDays(parsed?.live ?? today, -SLACK_LOOKBACK_DAYS), addDays(today, 1 - perPage)].reduce(laterDay)
      : readTo === undefined ? addDays(through, -SLACK_LOOKBACK_DAYS) : addDays(readTo, 1);
    // A day past the chat keep time would only be stored for the sweep to delete.
    const start = this.keptFrom(first, today);
    const days: string[] = [];
    for (let d = start; d <= today && days.length < perPage; d = addDays(d, 1)) days.push(d);
    // The live days are read; what is left of the run is the daily look at older threads.
    const threadsRead = JSON.stringify({ v: 1, through: today, threads: today });
    const threadsDue = parsed !== null && parsed.threads !== today;
    const olderThreads = days.length === 0;
    if (olderThreads) {
      if (!threadsDue) return { ok: true, items: restamped, checkpoint: null, done: true };
      const live = addDays(today, -SLACK_LOOKBACK_DAYS);
      const older: string[] = [];
      for (let d = this.keptFrom(addDays(live, -THREAD_LOOKBACK_DAYS), today); d < live; d = addDays(d, 1)) older.push(d);
      const stored = await this.storedDays(channelId, older);
      // A look that Slack's limit cut short goes on after the day it reached, and comes round to the first ones last.
      const from = parsed?.threadsAt ?? "";
      days.push(...[...older.filter(d => d > from), ...older.filter(d => d <= from)].filter(d => stored.has(dayItemId(channelId, d))));
      if (days.length === 0) return { ok: true, items: restamped, checkpoint: threadsRead, done: true };
    }

    const settled = this.engine === null ? new Map<string, string>()
      : await settledItemVersions(this.engine, this.account.id, days.map(d => dayItemId(channelId, d)));
    const remaining = ctx.budget?.remaining ?? Number.POSITIVE_INFINITY;
    const items: SyncItem[] = [...restamped];
    const deletions: string[] = [];
    let last: string | null = null;
    // A page that stops inside the lookback leaves the cursor where it was, never on an earlier day.
    const checkpoint = (at: string): string => {
      this.readThrough.set(channelId, at);
      // A first sync reads every thread of its days, so older ones are due the day after.
      const threads = parsed === null ? today : parsed.threads;
      const threadsAt = parsed?.threadsAt;
      const walked = through !== null && through > at ? through : at;
      return JSON.stringify({
        v: 1, through: walked, ...(walked < today ? { live: parsed?.live ?? today } : {}), ...(threads === undefined ? {} : { threads }), ...(threadsAt === undefined ? {} : { threadsAt }),
      });
    };
    // Stops at the last whole day when the run's request allowance runs out, so the next run goes on from there.
    const cut = (failure: PageResult): PageResult => {
      if (failure.ok) return failure;
      const spent = failure.response.allowanceSpent === true;
      // Older threads wait: for the next run when the allowance is spent, for tomorrow when Slack gives no more.
      // The newest days read so far are stored, and the next run reads them again.
      if ((olderThreads || (live && last !== null)) && spent) return { ok: true, items, deletions, checkpoint: null, done: false, spent };
      if (olderThreads && failure.response.class === "rate_limited") {
        const reached = last ?? parsed?.threadsAt;
        const cutShort = JSON.stringify({ v: 1, through: today, threads: today, ...(reached === undefined ? {} : { threadsAt: reached }) });
        return { ok: true, items, deletions, checkpoint: cutShort, done: true };
      }
      return spent && last !== null ? { ok: true, items, deletions, checkpoint: checkpoint(last), done: false, spent } : failure;
    };
    const window = this.user || olderThreads ? await this.windowMessages(ctx.client, channelId, days, share) : null;
    if (window !== null && "failure" in window) return olderThreads ? cut(window.failure) : window.failure;
    const lastDay = live ? days[0] : days.at(-1);
    // The newest day first: a small budget still takes what arrived today.
    for (const day of live ? [...days].reverse() : days) {
      if (items.length >= remaining) break;
      const id = dayItemId(channelId, day);
      const read = window?.get(day) ?? await this.dayMessages(ctx.client, channelId, day);
      if ("failure" in read) return cut(read.failure);
      let { messages, capped } = read;
      // A stored day that comes back empty is read once more before its page
      // goes: one blank answer is not enough to delete what is already stored.
      if (messages.length === 0 && settled.has(id)) {
        const again = await this.dayMessages(ctx.client, channelId, day);
        if ("failure" in again) return cut(again.failure);
        ({ messages, capped } = again);
      }
      if (messages.length === 0) {
        if (settled.has(id)) {
          const hidden = await this.mayBeHidden(ctx.client, channelId, day);
          if (typeof hidden !== "boolean") return cut(hidden.failure);
          if (!hidden) deletions.push(id);
        }
        last = day;
        continue;
      }
      // A capped read keeps a page that says so; the same messages read whole drop the notice.
      const version = `${dayFingerprint(info, messages)}${capped ? ":capped" : ""}@${today}`;
      const had = settled.get(id);
      if (olderThreads ? had?.split("@")[0] !== version.split("@")[0] : had !== version) {
        const item = await this.renderDay(ctx.client, info, day, messages, version, capped);
        if ("response" in item) return cut(item);
        items.push(item);
      }
      last = day;
    }
    const whole = last === lastDay;
    if (live) {
      if (whole) this.liveRead.add(channelId);
      return {
        ok: true, items, deletions, done: false,
        checkpoint: whole ? JSON.stringify({ v: 1, ...parsed, live: today }) : null,
        cleared: [channelAccessItemId(channelId)],
      };
    }
    return {
      ok: true,
      items,
      deletions,
      checkpoint: olderThreads ? (whole ? threadsRead : null) : last === null ? null : checkpoint(last),
      done: olderThreads ? whole : last === today && !threadsDue,
      // A channel that reads again lets go of the hold its earlier failure left.
      cleared: [channelAccessItemId(channelId)],
    };
  }

  /** The first sync's first day; a history chosen longer than its days is loaded behind it (olderPage). */
  private firstDay(today: string): string {
    const days = slackHistoryDays(this.account);
    const usual = addDays(today, 1 - days);
    const chosen = utcDay(firstFloor(this.account, "chat", days, this.env, this.now()));
    return laterDay(chosen, usual);
  }

  /** `day`, or the first day chat is still kept for when that is later. */
  private keptFrom(day: string, today: string): string {
    const keep = retentionDays("chat", accountKeepDays("chat", this.account.config), this.env);
    return keep === null ? day : laterDay(day, addDays(today, 1 - keep));
  }

  private async oldestStored(): Promise<Map<string, string>> {
    if (this.engine === null) return new Map();
    this.oldestDays ??= new Map((await this.engine.query<{ channel: string; day: string }>(
      // scope: operator-only the one account this run syncs, by its id
      `SELECT split_part(ci.external_id, ':', 1) AS channel, min(split_part(ci.external_id, ':', 2)) AS day
         FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug
        WHERE ci.account_id = $1 AND ci.deleted_upstream_at IS NULL AND ci.external_id ~ ':[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        GROUP BY 1`, [this.account.id],
    )).rows.map((row) => [row.channel, row.day]));
    return this.oldestDays;
  }

  /** Of these days, those stored with their page still there: age deletes the page and leaves the item's row. */
  private async storedDays(channelId: string, days: readonly string[]): Promise<Set<string>> {
    if (this.engine === null) return new Set();
    return settledWithPage(this.engine, this.account.id, days.map((d) => dayItemId(channelId, d)));
  }

  /**
   * One window of a conversation's days before the live read, newest day
   * first. `from` and `to` stand for their whole days: the day of `to` was
   * read whole by whatever loaded what comes after it.
   */
  private async olderPage({ client, stream, from, to, pos, budget }: OlderPageContext): Promise<OlderPageResult> {
    const channelId = stream.slice("slack:".length);
    const end = utcDay(to);
    const first = this.keptFrom(utcDay(from), utcDay(this.now()));
    const at = parseOlderPos(pos);
    const until = at !== null && at.until < end ? at.until : end;
    const span = at?.span ?? OLDER_SPAN_DAYS;
    if (until <= first) return { ok: true, items: [], pos: null };

    const items: SyncItem[] = [];
    let done = until;
    // The conversation cannot be read now: its place is kept, for when it can, and the others go on.
    const stopped = (failure: PageResult): OlderPageResult => {
      if (failure.ok) return { ok: true, items, pos: `${done}:${span}`, skip: true };
      const { response } = failure;
      const limited = response.class === "rate_limited";
      // Whole days read before it are kept.
      if (done !== until) return { ok: true, items, pos: `${done}:${span}`, ...(limited ? { spent: true } : {}) };
      // Slack gave less than this window needs: the next run asks for a shorter one.
      if (limited && response.allowanceSpent !== true && span > 1) return { ok: true, items, pos: `${until}:${Math.floor(span / 2)}`, spent: true };
      return { ok: false, response };
    };
    const info = await this.channel(client, channelId);
    if ("failure" in info) return stopped(info.failure);

    const start = laterDay(addDays(until, -span), first);
    const days: string[] = [];
    for (let d = start; d < until; d = addDays(d, 1)) days.push(d);
    const window = await this.windowMessages(client, channelId, days, false);
    if (window !== null && "failure" in window) return stopped(window.failure);
    // More than one listing holds: fewer days at once before going day by day.
    if (window === null && days.length > DAYS_PER_PAGE) return { ok: true, items, pos: `${until}:${DAYS_PER_PAGE}` };
    const stored = await this.storedDays(channelId, days);
    let quiet = true;
    for (const day of days.reverse()) {
      if (items.length >= Math.min(budget.remaining, DAYS_PER_PAGE)) return { ok: true, items, pos: `${done}:${DAYS_PER_PAGE}` };
      if (stored.has(dayItemId(channelId, day))) quiet = false;
      else {
        const read = window?.get(day) ?? await this.dayMessages(client, channelId, day);
        if ("failure" in read) return stopped(read.failure);
        if (read.messages.length > 0) {
          quiet = false;
          const version = `${dayFingerprint(info, read.messages)}${read.capped ? ":capped" : ""}@${utcDay(this.now())}`;
          const item = await this.renderDay(client, info, day, read.messages, version, read.capped);
          if ("response" in item) return stopped(item);
          items.push(item);
        }
      }
      done = day;
    }
    return { ok: true, items, pos: done <= first ? null : `${done}:${quiet ? Math.min(span * 2, MAX_OLDER_SPAN_DAYS) : DAYS_PER_PAGE}` };
  }

  /** One held channel day read again; the hold of a channel itself ends with its next good read, or once unticked. */
  async refetch({ client, externalId }: RefetchContext): Promise<RefetchResult | null> {
    const at = externalId.lastIndexOf(":");
    const channelId = externalId.slice(0, at);
    const day = externalId.slice(at + 1);
    if (at < 1 || !(await this.stillSelected(channelId))) return { kind: "released" };
    // A conversation the person has left is not theirs to read any more.
    if (!isDay(day)) return this.user && !this.found.has(channelId) ? { kind: "released" } : null;
    const refused = (failure: PageResult): RefetchResult => {
      if (!failure.ok) return { kind: "failed", response: failure.response };
      return { kind: "failed", response: { class: "forbidden", status: 403, body: null, next: null, error: failure.items[0]?.failure?.message ?? "Slack does not show this channel" } };
    };
    if (this.user && !this.found.has(channelId)) return refused(this.unavailable(channelId, "channel_not_found"));
    const info = await this.channel(client, channelId);
    if ("failure" in info) return refused(info.failure);
    let read = await this.dayMessages(client, channelId, day);
    // As in a listing, one blank answer is not enough to call the day empty.
    if (!("failure" in read) && read.messages.length === 0) read = await this.dayMessages(client, channelId, day);
    if ("failure" in read) return refused(read.failure);
    if (read.messages.length === 0) {
      const hidden = await this.mayBeHidden(client, channelId, day);
      if (typeof hidden !== "boolean") return refused(hidden.failure);
      return { kind: hidden ? "released" : "deleted" };
    }
    const version = `${dayFingerprint(info, read.messages)}${read.capped ? ":capped" : ""}@${utcDay(this.now())}`;
    return refetchOutcome(await this.renderDay(client, info, day, read.messages, version, read.capped));
  }

  containerKey({ externalId }: ProofContext): string {
    return externalId.slice(0, externalId.lastIndexOf(":"));
  }

  /** The conversation itself. One the account cannot read is an answer too: proveGone says so for each of its days. */
  async proveContainer(ctx: ProofContext): Promise<ContainerVerdict> {
    const channelId = this.containerKey(ctx);
    if (!(await this.stillSelected(channelId))) return { verdict: "open" };
    const res = await conversationInfo(ctx.client, channelId);
    if (!res.ok) return res.channelUnavailable ? { verdict: "open" } : containerOpen(res.response);
    const info = res.body;
    const granted = this.user || (!info.isDirect && (!info.isPrivate || (this.account.services ?? []).includes(SLACK_PRIVATE_SERVICE)));
    if (granted && info.isMember) this.provable.add(channelId);
    return { verdict: "open" };
  }

  async proveGone(ctx: ProofContext): Promise<ProofVerdict> {
    const channelId = this.containerKey(ctx);
    const day = ctx.externalId.slice(channelId.length + 1);
    if (!this.provable.has(channelId) || !isDay(day)) return { verdict: "no_access" };
    const refused = (failure: PageResult): ProofVerdict =>
      failure.ok ? { verdict: "no_access" } : proofRefusal(failure.response) ?? { verdict: "postponed", why: `http_${failure.response.status}` };
    // As in a listing, one blank answer is not enough to call the day empty.
    for (let reads = 0; reads < 2; reads++) {
      const read = await this.dayMessages(ctx.client, channelId, day);
      if ("failure" in read) return refused(read.failure);
      if (read.messages.length > 0) return { verdict: "alive" };
      if (read.capped) return { verdict: "postponed", why: "unreadable" };
    }
    const hidden = await this.mayBeHidden(ctx.client, channelId, day);
    if (typeof hidden !== "boolean") return refused(hidden.failure);
    return { verdict: hidden ? "no_access" : "gone" };
  }

  /**
   * Whether an empty day may be hidden rather than deleted: a free workspace
   * shows the last FREE_PLAN_DAYS days only, and says is_limited once it hides
   * messages. A message before the day that Slack still shows, in any
   * conversation, proves the day is not: the limit is the whole workspace's.
   */
  private async mayBeHidden(client: ConnectorClient, channelId: string, day: string): Promise<boolean | { failure: PageResult }> {
    if (!this.limited && day > addDays(utcDay(this.now()), -FREE_PLAN_DAYS)) return false;
    const start = dayStartSec(day);
    if (this.oldestShown < start) return false;
    if (day <= (this.nothingBefore.get(channelId) ?? "")) return true;
    const last = await lastMessageBefore(client, channelId, start);
    if (!last.ok) return { failure: last.channelUnavailable ? this.unavailable(channelId, last.channelUnavailable) : { ok: false, response: last.response } };
    if (last.body === null) this.nothingBefore.set(channelId, day);
    else this.oldestShown = Number(last.body.ts);
    return last.body === null;
  }

  /** One history read of the account's own, remembered for mayBeHidden. */
  private async history(client: ConnectorClient, channelId: string, oldest: number, latest: number): Promise<SlackResult<SlackApiMessage[]>> {
    const res = await channelHistory(client, channelId, oldest, latest);
    if (res.ok) {
      this.limited ||= res.limited === true;
      if (res.body.length > 0) this.oldestShown = Math.min(this.oldestShown, Number(res.body[0]!.ts));
    }
    return res;
  }

  /**
   * The run lists its streams from the account as it started; the owner may
   * untick a channel while a long backfill is under way, so each page checks
   * the allowlist as it is now.
   */
  private async stillSelected(channelId: string): Promise<boolean> {
    if (this.engine === null) return true;
    const current = await getAccount(this.engine, this.account.id);
    if (current === null) return false;
    return this.user ? readsConversation(current, channelId) : selectedChannels(current).includes(channelId);
  }

  /**
   * A person's days of one conversation in one history window, by day; null
   * when the window held more than one listing returns (read day by day then).
   * Without `share` nothing is taken from or left for other people's reads.
   */
  private async windowMessages(client: ConnectorClient, channelId: string, days: readonly string[], share: boolean): Promise<Map<string, { messages: SlackApiMessage[]; capped: boolean }> | null | { failure: PageResult }> {
    const oldest = dayStartSec(days[0]!);
    const latest = dayStartSec(addDays(days.at(-1)!, 1));
    const conv = this.found.get(channelId);
    const team = slackTeamOf(this.account);
    const windows = !share || this.engine === null || team === null || conv?.kind !== "channel" || conv.isPrivate ? null : sharedWindowsOf(this.engine, this.env);
    const channelKey = `${team}:${channelId}`;
    const windowKey = `${oldest}:${latest}`;
    const now = this.now();
    const shared = windows === null ? null : windows.get(channelKey, windowKey, this.listedAt, now);
    let messages: SlackApiMessage[];
    if (shared !== null) {
      messages = shared;
      this.sharedTaken.add(channelId);
    } else {
      const history = await this.history(client, channelId, oldest, latest);
      if (!history.ok) {
        if (history.channelUnavailable) return { failure: this.unavailable(channelId, history.channelUnavailable) };
        return { failure: { ok: false, response: history.response } };
      }
      if (history.capped === true) return null;
      messages = history.body;
      windows?.put(channelKey, windowKey, messages, now);
    }
    const out = new Map(days.map((d) => [d, { messages: [] as SlackApiMessage[], capped: false }]));
    for (const m of messages) {
      if (skippedMessage(m)) continue;
      out.get(utcDay(Number(m.ts) * 1000))?.messages.push(m);
    }
    return out;
  }

  /** One day's top-level messages, join and leave notices left out. */
  private async dayMessages(client: ConnectorClient, channelId: string, day: string): Promise<{ messages: SlackApiMessage[]; capped: boolean } | { failure: PageResult }> {
    const history = await this.history(client, channelId, dayStartSec(day), dayStartSec(addDays(day, 1)));
    if (!history.ok) {
      if (history.channelUnavailable) return { failure: this.unavailable(channelId, history.channelUnavailable) };
      return { failure: { ok: false, response: history.response } };
    }
    return { messages: history.body.filter(m => !skippedMessage(m)), capped: history.capped === true };
  }

  /** The channel's info, once per run; a channel that cannot be synced is one held failure. */
  private async channel(client: ConnectorClient, channelId: string): Promise<SlackChannelInfo | { failure: PageResult }> {
    const known = this.infos.get(channelId);
    if (known) return known;
    if (this.user) return this.conversation(client, this.found.get(channelId)!);
    const res = await conversationInfo(client, channelId);
    if (!res.ok) {
      if (res.channelUnavailable) {
        // A channel turned private with the bot removed answers like one the bot was never in:
        // its stored days are treated as private, from the stored copy.
        if (NOT_READABLE.has(res.channelUnavailable)) this.privateChannels.add(channelId);
        return { failure: this.unavailable(channelId, res.channelUnavailable) };
      }
      return { failure: { ok: false, response: res.response } };
    }
    const info = res.body;
    if (info.isPrivate) this.privateChannels.add(channelId);
    if (info.isDirect) return { failure: this.unavailable(channelId, "direct_conversation") };
    if (info.isPrivate && !(this.account.services ?? []).includes(SLACK_PRIVATE_SERVICE)) {
      return { failure: this.unavailable(channelId, "private_channel_not_granted") };
    }
    if (!info.isMember) {
      this.privateChannels.add(channelId);
      return { failure: this.unavailable(channelId, "not_in_channel") };
    }
    this.infos.set(channelId, info);
    return info;
  }

  /** A conversation the person is in, as listed this run: a DM named after the other person, a group DM after the others. */
  private async conversation(client: ConnectorClient, c: SlackConversation): Promise<SlackChannelInfo | { failure: PageResult }> {
    let name = c.name;
    if (c.kind === "im") {
      const other = c.user === null ? null : await this.users(client, [c.user]);
      if (other !== null && !other.ok) return { failure: { ok: false, response: other.response } };
      name = (c.user === null ? null : other?.ok ? other.body.get(c.user)?.name : null) ?? c.user ?? "direct message";
    } else if (c.kind === "mpim") {
      // The account's label ends in the person's own handle: "<team> (@<handle>)".
      name = groupName(c.name, /\(@([^()]+)\)$/.exec(this.account.accountLabel ?? "")?.[1] ?? null);
    }
    const info: SlackChannelInfo = { id: c.id, name, isPrivate: c.isPrivate, isMember: true, isArchived: false, isDirect: c.isDirect };
    if (info.isPrivate) this.privateChannels.add(c.id);
    this.infos.set(c.id, info);
    return info;
  }

  private unavailable(channelId: string, code: string): PageResult {
    const message = {
      not_in_channel: "the bot is not in this channel; invite it there with /invite @<your app>",
      channel_not_found: "Slack does not find this channel; it was deleted, or it is private and the bot was not invited",
      private_channel_not_granted: "this channel is private; reconnect with private channels ticked to read it",
      direct_conversation: "direct messages are not synced",
    }[code] ?? code;
    // Held at once: nothing changes until the owner acts, and the other channels go on.
    return {
      ok: true,
      items: [{ externalId: channelAccessItemId(channelId), version: code, failure: { code: `slack_${code}`, message, holdNow: true } }],
      checkpoint: null,
      done: true,
    };
  }

  private async renderDay(client: ConnectorClient, info: SlackChannelInfo, day: string, messages: SlackApiMessage[], version: string, capped: boolean): Promise<SyncItem | { ok: false; response: ConnectorResponse }> {
    const replies = new Map<string, SlackApiMessage[]>();
    let truncated = capped;
    for (const m of messages) {
      if ((m.reply_count ?? 0) === 0 || m.subtype === "thread_broadcast") continue;
      const res = await threadReplies(client, info.id, m.ts);
      if (!res.ok) return { ok: false, response: res.response };
      if (res.capped) truncated = true;
      replies.set(m.ts, res.body);
    }
    const users = await this.users(client, userIds([...messages, ...[...replies.values()].flat()]));
    if (!users.ok) return { ok: false, response: users.response };
    const id = dayItemId(info.id, day);
    const self = this.user ? selfUserId(this.account) : null;
    // A person's group DMs and private channels are group conversations, as in Teams; a public channel is not judged for loops.
    const group = self !== null && info.isPrivate && this.found.get(info.id)?.kind !== "im";
    try {
      const chat = toChatDay(this.account.accountLabel ?? "", info, day, messages, replies, users.body, self);
      const page = renderChatDay(
        { service: "slack", accountLabel: this.account.accountLabel ?? "", member: this.account.memberId ?? null, refScope: refScope(this.account.config) },
        {
          ...chat,
          ...(group ? { direct: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        },
      );
      for (const loop of [page.loop, page.earlier?.loop]) {
        if (!group || loop?.kind !== "chat") continue;
        // One signal per message, in time order: which of the others' messages are to the person.
        const toPerson = addressedTo(self, messages, replies);
        const inOrder = [...chat.messages].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
        loop.messages.forEach((m, i) => { m.toMe = m.mine || toPerson.has(inOrder[i]!.id); });
      }
      return { ...syncItemFromPage(page, version, { enrich: true }), ...await this.messageLink(client, info.id, messages[0]?.ts) };
    } catch (e) {
      return { externalId: id, version, failure: { code: "render_failed", message: e instanceof Error ? e.message.slice(0, 200) : "render failed" } };
    }
  }

  /**
   * The link to the day's first message: the workspace's own address, asked
   * once a run, and the message's time without its dot, as chat.getPermalink
   * answers it. Without an answer the day keeps the link to its channel.
   */
  private async messageLink(client: ConnectorClient, channelId: string, ts: string | undefined): Promise<{ sourceUrl?: string }> {
    this.workspaceUrl ??= workspaceUrl(client);
    const base = await this.workspaceUrl;
    return base === null || ts === undefined ? {} : { sourceUrl: `${base}archives/${channelId}/p${ts.replace(".", "")}` };
  }

  private async users(client: ConnectorClient, ids: readonly string[]): Promise<SlackResult<Map<string, SlackUser>>> {
    const out = new Map<string, SlackUser>();
    const now = this.now();
    for (const id of ids) {
      const key = this.userKey(id);
      const hit = userCache.get(key);
      if (hit && now - hit.at < USER_CACHE_TTL_MS) {
        if (hit.user) out.set(id, hit.user);
        continue;
      }
      const res = await userInfo(client, id);
      if (!res.ok) return res;
      if (userCache.size >= USER_CACHE_MAX) userCache.delete(userCache.keys().next().value!);
      userCache.set(key, { user: res.body, at: now });
      if (res.body) out.set(id, res.body);
    }
    return { ok: true, body: out };
  }

  /** A person is named once per workspace for people's own accounts, which all see the same names. */
  private userKey(id: string): string {
    const team = this.user ? slackTeamOf(this.account) : null;
    return team === null ? `${this.account.id}:${id}` : `team:${team}:${id}`;
  }
}

export function slackTeamOf(account: Pick<SyncAccount, "config">): string | null {
  const pinned = account.config?.[PROVIDER_USER_ID];
  const team = typeof pinned === "string" ? pinned.split(":")[0]! : "";
  return /^[TE][A-Z0-9]{2,30}$/.test(team) ? team : null;
}

export function slackAdapter(account: SyncAccount, opts: AdapterOptions = {}): SyncAdapter {
  return new Adapter(account, opts.now ?? Date.now, opts.engine ?? null, opts.env ?? process.env);
}
