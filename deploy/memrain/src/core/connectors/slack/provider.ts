/**
 * The Slack provider: a bot token for the operator's own Slack app, read-only.
 *
 * Two ways in, both ending in one sealed bot token per workspace:
 *
 *   - OAuth v2 (slack.com/oauth/v2/authorize, then oauth.v2.access) with the
 *     operator's app (MEMRAIN_SLACK_OAUTH_CLIENT_ID / _SECRET, or a
 *     bring-your-own app saved in the admin, which wins). The app holds a
 *     client secret and is not opted into PKCE, which Slack would refuse
 *     (`pkce_not_allowed`), so no code challenge is sent. Opting in is
 *     irreversible and makes the app a public client whose code exchange
 *     sends no client secret, which a server that keeps one gains nothing from. Slack takes the bot
 *     scopes comma-separated and answers the code exchange with HTTP 200 and
 *     `ok: false` on failure, which the connect flow reads as a failed exchange.
 *   - A bot token pasted from an internal app's "OAuth & Permissions" page,
 *     checked with auth.test before it is stored. Slack lists the token's
 *     scopes in the X-OAuth-Scopes header; a token that can do more than read
 *     channels and users is refused.
 *
 * Scopes: `channels:history channels:read users:read` for public channels,
 * plus `groups:history groups:read` only when private channels are ticked.
 * Slack adds every scope the app was ever granted in the workspace to a new
 * grant, so a grant may carry the private-channel scopes on top of a public
 * request (`grantIncludesPriorConsent`); a write scope is refused all the same.
 * Direct messages are never read with the bot: it only sees the DMs sent to it.
 *
 * A person's own Slack (`slack_user`, decision Q3 of the member-parity plan):
 * the same app, asked for user scopes only (`user_scope`, an empty `scope`),
 * so Slack hands back the person's own token under `authed_user` and no bot
 * token. It reads every conversation the person is in, DMs and private
 * channels included, into a chat source only that person holds. The account
 * is the person in the workspace: pinned to "<team id>:<user id>", labelled
 * "<team> (@<user>)", so two people of one workspace hold two accounts and
 * one Slack user is never held by two people. auth.test is asked with the
 * token itself and must name the same user and team as the token response.
 * A pasted token stays a bot token: a user token has no person to bind it to.
 *
 * The account is the workspace: labelled by its name, pinned by its team id,
 * so a reconnect into another workspace is refused. The app has one bot token
 * per workspace, so a token is never revoked while another live account of
 * the same workspace holds it (`tokenPerIdentity`). Bot tokens do not expire
 * unless the app opts into token rotation; with rotation off nothing renews.
 * Disconnecting calls auth.revoke with the token itself, which needs no app.
 *
 * Rate limits: conversations.history, conversations.replies and
 * conversations.info are Tier 3 (about 50 a minute) for an internal app, so an
 * account's requests are spaced 1.2 s apart. The limit is the app's per
 * workspace, shared by the bot and every person of the workspace, so every
 * account of one workspace also queues on one budget (`slack:<team id>`), a
 * 429 holds them all for its Retry-After, and each account's run sends at most
 * MEMRAIN_SLACK_REQUESTS_PER_RUN requests before leaving the budget to the
 * others (it resumes from its cursors next run). Apps distributed outside the
 * Slack Marketplace get far lower history limits; the setup guide says to
 * keep the app internal to the workspace.
 */
import type { FetchFn } from "../client.ts";
import { readTextCapped } from "../client.ts";
import { PROVIDER_USER_ID } from "../model.ts";
import type { ConnectorProvider, HistoryWindow, ProviderIdentity } from "../providers.ts";
import type { SyncAccount } from "../sync-engine.ts";
import { SLACK_API_ORIGIN } from "./api.ts";
import { DEFAULT_SLACK_HISTORY_DAYS, SLACK_PRIVATE_SERVICE, SLACK_SERVICE, SLACK_USER_SERVICE, slackAdapter } from "./adapter.ts";

export { SLACK_API_ORIGIN };
export const SLACK_PUBLIC_SCOPES = ["channels:history", "channels:read", "users:read"] as const;
export const SLACK_PRIVATE_SCOPES = ["groups:history", "groups:read"] as const;
export const SLACK_USER_SCOPES = [
  "channels:history", "channels:read", "groups:history", "groups:read", "im:history", "im:read", "mpim:history", "mpim:read", "users:read",
] as const;
/** Tier 3 is about 50 requests a minute per method and workspace. */
export const SLACK_MIN_SPACING_MS = 1_200;
/** Requests one account's run may send (MEMRAIN_SLACK_REQUESTS_PER_RUN), so its workspace's budget reaches the others. */
export const SLACK_REQUESTS_PER_RUN = 300;
const TEAM_ID_RE = /^[TE][A-Z0-9]{2,30}$/;
const USER_ID_RE = /^[UW][A-Z0-9]{2,30}$/;
const TIMEOUT_MS = 15_000;
const MAX_BODY = 64 * 1024;
const BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9-]{10,250}$/;

