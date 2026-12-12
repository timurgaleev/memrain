/**
 * The Microsoft shared request budget is keyed by the account's real tenant:
 * the `tid` of the id_token Microsoft returns at connect, stored on the
 * account, and filled in on a later token refresh for an account connected
 * before. Two domains of one organization share one budget; personal accounts
 * (the consumer tenant) each keep their own.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { CONSUMER_TENANT_ID, graphTenantKey, microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { connectorRuntime, toSyncAccount } from "../src/core/connectors/runtime.ts";
import { PROVIDER_TENANT_ID } from "../src/core/connectors/model.ts";
import type { SyncAccount } from "../src/core/connectors/sync-engine.ts";

setDefaultTimeout(60_000);

const TID = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
const ENV = { MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "ms-client-id", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "ms-client-secret-value" };
const kek = kekFromBytes(randomBytes(32));
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** An id_token as Microsoft shapes it; nothing here checks its signature, the token endpoint's TLS answer is the trust. */
const idToken = (tid: string) => `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ tid, oid: "u1", ver: "2.0" })}.sig`;

const acct = (id: string, label: string, config: Record<string, unknown> = {}): SyncAccount => ({
  id, sourceId: "s", provider: "microsoft", enabled: true, status: "active", itemCapDaily: 1, spendCapUsdDaily: 1, accountLabel: label, services: ["teams_chat"], config,
});

describe("the Microsoft tenant a budget is keyed by", () => {
  // Value: protects=the tenant id comes from the id_token Microsoft returns with the grant; fails_when=identify drops
  // it, or takes a malformed claim as a tenant.
  it("reads the tenant id from the id_token at connect", async () => {
    const fetch: FetchFn = async () => Response.json({ id: "u1", mail: "ada@contoso.example.test", userPrincipalName: "ada@contoso.example.test" });
    const who = await microsoftProvider().identify({ fetch, accessToken: "t", tokenResponse: { id_token: idToken(TID) } });
    expect(who).toMatchObject({ label: "ada@contoso.example.test", tenantId: TID });
    const none = await microsoftProvider().identify({ fetch, accessToken: "t", tokenResponse: { id_token: idToken("not-a-tenant") } });
    expect(none).not.toHaveProperty("tenantId");
  });

  // Value: protects=one budget per organization whatever domains its people sign in with, and none shared between
  // personal accounts; fails_when=the key follows the sign-in domain for an account whose tenant is known, or every
  // personal account lands in one consumer bucket.
  it("keys one organization's domains together and each personal account apart", () => {
    expect(graphTenantKey(acct("a1", "ada@contoso.example.test", { [PROVIDER_TENANT_ID]: TID })))
      .toBe(graphTenantKey(acct("a2", "bo@fabrikam.example.test", { [PROVIDER_TENANT_ID]: TID })));
    expect(graphTenantKey(acct("a1", "ada@contoso.example.test", { [PROVIDER_TENANT_ID]: TID }))).toBe(`microsoft:${TID}`);
    const p1 = graphTenantKey(acct("p1", "one@outlook.example.test", { [PROVIDER_TENANT_ID]: CONSUMER_TENANT_ID }));
    const p2 = graphTenantKey(acct("p2", "two@outlook.example.test", { [PROVIDER_TENANT_ID]: CONSUMER_TENANT_ID }));
    expect(p1).not.toBe(p2);
    // Connected before the tenant was recorded: the sign-in domain, until a refresh records it.
    expect(graphTenantKey(acct("o1", "old@contoso.example.test"))).toBe("microsoft:contoso.example.test");
    expect(graphTenantKey(acct("o2", "+15550100"))).not.toBe(graphTenantKey(acct("o3", "+15550101")));
  });
});

describe("recording the tenant on a refresh", () => {
  let tmp: string;
  let storage: Storage;
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "memrain-ms-tid-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
    await registerSource(storage.engine(), { id: "work-chat", kind: "chat", pathPrefix: "/work-chat" });
  }, 60_000);
  afterAll(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  // Value: protects=an account connected before this release gets its tenant id from its next token refresh, so it
  // joins its organization's budget; fails_when=the refresh drops the id_token's tid, or overwrites a recorded tenant.
  it("fills in the tenant id from the refresh's id_token", async () => {
    const e = storage.engine();
    const a = await createAccount(e, { sourceId: "work-chat", provider: "microsoft", services: ["teams_chat"], principalRef: "admin:operator", accountLabel: "ada@contoso.example.test" });
    await storeCredential(e, kek, a, { access_token: "stale", refresh_token: "r1" }, { scopes: [], expiresAt: new Date(Date.now() - 60_000) });
    const fetch: FetchFn = async (url) => (new URL(url).pathname.endsWith("/oauth2/v2.0/token")
      ? Response.json({ access_token: "fresh", refresh_token: "r2", expires_in: 3600, token_type: "Bearer", id_token: idToken(TID) })
      : Response.json({}, { status: 404 }));
    const providers = new ProviderRegistry();
    providers.register(microsoftProvider());
    const rt = connectorRuntime(storage, { kek, providers, fetch, env: ENV });
    const sync = toSyncAccount((await getAccount(e, a.id))!);
    const source = await rt.depsFor(sync).tokenSource(sync, () => {});
    expect(await source.token()).toBe("fresh");
    expect((await getAccount(e, a.id))!.config[PROVIDER_TENANT_ID]).toBe(TID);
  });
});
