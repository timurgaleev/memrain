/**
 * Owner notifications (migration 160): pointers to problems the brain already
 * records elsewhere, so the owner hears about them without opening doctor.
 *
 * Nothing calls `notify()` from the code that finds a problem. Each problem
 * already lives in its own table — a connector account waiting for a
 * reconnect, a connector notice, an open spend-path pause, a daemon the
 * scheduler auto-paused, a write-gate hold awaiting review — and
 * `syncNotifications` reconciles the open notifications against them. That
 * keeps "one problem, one notification" true by construction: the dedupe key
 * is the problem's own identity (kind + ref), an open row exists exactly
 * while the problem does, and a relapse soon after it was resolved reopens the
 * same row instead of adding another.
 *
 * A notification holds no content: kind, ref, source and timestamps only. The
 * problem's own detail (an error message, a subject line, an address) stays
 * in its table, behind the admin session.
 *
 * Reads here cover every source: notifications are an operator surface (the
 * admin list, doctor and the operator's webhook).
 */
import type { Engine } from "../engine/interface.ts";
import { endingAccess } from "../connectors/account-status.ts";
import type { RowPosition } from "../page-list-cursor.ts";
import { healthKindsOff, healthProblems, type HealthOptions } from "./health.ts";
import { HEALTH_KINDS } from "./health-kinds.ts";

export const NOTIFICATION_KINDS = [
  "needs_reconnect",
  "deletions_held",
  "items_held",
  "spend_path_paused",
  "daemon_auto_paused",
  "write_gate_hold",
  "oauth_client_rejected",
  "provider_access_open",
  "email_bouncing",
  "access_ending",
  ...HEALTH_KINDS,
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export type DeliveryState = "pending" | "delivered" | "failed" | "cancelled";
export type ChannelType = "webhook" | "telegram" | "slack" | "teams" | "google_chat";

/** A problem as its own table records it. */
export interface Problem {
  kind: NotificationKind;
  /** The problem's identity within its kind: an account id, `daemon:source`, a spend path, a source id, a provider. */
  ref: string;
  /** The source the problem is about; brain-wide problems belong to `default`. */
  source_id: string;
  /** ISO time from which the problem, still open, is told once more (client_secret_ending). */
  remind_at?: string;
}

/** One channel's delivery of the notification's current incident. */
export interface DeliveryRow {
  channel_id: number;
  channel_type: ChannelType;
  event: "alert" | "recovery";
  state: DeliveryState;
  attempts: number;
  delivered_at: string | null;
  error: string | null;
}

export interface NotificationRow {
  id: number;
  source_id: string;
  kind: NotificationKind;
  ref: string;
  link: string;
  created_at: string;
  reopened_at: string | null;
  resolved_at: string | null;
  read_at: string | null;
  /** 1 for the first incident, one more each time the notification reopened. */
  generation: number;
  deliveries: DeliveryRow[];
}

export interface SyncResult {
  opened: number;
  reopened: number;
  resolved: number;
}

/** A problem back within this long of being resolved reopens its notification. */
export const REOPEN_WITHIN_MS = 3_600_000;
const DEFAULT_RETENTION_DAYS = 30;
const LOCK_KEY = "memrain:notifications";
const DEFAULT_LIST_LIMIT = 200;
// One more than a page of the admin list, which reads a row ahead to know whether another page follows.
const MAX_LIST_LIMIT = 501;

/** Where the admin SPA shows one notification. */
export function notificationLink(id: number): string {
  return `/admin#notifications/${id}`;
}

/** MEMRAIN_NOTIFICATIONS_RETENTION_DAYS, a positive integer (default 30). */
export function notificationRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MEMRAIN_NOTIFICATIONS_RETENTION_DAYS ?? "").trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  return n > 0 ? n : DEFAULT_RETENTION_DAYS;
}

/**
 * Every problem open right now. Read-only, so doctor can call it.
 *
 * A needs_reconnect problem is the account's own status or the sync engine's
 * open notice for it; both name the account, so they are one problem. An
 * OAuth app its provider refused is one problem for the provider, however
 * many accounts renew with it, and stays open until the hold ends. An active
 * account whose access runs out unnoticed (a Microsoft sign-in nothing uses, a
 * pasted key with an end date) is one until it is used, reconnected or
 * disconnected. The health kinds come from health.ts.
 */
