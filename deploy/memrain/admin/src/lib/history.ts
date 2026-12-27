// "How far back" of a connected account (GET and save on …/history). No DOM or
// React here.
import { fmtDate } from "./format.ts";
import { keepLabel } from "./keep.ts";

const DAY_MS = 86_400_000;

/** What the connections list says of an account that reads by date (absent on others). */
export interface HistorySetting {
  /** The date it was set to, or null while it only has a number of days. */
  history_since?: string | null;
  history_days?: number;
}

export interface HistoryState {
  kind: string;
  /** What the provider itself does not hand out, whatever is chosen. */
  limit: string | null;
  /** Older items can be counted before they are loaded (mail). */
  counted: boolean;
  /** At most this many older items load in a day. */
  items_per_day: number;
  /** Names the settings this answer was read from; sent back with the choice. */
  revision: string;
  choices: number[];
  since: string;
  /** Null once the account has a date instead. */
  days: number | null;
  /** Everything from this day on is loaded; null before the first sync. */
  reached: string | null;
  loading: boolean;
  /** Nothing older can be added to this account. */
  fixed: boolean;
  /** Days an item is kept after its last activity; null keeps it. */
  keep_days: number | null;
}

/** A count of older mail: what it has so far, or the whole of it. */
export type OlderMail =
  | { done: false; threads: number }
  | {
    done: true;
    threads: number;
    new_threads: number;
    est_embed_usd: number;
    truncated: boolean;
    /** Null when one of the account's daily limits is 0. */
    days_at_limits: number | null;
    /** Names what was counted; absent when the count was cut off, and nothing can start from it. */
    revision?: string;
  };

export interface HistoryChoice { days: number; revision?: string; keep_days?: number }

export const span = (days: number): string => keepLabel(days, "forever");
export const lastDays = (days: number): string => (days === 365 ? "the last year" : `the last ${span(days)}`);

const ITEMS: Record<string, string> = { mail: "mail", chat: "messages", calendar: "events", meeting: "meetings" };

/** What an account of this kind loads, as a word inside a sentence. */
export const itemsWord = (kind: string): string => (Object.hasOwn(ITEMS, kind) ? ITEMS[kind]! : "items");

/** "Since 3 Mar 2024" or "Last 90 days"; null for an account that reads everything at once. */
export function historyText(a: HistorySetting): string | null {
  if (a.history_since) return `Since ${fmtDate(a.history_since, new Date(), "UTC")}`;
  return a.history_days === undefined ? null : `Last ${span(a.history_days)}`;
}

/** The first choice of the dialog, in the words of the account's row, and the others (the state's `since` may be a date the row does not show). */
export function historyOptions(a: HistorySetting, now: Pick<HistoryState, "days" | "choices">): { now: string; others: number[] } {
  const set = now.days === null ? a : { history_days: now.days };
  return { now: `${historyText(set) ?? "As it is"} (now)`, others: now.choices.filter((d) => set.history_since != null || d !== set.history_days) };
}

/** Whether `days` reaches further back than what the account has now. */
export function goesFurther(now: Pick<HistoryState, "days" | "since">, days: number, at = Date.now()): boolean {
  return now.days !== null ? days > now.days : at - days * DAY_MS < Date.parse(now.since) - DAY_MS;
}
