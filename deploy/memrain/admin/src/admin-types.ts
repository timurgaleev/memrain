// Response shapes of the plain admin JSON routes (http/admin-api.ts). These
// are the panel's own routes, so they are typed rather than guarded field by
// field; tool results go through lib/tool-result.ts instead.
import type { DigestState } from "./lib/automation.ts";

export interface FullStats {
  health: {
    /** The three chunk figures are null when the scan failed: not checked, not zero. */
    embed_coverage_pct: number | null;
    embeddable_chunks: number | null;
    embedded_chunks: number | null;
    lag_seconds: number | null;
    queue_depth: number;
    failed_jobs_24h: number;
  } | null;
  counts: {
    documents: number;
    pages: number;
    chunks: number;
    facts?: number;
    entities?: number;
    links?: number;
  } | null;
}

export interface HealthBody {
  ok: boolean;
  version?: string;
  maintenance?: boolean;
  [k: string]: unknown;
}

export interface Stats {
  connected_agents?: number;
  active_tokens?: number;
  active_api_keys?: number;
  requests_today?: number;
}

export interface HealthIndicators {
  access_ending_7d: number;
  error_rate_24h: number;
}

export interface SpendGroup {
  key: string | null;
  calls: number;
  usd: number;
  input_tokens: number;
  output_tokens: number;
  /** Calls without a known cost; an older server sends none. */
  unknown_calls?: number;
}

export interface SpendReport {
  since: string;
  days: number;
  total_usd: number;
  calls: number;
  by_model: SpendGroup[];
  by_operation: SpendGroup[];
  by_client: SpendGroup[];
  outcomes: SpendGroup[];
  latency?: { operation: string; calls: number; p50_ms: number; p95_ms: number }[];
  coverage: {
    unpriced_calls: number;
    unpriced_models: string[];
    no_usage_calls: number;
    tokens_unrecorded_calls: number;
    /** Each call of the two kinds above once; an older server sends none. */
    unknown_calls?: number;
  };
  today: {
    brain_usd: number;
    spent_usd: number;
    set_aside_usd: number;
    brain_cap_usd: number | null;
    cycle_usd: number;
    cycle_cap_usd: number | null;
  };
}

/** Calls of the report whose cost is not known, or only in part: `total_usd` leaves it out. */
export const unknownCost = (r: SpendReport): number =>
  r.coverage.unknown_calls ?? r.coverage.unpriced_calls + r.coverage.no_usage_calls;

export interface AgentSpendRow {
  client_id: string;
  client_name: string | null;
  cap_usd_per_day: number | string | null;
  spent_cents_today: number | string;
  pending_cents: number | string;
}

export interface AgentUsageRow {
  auth_type: "oauth" | "api_key";
  id: string;
  name: string;
  status: string;
  usage: { requests_today: number; total_requests: number; last_used_at: string | null };
}

export interface OfficeSnapshot {
  workers: { name: string; enabled: boolean; running: boolean }[];
  clients: { id: string; display_name: string; last_seen: string | null }[];
}

export interface JobsWatch {
  counts: { status: string; n: number }[];
  recent: {
    id: string;
    kind: string;
    status: string;
    retry_count: number;
    error_code: string | null;
    created_at: string;
    finished_at: string | null;
  }[];
}

export interface FeedEvent {
  agent: string;
  operation: string;
  latency_ms: number;
  status: string;
  timestamp: string;
  kind?: "tool" | "job";
  phase?: "start" | "end";
  writes?: boolean;
}

/**
 * Fraction of today's cap an agent has committed, or null when it has no cap or one of zero (`paidOff`).
 * Live reservations count, as they do when the budget is enforced.
 */
export function capUse(row: AgentSpendRow): number | null {
  const cap = Number(row.cap_usd_per_day);
  if (!Number.isFinite(cap) || cap <= 0) return null;
  const committed = (Number(row.spent_cents_today) + Number(row.pending_cents)) / 100;
  return Number.isFinite(committed) ? committed / cap : null;
}

/** A cap of zero refuses every paid call; it is not the same as no cap. */
export const paidOff = (row: AgentSpendRow): boolean => row.cap_usd_per_day !== null && Number(row.cap_usd_per_day) === 0;

// GET /admin/api/timeseries (core/admin-timeseries.ts). Per-day arrays hold one
// entry per bucket, in bucket order; days are UTC.
export interface TsTotals {
  requests: number; errors: number; searches: number;
  usd: number; priced_calls: number; unpriced_calls: number;
  pages_created: number; page_edits: number; facts_added: number;
}

export interface AdminTimeseries {
  days: 7 | 30 | 90;
  since: string;
  generated_at: string;
  buckets: string[];
  requests: { day: string; requests: number; errors: number }[];
  searches: { day: string; searches: number }[];
  spend: { day: string; usd: number; priced_calls: number; unpriced_calls: number; by_model: Record<string, number> }[];
  spend_models: { key: string; label: string }[];
  content: { day: string; pages_created: number; page_edits: number; facts_added: number }[];
  corpus_now: { pages: number; facts: number };
  top_tools: { operation: string; calls: number; errors: number }[];
  top_agents: { id: string; agent: string; calls: number }[];
  totals: TsTotals;
  /** The equal-length window just before; searches cover completed days only. */
  previous: TsTotals;
  request_log: { db_enabled: boolean; rows_in_window: number; retention_days: number | null };
  brain_cap_usd: number | null;
}

