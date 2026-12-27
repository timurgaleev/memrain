/**
 * How much mail a longer Gmail history would load, read live from Gmail
 * before anything changes. The admin's Mail history choice counts the
 * conversations with one listing (`countOlderMail`); `connectors gmail-widen`
 * lists month by month and hashes what it saw (`previewGmailWiden`).
 */
import { createHash } from "node:crypto";
import { costUsd } from "../../budget.ts";
import { DEFAULT_MODEL_ID } from "../../embedding.ts";
import type { Engine } from "../../engine/interface.ts";
import type { ConnectorAccount } from "../accounts.ts";
import type { ConnectorClient } from "../client.ts";
import { accountRef, refScope } from "../model.ts";
import { accountMailDays, oldestLiveMail, retentionDays } from "../retention.ts";
import { readCursor, writeCursor } from "../sync-store.ts";
import { GMAIL_HISTORY_DAYS, GMAIL_LIST_EXCLUSIONS, GMAIL_STREAM, gmailHistoryDays, gmailWindowLow, parseGmailCursor, type GmailCursor } from "./gmail.ts";

const DAY_MS = 86_400_000;
/** Listing pages read at most; past this the preview is incomplete and cannot be applied. */
export const MAX_LIST_PAGES = 200;
const LIST_PAGE_SIZE = 500;
/** Gmail quota units: a `messages.list` page, and a full thread read as the adapter paces for it (gmail.ts). */
const LIST_UNITS = 5;
const THREAD_READ_UNITS = 120;
/** A pessimistic thread page size for embedding, in tokens (see the backfill cost test). */
const EMBED_TOKENS_PER_THREAD = 3_000;
const MONTH_SLUG = /\/(\d{4}-\d{2})\//;

export interface GmailWidenPreview {
  account_id: string;
  days: number;
  current_days: number;
  /**
   * `none` before the first sync (it reads the whole window), `no_floor` for
   * a cursor written before the floor was kept (nothing can widen from it),
   * `ok` otherwise.
   */
  cursor_state: "none" | "no_floor" | "ok";
  /** The oldest mail the account's listings have covered, or null when the cursor keeps none. */
  covered_low: string | null;
  new_low: string;
  threads_in_range: number;
  already_stored_spanning: number;
  would_add: number;
  would_move_in_backfill: number;
  list_pages: number;
  quota_units: number;
  est_embed_usd: number;
  truncated: boolean;
  plan_hash: string;
}

function embedUsd(threads: number): number {
  return Number(costUsd(DEFAULT_MODEL_ID, { inputTokens: threads * EMBED_TOKENS_PER_THREAD, outputTokens: 0 }).toFixed(6));
}

/** UTC month starts splitting [low, high) so each thread's oldest month in the gap is known. */
function monthChunks(low: number, high: number): Array<{ from: number; to: number; month: string }> {
  const out: Array<{ from: number; to: number; month: string }> = [];
  let from = low;
  while (from < high) {
    const d = new Date(from);
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
    const to = Math.min(next, high);
    out.push({ from, to, month: d.toISOString().slice(0, 7) });
    from = to;
  }
  return out;
}

/** Follows a listing that can take minutes: what it counted so far, and a way to stop it between pages. */
export interface ListingWatch {
  signal?: AbortSignal;
  onPage?: (threads: number) => void;
}

/** The thread ids with mail in `chunks` (oldest first), each with the first chunk's month it has mail in. */
async function listGap(
  client: ConnectorClient,
  chunks: ReadonlyArray<{ from: number; to: number; month: string }>,
  watch: ListingWatch = {},
): Promise<{ threads: Map<string, string>; pages: number; truncated: boolean }> {
  const threads = new Map<string, string>();
  let pages = 0;
  // Oldest month first, so the first month a thread is seen in is its oldest.
  for (const chunk of chunks) {
    let token: string | null = null;
    do {
      watch.signal?.throwIfAborted();
      if (pages >= MAX_LIST_PAGES) return { threads, pages, truncated: true };
      const q = new URLSearchParams({
        maxResults: String(LIST_PAGE_SIZE),
        q: `after:${Math.floor(chunk.from / 1000)} before:${Math.ceil(chunk.to / 1000)} ${GMAIL_LIST_EXCLUSIONS}`,
      });
      if (token !== null) q.set("pageToken", token);
      const res = await client.get(`/gmail/v1/users/me/messages?${q.toString()}`);
      pages++;
      if (res.class !== "ok") throw new Error(`Gmail refused the listing (${res.error ?? res.class})`);
      const body = res.body as { messages?: unknown; nextPageToken?: unknown } | null;
      if (body === null || typeof body !== "object" || (body.messages !== undefined && !Array.isArray(body.messages))) {
        throw new Error("Gmail answered the listing with an unexpected response");
      }
      for (const m of (body.messages ?? []) as unknown[]) {
        const tid = m !== null && typeof m === "object" ? (m as { threadId?: unknown }).threadId : undefined;
        if (typeof tid === "string" && tid !== "" && !threads.has(tid)) threads.set(tid, chunk.month);
      }
      watch.onPage?.(threads.size);
      token = typeof body.nextPageToken === "string" && body.nextPageToken !== "" ? body.nextPageToken : null;
    } while (token !== null);
  }
  return { threads, pages, truncated: false };
}

