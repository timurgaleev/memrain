/**
 * Admin routes for connector accounts: status, OAuth connect,
 * bring-your-own OAuth clients, saving a provider API key (Fireflies) or a
 * pasted bot token (Slack), sync on/off, disconnect, an account's daily caps,
 * its fact extraction and the first look at its contacts. What is done to one
 * account besides that is in files of its own, routed from here once the
 * account is checked:
 *
 *   connector-pickers.ts          calendars, Slack channels and conversations, SharePoint sites, repositories
 *   connector-drive-pickers.ts    Google shared drives and the Drive folders left out
 *   connector-mail-settings.ts    bulk mail
 *   connector-history.ts          how far back a mailbox, a calendar or a chat goes
 *   connector-account-actions.ts  held items, held deletions, preview and delete everything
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
import { credentialMeta, credentialMetas, getAccount, listAccountsPage, setAccountConfig, type ConnectorAccount, type CredentialMeta } from "../core/connectors/accounts.ts";
import { confirmRefusal, isContactsAccount, PLAN_HASH_RE, previewContacts, type ContactsPreview } from "../core/connectors/contacts-preview.ts";
import { PRIVATE_CHAT_SERVICES } from "../core/connectors/private-chats.ts";
import { CONTACTS_CONFIRMED } from "../core/connectors/google/contacts.ts";
import { MAIL_SERVICES, mailTiersSetting } from "../core/connectors/mail-tiers.ts";
import { writeMemberAudit } from "../core/members.ts";
import { ApiKeyConnectError, connectApiKey } from "../core/connectors/api-key-connect.ts";
import { countAccountsNeedingOwner, listAccountsNeedingOwner, listAccountStatus, type AccountStatus } from "../core/connectors/account-status.ts";
import { historySetting } from "../core/connectors/history.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { heldByMember } from "../core/member-sources.ts";
import { readAccessState } from "../core/collection-holders.ts";
import { CollectionError, listCollections, type ConnectPlacement } from "../core/collections.ts";
import { collectionErrorResponse } from "./admin-unread-sources.ts";
import {
  ACCOUNT_NOT_FOUND,
  confirmDeletions,
  confirmsAccount,
  deleteAccountData,
  isDisconnected,
  keepDeletions,
  operationRefused,
  previewAccountData,
  retryHeld,
  type AccountActor,
} from "./connector-account-actions.ts";
import { confirmDriveScope, driveFolders, driveScope, saveDriveFolders, sharedDrivePicker } from "./connector-drive-pickers.ts";
import { historyCount, historyReport, saveHistory } from "./connector-history.ts";
import { mailTiers, noMail, saveMailTiers } from "./connector-mail-settings.ts";
import { calendarPicker, githubRepoPicker, sharedSiteListCache, sharepointSitePicker, SiteListCache, slackChannelPicker, type PickerDeps } from "./connector-pickers.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import { RepoListCache, sharedRepoListCache } from "../core/connectors/repo-list-cache.ts";
import { deleteOAuthClient, listOAuthClients, readSecretEndsOn, setOAuthClient, setSecretEndsOn } from "../core/connectors/oauth-clients.ts";
import { clearClientHold, listClientHolds, type ClientHold } from "../core/connectors/client-holds.ts";
import { heldCounts, listOpenNotices, type OpenNotice } from "../core/connectors/sync-store.ts";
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
import { connectorsStatus, connectorsSwitchOn, loadKek, VaultError, type Kek } from "../core/connectors/vault.ts";
import { completeAdminConsent, isAdminConsentState, readAdminConsent, startAdminConsent } from "../core/connectors/admin-consent.ts";
import { enableRefusal, estimateConnectorFacts, factsUnavailable, setConnectorFacts, validFactsCap } from "../core/connector-facts-settings.ts";
import { CONNECTOR_FACTS_MAX_CAP_USD, isFileSource } from "../core/cycle/connector-facts.ts";
import { factsExtractionEnabled } from "../core/facts-extract.ts";
import { brainDailyCapUsd } from "../core/budget.ts";

/** What these routes need besides what the actions on one account do. */
export interface AdminConnectorDeps extends PickerDeps {
  publicUrl?: string;
  /** The live admin session's id; the connect state is bound to it. */
  adminSessionId: (req: Request) => string | null;
  /** Whether the session holds a fresh passkey step-up; unwired, anything that can spend more is refused. */
  sessionFresh?: (req: Request) => Promise<boolean>;
}

export { RepoListCache, SiteListCache };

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