/** Why a pasted token was not taken, as a code the admin page puts into words. */
export class SlackTokenError extends Error {
  constructor(readonly code: "key_invalid" | "key_rejected" | "scope_mismatch" | "identity" | "provider_unavailable") {
    super(`slack token refused (${code})`);
    this.name = "SlackTokenError";
  }
}

interface AuthTest {
  team: string;
  teamId: string;
  /** The token's scopes from X-OAuth-Scopes; null when Slack did not send the header. */
  scopes: string[] | null;
}

interface UserAuthTest {
  team: string;
  teamId: string;
  user: string;
  userId: string;
}

/** auth.test with a bot token: who it belongs to and what it may do. */
async function authTest(fetch: FetchFn, token: string): Promise<AuthTest> {
  const { body, res } = await authTestBody(fetch, token);
  // A bot token names its bot; a user token does not.
  if (typeof body.bot_id !== "string" || body.bot_id === "") throw new SlackTokenError("key_invalid");
  const team = typeof body.team === "string" ? body.team.trim() : "";
  const teamId = typeof body.team_id === "string" ? body.team_id.trim() : "";
  if (team === "" || !TEAM_ID_RE.test(teamId)) throw new SlackTokenError("identity");
  const header = res.headers.get("x-oauth-scopes");
  const scopes = header === null ? null : [...new Set(header.split(",").map(s => s.trim()).filter(s => s !== ""))];
  return { team, teamId, scopes };
}

/** auth.test with a person's user token: the person and the workspace it reads as. */
async function userAuthTest(fetch: FetchFn, token: string): Promise<UserAuthTest> {
  const { body } = await authTestBody(fetch, token);
  if (body.bot_id !== undefined && body.bot_id !== null && body.bot_id !== "") throw new SlackTokenError("key_invalid");
  const team = typeof body.team === "string" ? body.team.trim() : "";
  const teamId = typeof body.team_id === "string" ? body.team_id.trim() : "";
  const user = typeof body.user === "string" ? body.user.trim() : "";
  const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
  if (team === "" || user === "" || !TEAM_ID_RE.test(teamId) || !USER_ID_RE.test(userId)) throw new SlackTokenError("identity");
  return { team, teamId, user, userId };
}

async function authTestBody(fetch: FetchFn, token: string): Promise<{ body: Record<string, unknown>; res: Response }> {
  let res: Response;
  try {
    res = await fetch(`${SLACK_API_ORIGIN}/api/auth.test`, {
      method: "GET",
      redirect: "manual",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new SlackTokenError("provider_unavailable");
  }
  if (res.status !== 200) throw new SlackTokenError(res.status === 429 || res.status >= 500 ? "provider_unavailable" : "key_rejected");
  const text = await readTextCapped(res, MAX_BODY);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text ?? "") as Record<string, unknown>;
  } catch {
    throw new SlackTokenError("provider_unavailable");
  }
  if (body.ok !== true) throw new SlackTokenError("key_rejected");
  return { body, res };
}

/**
 * The person's own grant in an oauth.v2.access answer to a user-scope request:
 * `authed_user`, as a token response. Null without a user token there.
 */
export function slackUserGrant(tokenResponse: Record<string, unknown>): Record<string, unknown> | null {
  const raw = tokenResponse.authed_user;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  if (u.token_type !== "user" || typeof u.access_token !== "string" || u.access_token === "") return null;
  return {
    access_token: u.access_token,
    token_type: "user",
    ...(typeof u.scope === "string" ? { scope: u.scope } : {}),
    ...(typeof u.refresh_token === "string" && u.refresh_token !== "" ? { refresh_token: u.refresh_token } : {}),
    ...(typeof u.expires_in === "number" ? { expires_in: u.expires_in } : {}),
  };
}

/** Who a person's user token reads as, checked with Slack against what the token response named. */
async function identifyUser(fetch: FetchFn, accessToken: string, tokenResponse: Record<string, unknown>): Promise<ProviderIdentity> {
  const authed = tokenResponse.authed_user as Record<string, unknown> | undefined;
  const team = tokenResponse.team as Record<string, unknown> | null | undefined;
  if (slackUserGrant(tokenResponse)?.access_token !== accessToken) throw new Error("slack granted no user token");
  const who = await userAuthTest(fetch, accessToken);
  if (authed?.id !== who.userId || (team?.id !== undefined && team.id !== who.teamId)) throw new Error("slack named another user than its token reads as");
  return { label: `${who.team} (@${who.user})`, userId: `${who.teamId}:${who.userId}` };
}

/** The workspace an account reads, from the id it is pinned to (the team, or "<team>:<user>"). */
export function slackTeamId(account: Pick<SyncAccount, "config">): string | null {
  const pinned = account.config?.[PROVIDER_USER_ID];
  if (typeof pinned !== "string") return null;
  const team = pinned.split(":")[0]!;
  return TEAM_ID_RE.test(team) ? team : null;
}

