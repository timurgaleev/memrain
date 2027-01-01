/**
 * The connector runtime: the sync engine wired to the rest of the connector
 * stack. Accounts and their credentials come from the vault (accounts.ts), the
 * OAuth client and token endpoint from the provider registry (an API-key
 * provider sends its sealed key instead, paced by one limiter per account), a
 * refused refresh or key parks the account through `markNeedsReconnect`, and a provider-side
 * deletion is handed to the connector-data hard delete (retention.ts), one
 * item per transaction with a text-free receipt.
 *
 * Serve registers it only with MEMRAIN_CONNECTORS_ENABLED on and a usable
 * connector key; otherwise the `connector_sync` kind stays unregistered and
 * nothing is synced, queued or decrypted.
 */
import { createHash } from "node:crypto";
import type { Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import type { EmbedFn } from "../indexer.ts";
import {
  getAccount,
  listAccounts,
  markAccountSynced,
  markNeedsReconnect,
  readCredential,
  renewCredential,
  setAccountConfig,
  type ConnectorAccount,
} from "./accounts.ts";
import { recordAccountRun } from "./account-status.ts";
import { ConnectorClient, connectorRequestTimeoutMs, type FetchFn, type TokenSource } from "./client.ts";
import { enrichConnectorPage } from "./enrich-deterministic.ts";
import { onContactDeleted, resettleContactIdentities, settleContactIdentity } from "./contacts.ts";
import { recordLoopThread } from "../loops/store.ts";
import { limiterFor } from "./limiter.ts";
import { accountRef, OAUTH_CLIENT_ID, ownAddresses, PASTED_TOKEN, PROVIDER_USER_ID, refScope, type ConnectorDataKind } from "./model.ts";
import { clearClientHold, clientHeld, recordClientRejection } from "./client-holds.ts";
import { renewalApp, resolveClient } from "./oauth-connect.ts";
import { builtinProviders, oauthEndpoints, type ConnectorProvider, type ProviderRegistry } from "./providers.ts";
import { accountKeepDays, softDeleteUpstreamPage, sweepRetention } from "./retention.ts";
import { openNotice, resolveNotice, RunEnded } from "./sync-store.ts";
import { queueRenewedUnderOldApp } from "./revocations.ts";
import { accountScope, type SyncAccount, type SyncDeps } from "./sync-engine.ts";
import { registerConnectorSync, type ConnectorSyncRuntime } from "./sync-job.ts";
import { createTokenProvider, tokenEndpointRefresh, type CredentialStore, type RefreshFn } from "./token-provider.ts";
import { OAuthClientRejectedError, ProviderCannotSyncError, ReauthRequiredError } from "./types.ts";
import { connectorsStatus, loadKek, type Kek } from "./vault.ts";

/** The services of a contacts account (google/contacts.ts, microsoft/contacts.ts). */
const CONTACT_SERVICES: ReadonlySet<string> = new Set(["contacts", "outlook_contacts"]);

const MAX_REASON = 200;
/** Every kind swept for age (contacts stay until deleted upstream); a sweep finds nothing for kinds the account never wrote. */
const RETENTION_KINDS: readonly ConnectorDataKind[] = ["mail", "calendar", "chat", "meeting", "file"];
const DEFAULT_REASON = "the provider will not renew the credential; reconnect the account";
/** Longest a run of a self-metered key waits for the provider; past it the run ends and the next one goes on. */
const KEY_HOLD_WAIT_MS = 60_000;

export interface ConnectorRuntimeOptions {
  kek: Kek;
  providers: ProviderRegistry;
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  embedFn?: EmbedFn;
  now?: () => number;
  /** How API-key clients wait between requests; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  maxPartBytes?: number;
}

export { syncItemFromPage } from "./sync-item.ts";

/** An account of an OAuth provider that syncs with a token its owner pasted: no app renews or vouches for it. */
function usesPastedToken(providers: ProviderRegistry, account: SyncAccount): boolean {
  return account.config?.[PASTED_TOKEN] === true && providers.get(account.provider)?.pastedToken !== undefined;
}

/**
 * Sources whose people pages a connector page may link: its own and the
 * default brain. A member's connector source links only its own: a link to
 * the owner's people page would tell the member which people the owner keeps.
 */
async function peopleSources(engine: Engine, sourceId: string): Promise<string[]> {
  // scope: operator-only whether the account's source is a member's own
  const held = await engine.query(`SELECT 1 FROM member_sources WHERE source_id = $1`, [sourceId]);
  return held.rows.length > 0 ? [sourceId] : [...new Set([sourceId, "default"])];
}

export function toSyncAccount(a: ConnectorAccount): SyncAccount {
  return {
    id: a.id,
    sourceId: a.source_id,
    provider: a.provider,
    enabled: a.enabled,
    status: a.status,
    itemCapDaily: a.item_cap_daily,
    spendCapUsdDaily: a.spend_cap_usd_daily,
    accountLabel: a.account_label,
    services: a.services,
    config: a.config,
    memberId: a.member_id,
    scope: accountScope(a),
  };
}

/**
 * The token provider's view of a vault credential. With `issuedBy`, a renewal
 * is stored only while the account is still pinned to that OAuth client: a
 * reconnect through another app while the renewal was in flight wins.
 */
export function vaultCredentialStore(engine: Engine, kek: Kek, issuedBy?: string): CredentialStore {
  return {
    async read(accountId) {
      const c = await readCredential(engine, kek, accountId);
      if (c === null) return null;
      return {
        accessToken: c.tokens.access_token,
        refreshToken: c.tokens.refresh_token ?? null,
        expiresAt: c.expiresAt === null ? null : new Date(c.expiresAt),
        grant: c.grant,
      };
    },
    async write(accountId, credential) {
      const account = await getAccount(engine, accountId);
      const stored = account !== null && await renewCredential(engine, kek, account, {
        access_token: credential.accessToken,
        ...(credential.refreshToken ? { refresh_token: credential.refreshToken } : {}),
      }, {
        expiresAt: credential.expiresAt, ...(issuedBy === undefined ? {} : { issuedBy }),
        ...(credential.grant === undefined ? {} : { grant: credential.grant }),
      });
      // Not a reconnect case: the owner or operator stopped the account while
      // the token was being renewed, and the run ends without storing it.
      if (!stored) {
        const tokens = { access_token: credential.accessToken, ...(credential.refreshToken ? { refresh_token: credential.refreshToken } : {}) };
        // A reconnect through another app pinned the account meanwhile: the old app's grant is being ended, and so is
        // what this renewal added to it.
        if (issuedBy !== undefined && await queueRenewedUnderOldApp(engine, kek, accountId, tokens, issuedBy)) {
          throw new Error("the account was reconnected through another OAuth app while its token was renewed; the renewed token was queued to be revoked");
        }
        throw new Error("the account was disconnected, paused or reconnected while its token was renewed; the new token was not stored");
      }
    },
  };
}

/**
 * A sealed API key as a token source. Nothing renews a key, so a refusal ends
 * in a reconnect: the owner saves a working key again.
 */
export function apiKeySource(credential: { tokens: { access_token: string } } | null, secret: (value: string) => void): TokenSource {
  // A missing credential is the operator's to look at, not a reconnect.
  if (credential === null) throw new Error("the account has no stored API key");
  const key = credential.tokens.access_token;
  secret(key);
  return {
    token: async () => key,
    refresh: async () => {
      throw new ReauthRequiredError("the provider refused the API key; save a working key to reconnect");
    },
  };
}

/**
 * The API origin and pacing of an account's services: a service that names
 * its own origin (Gmail) wins over the provider's. One client talks to one
 * origin, so an account whose services answer on different origins cannot sync.
 */
function serviceApi(provider: ConnectorProvider, account: SyncAccount, fallback: string): { origin: string; minSpacingMs?: number } {
  const declared = (account.services ?? []).map((s) => provider.services[s]).filter((s) => s !== undefined);
  const origins = [...new Set(declared.map((s) => s.apiOrigin ?? fallback))];
  if (origins.length > 1) throw new Error(`connector account ${account.id} mixes services on different API origins`);
  const spacing = declared.map((s) => s.minSpacingMs).filter((n): n is number => n !== undefined);
  return { origin: origins[0] ?? fallback, ...(spacing.length > 0 ? { minSpacingMs: Math.max(...spacing) } : {}) };
}

export interface OAuthTokenSourceOptions {
  engine: Engine;
  kek: Kek;
  providers: ProviderRegistry;
  provider: string;
  accountId: string;
  fetch: FetchFn;
  env: NodeJS.ProcessEnv;
  /** Hands each live token to the run's secret scanner. */
  secret: (value: string) => void;
  now?: () => number;
}

/**
 * An OAuth account's token, renewed at the provider's token endpoint for the
 * account's OAuth client (and that client's tenant, for a provider whose
 * endpoints name one), with the vault as its store. A renewal the provider
 * refuses because of the app itself holds the provider's syncs
 * (client-holds.ts); one that succeeds ends any such hold.
 */
export async function oauthTokenSource(opts: OAuthTokenSourceOptions): Promise<TokenSource> {
  const provider = opts.providers.get(opts.provider);
  if (!provider) throw new ProviderCannotSyncError(opts.provider);
  const client = await resolveClient({ engine: opts.engine, kek: opts.kek, providers: opts.providers, fetch: opts.fetch, env: opts.env }, opts.kek, provider.id);
  const token = new URL(oauthEndpoints(provider, client.tenant).tokenUrl);
  const endpoint = tokenEndpointRefresh({
    origin: token.origin, path: `${token.pathname}${token.search}`, clientId: client.clientId, clientSecret: client.clientSecret, fetch: opts.fetch,
  });
  const now = opts.now ?? Date.now;
  const refresh: RefreshFn = async (refreshToken) => {
    // A refresh token renews only with the app that issued it: under another app the provider would refuse it,
    // and that refusal would hold every account of the provider (client-holds.ts), the ones the new app issued too.
    const pinned = (await getAccount(opts.engine, opts.accountId))?.config[OAUTH_CLIENT_ID];
    if (pinned !== undefined && pinned !== client.clientId) {
      throw new ReauthRequiredError("the account was connected through another OAuth app; reconnect it to renew with the current one");
    }
    let renewed: Awaited<ReturnType<RefreshFn>>;
    try {
      renewed = await endpoint(refreshToken);
    } catch (e) {
      if (e instanceof OAuthClientRejectedError) {
        await recordClientRejection(opts.engine, { provider: provider.id, clientId: client.clientId, error: e, now: new Date(now()) });
      }
      throw e;
    }
    await clearClientHold(opts.engine, provider.id);
    // An account connected before the pin renewed with this app, so this app issued its grant; a reconnect's pin wins.
    if (pinned === undefined) await pinIssuingClient(opts.engine, opts.accountId, client.clientId);
    // Before the renewed tokens are stored: a renewal whose user is not confirmed is never used.
    if (provider.learnsUserIdOnRenewal === true) await learnUserId(opts.engine, provider, opts.accountId, renewed.accessToken, opts.fetch);
    // An account connected before its tenant was recorded gets it from its next renewal.
    const learned = provider.sync?.refreshedConfig?.({ idToken: renewed.idToken ?? null }) ?? null;
    if (learned !== null) {
      const account = await getAccount(opts.engine, opts.accountId);
      if (account !== null && Object.keys(learned).some((k) => account.config[k] === undefined)) {
        await setAccountConfig(opts.engine, opts.accountId, Object.fromEntries(Object.entries(learned).filter(([k]) => account.config[k] === undefined)));
      }
    }
    return renewed;
  };
  return createTokenProvider({
    engine: opts.engine,
    accountId: opts.accountId,
    store: vaultCredentialStore(opts.engine, opts.kek, client.clientId),
    refresh,
    onSecret: opts.secret,
    ...(opts.now ? { now: opts.now } : {}),
  });
}

/**
 * Record the provider's user id of an account connected before ids were
 * recorded, from the access token a renewal just returned, before that
 * renewal is stored. Only while the address the provider names is still the
 * account's label. Another address (a renamed account, or another user behind
 * the grant) stores nothing, opens the account's `identity_changed` notice and
 * holds the account for the owner. A lookup that fails (the provider
 * unreachable, an answer that names nobody) stores nothing either: the
 * renewal fails and the next run tries again, so an account never syncs on a
 * renewal whose user was not confirmed.
 */
async function learnUserId(engine: Engine, provider: ConnectorProvider, accountId: string, accessToken: string, fetch: FetchFn): Promise<void> {
  const account = await getAccount(engine, accountId);
  if (account === null || account.config[PROVIDER_USER_ID] !== undefined) return;
  let who: Awaited<ReturnType<ConnectorProvider["identify"]>>;
  try {
    who = await provider.identify({ fetch, accessToken, tokenResponse: {}, services: account.services });
  } catch {
    throw new Error(`could not confirm which ${provider.id} user this account is; the renewal was not stored and the next run tries again`);
  }
  if (typeof who === "string" || who.userId === undefined) {
    throw new Error(`${provider.id} named no user id for this account; the renewal was not stored and the next run tries again`);
  }
  if (who.label.trim().toLowerCase() !== account.account_label.trim().toLowerCase()) {
    await openNotice(engine, accountId, "identity_changed",
      `${provider.id} names this account by another address now, so it stopped syncing; disconnect it and connect it again under that address`);
    throw new ReauthRequiredError(`${provider.id} names this account by another address now; disconnect it and connect it again under that address`);
  }
  // scope: operator-only the sync worker records the identity of the account it is running
  await engine.query(
    `UPDATE connector_accounts SET config = config || jsonb_build_object($2::text, $3::text), updated_at = NOW()
      WHERE id = $1 AND NOT (config ? $2)`,
    [accountId, PROVIDER_USER_ID, who.userId],
  );
  await resolveNotice(engine, accountId, "identity_changed");
}

/** Pin an account to the OAuth client that renewed it, unless something pinned it first. */
async function pinIssuingClient(engine: Engine, accountId: string, clientId: string): Promise<void> {
  // scope: operator-only the sync worker pins the account it is running
  await engine.query(
    `UPDATE connector_accounts SET config = config || jsonb_build_object($2::text, $3::text), updated_at = NOW()
      WHERE id = $1 AND NOT (config ? $2)`,
    [accountId, OAUTH_CLIENT_ID, clientId],
  );
}

export function connectorRuntime(storage: Storage, opts: ConnectorRuntimeOptions): ConnectorSyncRuntime {
  const engine = storage.engine();
  const env = opts.env ?? process.env;
  const fetchFn: FetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const timeoutMs = connectorRequestTimeoutMs(env);

  /** How one account reads its provider: an OAuth token that renews, or a sealed API key. */
  const providerWiring = (account: SyncAccount): Pick<SyncDeps, "adapter" | "tokenSource" | "client"> => {
    const keyed = opts.providers.getApiKey(account.provider);
    if (keyed) {
      // The provider meters the key: one key pasted into two sources shares one budget. The limiter is named by a
      // digest of the key, read when the run opens the credential, which comes before its client.
      let keyRef = `account:${account.id}`;
      let storedEnd: number | null = null;
      const budget = keyed.sync.keyBudget;
      const keyFetch: FetchFn = async (url, init) => {
        const res = await fetchFn(url, init);
        const ends = keyed.sync.keyEndsAt?.(res.headers) ?? null;
        if (ends !== null && ends.getTime() !== storedEnd) {
          // Only over the date this run read: a key pasted meanwhile brought its own. A failed write is tried on the next answer.
          await engine.query(
            // scope: operator-only the sync worker dates the credential of the account it is running
            `UPDATE connector_credentials SET expires_at = $2::text::timestamptz
              WHERE account_id = $1 AND expires_at IS NOT DISTINCT FROM $3::text::timestamptz`,
            [account.id, ends.toISOString(), storedEnd === null ? null : new Date(storedEnd).toISOString()],
          ).then(() => { storedEnd = ends.getTime(); }, () => {});
        }
        return res;
      };
      return {
        adapter: keyed.sync.adapter(account, { engine, now, env }),
        tokenSource: async (_account, secret) => {
          const credential = await readCredential(engine, opts.kek, account.id);
          storedEnd = credential?.expiresAt ? Date.parse(credential.expiresAt) : null;
          if (credential !== null) keyRef = createHash("sha256").update(`memrain:limiter\0${credential.tokens.access_token}`).digest("hex").slice(0, 32);
          return apiKeySource(credential, secret);
        },
        client: (_a, tokenSource) => {
          const limiter = limiterFor(`${keyed.id}:key:${keyRef}`, {
            ...keyed.sync.limits, ...(budget ? { maxHoldWaitMs: KEY_HOLD_WAIT_MS } : {}), now, ...(opts.sleep ? { sleep: opts.sleep } : {}),
          });
          return new ConnectorClient({
            origin: keyed.sync.apiOrigin, tokenSource, fetch: keyFetch, now, timeoutMs, ...(opts.sleep ? { sleep: opts.sleep } : {}),
            ...(keyed.sync.headers ? { headers: { ...keyed.sync.headers } } : {}),
            // A key the provider meters itself: a wait it asks of one run holds every run of the key, which the
            // limiter's own spacing already paces, and each run gets its share of the key's hour.
            ...(budget ? { sharedLimiter: limiter, minSpacingMs: 0, requestAllowance: budget.requestsPerRun, maxWaitMs: KEY_HOLD_WAIT_MS } : { limiter }),
          });
        },
      };
    }
    const provider = opts.providers.get(account.provider);
    const sync = provider?.sync;
    if (!provider || !sync) throw new ProviderCannotSyncError(account.provider);
    return {
      adapter: sync.adapter(account, { env, engine, ...(opts.now ? { now: opts.now } : {}) }),
      tokenSource: usesPastedToken(opts.providers, account)
        ? async (_account, secret) => apiKeySource(await readCredential(engine, opts.kek, account.id), secret)
        : async (_account, secret) => oauthTokenSource({
          engine, kek: opts.kek, providers: opts.providers, provider: provider.id, accountId: account.id, fetch: fetchFn, env, secret,
          ...(opts.now ? { now: opts.now } : {}),
        }),
      client: (_a, tokenSource) => {
        const { origin, minSpacingMs } = serviceApi(provider, account, sync.apiOrigin);
        const limiter = minSpacingMs === undefined
          ? undefined
          : limiterFor(`${provider.id}:${origin}:${account.id}`, { minSpacingMs, now, ...(opts.sleep ? { sleep: opts.sleep } : {}) });
        // One budget per organization in this process: one app container serves a brain.
        const budget = sync.sharedBudget?.(account, env) ?? null;
        const sharedLimiter = budget === null
          ? undefined
          : limiterFor(budget.key, { minSpacingMs: budget.minSpacingMs, now, ...(opts.sleep ? { sleep: opts.sleep } : {}) });
        return new ConnectorClient({
          origin, tokenSource, fetch: fetchFn, timeoutMs, ...(limiter ? { limiter } : {}), ...(sharedLimiter ? { sharedLimiter } : {}),
          ...(budget === null ? {} : { requestAllowance: budget.requestsPerRun }),
          ...(opts.sleep ? { sleep: opts.sleep } : {}),
        });
      },
    };
  };

  return {
    env,
    loadAccount: async (id) => {
      const a = await getAccount(engine, id);
      return a === null ? null : toSyncAccount(a);
    },
    runnableAccounts: async (sourceId) =>
      (await listAccounts(engine, { sourceId })).filter(a => a.enabled && a.status === "active").map(toSyncAccount),
    depsFor: (account): SyncDeps => {
      const wiring = providerWiring(account);
      if (!account.accountLabel) throw new Error(`connector account ${account.id} has no label`);
      const scope = { sourceId: account.sourceId, accountRef: accountRef(account.accountLabel, account.provider, refScope(account.config)) };
      return {
        ...wiring,
        accounts: {
          markNeedsReconnect: async (id, reason, tx) => {
            // eslint-disable-next-line no-control-regex
            const why = reason.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, MAX_REASON) || DEFAULT_REASON;
            await markNeedsReconnect(tx, id, why);
          },
          recordRun: async (id, result, tx = engine) => {
            if (result.status === "success" || result.status === "nothing_new") await markAccountSynced(tx, id);
            await recordAccountRun(tx, id, result, new Date(now()));
          },
          // An API key, or a pasted token, has no app to refuse.
          ...(opts.providers.get(account.provider) && !usesPastedToken(opts.providers, account)
            ? { clientHeld: async (a: SyncAccount) => clientHeld(engine, a.provider, (await renewalApp({ engine, env }, a.provider))?.clientId ?? null, new Date(now())) }
            : {}),
        },
        onUpstreamDelete: async (st, item, fence) => {
          if (item.pageSlug === null) return;
          // A page that is already gone, or was never this account's, is left alone: nothing to delete.
          const slug = item.pageSlug;
          await softDeleteUpstreamPage(st, scope, { slug, externalId: item.externalId, ...(item.copied ? { copied: item.copied } : {}) }, async (tx) => {
            // A contact's identity link and waiting review go with its page, or stay with it.
            await onContactDeleted(tx, account.sourceId, slug);
            await fence(tx);
          });
        },
        sweepRetention: async (st, fence) => {
          // The account's own keep time wins, as it does in the adapters: what it loaded must not be deleted by the shorter default.
          const accountDays = Object.fromEntries(RETENTION_KINDS.map((k) => [k, accountKeepDays(k, account.config)]));
          const swept = await sweepRetention(st, scope, { accountId: account.id, kinds: RETENTION_KINDS, accountDays, env, fence, ...(opts.now ? { now: opts.now } : {}) });
          // Contacts are never swept for age; their identity links are checked again instead.
          if (!swept.stopped && (account.services ?? []).some((s) => CONTACT_SERVICES.has(s))) {
            await resettleContactIdentities(engine, account.sourceId, fence).catch((e: unknown) => {
              if (!(e instanceof RunEnded)) throw e;
            });
          }
          return swept.deleted.length;
        },
        onItemWritten: async (st, item) => {
          // A contact links to a person page by exact email or phone only, never by its participants.
          if (item.enrich.kind === "contact") {
            await settleContactIdentity(st.engine(), { slug: item.slug, sourceId: account.sourceId, truth: item.truth ?? {} });
            return;
          }
          await enrichConnectorPage(st, {
            page: { slug: item.slug, title: item.title, externalId: item.externalId, truth: item.truth ?? {}, ...item.enrich },
            sourceId: account.sourceId,
            ownAddresses: item.enrich.ownAddresses ?? ownAddresses(account.accountLabel!, account.config),
            peopleSourceIds: await peopleSources(engine, account.sourceId),
          });
          // The page's reply state, for the loops_sweep daemon; free, no model.
          if (item.enrich.loop) await recordLoopThread(st.engine(), { sourceId: account.sourceId, slug: item.slug, signals: item.enrich.loop });
        },
        env,
        ...(opts.embedFn ? { embedFn: opts.embedFn } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.maxPartBytes ? { maxPartBytes: opts.maxPartBytes } : {}),
      };
    },
  };
}

/**
 * Register `connector_sync` in this process when connectors are on and the
 * key loads. Returns whether it did; serve logs the answer.
 */
export function registerConnectorRuntimeIfEnabled(
  storage: Storage,
  env: NodeJS.ProcessEnv = process.env,
  providers: ProviderRegistry = builtinProviders(),
): boolean {
  if (!connectorsStatus(env).enabled) return false;
  const load = loadKek(env);
  if (load.kek === null) return false;
  registerConnectorSync(storage, connectorRuntime(storage, { kek: load.kek, providers, env }));
  return true;
}
