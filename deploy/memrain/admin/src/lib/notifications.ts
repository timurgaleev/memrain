// Problems in the panel: the sidebar badge, the kind labels, the page
// that holds the fix for each kind and the id a `#notifications/<id>` link
// points at. Kept free of DOM and React so the root test runner can load it.

import { providerLabel } from "./accounts.ts";
import { nameOf } from "./collections.ts";
import { navPlace } from "./nav.ts";
import { buildHash } from "./route.ts";
import type { Route } from "./route.ts";
import { workName } from "./work-names.ts";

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
  webhook_failing: "VoiceNotes meetings are not saved",
  connector_stalled: "Account stopped syncing",
  telegram_webhook_lost: "Telegram no longer reaches Memrain",
  jobs_failing: "Many tasks failing",
  disk_low: "Server disk almost full",
  source_unread: "Saved content that no app can read",
  client_secret_ending: "App secret ends soon",
  folder_stopped: "Folder on the server needs attention",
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
};

const NO_NAMES = new Map<string, string>();

/** What a problem is about, as the list shows it: the server's name for it, else plain words; empty when the problem's own name says it all. */
export function refLabel(kind: string, ref: string, label: string | null): string {
  if (label !== null) return label;
  switch (kind) {
    case "needs_reconnect": case "deletions_held": case "items_held": case "access_ending": case "connector_stalled":
      return "An account that was removed";
    case "spend_path_paused": return workName(ref);
    case "daemon_auto_paused": {
      const at = ref.lastIndexOf(":");
      const source = ref.slice(at + 1);
      return `${workName(at < 0 ? ref : ref.slice(0, at))}${at < 0 || source === "*" ? "" : `, ${nameOf(NO_NAMES, "source", source)}`}`;
    }
    case "write_gate_hold": case "source_unread": return nameOf(NO_NAMES, "source", ref);
    case "oauth_client_rejected": case "client_secret_ending": return providerLabel(ref);
    case "folder_stopped": return `Folder ${ref.slice(ref.indexOf(":") + 1)}`;
    case "email_bouncing": case "webhook_failing": case "telegram_webhook_lost": case "jobs_failing": return "";
    default: return ref;
  }
}

/** The page that holds the fix for a problem, or null when it is fixed on the server itself or the kind is not known. */
export function actionLink(kind: string, ref: string): ActionLink | null {
  const route: Route | null = kind === "source_unread" ? { name: "collections", param: ref || null } : Object.hasOwn(PAGES, kind) ? PAGES[kind]! : null;
  if (route === null) return null;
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