export async function currentProblems(engine: Engine, opts: HealthOptions = {}): Promise<Problem[]> {
  // scope: operator-only notifications are the operator's view of every source's problems
  const r = await engine.query<Problem>(
    `SELECT 'needs_reconnect' AS kind, a.id::text AS ref, a.source_id
       FROM connector_accounts a
      WHERE a.status = 'needs_reconnect'
         OR EXISTS (SELECT 1 FROM connector_notices n
                     WHERE n.account_id = a.id AND n.kind = 'needs_reconnect' AND n.resolved_at IS NULL)
     UNION ALL
     SELECT CASE n.kind WHEN 'mass_delete_held' THEN 'deletions_held' ELSE 'items_held' END, a.id::text, a.source_id
       FROM connector_notices n JOIN connector_accounts a ON a.id = n.account_id
      WHERE n.resolved_at IS NULL AND n.kind IN ('mass_delete_held', 'items_held')
     UNION ALL
     SELECT 'spend_path_paused', p.path, 'default' FROM spend_path_pauses p WHERE p.resolved_at IS NULL
     UNION ALL
     SELECT 'daemon_auto_paused', c.daemon || ':' || c.source_id, COALESCE(s.id, 'default')
       FROM daemon_controls c LEFT JOIN sources s ON s.id = c.source_id
      WHERE c.paused AND c.paused_by = 'auto' AND (c.source_id = '*' OR s.id IS NOT NULL)
     UNION ALL
     SELECT 'write_gate_hold', h.source_id, h.source_id
       FROM write_gate_holds h WHERE h.decision IS NULL GROUP BY h.source_id
     UNION ALL
     SELECT 'oauth_client_rejected', c.provider, 'default' FROM connector_client_holds c
     UNION ALL
     SELECT 'provider_access_open',
            CASE r.reason WHEN 'app_switched' THEN 'app:' ELSE '' END || COALESCE(r.member_id, '-') || ':' || r.provider, 'default'
       FROM connector_revocations r WHERE r.state IN ('failed', 'manual') AND r.cleared_at IS NULL
      GROUP BY r.reason, r.member_id, r.provider
     UNION ALL
     SELECT 'email_bouncing', b.destination_id::text, 'default' FROM email_bounces b WHERE b.paused_at IS NOT NULL
     ORDER BY 1, 2`,
  );
  const recorded = r.rows.map(p => ({ kind: p.kind, ref: p.ref, source_id: p.source_id }));
  const ending = (await endingAccess(engine, (opts.now ?? new Date()).getTime()))
    .filter(a => a.status === "active").map(a => ({ kind: "access_ending" as const, ref: a.id, source_id: a.source_id }));
  return [...recorded, ...ending, ...await healthProblems(engine, opts)];
}

const key = (kind: string, ref: string) => `${kind}\u0000${ref}`;
const HEALTH = new Set<string>(HEALTH_KINDS);

export interface SyncOptions extends HealthOptions {
  /** The signed webhook is configured, so new incidents are queued for it. */
  webhook?: boolean;
  /** Telegram notifications are on (core/telegram/notify.ts). */
  telegram?: boolean;
  /** The connector key loads, so Slack and Teams channels can be opened and sent to. */
  chat?: boolean;
}

interface ChannelRow {
  id: number;
  type: ChannelType;
  kinds: "all" | "health";
  recovery: boolean;
  /** False until the first reconcile that sees the channel records what was already open. */
  baselined: boolean;
  /** Working right now, by what the caller says. */
  active: boolean;
}

async function readChannels(engine: Engine, opts: SyncOptions): Promise<ChannelRow[]> {
  const r = await engine.query<{ id: number | string; type: ChannelType; kinds: "all" | "health"; recovery: boolean; baselined: boolean }>(
    `SELECT id, type, kinds, recovery, baselined_at IS NOT NULL AS baselined FROM notification_channels ORDER BY id`,
  );
  return r.rows.map(c => ({
    ...c,
    id: Number(c.id),
    active: c.type === "webhook" ? opts.webhook === true : c.type === "telegram" ? opts.telegram === true : opts.chat === true,
  }));
}

