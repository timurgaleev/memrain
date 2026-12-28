/**
 * The gentle first sync of a connector stream, and the backpressure that
 * defers it while the database is busy.
 *
 * A stream starts backfilling when a run finds it without a cursor; it is
 * recorded on the account as `config.backfill_started` (stream → when) and
 * stays backfilling until a run first reaches the end of its listing (the
 * adapter's `done`), recorded as `config.backfill_done`. A stream that already
 * had a cursor and no record was synced before these records existed and
 * counts as past its first listing, unless its adapter reads the cursor as
 * still in the first listing (SyncAdapter.firstListing: a drive listing under
 * way). Only items taken by backfilling streams count toward the backfill
 * caps: a run takes at most MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN of them
 * (100), and none once the account took MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY
 * (2,000) that UTC day (`config.backfill_today`: day and count), so a new
 * drive of thousands of files fills the database over a day or two instead
 * of in an hour. The account's backfilling streams share those caps: each
 * takes an equal share of what is left of the run's, in turn, and the ones
 * that spent theirs go round again for what the others did not need, so a
 * large OneDrive never starves the SharePoint libraries beside it. A fetched
 * page is settled whole, so a share may be overshot by at most one page, and
 * the first streams of a run can spend its cap; so the turns rotate: a run
 * starts, in stream id order, after the last stream that took backfill items
 * in the one before (`config.backfill_last`), and every backfilling stream is
 * served within as many runs as there are of them. While any stream is
 * backfilling, the backfill cap of the run is kept out of the run's own cap:
 * streams past their first listing take at most the rest, so a busy one never
 * leaves the first listings nothing.
 * A stream past its first listing keeps the normal caps
 * (MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN and the account's daily item cap).
 *
 * Old items, whatever the lane that loads them (a first listing, a relisting,
 * a longer history), never take the whole of the account's daily item cap: a
 * part stays for new ones (LIVE_ITEM_SHARE). The old items of the day are
 * counted in `config.old_today`.
 *
 * Backpressure: the first time a run is about to take backfill items it
 * counts the jobs waiting to run (connector runs left out). Above
 * MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE (300) the run takes no backfill item
 * at all; its other streams, and the deletions already recorded, still go
 * through. A deferred stream's cursor does not move, so the next run picks
 * up exactly where this one would have started.
 */
import type { Engine } from "../engine/interface.ts";
import { CONNECTOR_SYNC_JOB_KIND } from "../jobs/kinds.ts";

export const BACKFILL_DONE_KEY = "backfill_done";
export const BACKFILL_STARTED_KEY = "backfill_started";
export const BACKFILL_TODAY_KEY = "backfill_today";
export const BACKFILL_LAST_KEY = "backfill_last";
/** The day's count of items that were work, whatever the stream: what the account's daily item cap is checked against. */
export const ITEMS_TODAY_KEY = "items_today";
/** The day's count of old items among ITEMS_TODAY_KEY's. */
export const OLD_TODAY_KEY = "old_today";
/**
 * The share of an account's daily caps (items and dollars) that old items leave
 * for new ones. A day's new items are few beside years of old ones, so a tenth
 * is enough, and it costs the loading of old items little.
 */
export const LIVE_ITEM_SHARE = 0.1;
export const DEFAULT_BACKFILL_ITEMS_PER_RUN = 100;
export const DEFAULT_BACKFILL_ITEMS_PER_DAY = 2000;
export const DEFAULT_BACKPRESSURE_QUEUE = 300;

export interface BackfillLimits {
  perRun: number;
  perDay: number;
  /** Waiting jobs above which a run defers its backfill. */
  queue: number;
}

