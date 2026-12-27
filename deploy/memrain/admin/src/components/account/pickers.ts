import type { PickedAccount } from "./calls.ts";

export type PickerKind =
  | "calendars" | "channels" | "sharepoint-sites" | "repos" | "shared-drives"
  | "drive-folders" | "mail-folders" | "teams-chats" | "ms-folders";

/** Each picker, the provider and the services that have it, and its button. A Slack account of a person's own lists conversations. */
const PICKERS: ReadonlyArray<{ kind: PickerKind; provider: string; services: readonly string[]; label: string }> = [
  { kind: "mail-folders", provider: "microsoft", services: ["outlook_mail"], label: "Mail folders" },
  { kind: "calendars", provider: "google", services: ["calendar"], label: "Calendars" },
  { kind: "calendars", provider: "microsoft", services: ["outlook_calendar"], label: "Calendars" },
  { kind: "channels", provider: "slack", services: ["slack"], label: "Channels" },
  { kind: "channels", provider: "slack", services: ["slack_user"], label: "Conversations" },
  { kind: "teams-chats", provider: "microsoft", services: ["teams_chat"], label: "Teams chats" },
  { kind: "sharepoint-sites", provider: "microsoft", services: ["sharepoint"], label: "SharePoint sites" },
  { kind: "shared-drives", provider: "google", services: ["drive"], label: "Shared drives" },
  { kind: "drive-folders", provider: "google", services: ["drive"], label: "Folders to leave out" },
  { kind: "ms-folders", provider: "microsoft", services: ["onedrive", "sharepoint"], label: "Folders to leave out" },
  { kind: "repos", provider: "github", services: ["github"], label: "Repositories" },
];

/** The pickers an account offers, in the order they are shown; none while it is not connected. */
export function pickersFor(a: PickedAccount & { status: string }): { kind: PickerKind; label: string }[] {
  if (a.status !== "active") return [];
  return PICKERS.filter((p) => p.provider === a.provider && p.services.some((s) => a.services.includes(s)))
    .map(({ kind, label }) => ({ kind, label }));
}

/** The name a picker's button carries for a screen reader: "Choose calendars for owner@example.test". */
export function chooseLabel(label: string, account: string): string {
  const what = /^(SharePoint|Teams)/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);
  return `Choose ${what} for ${account}`;
}
