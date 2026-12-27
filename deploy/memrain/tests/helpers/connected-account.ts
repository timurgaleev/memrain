/** A connected account for tests of what it reads: its source, tokens and services stored directly, synced by the real engine, changed through the owner's admin routes. */
import { randomBytes } from "node:crypto";
import { collect } from "./collections.ts";
import { deterministicEmbed } from "../det-embed.ts";
import { registerSource } from "../../src/core/sources.ts";
import { createAccount, getAccount, setAccountEnabled, storeCredential, type ConnectorAccount, type TokenSet } from "../../src/core/connectors/accounts.ts";
import type { FetchFn } from "../../src/core/connectors/client.ts";
import { _resetLimitersForTesting } from "../../src/core/connectors/limiter.ts";
import { builtinProviders } from "../../src/core/connectors/providers.ts";
import { connectorRuntime } from "../../src/core/connectors/runtime.ts";
import { runConnectorSync } from "../../src/core/connectors/sync-engine.ts";
import { kekFromBytes } from "../../src/core/connectors/vault.ts";
import type { Storage } from "../../src/core/storage.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../../src/http/admin-connectors.ts";

type Json = Record<string, unknown>;
const kek = kekFromBytes(randomBytes(32));
const ORIGIN = "https://brain.example.test";
export const TEST_OWNER = "owner@example.test";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};

export interface TestService {
  provider: string;
  services: string[];
  source: { id: string; kind: string; pathPrefix: string };
  scopes: string[];
  secret: TokenSet;
  config: Json;
  fetch: () => FetchFn;
  /** The request `hook.before` runs ahead of. */
  readsB?: (url: URL, init: RequestInit) => boolean;
  /** Which items `items()` answers with; all when absent. */
  itemsB?: (externalId: string) => boolean;
}

/**
 * An account with its source, credential and services, connected without the
 * OAuth round trip, that a test syncs with the real engine and changes through
 * the owner's admin routes. `svc.fetch` answers for the provider; `hook.before`
 * runs once, before the first request `svc.readsB` picks out is answered.
 */
export async function connectedAccount(storage: Storage, svc: TestService) {
  const e = storage.engine();
  await registerSource(e, svc.source as Parameters<typeof registerSource>[1]);
  await collect(e, "personal", ["src"]);
  const account = await createAccount(e, {
    sourceId: "src", provider: svc.provider, services: svc.services, principalRef: "admin:operator", accountLabel: svc.provider === "github" ? "owner-gh" : TEST_OWNER, config: svc.config,
  });
  await storeCredential(e, kek, account, svc.secret, { scopes: svc.scopes, expiresAt: null });
  await setAccountEnabled(e, account.id, true);
  const world = svc.fetch();
  const hook: { before: (() => Promise<void>) | null } = { before: null };
  const requests: string[] = [];
  const fetch: FetchFn = async (raw, init) => {
    const url = new URL(raw);
    requests.push(url.pathname);
    if (hook.before !== null && svc.readsB?.(url, init)) {
      const run = hook.before;
      hook.before = null;
      await run();
    }
    return world(raw, init);
  };
  const providers = builtinProviders();
  const deps: AdminConnectorDeps = {
    storage, publicUrl: ORIGIN, adminSessionId: () => "sess-1", status: () => ({ enabled: true, kekId: kek.id, reason: null }), kek: () => kek, providers, fetch, env: ENV,
  };
  const call = async (route: string, init: RequestInit): Promise<{ status: number; body: Json }> => {
    const url = `${ORIGIN}/admin/api/connectors/accounts/${account.id}/${route}`;
    const res = (await handleAdminConnectors(new Request(url, init), new URL(url), deps))!;
    return { status: res.status, body: await res.json() as Json };
  };
  const post = (route: string, body: Json) => {
    _resetLimitersForTesting();
    return call(route, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
  };
  const get = (route: string) => call(route, {});
  const sync = async (now = Date.now()) => {
    _resetLimitersForTesting();
    const rt = connectorRuntime(storage, { kek, providers, fetch, env: ENV, now: () => now, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t) });
    const loaded = (await rt.loadAccount(account.id))!;
    return runConnectorSync(storage, loaded, rt.depsFor(loaded));
  };
  /** The items `svc.itemsB` picks out: whether each reads as there, and whether its page is live. */
  const items = async () => (await e.query<{ external_id: string; there: boolean; page: boolean; last_error: string | null; slug: string }>(
    `SELECT ci.external_id, ci.deleted_upstream_at IS NULL AS there, p.slug IS NOT NULL AND p.deleted_at IS NULL AS page, ci.last_error, ci.page_slug AS slug
       FROM connector_items ci LEFT JOIN pages p ON p.slug = ci.page_slug WHERE ci.account_id = $1 ORDER BY ci.external_id`, [account.id])).rows.filter((r) => svc.itemsB?.(r.external_id) ?? true);
  const live = async () => (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = 'src' AND deleted_at IS NULL ORDER BY slug`)).rows.map((r) => r.slug);
  const row = async (): Promise<ConnectorAccount> => (await getAccount(e, account.id))!;
  return { e, id: account.id, post, get, sync, items, live, row, hook, requests };
}
