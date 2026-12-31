import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import { adminSession } from "./lib/return-to.ts";
import type { SettingView, SettingWriteResult } from "./lib/settings.ts";
import type { FeedEdit, FeedResult, FeedTest, StoredState, WorksReport } from "./lib/works.ts";

// Calls behind the cards for publications, search ranking and the batch lane
// (http/admin-works.ts, admin-search-lanes.ts).
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    adminSession.ended();
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
const get = (signal?: AbortSignal): RequestInit | undefined => (signal ? { signal } : undefined);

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
  /** An example: what the smallest batch of full windows in plain English sets aside. */
  min_batch_usd: number | null;
  open_jobs: number;
  /** Pages of ended batches that came back without an answer, and what is still set aside for them today. */
  waiting: { requests: number; usd: number };
  /** Batches Bedrock calls finished whose answers did not come within a day; `max_usd` at the prices they were sent at. */
  missing: Array<{ id: string; requests: number; max_usd: number; since: string }>;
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
      adminSession.ended();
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
  resendBatch: (id: string) => call<{ ok: true; collected: boolean }>("/admin/api/batch-lane/resend", post({ id })),
};
