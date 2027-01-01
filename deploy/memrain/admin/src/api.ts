import type { CallerAddresses } from "./lib/callers.ts";
import { normalizeToolResponse, ToolError } from "./lib/tool-result.ts";
import { expectOk, passkeyFetch, ApiError } from "./lib/passkey-fetch.ts";
import type { ClientGrant, GrantSource } from "./components/ClientGrant.tsx";
import type { ForgetAnswer } from "./lib/page-types.ts";
import type { PurgedItem, PurgedPage } from "./lib/purged.ts";
import type { SetAsideKind, SetAsidePage } from "./lib/set-aside.ts";
import { predictionCalls } from "./lib/predictions.ts";
import { promisesQuery, type PromiseAction, type PromiseAsk, type PromisePage, type PromiseResult } from "./lib/promises.ts";
import type { DigestAdvice, DigestDestinations, DigestItem, DigestWanted, EvalCandidateList, NotificationList } from "./admin-types.ts";
import { learnNames, type Numbers } from "./lib/page-types.ts";
import { adminSession } from "./lib/return-to.ts";

const BASE = "";

// Trust model: the admin UI does NOT cache the bootstrap token in browser JS
// state. On 401, redirect to login — no auto-reauth, no localStorage. The
// HttpOnly cookie set by /admin/login is the only session credential.
async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...options?.headers },
  });
  if (res.status === 401) {
    adminSession.ended();
    throw new Error("Unauthorized");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error || `HTTP ${res.status}`);
  }
  return res.json();
}

// Explorer reads go through the allowlisted tool route. The route answers
// {ok:true,data} or {ok:false,error,...}; normalizeToolResponse turns the
// latter into a ToolError so callers handle one failure type.
export async function tool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`${BASE}/admin/api/tool`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, arguments: args }),
    ...(signal ? { signal } : {}),
  });
  const body: unknown = await res.json().catch(() => ({}));
  try {
    return normalizeToolResponse(res.status, body);
  } catch (e) {
    if (e instanceof ToolError && e.code === "unauthorized") adminSession.ended();
    throw e;
  }
}

