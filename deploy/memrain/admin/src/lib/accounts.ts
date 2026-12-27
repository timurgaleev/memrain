// What the pages say of a connected account.
// No DOM or React here, so the root test runner can load it.
import { fmtInt } from "./format.ts";

const PROVIDER_LABELS: Record<string, string> = { google: "Google", fireflies: "Fireflies", microsoft: "Microsoft", slack: "Slack", github: "GitHub" };

/** A provider's display name; an id the page does not know stays as it is. */
export function providerLabel(id: string): string {
  return Object.hasOwn(PROVIDER_LABELS, id) ? PROVIDER_LABELS[id]! : id;
}

/** "1 page", "1,200 pages". */
export const plural = (n: number, one: string, many: string): string => `${fmtInt(n)} ${n === 1 ? one : many}`;

/** How a repository reads in the picker: a private or archived one says so. */
export function repoLabel(r: { full_name: string; private: boolean; archived: boolean }): string {
  const notes = [r.private ? "private" : null, r.archived ? "archived" : null].filter((n) => n !== null);
  return notes.length === 0 ? r.full_name : `${r.full_name} (${notes.join(", ")})`;
}

/** How a Slack conversation reads in the list: a DM or group DM says so, a private channel is marked. */
export function conversationLabel(c: { name: string; kind: "channel" | "im" | "mpim"; private: boolean }): string {
  if (c.kind === "im") return `${c.name} (direct message)`;
  if (c.kind === "mpim") return `${c.name.replace(/^mpdm-/, "").replace(/-\d+$/, "").split("--").join(", ")} (group message)`;
  return `#${c.name}${c.private ? " (private)" : ""}`;
}

/** The typed confirmation names the account exactly, surrounding spaces aside. */
export function confirmMatches(typed: string, accountLabel: string): boolean {
  return typed.trim() !== "" && typed.trim() === accountLabel;
}

/**
 * What a delete-everything did. Pages edited after the preview are kept, not
 * deleted, so the run is not done until the person previews them again.
 */
export function deleteOutcome(r: { deleted: number; changed: number }, accountLabel: string): { done: boolean; message: string } {
  const deleted = `Deleted ${plural(r.deleted, "page", "pages")} from ${accountLabel}.`;
  if (r.changed === 0) return { done: true, message: deleted };
  const kept = r.changed === 1
    ? "1 page changed after the preview and was kept: preview again to review it."
    : `${fmtInt(r.changed)} pages changed after the preview and were kept: preview again to review them.`;
  return { done: false, message: `${deleted} ${kept}` };
}
