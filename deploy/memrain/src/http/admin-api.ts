/**
 * http/admin-api.ts — admin data endpoints (increment A2).
 *
 * The `/admin/api/*` data routes the admin SPA reads, on Bun.serve: the brain
 * stats plus credential management (Agents page), which wraps the same OAuth
 * provider + PAT store the `auth` CLI uses — a unified `agents` view over
 * oauth_clients + access_tokens with per-credential usage, PAT
 * mint/list/revoke, OAuth client register/revoke, and the per-client
 * token_ttl write side.
 *
 * EVERY route gates on `requireAdmin` itself — the public bearer guard exempts
 * `/admin*`, so there is no ambient protection here.
 */
import { ownNames } from "../core/kinds-report.ts";
import { countPagesByType } from "../core/pages.ts";
import { eligibleFactSql, factSubjects } from "../core/bounded-read.ts";
import { KEY_SHOWN_SQL, keyLabel, keyLabelSql, renameKey, revokeKey } from "../core/key-name.ts";
import { buildValueCard } from "../core/actions/value-card.ts";
import { callerIsOwner, readBrainAccess, type BrainAccess } from "../core/caller-access.ts";
import { effectiveReadSourceIds, effectiveTakesHolders } from "../core/auth-info.ts";
import { chatOwnerAccess } from "../core/chat/chat-access.ts";
import { OPERATOR_CHAT_OWNER } from "../core/chat/store.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { spendReport } from "../core/spend-report.ts";
import { adminTimeseries, AGENT_CALL, NOT_PANEL_ROW, type TimeseriesDays } from "../core/admin-timeseries.ts";
import { NO_TIMING, onboardingSteps, recordOnboardingTiming, type OnboardingStatus } from "../core/admin-onboarding.ts";
import { graphHubs } from "../core/links.ts";
import { requestLogDbEnabled } from "../mcp/request-log-db.ts";
import { requestLogRetentionDays } from "../core/request-log-retention.ts";
import { readCallerAddresses } from "../core/request-callers.ts";
import { callerLogEnabled } from "./request-caller.ts";
import { resolveIssuer } from "./oauth-metadata.ts";
import { patNameSpendConflict } from "../core/budget.ts";
import { assertCredentialScoped, scopeNewClient } from "../core/requester-scope.ts";
import { createHash, randomBytes } from "node:crypto";
import type { Storage } from "../core/storage.ts";
import type { Engine } from "../core/engine/interface.ts";
import { getSource, listSources } from "../core/sources.ts";
import { operationalHealth, sharedBrainHealth } from "../core/source-health.ts";
import {
  clientGrantSnapshot,
  GrantConflictError,
  GrantNotFoundError,
  GrantPlanChangedError,
  GrantReauthRequiredError,
  grantNotRevoked,
  GrantValidationError,
  isAllowedRedirectUri,
  InvalidTokenError,
  OAuthProvider,
  patGrantView,
  holdGrantSources,
  resolvePatGrant,
  unboundAllowed,
  validateTokenEndpointAuthMethod,
  oauthRequireLoginFromEnv,
} from "../core/oauth-provider.ts";
import type { GrantChange, TenantMode } from "../core/oauth-provider.ts";
import { membersAllow } from "../core/members.ts";
import { isToolList, isToolSurface, NEW_KEY_TOOL_LIST } from "../mcp/surface.ts";
import { isTrustTier } from "../core/trust-tier.ts";
import { normalizeScopesInput } from "../core/scope.ts";
import { isSameOriginPost } from "./same-origin.ts";
import { handleAdminTool } from "./admin-tool.ts";
import { handleFactForget, isForgetPath } from "./fact-forget.ts";
import { pageDownload } from "./page-download.ts";
import { defaultConnectorDeps, handleAdminConnectors } from "./admin-connectors.ts";
import { handleAdminNotifications } from "./admin-notifications.ts";
import { handleAdminDigest } from "./digest-routes.ts";
import { handleAdminWebhooks } from "./admin-webhooks.ts";
import { isValidKind } from "../core/jobs/handlers.ts";
import { classifyJobError } from "../core/jobs/error-classify.ts";
import { VOICENOTES_WEBHOOK_JOB_KIND, voicenotesErrorCode } from "../core/webhooks/voicenotes-job.ts";
import { handleAdminTelegram } from "./admin-telegram.ts";
import { handleAdminEmail } from "./admin-email.ts";
import { handlePredictions } from "./predictions.ts";
import { handlePromises } from "./promises.ts";
import { handleAdminKinds } from "./admin-kinds.ts";
import { handlePurgedItems } from "./purged-items.ts";
import { handleSetAside } from "./set-aside.ts";
import { promiseCounts } from "../core/loops/counts.ts";
import { handleAdminEval } from "./admin-eval.ts";
import { handleAdminApprovals } from "./admin-approvals.ts";
import { AGENT_ACTIONS_STEP_UP, handleAdminAgentActions, isAgentActionsPath } from "./admin-agent-actions.ts";
import { adminAccessNeedsStepUp, handleAdminAccess, isAdminAccessPath } from "./admin-access.ts";
import { AccessModelError } from "../core/collection-holders.ts";
import { handleUnreadSources, isUnreadSourcesPath } from "./admin-unread-sources.ts";
import { handleAdminCollections, isAdminCollectionsPath } from "./admin-collections.ts";
import { handleAdminSettings, isAdminSettingsPath } from "./admin-settings.ts";
import { handleAdminWorks, isAdminWorksPath } from "./admin-works.ts";
import { handleAdminSearchLanes, isAdminSearchLanesPath } from "./admin-search-lanes.ts";
import { handleAdminAutonomy } from "./admin-autonomy.ts";
import { handleAdminOffice } from "./admin-office.ts";
import { handleChatApi } from "./chat-api.ts";
import { handleFeedbackApi } from "./feedback-api.ts";
import { operatorOwner } from "../core/chat/chat-service.ts";
import type { SonnetFn } from "../core/llm/sonnet.ts";
import { controlDaemon, daemonsStatus } from "../core/daemons/status.ts";
import { OperationError } from "../core/operation-error.ts";
import { applyCreationScope, CollectionError, parseCreationReads, type CreationReads } from "../core/collections.ts";
import type { RateLimiter } from "../mcp/rate_limit.ts";
import type { SearchOptions } from "../core/search/hybrid.ts";

export interface AdminApiDeps {
  storage: Storage;
  /** Session check from the AdminAuth instance (http/admin.ts). */
  requireAdmin: (req: Request) => boolean;
  /** End of the session's post-enroll cooldown, or null (http/admin.ts). */
  sessionCooldown?: (req: Request) => number | null;
  /** The configured external origin (MEMRAIN_PUBLIC_URL), for the same-origin check. */
  publicUrl?: string;
  /** Bucket for the tool route's embedding calls (tests inject their own). */
  toolLimiter?: RateLimiter;
  /** Hermetic query-embedder seam for the tool route (tests only). */
  embedQuery?: SearchOptions["embedQuery"];
  /** The live admin session's id, which a connector OAuth state is bound to. */
  adminSessionId?: (req: Request) => string | null;
  /** Fake model for the chat routes (tests only). */
  chatModel?: SonnetFn;
  /**
   * Whether the session holds a fresh passkey step-up (http/admin.ts). Unset:
   * every grant change that widens authority is refused.
   */
  sessionFresh?: (req: Request) => Promise<boolean>;
  /** Signs a grant plan with the admin secret (http/admin.ts). Unset: no grant apply. */
  signGrantPlan?: (canonical: string) => string;
  /** The static public bearer is configured; a source flag's reader list names it (core/source-flags.ts). */
  publicBearer?: boolean;
  /** Signals this process to restart (tests only; default: core/settings-boot.ts requestSelfRestart). */
  restartProcess?: () => void;
}

/**
 * On a team brain a member's call parameters (search text, slugs) are its own: the panel shows them only for the owner's
 * credentials and keys bound to nobody, unless access.owner_reads_members is on. So it is for where a call came from.
 */
async function callsHidden(engine: Engine): Promise<{ hideMembers: boolean; ownerMember: string | null }> {
  const panel = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
  const hideMembers = panel.isolation !== null && panel.isolation.closed.length > 0;
  return { hideMembers, ownerMember: hideMembers ? (await readBrainAccess(engine)).ownerMember : null };
}

/** Whether the log row's app is somebody else's, or signs somebody else in; `$at` is the owner's member id. */
const othersCallSql = (at: number): string => `EXISTS (
            SELECT 1 FROM access_tokens t WHERE t.name = mcp_request_log.token_name AND t.member_id IS DISTINCT FROM $${at} AND t.member_id IS NOT NULL
            UNION ALL SELECT 1 FROM oauth_clients c WHERE c.client_id = mcp_request_log.token_name AND c.member_id IS DISTINCT FROM $${at} AND c.member_id IS NOT NULL
            UNION ALL SELECT 1 FROM oauth_enrollments n WHERE n.client_id = mcp_request_log.token_name AND n.member_id IS DISTINCT FROM $${at} AND n.member_id IS NOT NULL)`;

/** The same for where it came from, by what the row itself says: also true once the app is gone. */
const othersAddressSql = (at: number): string =>
  `(CASE WHEN mcp_request_log.member_id IS NULL THEN ${othersCallSql(at)} ELSE mcp_request_log.member_id IS DISTINCT FROM $${at} END)`;