/** Set once the health checks have run on this brain; until then what they find is baseline. */
export const HEALTH_BASELINE_KEY = "notifications.health_baselined_at";
/** Health kinds added after the first ones: each is baseline on its own first run, so an upgrade pages for nothing already wrong. */
export const KIND_BASELINE_KEYS: Readonly<Partial<Record<string, string>>> = {
  source_unread: "notifications.source_unread_baselined_at",
  folder_stopped: "notifications.folder_stopped_baselined_at",
};
const baselineKey = (kind: string) => KIND_BASELINE_KEYS[kind] ?? HEALTH_BASELINE_KEY;

/**
 * Record open notifications as baseline for `channels`: a cancelled alert
 * with error `baseline` for the current incident, never sent and never
 * followed by a recovery message. `kinds` narrows it to those kinds.
 */
async function recordBaseline(tx: Engine, channels: readonly ChannelRow[], now: string, kinds?: ReadonlySet<string>): Promise<void> {
  if (channels.length === 0) return;
  // scope: operator-only the owner's channels cover every source's notifications
  const open = (await tx.query<{ id: number | string; kind: string }>(
    `SELECT id, kind FROM notifications WHERE resolved_at IS NULL`,
  )).rows.filter(n => kinds === undefined || kinds.has(n.kind));
  for (const c of channels) {
    const carried = open.filter(n => channelCarries(c, n.kind)).map(n => Number(n.id));
    if (carried.length === 0) continue;
    await tx.query(
      // scope: operator-only baseline rows for the owner's channel, keyed by the notification ids read above
      `INSERT INTO notification_deliveries (notification_id, channel_id, generation, event, state, error, created_at)
       SELECT n.id, $2, n.generation, 'alert', 'cancelled', 'baseline', $3
         FROM unnest($1::bigint[]) AS b(id) JOIN notifications n ON n.id = b.id
       ON CONFLICT DO NOTHING`,
      [carried, c.id, now],
    );
  }
}

/**
 * Whether a channel carries a kind. A lost Telegram webhook never goes to
 * Telegram: the owner has to hear about it somewhere else.
 */
export function channelCarries(channel: { type: ChannelType; kinds: "all" | "health" }, kind: string): boolean {
  if (channel.type === "telegram" && kind === "telegram_webhook_lost") return false;
  return channel.kinds === "all" || HEALTH.has(kind);
}

/** Tell an open problem again, unless its current incident already began at or after `remindAt`. */
async function remindOnce(tx: Engine, p: Problem, remindAt: string, now: string, channelIds: readonly number[]): Promise<boolean> {
  // scope: operator-only the reconciler's own bookkeeping on the open notification of this problem
  const r = await tx.query<{ id: number | string; generation: number | string }>(
    `UPDATE notifications SET reopened_at = $3, read_at = NULL, generation = generation + 1
      WHERE kind = $1 AND ref = $2 AND resolved_at IS NULL AND COALESCE(reopened_at, created_at) < $4
      RETURNING id, generation`,
    [p.kind, p.ref, now, remindAt],
  );
  const row = r.rows[0];
  if (!row) return false;
  await tx.query(
    `UPDATE notification_deliveries SET state = 'cancelled', next_at = NULL, lease_until = NULL WHERE notification_id = $1 AND state = 'pending'`,
    [Number(row.id)],
  );
  await queueAlert(tx, Number(row.id), Number(row.generation), channelIds, now);
  return true;
}

async function queueAlert(tx: Engine, id: number, generation: number, channelIds: readonly number[], now: string): Promise<void> {
  if (channelIds.length === 0) return;
  await tx.query(
    `INSERT INTO notification_deliveries (notification_id, channel_id, generation, event, state, next_at, created_at)
     SELECT $1, c.id, $2, 'alert', 'pending', $4, $4 FROM unnest($3::bigint[]) AS c(id)
     ON CONFLICT DO NOTHING`,
    [id, generation, [...channelIds], now],
  );
}

