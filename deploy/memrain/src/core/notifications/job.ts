/**
 * One run of the `notifications` daemon, and its job handler behind the
 * scheduler's gate (MEMRAIN_DAEMONS, pauses, the daemon's enabled switch).
 */
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { loadKek } from "../connectors/vault.ts";
import { registerDaemonHandler } from "../daemons/scheduler.ts";
import { NOTIFICATIONS_DAEMON } from "./daemon.ts";
import { notificationRetentionDays, purgeResolvedNotifications, syncNotifications, type SyncResult } from "./store.ts";
import { deliverPendingWebhooks, loadWebhookConfig } from "./webhook.ts";
import type { DeliveryResult } from "./delivery.ts";
import { deliverPendingChat, type ChatTransport } from "./channels.ts";
import { checkTelegramHook, type HookCheck, type StatfsFn } from "./health.ts";
import type { AddressLookup } from "./webhook.ts";
import { deliverPendingTelegram, loadTelegramTarget } from "../telegram/notify.ts";

export interface NotificationsRunOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
  now?: Date;
  /** Slack and Teams sends and their address lookup; tests pass fakes. */
  transport?: ChatTransport;
  lookup?: AddressLookup;
  statfs?: StatfsFn;
  /** Wall-clock budget for sending, kept well inside the daemon's 5-minute timeout. */
  budgetMs?: number;
  /** Deliveries each channel takes per run. */
  batch?: number;
}

/** Sending stops starting new messages after this; the daemon's own timeout is 5 minutes. */
export const DELIVERY_BUDGET_MS = 3 * 60_000;
/** Per channel per run: 5 sends at the 10 s timeout is under a minute, whatever the other channels do. */
export const PER_CHANNEL_BATCH = 5;

export interface NotificationsRun {
  /** off: no webhook set; refused: set but unusable (doctor says why); on: delivering. */
  webhook: "off" | "refused" | "on";
  /** What Telegram said about the bot's webhook this run, for telegram_webhook_lost. */
  telegram_hook: HookCheck;
  sync: SyncResult;
  delivery: DeliveryResult | null;
  /** Telegram delivery (core/telegram/notify.ts); null while it is off. */
  telegram: DeliveryResult | null;
  /** Slack and Teams deliveries by channel id; null while the connector key is missing. */
  chat: Record<number, DeliveryResult> | null;
  purged: number;
}

export async function runNotifications(engine: Engine, opts: NotificationsRunOptions = {}): Promise<NotificationsRun> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  // A Telegram outage must not hold up the rest: the check keeps its last verdict on any failure.
  let telegramHook: HookCheck;
  try {
    telegramHook = await checkTelegramHook(engine, { env, now, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
  } catch (e) {
    console.warn(`[notifications] telegram webhook check failed: ${e instanceof Error ? e.name : "error"}`);
    telegramHook = "unknown";
  }
  const load = loadWebhookConfig(env);
  const target = await loadTelegramTarget(engine, env);
  const chatOn = loadKek(env).kek !== null;
  const sync = await syncNotifications(engine, {
    webhook: load.config !== null, telegram: target !== null, chat: chatOn, now, env,
    ...(opts.statfs ? { statfs: opts.statfs } : {}),
  });
  // Every channel drains at the same time, each capped per run and all stopped at one deadline, so a channel
  // that times out on every send cannot use up the run and starve the others.
  const deadline = Date.now() + (opts.budgetMs ?? DELIVERY_BUDGET_MS);
  const batch = opts.batch ?? PER_CHANNEL_BATCH;
  const [delivery, telegram, chat] = await Promise.all([
    load.config
      ? deliverPendingWebhooks(engine, load.config, {
          now, batch, deadline,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
          ...(env.MEMRAIN_PUBLIC_URL ? { publicUrl: env.MEMRAIN_PUBLIC_URL } : {}),
        })
      : null,
    target
      ? deliverPendingTelegram(engine, target, {
          now, env, batch, deadline,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
          ...(opts.statfs ? { statfs: opts.statfs } : {}),
          ...(env.MEMRAIN_PUBLIC_URL ? { publicUrl: env.MEMRAIN_PUBLIC_URL } : {}),
        })
      : null,
    chatOn
      ? deliverPendingChat(engine, {
          now, env, batch, deadline,
          ...(opts.transport ? { transport: opts.transport } : {}),
          ...(opts.lookup ? { lookup: opts.lookup } : {}),
          ...(opts.statfs ? { statfs: opts.statfs } : {}),
        })
      : null,
  ]);
  const purged = await purgeResolvedNotifications(engine, now, notificationRetentionDays(env));
  return { webhook: load.config ? "on" : load.configured ? "refused" : "off", telegram_hook: telegramHook, sync, delivery, telegram, chat, purged };
}

/** Accept the `notifications` kind in this process; serve calls this at boot. */
export function registerNotificationsDaemon(engine: Engine, opts: { env?: NodeJS.ProcessEnv; fetch?: FetchFn } = {}): void {
  registerDaemonHandler(engine, NOTIFICATIONS_DAEMON, async () => ({ ...await runNotifications(engine, opts) }), {
    ...(opts.env ? { env: opts.env } : {}),
  });
}