/** Of a cap of items, the ones only new items may take; at least 1, unless the cap is 1 and old items would never load. */
export function liveItemsKept(cap: number): number {
  return cap > 1 ? Math.max(1, Math.round(cap * LIVE_ITEM_SHARE)) : 0;
}

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const n = Number((env[name] ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function backfillLimits(env: Record<string, string | undefined>): BackfillLimits {
  return {
    perRun: positiveInt(env, "MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN", DEFAULT_BACKFILL_ITEMS_PER_RUN),
    perDay: positiveInt(env, "MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY", DEFAULT_BACKFILL_ITEMS_PER_DAY),
    queue: positiveInt(env, "MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE", DEFAULT_BACKPRESSURE_QUEUE),
  };
}

/** The streams recorded under `key` (BACKFILL_DONE_KEY or BACKFILL_STARTED_KEY), with when. */
export function backfillStreams(config: Readonly<Record<string, unknown>> | undefined, key: string): Record<string, string> {
  const raw = config?.[key];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/**
 * Record `stream` under `key` (started or done) in the account's current row:
 * one key is set in place, so a marker another run wrote since this run's
 * account was loaded stays.
 */
export async function markBackfill(engine: Engine, accountId: string, key: string, stream: string, now: Date): Promise<void> {
  await engine.query(
    // scope: operator-only the one account this run syncs, by its id
    `UPDATE connector_accounts
        SET config = jsonb_set(
              CASE WHEN jsonb_typeof(config -> $2::text) = 'object' THEN config ELSE jsonb_set(config, ARRAY[$2::text], '{}'::jsonb) END,
              ARRAY[$2::text, $3::text], to_jsonb($4::text)),
            updated_at = NOW()
      WHERE id = $1`,
    [accountId, key, stream, now.toISOString()],
  );
}

/**
 * The backfilling streams in turn order: by stream id, starting at the first
 * id after `last` (the stream that took the last backfill items of the run
 * before) and wrapping round. By id, so a `last` that is gone since still
 * hands the turn to the next stream instead of the first. Before any stream
 * was served (no `last`), in the adapter's own order.
 */
export function backfillTurns(streams: readonly string[], last: unknown): string[] {
  if (typeof last !== "string") return [...streams];
  const ordered = [...streams].sort();
  const at = ordered.findIndex((s) => s > last);
  const start = at < 0 ? 0 : at;
  return [...ordered.slice(start), ...ordered.slice(0, start)];
}

/** Record the stream that took this run's last backfill items, in place, so the next run starts after it. */
export async function markBackfillLast(engine: Engine, accountId: string, stream: string): Promise<void> {
  await engine.query(
    // scope: operator-only the one account this run syncs, by its id
    `UPDATE connector_accounts SET config = jsonb_set(config, ARRAY['${BACKFILL_LAST_KEY}'], to_jsonb($2::text)), updated_at = NOW() WHERE id = $1`,
    [accountId, stream],
  );
}

/** Items counted under `key` (BACKFILL_TODAY_KEY, ITEMS_TODAY_KEY or OLD_TODAY_KEY) on the UTC day `day` (YYYY-MM-DD), read from the account's current row. */
export async function itemsTakenOn(engine: Engine, accountId: string, key: string, day: string): Promise<number> {
  const r = await engine.query<{ n: number | string | null }>(
    // scope: operator-only the one account this run syncs, by its id
    `SELECT CASE WHEN config -> $3::text ->> 'day' = $2 THEN (config -> $3::text ->> 'items')::int ELSE 0 END AS n
       FROM connector_accounts WHERE id = $1`,
    [accountId, day, key],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Add `items` to the account's count under `key` for `day`, starting it over
 * on a new day. A first listing that takes items is a change of the account
 * (`updated_at`, where the stall check starts its clock); other items are not.
 */
export async function addItemsTaken(engine: Engine, accountId: string, key: string, day: string, items: number): Promise<void> {
  if (items <= 0) return;
  await engine.query(
    // scope: operator-only the one account this run syncs, by its id
    `UPDATE connector_accounts
        SET config = jsonb_set(config, ARRAY[$4::text], jsonb_build_object('day', $2::text, 'items',
              (CASE WHEN config -> $4::text ->> 'day' = $2 THEN (config -> $4::text ->> 'items')::int ELSE 0 END) + $3::int)),
            updated_at = CASE WHEN $4::text = '${BACKFILL_TODAY_KEY}' THEN NOW() ELSE updated_at END
      WHERE id = $1`,
    [accountId, day, items, key],
  );
}

/** Jobs due and waiting for a worker, connector runs left out: one indexed count. */
export async function waitingJobs(engine: Engine): Promise<number> {
  const r = await engine.query<{ n: number | string }>(
    `SELECT COUNT(*)::int AS n FROM jobs WHERE status = 'pending' AND next_attempt_at <= NOW() AND kind <> $1`,
    [CONNECTOR_SYNC_JOB_KIND],
  );
  return Number(r.rows[0]?.n ?? 0);
}
