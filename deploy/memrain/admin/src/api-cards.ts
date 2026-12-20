import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import type { SettingView, SettingWriteResult } from "./lib/settings.ts";

// Calls behind the cards for publications, search ranking and the batch lane
// (http/admin-works.ts, admin-search-lanes.ts).
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    window.location.hash = "#login";
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
const get = (signal?: AbortSignal): RequestInit | undefined => (signal ? { signal } : undefined);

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

export type RerankChoice = "haiku" | "bedrock";
export interface RerankReport {
  settings: { rerank: SettingView | null; provider: SettingView | null };
  database: StoredState;
  running: "off" | RerankChoice;
  cost_per_1000: Record<RerankChoice, number | null>;
  haiku: { model: string; region: string };
  bedrock: { model: string; region: string };
}
export type RerankTest = { ok: true; model: string; region: string; ms: number } | { ok: false; model: string; region: string; problem: string };

export interface BatchLaneReport {
  settings: Record<string, SettingView | null>;
  database: StoredState;
  requested: boolean;
  role: "set" | "unset" | "invalid";
  bucket: "set" | "unset" | "invalid";
  model: string;
  rate: number;
  min_records: number;
  min_batch_usd: number | null;
  open_jobs: number;
  blockers: Array<{ code: string; text: string }>;
}


export const cardsApi = {
  works: (signal?: AbortSignal) => call<WorksReport>("/admin/api/works", get(signal)),
  testFeed: (url: string) => call<FeedTest>("/admin/api/works/test", post({ url })),
  /** reauth_required throws, so withReauth can step up and retry; a refused change resolves with its reason. */
  editFeeds: async (change: { add: string } | { remove: number }, expectedRevision: number | null): Promise<FeedEdit> => {
    const r = await passkeyFetch<{ ok?: boolean; applied?: "live" | "restart"; message?: string; results?: SettingWriteResult[] }>(
      "/admin/api/works/feeds", post({ ...change, expected_revision: expectedRevision }));
    if (r.status === 401) {
      window.location.hash = "#login";
      throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
    }
    if (r.ok) return { ok: true, applied: r.body.applied ?? "restart" };
    if (r.status === 400 || r.status === 409) {
      const refused = r.body.results?.find((x) => !x.ok);
      const message = refused && !refused.ok ? refused.message : r.body.message ?? "The change was refused.";
      return { ok: false, message, conflict: refused !== undefined && !refused.ok && refused.error === "conflict" };
    }
    return expectOk(r) as never;
  },
  syncWorks: () => call<{ ok: boolean; results: FeedResult[]; catalog: number | null }>("/admin/api/works/sync", post({})),
  rerank: (signal?: AbortSignal) => call<RerankReport>("/admin/api/rerank", get(signal)),
  testRerank: (choice: RerankChoice) => call<RerankTest>("/admin/api/rerank/test", post({ choice })),
  batchLane: (signal?: AbortSignal) => call<BatchLaneReport>("/admin/api/batch-lane", get(signal)),
};
