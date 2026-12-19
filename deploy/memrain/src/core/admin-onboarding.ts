/**
 * First-run state for the admin setup checklist, read from rows the brain
 * already keeps. A progress step counts as done once it has ever happened, so
 * revoking a credential later does not untick "connected" and deleting the
 * only page does not untick "first page"; only the credential step reports
 * the current state. An OAuth sign-in that made no call is the one exception:
 * revoking the client deletes its tokens, and nothing else records it.
 *
 * The owner steps (spending limit, a connected account, Ask, an alerts
 * channel, a second passkey) report the current state: each is a setting or
 * a row the owner can take away again.
 */
import type { Engine } from "./engine/interface.ts";
import { AGENT_CALL, NOT_PANEL_ROW } from "./admin-timeseries.ts";
import { brainDailyCapUsd } from "./budget.ts";
import { chatConfig } from "./chat/config.ts";
import { loadKek } from "./connectors/vault.ts";
import { telegramNotifyOn } from "./telegram/store.ts";
import { loadWebhookConfig } from "./notifications/webhook.ts";

export interface OnboardingSteps {
  /** An active credential exists now. */
  credential: { done: boolean };
  agent_connected: { done: boolean; last_seen: string | null };
  first_page: { done: boolean; pages: number };
  /** "agent" when an agent searched; "any" when only some other search ran. */
  first_search: { done: boolean; source: "agent" | "any" | null };
  /** A brain-wide daily spending limit is in effect. */
  spend_limit: { done: boolean };
  /** At least one connected account (mail, calendar, drive…) that is not revoked. */
  source: { done: boolean; accounts: number };
  /** The Ask switch is on (it also needs the spending limit to answer). */
  ask: { done: boolean };
  /** At least one channel that can send alerts now (the signed webhook, Telegram, Slack or Teams), as the Notifications page judges it. */
  alerts: { done: boolean };
  /** Two or more owner passkeys, so losing one device does not lock the owner out. */
  passkeys: { done: boolean; count: number };
}

export interface OnboardingStatus {
  /** The MCP endpoint agents connect to. */
  mcp_url: string;
  /** Whether MEMRAIN_PUBLIC_URL declares the public address. */
  public_url_set: boolean;
  steps: OnboardingSteps;
}

export async function onboardingSteps(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<OnboardingSteps> {
  // last_seen takes the newest of: a successful agent call, a PAT that
  // authenticated, and an issued OAuth access token (a completed sign-in).
  // GREATEST skips NULLs.
  const r = await engine.query<{
    credential: boolean;
    last_seen_ms: number | string | null;
    pages: number;
    ever_page: boolean;
    agent_search: boolean;
    any_search: boolean;
    accounts: number;
    channels: boolean;
    passkeys: number;
  }>(
    `SELECT
       (EXISTS (SELECT 1 FROM access_tokens WHERE revoked_at IS NULL)
        OR EXISTS (SELECT 1 FROM oauth_clients WHERE deleted_at IS NULL)) AS credential,
       (extract(epoch FROM GREATEST(
          (SELECT max(created_at) FROM mcp_request_log
            WHERE ${NOT_PANEL_ROW} AND ${AGENT_CALL} AND status = 'success'),
          (SELECT max(last_used_at) FROM access_tokens),
          (SELECT max(created_at) FROM oauth_tokens WHERE token_type = 'access'))) * 1000)::float8 AS last_seen_ms,
       (SELECT count(*) FROM pages WHERE deleted_at IS NULL)::int AS pages,
       EXISTS (SELECT 1 FROM page_versions) AS ever_page,
       EXISTS (SELECT 1 FROM mcp_request_log
                WHERE (${NOT_PANEL_ROW}) AND (operation IN ('search', 'query')) AND status = 'success') AS agent_search,
       EXISTS (SELECT 1 FROM search_telemetry WHERE mode <> 'search_outcome') AS any_search,
       (SELECT count(*) FROM connector_accounts WHERE status <> 'revoked')::int AS accounts,
       EXISTS (SELECT 1 FROM notification_channels WHERE type IN ('slack', 'teams')) AS channels,
       (SELECT count(*) FROM admin_passkeys)::int AS passkeys`,
  );
  const row = r.rows[0];
  const lastSeen = row?.last_seen_ms == null ? null : new Date(Number(row.last_seen_ms)).toISOString();
  const pages = Number(row?.pages ?? 0);
  const source = row?.agent_search ? "agent" : row?.any_search ? "any" : null;
  return {
    credential: { done: row?.credential === true },
    agent_connected: { done: lastSeen !== null, last_seen: lastSeen },
    first_page: { done: pages > 0 || row?.ever_page === true, pages },
    first_search: { done: source !== null, source },
    spend_limit: { done: brainDailyCapUsd(env) !== null },
    source: { done: Number(row?.accounts ?? 0) > 0, accounts: Number(row?.accounts ?? 0) },
    ask: { done: chatConfig(env).disabledCode !== "chat_off" },
    alerts: {
      done: loadWebhookConfig(env).config !== null || (row?.channels === true && loadKek(env).kek !== null) || await telegramNotifyOn(engine, env),
    },
    passkeys: { done: Number(row?.passkeys ?? 0) >= 2, count: Number(row?.passkeys ?? 0) },
  };
}
