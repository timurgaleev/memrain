/**
 * Admin routes for connector accounts: status, OAuth connect,
 * bring-your-own OAuth clients, saving a provider API key (Fireflies) or a
 * pasted bot token (Slack), the calendar, Slack channel, SharePoint site,
 * Google shared drive and GitHub repository pickers, and the
 * Connections page's account actions (sync on/off, disconnect, preview and
 * delete everything, held deletions and held items) and an account's daily caps.
 *
 * `/admin/api/connectors*` is dispatched from handleAdminApi after its gates
 * (admin session, same-origin on writes, post-enroll cooldown), so this file
 * only routes. Connecting and disconnecting answer `connectors_disabled` until
 * MEMRAIN_CONNECTORS_ENABLED is on and the connector key loads; the rest work
 * with connectors off, so an owner can still stop a sync or delete its data.
 * A disconnect, and deleting an account's data, both need the account's name
 * typed back; deleting needs the account disconnected first.
 *
 * The provider sends the owner's browser back with a cross-site redirect, and
 * the admin session cookie is SameSite=Strict, so the callback request carries
 * no session. `/admin/connectors/callback/:provider` therefore only renders a
 * static page holding the returned parameters in a form; the owner's click
 * posts it from our own origin to `/complete`, which arrives with the session
 * and binds the state to it. The page runs no script and is never cached.
 *
 * The owner approves the Microsoft app for the organization from
 * `GET /admin/api/connectors/:provider/admin-consent` (a passkey step-up,
 * http/admin-api.ts): Microsoft returns to the same callback with our state,
 * and the page posts it to `.../admin-consent/complete`, which records the
 * tenant (core/connectors/admin-consent.ts). An administrator's consent given
 * at Microsoft without a state of ours gets a page that says what happened.
 */
import { createHash } from "node:crypto";
import type { Storage } from "../core/storage.ts";
import type { Engine } from "../core/engine/interface.ts";
import { OperationError } from "../core/operation-error.ts";
import type { ConnectorClient, ConnectorResponse, FetchFn } from "../core/connectors/client.ts";
import { credentialMeta, credentialMetas, getAccount, listAccounts, listAccountsPage, setAccountConfig, type ConnectorAccount, type CredentialMeta } from "../core/connectors/accounts.ts";
import { confirmRefusal, isContactsAccount, PLAN_HASH_RE, previewContacts, type ContactsPreview } from "../core/connectors/contacts-preview.ts";
import { CONTACTS_CONFIRMED } from "../core/connectors/google/contacts.ts";
import { MAIL_SERVICES, MAIL_TIERS_CONFIG, MAIL_TIERS_SETTINGS, mailTiersSetting } from "../core/connectors/mail-tiers.ts";
import { writeMemberAudit } from "../core/members.ts";
import { ApiKeyConnectError, connectApiKey } from "../core/connectors/api-key-connect.ts";
import { countAccountsNeedingOwner, listAccountsNeedingOwner, listAccountStatus, type AccountStatus } from "../core/connectors/account-status.ts";
import { accountRef, ownAddresses, refScope } from "../core/connectors/model.ts";
import {
  DEFAULT_HISTORY_DAYS,
  GOOGLE_CALENDAR_SERVICE,
  listGoogleCalendars,
  MAX_CALENDARS,
  MAX_HISTORY_DAYS,
  selectedCalendars,
  type GoogleCalendarEntry,
} from "../core/connectors/google/calendar.ts";
import { BACKFILL_DONE_KEY, BACKFILL_STARTED_KEY, backfillLimits, backfillStreams } from "../core/connectors/backfill.ts";
import { GMAIL_HISTORY_DAYS, GMAIL_STREAM, GOOGLE_GMAIL_SERVICE, gmailHistoryDays } from "../core/connectors/google/gmail.ts";
import { countOlderMail, MAIL_HISTORY_CHOICES, mailHistoryState, type OlderMailCount, reopenDeletedMail } from "../core/connectors/google/gmail-widen.ts";
import { listOutlookCalendars, OUTLOOK_CALENDAR_SERVICE } from "../core/connectors/microsoft/calendar.ts";
import { isSharepointSiteId, listSharepointSites, MAX_SITES, SHAREPOINT_SERVICE, type SharepointSiteEntry } from "../core/connectors/microsoft/drive.ts";
import {
  changeDriveScope,
  driveExcludedFolders,
  driveScopeRevision,
  GOOGLE_DRIVE_SERVICE,
  isSharedDriveId,
  listDriveFolders,
  listSharedDrives,
  MAX_EXCLUDED_FOLDERS,
  MAX_SHARED_DRIVES,
} from "../core/connectors/google/drive.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { listChannels, userConversations, type SlackChannelEntry } from "../core/connectors/slack/api.ts";
import { heldByMember } from "../core/member-sources.ts";
import { readAccessState } from "../core/collection-holders.ts";
import { CollectionError, listCollections, type ConnectPlacement } from "../core/collections.ts";
import { collectionErrorResponse } from "./admin-unread-sources.ts";
import {
  MAX_SLACK_CHANNELS,
  MAX_SLACK_HISTORY_DAYS,
  selectedChannels,
  SLACK_PRIVATE_SERVICE,
  SLACK_SERVICE,
  slackHistoryDays,
  isSlackConversationId,
  isSlackUserAccount,
  knownSlackName,
  MAX_SLACK_CONVERSATIONS,
  readsConversation,
  slackTeamOf,
} from "../core/connectors/slack/adapter.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import { githubMaxRepos, listGithubRepos, type GithubRepoList } from "../core/connectors/github-account.ts";
import { REPO_LIST_DEADLINE_MS, RepoListCache, sharedRepoListCache } from "../core/connectors/repo-list-cache.ts";
import { parseRepoRef } from "../core/connectors/github.ts";
import { deleteOAuthClient, listOAuthClients, readSecretEndsOn, setOAuthClient, setSecretEndsOn } from "../core/connectors/oauth-clients.ts";
import { clearClientHold, listClientHolds, type ClientHold } from "../core/connectors/client-holds.ts";
import { accountMailDays, deleteAllConnectorData, GMAIL_RETENTION_DAYS, previewConnectorData, retentionDays } from "../core/connectors/retention.ts";
import {
  confirmHeldDeletes,
  confirmScopeDeletes,
  forgetSyncState,
  heldCounts,
  listOpenNotices,
  rejectHeldDeletes,
  retryHeldItems,
  scopeHeldPreview,
  type OpenNotice,
} from "../core/connectors/sync-store.ts";
import {
  accountsRenewingWith,
  completeConnect,
  ConnectError,
  connectorCallbackUri,
  disconnectAccount,
  effectiveTenant,
  environmentApp,
  parkAccountsForReconnect,
  renewalApp,
  renewalChange,
  startConnect,
  storedApp,
  type ConnectDeps,
  type RenewalApp,
} from "../core/connectors/oauth-connect.ts";
import type { ConnectorProvider, ProviderRegistry, ProviderService } from "../core/connectors/providers.ts";
import { builtinProviders, normalizeTenant } from "../core/connectors/providers.ts";
import { connectorsStatus, connectorsSwitchOn, loadKek, VaultError, type ConnectorsStatus, type Kek } from "../core/connectors/vault.ts";
import { completeAdminConsent, isAdminConsentState, readAdminConsent, startAdminConsent } from "../core/connectors/admin-consent.ts";
import { enableRefusal, estimateConnectorFacts, factsUnavailable, setConnectorFacts, validFactsCap } from "../core/connector-facts-settings.ts";
import { CONNECTOR_FACTS_MAX_CAP_USD, isFileSource } from "../core/cycle/connector-facts.ts";
import { factsExtractionEnabled } from "../core/facts-extract.ts";
import { brainDailyCapUsd } from "../core/budget.ts";

export interface AdminConnectorDeps {
  storage: Storage;
  publicUrl?: string;
  /** The live admin session's id; the connect state is bound to it. */
  adminSessionId: (req: Request) => string | null;
  status: () => ConnectorsStatus;
  /** The loaded connector key, or null; read only when `status().enabled`. */
  kek: () => Kek | null;
  providers: ProviderRegistry;
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  /** Remembers each account's SharePoint site listing for a while; without one every picker load asks Graph again. */
  siteCache?: SiteListCache;
  /** Shares and remembers each GitHub account's repository listing for a while. */
  repoCache?: RepoListCache;
  /** Whether the session holds a fresh passkey step-up; unwired, anything that can spend more is refused. */
  sessionFresh?: (req: Request) => Promise<boolean>;
}

/** What the calendar and SharePoint pickers need; /app hands the same to them for a member's own account. */
export type PickerDeps = Pick<AdminConnectorDeps, "storage" | "status" | "kek" | "providers" | "fetch" | "env" | "siteCache" | "repoCache">;

export { RepoListCache, sharedRepoListCache };

const SITE_CACHE_TTL_MS = 10 * 60_000;
const SITE_CACHE_MAX = 1000;

/**
 * Each account's SharePoint site listing, kept SITE_CACHE_TTL_MS: Graph's
 * site search is the costly call of the picker and is shared by every
 * account of the organization, so loading and saving the picker asks it once.
 * A sync never lists sites (microsoft/drive.ts reads only the saved ones).
 */
export class SiteListCache {
  private readonly entries = new Map<string, { at: number; value: { sites: SharepointSiteEntry[]; complete: boolean } }>();

  constructor(private readonly now: () => number = Date.now) {}

  get(accountId: string): { sites: SharepointSiteEntry[]; complete: boolean } | null {
    const hit = this.entries.get(accountId);
    if (hit === undefined) return null;
    if (this.now() - hit.at < SITE_CACHE_TTL_MS) return hit.value;
    this.entries.delete(accountId);
    return null;
  }

  set(accountId: string, value: { sites: SharepointSiteEntry[]; complete: boolean }): void {
    this.entries.delete(accountId);
    this.entries.set(accountId, { at: this.now(), value });
    while (this.entries.size > SITE_CACHE_MAX) this.entries.delete(this.entries.keys().next().value!);
  }

  /** A disconnected or reconnected account lists its sites afresh. */
  forget(accountId: string): void {
    this.entries.delete(accountId);
  }
}

/** The process's site listings, shared by /admin and /app. */
export const sharedSiteListCache = new SiteListCache();

/** Production wiring: flag and key from the environment, the shipped providers. */
export function defaultConnectorDeps(
  storage: Storage,
  publicUrl: string | undefined,
  adminSessionId: (req: Request) => string | null,
): AdminConnectorDeps {
  return {
    storage,
    ...(publicUrl ? { publicUrl } : {}),
    adminSessionId,
    status: () => connectorsStatus(),
    kek: () => loadKek().kek,
    providers: builtinProviders(),
    siteCache: sharedSiteListCache,
    repoCache: sharedRepoListCache,
  };
}

