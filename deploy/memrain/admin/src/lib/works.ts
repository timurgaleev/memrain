// The publications card's answers (http/admin-works.ts).
import type { SettingView } from "./settings.ts";

export type StoredState = "ok" | "unavailable" | "disabled";

export interface FeedEntry { index: number; label: string; kind: "youtube" | "feed" | "invalid" }
export interface WorksReport {
  setting: SettingView | null;
  database: StoredState;
  feeds: FeedEntry[];
  max: number;
  catalog: number | null;
  /** Works an earlier version stored with the first part of their text only. */
  excerpts?: number;
  last_run: { at: string; outcome: string | null } | null;
  scheduler: boolean;
}
/** `estimate_usd`: about what making its works, as they are now, searchable costs; an older server sends none. */
export interface FeedTest { ok: boolean; label?: string; title?: string | null; works?: number; estimate_usd?: number; error?: string }
export interface FeedResult { feed: string; ok: boolean; works: number; written: number; unchanged: number; kept: number; error?: string; problems?: Array<{ title: string; reason: string }> }
export interface ListedWork {
  slug: string;
  title: string;
  published: string | null;
  kind: string | null;
  link: string | null;
  feed: string | null;
  excerpt: boolean;
  edited: boolean;
  same_as: Array<{ slug: string; title: string }>;
}
export interface WorkList { total: number; repeated: number; works: ListedWork[]; next: number | null }
export interface AddedWork { status: "added" | "exists" | "updated"; slug: string; title: string }
/** What getting the full texts would take, or what it did. */
export interface FullTexts { ok: boolean; pages?: number; estimate_usd?: number; results?: FeedResult[] }
export const worksQuery = (q: string, offset: number, repeated: boolean): string =>
  `?${new URLSearchParams({ ...(q ? { q } : {}), offset: String(offset), ...(repeated ? { repeated: "1" } : {}) })}`;
/** A refused list change: the Settings save path's per-key verdict, or a plain message. */
export type FeedEdit = { ok: true; applied: "live" | "restart" } | { ok: false; message: string; conflict: boolean };