/** The request budget every account of one workspace shares; an account whose workspace is unknown has its own. */
export function slackWorkspaceKey(account: Pick<SyncAccount, "id" | "config">): string {
  const team = slackTeamId(account);
  return team === null ? `slack:account:${account.id}` : `slack:${team}`;
}

function requestsPerRun(env: NodeJS.ProcessEnv): number {
  const n = Number((env["MEMRAIN_SLACK_REQUESTS_PER_RUN"] ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : SLACK_REQUESTS_PER_RUN;
}

/** The services a token's scopes cover; null when they are anything but read-only channel and user scopes. */
export function servicesForScopes(scopes: readonly string[]): string[] | null {
  const allowed = new Set<string>([...SLACK_PUBLIC_SCOPES, ...SLACK_PRIVATE_SCOPES]);
  if (scopes.some(s => !allowed.has(s))) return null;
  if (!SLACK_PUBLIC_SCOPES.every(s => scopes.includes(s))) return null;
  return SLACK_PRIVATE_SCOPES.every(s => scopes.includes(s)) ? [SLACK_SERVICE, SLACK_PRIVATE_SERVICE] : [SLACK_SERVICE];
}

/** auth.revoke's answers for a token that no longer works: nothing is left to end. */
const DEAD_TOKEN_ERRORS = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed"]);

async function revokeToken(fetch: FetchFn, token: string): Promise<boolean | "invalid"> {
  try {
    const res = await fetch(`${SLACK_API_ORIGIN}/api/auth.revoke`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: "",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) return false;
    const body = JSON.parse((await readTextCapped(res, MAX_BODY)) ?? "") as { ok?: unknown; error?: unknown };
    if (body.ok === true) return true;
    return typeof body.error === "string" && DEAD_TOKEN_ERRORS.has(body.error) ? "invalid" : false;
  } catch {
    return false;
  }
}

const SLACK_HISTORY: HistoryWindow = {
  kind: "chat", defaultDays: DEFAULT_SLACK_HISTORY_DAYS, choices: [14, 90, 365, 1095],
  limit: "On Slack's free plan only the last 90 days can be read.",
};

export function slackProvider(): ConnectorProvider {
  return {
    id: "slack",
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    baseScopes: [],
    services: {
      [SLACK_SERVICE]: { scopes: [...SLACK_PUBLIC_SCOPES], sourceKinds: ["chat"], history: SLACK_HISTORY, minSpacingMs: SLACK_MIN_SPACING_MS },
      [SLACK_PRIVATE_SERVICE]: { scopes: [...SLACK_PRIVATE_SCOPES], sourceKinds: ["chat"], history: SLACK_HISTORY, minSpacingMs: SLACK_MIN_SPACING_MS, optIn: true },
      [SLACK_USER_SERVICE]: { scopes: [...SLACK_USER_SCOPES], sourceKinds: ["chat"], history: SLACK_HISTORY, minSpacingMs: SLACK_MIN_SPACING_MS, userToken: true },
    },
    pkce: false,
    scopeSeparator: ",",
    grantIncludesPriorConsent: true,
    tokenPerIdentity: true,
    callbackErrorCode: ({ error }) => (error === "access_denied" ? "consent_declined" : null),
    userGrant: slackUserGrant,
    identify: async ({ fetch, accessToken, tokenResponse, services }): Promise<ProviderIdentity> => {
      if (services?.includes(SLACK_USER_SERVICE)) return identifyUser(fetch, accessToken, tokenResponse);
      // Otherwise only a bot token is asked for; a user token would read as its user.
      if (tokenResponse.token_type !== "bot") throw new Error("slack granted no bot token");
      const who = await authTest(fetch, accessToken);
      return { label: who.team, userId: who.teamId };
    },
    revoke: ({ fetch, token }) => revokeToken(fetch, token),
    revokeWith: "access_token",
    pastedToken: {
      async verify({ fetch, token }) {
        if (!BOT_TOKEN_RE.test(token)) throw new SlackTokenError("key_invalid");
        const who = await authTest(fetch, token);
        const services = who.scopes === null ? null : servicesForScopes(who.scopes);
        if (services === null) throw new SlackTokenError("scope_mismatch");
        return { identity: { label: who.team, userId: who.teamId }, scopes: [...who.scopes!].sort(), services };
      },
    },
    sync: {
      apiOrigin: SLACK_API_ORIGIN,
      adapter: (account, ctx) => slackAdapter(account, { ...(ctx.now ? { now: ctx.now } : {}), ...(ctx.engine ? { engine: ctx.engine } : {}), env: ctx.env }),
      sharedBudget: (account, env) => ({ key: slackWorkspaceKey(account), minSpacingMs: SLACK_MIN_SPACING_MS, requestsPerRun: requestsPerRun(env) }),
    },
  };
}
