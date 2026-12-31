/**
 * Connect a provider account with OAuth 2.0 authorization code + PKCE (S256);
 * a provider marked `pkce: false` (Slack) gets the code flow without PKCE.
 *
 * start: the signed-in admin picks a provider, services and a source. A random
 * state and PKCE verifier are minted; the database keeps only the state's hash,
 * the hash of the admin session id and the verifier sealed in the vault, for
 * ten minutes. The admin's browser is sent to the provider.
 *
 * complete: the provider redirects back with `code` and `state`. The state is
 * consumed by one conditional UPDATE before anything else, so it works once,
 * whatever happens next. It must belong to the same session and the same
 * provider — that stops an attacker from completing a connect with their own
 * code in the victim's session, which would pour the attacker's mailbox into
 * the victim's brain. The code is exchanged server to server, the granted
 * scopes must equal the requested read-only set exactly, or, for a request
 * widened by companion services, exactly the account's own services' scopes
 * (anything else is refused and the token revoked), and the account is stored
 * disabled with its tokens sealed. Nothing syncs until the owner enables it.
 *
 * A refused token is not revoked when that could end a live account's access:
 * for a provider that combines grants, revoking any token of a user's grant
 * revokes all of it. The account label (an email) cannot prove two tokens
 * belong to different users, since a renamed user keeps the grant, so while
 * any live account of that provider exists a refused token is left alone and
 * the connect fails with a `*_not_revoked` code. Nothing is stored either way.
 *
 * Every connect is bound to an admin session: Lite serves no member app, so
 * no member starts one. The callback still refuses a state a member started in
 * Memrain Pro, and its member checks keep guarding rows a Pro database holds.
 *
 * The redirect URI comes from configuration, never from the request. Errors
 * carry a code and a fixed message; provider text, codes and tokens are never
 * echoed.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { getSource } from "../sources.ts";
import { readServesPolicy } from "../caller-access.ts";
import { ownerOnlySource } from "../owner-only.ts";
import { readsPrivateChats } from "./private-chats.ts";
import { heldByMember } from "../member-sources.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { applyConnectPlacement, approveConnectPlacement, CollectionError, type ConnectPlacement } from "../collections.ts";
import type { GrantActor } from "../oauth-provider.ts";
import { readTextCapped, type FetchFn } from "./client.ts";
import {
  assertConnectorName,
  cleanLabel,
  createAccount,
  findAccount,
  findAccountByUserId,
  freeCollidingRef,
  getAccount,
  markNeedsReconnect,
  readCredential,
  type StoredCredential,
  setAccountConfig,
  setAccountStatus,
  storeCredential,
  type ConnectorAccount,
  type TokenSet,
} from "./accounts.ts";
import { GOOGLE_CALENDAR_SERVICE } from "./google/calendar.ts";
import { GOOGLE_DRIVE_SERVICE } from "./google/drive.ts";
import { GOOGLE_GMAIL_SERVICE } from "./google/gmail.ts";
import { OUTLOOK_CALENDAR_SERVICE } from "./microsoft/calendar.ts";
import { ONEDRIVE_SERVICE, SHAREPOINT_SERVICE } from "./microsoft/drive.ts";
import { OUTLOOK_MAIL_SERVICE } from "./microsoft/mail.ts";
import { TEAMS_CHAT_SERVICE } from "./microsoft/teams-chat.ts";
import { TEAMS_TRANSCRIPTS_SERVICE } from "./microsoft/teams-transcripts.ts";
import { SLACK_USER_SERVICE } from "./slack/adapter.ts";
import { MAILBOX_ADDRESS, OAUTH_CLIENT_ID, PASTED_TOKEN, PROVIDER_TENANT_ID, PROVIDER_USER_ID } from "./model.ts";
import { getOAuthClient } from "./oauth-clients.ts";
import { openNotice, resolveNotice } from "./sync-store.ts";
import { queueSupersededGrant } from "./revocations.ts";
import { acquireWorkerLock, heartbeatWorkerLock, releaseWorkerLock } from "../jobs/worker-lock.ts";
import { grantLockKey, refreshLockId, tokenEndpointRefresh } from "./token-provider.ts";
import { normalizeTenant, oauthEndpoints, type ConnectorProvider, type ProviderRegistry } from "./providers.ts";
import { oauthStateAad, seal, unseal, type Kek } from "./vault.ts";

export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Consumed and expired states linger this long, then the next start prunes them. */
const STATE_RETENTION_MS = 24 * 60 * 60_000;
const PROVIDER_TIMEOUT_MS = 15_000;
const MAX_PROVIDER_BODY = 64 * 1024;
const MAX_CODE = 2048;
const MAX_ERROR_DESCRIPTION = 4096;
const CALLBACK_PATH = "/admin/connectors/callback";
const STATE_RE = /^[\w-]{43}$/;

export type ConnectErrorCode =
  | "connectors_disabled"
  | "unknown_provider"
  | "unknown_service"
  | "source_not_found"
  | "source_kind"
  | "redirect_uri"
  | "no_client"
  | "invalid_tenant"
  | "state_invalid"
  | "state_used"
  | "state_expired"
  | "state_session"
  | "state_provider"
  | "provider_denied"
  | "code_missing"
  | "token_exchange"
  | "scope_mismatch"
  | "scope_mismatch_not_revoked"
  | "identity"
  | "identity_not_revoked"
  | "identity_mismatch"
  | "service_not_granted"
  | "account_not_found"
  | "refresh_in_progress"
  | "admin_consent_required"
  | "consent_declined"
  | "member_not_ready"
  | "service_not_allowed"
  | "mixed_kinds"
  | "service_combination"
  | "source_not_owner_only"
  | "account_not_owned"
  | "member_source"
  | "prior_consent_scopes"
  | "not_team_brain"
  | "account_connected_elsewhere"
  | "tenant_mismatch"
  | "placement_changed";

const MESSAGES: Record<ConnectErrorCode, string> = {
  connectors_disabled: "connectors are off or the connector key is missing",
  unknown_provider: "unknown connector provider",
  unknown_service: "unknown or empty service list for this provider",
  source_not_found: "source not found",
  source_kind: "this source's kind cannot hold that service",
  redirect_uri: "the connector redirect URI must be https (or http on localhost)",
  no_client: "no OAuth client configured for this provider",
  invalid_tenant: "the OAuth client's tenant is not common, organizations, consumers, a directory id or a domain",
  state_invalid: "unknown connect state",
  state_used: "this connect link was already used",
  state_expired: "this connect link expired; start again",
  state_session: "this connect was started in another admin session",
  state_provider: "this connect was started for another provider",
  provider_denied: "the provider refused the connect",
  code_missing: "the provider returned no authorization code",
  token_exchange: "the provider refused the authorization code",
  scope_mismatch: "the provider granted different scopes than requested; the grant was refused",
  scope_mismatch_not_revoked: "the provider granted different scopes than requested; the grant was refused but left in place, because a connected account may share it",
  identity: "could not read the connected account's identity",
  identity_not_revoked: "could not read the connected account's identity; the grant was left in place, because a connected account may share it",
  identity_mismatch: "the account signed in is not the one this account row was connected with; nothing was changed",
  service_not_granted: "the grant does not cover a service this account already reads; nothing was changed",
  account_not_found: "connector account not found",
  refresh_in_progress: "a worker is renewing this account's token; try the disconnect again shortly",
  admin_consent_required: "the account's organization requires an administrator to approve this app before it can connect",
  consent_declined: "the provider says consent was not given: the owner cancelled, or asked an administrator to approve the app first",
  member_not_ready: "this member cannot connect accounts: it is not enabled or has no personal source",
  service_not_allowed: "a member cannot connect this service",
  mixed_kinds: "one connect reads one kind of data; connect mail, calendar and files one at a time",
  service_combination: "a person's own token is connected on its own, never beside the app's services",
  source_not_owner_only: "your own Slack and your Teams chats hold your direct messages: connect them only into an owner-only source (memrain sources owner-only <source> on)",
  account_not_owned: "this account was connected by someone else; nothing was changed",
  member_source: "this source is a member's own; only that member connects accounts to it",
  prior_consent_scopes: "this account already granted the app permissions a member cannot connect with; an administrator must remove the app's extra permissions first",
  not_team_brain: "members connect their own accounts only on a brain that serves several people",
  account_connected_elsewhere: "This account is already connected in Memrain under another owner.",
  tenant_mismatch: "Microsoft approved another organization than the one this app is registered for; nothing was recorded",
  placement_changed: "who reads the brain changed after you approved where this source goes; nothing was connected. Preview the collection again and reconnect",
};

/**
 * What a member may connect, per provider: a person's own mail, calendar and
 * files, and with a Microsoft work account her own Teams chats, the
 * transcripts of her own meetings and the SharePoint sites she picks, each
 * read with her own delegated access into a source only she holds. Teams
 * transcripts and SharePoint need the owner's admin consent for the
 * organization first (admin-consent.ts); without it Microsoft answers
 * `admin_consent_required`. With Slack, her own user token, which reads every
 * conversation she is in, DMs and private channels included.
 */
