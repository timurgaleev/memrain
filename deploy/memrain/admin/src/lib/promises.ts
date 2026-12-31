// The page of open promises (http/promises.ts): what it lists and what its
// buttons answer. No DOM or React, so the root type check and test runner can
// load it.

export type PromiseSection = "owe" | "owed" | "waiting" | "ask";
export type PromiseKind = "mail" | "chat" | "meeting" | "calendar" | "note" | "file";
export type PromiseWhen = "late" | "today" | "week" | "undated" | "last_7" | "last_30" | "older";

export interface PromiseItem {
  id: number;
  /** Who it is from or for, when the promise names somebody. */
  name: string | null;
  what: string;
  /** Days (YYYY-MM-DD) in the reader's own time zone, as the digest counts them. */
  since: string;
  due: string | null;
  late: boolean;
  kind: string;
  page: string | null;
  source_url: string | null;
}
export interface PromisePage { items: PromiseItem[]; next_cursor: string | null }
export interface PromiseAsk { section: PromiseSection; kind: PromiseKind | ""; when: PromiseWhen | ""; q: string; cursor: string | null }

export type PromiseAction = "done" | "not_needed" | "later" | "reopen";
/** How a promise stands after a click; `closed`: in some other way, which the page cannot undo. */
export interface PromiseResult { result: "changed" | "already"; state: "open" | "later" | "done" | "not_needed" | "closed"; back_on: string | null; /** The answer in force: an Undo names it, and takes back no other. */ answer: string | null }
export type ActOnPromise = (id: number, action: PromiseAction, days?: number, answer?: string | null) => Promise<PromiseResult>;

/** The parts of the page, titled as in the morning digest, whose "See all" links open them (core/digest/content.ts). */
export const PROMISE_SECTIONS: ReadonlyArray<{ id: PromiseSection; title: string; intro: string; empty: string }> = [
  { id: "owe", title: "Your promises", intro: "What you said you would do. Due first, then oldest.", empty: "You have no open promises. What you promise people in emails, chats and meetings shows up here." },
  { id: "owed", title: "Promised to you", intro: "What others said they would do for you. Due first, then oldest.", empty: "Nobody has an open promise to you. What people promise you in emails, chats and meetings shows up here." },
  { id: "waiting", title: "Waiting on you", intro: "Messages that wait for your answer. Due first, then oldest.", empty: "Nobody waits for your answer. Messages that need one show up here." },
  { id: "ask", title: "Still open?", intro: "Older promises of yours with nothing new about them. Say which still count.", empty: "Nothing to ask about. A promise with nothing new about it for a while moves here." },
];
export const promiseSection = (param: string | null): PromiseSection => PROMISE_SECTIONS.find((s) => s.id === param)?.id ?? "owe";

export const PROMISE_KINDS: ReadonlyArray<readonly [PromiseKind, string]> = [
  ["mail", "Email"], ["chat", "Chat"], ["meeting", "Meeting"], ["calendar", "Calendar"], ["note", "Note"], ["file", "Document"],
];
export const PROMISE_WHENS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [PromiseWhen, string]>]> = [
  ["Due", [["late", "Late"], ["today", "Due today"], ["week", "Today and the next 7 days"], ["undated", "No due date"]]],
  ["From", [["last_7", "From the last 7 days"], ["last_30", "From the last 30 days"], ["older", "Older than 30 days"]]],
];
/** How long Later puts one off, in days. */
export const LATER: ReadonlyArray<readonly [number, string]> = [[7, "1 week"], [14, "2 weeks"], [30, "30 days"]];

export function promisesQuery(a: PromiseAsk): string {
  const q = new URLSearchParams({ section: a.section });
  for (const k of ["kind", "when", "q", "cursor"] as const) if (a[k]) q.set(k, a[k]);
  return q.toString();
}
