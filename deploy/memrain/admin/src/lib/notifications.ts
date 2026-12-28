// Owner notifications in the panel: the sidebar badge, the kind labels, the
// page where each kind is acted on and the id a `#notifications/<id>` link
// points at. Kept free of DOM and React so the root test runner can load it.

import type { RouteName } from "./route.ts";

const LABELS: Record<string, string> = {
  needs_reconnect: "Account needs a reconnect",
  deletions_held: "Pages waiting for your answer",
  items_held: "Account items held",
  spend_path_paused: "Paid feature paused",
  daemon_auto_paused: "Background task paused itself",
  write_gate_hold: "Text held for your approval",
  oauth_client_rejected: "OAuth app refused by its provider",
  provider_access_open: "Old OAuth app's access to end",
  email_bouncing: "Digest email address bouncing",
  access_ending: "Account access ends soon",
  webhook_failing: "VoiceNotes stopped saving notes",
  connector_stalled: "Account stopped syncing",
  telegram_webhook_lost: "Telegram webhook lost",
  jobs_failing: "Many jobs failing",
  disk_low: "Server disk almost full",
  source_unread: "A source no chat sees",
  client_secret_ending: "App secret ends soon",
};

export function kindLabel(kind: string): string {
  return LABELS[kind] ?? kind;
}

const ACTION_PAGES: Record<string, RouteName> = {
  needs_reconnect: "connections",
  deletions_held: "connections",
  items_held: "connections",
  spend_path_paused: "autonomy",
  daemon_auto_paused: "autonomy",
  write_gate_hold: "approvals",
  oauth_client_rejected: "connections",
  provider_access_open: "connections",
  email_bouncing: "features",
  access_ending: "connections",
  webhook_failing: "connections",
  connector_stalled: "connections",
  telegram_webhook_lost: "connections",
  jobs_failing: "jobs",
  source_unread: "connections",
  client_secret_ending: "connections",
};

/** The Connections tab that holds the fix, as the page's route parameter. */
const ACTION_TABS: Record<string, string> = {
  oauth_client_rejected: "add",
  client_secret_ending: "add",
  webhook_failing: "hooks",
  telegram_webhook_lost: "hooks",
};

export function actionParam(kind: string): string | null {
  return Object.hasOwn(ACTION_TABS, kind) ? ACTION_TABS[kind]! : null;
}

/** The admin page that holds the action for a kind: reconnect, confirm or retry, resume, approve. */
export function actionPage(kind: string): RouteName | null {
  return Object.hasOwn(ACTION_PAGES, kind) ? ACTION_PAGES[kind]! : null;
}

/** Unread open notifications for the sidebar badge; empty when there are none. */
export function badgeText(summary: { open: number; unread: number } | null): string {
  const n = summary?.unread;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) return "";
  return n > 99 ? "99+" : String(n);
}

/** The notification a route parameter names, or null for anything but a positive integer id. */
export function linkedNotificationId(param: string | null): number | null {
  if (param === null || !/^[1-9]\d{0,15}$/.test(param)) return null;
  const n = Number(param);
  return Number.isSafeInteger(n) ? n : null;
}
