import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import { adminSession } from "./lib/return-to.ts";
import type { KindChange, KindPlan, KindsReport } from "./lib/page-kinds.ts";
import { agentWorkCalls, type AgentRule, type RuleAsked } from "./lib/agent-rules.ts";
import type { SettingView, SettingWriteResult } from "./lib/settings.ts";
import { worksQuery, type AddedWork, type FeedEdit, type FeedResult, type FeedTest, type FullTexts, type StoredState, type WorkList, type WorksReport } from "./lib/works.ts";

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

/** The kinds of pages: the list, what a change would do, and the change itself (http/admin-kinds.ts). */
export const kindsApi = {
  list: (signal?: AbortSignal) => call<KindsReport>("/admin/api/kinds", signal ? { signal } : undefined),
  preview: (changes: KindChange[]) => call<KindPlan>("/admin/api/kinds/preview", post({ changes })),
  change: (changes: KindChange[], plan_hash: string) => call<KindPlan>("/admin/api/kinds", post({ changes, plan_hash })),
};

const AGENTS = "/admin/api/agent-actions";
/** What apps may do, and the owner's changes to it (http/admin-agent-actions.ts). */
export const agentAdminApi = {
  ...agentWorkCalls(call, AGENTS),
  addRule: (rule: RuleAsked) =>
    call<{ rule: AgentRule; replaced: AgentRule[]; silenced_by: AgentRule | null }>(`${AGENTS}/rules`, post({ ...rule, without_asking: rule.approval === "none" })),
  useSet: (name: string) => call<unknown>(`${AGENTS}/rules/set`, post({ name })),
  removeRule: (id: number) => call<unknown>(`${AGENTS}/rules/${id}/remove`, post({})),
  confirm: (id: string, what: { undone: true } | { minutes?: number }) => call<unknown>(`${AGENTS}/actions/${id}/confirm`, post(what)),
};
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
  listWorks: (q: string, offset: number, repeated: boolean, signal?: AbortSignal) => call<WorkList>(`/admin/api/works/list${worksQuery(q, offset, repeated)}`, get(signal)),
  addWork: (url: string) => call<AddedWork>("/admin/api/works/link", post({ url })),
  renewWork: (slug: string) => call<AddedWork>("/admin/api/works/refresh", post({ slug })),
  fullTexts: (confirm: boolean) => call<FullTexts>("/admin/api/works/refresh", post({ all: true, confirm })),
  syncWorks: () => call<{ ok: boolean; results: FeedResult[]; catalog: number | null }>("/admin/api/works/sync", post({})),
  rerank: (signal?: AbortSignal) => call<RerankReport>("/admin/api/rerank", get(signal)),
  testRerank: (choice: RerankChoice) => call<RerankTest>("/admin/api/rerank/test", post({ choice })),
  batchLane: (signal?: AbortSignal) => call<BatchLaneReport>("/admin/api/batch-lane", get(signal)),
  resendBatch: (id: string) => call<{ ok: true; collected: boolean }>("/admin/api/batch-lane/resend", post({ id })),
};