// GET /admin/api/graph/hubs (core/links.ts graphHubs)
export interface GraphHubs {
  hubs: { slug: string; title: string | null; type: string; in_degree: number; out_degree: number; degree: number }[];
  linked_pages: number;
  total_links: number;
  total_pages: number;
}

// GET /admin/api/onboarding
export interface OnboardingStatus {
  mcp_url: string;
  public_url_set: boolean;
  steps: {
    credential: { done: boolean };
    agent_connected: { done: boolean; last_seen: string | null };
    first_page: { done: boolean; pages: number };
    first_search: { done: boolean; source: "agent" | "any" | null };
    spend_limit: { done: boolean };
    source: { done: boolean; accounts: number };
    ask: { done: boolean };
    alerts: { done: boolean };
    passkeys: { done: boolean; count: number };
  };
  /** When the checklist was first read and each owner step first done; `setup_minutes` once all six are. */
  timing: {
    started_at: string | null;
    first_done: Partial<Record<"spend_limit" | "source" | "ask" | "alerts" | "passkeys" | "agent_connected", string>>;
    setup_minutes: number | null;
  };
}

// GET /admin/api/notifications/summary — the sidebar badge.
export interface NotificationSummary {
  open: number;
  unread: number;
  by_kind: Record<string, number>;
}

// One owner notification: a pointer to a problem, never its text.
export interface AdminNotification {
  id: number;
  source_id: string;
  kind: string;
  ref: string;
  /** What it is about in words, where the server knows them (lib/notifications.ts refLabel for the rest). */
  label: string | null;
  link: string;
  hint: string;
  created_at: string;
  reopened_at: string | null;
  resolved_at: string | null;
  read_at: string | null;
  generation: number;
  deliveries: NotificationDelivery[];
}

// One channel's delivery of a notification's current incident.
export interface NotificationDelivery {
  channel_id: number;
  channel_type: NotificationChannelType;
  event: "alert" | "recovery";
  state: "pending" | "delivered" | "failed" | "cancelled";
  attempts: number;
  delivered_at: string | null;
  error: string | null;
}

export type NotificationChannelType = "webhook" | "telegram" | "slack" | "teams" | "google_chat";

export type DigestDestinationState = "active" | "paused" | "failing";

// GET /admin/api/digest/destinations: where the owner's morning digest goes (http/digest-routes.ts).
export interface DigestDestinations {
  /** The owner's confirmed Telegram chats. */
  destinations: Array<{ id: number; type: "telegram"; label: string; state: DigestDestinationState; last_error: string | null }>;
  /** Every Slack, Teams and Google Chat channel; `destination` once it was ticked. */
  channels: Array<{ id: number; type: "slack" | "teams" | "google_chat"; label: string; destination: { id: number; state: DigestDestinationState; last_error: string | null } | null }>;
  email: { id: number; address: string; state: DigestDestinationState; last_error: string | null } | null;
  /** The email transport is set up (Sources → Channels → Email). */
  email_configured: boolean;
}

/** GET/POST /admin/api/digest/wanted: whether you want your morning digest. */
export interface DigestWanted {
  /** The digest is switched on under Features. */
  available: boolean;
  on: boolean;
}

/** GET/POST /admin/api/digest/advice: Today's priorities in the morning digest. */
export interface DigestAdvice {
  /** The brain writes it when it is wanted. */
  available: boolean;
  on: boolean;
  /** A two-letter code; null: the language you speak. */
  language: string | null;
}

// GET/POST /admin/api/digest/item/<ref>.
export interface DigestItem {
  n: number;
  name: string | null;
  title: string;
  loop_type: string;
  opened_at: string;
  due_at: string | null;
  status: "open" | "done" | "dropped" | string;
  can_change: boolean;
  can_undo: boolean;
  /** The answer in force, which an Undo names (http/digest-routes.ts). */
  answer: string | null;
  /** Put off with Later until then; null when it is not. */
  postponed_until: string | null;
  /** The mail, chat or meeting it came from, when it has a link. */
  source_url?: string;
}

// GET /admin/api/notifications/channels: never a URL, only its host.
export interface NotificationChannel {
  id: number;
  type: NotificationChannelType;
  label: string;
  kinds: "all" | "health";
  recovery: boolean;
  url_host: string | null;
  created_at: string;
  pending: number;
  failed: number;
  last_error: string | null;
  working: boolean;
}

export interface NotificationChannelList {
  channels: NotificationChannel[];
  external: boolean;
}

// GET /admin/api/notifications
export interface NotificationList {
  summary: NotificationSummary;
  webhook: { state: "off" | "refused" | "on" };
  // Whether a channel other than Telegram can send: a lost Telegram webhook reaches the owner only that way.
  external_delivery: boolean;
  // The owner's own morning digest: whether it goes out, where, and when.
  digest: DigestState;
  /** How many there are over all pages. */
  total: number;
  next_cursor: string | null;
  notifications: AdminNotification[];
}

export interface EvalCandidate {
  id: number;
  captured_at: string;
  tool_name: string;
  query: string;
  scrubbed: boolean;
  result_count: number;
}

export interface EvalLabelCounts {
  dev: number;
  sealed: number;
  target: number;
}

export interface EvalCandidateList {
  candidates: EvalCandidate[];
  /** How many wait over all pages. */
  total: number;
  next_cursor: string | null;
  labels: EvalLabelCounts;
  capture: { enabled: boolean; scrub: boolean };
}

export interface EvalPreview {
  query: string;
  results: { document_id: string; source_path: string; title: string | null; snippet: string }[];
}
