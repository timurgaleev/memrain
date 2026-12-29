// "What Memrain set aside" (http/set-aside.ts): the rows the admin lists. No DOM
// or React, so the root type check and test runner can load it.

export type SetAsideKind = "judge" | "not_needed" | "done" | "later";
export interface SetAsideItem {
  id: number;
  kind: SetAsideKind;
  name: string | null;
  subject: string;
  /** Null for one postponed. */
  closed_at: string | null;
  /** The day a postponed one comes back. */
  back_on: string | null;
  reason: string | null;
  closed_by: "memrain" | "you";
}
export interface SetAsidePage { items: SetAsideItem[]; next_cursor: string | null }
