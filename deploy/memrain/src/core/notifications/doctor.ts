/**
 * Doctor check for owner notifications: what is open right now, by kind, and
 * whether each delivery channel is set up and keeping up. Read-only — it
 * derives the open problems instead of reconciling them — and warn-only.
 *
 * A lost Telegram webhook is never sent through Telegram; with no other
 * channel working it reaches the owner only here and in the admin, and the
 * check says so.
 */
import type { Engine } from "../engine/interface.ts";
import type { OpsCheckResult } from "../doctor-ops.ts";
import { loadKek } from "../connectors/vault.ts";
import { telegramNotifyOn } from "../telegram/store.ts";
import { currentProblems, type ChannelType, type NotificationKind } from "./store.ts";
import { loadWebhookConfig } from "./webhook.ts";
import type { StatfsFn } from "./health.ts";

/** A due delivery older than this means nothing is draining the outbox. */
const STALE_PENDING_MS = 3_600_000;
const FAILED_WINDOW_MS = 7 * 86_400_000;

export interface NotificationsCheckOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  statfs?: StatfsFn;
}

const NAMES: Record<ChannelType, string> = { webhook: "webhook", telegram: "Telegram", slack: "Slack", teams: "Teams", google_chat: "Google Chat" };

export async function checkNotifications(engine: Engine, opts: NotificationsCheckOptions = {}): Promise<OpsCheckResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const problems = await currentProblems(engine, { env, now, ...(opts.statfs ? { statfs: opts.statfs } : {}) });
  const byKind = new Map<NotificationKind, number>();
  for (const p of problems) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1);
  const parts: string[] = [];
  const warnings: string[] = [];
  if (problems.length > 0) {
    const kinds = [...byKind.entries()].sort().map(([k, n]) => `${k} ${n}`).join(", ");
    warnings.push(`${problems.length} open (${kinds}); see /admin#notifications`);
  } else {
    parts.push("nothing open");
  }

  const load = loadWebhookConfig(env);
  const chatOn = loadKek(env).kek !== null;
  const channels = (await engine.query<{ id: number | string; type: ChannelType; kinds: string }>(
    `SELECT id, type, kinds FROM notification_channels ORDER BY id`,
  )).rows;
  const telegramOn = await telegramNotifyOn(engine, env);
  const working = channels.filter(c => (c.type === "webhook" ? load.config !== null : c.type === "telegram" ? telegramOn : chatOn));
  if (!load.configured) {
    parts.push("webhook off");
  } else if (!load.config) {
    warnings.push(`webhook refused: ${load.reason}`);
  } else {
    parts.push("webhook on");
  }
  if (telegramOn) parts.push("Telegram on");
  const chats = channels.filter(c => c.type === "slack" || c.type === "teams" || c.type === "google_chat");
  if (chats.length > 0) {
    if (chatOn) parts.push(`${chats.length} Slack/Teams channel(s)`);
    else warnings.push(`${chats.length} Slack/Teams channel(s) cannot send: the connector key is not loaded`);
  }
  if (byKind.has("telegram_webhook_lost") && !working.some(c => c.type !== "telegram")) {
    warnings.push("the Telegram webhook is lost and no other channel is set up, so this alert cannot be sent anywhere: add a Slack or Teams channel, or fix the bot on the Telegram card");
  }

  // scope: operator-only the owner's outbox covers every source
  const r = await engine.query<{ type: ChannelType; stale: number | string; failed: number | string; last_error: string | null }>(
    `SELECT c.type,
            count(*) FILTER (WHERE d.state = 'pending' AND d.next_at < $1)::int AS stale,
            count(*) FILTER (WHERE d.state = 'failed' AND d.created_at > $2)::int AS failed,
            (SELECT d2.error FROM notification_deliveries d2 WHERE d2.channel_id = c.id AND d2.state = 'failed'
              ORDER BY d2.created_at DESC LIMIT 1) AS last_error
       FROM notification_channels c LEFT JOIN notification_deliveries d ON d.channel_id = c.id
      GROUP BY c.id, c.type ORDER BY c.id`,
    [new Date(now.getTime() - STALE_PENDING_MS).toISOString(), new Date(now.getTime() - FAILED_WINDOW_MS).toISOString()],
  );
  for (const row of r.rows) {
    const stale = Number(row.stale);
    const failed = Number(row.failed);
    const name = NAMES[row.type];
    if (stale > 0) {
      warnings.push(`${stale} ${name} delivery waiting over an hour; is the daemon on? memrain daemons enable notifications (needs MEMRAIN_DAEMONS=1)`);
    }
    if (failed > 0) warnings.push(`${failed} ${name} delivery failed (last error ${row.last_error ?? "unknown"}) in the last 7 days`);
  }
  if (warnings.length === 0) return { ok: true, status: "ok", detail: parts.join("; ") };
  return { ok: true, status: "warn", detail: [...warnings, ...parts].join("; ") };
}
