// "What Memrain set aside" (http/set-aside.ts): the rows the admin lists. No DOM
// or React, so the root type check and test runner can load it.

export type SetAsideKind = "judge" | "not_needed" | "done";
export interface SetAsideItem {
  id: number;
  kind: SetAsideKind;
  name: string | null;
  subject: string;
  closed_at: string;
  reason: string | null;
  closed_by: "memrain" | "you";
}
export interface SetAsidePage { items: SetAsideItem[]; next_cursor: string | null }