/**
 * What widening `account` to `days` would backfill, read live from Gmail and
 * the stored items. Writes nothing to the brain; the token source may renew a
 * stale access token in the vault, as any sync does.
 */
export async function previewGmailWiden(
  engine: Engine,
  client: ConnectorClient,
  account: ConnectorAccount,
  days: number,
  opts: { env: NodeJS.ProcessEnv; now: number },
): Promise<GmailWidenPreview> {
  const cursor = parseGmailCursor(await readCursor(engine, account.id, GMAIL_STREAM));
  const covered = cursor === null ? null : cursor.coveredLowMs ?? cursor.floorMs;
  const newLow = gmailWindowLow(account.config, opts.env, opts.now, days);
  // The adapter opens a backfill only when the window reaches more than a day below what is covered.
  const gap = covered !== null && newLow < covered - DAY_MS;
  const listed = gap ? await listGap(client, monthChunks(newLow, covered)) : { threads: new Map<string, string>(), pages: 0, truncated: false };

  const ids = [...listed.threads.keys()];
  const stored = ids.length === 0
    ? []
    // scope: operator-only an operator CLI over one account's own items
    : (await engine.query<{ external_id: string; page_slug: string | null }>(
      `SELECT external_id, page_slug FROM connector_items WHERE account_id = $1 AND external_id = ANY($2::text[])`,
      [account.id, ids],
    )).rows;
  const moves = stored.filter(r => {
    const month = r.page_slug === null ? null : MONTH_SLUG.exec(r.page_slug)?.[1];
    return month !== null && month !== undefined && month !== listed.threads.get(r.external_id);
  }).length;
  const wouldAdd = ids.length - stored.length;
  // Everything the counts come from, not only the counts: a gap that changed under the same counts is stale.
  const byId = (a: [string, string | null], b: [string, string | null]) => a[0].localeCompare(b[0]);
  const planHash = createHash("sha256")
    .update(JSON.stringify({
      v: 1, account: account.id, days, covered_low_ms: covered, would_add: wouldAdd,
      threads: [...listed.threads.entries()].sort(byId),
      stored: stored.map((r): [string, string | null] => [r.external_id, r.page_slug]).sort(byId),
    }))
    .digest("hex");
  return {
    account_id: account.id,
    days,
    current_days: gmailHistoryDays(account.config),
    cursor_state: cursor === null ? "none" : covered === null ? "no_floor" : "ok",
    covered_low: covered === null ? null : new Date(covered).toISOString(),
    new_low: new Date(newLow).toISOString(),
    threads_in_range: ids.length,
    already_stored_spanning: stored.length,
    would_add: wouldAdd,
    would_move_in_backfill: moves,
    list_pages: listed.pages,
    quota_units: listed.pages * LIST_UNITS + ids.length * THREAD_READ_UNITS,
    est_embed_usd: embedUsd(ids.length),
    truncated: listed.truncated,
    plan_hash: planHash,
  };
}

/** The mail histories the admin offers, in days. */
export const MAIL_HISTORY_CHOICES: readonly number[] = [90, 365, 1095, 3650];

export interface MailHistoryState {
  /** The account's mail history in days. */
  days: number;
  /** Days this account's mail is kept after its last message; null keeps it. */
  keep_days: number | null;
  /** The oldest day the listings have reached; null before the first sync. */
  reached: string | null;
  /** Older mail inside the chosen history is still to be loaded. */
  loading: boolean;
  /** The cursor keeps no floor, so nothing older can be added (`no_floor` above). */
  fixed: boolean;
}

interface At { env: NodeJS.ProcessEnv; now: number }

/**
 * Where mail is loaded back to (ms): what the listings covered, less what was
 * deleted by age since. The cursor's bound only ever moves down, so mail that
 * aged out below it would otherwise count as loaded for good. Null when the
 * cursor keeps no floor.
 */