export const MEMBER_SERVICES: Readonly<Record<string, readonly string[]>> = {
  google: [GOOGLE_GMAIL_SERVICE, GOOGLE_CALENDAR_SERVICE, GOOGLE_DRIVE_SERVICE],
  microsoft: [OUTLOOK_MAIL_SERVICE, OUTLOOK_CALENDAR_SERVICE, ONEDRIVE_SERVICE, TEAMS_CHAT_SERVICE, TEAMS_TRANSCRIPTS_SERVICE, SHAREPOINT_SERVICE],
  slack: [SLACK_USER_SERVICE],
};

/** Whether a connect of `services` asks for the signed-in person's own token (ProviderService.userToken). */
function userTokenGrant(provider: ConnectorProvider, services: readonly string[]): boolean {
  return services.some((s) => Object.hasOwn(provider.services, s) && provider.services[s]!.userToken === true);
}

/**
 * The owner's private chats go only into a source no grantee reads. A Teams
 * account from before the rule is still renewed on a brain that serves one
 * person, where its sync goes on too (teams-chat.ts); `renewing` names the
 * services the account being renewed reads.
 */
async function assertPrivateChatsClosed(engine: Pick<Engine, "query">, sourceId: string, services: readonly string[], renewing: readonly string[], lock = false): Promise<void> {
  if (!readsPrivateChats(services) || await ownerOnlySource(engine, sourceId, lock)) return;
  if (renewing.includes(TEAMS_CHAT_SERVICE) && !(await readServesPolicy(engine)).several) return;
  throw new ConnectError("source_not_owner_only");
}

/** Every scope a member's grant of this provider may hold: the base ones and those of its member services. */
function memberGrantScopes(provider: ConnectorProvider): Set<string> {
  const services = Object.hasOwn(MEMBER_SERVICES, provider.id) ? MEMBER_SERVICES[provider.id]! : [];
  return new Set([
    ...provider.baseScopes,
    ...(provider.optionalGrantScopes ?? []),
    ...services.flatMap((s) => (Object.hasOwn(provider.services, s) ? provider.services[s]!.scopes : [])),
  ]);
}

export class ConnectError extends Error {
  constructor(readonly code: ConnectErrorCode, readonly detail?: Record<string, unknown>) {
    super(MESSAGES[code]);
    this.name = "ConnectError";
  }
}

export interface ConnectDeps {
  engine: Engine;
  /** The loaded connector key; null keeps connectors closed. */
  kek: Kek | null;
  providers: ProviderRegistry;
  fetch?: FetchFn;
  now?: () => number;
  /** Where `MEMRAIN_<PROVIDER>_OAUTH_CLIENT_ID/_SECRET` are read from. */
  env?: NodeJS.ProcessEnv;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function checkRedirect(uri: string): URL | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  if (u.username || u.password || u.hash || u.search) return null;
  if (u.protocol === "https:") return u;
  if (u.protocol === "http:" && isLoopback(u.hostname)) return u;
  return null;
}

/** The callback URI for a provider, derived from the configured public origin. */
export function connectorCallbackUri(publicUrl: string, provider: string): string {
  assertConnectorName(provider, "provider");
  let origin = publicUrl;
  while (origin.endsWith("/")) origin = origin.slice(0, -1);
  const base = checkRedirect(origin);
  if (!base) throw new Error("public URL must be https (or http on localhost) to receive connector callbacks");
  return `${base.origin}${CALLBACK_PATH}/${provider}`;
}

const sha256Hex = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const sessionHash = (id: string) => sha256Hex(`memrain:connector-session\0${id}`);

/** How a state row names its state and its admin session; the state and the session id are never stored. */
export const connectStateHash = sha256Hex;
export const adminSessionHash = sessionHash;
/** Whether a value has the shape of a state we mint, before it is looked up. */
export const isStateShape = (v: unknown): v is string => typeof v === "string" && STATE_RE.test(v);
/** The session a connect is bound to: the admin's. */
export type ConnectSession = { kind: "admin"; id: string };

interface SessionBinding {
  adminHash: string | null;
  memberId: string | null;
  memberHash: string | null;
}

function bindSession(session: ConnectSession): SessionBinding {
  if (session.kind === "admin" && typeof session.id === "string" && session.id !== "") {
    return { adminHash: sessionHash(session.id), memberId: null, memberHash: null };
  }
  throw new ConnectError("state_session");
}