/** Services that read a person's private chats: the owner's go only into an owner-only source. */
function privateServices(services: Readonly<Record<string, ProviderService>>): { private_services?: string[] } {
  const ids = Object.keys(services).filter((id) => PRIVATE_CHAT_SERVICES.includes(id));
  return ids.length > 0 ? { private_services: ids } : {};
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
  providers: ProviderRegistry,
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
    ...historySetting(account, providers),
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
          ...privateServices(pr.services),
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
      accounts: accounts.map((a) => ({ ...describeAccount(a, notices, statuses.get(a.id), owners, creds.get(a.id), held.get(a.id), deps.providers), ...facts.get(a.id) })),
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

  const history = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/history(\/preview)?$/.exec(p);
  if (history) return historyAction(req, history[1]!, history[2] !== undefined, deps);

  const acct = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/(enable|disable|disconnect|preview|delete-data|retry-held|deletions\/confirm|deletions\/reject)$/.exec(p);
  if (acct) return accountAction(req, acct[1]!, acct[2]!, deps);

  const contacts = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/contacts(\/preview)?$/.exec(p);
  if (contacts) return contactsAction(req, contacts[1]!, contacts[2] !== undefined, deps);

  const picker = /^\/admin\/api\/connectors\/accounts\/([^/]+)\/(calendars|channels|sharepoint-sites|repos|shared-drives|drive-folders|drive-scope|drive-scope\/confirm)$/.exec(p);
  if (picker) return pickerAction(req, url, picker[1]!, picker[2]!, deps);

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

/** A mail account's bulk mail setting (connector-mail-settings.ts), for the owner: GET, POST …/mail-tiers. */
async function mailTiersAction(req: Request, id: string, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "POST") return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (req.method === "GET") return mailTiers(account);
  const refused = noMail(account);
  if (refused) return refused;
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  return saveMailTiers(account, deps, await readBody(req), await notMembers(req, id, "account_mail_tiers", deps));
}

/**
 * How far back an account goes (connector-history.ts), for the owner:
 * GET …/history, POST …/history/preview, POST …/history. Reading more needs a
 * fresh passkey. A member's account shows its state here; only the member changes it.
 */
async function historyAction(req: Request, id: string, look: boolean, deps: AdminConnectorDeps): Promise<Response | null> {
  if (req.method !== "POST" && (look || req.method !== "GET")) return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (req.method === "GET") return historyReport(account, deps);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  const body = await readBody(req);
  if (look) return historyCount(account, deps, body);
  return saveHistory(account, deps, body, await notMembers(req, id, "account_history", deps));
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
  // scope: operator-only the admin changes one named account
  await tx.query(`SELECT id FROM connector_accounts WHERE id = $1 FOR UPDATE`, [id]);
  return getAccount(tx, id);
}

/** The owner as the one who acts on an account; `action` names the audit row. */
async function owner(req: Request, id: string, action: string, deps: AdminConnectorDeps): Promise<AccountActor> {
  return {
    fresh: await stepUpFresh(req, deps),
    lock: (tx) => lockAccountRow(tx, id),
    audit: (tx, detail) => writeConnectorAudit(tx, { accountId: id, action, detail }),
  };
}

/** The owner changing what an account reads: not one that is a member's by the time it is locked (memberOwned). */
async function notMembers(req: Request, id: string, action: string, deps: AdminConnectorDeps): Promise<AccountActor> {
  return {
    ...await owner(req, id, action, deps),
    lock: async (tx) => {
      const account = await lockAccountRow(tx, id);
      return account === null || await memberOwned(tx, account) ? null : account;
    },
  };
}

