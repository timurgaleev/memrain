// The publications card's answers (http/admin-works.ts). Types only.
import type { SettingView } from "./settings.ts";

export type StoredState = "ok" | "unavailable" | "disabled";

export interface FeedEntry { index: number; label: string; kind: "youtube" | "feed" | "invalid" }
export interface WorksReport {
  setting: SettingView | null;
  database: StoredState;
  feeds: FeedEntry[];
  max: number;
  catalog: number | null;
  last_run: { at: string; outcome: string | null } | null;
  scheduler: boolean;
}
export interface FeedTest { ok: boolean; label?: string; title?: string | null; works?: number; error?: string }
export interface FeedResult { feed: string; ok: boolean; works: number; written: number; unchanged: number; kept: number; error?: string }
/** A refused list change: the Settings save path's per-key verdict, or a plain message. */
export type FeedEdit = { ok: true; applied: "live" | "restart" } | { ok: false; message: string; conflict: boolean };