/** Whether a state was started in this admin session; a member's state (made in Pro) never matches. */
function sameSession(row: Pick<StateRow, "admin_session_hash" | "member_id" | "member_session_hash">, session: ConnectSession): boolean {
  let bound: SessionBinding;
  try {
    bound = bindSession(session);
  } catch {
    return false;
  }
  return bound.adminHash !== null && row.admin_session_hash !== null && sameHash(row.admin_session_hash, bound.adminHash);
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

function requireKek(deps: ConnectDeps): Kek {
  if (!deps.kek) throw new ConnectError("connectors_disabled");
  return deps.kek;
}

function requireProvider(deps: ConnectDeps, id: string): ConnectorProvider {
  const p = deps.providers.get(id);
  if (!p) throw new ConnectError("unknown_provider");
  return p;
}

function requestedScopes(provider: ConnectorProvider, services: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of [...provider.baseScopes, ...services.flatMap((svc) => provider.services[svc]!.scopes)]) {
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * The services an account reads after a connect: the ones asked for, plus the
 * explicit-only services it already reads. Those are added one at a time
 * (OneDrive beside SharePoint in one drive source), so connecting another one
 * adds to them; a connect never drops one. In provider order.
 */
function mergedServices(provider: ConnectorProvider, existing: readonly string[], requested: readonly string[]): string[] {
  return Object.keys(provider.services)
    .filter((s) => requested.includes(s) || (existing.includes(s) && provider.services[s]!.explicitOnly === true));
}

/**
 * For a provider that combines grants: the services, other than `services`,
 * whose every scope a stored credential of this provider holds, among the
 * credentials of the same holder (`owner`, see heldScopes). A disconnect
 * deletes the credential (and revoking it ends the combined grant at the
 * provider), so only live grants count. In provider order, so the request is
 * stable.
 */
async function heldCompanionServices(engine: Engine, provider: ConnectorProvider, services: readonly string[], owner: string | null): Promise<string[]> {
  if (provider.combinedGrants !== true) return [];
  const held = await heldScopes(engine, provider, owner);
  return Object.keys(provider.services)
    .filter((s) => !services.includes(s) && provider.services[s]!.explicitOnly !== true && provider.services[s]!.scopes.every((scope) => held.has(scope)));
}

/**
 * The scopes this provider's credentials hold, of one holder only: a member's
 * own accounts (`owner` its id), or the operator's (null). One person's
 * consent never widens another's request.
 */
async function heldScopes(engine: Engine, provider: ConnectorProvider, owner: string | null): Promise<Set<string>> {
  // scope: operator-only the connect flow reads which scopes this provider's credentials hold, never their contents
  const r = await engine.query<{ scopes: string[] | null }>(
    `SELECT c.scopes FROM connector_credentials c JOIN connector_accounts a ON a.id = c.account_id
      WHERE a.provider = $1 AND a.member_id IS NOT DISTINCT FROM $2`,
    [provider.id, owner],
  );
  return new Set(r.rows.flatMap((row) => row.scopes ?? []));
}

/**
 * Scopes a combined grant may carry although nobody asked for them: those of
 * explicit-only services (not connected by this request) that a stored
 * credential already holds, which Google folds into every new grant of the
 * client. Nothing else is tolerated.
 */
async function foldedExplicitScopes(engine: Engine, provider: ConnectorProvider, services: readonly string[], owner: string | null): Promise<Set<string>> {
  const explicit = Object.entries(provider.services).filter(([id, s]) => s.explicitOnly === true && !services.includes(id));
  if (provider.combinedGrants !== true || explicit.length === 0) return new Set();
  const held = await heldScopes(engine, provider, owner);
  return new Set(explicit.flatMap(([, s]) => s.scopes).filter((scope) => held.has(scope)));
}

export interface ResolvedClient {
  clientId: string;
  clientSecret: string;
  /** The app's tenant; null leaves the provider's default in its endpoints. */
  tenant: string | null;
}

/**
 * The provider's OAuth client: the stored bring-your-own one, else the
 * environment's (`MEMRAIN_<PROVIDER>_OAUTH_CLIENT_ID`, `_SECRET` and, for a
 * provider with tenants, the optional `_TENANT`).
 */
export async function resolveClient(deps: ConnectDeps, kek: Kek, provider: string): Promise<ResolvedClient> {
  const stored = await getOAuthClient(deps.engine, kek, provider);
  if (stored) return stored;
  const env = deps.env ?? process.env;
  const key = provider.toUpperCase();
  const clientId = env[`MEMRAIN_${key}_OAUTH_CLIENT_ID`]?.trim() ?? "";
  const clientSecret = env[`MEMRAIN_${key}_OAUTH_CLIENT_SECRET`]?.trim() ?? "";
  if (clientId === "" || clientSecret === "") throw new ConnectError("no_client");
  const rawTenant = env[`MEMRAIN_${key}_OAUTH_TENANT`]?.trim() ?? "";
  const tenant = rawTenant === "" ? null : normalizeTenant(rawTenant);
  if (rawTenant !== "" && tenant === null) throw new ConnectError("invalid_tenant");
  return { clientId, clientSecret, tenant };
}

/** An OAuth app as its accounts renew with it: the client id and the tenant its endpoints name. Never the secret. */
export interface RenewalApp {
  clientId: string;
  /** As configured; null is the provider's default. */
  tenant: string | null;
}

/** The environment's app (`MEMRAIN_<PROVIDER>_OAUTH_CLIENT_ID`, `_SECRET`, `_TENANT`), or null when its id or secret is unset. */
export function environmentApp(env: NodeJS.ProcessEnv | undefined, provider: string): RenewalApp | null {
  const vars = env ?? process.env;
  const key = provider.toUpperCase();
  const clientId = vars[`MEMRAIN_${key}_OAUTH_CLIENT_ID`]?.trim() ?? "";
  const secret = vars[`MEMRAIN_${key}_OAUTH_CLIENT_SECRET`]?.trim() ?? "";
  if (clientId === "" || secret === "") return null;
  const tenant = vars[`MEMRAIN_${key}_OAUTH_TENANT`]?.trim() ?? "";
  return { clientId, tenant: tenant === "" ? null : tenant };
}

/**
 * The app this provider's accounts renew their tokens with (resolveClient's
 * choice: the stored app, else the environment's), read without opening the
 * secret; null when neither is set.
 */
export async function renewalApp(deps: Pick<ConnectDeps, "engine" | "env">, provider: string): Promise<RenewalApp | null> {
  return (await storedApp(deps.engine, provider)) ?? environmentApp(deps.env, provider);
}

/** The bring-your-own app saved for a provider, without its secret; null when none is. */
export async function storedApp(engine: Engine, provider: string): Promise<RenewalApp | null> {
  const r = await engine.query<{ client_id: string; tenant: string | null }>(
    `SELECT client_id, tenant FROM connector_oauth_clients WHERE provider = $1`,
    [provider],
  );
  return r.rows[0] ? { clientId: r.rows[0].client_id, tenant: r.rows[0].tenant ?? null } : null;
}

/**
 * What going from one app to another does to accounts that renew with the
 * first: `app` when another app (or none) takes over, since a refresh token
 * renews only with the app that issued it; `tenant` when the same app names
 * another tenant, since its endpoints then turn away accounts of another kind
 * (personal ones under `organizations`, work ones under `consumers`) or of
 * another organization; null when nothing changes for them. A tenant left
 * out is the provider's default, so naming the default is no change.
 */
export function renewalChange(provider: ConnectorProvider, before: RenewalApp | null, after: RenewalApp | null): "app" | "tenant" | null {
  if (before === null) return null;
  if (after === null || after.clientId !== before.clientId) return "app";
  if (!provider.tenant) return null;
  return effectiveTenant(provider, before) === effectiveTenant(provider, after) ? null : "tenant";
}

/** The tenant an app's endpoints name: its own, else the provider's default, in canonical form. */
export function effectiveTenant(provider: ConnectorProvider, app: RenewalApp): string | null {
  if (!provider.tenant) return null;
  const raw = app.tenant ?? provider.tenant.default;
  return normalizeTenant(raw) ?? raw.trim().toLowerCase();
}

/**
 * Accounts of a provider that still hold a credential to renew: every status
 * but `revoked`. A refresh token belongs to the app that issued it, so these
 * stop renewing once another app replaces it.
 */
export async function accountsRenewingWith(engine: Engine, provider: string): Promise<number> {
  // scope: operator-only replacing a provider's app is an operator action; it counts accounts, never reads them
  const r = await engine.query<{ n: number | string }>(
    `SELECT count(*) AS n FROM connector_accounts WHERE provider = $1 AND status <> 'revoked'`,
    [provider],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Park a provider's active accounts for a reconnect once the app they renew
 * with was replaced, removed or pointed at another tenant: their tokens may no
 * longer renew, and a sync would
 * otherwise run on until the current access token expires and then fail
 * with whatever the provider answers. Each gets the needs_reconnect notice a
 * reconnect resolves. Returns how many were parked.
 */
export async function parkAccountsForReconnect(engine: Engine, provider: string, change: "app" | "tenant" | "remove" = "app"): Promise<number> {
  const what = { app: "was replaced", tenant: "names another tenant", remove: "was removed" }[change];
  // scope: operator-only replacing a provider's app is an operator action on all of its accounts
  const r = await engine.query<{ id: string; source_id: string }>(
    `SELECT id, source_id FROM connector_accounts WHERE provider = $1 AND status = 'active'`,
    [provider],
  );
  let parked = 0;
  for (const a of r.rows) {
    if (!(await markNeedsReconnect(engine, a.id, `the OAuth app ${what}; reconnect the account`))) continue;
    await openNotice(engine, a.id, "needs_reconnect",
      `${provider} account for source '${a.source_id}' needs a reconnect: its OAuth app ${what}, so sync is paused; its data and cursors are kept`);
    parked++;
  }
  return parked;
}

export interface StartConnectInput {
  provider: string;
  sourceId: string;
  services: readonly string[];
  principalRef: string;
  session: ConnectSession;
  /** From configuration (see connectorCallbackUri), never from the request. */
  redirectUri: string;
  /**
   * A Reconnect on an account row: the callback renews that row only, and
   * refuses a grant for any other account instead of adding it to the source.
   */
  accountId?: string;
  /**
   * The owner's choice for a source that sits in no collection (collections
   * mode only; see approveConnectPlacement). Ignored for a member's connect,
   * a Reconnect and in legacy mode.
   */
  placement?: ConnectPlacement;
}

/** Who a placement made at connect is recorded as: the admin panel, as the other admin routes record it. */
export const CONNECT_PLACER: GrantActor = { actor: "admin", via: "admin_api" };

const ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function startConnect(deps: ConnectDeps, input: StartConnectInput): Promise<{ authorizeUrl: string; expiresAt: string }> {
  const kek = requireKek(deps);
  const provider = requireProvider(deps, input.provider);
  let services = [...new Set(input.services)];
  if (services.length === 0 || services.some((s) => !Object.hasOwn(provider.services, s))) {
    throw new ConnectError("unknown_service");
  }
  // An opt-in service adds to another one (Slack's private channels to its public ones); it never connects alone.
  if (services.every((s) => provider.services[s]!.optIn === true)) throw new ConnectError("unknown_service");
  const userGrant = userTokenGrant(provider, services);
  if (userGrant && services.length > 1) throw new ConnectError("service_combination");
  const bound = bindSession(input.session);
  if (!checkRedirect(input.redirectUri)) throw new ConnectError("redirect_uri");
  const principal = cleanLabel(input.principalRef, "principal", 200);
  const source = await getSource(deps.engine, input.sourceId);
  if (!source) throw new ConnectError("source_not_found");
  if (bound.adminHash !== null && await heldByMember(deps.engine, source.id)) throw new ConnectError("member_source");
  if (services.some((s) => !provider.services[s]!.sourceKinds.includes(source.kind))) throw new ConnectError("source_kind");
  let accountId: string | null = null;
  let renewing: readonly string[] = [];
  if (input.accountId !== undefined) {
    const account = ACCOUNT_ID_RE.test(input.accountId) ? await getAccount(deps.engine, input.accountId) : null;
    if (!account || account.provider !== provider.id || account.source_id !== source.id) throw new ConnectError("account_not_found");
    // A member's account is renewed only by that member, whatever source it sits in.
    if (bound.adminHash !== null && account.member_id !== null) throw new ConnectError("member_source");
    accountId = account.id;
    renewing = account.services;
    // Adding a service on the account's row asks for every service it will read, so the one grant covers them all.
    services = mergedServices(provider, account.services, services);
    if (userTokenGrant(provider, services) !== userGrant || (userGrant && services.length > 1)) throw new ConnectError("service_combination");
  }
  if (bound.adminHash !== null) await assertPrivateChatsClosed(deps.engine, source.id, services, renewing);
  // The owner chose where a source in no collection goes, and approved who gains, before the provider is asked.
  const placement = bound.adminHash !== null && accountId === null
    ? await approveConnectPlacement(deps.engine, source.id, input.placement, CONNECT_PLACER)
    : null;
  const client = await resolveClient(deps, kek, provider.id);
  const companions = await heldCompanionServices(deps.engine, provider, services, bound.memberId);

  const now = (deps.now ?? Date.now)();
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const stateHash = sha256Hex(state);
  const sealed = seal(kek, verifier, oauthStateAad(stateHash, provider.id, kek.id));
  const scopes = requestedScopes(provider, Object.keys(provider.services).filter((s) => services.includes(s) || companions.includes(s)));
  const expiresAt = new Date(now + OAUTH_STATE_TTL_MS).toISOString();

  await pruneConnectStates(deps.engine, now);
  await deps.engine.query(
    `INSERT INTO connector_oauth_states
       (state_hash, provider, source_id, principal_ref, admin_session_hash, kek_id, nonce, pkce_verifier_enc,
        requested_scopes, services, redirect_uri, created_at, expires_at, account_id, member_id, member_session_hash,
        place_collection_id, place_expected_revision, place_step_up)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10::text[], $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [stateHash, provider.id, source.id, principal, bound.adminHash, sealed.kek_id, sealed.nonce,
      sealed.ciphertext, scopes, services, input.redirectUri, new Date(now).toISOString(), expiresAt, accountId,
      bound.memberId, bound.memberHash, placement?.collection ?? null, placement?.expectedRevision ?? null, placement?.stepUpFresh === true],
  );

  const url = new URL(oauthEndpoints(provider, client.tenant).authorizeUrl);
  for (const [k, v] of Object.entries(provider.authorizeParams ?? {})) url.searchParams.set(k, v);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  if (userGrant) {
    // Slack: the person's own scopes go in user_scope; an empty bot scope asks for no bot token.
    url.searchParams.set("scope", "");
    url.searchParams.set("user_scope", scopes.join(provider.scopeSeparator ?? " "));
  } else {
    url.searchParams.set("scope", scopes.join(provider.scopeSeparator ?? " "));
  }
  url.searchParams.set("state", state);
  if (provider.pkce !== false) {
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return { authorizeUrl: url.toString(), expiresAt };
}

/** Drop connect and admin-consent states expired longer than STATE_RETENTION_MS; each start does it. */
export async function pruneConnectStates(engine: Pick<Engine, "query">, now: number): Promise<void> {
  await engine.query(`DELETE FROM connector_oauth_states WHERE expires_at < $1`, [new Date(now - STATE_RETENTION_MS).toISOString()]);
}

interface StateRow {
  provider: string;
  source_id: string;
  principal_ref: string;
  /** Exactly one of the admin hash and the member pair is set (migration 208). */
  admin_session_hash: string | null;
  /** The member a member's connect is for; null for an admin's. */
  member_id: string | null;
  member_session_hash: string | null;
  kek_id: string;
  nonce: string;
  pkce_verifier_enc: string;
  requested_scopes: string[];
  services: string[];
  redirect_uri: string;
  expires_at: Date | string;
  /** The row a Reconnect is for; null for a first connect. */
  account_id: string | null;
  /**
   * The owner's approved choice for a source in no collection (migration 219):
   * a collection, or null with a revision set for "keep private"; both null
   * when nothing was asked.
   */
  place_collection_id: string | null;
  place_expected_revision: string | number | null;
  place_step_up: boolean;
}

/**
 * Consume a state exactly once, and only from the session it is bound to: a
 * post from any other session leaves it for the right one. What it is bound
 * to is checked again after.
 */
async function consumeState(deps: ConnectDeps, state: unknown, provider: string, session: ConnectSession): Promise<StateRow & { stateHash: string }> {
  if (typeof state !== "string" || !STATE_RE.test(state)) throw new ConnectError("state_invalid");
  const stateHash = sha256Hex(state);
  let bound: SessionBinding | null;
  try {
    bound = bindSession(session);
  } catch {
    bound = null;
  }
  const r = await deps.engine.query<StateRow>(
    `UPDATE connector_oauth_states SET consumed_at = NOW()
      WHERE state_hash = $1 AND consumed_at IS NULL AND purpose = 'connect'
        AND (($2::text IS NOT NULL AND admin_session_hash = $2)
          OR ($3::text IS NOT NULL AND member_id = $3 AND member_session_hash = $4))
      RETURNING provider, source_id, principal_ref, admin_session_hash, member_id, member_session_hash, kek_id, nonce,
                pkce_verifier_enc, requested_scopes, services, redirect_uri, expires_at, account_id,
                place_collection_id, place_expected_revision, place_step_up`,
    [stateHash, bound?.adminHash ?? null, bound?.memberId ?? null, bound?.memberHash ?? null],
  );
  const row = r.rows[0];
  const now = (deps.now ?? Date.now)();
  if (!row) {
    // scope: operator-only connect callback; the state hash is the capability and was bound to the session
    const seen = await deps.engine.query<{ consumed: boolean; expires_at: Date | string }>(
      `SELECT consumed_at IS NOT NULL AS consumed, expires_at FROM connector_oauth_states WHERE state_hash = $1 AND purpose = 'connect'`,
      [stateHash],
    );
    const found = seen.rows[0];
    if (!found) throw new ConnectError("state_invalid");
    if (found.consumed) throw new ConnectError("state_used");
    // The codes an admin saw before a wrong session stopped consuming the state: expiry first, then the session.
    if (expiresAt(found.expires_at) <= now) throw new ConnectError("state_expired");
    throw new ConnectError("state_session");
  }
  if (expiresAt(row.expires_at) <= now) throw new ConnectError("state_expired");
  if (!sameSession(row, session)) throw new ConnectError("state_session");
  if (row.provider !== provider) throw new ConnectError("state_provider");
  return { ...row, stateHash };
}

function expiresAt(v: Date | string): number {
  return (v instanceof Date ? v : new Date(v)).getTime();
}

async function readProviderJson(res: Response): Promise<Record<string, unknown> | null> {
  const text = await readTextCapped(res, MAX_PROVIDER_BODY);
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Revoke a token at the provider; true once it confirms. */
async function revokeToken(
  provider: ConnectorProvider,
  fetch: FetchFn,
  token: string,
  client: { clientId: string; clientSecret: string } | null,
  opts: { tokenOnly?: boolean } = {},
): Promise<boolean> {
  return (await revokeOutcome(provider, fetch, token, client, opts)) === "revoked";
}

/**
 * Revoke a token at the provider: `revoked` once it confirms, `invalid` when
 * it says the token is already dead (nothing left to end), `failed` for
 * anything else (unreachable, refused, no app to revoke with). `tokenOnly`
 * posts the token alone to `revokeUrl`, for a token another app than the
 * current one issued (Google's revoke endpoint takes the token by itself).
 */
export async function revokeOutcome(
  provider: ConnectorProvider,
  fetch: FetchFn,
  token: string,
  client: { clientId: string; clientSecret: string } | null,
  opts: { tokenOnly?: boolean } = {},
): Promise<"revoked" | "invalid" | "failed"> {
  try {
    if (provider.revoke) {
      const r = await provider.revoke({ fetch, token, client });
      return r === true ? "revoked" : r === "invalid" ? "invalid" : "failed";
    }
    const tokenOnly = opts.tokenOnly === true;
    if (!provider.revokeUrl || (client === null && !tokenOnly)) return "failed";
    const res = await fetch(provider.revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(tokenOnly || client === null ? { token } : { token, client_id: client.clientId, client_secret: client.clientSecret }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (res.ok) return "revoked";
    // Google answers 400 invalid_token for a token already revoked or expired (RFC 7009 servers answer 200).
    const body = res.status === 400 ? await readProviderJson(res).catch(() => null) : null;
    return body?.error === "invalid_token" ? "invalid" : "failed";
  } catch {
    return "failed";
  }
}

/**
 * Whether revoking a token of the provider user `userId` could end a live
 * account's access, so it must not be revoked. Only a provider that combines
 * grants (one Google user's accounts hold one grant, and revoking any token of
 * it ends all of them) or keeps one token per identity (a Slack user token)
 * shares anything. Shared with a live account pinned to the same user,
 * whoever connected it; for a combined grant also with a live account whose
 * user is not known yet (connected before ids were recorded), which may be
 * the same one. With `userId` unknown, any live account of the provider may
 * be. Any status but `revoked` is live: an account parked on an error may
 * still hold a working credential. `exceptId` leaves one account out (the
 * one being disconnected).
 */
async function grantSharedByLive(
  engine: Engine,
  provider: ConnectorProvider,
  userId: string | null,
  exceptId: string | null = null,
  /** The OAuth app that issued the token: a live account pinned to another app holds another grant. Null: any app. */
  clientId: string | null = null,
): Promise<boolean> {
  if (provider.combinedGrants !== true && provider.tokenPerIdentity !== true) return false;
  if (userId === null) {
    // scope: operator-only the connect and disconnect flows ask whether this provider has another live account, never what it holds
    const r = await engine.query(
      `SELECT 1 FROM connector_accounts WHERE provider = $1 AND status <> 'revoked' AND ($2::uuid IS NULL OR id <> $2::uuid)
          AND ($3::text IS NULL OR NOT (config ? $4) OR config->>$4 = $3) LIMIT 1`,
      [provider.id, exceptId, clientId, OAUTH_CLIENT_ID],
    );
    return r.rows.length > 0;
  }
  if (await liveAccountOfIdentity(engine, provider.id, userId, exceptId, clientId)) return true;
  if (provider.combinedGrants !== true) return false;
  // scope: operator-only the connect and disconnect flows ask whether a live account's identity is unknown, never what it holds
  const unknown = await engine.query(
    `SELECT 1 FROM connector_accounts
      WHERE provider = $1 AND status <> 'revoked' AND NOT (config ? $2) AND ($3::uuid IS NULL OR id <> $3::uuid)
        AND ($4::text IS NULL OR NOT (config ? $5) OR config->>$5 = $4) LIMIT 1`,
    [provider.id, PROVIDER_USER_ID, exceptId, clientId, OAUTH_CLIENT_ID],
  );
  return unknown.rows.length > 0;
}

/**
 * Whether a live account of the provider other than `exceptId` is pinned to the provider's `userId`, under the
 * OAuth app `clientId` (or one not known) when it is given.
 */
async function liveAccountOfIdentity(engine: Engine, providerId: string, userId: string, exceptId: string | null, clientId: string | null = null): Promise<boolean> {
  // scope: operator-only the connect and disconnect flows ask whether another account holds the same identity, never what it holds
  const r = await engine.query(
    `SELECT 1 FROM connector_accounts
      WHERE provider = $1 AND status <> 'revoked' AND config->>$2 = $3 AND ($4::uuid IS NULL OR id <> $4::uuid)
        AND ($5::text IS NULL OR NOT (config ? $6) OR config->>$6 = $5) LIMIT 1`,
    [providerId, PROVIDER_USER_ID, userId, exceptId, clientId, OAUTH_CLIENT_ID],
  );
  return r.rows.length > 0;
}

interface Identified {
  label: string;
  mailbox: string | null;
  userId: string | null;
  noAddress: boolean;
  tenantId: string | null;
}

/** Who the provider names for a token, or null when it cannot be read. */
async function identifyAccount(
  provider: ConnectorProvider,
  fetch: FetchFn,
  accessToken: string,
  body: Record<string, unknown>,
  services: readonly string[],
): Promise<Identified | null> {
  try {
    const who = await provider.identify({ fetch, accessToken, tokenResponse: body, services });
    if (typeof who === "string") return { label: cleanLabel(who, "account label", 320), mailbox: null, userId: null, noAddress: false, tenantId: null };
    return {
      label: cleanLabel(who.label, "account label", 320),
      mailbox: who.mailbox === undefined ? null : cleanLabel(who.mailbox, "mailbox address", 320).toLowerCase(),
      userId: who.userId === undefined ? null : cleanLabel(who.userId, "user id", 200),
      noAddress: who.noAddress === true,
      tenantId: who.tenantId === undefined ? null : cleanLabel(who.tenantId, "tenant id", 64),
    };
  } catch {
    return null;
  }
}

function parseScopes(provider: ConnectorProvider, raw: unknown, requested: readonly string[]): string[] {
  // RFC 6749 §5.1: an omitted scope means the grant is exactly the request.
  if (raw === undefined || raw === null) return [...requested];
  if (typeof raw !== "string") return [];
  const sep = provider.scopeSeparator ?? " ";
  const norm = provider.normalizeScope ?? ((s: string) => s);
  return [...new Set(raw.split(sep).map((s) => s.trim()).filter((s) => s !== "").map(norm))];
}

export interface CompleteConnectInput {
  /** The provider named in the callback path. */
  provider: string;
  state: unknown;
  code?: unknown;
  /** The provider's `error` parameter, when the owner declined. */
  error?: unknown;
  /** The provider's `error_description`, read only by the provider's own callbackErrorCode; never stored or echoed. */
  errorDescription?: unknown;
  session: ConnectSession;
}

export async function completeConnect(
  deps: ConnectDeps,
  input: CompleteConnectInput,
): Promise<{ account: ConnectorAccount; reconnected: boolean; noAddress: boolean }> {
  const kek = requireKek(deps);
  const st = await consumeState(deps, input.state, input.provider, input.session);
  const provider = requireProvider(deps, st.provider);
  if (input.error !== undefined && input.error !== null && input.error !== "") {
    const reason = typeof input.error === "string" && /^[a-z_]{1,64}$/.test(input.error) ? input.error : "unknown";
    const description = typeof input.errorDescription === "string" ? input.errorDescription.slice(0, MAX_ERROR_DESCRIPTION) : null;
    const named = provider.callbackErrorCode?.({ error: reason, description }) ?? null;
    if (named !== null) throw new ConnectError(named, { error: reason });
    throw new ConnectError("provider_denied", { error: reason });
  }
  if (typeof input.code !== "string" || input.code === "" || input.code.length > MAX_CODE || !/^[\x21-\x7E]+$/.test(input.code)) {
    throw new ConnectError("code_missing");
  }
  const client = await resolveClient(deps, kek, provider.id);
  const verifier = unseal(kek, { kek_id: st.kek_id, nonce: st.nonce, ciphertext: st.pkce_verifier_enc },
    oauthStateAad(st.stateHash, provider.id, st.kek_id));
  const fetch = deps.fetch ?? (globalThis.fetch as FetchFn);

  let res: Response;
  try {
    res = await fetch(oauthEndpoints(provider, client.tenant).tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: st.redirect_uri,
        ...(provider.pkce === false ? {} : { code_verifier: verifier }),
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw new ConnectError("token_exchange", { status: 0 });
  }
  const body = await readProviderJson(res).catch(() => null);
  if (!res.ok) {
    // The provider may say why (a work tenant that needs an admin's approval); only its own mapping is trusted.
    if (body && provider.tokenErrorCode?.(body) === "admin_consent_required") throw new ConnectError("admin_consent_required", { status: res.status });
    throw new ConnectError("token_exchange", { status: res.status });
  }
  if (!body) throw new ConnectError("token_exchange", { status: res.status });
  const services = st.services ?? [];
  const userGrant = userTokenGrant(provider, services);
  // A person's own token is read from where the provider puts it, never from the app's token beside it; an answer
  // without one names no person, and its app token is left alone (another account of the workspace may sync with it).
  const grant = userGrant ? provider.userGrant?.(body) ?? null : body;
  if (grant === null) throw new ConnectError("identity");
  const accessToken = grant.access_token;
  if (typeof accessToken !== "string" || accessToken === "") throw new ConnectError("token_exchange", { status: res.status });
  const refreshToken = typeof grant.refresh_token === "string" && grant.refresh_token !== "" ? grant.refresh_token : undefined;

  const requested = st.requested_scopes ?? [];
  // A grant that asked for offline access but came back without a refresh
  // token would stop syncing within the hour; refuse it instead of storing it.
  if (requested.includes("offline_access") && refreshToken === undefined) throw new ConnectError("token_exchange", { status: res.status, refresh_token: false });
  const granted = parseScopes(provider, grant.scope, requested);
  const optional = new Set(provider.optionalGrantScopes ?? []);
  // Scopes of this provider's services the user consented to earlier, which a grant may carry along: of the same
  // kind of token only, so a bot grant never passes with a person's DM scopes.
  const consented = new Set(provider.grantIncludesPriorConsent === true
    ? Object.values(provider.services).filter((s) => (s.userToken === true) === userGrant).flatMap((s) => s.scopes)
    : []);
  const folded = await foldedExplicitScopes(deps.engine, provider, services, st.member_id);
  const extra = granted.filter((s) => !requested.includes(s) && !optional.has(s) && !consented.has(s) && !folded.has(s)).sort();
  const missing = requested.filter((s) => !granted.includes(s) && !optional.has(s)).sort();
  // A request widened by companion services (combinedGrants) may also come
  // back as exactly what the account's own services need: another Google
  // user, whose calendar is not connected here, unticks the calendar box.
  const own = requestedScopes(provider, (st.services ?? []).filter((s) => Object.hasOwn(provider.services, s)));
  const exactlyOwn = granted.length === own.length && own.every((s) => granted.includes(s));
  // A member's grant may carry prior consent (grantIncludesPriorConsent) of a service only the operator connects: refused.
  const memberScopes = st.member_id === null ? null : memberGrantScopes(provider);
  const beyondMember = memberScopes === null ? [] : granted.filter((s) => !memberScopes.has(s)).sort();
  const revoke = () => revokeToken(provider, fetch, provider.revokeWith === "access_token" ? accessToken : refreshToken ?? accessToken, client);
  // A refused token is kept away from revocation when a live account shares its grant. Who the token names decides
  // which accounts can: read once, for a combined grant and for a member's token per identity.
  let refusedWho: Promise<Identified | null> | null = null;
  const sharedWithLive = async (userId: string | null = null): Promise<boolean> => {
    const identifies = provider.combinedGrants === true || (st.member_id !== null && provider.tokenPerIdentity === true);
    const id = userId ?? (identifies ? (await (refusedWho ??= identifyAccount(provider, fetch, accessToken, body, services)))?.userId ?? null : null);
    const shared = await grantSharedByLive(deps.engine, provider, id, null, client.clientId);
    if (!shared) return false;
    console.warn(`[connectors] ${provider.id} connect refused; the new token was not revoked because a live account shares its grant`);
    return true;
  };

  if (((extra.length > 0 || missing.length > 0) && !exactlyOwn) || beyondMember.length > 0) {
    if (beyondMember.length === 0 && extra.length === 0 && await lacksOnlyKeptServices(deps.engine, provider, st, missing, fetch, accessToken, body)) {
      const revoked = (await sharedWithLive()) ? false : await revoke();
      throw new ConnectError("service_not_granted", { missing, revoked });
    }
    // A token per identity is the workspace's own: who it names decides whether a live account holds it.
    const holder = provider.tokenPerIdentity === true ? await identifyAccount(provider, fetch, accessToken, body, services) : null;
    // Only scopes the user consented to earlier stand in the way: the member cannot fix that, its admin can.
    if (beyondMember.length > 0 && beyondMember.every((scope) => consented.has(scope)) && !((extra.length > 0 || missing.length > 0) && !exactlyOwn)) {
      const revoked = (await sharedWithLive(holder?.userId ?? null)) ? false : await revoke();
      throw new ConnectError("prior_consent_scopes", { scopes: beyondMember, revoked });
    }
    const refused = [...new Set([...extra, ...beyondMember])].sort();
    if (await sharedWithLive(holder?.userId ?? null)) throw new ConnectError("scope_mismatch_not_revoked", { extra: refused, missing, revoked: false });
    throw new ConnectError("scope_mismatch", { extra: refused, missing, revoked: await revoke() });
  }

  const who = await identifyAccount(provider, fetch, accessToken, body, services);
  if (who === null) {
    if (await sharedWithLive()) throw new ConnectError("identity_not_revoked");
    await revoke();
    throw new ConnectError("identity");
  }

  const now = (deps.now ?? Date.now)();
  const expiresIn = Number(grant.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(now + expiresIn * 1000) : null;
  const tokens: TokenSet = {
    access_token: accessToken,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    ...(typeof grant.token_type === "string" ? { token_type: grant.token_type } : {}),
  };
  const scopes = [...granted].sort();

  try {
    const config = {
      ...(who.mailbox === null ? {} : { [MAILBOX_ADDRESS]: who.mailbox }),
      ...(who.userId === null ? {} : { [PROVIDER_USER_ID]: who.userId }),
      ...(who.tenantId === null ? {} : { [PROVIDER_TENANT_ID]: who.tenantId }),
      [OAUTH_CLIENT_ID]: client.clientId,
    };
    return { ...await persistGrant(deps.engine, kek, st, provider, who.label, config, tokens, scopes, expiresAt), noAddress: who.noAddress };
  } catch (e) {
    // Nothing was stored, so nothing could disconnect this grant later.
    if (!(await sharedWithLive(who.userId).catch(() => true))) await revoke();
    throw e;
  }
}

/**
 * Whether a refused grant of an account row's own action (Add OneDrive) lacks
 * only the scopes of explicit-only services the row's account already reads,
 * and was signed in by that account: the kept service is no longer granted,
 * which is not a mismatch of what was asked for the new one.
 */
async function lacksOnlyKeptServices(
  engine: Engine,
  provider: ConnectorProvider,
  st: StateRow,
  missing: readonly string[],
  fetch: FetchFn,
  accessToken: string,
  body: Record<string, unknown>,
): Promise<boolean> {
  if (st.account_id === null || missing.length === 0) return false;
  const account = await getAccount(engine, st.account_id);
  if (!account || account.provider !== provider.id) return false;
  const kept = account.services.filter((s) => Object.hasOwn(provider.services, s) && provider.services[s]!.explicitOnly === true);
  const keptScopes = new Set(kept.flatMap((s) => provider.services[s]!.scopes));
  const addedScopes = new Set((st.services ?? []).filter((s) => !kept.includes(s) && Object.hasOwn(provider.services, s)).flatMap((s) => provider.services[s]!.scopes));
  if (!missing.every((scope) => keptScopes.has(scope) && !addedScopes.has(scope))) return false;
  const who = await identifyAccount(provider, fetch, accessToken, body, st.services ?? []);
  if (who === null) return false;
  const stored = account.config[PROVIDER_USER_ID];
  return typeof stored === "string" ? stored === who.userId : account.account_label === who.label;
}

async function persistGrant(
  engine: Engine,
  kek: Kek,
  st: StateRow,
  provider: ConnectorProvider,
  label: string,
  /** Identity settings the grant names (the mailbox address, the provider's user id), written on every connect. */
  config: Record<string, unknown>,
  tokens: TokenSet,
  scopes: string[],
  expiresAt: Date | null,
): Promise<{ account: ConnectorAccount; reconnected: boolean }> {
  const providerId = provider.id;
  return deadlockSafeTransaction(engine, async (tx) => {
    // A queued revoke checks, under this lock, that no live account shares its grant: an account of a grant that can
    // be shared lands either before that check or after the revoke (core/connectors/revocations.ts).
    if (provider.combinedGrants === true || provider.tokenPerIdentity === true) {
      await tx.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [grantLockKey(providerId)]);
    }
    if (st.place_expected_revision !== null) await placeApproved(tx, st.source_id, st);
    // A first connect finds the source's account by the provider's id first: a renamed workspace keeps its row.
    const userId = typeof config[PROVIDER_USER_ID] === "string" ? config[PROVIDER_USER_ID] : null;
    const found = st.account_id !== null ? await getAccount(tx, st.account_id)
      : (userId === null ? null : await findAccountByUserId(tx, st.source_id, providerId, userId)) ?? await findAccount(tx, st.source_id, providerId, label);
    // Lock order: the member, the account, its credential. A disconnect takes the last two in the same order.
    if (st.member_id !== null) await assertMemberStillHolds(tx, st.member_id, st.source_id);
    // Locked and read again, so the owner and settings checked below are the ones the credential is written over.
    const existing = found === null ? null : await lockAccount(tx, found.id);
    if (st.account_id !== null && existing === null) throw new ConnectError("account_not_found");
    // A member renews only rows it connected itself; an operator's row on its source is not its to take over.
    if (st.member_id !== null && existing && existing.member_id !== st.member_id) throw new ConnectError("account_not_owned");
    // Checked again as the grant lands, under the source's lock.
    if (st.member_id === null) await assertPrivateChatsClosed(tx, st.source_id, st.services ?? [], st.account_id === null ? [] : existing?.services ?? [], true);
    // A token per identity is that identity's own (a person's Slack user token): one person holds it, never two.
    if (provider.tokenPerIdentity === true && userId !== null && await identityHeldByAnother(tx, providerId, userId, st.member_id)) {
      throw new ConnectError("account_not_owned");
    }
    const stored = existing?.config[PROVIDER_USER_ID];
    // A Reconnect renews its own row: an account signed in under another
    // address would otherwise be added to the row's source beside it. The
    // same provider user under a new address is the row's, and keeps the
    // row's label, so its pages keep their names.
    const sameUser = typeof stored === "string" && stored === config[PROVIDER_USER_ID];
    if (st.account_id !== null && existing!.account_label !== label && !sameUser) throw new ConnectError("identity_mismatch");
    // The same address can belong to two users (a personal account made with a
    // work address): a reconnect by another user than the row's changes nothing.
    if (typeof stored === "string" && typeof config[PROVIDER_USER_ID] === "string" && stored !== config[PROVIDER_USER_ID]) {
      throw new ConnectError("identity_mismatch");
    }
    if (existing) {
      // The account keeps the explicit-only services it reads; the new grant must cover them too.
      const services = mergedServices(provider, existing.services, st.services);
      const uncovered = services.filter((s) => provider.services[s]!.scopes.some((scope) => !scopes.includes(scope)));
      if (uncovered.length > 0) throw new ConnectError("service_not_granted", { services: uncovered });
      // A grant of another app than the one the row is pinned to supersedes that app's grant: its token is queued to
      // be ended at the provider, never overwritten and lost while still live there.
      if (typeof config[OAUTH_CLIENT_ID] === "string") await queueSupersededGrant(tx, provider, existing.id, config[OAUTH_CLIENT_ID]);
      await storeCredential(tx, kek, existing, tokens, { scopes, expiresAt });
      await tx.query(`UPDATE connector_accounts SET services = $2::text[], updated_at = NOW() WHERE id = $1`, [existing.id, services]);
      // An account that synced with a pasted token now holds an OAuth grant, renewed with the app.
      const patch = existing.config[PASTED_TOKEN] === true ? { ...config, [PASTED_TOKEN]: false } : config;
      if (Object.keys(patch).length > 0) await setAccountConfig(tx, existing.id, patch);
      await freeCollidingRef(tx, existing.id);
      await setAccountStatus(tx, existing.id, "active", null);
      // The new grant answers the sync engine's reconnect notice; with sync off no run would.
      await resolveNotice(tx, existing.id, "needs_reconnect");
      // It names the row's user (checked above), so the question an older renewal raised is answered too.
      await resolveNotice(tx, existing.id, "identity_changed");
      const account = (await getAccount(tx, existing.id))!;
      return { account, reconnected: true };
    }
    if (await connectedElsewhere(tx, providerId, label, st.source_id, st.member_id)) throw new ConnectError("account_connected_elsewhere");
    let created = await createAccount(tx, {
      sourceId: st.source_id,
      provider: providerId,
      services: st.services,
      principalRef: st.principal_ref,
      accountLabel: label,
      config,
    });
    if (st.member_id !== null) {
      const caps = await memberAccountCaps(tx);
      await tx.query(
        `UPDATE connector_accounts SET member_id = $2, spend_cap_usd_daily = $3, item_cap_daily = $4 WHERE id = $1`,
        [created.id, st.member_id, caps.spendUsdDaily, caps.itemsDaily],
      );
      created = (await getAccount(tx, created.id))!;
    }
    await storeCredential(tx, kek, created, tokens, { scopes, expiresAt });
    return { account: created, reconnected: false };
  });
}

/**
 * The placement the owner approved at start, written in the transaction that
 * creates the account: only while access is still at the revision the
 * approval names (and with the step-up it held), so the callback never places
 * a source whose reach nobody previewed. Anything else stops the connect.
 */
async function placeApproved(tx: Engine, sourceId: string, st: Pick<StateRow, "place_collection_id" | "place_expected_revision" | "place_step_up">): Promise<void> {
  try {
    await applyConnectPlacement(tx, sourceId, {
      collection: st.place_collection_id, expectedRevision: Number(st.place_expected_revision), stepUpFresh: st.place_step_up === true,
    }, CONNECT_PLACER);
  } catch (e) {
    if (e instanceof CollectionError) throw new ConnectError("placement_changed", { reason: e.code });
    throw e;
  }
}

/**
 * Whether another person in the brain connected this account (`label`) into a
 * source other than `sourceId`. Pages are named by the account's address alone
 * (accountRef), so another person's source reading the same address would find
 * every page owned by the first. The same person may still read it into a
 * source of each kind; an account with no member is the owner's, as is the
 * owner member's own. Run inside the transaction that creates the account.
 */
export async function connectedElsewhere(tx: Engine, providerId: string, label: string, sourceId: string, memberId: string | null): Promise<boolean> {
  const owner = await ownerMemberId(tx);
  // Two people connecting one address at once would each find nobody else holds it: the address is locked until
  // this transaction ends, so the second waits, sees the first one's account, and is refused.
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('conn-acct:' || $1 || ':' || lower(btrim($2))))`, [providerId, label]);
  const elsewhere = await tx.query(
    // scope: operator-only the connect asks whether someone else connected the address, never what it holds
    `SELECT 1 FROM connector_accounts
      WHERE provider = $1 AND lower(btrim(account_label)) = lower(btrim($2)) AND source_id <> $3
        AND status <> 'revoked' AND NOT (status = 'error' AND status_reason = 'revoke_failed')
        AND COALESCE(member_id, $5) IS DISTINCT FROM COALESCE($4::text, $5::text) LIMIT 1`,
    [providerId, label, sourceId, memberId, owner],
  );
  return elsewhere.rows.length > 0;
}

/** Whether a live account pinned to the provider's `userId` belongs to another person than `memberId` (null: the owner). */
async function identityHeldByAnother(tx: Engine, providerId: string, userId: string, memberId: string | null): Promise<boolean> {
  const owner = await ownerMemberId(tx);
  // Two people connecting one identity at once each wait for the other's transaction, so the second sees the first.
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('conn-ident:' || $1 || ':' || $2))`, [providerId, userId]);
  const r = await tx.query(
    // scope: operator-only the connect callback asks whether another person holds the same identity, never what it holds
    `SELECT 1 FROM connector_accounts
      WHERE provider = $1 AND config->>$2 = $3
        AND status <> 'revoked' AND NOT (status = 'error' AND status_reason = 'revoke_failed')
        AND COALESCE(member_id, $5) IS DISTINCT FROM COALESCE($4::text, $5::text) LIMIT 1`,
    [providerId, PROVIDER_USER_ID, userId, memberId, owner],
  );
  return r.rows.length > 0;
}

export async function lockAccount(tx: Engine, id: string): Promise<ConnectorAccount | null> {
  // scope: operator-only a connect locks the one row its credential is written to
  await tx.query(`SELECT id FROM connector_accounts WHERE id = $1 FOR UPDATE`, [id]);
  return getAccount(tx, id);
}

/** The config keys the admin sets a member-connected account's daily caps with. */
export const MEMBER_DEFAULT_SPEND_KEY = "connectors.member_default_spend_usd";
export const MEMBER_DEFAULT_ITEMS_KEY = "connectors.member_default_items";
const MEMBER_DEFAULT_SPEND_USD = 0.3;
const MEMBER_DEFAULT_ITEMS = 5000;
/** connector_accounts.item_cap_daily is an INTEGER: the largest default the admin can save. */
const MAX_MEMBER_DEFAULT_ITEMS = 2_147_483_647;

/** The caps a member's new account gets: the admin's defaults, or the built-in ones where unset or malformed. */
export async function memberAccountCaps(engine: Pick<Engine, "query">): Promise<{ spendUsdDaily: number; itemsDaily: number }> {
  const r = await engine.query<{ key: string; value: string | null }>(
    `SELECT key, value FROM config WHERE key = ANY($1::text[])`,
    [[MEMBER_DEFAULT_SPEND_KEY, MEMBER_DEFAULT_ITEMS_KEY]],
  );
  const value = (key: string) => r.rows.find((row) => row.key === key)?.value?.trim() ?? "";
  const spend = value(MEMBER_DEFAULT_SPEND_KEY);
  const items = value(MEMBER_DEFAULT_ITEMS_KEY);
  return {
    // The column is NUMERIC(10, 4) and the admin sets cents; anything else is not a value it wrote.
    spendUsdDaily: /^\d{1,6}(?:\.\d{1,2})?$/.test(spend) ? Number(spend) : MEMBER_DEFAULT_SPEND_USD,
    itemsDaily: /^\d{1,10}$/.test(items) && Number(items) <= MAX_MEMBER_DEFAULT_ITEMS ? Number(items) : MEMBER_DEFAULT_ITEMS,
  };
}

/**
 * A member's connect lands only while the member may still hold the source:
 * enabled, still with a personal source (as a connect needs to start), and the
 * source still its own. The member row stays locked until the grant is
 * stored, so a disable or a transfer cannot slip in between.
 */
export async function assertMemberStillHolds(tx: Engine, memberId: string, sourceId: string): Promise<void> {
  // scope: operator-only the connect callback checks the member its own state names
  const r = await tx.query<{ status: string; ready: boolean; holds: boolean }>(
    `SELECT m.status, m.personal_source_id IS NOT NULL AS ready,
            EXISTS (SELECT 1 FROM member_sources ms WHERE ms.member_id = m.id AND ms.source_id = $2) AS holds
       FROM members m WHERE m.id = $1 FOR UPDATE OF m`,
    [memberId, sourceId],
  );
  const row = r.rows[0];
  if (!row || row.status !== "enabled" || !row.ready || !row.holds) throw new ConnectError("member_not_ready");
}

/** How long a disconnect waits for a token refresh in flight; the refresh lock outlives a provider call. */
const DISCONNECT_WAIT_MS = 30_000;
const DISCONNECT_LOCK_TTL_SEC = 60;
const DISCONNECT_POLL_MS = 250;
const DISCONNECT_HEARTBEAT_MS = 15_000;

/**
 * Disconnect an account: revoke its token upstream, then drop the credential
 * and park the account as revoked and disabled. When the provider can revoke
 * but the revocation fails (or the credential cannot be opened), the sealed
 * credential is kept and the account parked as `error`/`revoke_failed`, so a
 * later retry can still revoke it; `force` drops it anyway. A provider with no
 * revocation endpoint has nothing to retry. A token another live account of
 * the same workspace still uses (`tokenPerIdentity`) is not revoked; only
 * this account's credential goes. Pages stay either way; deleting them is a
 * separate, explicit step.
 *
 * The whole disconnect holds the account's refresh lock. A provider that
 * rotates refresh tokens retires the old one on every renewal, so a revoke
 * sent while a refresh is in flight would revoke the dead token and leave the
 * rotated one live at the provider. Waiting for the refresh lets the
 * disconnect read, and revoke, whatever the refresh stored. The lock is
 * renewed while the revoke runs; if it was lost all the same, a refresh may
 * have rotated the token after it was read, so the revoke is not trusted and
 * the credential is kept for a retry.
 */
export async function disconnectAccount(
  deps: ConnectDeps,
  accountId: string,
  opts: { force?: boolean; waitMs?: number } = {},
): Promise<{ revoked: boolean; credentialKept: boolean }> {
  // scope: operator-only disconnect is an operator action on a named account
  const r = await deps.engine.query<{ provider: string }>(`SELECT provider FROM connector_accounts WHERE id = $1`, [accountId]);
  const row = r.rows[0];
  if (!row) throw new ConnectError("account_not_found");
  const lockId = refreshLockId(accountId);
  const holder = `disconnect:${crypto.randomUUID()}`;
  const waitMs = opts.waitMs ?? DISCONNECT_WAIT_MS;
  for (let waited = 0; !(await acquireWorkerLock(deps.engine, lockId, holder, DISCONNECT_LOCK_TTL_SEC)); waited += DISCONNECT_POLL_MS) {
    if (waited >= waitMs) throw new ConnectError("refresh_in_progress");
    await new Promise((resolve) => setTimeout(resolve, DISCONNECT_POLL_MS));
  }
  let lost = false;
  const stillHeld = async (via: Engine = deps.engine): Promise<boolean> => {
    if (!lost && !(await heartbeatWorkerLock(via, lockId, holder))) lost = true;
    return !lost;
  };
  const beat = setInterval(() => void stillHeld().catch(() => { lost = true; }), DISCONNECT_HEARTBEAT_MS);
  beat.unref?.();
  try {
    return await disconnectLocked(deps, accountId, row.provider, opts.force === true, stillHeld);
  } finally {
    clearInterval(beat);
    await releaseWorkerLock(deps.engine, lockId, holder);
  }
}

/**
 * The access token to revoke for a provider whose revocation takes one: the
 * stored one, or, when it has expired and a refresh token can renew it, a
 * renewed one (stored before it is used, so a revoke that fails still leaves
 * a credential that renews). A renewal that fails leaves the stored token.
 */
async function liveAccessToken(
  deps: ConnectDeps,
  provider: ConnectorProvider,
  accountId: string,
  cred: StoredCredential,
  client: ResolvedClient | null,
  grant: string,
  /** The app the account was pinned to when `cred` was read. */
  pinned: unknown,
): Promise<string> {
  const now = (deps.now ?? Date.now)();
  const expired = cred.expiresAt !== null && Date.parse(cred.expiresAt) <= now;
  if (!expired || !cred.tokens.refresh_token || client === null || !deps.kek) return cred.tokens.access_token;
  // A refresh token renews only with the app that issued it; under another app it is not sent at all.
  if (pinned !== undefined && pinned !== client.clientId) return cred.tokens.access_token;
  try {
    const token = new URL(oauthEndpoints(provider, client.tenant).tokenUrl);
    const renewed = await tokenEndpointRefresh({
      origin: token.origin, path: `${token.pathname}${token.search}`, clientId: client.clientId, clientSecret: client.clientSecret,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    })(cred.tokens.refresh_token);
    const account = await getAccount(deps.engine, accountId);
    if (account === null) return cred.tokens.access_token;
    const tokens = {
      access_token: renewed.accessToken,
      refresh_token: renewed.refreshToken ?? cred.tokens.refresh_token,
      ...(cred.tokens.token_type ? { token_type: cred.tokens.token_type } : {}),
    };
    const expiresAt = typeof renewed.expiresInSec === "number" ? new Date(now + renewed.expiresInSec * 1000) : null;
    const kek = deps.kek;
    await deps.engine.transaction(async (tx) => {
      // As renewCredential: the account row first, so a reconnect that committed meanwhile wins.
      const same = await tx.query(
        // scope: operator-only disconnect is an operator action on a named account
        `SELECT 1 FROM connector_accounts WHERE id = $1 AND (NOT (config ? $2) OR config->>$2 = $3) FOR UPDATE`,
        [accountId, OAUTH_CLIENT_ID, client.clientId],
      );
      if (same.rows.length > 0 && await grantOf(tx, accountId) === grant) {
        await storeCredential(tx, kek, account, tokens, { scopes: cred.scopes, expiresAt, grantedAt: grant });
      }
    });
    return renewed.accessToken;
  } catch {
    return cred.tokens.access_token;
  }
}

/**
 * Whether another live account holds this account's grant, so revoking it
 * would end that account's access too: for a token per identity, one pinned
 * to the same provider user; for a combined grant (one Google user's Gmail
 * and Calendar), as grantSharedByLive with this account left out. Only under
 * the OAuth app this account is pinned to: one user's grant per app.
 */
async function sharesTokenOfIdentity(engine: Engine, accountId: string, provider: ConnectorProvider): Promise<boolean> {
  // scope: operator-only disconnect is an operator action on a named account
  const r = await engine.query<{ user_id: string | null; client_id: string | null }>(
    `SELECT config->>$2 AS user_id, config->>$3 AS client_id FROM connector_accounts WHERE id = $1`, [accountId, PROVIDER_USER_ID, OAUTH_CLIENT_ID]);
  const userId = r.rows[0]?.user_id ?? null;
  // An account pinned to its app shares only with accounts of that app (or of one not known); an unpinned one with any.
  const clientId = r.rows[0]?.client_id ?? null;
  if (provider.combinedGrants === true) return grantSharedByLive(engine, provider, userId, accountId, clientId);
  return userId !== null && liveAccountOfIdentity(engine, provider.id, userId, accountId, clientId);
}

/** Which grant an account's credential is: a connect restarts its created_at, a refresh keeps it. Null without one. */
async function grantOf(engine: Engine, accountId: string): Promise<string | null> {
  // scope: operator-only disconnect is an operator action on a named account
  const r = await engine.query<{ at: string }>(`SELECT created_at::text AS at FROM connector_credentials WHERE account_id = $1`, [accountId]);
  return r.rows[0]?.at ?? null;
}

async function disconnectLocked(
  deps: ConnectDeps,
  accountId: string,
  providerId: string,
  force: boolean,
  /** Renews the lock through `via`; false once it was lost. */
  stillHeld: (via?: Engine) => Promise<boolean>,
  /** How often it starts over for a grant that a reconnect stored meanwhile. */
  retries = 3,
): Promise<{ revoked: boolean; credentialKept: boolean }> {
  const provider = deps.providers.get(providerId);
  const startOver = async () => {
    if (retries === 0 || !(await stillHeld())) throw new ConnectError("refresh_in_progress");
    return disconnectLocked(deps, accountId, providerId, force, stillHeld, retries - 1);
  };
  const grant = await grantOf(deps.engine, accountId);
  // Another live account holds the same token (a workspace's user token) or grant (a Google user's): only this
  // account's copy goes.
  const shares = provider !== null && (provider.tokenPerIdentity === true || provider.combinedGrants === true);
  const isShared = async (via: Engine = deps.engine) => shares && await sharesTokenOfIdentity(via, accountId, provider);
  const canRevoke = !(await isShared()) && provider !== null && (provider.revoke !== undefined || provider.revokeUrl !== undefined);
  let revoked = false;
  if (grant !== null && canRevoke && deps.kek) {
    const cred = await readCredential(deps.engine, deps.kek, accountId).catch(() => null);
    const client = cred ? await resolveClient(deps, deps.kek, provider.id).catch(() => null) : null;
    // A provider's own revocation may need only the token (Slack's auth.revoke): a pasted token has no app.
    if (cred && (client || provider.revoke)) {
      const fetch = deps.fetch ?? (globalThis.fetch as FetchFn);
      const pinned = (await getAccount(deps.engine, accountId))?.config[OAUTH_CLIENT_ID];
      // Who shares the grant, its token and its app were read one by one: they belong together only while it is still
      // the account's and no other one was connected to it meanwhile. Nothing is sent to the provider before that is known.
      const moved = async (via: Engine = deps.engine) => await grantOf(via, accountId) !== grant || await isShared(via);
      if (await moved()) return startOver();
      const token = provider.revokeWith === "access_token"
        ? await liveAccessToken(deps, provider, accountId, cred, client, grant, pinned)
        : cred.tokens.refresh_token ?? cred.tokens.access_token;
      // Renewing the token above may have taken a while.
      if (provider.revokeWith === "access_token" && await moved()) return startOver();
      // A token another app issued (the account was pinned before an app switch) goes alone: the current app's
      // credentials are not its own.
      const tokenOnly = typeof pinned === "string" && client !== null && pinned !== client.clientId;
      const send = () => revokeOutcome(provider, fetch, token, client, { tokenOnly });
      let outcome: Awaited<ReturnType<typeof send>> | null;
      if (shares) {
        // Held from the last look at who shares the grant until the provider answered: a sibling account connected at
        // the same time is either seen here, or stored only after the revoke (as in revocations.ts).
        outcome = await deps.engine.transaction(async (tx) => {
          await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [grantLockKey(provider.id)]);
          return await moved(tx) ? null : send();
        });
        if (outcome === null) return startOver();
      } else {
        outcome = await send();
      }
      // A refresh token, or one that does not expire, that the provider calls dead has nothing left to end. An access
      // token may only have run out.
      revoked = outcome === "revoked" || (outcome === "invalid" && (token === cred.tokens.refresh_token || cred.expiresAt === null));
    }
  }
  const done = await deps.engine.transaction(async (tx) => {
    // Renewed inside the transaction, the lock row stays locked until the
    // credential is gone. Lost, the revoked token may already have been
    // rotated away, so the revoke is not trusted.
    if (revoked && !(await stillHeld(tx))) revoked = false;
    // Unknown provider: we cannot tell whether a revoke is owed, so keep it too.
    // An API key has nothing to revoke here; the owner retires it at the provider.
    const unknown = provider === null && deps.providers.getApiKey(providerId) === null;
    // The account before its credential, the order a connect locks them in (persistGrant).
    await lockAccount(tx, accountId);
    // A reconnect stored another grant while this one was being ended: nothing decided above is about that one.
    if (await grantOf(tx, accountId) !== grant) return null;
    const owesRevoke = grant !== null && (canRevoke || unknown) && !revoked;
    const keep = owesRevoke && !force;
    // One update: a second one in this transaction would check the row's foreign keys, and so lock the rows
    // they name after the account.
    await tx.query(
      `UPDATE connector_accounts SET enabled = FALSE, status = $2, status_reason = $3, updated_at = NOW() WHERE id = $1`,
      [accountId, keep ? "error" : "revoked", keep ? "revoke_failed" : null],
    );
    if (!keep) await tx.query(`DELETE FROM connector_credentials WHERE account_id = $1`, [accountId]);
    return { revoked, credentialKept: keep };
  });
  return done ?? startOver();
}