/** A client's grant as the editor reads it: the snapshot plus revision and labels. */
async function clientGrantView(engine: Engine, clientId: string): Promise<Record<string, unknown> | null> {
  const r = await engine.query<{
    client_id: string;
    client_name: string | null;
    profile: string | null;
    grant_revision: number | string;
    source_id: string | null;
    federated_read: string[] | null;
    bound_slug_prefixes: string[] | null;
    tenant_mode: string | null;
    scope: string | null;
    tool_surface: string | null;
    tool_list: string | null;
    budget_usd_per_day: unknown;
    min_trust: string | null;
  }>(
    `SELECT client_id, client_name, profile, grant_revision, source_id, federated_read, bound_slug_prefixes,
            tenant_mode, scope, tool_surface, tool_list, budget_usd_per_day, min_trust
       FROM oauth_clients WHERE client_id = $1 AND deleted_at IS NULL`,
    [clientId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    client_id: row.client_id,
    client_name: row.client_name ?? row.client_id,
    profile: row.profile,
    revision: Number(row.grant_revision),
    ...clientGrantSnapshot(row),
  };
}

const isIdList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

/**
 * The grant change a rescope body names. Every field is optional and omitted
 * means unchanged; `null` clears the fence, the budget or the trust floor.
 */
function parseGrantChange(body: Record<string, unknown>): GrantChange | string {
  const change: GrantChange = {};
  if (body.source !== undefined) {
    if (typeof body.source !== "string" || body.source.length === 0) return "source must be a source id";
    change.sourceId = body.source;
  }
  if (body.read !== undefined) {
    if (!isIdList(body.read) || body.read.length === 0) return "read must be a non-empty array of source ids";
    change.federatedRead = body.read;
  }
  // Tri-state fence: absent leaves it, null or [] clears it, a list replaces it.
  if (body.bound_slug_prefixes === null) change.boundSlugPrefixes = [];
  else if (body.bound_slug_prefixes !== undefined) {
    if (!isIdList(body.bound_slug_prefixes)) return "bound_slug_prefixes must be an array of slug prefixes, or null to clear";
    change.boundSlugPrefixes = body.bound_slug_prefixes;
  }
  if (body.tenant_mode !== undefined) {
    if (body.tenant_mode !== "client" && body.tenant_mode !== "enrollment") return "tenant_mode must be 'client' or 'enrollment'";
    change.tenantMode = body.tenant_mode as TenantMode;
  }
  // A list replaces the client's scopes (validated by the provider, which
  // answers invalid_scope).
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || !body.scopes.every((x) => typeof x === "string")) return "scopes must be an array of scope names";
    change.scopes = body.scopes as string[];
  }
  if (body.tool_surface !== undefined) {
    if (!isToolSurface(body.tool_surface)) return "tool_surface must be full, starter or verbs";
    change.toolSurface = body.tool_surface;
  }
  if (body.tool_list !== undefined) {
    if (!isToolList(body.tool_list)) return "tool_list must be standard, everyday or short";
    change.toolList = body.tool_list;
  }
  if (body.budget_usd_per_day !== undefined) {
    const b = body.budget_usd_per_day;
    if (b !== null && (typeof b !== "number" || !Number.isFinite(b) || b < 0)) {
      return "budget_usd_per_day must be a non-negative number, or null for unlimited";
    }
    // The column keeps cents; a finer amount would preview and audit a value
    // the database then rounds.
    if (b !== null && Math.abs(b * 100 - Math.round(b * 100)) > 1e-6) {
      return "budget_usd_per_day takes at most two decimals";
    }
    change.budgetUsdPerDay = b as number | null;
  }
  if (body.min_trust !== undefined) {
    if (body.min_trust !== null && !isTrustTier(body.min_trust)) return "min_trust must be owner, member, agent or external, or null";
    change.minTrust = body.min_trust as GrantChange["minTrust"];
  }
  return change;
}

const unauthorized = () => Response.json({ error: "Admin authentication required" }, { status: 401 });
const badRequest = (msg: string) => Response.json({ error: msg }, { status: 400 });
/**
 * A passkey enrolled through a setup link or recovery code spends its first day
 * in a cooldown (http/admin-passkey.ts). These are the only mutating routes its
 * sessions may call. Default deny: every other POST here creates, widens or
 * revokes access, and a route added later is refused until someone decides
 * otherwise.
 */
const COOLDOWN_ALLOWED = new Set<string>([
  // Allowlisted brain reads plus reversible tag writes; no credentials.
  "/admin/api/tool",
]);
const cooldownRefusal = (until: number) =>
  Response.json({ error: "cooldown", until: new Date(until).toISOString() }, { status: 403 });
/**
 * POSTs that mint a credential, point an existing one somewhere new or set
 * how long its tokens live. Like a grant change that widens, they need a
 * passkey step-up from the last five minutes (a brain with no passkey
 * enrolled has nothing to step up with).
 * Narrowing and revoking routes stay open so a stolen session can still be
 * cut off quickly. rescope-client gates itself, on what the change widens.
 */
const STEP_UP_REQUIRED = new Set<string>([
  "/admin/api/register-client",
  "/admin/api/api-keys",
  "/admin/api/enrollments",
  "/admin/api/set-redirect-uris",
  "/admin/api/update-client-ttl",
  // The name is what a person sees when an app asks to sign in.
  "/admin/api/rename-client",
  // Gives many pages another kind at once.
  "/admin/api/kinds",
  // Restarting signs every operator out and interrupts the brain for its boot time.
  "/admin/api/system/restart",
]);

/** POSTs that widen who reads or writes what; the narrowing direction of each stays open. */
const STEP_UP_PATTERNS: readonly RegExp[] = [
  // A webhook URL, new, rotated or shown again, is a credential, and the member switch decides who may make one; revoking one stays open.
  /^\/admin\/api\/webhooks\/[^/]+\/(?:generate|rotate|link)$/,
  // The Telegram bot token, the webhook it is pointed at, and who may ask it.
  /^\/admin\/api\/telegram\/(?:token|connect|link|chats\/confirm)$/,
  // A Slack or Teams incoming-webhook URL is a credential to post into that channel; changing or removing a
  // channel can silence the alerts, so a stolen session alone must not do it.
  /^\/admin\/api\/notifications\/channels(?:\/(?:update|remove))?$/,
  // The SMTP password is a credential; a stolen session alone must not replace it.
  /^\/admin\/api\/email\/password$/,
  // What apps may do alone, and which text an app wrote reaches the others as a skill.
  ...AGENT_ACTIONS_STEP_UP,
];

/**
 * GETs that need the same step-up: approving a provider's app for the whole
 * organization starts with a navigation, not a POST.
 */
const STEP_UP_GET_PATTERNS: readonly RegExp[] = [
  /^\/admin\/api\/connectors\/[^/]+\/admin-consent$/,
];

/** 403 reauth_required unless the session holds a fresh step-up; an unwired check refuses. */
async function stepUpRefusal(req: Request, deps: AdminApiDeps): Promise<Response | null> {
  if ((await deps.sessionFresh?.(req)) ?? false) return null;
  return Response.json({ error: "reauth_required" }, { status: 403 });
}
/** Log the real cause server-side; return a generic message — don't leak
 *  internal / SQL error text to the client (even an admin one). */
/**
 * Brain health for the polled full-stats route. When the chunk scan fails, the
 * coverage figures are null ("could not check") and lag and jobs stay live.
 */
async function polledHealth(engine: Engine) {
  try {
    return await sharedBrainHealth(engine);
  } catch (e) {
    console.error("[admin-api] embed coverage could not be checked:", e instanceof Error ? e.message : e);
    return {
      embeddable_chunks: null, embedded_chunks: null, embed_coverage_pct: null, code_chunks: null,
      ...(await operationalHealth(engine)),
    };
  }
}

function serverError(route: string, e: unknown): Response {
  console.error(`[admin-api] ${route} failed:`, e instanceof Error ? e.message : e);
  return Response.json({ error: "internal error" }, { status: 500 });
}

/** Per-credential MCP usage rollup shown on the Agents page. */
export interface GrantUsage {
  /** Requests since the start of today (server local `now()` day boundary). */
  requests_today: number;
  /** All-time request count logged for this credential. */
  total_requests: number;
  /** ISO timestamp of the most recent request, or null when never seen. */
  last_used_at: string | null;
}

const EMPTY_USAGE: GrantUsage = { requests_today: 0, total_requests: 0, last_used_at: null };

/**
 * A personal access token as the Agents page lists it. The OAuth-only fields
 * stay null; source_id and federated_read carry the token's write source and
 * read set, so both kinds read the same way.
 */
export interface PatAgentRow {
  auth_type: "api_key";
  id: string;
  name: string;
  /** What its person called it (migration 276); null shows `name`. */
  display_name: string | null;
  grant_types: null;
  /** Space-separated, like an OAuth client's scope. Empty when the token holds none. */
  scope: string;
  token_ttl: null;
  source_id: string;
  /** The read set the token stores. */
  federated_read: string[];
  redirect_uris: null;
  tenant_mode: null;
  grant_revision: number;
  status: string;
  created_at: string;
  usage: GrantUsage;
  member_id: string | null;
  profile: string | null;
  tool_surface: string;
  min_trust: string | null;
  budget_usd_per_day: number | null;
  takes_holders: string[] | null;
  /** Sources a call under the token also reads, through its collections. */
  also_readable: string[] | null;
  /** The takes holders a call under the token sees; null when it sees every holder. */
  takes_holders_effective: string[] | null;
  /** Why the verifier refuses the token (revoked, member disabled), when it does; the two fields above are then null. */
  effective_error: string | null;
}

type PatEffective = Pick<PatAgentRow, "also_readable" | "takes_holders_effective" | "effective_error">;

/** A token's grant as the verifier resolves it for a call: the same path a queued job re-checks. */
async function patEffective(provider: OAuthProvider, brain: BrainAccess, id: string, granted: string[]): Promise<PatEffective> {
  try {
    const auth = { ...(await provider.resolvePrincipal({ kind: "pat", id })), token: "", expiresAt: 0, isPublic: false };
    return {
      also_readable: (effectiveReadSourceIds(auth) ?? []).filter((s) => !granted.includes(s)),
      takes_holders_effective: effectiveTakesHolders(auth, { owner: callerIsOwner(auth, brain) }) ?? null,
      effective_error: null,
    };
  } catch (e) {
    if (e instanceof InvalidTokenError) return { also_readable: null, takes_holders_effective: null, effective_error: e.message };
    // One token that cannot be resolved must not take the whole credentials list down with it.
    // The error text can carry a connection string, so only the error class is logged.
    console.error(`[admin-api] agents: resolving token ${id} failed (${e instanceof Error ? e.name : typeof e})`);
    return { also_readable: null, takes_holders_effective: null, effective_error: "could not be resolved" };
  }
}

/**
 * Aggregate `mcp_request_log` into a usage map keyed by CREDENTIAL identity
 * (`token_name`). The request logger stamps the OAuth client id (or the
 * legacy PAT name) into `token_name`, so this map joins the credentials
 * table on the Agents page. One grouped scan of the whole log; `todayOnly`
 * reads today's rows by their index, for the Status page's poll, and then the
 * totals are today's too.
 */