/**
 * A member's account: one a member connected, or one in a source a member
 * holds. The admin does not change what it reads (services, calendars,
 * conversations, sites, drives, repositories, history), but may pause,
 * disconnect, cap it, settle what its sync holds and delete its data.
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

  try {
    switch (action) {
      case "enable":
      case "disable":
        return await engine.transaction(async (tx) => {
          const before = await lockAccountRow(tx, id);
          if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
          // A disconnected account has no credential to sync with; switching it on would read as on while nothing runs.
          if (action === "enable" && isDisconnected(before)) {
            return json({ error: "not_connected", message: "Reconnect the account before switching its sync on." }, 409);
          }
          await switchSync(tx, id, action === "enable");
          await writeConnectorAudit(tx, { accountId: id, action: "account_sync", detail: { from: before.enabled, to: action === "enable" } });
          return json({ ok: true, enabled: action === "enable" });
        });
      case "retry-held":
        return await retryHeld(account, deps, await owner(req, id, "account_retry_held", deps));
      case "deletions/confirm":
        return await confirmDeletions(account, deps, await readBody(req), await owner(req, id, "account_deletions_confirmed", deps));
      case "deletions/reject":
        return await keepDeletions(account, deps, await readBody(req), await owner(req, id, "account_deletions_kept", deps));
      case "preview":
        return await previewAccountData(account, deps);
      case "disconnect": {
        if (!confirmsAccount(await readBody(req), account)) return json({ error: "confirm_mismatch" }, 400);
        if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
        const r = await disconnectAccount(connectDeps(deps), id);
        deps.siteCache?.forget(id);
        deps.repoCache?.forget(id);
        // It is disconnected: a row that cannot be written must not read as a disconnect that failed.
        await writeConnectorAudit(engine, { accountId: id, action: "account_disconnect", detail: { provider: account.provider, revoked: r.revoked, credential_kept: r.credentialKept } })
          .catch((e: unknown) => console.error("[admin-connectors] disconnect audit failed:", e instanceof Error ? e.name : "error"));
        // A provider Memrain cannot revoke at keeps the consent (or the key); say where the owner withdraws it.
        const consentUrls = deps.providers.get(account.provider)?.consentUrls ?? deps.providers.getApiKey(account.provider)?.consentUrls;
        return json({ ok: true, revoked: r.revoked, credential_kept: r.credentialKept, ...(consentUrls ? { consent_urls: [...consentUrls] } : {}) });
      }
      case "delete-data":
        return await deleteAccountData(account, deps, await readBody(req), await owner(req, id, "account_delete_data", deps));
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof ConnectError) return json({ error: e.code }, e.code === "account_not_found" ? 404 : 409);
    if (e instanceof OperationError) return operationRefused(e);
    console.error(`[admin-connectors] ${action} failed:`, e instanceof Error ? e.name : "error");
    return json({ error: "internal error" }, 500);
  }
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

/** What each picker route takes, and the audit row its save writes; anything else is no route of ours. */
const PICKERS: Readonly<Record<string, { methods: readonly string[]; action: string }>> = {
  calendars: { methods: ["GET", "POST"], action: "account_calendars" },
  channels: { methods: ["GET", "POST"], action: "account_channels" },
  "sharepoint-sites": { methods: ["GET", "POST"], action: "account_sharepoint_sites" },
  repos: { methods: ["GET", "POST", "PUT"], action: "account_repos" },
  "shared-drives": { methods: ["GET", "POST"], action: "account_shared_drives" },
  "drive-folders": { methods: ["GET", "POST"], action: "account_drive_folders" },
  "drive-scope": { methods: ["GET"], action: "" }, // Saves nothing.
  "drive-scope/confirm": { methods: ["POST"], action: "account_scope_deletions_confirmed" },
};

/**
 * What an account reads, for the owner (connector-pickers.ts,
 * connector-drive-pickers.ts): GET lists, POST (or PUT, for repositories)
 * saves. A member's account is refused, listing included: what it could read
 * is not the owner's to see.
 */
async function pickerAction(req: Request, url: URL, id: string, picker: string, deps: AdminConnectorDeps): Promise<Response | null> {
  const { methods, action } = PICKERS[picker]!;
  if (!methods.includes(req.method)) return null;
  if (!UUID_RE.test(id)) return json({ error: "invalid account id" }, 400);
  if (!deps.status().enabled || deps.kek() === null) return disabled(deps);
  const engine = deps.storage.engine();
  const account = await getAccount(engine, id);
  if (!account) return json({ error: "account_not_found" }, 404);
  if (await memberOwned(engine, account)) return json(MEMBER_SOURCE, 409);
  const save = req.method === "GET" ? null : { body: await readBody(req), by: await notMembers(req, id, action, deps) };
  switch (picker) {
    case "calendars":
      return calendarPicker(account, deps, save);
    case "channels":
      return slackChannelPicker(account, deps, save);
    case "sharepoint-sites":
      return sharepointSitePicker(account, deps, save);
    case "repos":
      return githubRepoPicker(account, deps, save);
    case "shared-drives":
      return sharedDrivePicker(account, deps, save);
    case "drive-folders":
      return save === null
        ? driveFolders(account, deps, url.searchParams.get("parent") ?? "root")
        : saveDriveFolders(account, deps, save.body, save.by);
    case "drive-scope":
      return driveScope(account, deps);
    case "drive-scope/confirm":
      return confirmDriveScope(account, deps, save!.body, save!.by);
    default:
      return null;
  }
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