// memrain A2 endpoints (http/admin-api.ts). Separate stats/health/oauth-client
// endpoints collapse onto memrain's full-stats + credentials surface; the
// feed/calibration endpoints (B3) are added with their pages.
export const api = {
  login: (token: string) => apiFetch("/admin/login", { method: "POST", body: JSON.stringify({ token }) }),
  signOut: () => apiFetch("/admin/api/sign-out", { method: "POST" }),
  signOutEverywhere: () => apiFetch("/admin/api/sign-out-everywhere", { method: "POST" }),
  pendingResume: () => apiFetch("/admin/api/pending-resume"),
  approveResume: (handle: string, sourceId?: string) =>
    apiFetch("/admin/api/approve-resume", { method: "POST", body: JSON.stringify(sourceId === undefined ? { handle } : { handle, source_id: sourceId }) }),
  dismissResume: () => apiFetch("/admin/api/dismiss-resume", { method: "POST" }),
  // The corpus counts scan whole tables; the 30 s health poll leaves them out.
  fullStats: (counts = true) => apiFetch(counts ? "/admin/api/full-stats" : "/admin/api/full-stats?counts=0"),
  // Resolving what each key reads costs several lookups per key; the 30 s poll leaves it out.
  agents: (grants = true) => apiFetch(grants ? "/admin/api/agents" : "/admin/api/agents?grants=0"),
  // Minting and re-pointing credentials need a passkey step-up: these keep the
  // typed reauth_required code so callers can wrap them in withReauth.
  /** `label`: the name the person typed; the server makes the name in the log from it. */
  mintApiKey: (label: string, scopes: string[]) => sessionCall<unknown>("/admin/api/api-keys", post({ label, scopes })),
  revokeApiKey: (name: string, id: string) => sessionCall<unknown>("/admin/api/api-keys/revoke", post({ name, id })),
  renameApiKey: (name: string, id: string, label: string) => sessionCall<unknown>("/admin/api/api-keys/rename", post({ name, id, label })),
  registerClient: (payload: Record<string, unknown>) => sessionCall<unknown>("/admin/api/register-client", post(payload)),
  updateClientTtl: (client_id: string, token_ttl: number | null) =>
    sessionCall<unknown>("/admin/api/update-client-ttl", post({ client_id, token_ttl })),
  renameClient: (client_id: string, name: string, previous_name: string) => sessionCall<unknown>("/admin/api/rename-client", post({ client_id, name, previous_name })),
  revokeClient: (client_id: string) =>
    apiFetch("/admin/api/revoke-client", { method: "POST", body: JSON.stringify({ client_id }) }),
  /** Ends every sign-in through an app and keeps the app. */
  signOutClient: (client_id: string) =>
    apiFetch("/admin/api/invalidate-tokens", { method: "POST", body: JSON.stringify({ client_id }) }),
  setRedirectUris: (client_id: string, redirect_uris: string[], expected_revision?: number) =>
    sessionCall<unknown>("/admin/api/set-redirect-uris", post({ client_id, redirect_uris, ...(expected_revision !== undefined ? { expected_revision } : {}) })),
  enrollments: (client_id: string) =>
    apiFetch(`/admin/api/enrollments?client_id=${encodeURIComponent(client_id)}`),
  issueEnrollment: (payload: Record<string, unknown>) => sessionCall<unknown>("/admin/api/enrollments", post(payload)),
  revokeEnrollment: (id: string) =>
    apiFetch("/admin/api/revoke-enrollment", { method: "POST", body: JSON.stringify({ id }) }),
  revokeGrant: (id: string) =>
    apiFetch("/admin/api/revoke-grant", { method: "POST", body: JSON.stringify({ id }) }),
  /** Where the calls of a key (its name) or an app (its client id) came from. */
  callerAddresses: (agent: string): Promise<CallerAddresses> => apiFetch(`/admin/api/requests/addresses?agent=${encodeURIComponent(agent)}`),
  requests: (page = 1, agent?: string) =>
    apiFetch(`/admin/api/requests?page=${page}${agent ? `&agent=${encodeURIComponent(agent)}` : ""}`),
  // /health answers 503 with {ok:false} while degraded; that body is still
  // what the status strip shows.
  health: () =>
    fetch(`${BASE}/health`, { credentials: "same-origin" }).then(async (r) => {
      const body = await r.json().catch(() => null);
      if (body === null || typeof body !== "object") throw new Error(`HTTP ${r.status}`);
      return body;
    }),
  stats: () => apiFetch("/admin/api/stats"),
  healthIndicators: () => apiFetch("/admin/api/health-indicators"),
  valueCard: () => apiFetch("/admin/api/value"),
  /** How many pages of each type and how many facts there are. */
  numbers: (signal?: AbortSignal): Promise<Numbers> => apiFetch("/admin/api/numbers", signal ? { signal } : undefined).then((n: Numbers) => { learnNames(n.names); return n; }),
  spendReport: (days: number) => apiFetch(`/admin/api/spend/report?days=${days}`),
  /** The current UTC month so far. */
  spendMonth: () => apiFetch("/admin/api/spend/report?month=1"),
  agentsSpend: () => apiFetch("/admin/api/agents/spend"),
  jobsWatch: (signal?: AbortSignal, kind?: string | null) =>
    apiFetch(kind ? `/admin/api/jobs/watch?kind=${encodeURIComponent(kind)}` : "/admin/api/jobs/watch", signal ? { signal } : undefined),
  office: (signal?: AbortSignal) => apiFetch("/admin/api/office", signal ? { signal } : undefined),
  timeseries: (days: number, signal?: AbortSignal) => apiFetch(`/admin/api/timeseries?days=${days}`, signal ? { signal } : undefined),
  graphHubs: (limit = 20, signal?: AbortSignal) => apiFetch(`/admin/api/graph/hubs?limit=${limit}`, signal ? { signal } : undefined),
  /** What the facts are about, by name. */
  factSubjects: (q: string, signal?: AbortSignal): Promise<Array<{ slug: string; facts: number }>> =>
    apiFetch(`/admin/api/subjects?${new URLSearchParams({ q })}`, signal ? { signal } : undefined).then((r: { subjects: Array<{ slug: string; facts: number }> }) => r.subjects),
  /** Of these facts, the ones that can be forgotten here. */
  forgettable: (ids: readonly string[], signal?: AbortSignal): Promise<string[]> =>
    apiFetch(`/admin/api/facts/forgettable?ids=${ids.join(",")}`, signal ? { signal } : undefined).then((r: { ids: number[] }) => r.ids.map(String)),
  forgetFact: (id: string) => sessionCall<ForgetAnswer>(`/admin/api/facts/${id}/forget`, post()),
  onboarding: (signal?: AbortSignal) => apiFetch("/admin/api/onboarding", signal ? { signal } : undefined),
  notifications: (all: boolean, page: { limit: number; cursor: string | null }, signal: AbortSignal | null): Promise<NotificationList> =>
    apiFetch(`/admin/api/notifications?${all ? "all=1&" : ""}limit=${page.limit}${page.cursor === null ? "" : `&cursor=${encodeURIComponent(page.cursor)}`}`, signal ? { signal } : undefined),
  /** One page of what Memrain set aside or the owner closed from Telegram (http/set-aside.ts). */
  setAside: (kind: SetAsideKind, cursor: string | null): Promise<SetAsidePage> =>
    apiFetch(`/admin/api/loops/set-aside?kind=${kind}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`),
  bringBack: (id: number) => apiFetch("/admin/api/loops/set-aside/bring-back", { method: "POST", body: JSON.stringify({ id }) }),
  /** The pages the owner purged, and letting one in again (http/purged-items.ts). */
  purged: (offset: number): Promise<PurgedPage> => apiFetch(`/admin/api/purged?offset=${offset}`),
  allowAgain: ({ source_id, slug }: PurgedItem) => apiFetch("/admin/api/purged/allow", { method: "POST", body: JSON.stringify({ source_id, slug }) }),
  /** The predictions in the notes (http/predictions.ts). */
  predictions: predictionCalls("/admin/api/predictions", sessionCall),
  /** One page of the owner's own open promises (http/promises.ts), and the answer to one. */
  promises: (ask: PromiseAsk, signal?: AbortSignal): Promise<PromisePage> => apiFetch(`/admin/api/loops/promises?${promisesQuery(ask)}`, signal ? { signal } : undefined),
  actOnPromise: (id: number, action: PromiseAction, days?: number, answer?: string | null): Promise<PromiseResult> =>
    apiFetch("/admin/api/loops/promises/act", { method: "POST", body: JSON.stringify({ id, action, days, answer }) }),
  notificationSummary: (signal?: AbortSignal) => apiFetch("/admin/api/notifications/summary", signal ? { signal } : undefined),
  markNotificationsRead: (ids: number[] | "all") =>
    apiFetch("/admin/api/notifications/read", { method: "POST", body: JSON.stringify(ids === "all" ? { all: true } : { ids }) }),
  notificationChannels: (signal?: AbortSignal) => apiFetch("/admin/api/notifications/channels", signal ? { signal } : undefined),
  addNotificationChannel: (body: { type: "slack" | "teams" | "google_chat"; url: string; label?: string; kinds: "all" | "health"; recovery: boolean }) =>
    apiFetch("/admin/api/notifications/channels", { method: "POST", body: JSON.stringify(body) }),
  updateNotificationChannel: (id: number, patch: { kinds?: "all" | "health"; recovery?: boolean; label?: string }) =>
    apiFetch("/admin/api/notifications/channels/update", { method: "POST", body: JSON.stringify({ id, ...patch }) }),
  removeNotificationChannel: (id: number) =>
    apiFetch("/admin/api/notifications/channels/remove", { method: "POST", body: JSON.stringify({ id }) }),
  testNotificationChannel: (id: number) =>
    apiFetch("/admin/api/notifications/channels/test", { method: "POST", body: JSON.stringify({ id }) }),
  digestDestinations: (): Promise<DigestDestinations> => apiFetch("/admin/api/digest/destinations"),
  setDigestDestination: (id: number, on: boolean): Promise<DigestDestinations> =>
    apiFetch("/admin/api/digest/destinations", { method: "POST", body: JSON.stringify({ id, on }) }),
  setDigestChannel: (channelId: number, on: boolean): Promise<DigestDestinations> =>
    apiFetch("/admin/api/digest/destinations/channel", { method: "POST", body: JSON.stringify({ channel_id: channelId, on }) }),
  setDigestEmail: (address: string | null): Promise<DigestDestinations> =>
    apiFetch("/admin/api/digest/destinations/email", { method: "POST", body: JSON.stringify({ address }) }),
  digestWanted: (): Promise<DigestWanted> => apiFetch("/admin/api/digest/wanted"),
  setDigestWanted: (on: boolean): Promise<DigestWanted> => apiFetch("/admin/api/digest/wanted", { method: "POST", body: JSON.stringify({ on }) }),
  digestAdvice: (): Promise<DigestAdvice> => apiFetch("/admin/api/digest/advice"),
  setDigestAdvice: (change: { on?: boolean; language?: string | null }): Promise<DigestAdvice> =>
    apiFetch("/admin/api/digest/advice", { method: "POST", body: JSON.stringify(change) }),
  digestItem: (ref: string): Promise<{ item: DigestItem }> => apiFetch(`/admin/api/digest/item/${encodeURIComponent(ref)}`),
  actOnDigestItem: (ref: string, action: "done" | "not_needed" | "later" | "reopen", days?: number, answer?: string | null): Promise<{ item: DigestItem; result: string }> =>
    apiFetch(`/admin/api/digest/item/${encodeURIComponent(ref)}`, { method: "POST", body: JSON.stringify({ action, days, answer }) }),
  evalCandidates: (page: { limit: number; cursor: string | null }, signal: AbortSignal | null): Promise<EvalCandidateList> =>
    apiFetch(`/admin/api/eval/candidates?limit=${page.limit}${page.cursor === null ? "" : `&cursor=${encodeURIComponent(page.cursor)}`}`, signal ? { signal } : undefined),
  evalPreview: (target: { candidate_id: number } | { query: string }) =>
    apiFetch("/admin/api/eval/preview", { method: "POST", body: JSON.stringify(target) }),
  evalLabel: (payload: Record<string, unknown>) =>
    apiFetch("/admin/api/eval/label", { method: "POST", body: JSON.stringify(payload) }),
  evalDismiss: (candidate_id: number) =>
    apiFetch("/admin/api/eval/dismiss", { method: "POST", body: JSON.stringify({ candidate_id }) }),
};

export { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
export type { PasskeyResponse } from "./lib/passkey-fetch.ts";

// Security-page calls need a session: a 401 there means it ended, so they go
// to sign-in like apiFetch does, but keep the typed code (reauth_required,
// cooldown with its end time) instead of flattening it to a message.
async function sessionCall<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    adminSession.ended();
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}

function post(body: unknown = {}): RequestInit {
  return { method: "POST", body: JSON.stringify(body) };
}

// The grant editor keeps typed codes (grant_conflict with the current grant,
// plan_changed, reauth_required) so it can offer the right recovery.
export const grantApi = {
  clientGrant: (client_id: string) =>
    sessionCall<{ grant: ClientGrant; sources: GrantSource[] }>(`/admin/api/client-grant?client_id=${encodeURIComponent(client_id)}`),
  preview: <T>(payload: Record<string, unknown>) => sessionCall<T>("/admin/api/rescope-client", post(payload)),
  apply: (payload: Record<string, unknown>) => sessionCall("/admin/api/rescope-client", post(payload)),
};

export const passkeyApi = {
  status: () => passkeyFetch<{ available?: boolean; reason?: string }>("/admin/api/passkey/status"),
  redeem: (token: string) => passkeyFetch("/admin/api/passkey/enroll/redeem", post({ token })),
  recovery: (code: string) => passkeyFetch("/admin/api/passkey/recovery", post({ code })),
  registerOptions: () => passkeyFetch<{ optionsJSON?: unknown }>("/admin/api/passkey/register/options", post()),
  registerVerify: (response: unknown, label: string) =>
    passkeyFetch<{ recovery_codes?: string[] }>("/admin/api/passkey/register/verify", post({ response, label })),
  loginOptions: () => passkeyFetch<{ optionsJSON?: unknown }>("/admin/api/passkey/login/options", post()),
  loginVerify: (response: unknown) => passkeyFetch<{ notices?: number }>("/admin/api/passkey/login/verify", post({ response })),
  reauthOptions: () => passkeyFetch<{ optionsJSON?: unknown }>("/admin/api/passkey/reauth/options", post()),
  reauthVerify: (response: unknown) => passkeyFetch("/admin/api/passkey/reauth/verify", post({ response })),
  // Session-side registration ("Add another passkey") needs fresh re-auth.
  sessionRegisterOptions: () => sessionCall<{ optionsJSON?: unknown }>("/admin/api/passkey/register/options", post()),

  passkeys: () => sessionCall<PasskeyList>("/admin/api/passkeys"),
  rename: (id: string, label: string) => sessionCall("/admin/api/passkeys/rename", post({ id, label })),
  revoke: (id: string, confirmLast = false) =>
    sessionCall("/admin/api/passkeys/revoke", post(confirmLast ? { id, confirm_last: true } : { id })),
  regenerateCodes: () => sessionCall<{ recovery_codes: string[] }>("/admin/api/recovery-codes/regenerate", post()),
  mintSetupLink: (ttl_hours?: number) =>
    sessionCall<{ url: string; expires_at: string }>("/admin/api/setup-links", post(ttl_hours === undefined ? {} : { ttl_hours })),
  events: (limit = 20) => sessionCall<unknown>(`/admin/api/security/events?limit=${limit}`),
  notices: () => passkeyFetch<unknown>("/admin/api/security/notices"),
  ackNotices: () => sessionCall<{ acknowledged?: number; refused?: number }>("/admin/api/security/notices/ack", post()),
};

export interface PasskeyRow {
  id_hint?: string;
  id: string;
  label: string;
  device_type: "singleDevice" | "multiDevice";
  backed_up: boolean;
  created_at: string;
  last_used_at: string | null;
  created_via: string;
  in_cooldown: boolean;
}

export interface PasskeyList {
  passkeys: PasskeyRow[];
  recovery_codes_left: number;
  single_device_only_warning: boolean;
  session_in_cooldown: boolean;
  cooldown_until?: string | null;
}

export interface AuthEvent {
  id: number | string;
  at: string;
  event: string;
  outcome: "ok" | "fail";
  reason?: string | null;
  via?: string | null;
  credential?: string | null;
  client_key?: string | null;
  user_agent?: string | null;
  notice?: boolean;
  noticed_at?: string | null;
  ackable?: boolean;
}