async function usageByTokenName(engine: Engine, todayOnly: boolean): Promise<Map<string, GrantUsage>> {
  const { rows } = await engine.query<{
    token_name: string;
    requests_today: number | string;
    total_requests: number | string;
    last_used_at: string | null;
  }>(
    `SELECT token_name,
            count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS requests_today,
            count(*)::int AS total_requests,
            max(created_at)::text AS last_used_at
       FROM mcp_request_log
      WHERE token_name IS NOT NULL AND ${AGENT_CALL}
        ${todayOnly ? "AND created_at >= date_trunc('day', now())" : ""}
      GROUP BY token_name`,
  );
  const map = new Map<string, GrantUsage>();
  for (const r of rows) {
    map.set(r.token_name, {
      requests_today: Number(r.requests_today) || 0,
      total_requests: Number(r.total_requests) || 0,
      last_used_at: r.last_used_at,
    });
  }
  return map;
}

/** SHA-256 hex digest — same shape the OAuth provider and `auth create` store. */
function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Return the subset of the given source ids that are not registered. */
async function missingSourceIds(engine: Engine, sourceId: string, federatedRead: string[]): Promise<string[]> {
  const toCheck = Array.from(new Set([sourceId, ...federatedRead]));
  const missing: string[] = [];
  for (const id of toCheck) {
    if (!(await getSource(engine, id))) missing.push(id);
  }
  return missing;
}

/**
 * Coerce a `token_ttl` body value to seconds or null (= server default).
 * `null`/`0` clear the override; anything else must be a positive integer.
 * Throws on malformed input so the route can 400 instead of storing junk.
 */
function parseTokenTtl(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === 0) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error("token_ttl must be a positive integer (seconds), or null/0 to clear");
  }
  return n;
}

const jobErrorCode = (kind: string, text: string): string => (kind === VOICENOTES_WEBHOOK_JOB_KIND ? voicenotesErrorCode(text) : null) ?? classifyJobError(text);

interface JobsDay { kind: string; worked: number; failed: number; reasons: Array<{ error_code: string; n: number }> }

/** How the runs that ended in the last 24 hours went, per kind, the most failed first. The reasons are fixed codes, never an error's text. */
async function jobsLastDay(engine: Engine, kind: string | null): Promise<JobsDay[]> {
  // updated_at is never before finished_at, and the index (status, updated_at) needs it.
  const r = await engine.query<{ kind: string; status: string; error: string | null; n: number }>(
    `SELECT kind, status, CASE WHEN status = 'failed' THEN left(last_error, 500) END AS error, count(*)::int AS n FROM jobs
      WHERE status IN ('succeeded', 'failed') AND updated_at > now() - interval '24 hours' AND finished_at > now() - interval '24 hours'
        AND ($1::text IS NULL OR kind = $1)
      GROUP BY 1, 2, 3`, [kind]);
  const days = new Map<string, JobsDay>();
  for (const row of r.rows) {
    const d = days.get(row.kind) ?? { kind: row.kind, worked: 0, failed: 0, reasons: [] };
    days.set(row.kind, d);
    if (row.status === "succeeded") { d.worked += row.n; continue; }
    d.failed += row.n;
    const error_code = jobErrorCode(row.kind, row.error ?? "");
    const reason = d.reasons.find((x) => x.error_code === error_code);
    if (reason) reason.n += row.n;
    else d.reasons.push({ error_code, n: row.n });
  }
  for (const d of days.values()) d.reasons.sort((a, b) => b.n - a.n || a.error_code.localeCompare(b.error_code));
  return [...days.values()].sort((a, b) => b.failed - a.failed || b.worked - a.worked || a.kind.localeCompare(b.kind));
}

/**
 * Dispatch an `/admin/api/*` data route. Returns a Response, or null when the
 * path is not a data route (so the caller can fall through to 404).
 */