/**
 * Reconcile open notifications with the problems open right now, and queue
 * each channel's delivery. One sync at a time per database (a
 * transaction-scoped advisory lock), so two syncs never resolve and reopen
 * each other's rows.
 *
 * Deliveries are per notification, channel and incident (`generation`):
 *   - a new notification queues an alert on every working channel that carries its kind;
 *   - a resolved one cancels what is still pending and, on channels with `recovery`
 *     on, queues a recovery message, but only where that incident's alert was
 *     delivered (and not when its kind was switched off);
 *   - a relapse is a new incident. A channel that got the last alert and no
 *     recovery is not told twice; one that heard it was fixed, or never heard,
 *     gets a new alert;
 *   - a problem with a `remind_at` that is still open then is told once more, as a
 *     new incident of the same notification: unread again, no recovery message.
 * A channel added later gets incidents from then on; a removed one takes its
 * deliveries with it; a narrowed filter cancels what it no longer carries.
 */
export async function syncNotifications(engine: Engine, opts: SyncOptions = {}): Promise<SyncResult> {
  const now = (opts.now ?? new Date()).toISOString();
  const reopenAfter = new Date(Date.parse(now) - REOPEN_WITHIN_MS).toISOString();
  const kindsOff = healthKindsOff(opts.env ?? process.env);
  return engine.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK_KEY]);
    const problems = await currentProblems(tx, { ...opts, now: new Date(now) });
    const all = await readChannels(tx, opts);
    // Turning alerts on must not page for everything already wrong. A channel's first reconcile (a new Slack or
    // Teams channel) sends it nothing, and the health checks' first run on this brain sends nothing for what they
    // find: both are recorded as baseline below and stay on the admin page.
    const channels = all.filter(c => c.active && c.baselined);
    const keys = [...new Set(HEALTH_KINDS.map(baselineKey))];
    const done = new Set((await tx.query<{ key: string }>(`SELECT key FROM config WHERE key = ANY($1::text[])`, [keys])).rows.map(r => r.key));
    const firstRun = new Set<string>(HEALTH_KINDS.filter(k => !done.has(baselineKey(k))));
    const wanted = new Map(problems.map(p => [key(p.kind, p.ref), p]));
    // scope: operator-only reconciling covers every source's notifications
    const openRows = (await tx.query<{ id: number | string; kind: string; ref: string }>(
      `SELECT id, kind, ref FROM notifications WHERE resolved_at IS NULL`,
    )).rows;
    const result: SyncResult = { opened: 0, reopened: 0, resolved: 0 };

    const gone = openRows.filter(r => !wanted.has(key(r.kind, r.ref))).map(r => Number(r.id));
    if (gone.length > 0) {
      const resolved = await tx.query<{ id: number | string; kind: string; generation: number | string }>(
        `UPDATE notifications SET resolved_at = $2
          WHERE id = ANY($1::bigint[]) AND resolved_at IS NULL
          RETURNING id, kind, generation`,
        [gone, now],
      );
      result.resolved = resolved.rows.length;
      await tx.query(
        `UPDATE notification_deliveries SET state = 'cancelled', next_at = NULL, lease_until = NULL
          WHERE notification_id = ANY($1::bigint[]) AND state = 'pending'`,
        [gone],
      );
      for (const n of resolved.rows) {
        if (kindsOff.has(n.kind)) continue;
        const to = channels.filter(c => c.recovery && channelCarries(c, n.kind)).map(c => c.id);
        if (to.length === 0) continue;
        await tx.query(
          `INSERT INTO notification_deliveries (notification_id, channel_id, generation, event, state, next_at, created_at)
           SELECT notification_id, channel_id, generation, 'recovery', 'pending', $4, $4
             FROM notification_deliveries
            WHERE notification_id = $1 AND generation = $2 AND event = 'alert' AND state = 'delivered'
              AND channel_id = ANY($3::bigint[])
           ON CONFLICT DO NOTHING`,
          [Number(n.id), Number(n.generation), to, now],
        );
      }
    }

    const already = new Set(openRows.map(r => key(r.kind, r.ref)));
    for (const p of problems) {
      const to = firstRun.has(p.kind) ? [] : channels.filter(c => channelCarries(c, p.kind));
      if (already.has(key(p.kind, p.ref))) {
        if (p.remind_at !== undefined && p.remind_at <= now && await remindOnce(tx, p, p.remind_at, now, to.map(c => c.id))) result.reopened++;
        continue;
      }
      // scope: operator-only reopening is the reconciler's own bookkeeping; the row must belong to the problem's source
      const reopened = await tx.query<{ id: number | string; generation: number | string }>(
        `UPDATE notifications
            SET resolved_at = NULL, reopened_at = $4, read_at = NULL, generation = generation + 1
          WHERE id = (SELECT id FROM notifications
                       WHERE kind = $1 AND ref = $2 AND source_id = $5 AND resolved_at IS NOT NULL AND resolved_at > $3
                       ORDER BY resolved_at DESC, id DESC LIMIT 1)
          RETURNING id, generation`,
        [p.kind, p.ref, reopenAfter, now, p.source_id],
      );
      const back = reopened.rows[0];
      if (back) {
        const id = Number(back.id);
        const generation = Number(back.generation);
        // The problem is back, so a recovery message not sent yet is no longer true.
        await tx.query(
          `UPDATE notification_deliveries SET state = 'cancelled', next_at = NULL, lease_until = NULL
            WHERE notification_id = $1 AND generation = $2 AND event = 'recovery' AND state = 'pending'`,
          [id, generation - 1],
        );
        if (to.length > 0) {
          // Told of the last incident and never told it was fixed: the owner still knows, so the
          // alert counts as delivered again. Anyone else hears about it now.
          await tx.query(
            `INSERT INTO notification_deliveries (notification_id, channel_id, generation, event, state, next_at, delivered_at, created_at)
             SELECT $1, c.id, $2, 'alert',
                    CASE WHEN a.state = 'delivered' AND r.state IS DISTINCT FROM 'delivered' THEN 'delivered' ELSE 'pending' END,
                    CASE WHEN a.state = 'delivered' AND r.state IS DISTINCT FROM 'delivered' THEN NULL ELSE $4::timestamptz END,
                    CASE WHEN a.state = 'delivered' AND r.state IS DISTINCT FROM 'delivered' THEN a.delivered_at END,
                    $4
               FROM unnest($3::bigint[]) AS c(id)
               LEFT JOIN notification_deliveries a
                 ON a.notification_id = $1 AND a.channel_id = c.id AND a.generation = $2 - 1 AND a.event = 'alert'
               LEFT JOIN notification_deliveries r
                 ON r.notification_id = $1 AND r.channel_id = c.id AND r.generation = $2 - 1 AND r.event = 'recovery'
             ON CONFLICT DO NOTHING`,
            [id, generation, to.map(c => c.id), now],
          );
        }
        result.reopened++;
        continue;
      }
      const inserted = await tx.query<{ id: number | string }>(
        `INSERT INTO notifications (source_id, kind, ref, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (kind, ref) WHERE resolved_at IS NULL DO NOTHING
         RETURNING id`,
        [p.source_id, p.kind, p.ref, now],
      );
      const fresh = inserted.rows[0];
      if (!fresh) continue;
      result.opened++;
      await queueAlert(tx, Number(fresh.id), 1, to.map(c => c.id), now);
    }
    const fresh = all.filter(c => !c.baselined);
    await recordBaseline(tx, fresh, now);
    for (const c of fresh) {
      await tx.query(`UPDATE notification_channels SET baselined_at = $2 WHERE id = $1 AND baselined_at IS NULL`, [c.id, now]);
    }
    if (firstRun.size > 0) {
      await recordBaseline(tx, all.filter(c => c.baselined), now, firstRun);
      for (const k of keys.filter(k => !done.has(k))) {
        await tx.query(`INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [k, now]);
      }
    }
    return result;
  });
}

interface RawRow extends Omit<NotificationRow, "id" | "link" | "generation" | "deliveries"> {
  id: number | string;
  generation: number | string;
}

const ROW_COLS = `id, source_id, kind, ref, created_at::text AS created_at, reopened_at::text AS reopened_at,
  resolved_at::text AS resolved_at, read_at::text AS read_at, generation`;

export interface ListOptions {
  includeResolved?: boolean;
  limit?: number;
  /** Only those after this one in the list's order: the page after it. */
  after?: RowPosition;
}

/** How many `listNotifications` has over all its pages. */
export async function countNotifications(engine: Engine, includeResolved: boolean): Promise<number> {
  // scope: operator-only the admin list counts every source's notifications
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications WHERE $1::boolean OR resolved_at IS NULL`, [includeResolved]);
  return Number(r.rows[0]?.n ?? 0);
}

/** Newest first; open ones only unless `includeResolved`. Each carries its current incident's deliveries. */
export async function listNotifications(engine: Engine, opts: ListOptions = {}): Promise<NotificationRow[]> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
  // scope: operator-only the admin list shows every source's notifications
  const r = await engine.query<RawRow>(
    `SELECT ${ROW_COLS} FROM notifications
      WHERE ($1::boolean OR resolved_at IS NULL)
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::bigint))
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [opts.includeResolved === true, limit, opts.after?.at ?? null, opts.after?.id ?? null],
  );
  const ids = r.rows.map(row => Number(row.id));
  const byId = new Map<number, DeliveryRow[]>();
  if (ids.length > 0) {
    const d = await engine.query<{
      notification_id: number | string; channel_id: number | string; channel_type: ChannelType; event: "alert" | "recovery";
      state: DeliveryState; attempts: number | string; delivered_at: string | null; error: string | null;
    }>(
      // scope: operator-only the admin list shows each listed notification's deliveries, from every source
      `SELECT d.notification_id, d.channel_id, c.type AS channel_type, d.event, d.state, d.attempts,
              d.delivered_at::text AS delivered_at, d.error
         FROM notification_deliveries d
         JOIN notifications n ON n.id = d.notification_id AND n.generation = d.generation
         JOIN notification_channels c ON c.id = d.channel_id
        WHERE d.notification_id = ANY($1::bigint[])
        ORDER BY d.channel_id, d.event`,
      [ids],
    );
    for (const row of d.rows) {
      const list = byId.get(Number(row.notification_id)) ?? [];
      list.push({
        channel_id: Number(row.channel_id), channel_type: row.channel_type, event: row.event, state: row.state,
        attempts: Number(row.attempts), delivered_at: row.delivered_at, error: row.error,
      });
      byId.set(Number(row.notification_id), list);
    }
  }
  return r.rows.map((row) => {
    const id = Number(row.id);
    return { ...row, id, link: notificationLink(id), generation: Number(row.generation), deliveries: byId.get(id) ?? [] };
  });
}

export interface NotificationSummary {
  open: number;
  unread: number;
  by_kind: Partial<Record<NotificationKind, number>>;
}

/** Counts for the admin badge: open notifications, unread ones, and open ones by kind. */
export async function notificationSummary(engine: Engine): Promise<NotificationSummary> {
  // scope: operator-only the admin badge counts every source's open notifications
  const r = await engine.query<{ kind: NotificationKind; open: number | string; unread: number | string }>(
    `SELECT kind, count(*)::int AS open, count(*) FILTER (WHERE read_at IS NULL)::int AS unread
       FROM notifications WHERE resolved_at IS NULL GROUP BY kind ORDER BY kind`,
  );
  const summary: NotificationSummary = { open: 0, unread: 0, by_kind: {} };
  for (const row of r.rows) {
    summary.open += Number(row.open);
    summary.unread += Number(row.unread);
    summary.by_kind[row.kind] = Number(row.open);
  }
  return summary;
}

/** Mark notifications read; `"all"` marks every unread one. Returns how many changed. */
export async function markNotificationsRead(engine: Engine, ids: readonly number[] | "all", now: Date = new Date()): Promise<number> {
  if (ids !== "all" && ids.length === 0) return 0;
  const r = ids === "all"
    ? await engine.query(`UPDATE notifications SET read_at = $1 WHERE read_at IS NULL RETURNING id`, [now.toISOString()])
    : await engine.query(
        `UPDATE notifications SET read_at = $2 WHERE id = ANY($1::bigint[]) AND read_at IS NULL RETURNING id`,
        [[...ids], now.toISOString()],
      );
  return r.rows.length;
}

/** Delete notifications resolved more than `retentionDays` ago, with their deliveries. Open ones always stay. */
export async function purgeResolvedNotifications(engine: Engine, now: Date, retentionDays: number): Promise<number> {
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const r = await engine.query(
    `DELETE FROM notifications WHERE resolved_at IS NOT NULL AND resolved_at < $1 RETURNING id`,
    [cutoff],
  );
  return r.rows.length;
}