async function loadedFrom(engine: Engine, account: ConnectorAccount, cursor: GmailCursor, { env, now }: At): Promise<number | null> {
  const covered = cursor.backfill?.resumeFloorMs ?? cursor.coveredLowMs ?? cursor.floorMs;
  if (covered === null) return null;
  const keep = retentionDays("mail", accountMailDays(account.config), env);
  const kept = keep === null ? covered : Math.max(covered, now - keep * DAY_MS);
  // While the window is still being listed, the oldest page says how far that got, not what was deleted.
  if (cursor.walk !== null) return kept;
  // The keep time may have been shorter before: nothing older than the oldest page left is loaded.
  const oldest = await oldestLiveMail(engine, { sourceId: account.source_id, accountRef: accountRef(account.account_label, account.provider, refScope(account.config)) });
  // Whole seconds, as Gmail searches: that page's own last message is not listed again.
  return Math.max(kept, Math.floor(Math.min(oldest ?? now, now) / 1000) * 1000);
}

export async function mailHistoryState(engine: Engine, account: ConnectorAccount, at: At): Promise<MailHistoryState> {
  const cursor = parseGmailCursor(await readCursor(engine, account.id, GMAIL_STREAM));
  const covered = cursor === null ? null : cursor.coveredLowMs ?? cursor.floorMs;
  const reached = cursor === null ? null
    : cursor.walk !== null ? Math.min(cursor.walk.resumeFloorMs, at.now)
    : await loadedFrom(engine, account, cursor, at);
  return {
    days: gmailHistoryDays(account.config),
    keep_days: retentionDays("mail", accountMailDays(account.config), at.env),
    reached: reached === null ? null : new Date(reached).toISOString(),
    loading: cursor !== null && (cursor.walk !== null || cursor.backfill !== null
      || (covered !== null && account.config[GMAIL_HISTORY_DAYS] !== undefined && gmailWindowLow(account.config, at.env, at.now) < covered - DAY_MS)),
    fixed: cursor !== null && covered === null,
  };
}

/**
 * Before a longer history is saved: the cursor's covered bound moves up to
 * where mail is really loaded, so the backfill also lists what was deleted by
 * age. Call it with the account's row locked and its old settings.
 */
export async function reopenDeletedMail(tx: Engine, account: ConnectorAccount, at: At): Promise<void> {
  const cursor = parseGmailCursor(await readCursor(tx, account.id, GMAIL_STREAM));
  if (cursor === null) return;
  const from = await loadedFrom(tx, account, cursor, at);
  const b = cursor.backfill;
  if (from === null || from <= (b?.resumeFloorMs ?? cursor.coveredLowMs ?? cursor.floorMs ?? from)) return;
  await writeCursor(tx, account.id, GMAIL_STREAM, JSON.stringify(b === null
    ? { ...cursor, coveredLowMs: from }
    : { ...cursor, backfill: { ...b, queryFloorMs: from, resumeFloorMs: from, pageToken: null } }), new Date(at.now));
}

export interface OlderMailCount {
  /** Conversations with mail in the added history. */
  threads: number;
  /** Of those, the ones not loaded now: at most what is added. */
  new_threads: number;
  est_embed_usd: number;
  /** The listing stopped at MAX_LIST_PAGES: there is more mail than was counted. */
  truncated: boolean;
}

/** Counts the mail a history of `days` adds to what is loaded now. Reads ids only. */
export async function countOlderMail(
  engine: Engine, client: ConnectorClient, account: ConnectorAccount, days: number, at: At, watch: ListingWatch = {},
): Promise<OlderMailCount> {
  const cursor = parseGmailCursor(await readCursor(engine, account.id, GMAIL_STREAM));
  // Before the first sync everything in the history is still to be read.
  const high = (cursor === null ? null : await loadedFrom(engine, account, cursor, at)) ?? at.now;
  const low = at.now - days * DAY_MS;
  const listed = low < high ? await listGap(client, [{ from: low, to: high, month: "" }], watch) : { threads: new Map<string, string>(), truncated: false };
  const ids = [...listed.threads.keys()];
  // An item outlives a page deleted by age, so only one whose page is live is loaded.
  const stored = ids.length === 0 ? 0 : Number((await engine.query<{ n: number }>(
    // scope: operator-only a count of one account's own items
    `SELECT count(*)::int AS n FROM connector_items i
       JOIN pages p ON p.slug = i.page_slug AND p.source_id = $3 AND p.deleted_at IS NULL
      WHERE i.account_id = $1 AND i.external_id = ANY($2::text[])`,
    [account.id, ids, account.source_id],
  )).rows[0]!.n);
  return { threads: ids.length, new_threads: ids.length - stored, est_embed_usd: embedUsd(ids.length), truncated: listed.truncated };
}