export async function handleAdminApi(req: Request, url: URL, deps: AdminApiDeps): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/admin/api/")) return null;

  // Single auth gate for the whole data surface — BEFORE touching the engine,
  // so an unauthenticated caller triggers no work at all.
  if (!deps.requireAdmin(req)) return unauthorized();
  // The session cookie is SameSite=Strict, but a sibling subdomain is same-SITE,
  // so every mutating route also needs the request to come from our own origin.
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (!isSameOriginPost(req, url, deps.publicUrl)) {
      return Response.json({ error: "Cross-origin request refused" }, { status: 403 });
    }
    const cooldown = COOLDOWN_ALLOWED.has(p) ? null : deps.sessionCooldown?.(req) ?? null;
    if (cooldown !== null) return cooldownRefusal(cooldown);
    if (STEP_UP_REQUIRED.has(p) || STEP_UP_PATTERNS.some((re) => re.test(p)) || adminAccessNeedsStepUp(p)) {
      const refused = await stepUpRefusal(req, deps);
      if (refused) return refused;
    }
  } else if (STEP_UP_GET_PATTERNS.some((re) => re.test(p))) {
    const refused = await stepUpRefusal(req, deps);
    if (refused) return refused;
  }
  const engine = deps.storage.engine();

  // POST /admin/api/tool — allowlisted MCP tools for the brain explorer.
  if (p === "/admin/api/tool") {
    return handleAdminTool(req, {
      storage: deps.storage,
      ...(deps.toolLimiter ? { toolLimiter: deps.toolLimiter } : {}),
      ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}),
    });
  }

  if (p === "/admin/api/pages/download") return pageDownload(req, deps.storage, () => deps.requireAdmin(req));

  const factPath = p.startsWith("/admin/api/facts/") ? p.slice("/admin/api/facts".length) : null;
  if (factPath !== null && isForgetPath(factPath)) {
    return handleFactForget(req, url, factPath, deps.storage).catch((e: unknown) => serverError("forget", e));
  }

  if (p === "/admin/api/connectors" || p.startsWith("/admin/api/connectors/")) {
    const r = await handleAdminConnectors(req, url, {
      ...defaultConnectorDeps(deps.storage, deps.publicUrl, deps.adminSessionId ?? (() => null)),
      ...(deps.sessionFresh ? { sessionFresh: deps.sessionFresh } : {}),
    });
    if (r) return r;
  }
  if (p.startsWith("/admin/api/write-gate/") || p.startsWith("/admin/api/trust/") || p.startsWith("/admin/api/review/")) {
    const r = await handleAdminApprovals(req, url, deps.storage).catch((e: unknown) => serverError("write-gate", e));
    if (r) return r;
  }
  if (isUnreadSourcesPath(p)) {
    const r = await handleUnreadSources(req, url, engine, {
      ...(deps.sessionFresh ? { sessionFresh: deps.sessionFresh } : {}),
      ...(deps.signGrantPlan ? { signGrantPlan: deps.signGrantPlan } : {}),
    }).catch((e: unknown) => serverError("unread-sources", e));
    if (r) return r;
  }
  if (isAdminSettingsPath(p)) {
    const r = await handleAdminSettings(req, url, engine, {
      ...(deps.sessionFresh ? { sessionFresh: deps.sessionFresh } : {}),
      ...(deps.restartProcess ? { restartProcess: deps.restartProcess } : {}),
    }).catch((e: unknown) => serverError("settings", e));
    if (r) return r;
  }
  if (isAdminWorksPath(p)) {
    const r = await handleAdminWorks(req, url, deps.storage, {
      ...(deps.sessionFresh ? { sessionFresh: deps.sessionFresh } : {}),
    }).catch((e: unknown) => serverError("works", e));
    if (r) return r;
  }
  if (isAdminSearchLanesPath(p)) {
    const r = await handleAdminSearchLanes(req, url, engine).catch((e: unknown) => serverError("search-lanes", e));
    if (r) return r;
  }
  if (isAdminCollectionsPath(p)) {
    const r = await handleAdminCollections(req, url, engine, {
      publicBearer: deps.publicBearer === true,
      ...(deps.sessionFresh ? { sessionFresh: deps.sessionFresh } : {}),
    }).catch((e: unknown) => serverError("collections", e));
    if (r) return r;
  }
  if (isAdminAccessPath(p)) {
    const r = await handleAdminAccess(req, url, deps.storage, { publicBearer: deps.publicBearer === true }).catch((e: unknown) => serverError("access", e));
    if (r) return r;
  }
  if (p === "/admin/api/chat" || p.startsWith("/admin/api/chat/")) {
    const r = await handleChatApi(req, url, {
      storage: deps.storage,
      ...(deps.chatModel ? { chatModel: deps.chatModel } : {}),
      ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}),
    }).catch((e: unknown) => serverError("chat", e));
    if (r) return r;
  }
  if (p === "/admin/api/feedback") return handleFeedbackApi(req, { storage: deps.storage, owner: operatorOwner() }).catch((e: unknown) => serverError("feedback", e));
  if (p === "/admin/api/office") {
    const r = await handleAdminOffice(req, url, engine).catch((e: unknown) => serverError("office", e));
    if (r) return r;
  }
  if (p === "/admin/api/spend/paused" || p === "/admin/api/spend/resume") {
    const r = await handleAdminAutonomy(req, url, engine).catch((e: unknown) => serverError("spend-paused", e));
    if (r) return r;
  }

  if (p === "/admin/api/webhooks" || p.startsWith("/admin/api/webhooks/")) {
    const r = await handleAdminWebhooks(req, url, engine, deps.publicUrl);
    if (r) return r;
  }

  if (p === "/admin/api/telegram" || p.startsWith("/admin/api/telegram/")) {
    const r = await handleAdminTelegram(req, url, { engine, publicUrl: deps.publicUrl });
    if (r) return r;
  }

  if (p === "/admin/api/email" || p.startsWith("/admin/api/email/")) {
    const r = await handleAdminEmail(req, url, engine);
    if (r) return r;
  }

  // What the promises extractor read and left out in the owner's own sources.
  if (p === "/admin/api/promise-counts") {
    if (req.method !== "GET") return Response.json({ error: "method_not_allowed" }, { status: 405 });
    return promiseCounts(engine).then((r) => Response.json(r), (e: unknown) => serverError("promise-counts", e));
  }

  if (p.startsWith("/admin/api/loops/set-aside")) {
    const r = await handleSetAside(req, url, "/admin/api/loops/set-aside", engine).catch((e: unknown) => serverError("set-aside", e));
    if (r) return r;
  }

  if (p.startsWith("/admin/api/kinds")) {
    const r = await handleAdminKinds(req, url, deps.storage).catch((e: unknown) => serverError("kinds", e));
    if (r) return r;
  }

  if (p.startsWith("/admin/api/purged")) {
    const r = await handlePurgedItems(req, url, "/admin/api/purged", engine).catch((e: unknown) => serverError("purged", e));
    if (r) return r;
  }

  if (p === "/admin/api/predictions" || p.startsWith("/admin/api/predictions/")) {
    const r = await handlePredictions(req, url, "/admin/api/predictions", deps.storage).catch((e: unknown) => serverError("predictions", e));
    if (r) return r;
  }

  if (p.startsWith("/admin/api/loops/promises")) {
    const r = await handlePromises(req, url, "/admin/api/loops/promises", engine).catch((e: unknown) => serverError("promises", e));
    if (r) return r;
  }

  if (p.startsWith("/admin/api/digest/")) {
    const r = await handleAdminDigest(req, p, engine);
    if (r) return r;
  }

  if (p === "/admin/api/notifications" || p.startsWith("/admin/api/notifications/")) {
    const r = await handleAdminNotifications(req, url, engine, { publicUrl: deps.publicUrl });
    if (r) return r;
  }

  if (p.startsWith("/admin/api/eval/")) {
    const r = await handleAdminEval(req, url, { storage: deps.storage, ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}) });
    if (r) return r;
  }

  if (isAgentActionsPath(p)) {
    const r = await handleAdminAgentActions(req, url, engine, async () => (await deps.sessionFresh?.(req)) ?? false).catch((e: unknown) => serverError("agent-actions", e));
    if (r) return r;
  }

  // GET /admin/api/value — the value card (Home): measured counts for 30 days, agent-reported amounts by claim basis.
  if (p === "/admin/api/value" && req.method === "GET") {
    try {
      return Response.json(await buildValueCard(engine));
    } catch (e) {
      return serverError("value", e);
    }
  }

  // GET /admin/api/full-stats — brain health + corpus counts (Overview).
  // `?counts=0` skips the whole-table counts for the frequent health poll.
  if (p === "/admin/api/full-stats" && req.method === "GET") {
    try {
      const health = await polledHealth(engine);
      if (url.searchParams.get("counts") === "0") return Response.json({ health, counts: null });
      const counts = await engine.query<{
        documents: number;
        pages: number;
        chunks: number;
        facts: number;
        entities: number;
        links: number;
      }>(
        `SELECT
           (SELECT count(*) FROM documents WHERE deleted_at IS NULL)::int AS documents,
           (SELECT count(*) FROM pages WHERE deleted_at IS NULL)::int AS pages,
           (SELECT count(*) FROM chunks)::int AS chunks,
           (SELECT count(*) FROM entity_facts WHERE forgotten_at IS NULL)::int AS facts,
           (SELECT count(DISTINCT entity_slug) FROM entity_facts WHERE forgotten_at IS NULL)::int AS entities,
           (SELECT count(*) FROM links)::int AS links`,
      );
      return Response.json({ health, counts: counts.rows[0] ?? null });
    } catch (e) {
      return serverError("full-stats", e);
    }
  }

  // GET /admin/api/agents — unified credentials view (Agents page): OAuth
  // clients + legacy API keys (access_tokens) in one list, each with status
  // and per-credential usage. Usage joins on `token_name` (the credential id
  // the request logger stamps); a legacy key with no logged calls falls back
  // to its own `last_used_at` column (bumped by the legacy verify path).
  if (p === "/admin/api/agents" && req.method === "GET") {
    try {
      // The Status page polls with grants=0 and shows today's calls only.
      const usage = await usageByTokenName(engine, url.searchParams.get("grants") === "0");
      const clients = await engine.query<{
        id: string;
        name: string;
        grant_types: string[] | null;
        scope: string | null;
        token_ttl: number | null;
        source_id: string | null;
        federated_read: string[] | null;
        redirect_uris: string[] | null;
        tenant_mode: string | null;
        grant_revision: number;
        status: string;
        created_at: string;
      }>(
        `SELECT client_id AS id, client_name AS name, grant_types, scope,
                token_ttl, source_id, federated_read, redirect_uris, tenant_mode,
                grant_revision::int AS grant_revision,
                CASE WHEN deleted_at IS NOT NULL THEN 'revoked' ELSE 'active' END AS status,
                created_at::text AS created_at
           FROM oauth_clients
          ORDER BY created_at DESC`,
      );
      const keys = await engine.query<{
        id: number | string;
        name: string;
        display_name: string | null;
        status: string;
        created_at: string;
        last_used_at: string | null;
        permissions: unknown;
        scopes: unknown;
        member_id: string | null;
        profile: string | null;
        tool_surface: string | null;
        min_trust: string | null;
        budget_usd_per_day: unknown;
        grant_revision: number;
      }>(
        `SELECT id, name, display_name,
                CASE WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE 'active' END AS status,
                created_at::text AS created_at, last_used_at::text AS last_used_at,
                permissions, scopes, member_id, profile, tool_surface, min_trust, budget_usd_per_day,
                grant_revision::int AS grant_revision
           FROM access_tokens
          ORDER BY created_at DESC`,
      );
      const provider = new OAuthProvider({ engine });
      const brain = await readBrainAccess(engine);
      const grants = keys.rows.map((k) => patGrantView(k));
      // One verifier resolve per token, several reads each. The Status page polls
      // this route for names and usage only, so it asks for them with grants=0.
      const effective = url.searchParams.get("grants") === "0" ? []
        : await Promise.all(keys.rows.map((k, i) => patEffective(provider, brain, String(k.id), grants[i]!.read_sources)));
      const agents = [
        ...clients.rows.map((c) => ({ auth_type: "oauth" as const, ...c, usage: usage.get(c.id) ?? EMPTY_USAGE })),
        ...keys.rows.map((k, i): Omit<PatAgentRow, keyof PatEffective> & Partial<PatEffective> => {
          const u = usage.get(k.name) ?? EMPTY_USAGE;
          const grant = grants[i]!;
          return {
            auth_type: "api_key",
            id: String(k.id),
            name: k.name,
            display_name: k.display_name,
            grant_types: null,
            scope: grant.scopes.join(" "),
            token_ttl: null,
            source_id: grant.write_source,
            federated_read: grant.read_sources,
            redirect_uris: null,
            tenant_mode: null,
            grant_revision: Number(k.grant_revision),
            status: k.status,
            created_at: k.created_at,
            usage: { ...u, last_used_at: u.last_used_at ?? k.last_used_at },
            member_id: k.member_id,
            profile: k.profile,
            tool_surface: k.tool_surface ?? "full",
            min_trust: k.min_trust,
            budget_usd_per_day: k.budget_usd_per_day == null ? null : Number(k.budget_usd_per_day),
            takes_holders: grant.takes_holders,
            ...effective[i],
          };
        }),
      ];
      // What "Add an app" offers under Advanced: where a new app saves, and what else it reads.
      const sources = (await listSources(engine)).map((s) => ({ id: s.id, name: s.description ?? s.id }));
      return Response.json({ count: agents.length, agents, sources });
    } catch (e) {
      return serverError("agents", e);
    }
  }

  // GET /admin/api/api-keys — legacy personal access tokens (no hashes).
  if (p === "/admin/api/api-keys" && req.method === "GET") {
    try {
      const { rows } = await engine.query<Record<string, unknown>>(
        `SELECT id, name,
                CASE WHEN revoked_at IS NOT NULL THEN 'revoked' ELSE 'active' END AS status,
                created_at::text AS created_at, last_used_at::text AS last_used_at
           FROM access_tokens
          ORDER BY created_at DESC`,
      );
      return Response.json({ count: rows.length, keys: rows });
    } catch (e) {
      return serverError("api-keys-list", e);
    }
  }

  // POST /admin/api/api-keys — mint a personal access token (= `auth create`).
  // The plaintext token is returned ONCE; only the SHA-256 hash persists. The
  // default permissions block matches the CLI: takes_holders ['world'] keeps
  // private takes hidden until the operator widens the allow-list. `label` is
  // the name people see; `name`, what the log and the spend are booked under,
  // is made from it when it is not given. Optional
  // `source` (write source), `read` (extra read sources) and `scopes` (read
  // and/or write) are validated exactly as `auth create` validates them.
  if (p === "/admin/api/api-keys" && req.method === "POST") {
    let body: { name?: unknown; label?: unknown; source?: unknown; read?: unknown; scopes?: unknown; reads?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    // What the key reads through collections once the brain switches: all-open, personal or none.
    let reads: CreationReads | undefined;
    try {
      reads = parseCreationReads(body.reads);
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid reads");
    }
    const label = body.label === undefined ? null : keyLabel(body.label);
    if (body.label !== undefined && label === null) return badRequest("label must be 1 to 100 characters");
    let name = typeof body.name === "string" ? body.name.trim() : label ?? "";
    if (!name) return badRequest("name required");
    const nameConflict = patNameSpendConflict(name);
    if (nameConflict !== null) return badRequest(nameConflict);
    const isIdList = (v: unknown): v is string[] =>
      Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);
    if (body.source !== undefined && (typeof body.source !== "string" || body.source.length === 0)) {
      return badRequest("source must be a source id");
    }
    if (body.read !== undefined && !isIdList(body.read)) return badRequest("read must be an array of source ids");
    if (body.scopes !== undefined && !isIdList(body.scopes)) return badRequest("scopes must be an array of scopes");
    let grant: Awaited<ReturnType<typeof resolvePatGrant>>;
    try {
      grant = await resolvePatGrant(engine, {
        ...(typeof body.source === "string" ? { sourceId: body.source } : {}),
        ...(isIdList(body.read) ? { federatedRead: body.read } : {}),
        ...(isIdList(body.scopes) ? { scopes: body.scopes } : {}),
      });
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid token grant");
    }
    if (reads !== undefined && grant.sourceGrant === undefined) {
      return badRequest("reads applies to a key with a source; a key with no source reads everything");
    }
    try {
      await assertCredentialScoped(engine, { sourceId: grant.sourceGrant ?? null }, "token", name);
    } catch (e) {
      if (e instanceof OperationError) return badRequest(`${e.message} ${e.suggestion ?? ""}`.trim());
      throw e;
    }
    try {
      const taken = await engine.query<{ shown: string }>(
        `SELECT ${KEY_SHOWN_SQL} AS shown FROM access_tokens WHERE revoked_at IS NULL AND (name = $1 OR ${KEY_SHOWN_SQL} = $2)`,
        [name, label],
      );
      if (taken.rows.some((k) => k.shown === (label ?? name)) || (taken.rows.length > 0 && body.name !== undefined)) {
        return badRequest(`an active token named "${label ?? name}" already exists — revoke it first`);
      }
      // A key renamed since still holds this name in the log.
      if (taken.rows.length > 0) name = `${name}-${randomBytes(3).toString("hex")}`;
      const token = "memrain_" + randomBytes(32).toString("hex");
      // JSONB params are JS objects, never pre-stringified (double-encode bug class).
      // The key and its collections scope land together (in legacy mode the scope records nothing).
      const { inserted, scope } = await engine.transaction(async (tx) => {
        await holdGrantSources(tx, grant.sourceGrant);
        const inserted = await tx.query<{ id: number | string }>(
          // A re-minted name keeps its predecessor's daily cap (spend is booked
          // under the name) and the tool list it was shown first.
          `INSERT INTO access_tokens (name, token_hash, scopes, permissions, display_name, budget_usd_per_day, tool_list)
           VALUES ($1, $2, $3::text[], $4::jsonb, $5,
                   (SELECT p.budget_usd_per_day FROM access_tokens p
                   WHERE p.name = $1 ORDER BY p.id DESC LIMIT 1),
                   CASE WHEN EXISTS (SELECT 1 FROM access_tokens p WHERE p.name = $1)
                        THEN (SELECT p.tool_list FROM access_tokens p WHERE p.name = $1 ORDER BY p.id DESC LIMIT 1)
                        ELSE $6 END) RETURNING id`,
          [
            name,
            sha256Hex(token),
            grant.scopes,
            {
              takes_holders: ["world"],
              ...(grant.sourceGrant !== undefined ? { source_id: grant.sourceGrant } : {}),
            },
            label,
            NEW_KEY_TOOL_LIST,
          ],
        );
        const scope = grant.sourceGrant === undefined
          ? null
          : await applyCreationScope(tx, { kind: "token", id: name }, reads, { actor: "admin", via: "admin_api" });
        return { inserted, scope };
      });
      return Response.json({
        ok: true,
        id: String(inserted.rows[0]?.id ?? ""),
        name,
        ...(label === null ? {} : { label }),
        token,
        scopes: grant.scopes,
        ...(grant.sourceGrant !== undefined ? { source_id: grant.sourceGrant } : {}),
        ...(scope?.applied ? { reads: { mode: scope.mode, grants: scope.grants } } : {}),
        note: "Store the token now — only its hash persists.",
      });
    } catch (e) {
      if (e instanceof CollectionError) return badRequest(e.message);
      return serverError("api-keys-mint", e);
    }
  }

  // POST /admin/api/api-keys/revoke {name, id?} — soft-revoke a PAT (= `auth revoke`); `id` says which when old keys share a name.
  if (p === "/admin/api/api-keys/revoke" && req.method === "POST") {
    let body: { name?: unknown; id?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.name !== "string" || body.name.length === 0) return badRequest("name required");
    if (body.id !== undefined && typeof body.id !== "string") return badRequest("id must be a string");
    try {
      const r = await revokeKey(engine, { name: body.name, ...(body.id === undefined ? {} : { id: body.id }) }, { actor: "admin", via: "panel" });
      if (r === "name_not_unique") {
        return Response.json({ error: r, message: `Several keys are named "${body.name}". Reload the page and revoke the one you mean.` }, { status: 409 });
      }
      if (r === "not_found") {
        return Response.json({ error: `no active token named "${body.name}"` }, { status: 404 });
      }
      return Response.json({ ok: true, revoked: true, name: body.name });
    } catch (e) {
      return serverError("api-keys-revoke", e);
    }
  }

  // POST /admin/api/api-keys/rename {name, id?, label} — the name shown for a key; `name` still identifies it.
  if (p === "/admin/api/api-keys/rename" && req.method === "POST") {
    let body: { name?: unknown; id?: unknown; label?: unknown } | null;
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body?.name !== "string" || body.name.length === 0) return badRequest("name required");
    if (body.id !== undefined && typeof body.id !== "string") return badRequest("id must be a string");
    const label = keyLabel(body.label);
    if (label === null) return badRequest("label must be 1 to 100 characters");
    try {
      const r = await renameKey(engine, { name: body.name, ...(body.id === undefined ? {} : { id: body.id }) }, label);
      if (r === "name_not_unique") {
        return Response.json({ error: r, message: `Several keys are named "${body.name}". Reload the page and rename the one you mean.` }, { status: 409 });
      }
      if (r === "not_found") {
        return Response.json({ error: `no active token named "${body.name}"` }, { status: 404 });
      }
      return Response.json({ ok: true, name: body.name, label });
    } catch (e) {
      return serverError("api-keys-rename", e);
    }
  }

  // POST /admin/api/register-client — operator-trusted OAuth client
  // registration (= `auth register-client`). Same defaults as the CLI: a
  // client with redirect_uris is an authorization-code (browser) client;
  // without, client_credentials. The app belongs to the owner, who signs it
  // in here, and reads what new apps read (scopeNewClient). The secret is returned ONCE. An optional
  // `token_ttl` closes the write side of the per-client TTL the token
  // exchange already honors.
  if (p === "/admin/api/register-client" && req.method === "POST") {
    let body: {
      name?: unknown;
      scopes?: unknown;
      scope?: unknown;
      grant_types?: unknown;
      redirect_uris?: unknown;
      token_endpoint_auth_method?: unknown;
      token_ttl?: unknown;
      source?: unknown;
      read?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return badRequest("name required");

    // Accept both `scopes` (SPA convention) and `scope` (OAuth wire
    // convention) — string or string[]; malformed shapes 400, never coerced.
    let scopeString: string;
    try {
      scopeString = normalizeScopesInput(body.scopes ?? body.scope);
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid scopes");
    }
    let authMethod: string;
    try {
      authMethod = validateTokenEndpointAuthMethod(body.token_endpoint_auth_method);
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid token_endpoint_auth_method");
    }
    let tokenTtl: number | null;
    try {
      tokenTtl = parseTokenTtl(body.token_ttl);
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid token_ttl");
    }
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((u): u is string => typeof u === "string" && u.length > 0)
      : [];
    const grantTypes =
      Array.isArray(body.grant_types) && body.grant_types.length > 0
        ? body.grant_types.filter((g): g is string => typeof g === "string" && g.length > 0)
        : redirectUris.length > 0
          ? ["authorization_code", "refresh_token"]
          : ["client_credentials"];
    const sourceId = typeof body.source === "string" && body.source.length > 0 ? body.source : "default";
    let federatedRead: string[] | undefined;
    if (body.read !== undefined) {
      if (
        !Array.isArray(body.read) ||
        body.read.length === 0 ||
        !body.read.every((x) => typeof x === "string" && x.length > 0)
      ) {
        return badRequest("read must be a non-empty array of source ids");
      }
      federatedRead = body.read as string[];
    }

    try {
      // Validate the source scope only when explicitly set — the implicit
      // 'default' floor mirrors the CLI, which does not validate.
      if (body.source !== undefined || federatedRead !== undefined) {
        const missing = await missingSourceIds(engine, sourceId, federatedRead ?? [sourceId]);
        if (missing.length > 0) return badRequest(`unknown source id(s): ${missing.join(", ")}`);
      }
      const { clientId, clientSecret, memberId } = await engine.transaction(async (tx) => {
        const made = await new OAuthProvider({ engine: tx }).registerClientManual(
          name,
          grantTypes,
          scopeString,
          redirectUris,
          sourceId,
          federatedRead,
          authMethod,
        );
        return { ...made, memberId: await scopeNewClient(tx, made.clientId, { actor: "admin", via: "admin_api" }, oauthRequireLoginFromEnv()) };
      });
      if (tokenTtl !== null) {
        await engine.query("UPDATE oauth_clients SET token_ttl = $1 WHERE client_id = $2", [tokenTtl, clientId]);
      }
      return Response.json({
        ok: true,
        client_id: clientId,
        client_secret: clientSecret ?? null,
        client_name: name,
        grant_types: grantTypes,
        scope: scopeString,
        source_id: sourceId,
        federated_read: federatedRead ?? [sourceId],
        member_id: memberId,
        token_ttl: tokenTtl,
        note:
          clientSecret === undefined
            ? "Public client (auth method 'none') — no secret minted; PKCE authenticates."
            : "Store client_secret now — it is not recoverable.",
      });
    } catch (e) {
      return serverError("register-client", e);
    }
  }

  // POST /admin/api/update-client-ttl — set/clear a client's per-token TTL
  // override. The exchange path already reads `oauth_clients.token_ttl`;
  // this is the missing write surface.
  if (p === "/admin/api/update-client-ttl" && req.method === "POST") {
    let body: { client_id?: unknown; token_ttl?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    let ttl: number | null;
    try {
      ttl = parseTokenTtl(body.token_ttl);
    } catch (e) {
      return badRequest(e instanceof Error ? e.message : "invalid token_ttl");
    }
    try {
      const provider = new OAuthProvider({ engine });
      if (!(await provider.setClientTokenTtl(body.client_id, ttl, { actor: "admin", via: "admin_api" }))) {
        return Response.json({ error: `no client "${body.client_id}"` }, { status: 404 });
      }
      return Response.json({ ok: true, client_id: body.client_id, token_ttl: ttl });
    } catch (e) {
      return serverError("update-client-ttl", e);
    }
  }

  // POST /admin/api/rename-client — the name shown for an app; its id, secret and rights stay.
  // 409 when the app no longer has `previous_name`: someone renamed it meanwhile.
  if (p === "/admin/api/rename-client" && req.method === "POST") {
    let body: { client_id?: unknown; name?: unknown; previous_name?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return badRequest("body must be an object");
    if (typeof body.previous_name !== "string") return badRequest("previous_name required");
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name === "" || name.length > 100) return badRequest("name must be 1 to 100 characters");
    try {
      const done = await new OAuthProvider({ engine }).renameClient(body.client_id, name, body.previous_name);
      if (done === "not_found") return Response.json({ error: `no client "${body.client_id}"` }, { status: 404 });
      if (done === "changed") return Response.json({ error: "conflict" }, { status: 409 });
      return Response.json({ ok: true, client_id: body.client_id, name });
    } catch (e) {
      return serverError("rename-client", e);
    }
  }

  // GET /admin/api/client-grant?client_id= — one client's grant for the
  // editor, with the sources it may pick from.
  if (p === "/admin/api/client-grant" && req.method === "GET") {
    const clientId = url.searchParams.get("client_id");
    if (!clientId) return badRequest("client_id required");
    try {
      const grant = await clientGrantView(engine, clientId);
      if (!grant) return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
      const sources = (await listSources(engine)).map((s) => ({ id: s.id, name: s.description ?? s.id, federated: s.federated }));
      return Response.json({ grant, sources }, { headers: { "Cache-Control": "no-store" } });
    } catch (e) {
      return serverError("client-grant", e);
    }
  }

  // POST /admin/api/rescope-client — change an existing client's grant
  // without revoke + re-register. Preview first (`dry_run`), which answers the
  // plan, what it widens and a `plan_hash`; the apply then needs
  // `expected_revision` and that `plan_hash`. The server recomputes the plan
  // from the same partial change under the row lock and refuses a moved
  // revision (409 grant_conflict, with the current grant) or a different plan
  // (409 plan_changed). A widening apply also needs a fresh passkey step-up
  // (403 reauth_required). Audited; issued tokens pick up the new grant on
  // their next verification (the verify path JOINs the client row).
  if (p === "/admin/api/rescope-client" && req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) return badRequest("invalid JSON body");
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    const clientId = body.client_id;
    const change = parseGrantChange(body);
    if (typeof change === "string") return badRequest(change);
    let expectedRevision: number | undefined;
    if (body.expected_revision !== undefined) {
      if (typeof body.expected_revision !== "number" || !Number.isInteger(body.expected_revision) || body.expected_revision < 0) {
        return badRequest("expected_revision must be a non-negative integer");
      }
      expectedRevision = body.expected_revision;
    }
    if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
      return badRequest("dry_run must be a boolean");
    }
    const dryRun = body.dry_run === true;
    if (body.plan_hash !== undefined && (typeof body.plan_hash !== "string" || body.plan_hash.length === 0)) {
      return badRequest("plan_hash must be the string a preview returned");
    }
    const sign = deps.signGrantPlan;
    if (!dryRun) {
      if (expectedRevision === undefined || body.plan_hash === undefined) {
        return badRequest("expected_revision and plan_hash required: preview the change first (dry_run: true)");
      }
      if (!sign) return serverError("rescope-client", new Error("grant plan signing is not configured"));
    }
    try {
      // Read before the row lock: the passkey count must not run inside it (a
      // PGLite transaction holds the only connection). The step-up could lapse
      // or a sign-out land in the milliseconds before the lock; that window
      // is accepted.
      const stepUpFresh = dryRun ? undefined : ((await deps.sessionFresh?.(req)) ?? false);
      const provider = new OAuthProvider({ engine });
      const result = await provider.rescopeClient(clientId, change, {
        // The admin session carries no per-person identity yet (one bootstrap
        // secret), so every admin change is attributed to the admin role.
        actor: "admin",
        via: "admin_api",
        expectedRevision,
        dryRun,
        ...(sign ? { signPlan: sign } : {}),
        ...(dryRun ? {} : { expectedPlanHash: body.plan_hash as string, stepUpFresh }),
      });
      return Response.json({
        ok: true,
        client_id: result.clientId,
        dry_run: result.dryRun,
        revision: result.revision,
        source_id: result.after.source_id,
        federated_read: result.after.federated_read,
        before: result.before,
        after: result.after,
        changed: result.changed,
        widens: result.widens,
        ...(result.planHash === undefined ? {} : { plan_hash: result.planHash }),
        revoked_unbound: {
          access_tokens: result.revokedUnbound.accessTokens,
          refresh_tokens: result.revokedUnbound.refreshTokens,
          codes: result.revokedUnbound.codes,
        },
      });
    } catch (e) {
      if (e instanceof GrantNotFoundError) {
        return Response.json({ error: "not_found", detail: `no active client "${clientId}"` }, { status: 404 });
      }
      if (e instanceof GrantConflictError) {
        const current = await clientGrantView(engine, clientId).catch(() => null);
        return Response.json({ error: "grant_conflict", expected: e.expected, actual: e.actual, current }, { status: 409 });
      }
      if (e instanceof GrantPlanChangedError) {
        return Response.json({ error: "plan_changed" }, { status: 409 });
      }
      if (e instanceof GrantReauthRequiredError) {
        return Response.json({ error: "reauth_required", widens: e.widens }, { status: 403 });
      }
      if (e instanceof GrantValidationError) {
        return Response.json({ error: "invalid_grant", reasons: e.reasons }, { status: 400 });
      }
      // A read list is decided by collections now; changing it is refused, not a server fault.
      if (e instanceof AccessModelError) return Response.json({ error: e.code, message: e.message }, { status: 409 });
      return serverError("rescope-client", e);
    }
  }

  // POST /admin/api/invalidate-tokens — delete every token and code of a
  // client, or of one enrollment grant on it (`grant_id`), keeping the client
  // (= `auth invalidate-tokens`). Audited like a rescope.
  if (p === "/admin/api/invalidate-tokens" && req.method === "POST") {
    let body: { client_id?: unknown; grant_id?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    if (body.grant_id !== undefined && (typeof body.grant_id !== "string" || body.grant_id.length === 0)) {
      return badRequest("grant_id must be an enrollment id");
    }
    try {
      const r = await new OAuthProvider({ engine }).invalidateClientTokens(body.client_id, {
        actor: "admin",
        via: "admin_api",
        ...(typeof body.grant_id === "string" ? { grantId: body.grant_id } : {}),
      });
      return Response.json({
        ok: true,
        client_id: r.clientId,
        grant_id: r.grantId,
        revision: r.revision,
        deleted: {
          access_tokens: r.deleted.accessTokens,
          refresh_tokens: r.deleted.refreshTokens,
          codes: r.deleted.codes,
        },
      });
    } catch (e) {
      if (e instanceof GrantNotFoundError) {
        const detail =
          e.grantId === undefined
            ? `no active client "${body.client_id}"`
            : `no enrollment "${e.grantId}" on client "${body.client_id}"`;
        return Response.json({ error: "not_found", detail }, { status: 404 });
      }
      return serverError("invalidate-tokens", e);
    }
  }

  // GET /admin/api/grant-audit?client_id= — who changed a client's grant and
  // when, newest first. Grant fields only; the audit rows hold no secrets.
  if (p === "/admin/api/grant-audit" && req.method === "GET") {
    const clientId = url.searchParams.get("client_id");
    if (!clientId) return badRequest("client_id required");
    try {
      const rows = await new OAuthProvider({ engine }).listGrantAudit(clientId, 100);
      return Response.json({ client_id: clientId, rows });
    } catch (e) {
      return serverError("grant-audit", e);
    }
  }

  // POST /admin/api/revoke-client — soft-delete an OAuth client and kill its
  // live tokens and codes (= `auth revoke-client`). The row stays, so the grant
  // history and spend keep pointing at something. Audited like a rescope.
  if (p === "/admin/api/revoke-client" && req.method === "POST") {
    let body: { client_id?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    try {
      const r = await new OAuthProvider({ engine }).revokeClient(body.client_id, { actor: "admin", via: "admin_api" });
      return Response.json({
        ok: true,
        revoked: r.revoked,
        client_id: r.clientId,
        revision: r.revision,
        tokens_deleted: r.deleted.accessTokens + r.deleted.refreshTokens,
        codes_deleted: r.deleted.codes,
      });
    } catch (e) {
      if (e instanceof GrantNotFoundError) {
        return Response.json({ error: `no client "${body.client_id}"` }, { status: 404 });
      }
      return serverError("revoke-client", e);
    }
  }

  // POST /admin/api/set-redirect-uris — replace a client's redirect URIs without
  // rotating its secret (= `auth set-redirect-uris`). Revision-checked
  // (`expected_revision`) and audited; codes minted before the change stop
  // redeeming.
  if (p === "/admin/api/set-redirect-uris" && req.method === "POST") {
    let body: { client_id?: unknown; redirect_uris?: unknown; expected_revision?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.client_id !== "string" || body.client_id.length === 0) return badRequest("client_id required");
    if (
      !Array.isArray(body.redirect_uris) ||
      body.redirect_uris.length === 0 ||
      !body.redirect_uris.every((u) => typeof u === "string" && u.length > 0)
    ) {
      return badRequest("redirect_uris must be a non-empty array of URIs");
    }
    let expectedRevision: number | undefined;
    if (body.expected_revision !== undefined) {
      if (typeof body.expected_revision !== "number" || !Number.isInteger(body.expected_revision) || body.expected_revision < 0) {
        return badRequest("expected_revision must be a non-negative integer");
      }
      expectedRevision = body.expected_revision;
    }
    const uris = body.redirect_uris as string[];
    const invalid = uris.filter((u) => !isAllowedRedirectUri(u));
    if (invalid.length > 0) {
      return badRequest(`redirect URIs must use https:// (or http on a loopback host): ${invalid.join(", ")}`);
    }
    try {
      const r = await new OAuthProvider({ engine }).setRedirectUris(body.client_id, uris, {
        actor: "admin",
        via: "admin_api",
        expectedRevision,
      });
      return Response.json({
        ok: true,
        client_id: r.clientId,
        revision: r.revision,
        before: r.before,
        after: r.after,
        removed: r.removed,
      });
    } catch (e) {
      if (e instanceof GrantNotFoundError) {
        return Response.json({ error: "not_found", detail: `no active client "${body.client_id}"` }, { status: 404 });
      }
      if (e instanceof GrantConflictError) {
        return Response.json({ error: "grant_conflict", expected: e.expected, actual: e.actual }, { status: 409 });
      }
      return serverError("set-redirect-uris", e);
    }
  }

  // GET /admin/api/enrollments?client_id= — enrollment codes and the people
  // who redeemed them (= `auth enrollments`), never the code itself.
  if (p === "/admin/api/enrollments" && req.method === "GET") {
    const clientId = url.searchParams.get("client_id") ?? undefined;
    try {
      const rows = await new OAuthProvider({ engine }).listEnrollments(clientId);
      return Response.json({ count: rows.length, enrollments: rows });
    } catch (e) {
      return serverError("enrollments-list", e);
    }
  }

  // POST /admin/api/enrollments — issue a one-time enrollment code
  // (= `auth enroll`). The code is returned ONCE; only its hash persists.
  // `replaces` issues it for the same person as an earlier enrollment.
  if (p === "/admin/api/enrollments" && req.method === "POST") {
    let body: {
      source?: unknown;
      read?: unknown;
      label?: unknown;
      client_id?: unknown;
      ttl_seconds?: unknown;
      replaces?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    const optString = (v: unknown): v is string | undefined =>
      v === undefined || (typeof v === "string" && v.length > 0);
    if (!optString(body.source) || !optString(body.label) || !optString(body.client_id) || !optString(body.replaces)) {
      return badRequest("source, label, client_id and replaces must be non-empty strings when given");
    }
    if (body.source === undefined && body.replaces === undefined) return badRequest("source or replaces required");
    if (
      body.read !== undefined &&
      (!Array.isArray(body.read) || !body.read.every((x) => typeof x === "string" && x.length > 0))
    ) {
      return badRequest("read must be an array of source ids");
    }
    if (
      body.ttl_seconds !== undefined &&
      (typeof body.ttl_seconds !== "number" || !Number.isInteger(body.ttl_seconds) || body.ttl_seconds <= 0)
    ) {
      return badRequest("ttl_seconds must be a positive integer");
    }
    try {
      const r = await new OAuthProvider({ engine }).issueEnrollment(
        {
          ...(body.source !== undefined ? { sourceId: body.source } : {}),
          ...(Array.isArray(body.read) && body.read.length > 0 ? { federatedRead: body.read as string[] } : {}),
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.client_id !== undefined ? { clientId: body.client_id } : {}),
          ...(typeof body.ttl_seconds === "number" ? { ttlSeconds: body.ttl_seconds } : {}),
          ...(body.replaces !== undefined ? { replaces: body.replaces } : {}),
        },
        { actor: "admin", via: "admin_api" },
      );
      return Response.json({
        ok: true,
        enrollment_id: r.id,
        code: r.code,
        source_id: r.sourceId,
        federated_read: r.federatedRead,
        label: r.label,
        client_id: r.clientId,
        spend_id: r.spendId,
        replaces: r.replaces,
        expires_at: r.expiresAt,
        note: "Give this code to the person. It works once — store nothing else.",
      });
    } catch (e) {
      // Every refusal here is an operator input problem (unknown source,
      // client or enrollment, a client not in enrollment mode, a ttl out of
      // range); the messages name ids the operator typed, nothing internal.
      const msg = e instanceof Error ? e.message : "";
      if (/^(?:Unknown |Client '|ttl must|an enrollment needs|a replacement )/.test(msg)) return badRequest(msg);
      return serverError("enrollments-issue", e);
    }
  }

  // POST /admin/api/revoke-enrollment — kill a code nobody redeemed yet
  // (= `auth revoke-enrollment`). Audited.
  if (p === "/admin/api/revoke-enrollment" && req.method === "POST") {
    let body: { id?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.id !== "string" || body.id.length === 0) return badRequest("id required");
    try {
      const ok = await new OAuthProvider({ engine }).revokeEnrollment(body.id, { actor: "admin", via: "admin_api" });
      if (!ok) {
        return Response.json({ error: `no live enrollment "${body.id}" (used, revoked or unknown)` }, { status: 404 });
      }
      return Response.json({ ok: true, enrollment_id: body.id, revoked: true });
    } catch (e) {
      return serverError("revoke-enrollment", e);
    }
  }

  // POST /admin/api/revoke-grant — cut off one person who redeemed her code:
  // revoke the enrollment and delete every token minted under it
  // (= `auth revoke-grant`). Others on the same connector are untouched.
  if (p === "/admin/api/revoke-grant" && req.method === "POST") {
    let body: { id?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (typeof body.id !== "string" || body.id.length === 0) return badRequest("id required");
    try {
      const r = await new OAuthProvider({ engine }).revokeGrant(body.id, { actor: "admin", via: "admin_api" });
      if (!r.revoked) return Response.json({ error: `no enrollment "${body.id}"` }, { status: 404 });
      return Response.json({ ok: true, enrollment_id: body.id, revoked: true, tokens_deleted: r.tokens });
    } catch (e) {
      return serverError("revoke-grant", e);
    }
  }

  // GET /admin/api/requests?page=N — recent MCP request log rows (RequestLog
  // page). The table (mig 046) exists; a request-logger populates it. Paginated.
  if (p === "/admin/api/requests" && req.method === "GET") {
    try {
      const PER = 25;
      const page = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
      // Optional filters (all parameterized) so an operator can isolate one
      // agent's traffic, one operation, or the failures. `total` honours the
      // same filter so pagination stays correct.
      const filters: unknown[] = [];
      const clauses: string[] = [];
      const agent = url.searchParams.get("agent");
      // The names people gave, by the logged one: an app signed in with OAuth is logged by its client id, a key by its first name.
      const appNames = `(SELECT client_id AS logged, client_name AS name FROM oauth_clients
        UNION ALL SELECT DISTINCT n.name, ${keyLabelSql("n.name")} FROM access_tokens n WHERE n.display_name IS NOT NULL)`;
      if (agent) {
        filters.push(agent);
        clauses.push(`(agent_name = $${filters.length} OR agent_name IN (SELECT a.logged FROM ${appNames} a WHERE lower(a.name) = lower($${filters.length})))`);
      }
      const operation = url.searchParams.get("operation");
      if (operation) { filters.push(operation); clauses.push(`operation = $${filters.length}`); }
      const status = url.searchParams.get("status");
      if (status) { filters.push(status); clauses.push(`status = $${filters.length}`); }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const { hideMembers, ownerMember } = await callsHidden(engine);
      const at = filters.length + 3;
      const othersCall = othersCallSql(at);
      const callers = callerLogEnabled();
      const callerSql = !callers ? "" : !hideMembers ? "client_address, client_address_kind, client_app," : `
                CASE WHEN ${othersAddressSql(at)} THEN NULL ELSE client_address END AS client_address,
                CASE WHEN client_address_kind IS NOT NULL AND ${othersAddressSql(at)} THEN 'hidden' ELSE client_address_kind END AS client_address_kind,
                CASE WHEN ${othersAddressSql(at)} THEN NULL ELSE client_app END AS client_app,`;
      const paramsSql = !hideMembers ? "params, left(error_message, 300) AS error_message"
        : `CASE WHEN ${othersCall} THEN NULL ELSE params END AS params,
           CASE WHEN ${othersCall} AND error_message IS NOT NULL THEN 'withheld: another member''s request' ELSE left(error_message, 300) END AS error_message`;
      const rows = await engine.query<Record<string, unknown>>(
        // error_message capped (left(...,300)) — admin-only, but it can carry
        // upstream payload/path text; no need to ship the raw blob to the UI.
        // `params` is stored already-redacted (param-redaction.ts), so shipping
        // it lets the operator see WHAT a misbehaving agent called.
        `SELECT id, token_name, agent_name, operation, latency_ms, status, ${callerSql} ${paramsSql},
                (SELECT a.name FROM ${appNames} a WHERE a.logged = mcp_request_log.agent_name LIMIT 1) AS app_name,
                created_at::text AS created_at
           FROM mcp_request_log ${where}
          ORDER BY created_at DESC, id DESC
          LIMIT $${filters.length + 1} OFFSET $${filters.length + 2}`,
        hideMembers ? [...filters, PER, (page - 1) * PER, ownerMember] : [...filters, PER, (page - 1) * PER],
      );
      const total = await engine.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM mcp_request_log ${where}`,
        filters,
      );
      return Response.json({
        page,
        per_page: PER,
        total: total.rows[0]?.n ?? 0,
        rows: rows.rows,
        db_enabled: requestLogDbEnabled(),
        retention_days: requestLogRetentionDays(),
        callers,
      });
    } catch (e) {
      return serverError("requests", e);
    }
  }

  // GET /admin/api/requests/addresses?agent=<key name or client id>: where its calls came from. The calls whose details
  // the list above keeps from the owner are only counted.
  if (p === "/admin/api/requests/addresses" && req.method === "GET") {
    const agent = url.searchParams.get("agent");
    if (!agent) return badRequest("agent required");
    try {
      if (!callerLogEnabled()) return Response.json({ on: false, addresses: [], more: false, hidden_calls: 0 });
      const { hideMembers, ownerMember } = await callsHidden(engine);
      return Response.json({ on: true, ...await readCallerAddresses(engine, agent, hideMembers ? { hidden: { sql: othersAddressSql(3), params: [ownerMember] } } : {}) });
    } catch (e) {
      return serverError("request-addresses", e);
    }
  }

  // GET /admin/api/jobs/watch[?kind=<kind>] — job queue snapshot (JobsWatch
  // page): status counts + the most-recent jobs, of one kind when asked, the
  // kinds present so the page can offer them, and how the last 24 hours went.
  if (p === "/admin/api/jobs/watch" && req.method === "GET") {
    try {
      const kindParam = url.searchParams.get("kind");
      const kind = kindParam !== null && kindParam !== "" && isValidKind(kindParam) ? kindParam : null;
      const counts = await engine.query<{ status: string; n: number }>(
        "SELECT status, count(*)::int AS n FROM jobs WHERE ($1::text IS NULL OR kind = $1) GROUP BY status ORDER BY status",
        [kind],
      );
      const rows = await engine.query<Record<string, unknown> & { kind: string; last_error: string | null }>(
        `SELECT id, kind, status, retry_count, left(last_error, 500) AS last_error,
                created_at::text AS created_at,
                started_at::text AS started_at, finished_at::text AS finished_at
           FROM jobs
          WHERE ($1::text IS NULL OR kind = $1)
          ORDER BY created_at DESC
          LIMIT 25`,
        [kind],
      );
      // A job's error text can quote what it was working on (a slug, a model's
      // reply), so the page gets a fixed code instead of the text.
      const recent = rows.rows.map(({ last_error, ...j }) => ({
        ...j,
        error_code: last_error ? jobErrorCode(j.kind, last_error) : null,
      }));
      const kinds = await engine.query<{ kind: string }>("SELECT DISTINCT kind FROM jobs ORDER BY kind");
      return Response.json({ counts: counts.rows, recent, kinds: kinds.rows.map((k) => k.kind), kind, day: await jobsLastDay(engine, kind) });
    } catch (e) {
      return serverError("jobs-watch", e);
    }
  }

  // GET /admin/api/agents/spend — per-OAuth-client daily spend vs budget cap.
  // The mig-081 spend ledger enforces budget_usd_per_day on paid ops; this is
  // the read side so an operator can see who is near their cap.
  if (p === "/admin/api/agents/spend" && req.method === "GET") {
    try {
      const rows = await engine.query<Record<string, unknown>>(
        `SELECT c.client_id, c.client_name, c.budget_usd_per_day AS cap_usd_per_day,
                COALESCE((SELECT SUM(spend_cents) FROM mcp_spend_log
                            WHERE client_id = c.client_id
                              AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0) AS spent_cents_today,
                COALESCE((SELECT SUM(estimated_cents) FROM mcp_spend_reservations
                            WHERE client_id = c.client_id AND status = 'pending'
                              AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                              AND expires_at > now()), 0) AS pending_cents
           FROM oauth_clients c
          WHERE c.deleted_at IS NULL
          ORDER BY c.client_name`,
      );
      return Response.json({ agents: rows.rows });
    } catch (e) {
      return serverError("agents-spend", e);
    }
  }

  // GET /admin/api/spend/report?days=N — the ledger by model, feature and
  // spender, with the calls the totals cannot price. ?month=1: the current
  // UTC month so far instead.
  if (p === "/admin/api/spend/report" && req.method === "GET") {
    if (url.searchParams.get("month") === "1") {
      try {
        return Response.json(await spendReport(engine, { month: true }));
      } catch (e) {
        return serverError("spend-report", e);
      }
    }
    const raw = url.searchParams.get("days");
    const days = raw === null ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 366) {
      return badRequest("days must be a whole number from 1 to 366");
    }
    try {
      return Response.json(await spendReport(engine, { days }));
    } catch (e) {
      return serverError("spend-report", e);
    }
  }

  // GET /admin/api/timeseries?days=7|30|90 — per-UTC-day series for the
  // Overview charts, with totals for the equal-length previous window.
  if (p === "/admin/api/timeseries" && req.method === "GET") {
    const raw = url.searchParams.get("days");
    if (raw !== null && raw !== "7" && raw !== "30" && raw !== "90") {
      return badRequest("days must be 7, 30 or 90");
    }
    try {
      return Response.json(await adminTimeseries(engine, { days: Number(raw ?? 30) as TimeseriesDays }));
    } catch (e) {
      return serverError("timeseries", e);
    }
  }

  // GET /admin/api/graph/hubs?limit=N — the most connected pages (Graph home).
  if (p === "/admin/api/graph/hubs" && req.method === "GET") {
    const raw = url.searchParams.get("limit");
    if (raw !== null && !/^-?\d{1,9}$/.test(raw)) {
      return badRequest("limit must be a whole number from 1 to 50");
    }
    try {
      const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
      return Response.json(await runWithIsolation(access.isolation, access.folder, () =>
        graphHubs(engine, { limit: raw === null ? 20 : Number(raw), ...(access.isolation ? { closedSources: access.isolation.closed } : {}) })));
    } catch (e) {
      return serverError("graph-hubs", e);
    }
  }

  // GET /admin/api/numbers — pages of each type as the page list shows them, and the facts in force, for Home.
  if (p === "/admin/api/numbers" && req.method === "GET") {
    try {
      const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
      const sources = access.readSources;
      return Response.json(await runWithIsolation(access.isolation, access.folder, async () => {
        const types = await countPagesByType(deps.storage, sources === undefined ? {} : { sourceIds: sources });
        const facts = await engine.query<{ n: number }>(
          // scope: upstream the owner's own read set and isolation; undefined is the whole brain
          `SELECT count(*)::int AS n FROM entity_facts f WHERE ${eligibleFactSql("f", false)} AND ($1::text[] IS NULL OR f.source_id = ANY($1::text[]))`,
          [sources ?? null],
        );
        return { types, names: await ownNames(deps.storage, types), total: types.reduce((sum, t) => sum + t.pages, 0), facts: facts.rows[0]!.n };
      }));
    } catch (e) {
      return serverError("numbers", e);
    }
  }

  // GET /admin/api/subjects?q= — what the facts are about, for the finder on Facts.
  if (p === "/admin/api/subjects" && req.method === "GET") {
    try {
      const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
      return Response.json({ subjects: await runWithIsolation(access.isolation, access.folder, () => factSubjects(engine, {
        words: (url.searchParams.get("q") ?? "").slice(0, 200), limit: 20, remote: false, sourceIds: access.readSources,
      })) });
    } catch (e) {
      return serverError("subjects", e);
    }
  }

  // GET /admin/api/onboarding — first-run checklist state and the MCP address.
  if (p === "/admin/api/onboarding" && req.method === "GET") {
    try {
      const steps = await onboardingSteps(engine);
      const status: OnboardingStatus = {
        mcp_url: `${resolveIssuer(url)}/mcp`,
        public_url_set: (process.env.MEMRAIN_PUBLIC_URL ?? "").trim().length > 0,
        steps,
        // A failed timing write (read-only database, lock timeout) must not take the checklist down with it.
        timing: await recordOnboardingTiming(engine, steps).catch((e: unknown) => {
          console.warn(`[admin] onboarding timing not recorded: ${e instanceof Error ? e.message : String(e)}`);
          return NO_TIMING;
        }),
      };
      return Response.json(status);
    } catch (e) {
      return serverError("onboarding", e);
    }
  }

  // GET /admin/api/stats — dashboard rollup counts (auth surface).
  if (p === "/admin/api/stats" && req.method === "GET") {
    try {
      const r = await engine.query<Record<string, number>>(
        `SELECT
           (SELECT count(*)::int FROM oauth_clients WHERE deleted_at IS NULL) AS connected_agents,
           (SELECT count(*)::int FROM oauth_tokens WHERE token_type = 'access' AND revoked_at IS NULL
               AND expires_at > extract(epoch FROM now())) AS active_tokens,
           (SELECT count(*)::int FROM access_tokens WHERE revoked_at IS NULL) AS active_api_keys,
           (SELECT count(*)::int FROM mcp_request_log WHERE created_at > now() - interval '24 hours'
               AND ${NOT_PANEL_ROW} AND ${AGENT_CALL}) AS requests_today`,
      );
      return Response.json(r.rows[0] ?? {});
    } catch (e) {
      return serverError("stats", e);
    }
  }

  // GET /admin/api/daemons — schedules, pauses, last runs, scheduler leader.
  if (p === "/admin/api/daemons" && req.method === "GET") {
    try {
      return Response.json(await daemonsStatus(engine));
    } catch (e) {
      return serverError("daemons", e);
    }
  }

  // POST /admin/api/daemons/control — pause, resume, enable or disable a
  // daemon, for every source or one (= `memrain daemons ...`). Audited.
  if (p === "/admin/api/daemons/control" && req.method === "POST") {
    let body: { action?: unknown; daemon?: unknown; source_id?: unknown; reason?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return badRequest("invalid JSON body");
    }
    if (body === null || typeof body !== "object") return badRequest("invalid JSON body");
    try {
      return Response.json(await controlDaemon(engine, body, "admin"));
    } catch (e) {
      if (e instanceof OperationError) return badRequest(e.message);
      return serverError("daemons-control", e);
    }
  }

  // GET /admin/api/health-indicators — app access about to end + error-rate tiles.
  // Access ends for an app whose newest sign-in (refresh token) runs out unused,
  // and for a key with an end date. Access tokens never count: the app renews
  // them itself. Neither does anything issued for 7 days or less (a worker
  // token): it is meant to end. What the verifier refuses for its member has
  // ended already.
  if (p === "/admin/api/health-indicators" && req.method === "GET") {
    try {
      const r = await engine.query<{
        access_ending_7d: number;
        total_24h: number;
        errors_24h: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM (
              (SELECT DISTINCT ON (client_id) created_at, to_timestamp(expires_at) AS ends_at FROM oauth_tokens
               WHERE token_type = 'refresh' AND revoked_at IS NULL AND expires_at > extract(epoch FROM now())
                 AND ${grantNotRevoked("oauth_tokens")} AND ${unboundAllowed("oauth_tokens")}
                 AND EXISTS (SELECT 1 FROM oauth_clients c LEFT JOIN oauth_enrollments e ON oauth_tokens.grant_bound AND e.id = oauth_tokens.grant_id
                              WHERE c.client_id = oauth_tokens.client_id AND c.deleted_at IS NULL AND ${membersAllow("e.member_id", "c.member_id")})
               ORDER BY client_id, expires_at DESC)
              UNION ALL
              SELECT created_at, expires_at FROM access_tokens WHERE revoked_at IS NULL AND expires_at > now() AND ${membersAllow("access_tokens.member_id")}
            ) live WHERE ends_at <= now() + interval '7 days' AND ends_at - created_at > interval '7 days') AS access_ending_7d,
           (SELECT count(*)::int FROM mcp_request_log WHERE created_at > now() - interval '24 hours'
               AND ${NOT_PANEL_ROW} AND ${AGENT_CALL}) AS total_24h,
           (SELECT count(*)::int FROM mcp_request_log WHERE created_at > now() - interval '24 hours'
               AND status <> 'success' AND ${NOT_PANEL_ROW} AND ${AGENT_CALL}) AS errors_24h`,
      );
      const row = r.rows[0];
      const total = row?.total_24h ?? 0;
      const errRate = total > 0 ? ((row?.errors_24h ?? 0) / total) * 100 : 0;
      return Response.json({
        access_ending_7d: row?.access_ending_7d ?? 0,
        error_rate_24h: Math.round(errRate * 10) / 10,
      });
    } catch (e) {
      return serverError("health-indicators", e);
    }
  }

  return null; // not a known data route
}
