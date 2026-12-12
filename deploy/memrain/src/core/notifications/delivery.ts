/**
 * The outbox drain every channel shares (notification_deliveries, migration
 * 207): lease what is due on one channel, send it one at a time, and record
 * the outcome. Channels never share a row, so one channel failing never holds
 * up or marks another.
 *
 * A failed send is retried after WEBHOOK_BACKOFF_MS and marked `failed`
 * after WEBHOOK_MAX_ATTEMPTS attempts. Delivery is at least once: a crash
 * between the send and the bookkeeping sends the same event again.
 */
import type { Engine } from "../engine/interface.ts";
import type { ChannelType, NotificationKind } from "./store.ts";

/** Wait after attempt n (1-based) before attempt n + 1. */
export const WEBHOOK_BACKOFF_MS: readonly number[] = [5, 15, 60, 240].map(m => m * 60_000);
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_BACKOFF_MS.length + 1;

export interface DeliveryResult {
  delivered: number;
  retried: number;
  failed: number;
}

export interface Due {
  notification_id: number;
  channel_id: number;
  generation: number;
  event: "alert" | "recovery";
  attempts: number;
  kind: NotificationKind;
  ref: string;
  source_id: string;
  created_at: string;
  resolved_at: string | null;
}

/** Null on success; otherwise a short error code (`^[a-z0-9_]{1,40}$`), or `refuse` to cancel without sending. */
export type SendOutcome = null | string | { refuse: string };

export interface DrainOptions {
  now: Date;
  batch: number;
  /** How long a lease holds: the whole batch's worst case, with room to spare. */
  leaseMs: number;
  /** Wall-clock ms after which no further send starts; what is left is handed back for the next run. */
  deadline?: number;
}

const SAFE_CODE = /^[a-z0-9_]{1,40}$/;

/** The channel row of a built-in type (`webhook`, `telegram`), or null. */
export async function builtinChannelId(engine: Engine, type: Extract<ChannelType, "webhook" | "telegram">): Promise<number | null> {
  const r = await engine.query<{ id: number | string }>(`SELECT id FROM notification_channels WHERE type = $1`, [type]);
  return r.rows[0] ? Number(r.rows[0].id) : null;
}

export async function drainChannel(
  engine: Engine,
  channelId: number,
  send: (due: Due) => Promise<SendOutcome>,
  opts: DrainOptions,
): Promise<DeliveryResult> {
  const now = opts.now.toISOString();
  const leaseUntil = new Date(opts.now.getTime() + opts.leaseMs).toISOString();
  // scope: operator-only the owner's channels carry every source's notifications
  const claimed = (await engine.query<{ notification_id: number | string; generation: number | string; event: "alert" | "recovery"; attempts: number | string }>(
    `UPDATE notification_deliveries SET lease_until = $3
      WHERE (notification_id, channel_id, generation, event) IN (
              SELECT notification_id, channel_id, generation, event FROM notification_deliveries
               WHERE channel_id = $1 AND state = 'pending' AND next_at <= $2
                 AND (lease_until IS NULL OR lease_until < $2)
               ORDER BY next_at, notification_id LIMIT $4
               FOR UPDATE SKIP LOCKED)
      RETURNING notification_id, generation, event, attempts`,
    [channelId, now, leaseUntil, opts.batch],
  )).rows;
  const result: DeliveryResult = { delivered: 0, retried: 0, failed: 0 };
  for (const [i, row] of claimed.entries()) {
    const pk = [Number(row.notification_id), channelId, Number(row.generation), row.event] as const;
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) {
      // Out of time: release the rest at once instead of leaving them leased until the lease runs out.
      for (const rest of claimed.slice(i)) {
        await engine.query(
          `UPDATE notification_deliveries SET lease_until = NULL
            WHERE notification_id = $1 AND channel_id = $2 AND generation = $3 AND event = $4 AND state = 'pending'`,
          [Number(rest.notification_id), channelId, Number(rest.generation), rest.event],
        );
      }
      break;
    }
    // An earlier send in this batch can take seconds; a sync may have resolved
    // or reopened this one meanwhile, and then this event is not worth sending.
    // scope: operator-only the owner's outbox covers every source
    const still = await engine.query<{ kind: NotificationKind; ref: string; source_id: string; created_at: string; resolved_at: string | null }>(
      `SELECT n.kind, n.ref, n.source_id, n.created_at::text AS created_at, n.resolved_at::text AS resolved_at
         FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
        WHERE d.notification_id = $1 AND d.channel_id = $2 AND d.generation = $3 AND d.event = $4 AND d.state = 'pending'`,
      [...pk],
    );
    const n = still.rows[0];
    if (!n) continue;
    const outcome = await send({
      notification_id: pk[0], channel_id: channelId, generation: pk[2], event: pk[3], attempts: Number(row.attempts), ...n,
    });
    const attempts = Number(row.attempts) + 1;
    if (outcome === null) {
      await engine.query(
        `UPDATE notification_deliveries SET state = 'delivered', attempts = $5, delivered_at = $6,
                next_at = NULL, lease_until = NULL, error = NULL
          WHERE notification_id = $1 AND channel_id = $2 AND generation = $3 AND event = $4 AND state = 'pending'`,
        [...pk, attempts, now],
      );
      result.delivered++;
      continue;
    }
    if (typeof outcome === "object") {
      await engine.query(
        `UPDATE notification_deliveries SET state = 'cancelled', next_at = NULL, lease_until = NULL, error = $5
          WHERE notification_id = $1 AND channel_id = $2 AND generation = $3 AND event = $4 AND state = 'pending'`,
        [...pk, SAFE_CODE.test(outcome.refuse) ? outcome.refuse : "refused"],
      );
      continue;
    }
    const last = attempts >= WEBHOOK_MAX_ATTEMPTS;
    const next = last ? null : new Date(opts.now.getTime() + WEBHOOK_BACKOFF_MS[attempts - 1]!).toISOString();
    await engine.query(
      `UPDATE notification_deliveries SET state = $5, attempts = $6, next_at = $7, lease_until = NULL, error = $8
        WHERE notification_id = $1 AND channel_id = $2 AND generation = $3 AND event = $4 AND state = 'pending'`,
      [...pk, last ? "failed" : "pending", attempts, next, SAFE_CODE.test(outcome) ? outcome : "send_failed"],
    );
    if (last) result.failed++;
    else result.retried++;
  }
  return result;
}