const PROVIDER_RE = /^[a-z][a-z0-9_]{0,31}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Where a finished connect lands: the Connections page, which reads the outcome from the query. */
const DONE_PATH = "/admin/";
const DONE_HASH = "#connections";
const MAX_BODY = 16 * 1024;
const MAX_PARAM = 4096;
const PRINCIPAL = "admin:operator";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const redirect = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  if (type.startsWith("application/x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(text));
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function connectDeps(deps: AdminConnectorDeps): ConnectDeps {
  return {
    engine: deps.storage.engine(),
    kek: deps.status().enabled ? deps.kek() : null,
    providers: deps.providers,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.env ? { env: deps.env } : {}),
  };
}

function disabled(deps: AdminConnectorDeps): Response {
  return json({ error: "connectors_disabled", reason: deps.status().reason }, 403);
}

/** The address a bring-your-own app must allow as its redirect; null until the public URL can receive one. */
function callbackUri(publicUrl: string | undefined, provider: string): string | null {
  if (!publicUrl) return null;
  try {
    return connectorCallbackUri(publicUrl, provider);
  } catch {
    return null;
  }
}

/** The source kinds each service may write into, as the Connections page filters sources by. */
function serviceKinds(services: Readonly<Record<string, ProviderService>>): Record<string, string[]> {
  return Object.fromEntries(Object.entries(services).map(([id, s]) => [id, [...s.sourceKinds]]));
}

function optInServices(services: Readonly<Record<string, ProviderService>>): { opt_in_services?: string[] } {
  const ids = Object.entries(services).filter(([, s]) => s.optIn === true).map(([id]) => id);
  return ids.length > 0 ? { opt_in_services: ids } : {};
}

/** Services connected on their own (a person's own token), never ticked beside another. */
function soloServices(services: Readonly<Record<string, ProviderService>>): { solo_services?: string[] } {
  const ids = Object.entries(services).filter(([, s]) => s.userToken === true).map(([id]) => id);
  return ids.length > 0 ? { solo_services: ids } : {};
}

function clientRejected(hold: ClientHold | undefined) {
  return hold ? { reason: hold.reason, service_code: hold.service_code, since: hold.since, held_until: hold.held_until } : null;
}

/** The refusal for an admin change to a member's own account or source (startConnect's `member_source`). */
const MEMBER_SOURCE = {
  error: "member_source",
  message: "A member connected this account into a source of their own, so only that member changes what it reads.",
};

/** The sources the admin's connect form may name: every source but those a member holds (startConnect refuses those too). */
async function connectableSources(engine: Engine, collections: boolean): Promise<Array<{ id: string; kind: string; owner_only: boolean; collection_id?: string | null }>> {
  return (await engine.query<{ id: string; kind: string; owner_only: boolean; collection_id?: string | null }>(
    // scope: operator-only the admin's connect form names sources, leaving out those a member holds
    `SELECT s.id, s.kind, s.owner_only${collections ? ", s.collection_id" : ""} FROM sources s
      WHERE NOT EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = s.id) ORDER BY s.path_prefix`,
  )).rows;
}

/** A source an account saves into: lower case words, never a member's own (`m-…`). */
const NEW_SOURCE_ID_RE = /^(?!m-)[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * POST /admin/api/connectors/sources {id, kind, owner_only?}: a new empty
 * source for the connect form, of a kind some provider saves into. An id that
 * is taken is refused, never changed. It holds nothing yet, and once access
 * goes by collections nobody reads it before the connect form places it.
 */
async function addSource(req: Request, deps: AdminConnectorDeps): Promise<Response> {
  const body = await readBody(req);
  if (!body) return json({ error: "invalid body" }, 400);
  const { id, kind } = body;
  if (typeof id !== "string" || !NEW_SOURCE_ID_RE.test(id)) {
    return json({ error: "invalid_source_id", message: "Use lower case letters, numbers and dashes, up to 63, and do not start with m-." }, 400);
  }
  const kinds = [...deps.providers.list(), ...deps.providers.listApiKey()].flatMap((pr) => Object.values(pr.services).flatMap((s) => s.sourceKinds as readonly string[]));
  if (typeof kind !== "string" || !kinds.includes(kind)) return json({ error: "invalid_kind" }, 400);
  const ownerOnly = body.owner_only === true;
  const created = await deps.storage.engine().transaction(async (tx) => {
    // Not registerSource: its upsert would rewrite a source that already has this id.
    const r = await tx.query(
      `INSERT INTO sources (id, kind, path_prefix, sync_policy, indexed_policy, rate_limit_per_minute, respect_quiet_hours, boost_weight, federated, owner_only)
       VALUES ($1, $2, $3, 'synced', 'verbatim', 60, FALSE, 1.0, TRUE, $4) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, kind, `connector:${id}`, ownerOnly],
    );
    if (r.rows.length > 0) await writeConnectorAudit(tx, { action: "source_added", detail: { source_id: id, kind, owner_only: ownerOnly } });
    return r.rows.length > 0;
  });
  return created ? json({ ok: true, id, kind }) : json({ error: "source_exists", message: "That name is taken. Pick another one." }, 409);
}

/**
 * In collections mode, what the connect form needs to ask where a source in no
 * collection goes: the access model and the collections a source may be placed
 * in (never a member's personal one). Nothing in legacy mode, so its answer is unchanged.
 */
async function placementChoices(engine: Engine): Promise<{ access_model: "collections"; collections: Array<{ id: string; display_name: string; visibility: string }> } | null> {
  const state = await readAccessState(engine).catch(() => null);
  if (state?.model !== "collections") return null;
  return {
    access_model: "collections",
    collections: (await listCollections(engine)).filter((c) => c.personal_member_id === null)
      .map(({ id, display_name, visibility }) => ({ id, display_name, visibility })),
  };
}

/**
 * The placement a connect request names: `collection_id` (a collection id, or
 * null to keep the source private), with the `expected_revision` its preview
 * showed. Undefined when the request names none; a string when it is malformed.
 */
async function requestedPlacement(req: Request, body: Record<string, unknown>, deps: AdminConnectorDeps): Promise<ConnectPlacement | undefined | string> {
  if (body.collection_id === undefined) return undefined;
  const collection = body.collection_id;
  if (collection !== null && (typeof collection !== "string" || collection.length === 0 || collection.length > 63)) {
    return "collection_id is a collection id, or null to keep the source private";
  }
  const rev = body.expected_revision;
  if (rev !== undefined && (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)) return "expected_revision must be a non-negative integer";
  return {
    collection,
    ...(rev === undefined ? {} : { expectedRevision: rev }),
    ...(collection === null ? {} : { stepUpFresh: (await deps.sessionFresh?.(req)) ?? false }),
  };
}

/** The accounts one list request serves: `limit` when it is a whole number from 1 to 500, else 50. */
function pageLimit(raw: string | null): number {
  const n = raw === null ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 500 ? n : 50;
}

/** The display name of each member that connected one of these accounts; a member without one is left out. */
async function ownerNames(engine: Engine, accounts: readonly ConnectorAccount[]): Promise<Map<string, string>> {
  const ids = [...new Set(accounts.flatMap((a) => (a.member_id === null ? [] : [a.member_id])))];
  if (ids.length === 0) return new Map();
  const r = await engine.query<{ id: string; display_name: string | null }>(`SELECT id, display_name FROM members WHERE id = ANY($1::text[])`, [ids]);
  return new Map(r.rows.flatMap((row) => (row.display_name ? [[row.id, row.display_name] as [string, string]] : [])));
}

/** Everything the Connections page shows about one account; never a secret. */
function describeAccount(
  account: ConnectorAccount,
  notices: readonly OpenNotice[],
  status: AccountStatus | undefined,
  owners: ReadonlyMap<string, string>,
  cred: CredentialMeta | undefined,
  held: { items: number; deletes: number } | undefined,
) {
  return {
    ...account,
    // Who connected it: null for the operator, else the member's display name (or its id when it has none).
    owner_name: account.member_id === null ? null : owners.get(account.member_id) ?? account.member_id,
    held_items: held?.items ?? 0,
    held_deletes: held?.deletes ?? 0,
    notices: notices.filter((n) => n.account_id === account.id).map(({ kind, detail, created_at }) => ({ kind, detail, created_at })),
    credential: cred ? { scopes: cred.scopes, expires_at: cred.expires_at, granted_at: cred.granted_at } : null,
    last_run: status?.last_run ?? null,
    needs_reconnect: status?.needs_reconnect ?? account.status === "needs_reconnect",
    grant_expiry: status?.grant_expiry ?? null,
    ...(account.services.some((s) => MAIL_SERVICES.includes(s)) ? { mail_tiers: mailTiersSetting(account.config) } : {}),
    ...(account.services.includes(GOOGLE_GMAIL_SERVICE) ? { mail_history_days: gmailHistoryDays(account.config) } : {}),
    ...(isContactsAccount(account) ? { contacts_confirmed: account.config[CONTACTS_CONFIRMED] === true } : {}),
  };
}

export async function handleAdminConnectors(req: Request, url: URL, deps: AdminConnectorDeps): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/admin/api/connectors" && req.method === "GET") {
    const st = deps.status();
    const engine = deps.storage.engine();
    const notices = await listOpenNotices(engine);
    // A page of accounts at a time, each page read in a fixed number of statements however many accounts it holds.
    const limit = pageLimit(url.searchParams.get("limit"));
    const cursor = url.searchParams.get("cursor");
    const query = url.searchParams.get("q");
    const page = url.searchParams.get("attention") === "1"
      ? await listAccountsNeedingOwner(engine, { limit, cursor })
      : await listAccountsPage(engine, { limit, cursor, query });
    const accounts = page.accounts;
    const ids = accounts.map((a) => a.id);
    const statuses = new Map((await listAccountStatus(engine, Date.now(), accounts)).map((s) => [s.id, s]));
    const holds = new Map((await listClientHolds(engine)).map((h) => [h.provider, h]));
    const owners = await ownerNames(engine, accounts);
    const creds = await credentialMetas(engine, ids);
    const held = await heldCounts(engine, ids);
    const facts = await factsStates(engine, ids);
    const choices = await placementChoices(engine);
    return json({
      enabled: st.enabled,
      reason: st.reason,
      switch_on: connectorsSwitchOn(),
      kek_id: st.kekId,
      providers: [
        ...deps.providers.list().map((pr) => ({
          id: pr.id,
          services: Object.keys(pr.services),
          service_kinds: serviceKinds(pr.services),
          auth: "oauth",
          callback_uri: callbackUri(deps.publicUrl, pr.id),
          // The tenant a bring-your-own app may name, whether a disconnect can withdraw the grant
          // upstream, and where the owner withdraws it when it cannot.
          tenant_default: pr.tenant?.default ?? null,
          ...(pr.clientSecretEnds ? { client_secret_ends: true } : {}),
          can_revoke: pr.revoke !== undefined || pr.revokeUrl !== undefined,
          consent_urls: [...(pr.consentUrls ?? [])],
          // The provider refused its OAuth app on a renewal: codes only, until the app is saved again.
          client_rejected: clientRejected(holds.get(pr.id)),
          // A provider that also takes a pasted token (Slack), and services left unticked until asked for.
          ...(pr.pastedToken ? { pasted_token: true } : {}),
          ...optInServices(pr.services),
          ...soloServices(pr.services),
        })),
        ...deps.providers.listApiKey().map((pr) => ({
          id: pr.id,
          services: Object.keys(pr.services),
          service_kinds: serviceKinds(pr.services),
          auth: "api_key",
          callback_uri: null,
          tenant_default: null,
          can_revoke: false,
          consent_urls: [],
          client_rejected: null,
        })),
      ],
      // A member's own sources are theirs to connect into from /app; the connect form offers the rest.
      ...(choices ?? {}),
      sources: await connectableSources(engine, choices !== null),
      accounts: accounts.map((a) => ({ ...describeAccount(a, notices, statuses.get(a.id), owners, creds.get(a.id), held.get(a.id)), ...facts.get(a.id) })),
      next_cursor: page.next_cursor,
      // How many accounts wait for the owner in the whole list, not on this page; `?attention=1` lists them.
      // A further page or a search does not change it, so neither counts again.
      ...(cursor || query ? {} : { attention_total: await countAccountsNeedingOwner(engine) }),
      clients: await listOAuthClients(engine),
      // The organization-wide approval each provider that has one recorded (Microsoft), or null.
      admin_consent: Object.fromEntries(await Promise.all(deps.providers.list().filter((pr) => pr.adminConsent !== undefined)
        .map(async (pr) => [pr.id, await readAdminConsent(engine, pr.id)] as const))),
    });
  }

  const consent = /^\/admin\/api\/connectors\/([^/]+)\/admin-consent(\/complete)?$/.exec(p);
  if (consent) return consent[2] ? adminConsentComplete(req, consent[1]!, deps) : adminConsentStart(req, consent[1]!, deps);

  if (p === "/admin/api/connectors/sources" && req.method === "POST") return addSource(req, deps);
  const caps = /^\/admin\/api\/connectors\/([^/]+)\/caps$/.exec(p);
  if (caps) return capsAction(req, caps[1]!, deps);

  const facts = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/facts$/.exec(p);
  if (facts) return factsAction(req, facts[1]!, deps);

  const tiers = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/mail-tiers$/.exec(p);
  if (tiers) return mailTiersAction(req, tiers[1]!, deps);

  const history = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/mail-history(\/preview)?$/.exec(p);
  if (history) return mailHistoryAction(req, history[1]!, history[2] !== undefined, deps);

  const acct = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/(enable|disable|disconnect|preview|delete-data|retry-held|deletions\/confirm|deletions\/reject)$/.exec(p);
  if (acct) return accountAction(req, acct[1]!, acct[2]!, deps);

  const calendars = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/calendars$/.exec(p);
  if (calendars) return calendarsAction(req, calendars[1]!, deps);

  const contacts = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/contacts(\/preview)?$/.exec(p);
  if (contacts) return contactsAction(req, contacts[1]!, contacts[2] !== undefined, deps);

  const channels = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/channels$/.exec(p);
  if (channels) return channelsAction(req, channels[1]!, deps);

  const sites = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/sharepoint-sites$/.exec(p);
  if (sites) return sharepointSitesAction(req, sites[1]!, deps);

  const repos = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/repos$/.exec(p);
  if (repos) return reposAction(req, repos[1]!, deps);

  const sharedDrives = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/shared-drives$/.exec(p);
  if (sharedDrives) return sharedDrivesAction(req, sharedDrives[1]!, deps);

  const driveScope = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/(drive-folders|drive-scope|drive-scope\/confirm)$/.exec(p);
  if (driveScope) return driveScopeAction(req, url, driveScope[1]!, driveScope[2]!, deps);

  const clientDelete = /^\/admin\/api\/connectors\/([^/]+)\/client\/delete$/.exec(p);
  if (clientDelete && req.method === "POST") {
    const provider = clientDelete[1]!;
    const pr = PROVIDER_RE.test(provider) ? deps.providers.get(provider) : null;
    if (!pr) return json({ error: "unknown_provider" }, 400);
    const body = await readBody(req) ?? {};
    // Without the stored app, accounts renew with the environment's app, if any:
    // unless that is the same app under the same tenant, they are stranded too.
    const engine = deps.storage.engine();
    const before = await storedApp(engine, provider);
    const after = environmentApp(deps.env, provider);
    const change = renewalChange(pr, before, after);
    if (change !== null && body.confirm_replace !== true) {
      const refused = await confirmRenewalChange(engine, pr, "remove", before!, after);
      if (refused) return refused;
    }
    const deleted = await engine.transaction(async (tx) => {
      const gone = await deleteOAuthClient(tx, provider);
      if (gone && change !== null) await parkAccountsForReconnect(tx, provider, "remove");
      // A refusal of the removed app says nothing about the one accounts renew with now.
      if (gone) await clearClientHold(tx, provider);
      return gone;
    });
    return json({ ok: true, deleted });
  }

  // The end date of a saved app's secret, without the secret: `{secret_ends_on: "YYYY-MM-DD" | null}`.
  const secretEnds = /^\/admin\/api\/connectors\/([^/]+)\/client\/secret-ends$/.exec(p);
  if (secretEnds && req.method === "POST") {
    const pr = PROVIDER_RE.test(secretEnds[1]!) ? deps.providers.get(secretEnds[1]!) : null;
    if (!pr) return json({ error: "unknown_provider" }, 400);
    if (!pr.clientSecretEnds) return json({ error: "secret_ends_unsupported" }, 400);
    const body = await readBody(req);
    // A body without the field is a mistake, not a request to clear the date.
    const ends = body?.secret_ends_on === undefined ? null : readSecretEndsOn(body.secret_ends_on);
    if (ends === null) return json({ error: "invalid_secret_ends_on" }, 400);
    const saved = await setSecretEndsOn(deps.storage.engine(), pr.id, ends.day);
    return saved ? json({ ok: true, secret_ends_on: ends.day }) : json({ error: "no_client" }, 404);
  }

  const m = /^\/admin\/api\/connectors\/([^/]+)\/(start|complete|client|key)$/.exec(p);
  if (!m || req.method !== "POST") return null;
  const provider = m[1]!;
  const action = m[2]!;
  if (!PROVIDER_RE.test(provider)) return json({ error: "unknown_provider" }, 400);

  if (action === "complete") return complete(req, provider, deps);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const body = await readBody(req);
  if (!body) return json({ error: "invalid body" }, 400);

  if (action === "key") return saveKey(req, provider, body, deps);

  if (action === "client") {
    const pr = deps.providers.get(provider);
    if (!pr) return json({ error: "unknown_provider" }, 400);
    if (typeof body.client_id !== "string" || typeof body.client_secret !== "string") {
      return json({ error: "client_id and client_secret are required" }, 400);
    }
    const rawTenant = body.tenant === undefined || body.tenant === null || body.tenant === "" ? null : body.tenant;
    if (rawTenant !== null && !pr.tenant) return json({ error: "tenant_unsupported" }, 400);
    const tenant = typeof rawTenant === "string" ? normalizeTenant(rawTenant) : null;
    if (rawTenant !== null && tenant === null) return json({ error: "invalid_tenant" }, 400);
    const ends = readSecretEndsOn(body.secret_ends_on);
    if (ends === null) return json({ error: "invalid_secret_ends_on" }, 400);
    if (ends.day !== null && !pr.clientSecretEnds) return json({ error: "secret_ends_unsupported" }, 400);
    // A refresh token renews only with the app that issued it, and only through
    // a tenant its account may sign in to: another app id, or another tenant,
    // strands connected accounts until they reconnect, so either takes a
    // confirmation. A new secret for the same app and tenant is a rotation.
    const engine = deps.storage.engine();
    const before = await renewalApp(connectDeps(deps), provider);
    const after = { clientId: body.client_id, tenant };
    const change = renewalChange(pr, before, after);
    if (change !== null && body.confirm_replace !== true) {
      const refused = await confirmRenewalChange(engine, pr, change, before!, after);
      if (refused) return refused;
    }
    const clientId = body.client_id;
    const clientSecret = body.client_secret;
    try {
      await engine.transaction(async (tx) => {
        await setOAuthClient(tx, deps.kek()!, provider, clientId, clientSecret, tenant, ends.day);
        if (change !== null) await parkAccountsForReconnect(tx, provider, change);
        // A new secret (or app) is what a refused app waits for: the provider's syncs try again at once.
        await clearClientHold(tx, provider);
      });
    } catch {
      return json({ error: "invalid client" }, 400);
    }
    return json({ ok: true, provider, client_id: body.client_id, ...(pr.tenant ? { tenant } : {}) });
  }

  const session = deps.adminSessionId(req);
  if (!session) return json({ error: "Admin authentication required" }, 401);
  if (!deps.publicUrl) return json({ error: "redirect_uri", reason: "MEMRAIN_PUBLIC_URL is required to connect a provider" }, 400);
  const services = Array.isArray(body.services) && body.services.every((s) => typeof s === "string") ? body.services as string[] : [];
  const placement = await requestedPlacement(req, body, deps);
  if (typeof placement === "string") return json({ error: "invalid", message: placement }, 400);
  try {
    const started = await startConnect(connectDeps(deps), {
      provider,
      sourceId: typeof body.source_id === "string" ? body.source_id : "",
      services,
      principalRef: PRINCIPAL,
      session: { kind: "admin", id: session },
      redirectUri: connectorCallbackUri(deps.publicUrl, provider),
      // A Reconnect names its row; a first connect names none.
      ...(body.account_id === undefined ? {} : { accountId: typeof body.account_id === "string" ? body.account_id : "" }),
      ...(placement === undefined ? {} : { placement }),
    });
    return json({ authorize_url: started.authorizeUrl, expires_at: started.expiresAt });
  } catch (e) {
    if (e instanceof CollectionError) return collectionErrorResponse(e);
    if (e instanceof ConnectError) {
      if (e.code === "connectors_disabled") return disabled(deps);
      return e.code === "member_source" ? json(MEMBER_SOURCE, 409) : json({ error: e.code }, 400);
    }
    throw e;
  }
}

/**
 * The 409 that asks the operator to confirm an app change that strands the
 * provider's connected accounts, or null when no account renews with the
 * current app. `change` says what strands them, and for a tenant change which
 * tenant they renew through now and which one they would.
 */
async function confirmRenewalChange(
  engine: Engine,
  provider: ConnectorProvider,
  change: "app" | "tenant" | "remove",
  before: RenewalApp,
  after: RenewalApp | null,
): Promise<Response | null> {
  const accounts = await accountsRenewingWith(engine, provider.id);
  if (accounts === 0) return null;
  const why = {
    app: "Another app cannot renew it: each must reconnect after the replacement.",
    tenant: `Through tenant '${after === null ? "" : effectiveTenant(provider, after)}' an account of another kind or organization can neither renew nor reconnect, and every account must reconnect once.`,
    remove: "Without this app they cannot renew it: each must reconnect, with the server's app if one is configured.",
  }[change];
  return json({
    error: "client_replace_requires_confirm",
    change,
    accounts,
    ...(change === "tenant" ? { tenant_from: effectiveTenant(provider, before), tenant_to: effectiveTenant(provider, after!) } : {}),
    message: `${accounts} connected account(s) renew their access with the current app. ${why} Send confirm_replace: true to go ahead anyway.`,
  }, 409);
}

/** Save a provider API key: verified with the provider, sealed, never echoed. */
async function saveKey(req: Request, provider: string, body: Record<string, unknown>, deps: AdminConnectorDeps): Promise<Response> {
  if (typeof body.source_id === "string" && await heldByMember(deps.storage.engine(), body.source_id)) return json(MEMBER_SOURCE, 409);
  const placement = await requestedPlacement(req, body, deps);
  if (typeof placement === "string") return json({ error: "invalid", message: placement }, 400);
  try {
    const { account, reconnected } = await connectApiKey(connectDeps(deps), {
      provider,
      sourceId: typeof body.source_id === "string" ? body.source_id : "",
      apiKey: body.api_key,
      principalRef: PRINCIPAL,
      ...(placement === undefined ? {} : { placement }),
    });
    const { id, source_id, services, account_label, status, enabled } = account;
    // A new token may read other repositories.
    deps.repoCache?.forget(id);
    return json({ ok: true, reconnected, account: { id, source_id, provider: account.provider, services, account_label, status, enabled } });
  } catch (e) {
    if (e instanceof CollectionError) return collectionErrorResponse(e);
    if (!(e instanceof ApiKeyConnectError)) throw e;
    if (e.code === "connectors_disabled") return disabled(deps);
    if (e.code === "account_in_other_source") return json({ error: e.code }, 409);
    return json({ error: e.code }, e.code === "provider_unavailable" ? 502 : 400);
  }
}

/** The column is NUMERIC(10, 4); the admin sets whole cents. */
const MAX_SPEND_CAP = 999_999.99;
/** The column is an INTEGER. */
const MAX_ITEM_CAP = 2_147_483_647;

/** A daily spend cap in USD, validated as budget_usd_per_day is (admin-api.ts); an error message, or the value. */
function spendCap(v: unknown, name: string): number | string {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > MAX_SPEND_CAP) return `${name} must be a non-negative number up to ${MAX_SPEND_CAP}`;
  // A finer amount would be shown and audited as a value the database then rounds.
  if (Math.abs(v * 100 - Math.round(v * 100)) > 1e-6) return `${name} takes at most two decimals`;
  return v;
}

function itemCap(v: unknown, name: string): number | string {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_ITEM_CAP) return `${name} must be a non-negative whole number`;
  return v;
}

/** Who the connector audit names for a change made from the admin panel, as the other admin routes do. */
const ADMIN_ACTOR = "admin";

async function writeConnectorAudit(tx: Engine, entry: { accountId?: string; action: string; detail: Record<string, unknown> }): Promise<void> {
  await tx.query(
    `INSERT INTO connector_audit (actor, account_id, action, detail) VALUES ($1, $2, $3, $4::text::jsonb)`,
    [ADMIN_ACTOR, entry.accountId ?? null, entry.action, JSON.stringify(entry.detail)],
  );
}

/**
 * PATCH /admin/api/connectors/:id/caps {spend_cap_usd_daily?, item_cap_daily?}:
 * an account's daily caps, whoever connected it. Every change is recorded in
 * connector_audit; a member's account also in its member's audit.
 */
async function capsAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "PATCH") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const body = await readBody(req);
  if (!body) return json({ error: "invalid body" }, 400);
  const spend = body.spend_cap_usd_daily === undefined ? undefined : spendCap(body.spend_cap_usd_daily, "spend_cap_usd_daily");
  const items = body.item_cap_daily === undefined ? undefined : itemCap(body.item_cap_daily, "item_cap_daily");
  if (typeof spend === "string") return json({ error: spend }, 400);
  if (typeof items === "string") return json({ error: items }, 400);
  if (spend === undefined && items === undefined) return json({ error: "pass spend_cap_usd_daily, item_cap_daily or both" }, 400);
  const engine = deps.storage.engine();
  // Raising a cap lets the account spend or read more, so it needs a fresh passkey; lowering one stays open.
  const fresh = await stepUpFresh(req, deps);
  const updated = await engine.transaction(async (tx) => {
    const before = await lockAccountRow(tx, id);
    if (!before) return null;
    if (!fresh && ((spend ?? 0) > Number(before.spend_cap_usd_daily) || (items ?? 0) > Number(before.item_cap_daily))) return "reauth" as const;
    await tx.query(
      `UPDATE connector_accounts SET spend_cap_usd_daily = COALESCE($2, spend_cap_usd_daily), item_cap_daily = COALESCE($3, item_cap_daily), updated_at = NOW()
        WHERE id = $1`,
      [id, spend ?? null, items ?? null],
    );
    const after = (await getAccount(tx, id))!;
    const change = {
      provider: after.provider,
      spend_cap_usd_daily: { from: before.spend_cap_usd_daily, to: after.spend_cap_usd_daily },
      item_cap_daily: { from: before.item_cap_daily, to: after.item_cap_daily },
    };
    await writeConnectorAudit(tx, { accountId: id, action: "account_caps", detail: change });
    if (after.member_id !== null) {
      await writeMemberAudit(tx, { actor: ADMIN_ACTOR, via: "admin_api" }, {
        memberId: after.member_id, action: "connector_caps", detail: { account_id: id, ...change },
      });
    }
    return after;
  });
  if (!updated) return json({ error: "account_not_found" }, 404);
  if (updated === "reauth") return json({ error: "reauth_required" }, 403);
  return json({ ok: true, spend_cap_usd_daily: updated.spend_cap_usd_daily, item_cap_daily: updated.item_cap_daily });
}

async function stepUpFresh(req: Request, deps: AdminConnectorDeps): Promise<boolean> {
  return (await deps.sessionFresh?.(req)) ?? false;
}

/** The fact extraction switch and cap of a page of accounts, in one statement. */
async function factsStates(engine: Engine, ids: readonly string[]): Promise<Map<string, { facts_extraction: boolean; facts_cap_usd_daily: number; facts_unavailable: string | null }>> {
  if (ids.length === 0) return new Map();
  const r = await engine.query<{ id: string; on: boolean; cap: string | number; services: string[]; source_kind: string | null }>(
    // scope: operator-only the listed accounts' facts switches and source kinds, never what they read
    `SELECT a.id::text AS id, a.facts_extraction AS on, a.facts_cap_usd_daily AS cap, a.services, s.kind AS source_kind
       FROM connector_accounts a LEFT JOIN sources s ON s.id = a.source_id WHERE a.id = ANY($1::uuid[])`,
    [[...ids]],
  );
  // `facts_unavailable`: why an account never yields facts even while its switch is on.
  return new Map(r.rows.map((row) => [row.id, { facts_extraction: row.on, facts_cap_usd_daily: Number(row.cap), facts_unavailable: factsUnavailable(row.source_kind, row.services) }]));
}

/** One account's fact extraction switch and cap, as stored. */
async function factsState(engine: Engine, id: string): Promise<{ on: boolean; cap: number; source_kind: string | null } | null> {
  const r = await engine.query<{ on: boolean; cap: string | number; source_kind: string | null }>(
    // scope: operator-only the one named account's facts switch and its source kind
    `SELECT a.facts_extraction AS on, a.facts_cap_usd_daily AS cap, s.kind AS source_kind
       FROM connector_accounts a LEFT JOIN sources s ON s.id = a.source_id WHERE a.id = $1::uuid`,
    [id],
  );
  const row = r.rows[0];
  return row ? { on: row.on, cap: Number(row.cap), source_kind: row.source_kind } : null;
}

/**
 * A mail account's tiers setting (connectors/mail-tiers.ts): `record` (the
 * default) keeps bulk mail no model reads; `none` leaves bulk mail no one
 * known wrote unstored from the next sync on. Saved in the account's config.
 */
async function mailTiersAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (!account.services.some((s) => MAIL_SERVICES.includes(s))) {
    return json({ error: "no_mail", message: "Only a Gmail or Outlook mail account has mail tiers." }, 400);
  }
  if (req.method === "GET") return json({ account_id: id, mail_tiers: mailTiersSetting(account.config) });
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  const body = await readBody(req);
  const value = body?.mail_tiers;
  if (typeof value !== "string" || !(MAIL_TIERS_SETTINGS as readonly string[]).includes(value)) {
    return json({ error: "invalid_mail_tiers", message: `mail_tiers is one of: ${MAIL_TIERS_SETTINGS.join(", ")}` }, 400);
  }
  const saved = await engine.transaction(async (tx) => {
    const before = await lockAccountRow(tx, id);
    if (!before) return null;
    await setAccountConfig(tx, id, { [MAIL_TIERS_CONFIG]: value });
    await writeConnectorAudit(tx, { accountId: id, action: "account_mail_tiers", detail: { from: mailTiersSetting(before.config), to: value } });
    return (await getAccount(tx, id))!;
  });
  if (!saved) return json({ error: "account_not_found" }, 404);
  return json({ ok: true, account_id: id, mail_tiers: mailTiersSetting(saved.config) });
}

/** A count that takes longer than this answers with what it has so far; the page asks again. */
const COUNT_WAIT_MS = 8_000;
/** An answer nobody came back for is dropped after this. */
const COUNT_KEEP_MS = 10 * 60_000;

interface MailCount {
  revision: string;
  days: number;
  stop: AbortController;
  threads: number;
  done: Promise<{ count: OlderMailCount } | { error: unknown }>;
}

/** The count running or just finished per account: a listing over years takes minutes, longer than one request may. */
const mailCounts = new Map<string, MailCount>();

function countMail(account: ConnectorAccount, days: number, revision: string, kek: Kek, deps: AdminConnectorDeps): MailCount {
  const running = mailCounts.get(account.id);
  if (running && running.revision === revision) return running;
  running?.stop.abort();
  const job: MailCount = { revision, days, stop: new AbortController(), threads: 0, done: Promise.resolve({ error: null }) };
  job.done = (async () => {
    const rt = connectorRuntime(deps.storage, { kek, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}) });
    const sync = toSyncAccount(account);
    const d = rt.depsFor(sync);
    const client = d.client(sync, await d.tokenSource(sync, () => {}));
    return { count: await countOlderMail(deps.storage.engine(), client, account, days, { env: deps.env ?? process.env, now: Date.now() }, { signal: job.stop.signal, onPage: (n) => { job.threads = n; } }) };
  })().catch((error: unknown) => ({ error }));
  mailCounts.set(account.id, job);
  void job.done.then(() => setTimeout(() => { if (mailCounts.get(account.id) === job) mailCounts.delete(account.id); }, COUNT_KEEP_MS).unref());
  return job;
}

/** What a count of older mail, and the choice made from it, depends on: the account, its access, and both settings. */
async function mailHistoryRevision(engine: Engine, a: ConnectorAccount, days: number, env: NodeJS.ProcessEnv): Promise<string> {
  const granted = (await credentialMeta(engine, a.id))?.granted_at ?? null;
  const parts = [granted, a.source_id, a.account_label, a.member_id, a.status, gmailHistoryDays(a.config), retentionDays("mail", accountMailDays(a.config), env), days];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/**
 * How far back a Gmail account's mail goes:
 * GET  …/mail-history                              the setting, how long the account's mail is kept, how far loading got
 * POST …/mail-history/preview {days}               counts the older mail; `done: false` with what it has so far while it runs
 * POST …/mail-history {days, revision, keep_days}  loads it, from the next sync on
 * Mail kept for less than the chosen time would be deleted again, so a longer history also sets how long this one
 * account keeps its mail: the caller names it in `keep_days`, or gets `keep_too_short`. Reading more needs a fresh
 * passkey. A shorter history needs no count: it stops loading older mail and deletes nothing.
 */
async function mailHistoryAction(req: Request, id: string, look: boolean, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "POST" && (look || req.method !== "GET")) return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const env = deps.env ?? process.env;
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (!account.services.includes(GOOGLE_GMAIL_SERVICE)) return json({ error: "no_gmail", message: "Only a Gmail account has a mail history to choose." }, 400);
  if (req.method === "GET") {
    return json({ account_id: id, choices: MAIL_HISTORY_CHOICES, ...await mailHistoryState(engine, account, { env, now: Date.now() }) });
  }
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  const body = await readBody(req);
  const days = body?.days;
  if (typeof days !== "number" || !MAIL_HISTORY_CHOICES.includes(days)) {
    return json({ error: "invalid_days", message: `days is one of: ${MAIL_HISTORY_CHOICES.join(", ")}` }, 400);
  }
  const longer = days > gmailHistoryDays(account.config);
  if (longer) {
    const kek = deps.kek();
    if (!deps.status().enabled || kek === null) return disabled(deps);
    if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before loading older mail." }, 409);
    const state = await mailHistoryState(engine, account, { env, now: Date.now() });
    if (state.fixed) return json({ error: "history_fixed" }, 409);
    if (look) {
      const revision = await mailHistoryRevision(engine, account, days, env);
      const job = countMail(account, days, revision, kek, deps);
      const r = await Promise.race([job.done, new Promise<null>((resolve) => { setTimeout(resolve, COUNT_WAIT_MS, null).unref(); })]);
      if (r === null) return json({ ok: true, done: false, threads: job.threads });
      if (mailCounts.get(id) === job) mailCounts.delete(id);
      if ("error" in r) {
        if (job.stop.signal.aborted) return json({ error: "count_replaced" }, 409);
        if (r.error instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Google refused the account's access; reconnect it." }, 409);
        console.error("[admin-connectors] mail count failed:", r.error instanceof Error ? r.error.name : "error");
        return json({ error: "provider_unavailable" }, 502);
      }
      // How long the account's own daily limits spread it over; null when a limit of 0 stops it.
      const { item_cap_daily: cap, spend_cap_usd_daily: spend } = account;
      // The account's first listing has a daily limit of its own (backfill.ts).
      const marked = (key: string) => backfillStreams(account.config, key)[GMAIL_STREAM] !== undefined;
      const first = !marked(BACKFILL_DONE_KEY) && (marked(BACKFILL_STARTED_KEY) || state.reached === null);
      const items = first ? Math.min(cap, backfillLimits(env).perDay) : cap;
      const daysAtLimits = items > 0 && spend > 0 ? Math.max(1, Math.ceil(r.count.threads / items), Math.ceil(r.count.est_embed_usd / spend)) : null;
      // Without the revision nothing can be started: the numbers of a listing that was cut off are not the whole.
      return json({ ok: true, done: true, ...(r.count.truncated ? {} : { revision }), ...r.count, days_at_limits: daysAtLimits });
    }
    if (typeof body?.revision !== "string") return json({ error: "revision is required" }, 400);
  } else if (look) {
    return json({ error: "not_longer", message: "Only a longer history has older mail to count." }, 400);
  }
  const fresh = await stepUpFresh(req, deps);
  const saved = await engine.transaction(async (tx) => {
    const before = await lockAccountRow(tx, id);
    if (!before) return json({ error: "account_not_found" }, 404);
    const from = gmailHistoryDays(before.config);
    const keep = retentionDays("mail", accountMailDays(before.config), env);
    const patch: Record<string, number> = { [GMAIL_HISTORY_DAYS]: days };
    if (days > from) {
      if (!fresh) return json({ error: "reauth_required" }, 403);
      if (body?.revision !== await mailHistoryRevision(tx, before, days, env)) return json({ error: "account_changed" }, 409);
      if (keep !== null && keep < days) {
        if (body?.keep_days !== days) return json({ error: "keep_too_short", keep_days: keep }, 409);
        patch[GMAIL_RETENTION_DAYS] = days;
      }
      await reopenDeletedMail(tx, before, { env, now: Date.now() });
    } else if (body?.revision !== undefined) {
      // A longer history was counted, and someone else saved an even longer one since.
      return json({ error: "account_changed" }, 409);
    }
    await setAccountConfig(tx, id, patch);
    const kept = patch[GMAIL_RETENTION_DAYS] ?? keep;
    await writeConnectorAudit(tx, { accountId: id, action: "account_mail_history", detail: { days: { from, to: days }, keep_days: { from: keep, to: kept } } });
    return json({ ok: true, days, keep_days: kept });
  });
  return saved;
}

/**
 * GET  /admin/api/connectors/accounts/:id/facts  the switch, its cap, the account's caps, a priced dry run and why
 *                                                 turning it on would be refused (`memrain connectors facts <id>`)
 * POST /admin/api/connectors/accounts/:id/facts  {enable: true, cap_usd} | {enable: false}
 * Turning it on, or raising its cap, needs a fresh passkey; turning it off and lowering the cap stay open. A
 * member's account is never turned on from here: what reads a member's mail is the member's choice.
 */
async function factsAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const env = deps.env ?? process.env;
  const engine = deps.storage.engine();
  if (req.method === "GET") {
    const account = await getAccount(engine, id);
    const state = account ? await factsState(engine, id) : null;
    if (!account || !state) return json({ error: "account_not_found" }, 404);
    const refusal = await enableRefusal(deps.storage, { source_id: account.source_id, source_kind: state.source_kind, services: account.services }, env);
    return json({
      account_id: id,
      member_owned: await memberOwned(engine, account),
      facts_extraction: state.on,
      facts_cap_usd_daily: state.cap,
      documents: isFileSource(state.source_kind),
      spend_cap_usd_daily: account.spend_cap_usd_daily,
      item_cap_daily: account.item_cap_daily,
      max_cap_usd: CONNECTOR_FACTS_MAX_CAP_USD,
      // The phase runs only with the brain-wide switch on, inside the brain's daily budget.
      extraction_on: factsExtractionEnabled(env["MEMRAIN_FACTS_EXTRACTION"]),
      brain_daily_budget_usd: brainDailyCapUsd(env),
      refusal,
      estimate: await estimateConnectorFacts(deps.storage, { id, source_id: account.source_id, source_kind: state.source_kind, facts_extraction: state.on, cap_usd: state.cap }, env),
    });
  }
  const body = await readBody(req);
  if (!body || typeof body.enable !== "boolean") return json({ error: "enable must be true or false" }, 400);
  if (body.enable && !validFactsCap(body.cap_usd)) {
    return json({ error: `cap_usd must be a number above 0 and at most ${CONNECTOR_FACTS_MAX_CAP_USD}, to four decimals` }, 400);
  }
  const change = body.enable ? { enable: true as const, capUsd: body.cap_usd as number, documents: body.documents === true } : { enable: false as const };
  // Whether it widens, and whose account it is, are judged against the locked row in setConnectorFacts.
  const set = await setConnectorFacts(deps.storage, id, change, { actor: ADMIN_ACTOR, via: "admin_api" }, env, {
    fresh: await stepUpFresh(req, deps),
    refuseMemberOwned: true,
  });
  if (!set) return json({ error: "account_not_found" }, 404);
  if (set.ok) return json({ ok: true, ...set.after });
  if (set.code === "refused") return json({ error: "refused", refusal: set.refusal }, 409);
  // A dialog opened before the source became a file source, or stopped being one, priced something else.
  if (set.code === "source_changed") return json({ error: "refused", refusal: "this account now holds something else than this page showed. Close it, open it again and check the price" }, 409);
  return set.code === "reauth_required" ? json({ error: "reauth_required" }, 403) : json(MEMBER_SOURCE, 409);
}

async function lockAccountRow(tx: Engine, id: string): Promise<ConnectorAccount | null> {
  // scope: operator-only the admin changes one named account's caps
  await tx.query(`SELECT id FROM connector_accounts WHERE id = $1 FOR UPDATE`, [id]);
  return getAccount(tx, id);
}

/** The typed confirmation must name the account exactly (surrounding spaces aside). */
function confirmsAccount(body: Record<string, unknown> | null, account: ConnectorAccount): boolean {
  return typeof body?.confirm_label === "string" && body.confirm_label.trim() === account.account_label;
}

/** Deleting everything is for an account that can no longer sync it back. */
function isDisconnected(account: ConnectorAccount): boolean {
  return account.status === "revoked" || (account.status === "error" && account.status_reason === "revoke_failed");
}

/**
 * Connector pages name their owner by accountRef: a hash of the lowercased
 * label, with the provider only for providers keyed that way (model.ts).
 * Another account in the same source under the same ref (the address in other
 * case, or the same mailbox through another label-only provider) owns pages
 * the scope cannot tell apart, so deleting by it would take that account's
 * pages too.
 */
async function sharesOwner(engine: Engine, account: ConnectorAccount, ref: string): Promise<boolean> {
  return (await listAccounts(engine, { sourceId: account.source_id }))
    .some((other) => other.id !== account.id && accountRef(other.account_label, other.provider, refScope(other.config)) === ref);
}

const SHARED_OWNER = {
  error: "shared_owner",
  message: "Another account in this source writes pages under the same name, so they cannot be told apart. Remove that account first.",
};

/**
 * A member's account: one a member connected, or one in a source a member
 * holds. The admin does not change what it reads (services, calendars,
 * channels, sites, drives); /app offers no picker for these either, so it
 * reads its defaults. The admin may still pause, disconnect, cap it and
 * delete its data.
 */
async function memberOwned(engine: Engine, account: ConnectorAccount): Promise<boolean> {
  if (account.member_id !== null) return true;
  // scope: operator-only whether the one account's source is a member's own
  const r = await engine.query(`SELECT 1 FROM member_sources WHERE source_id = $1`, [account.source_id]);
  return r.rows.length > 0;
}

/** Switch an account's sync. An admin's disable is recorded on it. */
async function switchSync(tx: Engine, id: string, on: boolean): Promise<void> {
  // One update: a second one in the transaction would lock the account's member after the account (disconnectLocked).
  await tx.query(
    `UPDATE connector_accounts SET enabled = $2, updated_at = NOW(),
            config = CASE WHEN $2 THEN config - 'admin_disabled' ELSE config || '{"admin_disabled": true}'::jsonb END
      WHERE id = $1`,
    [id, on],
  );
}

async function accountAction(req: Request, id: string, action: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== (action === "preview" ? "GET" : "POST")) return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  const scope = { sourceId: account.source_id, accountRef: accountRef(account.account_label, account.provider, refScope(account.config)) };

  try {
    switch (action) {
      case "enable":
      case "disable":
        // A disconnected account has no credential to sync with; switching it on would read as on while nothing runs.
        if (action === "enable" && isDisconnected(account)) {
          return json({ error: "not_connected", message: "Reconnect the account before switching its sync on." }, 409);
        }
        await engine.transaction((tx) => switchSync(tx, id, action === "enable"));
        return json({ ok: true, enabled: action === "enable" });
      case "retry-held":
        return json({ ok: true, retried: await retryHeldItems(engine, id) });
      case "deletions/confirm":
        return json({ ok: true, confirmed: await confirmHeldDeletes(engine, id) });
      case "deletions/reject":
        return json({ ok: true, kept: await rejectHeldDeletes(engine, id) });
      case "preview":
        if (await sharesOwner(engine, account, scope.accountRef)) return json(SHARED_OWNER, 409);
        return json(await previewConnectorData(deps.storage, scope));
      case "disconnect": {
        if (!confirmsAccount(await readBody(req), account)) return json({ error: "confirm_mismatch" }, 400);
        if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
        const r = await disconnectAccount(connectDeps(deps), id);
        deps.siteCache?.forget(id);
        deps.repoCache?.forget(id);
        // A provider Memrain cannot revoke at keeps the consent (or the key); say where the owner withdraws it.
        const consentUrls = deps.providers.get(account.provider)?.consentUrls ?? deps.providers.getApiKey(account.provider)?.consentUrls;
        return json({ ok: true, revoked: r.revoked, credential_kept: r.credentialKept, ...(consentUrls ? { consent_urls: [...consentUrls] } : {}) });
      }
      case "delete-data": {
        const body = await readBody(req);
        if (!confirmsAccount(body, account)) return json({ error: "confirm_mismatch" }, 400);
        if (typeof body?.plan_hash !== "string" || !PLAN_HASH_RE.test(body.plan_hash)) return json({ error: "plan_hash is required" }, 400);
        if (!isDisconnected(account)) {
          return json({ error: "still_connected", message: "Disconnect the account first, so a sync cannot bring the pages back." }, 409);
        }
        if (await sharesOwner(engine, account, scope.accountRef)) return json(SHARED_OWNER, 409);
        // The pages go one transaction each, so a run can stop part-way. The
        // sync state is cleared first, in one transaction, while the pages it
        // describes still exist: a failure at any point leaves either every
        // page and its state, or state already gone with the remaining pages
        // still listed by a new preview, so deleting again finishes the job.
        // A disconnected account syncs nothing, so nothing reads the state.
        if ((await previewConnectorData(deps.storage, scope)).plan_hash !== body.plan_hash) {
          return json({ error: "conflict", message: "The account's data changed since the preview." }, 409);
        }
        let r: Awaited<ReturnType<typeof deleteAllConnectorData>>;
        try {
          await forgetSyncState(engine, id);
          r = await deleteAllConnectorData(deps.storage, scope, { expectedPlanHash: body.plan_hash });
        } catch (e) {
          if (e instanceof OperationError) throw e;
          console.error("[admin-connectors] delete-data stopped part-way:", e instanceof Error ? e.name : "error");
          return json({ error: "delete_incomplete", message: "Deleting stopped part-way. Preview again and delete what is left." }, 500);
        }
        return json({ ok: true, deleted: r.deleted.length, changed: r.changed.length });
      }
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof ConnectError) return json({ error: e.code }, e.code === "account_not_found" ? 404 : 409);
    if (e instanceof OperationError) {
      return json({ error: e.code, message: e.message, suggestion: e.suggestion }, e.code === "conflict" ? 409 : 400);
    }
    console.error(`[admin-connectors] ${action} failed:`, e instanceof Error ? e.name : "error");
    return json({ error: "internal error" }, 500);
  }
}

/** How each calendar provider lists the calendars an account can read. */
const CALENDAR_LISTS: Readonly<Record<string, { service: string; name: string; list: (client: ConnectorClient, own: readonly string[]) => Promise<GoogleCalendarEntry[]> }>> = {
  google: { service: GOOGLE_CALENDAR_SERVICE, name: "Google", list: (client) => listGoogleCalendars(client) },
  microsoft: { service: OUTLOOK_CALENDAR_SERVICE, name: "Microsoft", list: listOutlookCalendars },
};

/** The calendars a calendar account can read, fetched with its own credential. */
async function readableCalendars(account: ConnectorAccount, deps: PickerDeps): Promise<GoogleCalendarEntry[]> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
  return CALENDAR_LISTS[account.provider]!.list(client, ownAddresses(account.account_label, account.config));
}

function historyDays(account: ConnectorAccount): number {
  const v = account.config["history_days"];
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_HISTORY_DAYS ? v : DEFAULT_HISTORY_DAYS;
}

/**
 * What a look at an account's contacts depends on, as one value: a change to
 * any of it asks for a new look. Not `updated_at`: renewing the credential for
 * the look itself records the app and the user on the account. The time of the
 * consent stands for the access itself: a reconnect sets it anew, a renewal
 * keeps it (storeCredential, renewCredential).
 */
async function contactsRevision(engine: Engine, a: ConnectorAccount): Promise<string> {
  const granted = (await credentialMeta(engine, a.id))?.granted_at ?? null;
  const parts = [granted, a.source_id, a.provider, a.account_label, a.member_id, [...a.services].sort(), a.status, a.enabled, a.config[CONTACTS_CONFIRMED] === true];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** The looks running now, by account and revision: a second click or tab waits for the first one's answer. */
const contactLooks = new Map<string, Promise<ContactsPreview>>();

function lookAtContacts(account: ConnectorAccount, revision: string, kek: Kek, deps: AdminConnectorDeps): Promise<ContactsPreview> {
  const key = `${account.id}:${revision}`;
  const running = contactLooks.get(key);
  if (running) return running;
  const look = (async () => {
    const rt = connectorRuntime(deps.storage, { kek, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}) });
    const sync = toSyncAccount(account);
    const d = rt.depsFor(sync);
    return previewContacts(deps.storage.engine(), d.adapter, d.client(sync, await d.tokenSource(sync, () => {})), sync);
  })().finally(() => contactLooks.delete(key));
  contactLooks.set(key, look);
  return look;
}

const ACCOUNT_CHANGED = { error: "account_changed", message: "The account changed since you looked. Nothing was switched on; look again." };

/**
 * The first look a contacts account waits for (`memrain connectors contacts`):
 * POST …/contacts/preview counts what its first sync would do and writes no
 * page (it can renew the account's credential, so it is not a GET);
 * POST …/contacts {plan_hash, revision} counts again and, when the address
 * book is complete and the account is still the one that was looked at,
 * confirms it and switches its sync on in one transaction. Contacts added
 * later sync without another look. Nothing here changes who reads the
 * contacts: their source is always owner-only.
 */
async function contactsAction(req: Request, id: string, look: boolean, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const kek = deps.kek();
  if (!deps.status().enabled || kek === null) return disabled(deps);
  const body = look ? null : await readBody(req);
  const planHash = body?.plan_hash;
  const revision = body?.revision;
  if (!look && (typeof planHash !== "string" || !PLAN_HASH_RE.test(planHash))) return json({ error: "plan_hash is required" }, 400);
  if (!look && (typeof revision !== "string" || !PLAN_HASH_RE.test(revision))) return json({ error: "revision is required" }, 400);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  if (!isContactsAccount(account)) return json({ error: "no_contacts", message: "Only a Google or Outlook contacts account has contacts to check." }, 400);
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before checking its contacts." }, 409);
  const isOn = (a: ConnectorAccount) => a.status === "active" && a.enabled && a.config[CONTACTS_CONFIRMED] === true;
  // The same confirmation again: already done, nothing to list or log.
  if (!look && isOn(account)) return json({ ok: true, enabled: true });
  const current = await contactsRevision(engine, account);
  if (!look && current !== revision) return json(ACCOUNT_CHANGED, 409);

  let preview: ContactsPreview;
  try {
    preview = await lookAtContacts(account, current, kek, deps);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "The provider refused the account's access; reconnect it." }, 409);
    console.error("[admin-connectors] contacts preview failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (look) return json({ ok: true, preview, revision: current });
  const refusal = confirmRefusal(preview, planHash as string);
  if (refusal) return json({ error: refusal.code, preview, revision }, 409);
  const done = await engine.transaction(async (tx) => {
    const now = await lockAccountRow(tx, id);
    if (now !== null && isOn(now)) return true;
    // Listing takes a while: the account may have been disconnected, reconnected, paused or changed meanwhile.
    if (now === null || (await contactsRevision(tx, now)) !== revision) return false;
    await setAccountConfig(tx, id, { [CONTACTS_CONFIRMED]: true });
    await switchSync(tx, id, true);
    await writeConnectorAudit(tx, { accountId: id, action: "contacts_confirmed", detail: { contacts: preview.contacts, linked: preview.would_link } });
    return true;
  });
  return done ? json({ ok: true, enabled: true }) : json(ACCOUNT_CHANGED, 409);
}

/**
 * The calendar picker: GET lists what the account can read and what syncs;
 * POST saves `calendars` (ids the provider lists for the account; primary always
 * syncs and is not stored) and `history_days` into the account's config.
 * A new window applies to calendars that have not had their first sync.
 */
async function calendarsAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  return calendarPicker(account, deps, req.method === "POST" ? { body: await readBody(req) } : null);
}

/**
 * The calendar picker for an account its caller may change: `save` null
 * lists, otherwise saves its body (null when it could not be read).
 */
export async function calendarPicker(account: ConnectorAccount, deps: PickerDeps, save: { body: Record<string, unknown> | null } | null): Promise<Response> {
  const engine = deps.storage.engine();
  const id = account.id;
  const calendarProvider = Object.hasOwn(CALENDAR_LISTS, account.provider) ? CALENDAR_LISTS[account.provider]! : null;
  if (calendarProvider === null || !account.services.includes(calendarProvider.service) || !deps.providers.get(account.provider)) {
    return json({ error: "no_calendars", message: "Only a Google or Outlook calendar account has calendars to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its calendars." }, 409);

  const body = save?.body ?? null;
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.calendars !== undefined && (!Array.isArray(body.calendars) || !body.calendars.every((c) => typeof c === "string"))) {
      return json({ error: "calendars must be a list of calendar ids" }, 400);
    }
    const days = body.history_days;
    if (days !== undefined && !(typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= MAX_HISTORY_DAYS)) {
      return json({ error: "invalid_history_days", message: `history_days is a whole number from 1 to ${MAX_HISTORY_DAYS}.` }, 400);
    }
  }

  let listed: GoogleCalendarEntry[];
  try {
    listed = await readableCalendars(account, deps);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: `${calendarProvider.name} refused the account's access; reconnect it.` }, 409);
    console.error("[admin-connectors] calendar list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }

  if (save === null) {
    const selected = new Set(selectedCalendars(toSyncAccount(account)));
    return json({
      calendars: listed.map((c) => ({ id: c.id, summary: c.summary, primary: c.primary, access_role: c.accessRole, selected: c.primary || selected.has(c.id) })),
      history_days: historyDays(account),
    });
  }

  const patch: Record<string, unknown> = {};
  if (Array.isArray(body!.calendars)) {
    const readable = new Map(listed.map((c) => [c.id, c]));
    const chosen = [...new Set(body!.calendars as string[])];
    if (chosen.some((c) => !readable.has(c))) return json({ error: "unknown_calendar", message: "Pick calendars from the list this account can read." }, 400);
    const secondary = chosen.filter((c) => !readable.get(c)!.primary);
    if (secondary.length > MAX_CALENDARS - 1) return json({ error: "too_many_calendars", message: `At most ${MAX_CALENDARS - 1} calendars besides primary.` }, 400);
    patch.calendars = secondary;
  }
  if (body!.history_days !== undefined) patch.history_days = body!.history_days;
  await setAccountConfig(engine, id, patch);
  const saved = (await getAccount(engine, id))!;
  return json({ ok: true, calendars: Array.isArray(saved.config["calendars"]) ? saved.config["calendars"] : [], history_days: historyDays(saved) });
}

/** The channels a Slack account's bot can list, fetched with the account's own token. */
async function slackChannels(account: ConnectorAccount, deps: AdminConnectorDeps): Promise<SlackChannelEntry[] | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof listChannels>>;
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await listChannels(client, account.services.includes(SLACK_PRIVATE_SERVICE));
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    console.error("[admin-connectors] slack channel list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) return res.body;
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
  if (res.response.class === "forbidden") return json({ error: "missing_scope", message: "The Slack app lacks a scope listing channels needs (channels:read); add it and reinstall the app." }, 409);
  return json({ error: "provider_unavailable" }, 502);
}

/**
 * The Slack channel picker: GET lists the channels the bot can see (private
 * ones only for an account granted them), whether the bot was invited to
 * each, and which sync; POST saves `channels` (ids Slack lists for the
 * account, the bot a member of each) and `history_days` (how far back a
 * channel's first sync reads) into the account's config.
 */
/**
 * The conversations a person's own Slack account reads: GET lists every one
 * she is in (Slack's list, with her own token) and whether it is skipped; PUT
 * (or POST) saves `exclude`, ids from that list, into `config.exclude_channels`.
 * Everything not skipped is read.
 */
export async function slackConversationPicker(account: ConnectorAccount, deps: PickerDeps, save: { body: Record<string, unknown> | null } | null): Promise<Response> {
  if (account.provider !== "slack" || !isSlackUserAccount(toSyncAccount(account)) || !deps.providers.get("slack")) {
    return json({ error: "no_conversations", message: "Only a person's own Slack account has conversations to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its conversations." }, 409);
  const body = save?.body ?? null;
  if (save !== null && (!body || !Array.isArray(body.exclude) || !body.exclude.every(isSlackConversationId))) {
    return json({ error: "invalid_body", message: "Send exclude: a list of conversation ids." }, 400);
  }
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof userConversations>>;
  try {
    res = await userConversations(wiring.client(sync, await wiring.tokenSource(sync, () => {})));
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    console.error("[admin-connectors] slack conversation list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (!res.ok) {
    if (res.response.reauth === true) return json({ error: "not_connected", message: "Slack refused the account's token; reconnect it." }, 409);
    return json({ error: "provider_unavailable" }, 502);
  }
  // The same conversations, in the same order, as the sync's own list (adapter.ts discoverStreams).
  const listed = res.body.filter((c) => !c.isArchived && isSlackConversationId(c.id)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_SLACK_CONVERSATIONS);
  if (save !== null) {
    const known = new Set(listed.map((c) => c.id));
    const chosen = [...new Set(body!.exclude as string[])];
    if (chosen.some((c) => !known.has(c))) return json({ error: "unknown_channel", message: "Pick conversations from the list Slack shows for this account." }, 400);
    await setAccountConfig(deps.storage.engine(), account.id, { exclude_channels: chosen });
    return json({ ok: true, exclude: chosen });
  }
  const team = slackTeamOf(sync);
  return json({
    conversations: listed.map((c) => ({
      id: c.id,
      name: c.kind === "im" ? knownSlackName(team, c.user ?? "") ?? `Direct message (${c.user ?? c.id})` : c.name,
      kind: c.kind,
      private: c.isPrivate,
      excluded: !readsConversation(sync, c.id),
    })),
    complete: res.capped !== true && res.body.length <= MAX_SLACK_CONVERSATIONS,
  });
}

async function channelsAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  // The owner's own Slack: every conversation he is in, less the ones he skips.
  if (account.provider === "slack" && isSlackUserAccount(toSyncAccount(account))) {
    return slackConversationPicker(account, deps, req.method === "POST" ? { body: await readBody(req) } : null);
  }
  if (account.provider !== "slack" || !account.services.includes(SLACK_SERVICE) || !deps.providers.get("slack")) {
    return json({ error: "no_channels", message: "Only a Slack account has channels to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its channels." }, 409);

  const body = req.method === "POST" ? await readBody(req) : null;
  if (req.method === "POST") {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.channels !== undefined && (!Array.isArray(body.channels) || !body.channels.every((c) => typeof c === "string"))) {
      return json({ error: "channels must be a list of channel ids" }, 400);
    }
    const days = body.history_days;
    if (days !== undefined && !(typeof days === "number" && Number.isInteger(days) && days >= 1 && days <= MAX_SLACK_HISTORY_DAYS)) {
      return json({ error: "invalid_history_days", message: `history_days is a whole number from 1 to ${MAX_SLACK_HISTORY_DAYS}.` }, 400);
    }
  }

  const listed = await slackChannels(account, deps);
  if (listed instanceof Response) return listed;
  const selected = new Set(selectedChannels(toSyncAccount(account)));

  if (req.method === "GET") {
    return json({
      channels: listed.map((c) => ({ id: c.id, name: c.name, is_private: c.isPrivate, is_member: c.isMember, selected: selected.has(c.id) })),
      history_days: slackHistoryDays(toSyncAccount(account)),
      private_channels: account.services.includes(SLACK_PRIVATE_SERVICE),
    });
  }

  const patch: Record<string, unknown> = {};
  if (Array.isArray(body!.channels)) {
    const visible = new Map(listed.map((c) => [c.id, c]));
    const chosen = [...new Set(body!.channels as string[])];
    if (chosen.some((c) => !visible.has(c))) return json({ error: "unknown_channel", message: "Pick channels from the list Slack shows for this account." }, 400);
    if (chosen.some((c) => !visible.get(c)!.isMember)) {
      return json({ error: "not_in_channel", message: "Invite the bot to each channel first: type /invite @<your app> in it, then pick it here." }, 400);
    }
    if (chosen.length > MAX_SLACK_CHANNELS) return json({ error: "too_many_channels", message: `At most ${MAX_SLACK_CHANNELS} channels.` }, 400);
    patch.channels = chosen;
  }
  if (body!.history_days !== undefined) patch.history_days = body!.history_days;
  await setAccountConfig(engine, id, patch);
  const saved = toSyncAccount((await getAccount(engine, id))!);
  return json({ ok: true, channels: selectedChannels(saved), history_days: slackHistoryDays(saved) });
}

/** The SharePoint sites a Microsoft account can read, fetched with its own credential. */
async function readableSites(account: ConnectorAccount, deps: PickerDeps): Promise<{ sites: SharepointSiteEntry[]; complete: boolean } | Response> {
  const cached = deps.siteCache?.get(account.id);
  if (cached) return cached;
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: Awaited<ReturnType<typeof listSharepointSites>>;
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await listSharepointSites(client);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Microsoft refused the account's access; reconnect it." }, 409);
    console.error("[admin-connectors] sharepoint site list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) {
    const listed = { sites: res.sites, complete: res.complete };
    deps.siteCache?.set(account.id, listed);
    return listed;
  }
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Microsoft refused the account's access; reconnect it." }, 409);
  if (res.response.class === "forbidden") {
    return json({ error: "missing_scope", message: "Microsoft refused to list SharePoint sites for this account (Sites.Read.All); reconnect it with SharePoint ticked." }, 409);
  }
  return json({ error: "provider_unavailable" }, 502);
}

/** A site id or URL as the account's config lists it, compared without case or a trailing slash. */
function siteKey(v: string): string {
  let key = v.trim().toLowerCase();
  while (key.endsWith("/")) key = key.slice(0, -1);
  return key;
}

const MAX_UNTICK = 200;
const MAX_UNTICK_CHARS = 2048;

/** A list of strings the owner unticked: values from an earlier save that the current listing did not include. */
function untickList(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_UNTICK || !v.every((x) => typeof x === "string" && x.length <= MAX_UNTICK_CHARS)) return null;
  return v as string[];
}

/** The account's saved `sharepoint_sites` entries (site ids or URLs). */
function savedSites(account: ConnectorAccount): string[] {
  const raw = account.config["sharepoint_sites"];
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/** Saved site entries the listing did not include, once each. */
function unlistedSites(saved: readonly string[], listed: readonly SharepointSiteEntry[]): string[] {
  const known = new Set(listed.flatMap((s) => [siteKey(s.id), ...(s.webUrl !== null ? [siteKey(s.webUrl)] : [])]));
  const out = new Map<string, string>();
  for (const v of saved) if (!known.has(siteKey(v)) && !out.has(siteKey(v))) out.set(siteKey(v), v);
  return [...out.values()];
}

/**
 * The SharePoint site picker: GET lists the sites Graph's site search finds
 * for the account and which of them it reads (`config.sharepoint_sites`, by
 * site id or URL), plus the saved sites the listing did not include
 * (`listed: false`), and whether the listing is complete. POST saves `sites`
 * (Graph site ids from a fresh listing) as that list. A saved site the listing
 * did not include is kept unless it is named in `untick`: a listing capped at
 * 200 sites must not drop a site it never showed. An empty list reads no site.
 */
async function sharepointSitesAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  return sharepointSitePicker(account, deps, req.method === "POST" ? { body: await readBody(req) } : null);
}

/**
 * The SharePoint site picker for an account its caller may change: `save`
 * null lists, otherwise saves its body (null when it could not be read).
 */
export async function sharepointSitePicker(account: ConnectorAccount, deps: PickerDeps, save: { body: Record<string, unknown> | null } | null): Promise<Response> {
  const engine = deps.storage.engine();
  const id = account.id;
  if (account.provider !== "microsoft" || !account.services.includes(SHAREPOINT_SERVICE) || !deps.providers.get("microsoft")) {
    return json({ error: "no_sharepoint", message: "Only a Microsoft account connected with SharePoint has sites to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its sites." }, 409);

  const body = save?.body ?? null;
  let untick: string[] = [];
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (!Array.isArray(body.sites) || !body.sites.every(isSharepointSiteId)) {
      return json({ error: "sites must be a list of SharePoint site ids" }, 400);
    }
    if (new Set(body.sites.map(siteKey)).size > MAX_SITES) return json({ error: "too_many_sites", message: `At most ${MAX_SITES} sites.` }, 400);
    const u = untickList(body.untick);
    if (u === null) return json({ error: "untick must be a list of saved site entries" }, 400);
    untick = u;
  }

  const listed = await readableSites(account, deps);
  if (listed instanceof Response) return listed;
  const saved = savedSites(account);
  const unlisted = unlistedSites(saved, listed.sites);

  if (save === null) {
    const configured = new Set(saved.map(siteKey));
    return json({
      sites: [
        ...listed.sites.map((s) => ({
          id: s.id, name: s.name, web_url: s.webUrl, listed: true,
          selected: configured.has(siteKey(s.id)) || (s.webUrl !== null && configured.has(siteKey(s.webUrl))),
        })),
        ...unlisted.map((v) => ({ id: v, name: v, web_url: v.startsWith("https://") ? v : null, listed: false, selected: true })),
      ],
      complete: listed.complete,
    });
  }

  const readable = new Map(listed.sites.map((s) => [siteKey(s.id), s.id]));
  const chosen = [...new Set((body!.sites as string[]).map(siteKey))];
  if (chosen.some((s) => !readable.has(s))) return json({ error: "unknown_site", message: "Pick sites from the list this account can read." }, 400);
  const dropped = new Set(untick.map(siteKey));
  const next = [...chosen.map((s) => readable.get(s)!), ...unlisted.filter((v) => !dropped.has(siteKey(v)))];
  if (next.length > MAX_SITES) {
    return json({ error: "too_many_sites", message: `At most ${MAX_SITES} sites, counting the saved sites not in the current list; untick some.` }, 400);
  }
  await setAccountConfig(engine, id, { sharepoint_sites: next });
  const after = (await getAccount(engine, id))!.config["sharepoint_sites"];
  return json({ ok: true, sites: Array.isArray(after) ? after : [] });
}

/** The shared drives a Google account is a member of, fetched with its own credential. */
/** One Drive listing with the account's own credential; a refusal becomes the response the picker shows. */
async function driveRead<T extends { ok: true }>(
  account: ConnectorAccount,
  deps: AdminConnectorDeps,
  what: string,
  list: (client: ConnectorClient) => Promise<T | { ok: false; response: ConnectorResponse }>,
): Promise<T | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: T | { ok: false; response: ConnectorResponse };
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await list(client);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Google refused the account's access; reconnect it." }, 409);
    console.error(`[admin-connectors] ${what} list failed:`, e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) return res;
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Google refused the account's access; reconnect it." }, 409);
  if (res.response.class === "forbidden") {
    return json({ error: "missing_scope", message: `Google refused to list ${what} for this account (drive.readonly); reconnect it with Drive ticked.` }, 409);
  }
  return json({ error: "provider_unavailable" }, 502);
}

function readableSharedDrives(account: ConnectorAccount, deps: AdminConnectorDeps) {
  return driveRead(account, deps, "shared drives", listSharedDrives);
}

/**
 * The Google shared drive picker: GET lists the shared drives the account is
 * a member of and which of them it reads, plus the saved drives the listing
 * did not include (`listed: false`), and whether the listing is complete.
 * POST saves `drives` (ids from a fresh listing) as `config.shared_drives`,
 * or `drives: null` to read every shared drive again. A saved drive the
 * listing did not include is kept unless it is named in `untick`: a listing
 * capped at 200 drives must not drop a drive it never showed. `all` is true
 * while no list is saved: every shared drive is read. An empty list reads no
 * shared drive; the account's own drive and files shared with it are read
 * either way.
 */
/**
 * The repositories a GitHub account syncs: GET lists every repository its own
 * token reads (GitHub's list, read with that token only) and which are
 * picked; PUT (or POST) saves `repos`, names from that list, at most
 * githubMaxRepos of them, into `config.repos`. Nothing else is read.
 */
export async function githubRepoPicker(account: ConnectorAccount, deps: PickerDeps, save: { body: Record<string, unknown> | null } | null): Promise<Response> {
  if (account.provider !== "github" || !deps.providers.getApiKey("github")) {
    return json({ error: "no_repos", message: "Only a GitHub account has repositories to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Paste a working token before picking repositories." }, 409);
  const body = save?.body ?? null;
  if (save !== null && (!body || !Array.isArray(body.repos) || !body.repos.every((r) => typeof r === "string" && parseRepoRef(r) !== null))) {
    return json({ error: "invalid_body", message: "Send repos: a list of owner/name repositories." }, 400);
  }
  const env = deps.env ?? process.env;
  const max = githubMaxRepos(env);
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), env,
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  const run = async (deadlineMs: number) => listGithubRepos(wiring.client(sync, await wiring.tokenSource(sync, () => {})), { deadlineMs });
  let res: GithubRepoList;
  try {
    res = deps.repoCache ? await deps.repoCache.list(account.id, run) : await run(REPO_LIST_DEADLINE_MS);
  } catch (e) {
    console.error("[admin-connectors] github repository list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (!res.ok) {
    if (res.response.reauth === true || res.response.class === "auth_required") {
      return json({ error: "not_connected", message: "GitHub refused the account's token; paste a new one." }, 409);
    }
    return json({ error: "provider_unavailable" }, 502);
  }
  const listed = new Map(res.repos.map((r) => [r.full_name.toLowerCase(), r]));
  if (save !== null) {
    const chosen = [...new Map((body!.repos as string[]).map((r) => [r.toLowerCase(), r])).keys()];
    if (chosen.length > max) return json({ error: "too_many_repos", message: `Pick at most ${max} repositories.` }, 400);
    if (chosen.some((r) => !listed.has(r))) return json({ error: "unknown_repo", message: "Pick repositories from the list GitHub shows for this token." }, 400);
    const names = chosen.map((r) => listed.get(r)!.full_name);
    await setAccountConfig(deps.storage.engine(), account.id, { repos: names });
    return json({ ok: true, repos: names });
  }
  const picked = new Set((Array.isArray(account.config["repos"]) ? account.config["repos"] as unknown[] : [])
    .filter((r): r is string => typeof r === "string").map((r) => r.toLowerCase()));
  return json({
    repos: res.repos.map((r) => ({ ...r, selected: picked.has(r.full_name.toLowerCase()) })),
    complete: res.complete,
    ...(res.partial ? { partial: true } : {}),
    max,
  });
}

async function reposAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST" && req.method !== "PUT") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  // A member's token lists her repositories only for her, from /app.
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  return githubRepoPicker(account, deps, req.method === "GET" ? null : { body: await readBody(req) });
}

async function sharedDrivesAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  if (account.provider !== "google" || !account.services.includes(GOOGLE_DRIVE_SERVICE) || !deps.providers.get("google")) {
    return json({ error: "no_drive", message: "Only a Google account connected with Drive has shared drives to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its shared drives." }, 409);

  const body = req.method === "POST" ? await readBody(req) : null;
  let untick: string[] = [];
  if (req.method === "POST") {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.drives !== null && (!Array.isArray(body.drives) || !body.drives.every(isSharedDriveId))) {
      return json({ error: "drives must be a list of shared drive ids, or null for every shared drive" }, 400);
    }
    if (Array.isArray(body.drives) && new Set(body.drives).size > MAX_SHARED_DRIVES) {
      return json({ error: "too_many_drives", message: `At most ${MAX_SHARED_DRIVES} shared drives.` }, 400);
    }
    const u = untickList(body.untick);
    if (u === null) return json({ error: "untick must be a list of saved shared drive ids" }, 400);
    untick = u;
  }

  const listed = await readableSharedDrives(account, deps);
  if (listed instanceof Response) return listed;
  const raw = account.config["shared_drives"];
  const all = !Array.isArray(raw);
  const saved = [...new Set(Array.isArray(raw) ? raw.filter(isSharedDriveId) : [])];
  const known = new Set(listed.drives.map((d) => d.id));
  const unlisted = saved.filter((d) => !known.has(d));

  if (req.method === "GET") {
    const configured = new Set(saved);
    return json({
      all,
      complete: listed.complete,
      drives: [
        ...listed.drives.map((d) => ({ id: d.id, name: d.name, listed: true, selected: all || configured.has(d.id) })),
        ...unlisted.map((d) => ({ id: d, name: d, listed: false, selected: true })),
      ],
    });
  }

  if (body!.drives === null) {
    await setAccountConfig(engine, id, { shared_drives: null });
    return json({ ok: true, all: true, drives: [] });
  }
  const chosen = [...new Set(body!.drives as string[])];
  if (chosen.some((d) => !known.has(d))) return json({ error: "unknown_drive", message: "Pick shared drives from the list this account can read." }, 400);
  const dropped = new Set(untick);
  const next = [...chosen, ...unlisted.filter((d) => !dropped.has(d))];
  if (next.length > MAX_SHARED_DRIVES) {
    return json({ error: "too_many_drives", message: `At most ${MAX_SHARED_DRIVES} shared drives, counting the saved drives not in the current list; untick some.` }, 400);
  }
  await setAccountConfig(engine, id, { shared_drives: next });
  const after = (await getAccount(engine, id))!.config["shared_drives"];
  return json({ ok: true, all: false, drives: Array.isArray(after) ? after : [] });
}

/**
 * The Google Drive folders an account leaves out. GET drive-folders lists the
 * folders under `parent` (a folder id, or "root" for My Drive) and which are
 * excluded; POST drive-folders saves `folders`, the whole excluded set, as a
 * scope change (changeDriveScope) when it differs from the saved set. GET
 * drive-scope reports the revision, how many items it holds and a `digest` of
 * which; POST drive-scope/confirm with that `revision`, `count` and `digest`
 * lets the next run delete exactly those items, or answers 409.
 */
async function driveScopeAction(req: Request, url: URL, id: string, action: string, deps: AdminConnectorDeps): Promise<Response | null> {
  const allowed = action === "drive-folders" ? ["GET", "POST"] : [action === "drive-scope" ? "GET" : "POST"];
  if (!allowed.includes(req.method)) return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  if (account.provider !== "google" || !account.services.includes(GOOGLE_DRIVE_SERVICE) || !deps.providers.get("google")) {
    return json({ error: "no_drive", message: "Only a Google account connected with Drive has folders to leave out." }, 400);
  }
  const excluded = [...driveExcludedFolders(account)];
  const revision = driveScopeRevision(account);

  if (action === "drive-scope") {
    const preview = revision > 0 ? await scopeHeldPreview(engine, id, revision) : null;
    return json({ revision, excluded, held: preview?.held ?? 0, digest: preview?.digest ?? null });
  }
  if (action === "drive-scope/confirm") {
    const body = await readBody(req);
    const rev = body?.revision;
    const count = body?.count;
    const digest = body?.digest;
    const valid = typeof rev === "number" && rev > 0 && Number.isSafeInteger(count) && (count as number) >= 0
      && typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest);
    const confirmed = valid ? await confirmScopeDeletes(engine, id, rev, { held: count as number, digest }) : null;
    if (confirmed === null) {
      return json({ error: "stale_preview", message: "The held items changed since this was shown; check the count again." }, 409);
    }
    return json({ ok: true, confirmed });
  }

  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its folders." }, 409);
  if (req.method === "GET") {
    const parent = url.searchParams.get("parent") ?? "root";
    if (!isSharedDriveId(parent)) return json({ error: "parent must be a folder id or root" }, 400);
    const listed = await driveRead(account, deps, "folders", (client) => listDriveFolders(client, parent));
    if (listed instanceof Response) return listed;
    const out = new Set(excluded);
    return json({
      parent,
      complete: listed.complete,
      folders: listed.folders.map((f) => ({ ...f, excluded: out.has(f.id) })),
      excluded,
      revision,
      max: MAX_EXCLUDED_FOLDERS,
    });
  }
  const body = await readBody(req);
  if (!body || !Array.isArray(body.folders) || !body.folders.every(isSharedDriveId)) {
    return json({ error: "folders must be a list of folder ids" }, 400);
  }
  const chosen = [...new Set(body.folders as string[])];
  if (chosen.length > MAX_EXCLUDED_FOLDERS) return json({ error: "too_many_folders", message: `Leave out at most ${MAX_EXCLUDED_FOLDERS} folders.` }, 400);
  if (chosen.length === excluded.length && chosen.every((f) => excluded.includes(f))) {
    return json({ ok: true, folders: excluded, revision, changed: false });
  }
  const next = await changeDriveScope(engine, id, chosen, new Date());
  if (next === null) return json({ error: "account_not_found" }, 404);
  return json({ ok: true, folders: chosen, revision: next, changed: true });
}

/**
 * GET .../admin-consent: the owner's browser goes to the provider's admin
 * consent page (303), or a caller that asks for JSON gets its address, so the
 * panel can step up first and then navigate.
 */
async function adminConsentStart(req: Request, provider: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET") return null;
  if (!PROVIDER_RE.test(provider)) return json({ error: "unknown_provider" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const session = deps.adminSessionId(req);
  if (!session) return json({ error: "state_session" }, 403);
  const redirectUri = callbackUri(deps.publicUrl, provider);
  if (redirectUri === null) return json({ error: "redirect_uri", reason: "MEMRAIN_PUBLIC_URL is required to approve a provider" }, 400);
  try {
    const started = await startAdminConsent(connectDeps(deps), { provider, adminSessionId: session, redirectUri });
    if ((req.headers.get("accept") ?? "").includes("application/json")) return json({ consent_url: started.consentUrl, expires_at: started.expiresAt });
    return redirect(started.consentUrl);
  } catch (e) {
    if (e instanceof ConnectError) return json({ error: e.code }, e.code === "connectors_disabled" ? 403 : 400);
    throw e;
  }
}

async function adminConsentComplete(req: Request, provider: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "POST") return null;
  const session = deps.adminSessionId(req);
  if (!session) return redirect(`${DONE_PATH}?connector_error=state_session${DONE_HASH}`);
  const body = await readBody(req);
  if (!body) return redirect(`${DONE_PATH}?connector_error=state_invalid${DONE_HASH}`);
  try {
    await completeAdminConsent(connectDeps(deps), {
      provider, state: body.state, adminConsent: body.admin_consent, tenant: body.tenant, error: body.error, adminSessionId: session,
    });
    return redirect(`${DONE_PATH}?connector=admin_consent${DONE_HASH}`);
  } catch (e) {
    if (e instanceof ConnectError) return redirect(`${DONE_PATH}?connector_error=${e.code}${DONE_HASH}`);
    console.error("[admin-connectors] admin consent failed:", e instanceof Error ? e.name : "error");
    return redirect(`${DONE_PATH}?connector_error=internal${DONE_HASH}`);
  }
}

async function complete(req: Request, provider: string, deps: AdminConnectorDeps): Promise<Response> {
  const session = deps.adminSessionId(req);
  if (!session) return redirect(`${DONE_PATH}?connector_error=state_session${DONE_HASH}`);
  const body = await readBody(req);
  if (!body) return redirect(`${DONE_PATH}?connector_error=state_invalid${DONE_HASH}`);
  try {
    const done = await completeConnect(connectDeps(deps), {
      provider, state: body.state, code: body.code, error: body.error, errorDescription: body.error_description, session: { kind: "admin", id: session },
    });
    deps.siteCache?.forget(done.account.id);
    // An account the provider named by no address is labelled by its sign-in name or id: say so.
    return redirect(`${DONE_PATH}?connector=${done.reconnected ? "reconnected" : "connected"}${done.noAddress ? "&connector_note=no_address" : ""}${DONE_HASH}`);
  } catch (e) {
    if (e instanceof ConnectError) return redirect(`${DONE_PATH}?connector_error=${e.code}${DONE_HASH}`);
    if (e instanceof VaultError) return redirect(`${DONE_PATH}?connector_error=vault${DONE_HASH}`);
    console.error("[admin-connectors] complete failed:", e instanceof Error ? e.name : "error");
    return redirect(`${DONE_PATH}?connector_error=internal${DONE_HASH}`);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function param(url: URL, name: string): string {
  const v = url.searchParams.get(name) ?? "";
  return v.length <= MAX_PARAM ? v : "";
}

const PROVIDER_NAMES: Readonly<Record<string, string>> = { google: "Google", microsoft: "Microsoft" };
const CODE_RE = /^[a-z_]{1,64}$/;
const LEADING_AADSTS_RE = /^AADSTS(\d{4,6}):/;

/**
 * A redirect that finishes no connect of ours, so it gets a page with nothing
 * to post: the return of an administrator's consent at Microsoft's
 * /adminconsent endpoint (`admin_consent=True`, a tenant id and no code;
 * learn.microsoft.com/entra/identity-platform/v2-admin-consent), or a visit
 * with neither a code nor a state. Only the error code and the AADSTS number
 * its description opens with are shown; the tenant and any other provider
 * text are not, since anyone can craft this URL.
 */
function landingPage(provider: string, url: URL): string {
  const name = PROVIDER_NAMES[provider] ?? provider;
  const error = param(url, "error");
  const code = CODE_RE.test(error) ? error : error === "" ? "" : "unknown";
  const aadsts = LEADING_AADSTS_RE.exec(param(url, "error_description").trim());
  const codes = [code, aadsts ? `AADSTS${aadsts[1]}` : ""].filter((c) => c !== "").join(", ");
  const adminConsent = url.searchParams.has("admin_consent");
  const [title, text] = error !== ""
    ? [
        "Consent not recorded",
        `${name} did not record the consent (${codes}). Nothing was connected. An administrator can try the consent link again; `
        + `the owner then connects from Memrain's Sources page. You can close this tab.`,
      ]
    : adminConsent
      ? [
          "Admin consent recorded",
          `Admin consent recorded at ${name}. The owner can now connect from Memrain's Sources page. You can close this tab.`,
        ]
      : [
          "Nothing to finish",
          `This page finishes a ${name} sign-in started from Memrain, and there is none to finish here. Start connecting from Memrain's Sources page.`,
        ];
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>`
    + `<p>${escapeHtml(text)}</p></body></html>`;
}

/**
 * The landing page of a provider redirect: a form that posts back
 * same-origin, or, for a redirect that finishes no connect (landingPage), a
 * page that says so. Any other state, known or not, posts to the admin's
 * /complete, which gives the real error.
 */
export async function handleConnectorCallbackPage(req: Request, url: URL, deps: { engine: Engine }): Promise<Response | null> {
  const m = /^\/admin\/connectors\/callback\/([^/]+)$/.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "GET") return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
  let provider: string;
  try {
    provider = decodeURIComponent(m[1]!);
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!PROVIDER_RE.test(provider)) return new Response("Not Found", { status: 404 });
  // The owner's organization-wide approval comes back with our state; one without a state of ours finishes nothing.
  const consent = param(url, "state") !== "" && await isAdminConsentState(deps.engine, param(url, "state"));
  const finishesNothing = !consent && (url.searchParams.has("admin_consent") || (param(url, "code") === "" && param(url, "state") === ""));
  const fields = (consent ? ["state", "admin_consent", "tenant", "error", "error_description"] as const : ["state", "code", "error", "error_description"] as const)
    .map((k) => [k, param(url, k)] as const)
    .filter(([, v]) => v !== "")
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
    .join("");
  const action = consent
    ? `/admin/api/connectors/${provider}/admin-consent/complete`
    : `/admin/api/connectors/${provider}/complete`;
  const [heading, prompt, button] = consent
    ? ["Finish approving", `Finish approving Memrain for your organization at ${escapeHtml(PROVIDER_NAMES[provider] ?? provider)}.`, "Finish approving"]
    : ["Finish connecting", `Finish connecting your ${escapeHtml(provider)} account to Memrain.`, "Finish connecting"];
  const html = finishesNothing
    ? landingPage(provider, url)
    : `<!doctype html><html><head><meta charset="utf-8"><title>${heading}</title></head><body>`
      + `<form method="post" action="${action}">${fields}`
      + `<p>${prompt}</p>`
      + `<button type="submit">${button}</button></form></body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Not no-referrer: under that policy browsers send `Origin: null` on the
      // form post, and the same-origin check on /complete refuses it.
      // strict-origin still keeps the code out of Referer (origin only).
      "referrer-policy": "strict-origin",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}
