import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import { adminSession } from "./lib/return-to.ts";
import type { HistoryChoice, HistoryState, OlderMail } from "./lib/history.ts";
import type {
  ConnectPlacementBody,
  PlacementPreview,
  ConnectorsReport,
  ConnectorFactsView,
  ContactsLook,
  DaemonsReport,
  HoldDecisionStatus,
  LinksReview,
  NightAnswer,
  NightList,
  QuestionAction,
  SavedQuestionList,
  StatementsReview,
  PausedSpendPath,
  PeopleReview,
  PersonDecisionStatus,
  RowHoldDecisionStatus,
  TrustDecisionStatus,
  TrustProposal,
  WriteGateHold,
  TelegramBotView,
  TelegramChatView,
  TelegramReport,
  EmailReport,
  VoicenotesEventView,
  VoicenotesOutcome,
  WebhookStatusView,
  WebhooksReport,
  WebhookUrlResult,
  WriteGateRowHold,
} from "./lib/automation.ts";

// Calls behind the Connections, Autonomy and Approvals pages. A 401 means the
// session ended, so it goes to sign-in like every panel call; any other
// refusal keeps its code and body (ApiError) for the page to put into words.
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    adminSession.ended();
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}

/** Sends a decision. A 404 or 409 still carries a status the page explains; only other failures throw. */
async function decide<S extends string, B = unknown>(path: string, body: unknown): Promise<{ status: S } & B> {
  const r = await passkeyFetch<{ status?: S } & B>(path, post(body));
  if (r.status === 401) {
    adminSession.ended();
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  if (r.body.status) return r.body as { status: S } & B;
  return expectOk(r) as never;
}

const post = (body: unknown = {}): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/** `?a=1&b=2` for the set, non-empty values, or nothing. */
function listQuery(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s === "" ? "" : `?${s}`;
}
const account = (id: string, action: string) => `/admin/api/connectors/accounts/${encodeURIComponent(id)}/${action}`;
const provider = (id: string, action: string) => `/admin/api/connectors/${encodeURIComponent(id)}/${action}`;

export const automationApi = {
  /** The Connections report with one page of accounts (50 unless `limit` says otherwise), optionally narrowed by `q`. */
  connectors: (page: { q?: string; limit?: number; cursor?: string | null } = {}) =>
    call<ConnectorsReport>(`/admin/api/connectors${listQuery(page)}`),
  /** Only the accounts that wait for the owner, from the whole list. */
  connectorsNeedingYou: (page: { limit?: number; cursor?: string | null } = {}) =>
    call<ConnectorsReport>(`/admin/api/connectors${listQuery({ ...page, attention: 1 })}`),
  /** `accountId` for a Reconnect: the server then renews that row only. */
  /** `placement` only for a source in no collection (collections mode); a widening one needs a step-up: wrap in withReauth. */
  startConnect: (providerId: string, sourceId: string, services: string[], accountId?: string, placement?: ConnectPlacementBody) =>
    call<{ authorize_url: string; expires_at: string }>(provider(providerId, "start"), post({
      source_id: sourceId, services, ...(accountId === undefined ? {} : { account_id: accountId }), ...(placement ?? {}),
    })),
  /** Who would gain `sourceId` in `collectionId`, and the revision to apply it at. Writes nothing. */
  previewPlacement: (sourceId: string, collectionId: string) =>
    call<{ diff: PlacementPreview }>(`/admin/api/sources/${encodeURIComponent(sourceId)}/place`, post({ collection_id: collectionId, dry_run: true })),
  /** Places the source at the previewed revision; a widening one needs a step-up: wrap in withReauth. */
  placeSource: (sourceId: string, collectionId: string, expectedRevision: number) =>
    call<{ diff: PlacementPreview }>(`/admin/api/sources/${encodeURIComponent(sourceId)}/place`, post({ collection_id: collectionId, expected_revision: expectedRevision })),
  /** The provider's organization-wide approval page. Needs a passkey step-up: the caller wraps it in withReauth. */
  adminConsent: (providerId: string) =>
    call<{ consent_url: string; expires_at: string }>(provider(providerId, "admin-consent"), { headers: { Accept: "application/json" } }),
  /** `tenant` only for a provider with tenants; the server refuses one for any other. */
  /** `confirmReplace` lets another app id replace the one connected accounts renew with; they must reconnect. */
  /** Without `secretEndsOn` the new secret has no end date. */
  saveClient: (providerId: string, clientId: string, clientSecret: string, tenant?: string, secretEndsOn = "", confirmReplace = false) =>
    call<{ ok: true }>(provider(providerId, "client"), post({
      client_id: clientId, client_secret: clientSecret, ...(tenant === undefined ? {} : { tenant }),
      ...(secretEndsOn === "" ? {} : { secret_ends_on: secretEndsOn }), ...(confirmReplace ? { confirm_replace: true } : {}),
    })),
  /** The day the saved app's secret ends, without the secret; null clears it. */
  setSecretEnds: (providerId: string, day: string | null) =>
    call<{ ok: true }>(provider(providerId, "client/secret-ends"), post({ secret_ends_on: day })),
  /** `confirmReplace` removes an app connected accounts renew with; they must reconnect. */
  deleteClient: (providerId: string, confirmReplace = false) =>
    call<{ ok: true; deleted: boolean }>(provider(providerId, "client/delete"), post(confirmReplace ? { confirm_replace: true } : {})),
  saveApiKey: (providerId: string, sourceId: string, services: string[], apiKey: string, placement?: ConnectPlacementBody) =>
    call<{ ok: true }>(provider(providerId, "key"), post({ source_id: sourceId, services, api_key: apiKey, ...(placement ?? {}) })),
  setSync: (id: string, on: boolean) => call<{ ok: true; enabled: boolean }>(account(id, on ? "enable" : "disable"), post()),
  disconnect: (id: string, confirmLabel: string) =>
    call<{ ok: true; revoked: boolean; credential_kept: boolean }>(account(id, "disconnect"), post({ confirm_label: confirmLabel })),
  /** The paths the account components in components/account/ use, for the owner's transport (OWNER_CALLS). */
  accountGet: <T>(id: string, path: string) => call<T>(account(id, path)),
  accountSend: <T>(id: string, path: string, body: unknown) => call<T>(account(id, path), post(body)),
  retryHeld: (id: string) => call<{ ok: true; retried: number }>(account(id, "retry-held"), post()),
  addSource: (id: string, kind: string, ownerOnly: boolean) =>
    call<{ ok: true; id: string }>("/admin/api/connectors/sources", post({ id, kind, ...(ownerOnly ? { owner_only: true } : {}) })),
  /** A POST, because the look can renew the account's sign-in. `revision` names the account as it was looked at. */
  contacts: (id: string) => call<{ preview: ContactsLook; revision: string }>(account(id, "contacts/preview"), post()),
  /** Confirms what the look showed and switches the sync on, both or neither. */
  confirmContacts: (id: string, planHash: string, revision: string) =>
    call<{ ok: true; enabled: true }>(account(id, "contacts"), post({ plan_hash: planHash, revision })),
  /** Any account's daily caps, whoever connected it; only the caps that change. */
  setCaps: (id: string, caps: { spend_cap_usd_daily?: number; item_cap_daily?: number }) =>
    call<{ ok: true; spend_cap_usd_daily: number; item_cap_daily: number }>(`/admin/api/connectors/${encodeURIComponent(id)}/caps`, {
      method: "PATCH", body: JSON.stringify(caps),
    }),
  /** Fact extraction on one account: the switch, its cap, a priced dry run and why turning it on is refused. */
  facts: (id: string) => call<ConnectorFactsView>(account(id, "facts")),
  /** Turning it on or raising its cap needs a passkey step-up: the caller wraps it in withReauth. */
  setFacts: (id: string, body: { enable: true; cap_usd: number; documents: boolean } | { enable: false }) =>
    call<{ ok: true; facts_extraction: boolean; facts_cap_usd_daily: number }>(account(id, "facts"), post(body)),
  history: (id: string) => call<HistoryState>(account(id, "history")),
  /** Counts what a longer mail history adds. A long count answers `done: false` with what it has so far: ask again. */
  countOlder: (id: string, days: number) => call<OlderMail>(account(id, "history/preview"), post({ days })),
  /** Loading more needs a passkey step-up: the caller wraps it in withReauth. */
  setHistory: (id: string, choice: HistoryChoice) =>
    call<{ ok: true; days: number; keep_days: number | null }>(account(id, "history"), post(choice)),

  webhooks: () => call<WebhooksReport>("/admin/api/webhooks"),
  generateWebhook: (integration: string, sourceId: string) =>
    call<WebhookUrlResult>(`/admin/api/webhooks/${encodeURIComponent(integration)}/generate`, post({ source_id: sourceId })),
  voicenotesEvents: () => call<{ events: VoicenotesEventView[] } & VoicenotesOutcome>("/admin/api/webhooks/voicenotes/events"),
  /** The link in use. Needs a passkey step-up, as making one does. */
  webhookLink: (integration: string) => call<Omit<WebhookUrlResult, "status">>(`/admin/api/webhooks/${encodeURIComponent(integration)}/link`, post()),
  rotateWebhook: (integration: string) => call<WebhookUrlResult>(`/admin/api/webhooks/${encodeURIComponent(integration)}/rotate`, post()),
  revokeWebhook: (integration: string) => call<{ ok: true; status: WebhookStatusView }>(`/admin/api/webhooks/${encodeURIComponent(integration)}/revoke`, post()),

  email: () => call<EmailReport>("/admin/api/email"),
  /** Needs a passkey step-up: the caller wraps it in withReauth. */
  saveEmailPassword: (password: string) => call<{ ok: true }>("/admin/api/email/password", post({ password })),
  removeEmailPassword: () => call<{ ok: true; removed: boolean }>("/admin/api/email/password/remove", post()),
  testEmail: (to?: string) => call<{ ok: true; to: string }>("/admin/api/email/test", post(to ? { to } : {})),
  telegram: (refresh = false) => call<TelegramReport>(`/admin/api/telegram${refresh ? "?refresh=1" : ""}`),
  telegramChats: (cursor: string) =>
    call<{ chats: TelegramChatView[]; total: number; next_cursor: string | null }>(`/admin/api/telegram/chats?cursor=${encodeURIComponent(cursor)}`),
  saveTelegramToken: (token: string) => call<{ ok: true; bot: TelegramBotView }>("/admin/api/telegram/token", post({ token })),
  telegramSettings: (s: { enabled?: boolean; notify?: boolean }) => call<{ ok: true; bot: TelegramBotView }>("/admin/api/telegram/settings", post(s)),
  connectTelegram: () => call<{ ok: true; bot: TelegramBotView }>("/admin/api/telegram/connect", post()),
  disconnectTelegram: () => call<{ ok: true; warning: string | null; bot: TelegramBotView }>("/admin/api/telegram/disconnect", post()),
  forgetTelegram: () => call<{ ok: true; warning: string | null }>("/admin/api/telegram/forget", post()),
  linkTelegram: () => call<{ deep_link: string; mark: string; expires_at: string }>("/admin/api/telegram/link", post()),
  confirmTelegramChat: (chatId: string, check?: string) => call<{ ok: true; chats: TelegramChatView[] }>("/admin/api/telegram/chats/confirm", post({ chat_id: chatId, check })),
  rejectTelegramChat: (chatId: string) => call<{ ok: true; chats: TelegramChatView[] }>("/admin/api/telegram/chats/reject", post({ chat_id: chatId })),
  unlinkTelegramChat: (chat: { chat_id: string } | { link_id: string }) => call<{ ok: true; chats: TelegramChatView[] }>("/admin/api/telegram/chats/unlink", post(chat)),
  testTelegram: () => call<{ ok: true; sent: number }>("/admin/api/telegram/test", post()),

  daemons: () => call<DaemonsReport>("/admin/api/daemons"),
  controlDaemon: (action: "pause" | "resume" | "enable" | "disable", daemon: string, reason?: string) =>
    call<{ ok: true }>("/admin/api/daemons/control", post({ action, daemon, ...(reason ? { reason } : {}) })),
  pausedSpend: () => call<{ paths: PausedSpendPath[] }>("/admin/api/spend/paused"),
  resumeSpend: (path: string) => call<{ ok: true; resumed: boolean }>("/admin/api/spend/resume", post({ path })),

  holds: (status: "open" | "all") => call<{ holds: WriteGateHold[] }>(`/admin/api/write-gate/holds?status=${status}`),
  decideHold: async (id: number, decision: "approve" | "reject") =>
    (await decide<HoldDecisionStatus>(`/admin/api/write-gate/holds/${id}/decide`, { decision })).status,
  /** One page of the people without a page, most named first, optionally narrowed by `q`. */
  peopleReview: (page: { q?: string; limit?: number; cursor?: string | null } = {}) => call<PeopleReview>(`/admin/api/review/people${listQuery(page)}`),
  /** The sources pages about people may be saved in: only you read them. */
  peopleSources: (now: string) => call<{ sources: string[]; problem: string | null }>(`/admin/api/review/people/sources?now=${encodeURIComponent(now)}`),
  decidePerson: (slug: string, decision: "approve" | "reject") =>
    decide<PersonDecisionStatus, { blocked?: PeopleReview["blocked"] }>("/admin/api/review/people/decide", { slug, decision }),
  statementsReview: () => call<StatementsReview>("/admin/api/review/conflicts"),
  bothRight: async (id: number) => (await decide<"dismissed" | "not_found">(`/admin/api/review/conflicts/${id}/dismiss`, {})).status,
  nightList: () => call<NightList>("/admin/api/review/night"),
  answerNight: (id: number, action: "keep" | "undo", version?: number) => call<{ results: NightAnswer[] }>("/admin/api/review/night", post({ id, action, version })),
  savedQuestions: () => call<SavedQuestionList>("/admin/api/review/questions"),
  changeQuestion: (action: QuestionAction, question: string) => call<SavedQuestionList>("/admin/api/review/questions", post({ action, question })),
  linksReview: () => call<LinksReview>("/admin/api/review/links"),
  dismissLink: async (id: number) => (await decide<"dismissed" | "not_found">(`/admin/api/review/links/${id}/dismiss`, {})).status,
  /** One page of the proposals, oldest first, optionally narrowed by `q`. */
  trustProposals: (status: "pending" | "all", page: { q?: string; limit?: number; cursor?: string | null } = {}) =>
    call<{ proposals: TrustProposal[]; next_cursor: string | null }>(`/admin/api/trust/proposals${listQuery({ status, ...page })}`),
  decideTrustProposal: async (id: number, decision: "accept" | "reject") =>
    (await decide<TrustDecisionStatus>(`/admin/api/trust/proposals/${id}/decide`, { decision })).status,
  rowHolds: (status: "held" | "all", page: { q?: string; limit?: number; cursor?: string | null } = {}) =>
    call<{ holds: WriteGateRowHold[]; total: number; next_cursor: string | null }>(`/admin/api/write-gate/rows${listQuery({ status, ...page })}`),
  /** `target_id` is null when a release stored nothing. */
  decideRowHold: (id: number, decision: "release" | "drop") =>
    decide<RowHoldDecisionStatus, { target_id?: string | null }>(`/admin/api/write-gate/rows/${id}/decide`, { decision }),
};
