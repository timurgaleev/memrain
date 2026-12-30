// Problems in the panel: the sidebar badge, the kind labels, the page
// that holds the fix for each kind and the id a `#notifications/<id>` link
// points at. Kept free of DOM and React so the root test runner can load it.

import { navPlace } from "./nav.ts";
import { buildHash } from "./route.ts";
import type { Route } from "./route.ts";

const LABELS: Record<string, string> = {
  needs_reconnect: "Account needs a reconnect",
  deletions_held: "Pages waiting for your answer",
  items_held: "Items of an account that could not be saved",
  spend_path_paused: "Paid feature paused",
  daemon_auto_paused: "Background task paused itself",
  write_gate_hold: "Text held for your approval",
  oauth_client_rejected: "A provider refuses the app Memrain signs in with",
  provider_access_open: "Old app may still have access",
  email_bouncing: "Digest email address does not work",
  access_ending: "Account access ends soon",
  webhook_failing: "VoiceNotes stopped saving notes",
  connector_stalled: "Account stopped syncing",
  telegram_webhook_lost: "Telegram no longer reaches Memrain",
  jobs_failing: "Many tasks failing",
  disk_low: "Server disk almost full",
  source_unread: "Saved content that no app can read",
  client_secret_ending: "App secret ends soon",
};

export function kindLabel(kind: string): string {
  return LABELS[kind] ?? kind;
}

/** Where a problem is solved: the address of the page and what its link says after "Open". */
export interface ActionLink { href: string; page: string }

const PAGES: Record<string, Route> = {
  needs_reconnect: { name: "connections", param: null },
  deletions_held: { name: "connections", param: null },
  items_held: { name: "connections", param: null },
  spend_path_paused: { name: "autonomy", param: null },
  daemon_auto_paused: { name: "autonomy", param: null },
  // The app Memrain signs in with, and the form for its new secret, are under Providers.
  oauth_client_rejected: { name: "connections", param: "providers" },
  client_secret_ending: { name: "connections", param: "providers" },
  provider_access_open: { name: "connections", param: null },
  webhook_failing: { name: "services", param: null },
  write_gate_hold: { name: "approvals", param: null },
  email_bouncing: { name: "me", param: null },
  access_ending: { name: "connections", param: null },
  connector_stalled: { name: "connections", param: null },
  telegram_webhook_lost: { name: "services", param: null },
  jobs_failing: { name: "jobs", param: null },
  source_unread: { name: "connections", param: null },
};

/** The page that holds the fix for a problem, or null when it is fixed on the server itself or the kind is not known. */
export function actionLink(kind: string): ActionLink | null {
  if (!Object.hasOwn(PAGES, kind)) return null;
  const route = PAGES[kind]!;
  return { href: buildHash(route), page: navPlace(route.name)?.tab.label ?? route.name };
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
