/**
 * The owner approves the Microsoft app for the organization from /admin
 * (core/connectors/admin-consent.ts): a state bound to the admin session that
 * started it, Microsoft's admin consent endpoint, the callback page posting
 * back to the admin, and the tenant recorded in config. A member's session
 * can neither start nor finish it.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { rotateKek } from "../src/core/connectors/vault-rotate.ts";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { completeConnect, ConnectError, connectorCallbackUri, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { completeAdminConsent, readAdminConsent, startAdminConsent } from "../src/core/connectors/admin-consent.ts";
import { handleAdminConnectors, handleConnectorCallbackPage } from "../src/http/admin-connectors.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const ORIGIN = "https://acme.example.test";
const OPS: MemberActor = { actor: "ops", via: "cli" };
const TENANT = "0f0e0d0c-0b0a-4909-8807-0605040302ab";
const kek = kekFromBytes(randomBytes(32));
const ENV = { MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "ms-client-id", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "ms-client-secret-value" };
const CALLBACK = connectorCallbackUri(ORIGIN, "microsoft");

let tmp: string;
let storage: Storage;
let e: Engine;

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.register(microsoftProvider());
  return r;
}

const deps = (env: NodeJS.ProcessEnv = ENV): ConnectDeps => ({ engine: e, kek, providers: registry(), env });

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ConnectError) return err.code;
    throw err;
  }
  return "no error";
}

const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const consumed = async (state: string) => (await e.query<{ consumed: boolean }>(
  `SELECT consumed_at IS NOT NULL AS consumed FROM connector_oauth_states WHERE state_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [state],
)).rows[0]?.consumed;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-consent-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  e = storage.engine();
  await registerSource(e, { id: "person-alice", kind: "other", pathPrefix: "/person-alice" });
  await addMember(e, "alice", { personalSource: "person-alice" }, OPS);
}, 60_000);
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("admin consent: start", () => {
  // Value: protects=the owner is sent to Microsoft's admin consent endpoint for the configured app, with the scope that
  // asks for the app registration's permissions and a state bound to the admin session and naming no source;
  // fails_when=the URL names another endpoint, tenant, scope or redirect, or the state can be read back as a connect.
  it("sends the admin to the organization's consent page with a state bound to its session", async () => {
    const started = await startAdminConsent(deps(), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK });
    const u = new URL(started.consentUrl);
    expect(`${u.origin}${u.pathname}`).toBe("https://login.microsoftonline.com/organizations/v2.0/adminconsent");
    expect(u.searchParams.get("client_id")).toBe("ms-client-id");
    expect(u.searchParams.get("scope")).toBe("https://graph.microsoft.com/.default");
    expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
    const row = (await e.query(`SELECT purpose, source_id, member_id, member_session_hash, admin_session_hash IS NOT NULL AS bound, requested_scopes
      FROM connector_oauth_states WHERE state_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')`, [stateOf(started.consentUrl)])).rows[0];
    expect(row).toEqual({ purpose: "admin_consent", source_id: null, member_id: null, member_session_hash: null, bound: true, requested_scopes: ["https://graph.microsoft.com/.default"] });

    const single = await startAdminConsent(deps({ ...ENV, MEMRAIN_MICROSOFT_OAUTH_TENANT: TENANT }), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK });
    expect(new URL(single.consentUrl).pathname).toBe(`/${TENANT}/v2.0/adminconsent`);
    expect(await code(startAdminConsent(deps({ ...ENV, MEMRAIN_MICROSOFT_OAUTH_TENANT: "consumers" }), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK })))
      .toBe("invalid_tenant");
    expect(await code(startAdminConsent(deps({}), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK }))).toBe("no_client");
    expect(await code(startAdminConsent({ ...deps(), kek: null }, { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK }))).toBe("connectors_disabled");
  });
});

describe("admin consent: state housekeeping", () => {
  // Value: protects=a connector key rotation still reseals every connect state while an admin-consent state (which
  // holds no sealed verifier) is pending, and a consent start prunes long-dead states like a connect start does;
  // fails_when=the rotation tries to open the consent row's empty verifier and aborts, or consent rows pile up.
  it("lets a key rotation through and prunes old states", async () => {
    await e.query(`INSERT INTO connector_oauth_states (state_hash, provider, source_id, principal_ref, admin_session_hash, kek_id, nonce, pkce_verifier_enc,
        requested_scopes, redirect_uri, expires_at, purpose)
      VALUES ('old-consent', 'microsoft', NULL, 'p', 'h', 'k', '', '', '{}', 'https://x.test/cb', now() - interval '3 days', 'admin_consent')`);
    await startAdminConsent(deps(), { provider: "microsoft", adminSessionId: "admin-rot", redirectUri: CALLBACK });
    expect((await e.query(`SELECT 1 FROM connector_oauth_states WHERE state_hash = 'old-consent'`)).rows).toEqual([]);
    const next = kekFromBytes(randomBytes(32));
    expect((await rotateKek(e, kek, next)).oauthStates).toBe(0);
  });
});

describe("admin consent: complete", () => {
  // Value: protects=only the admin session that started the consent records it, once, and the tenant Microsoft named is
  // what /admin shows; fails_when=another session consumes or records it, a replay records again, or a refusal is recorded.
  it("records the tenant once, for the session that started it", async () => {
    const state = stateOf((await startAdminConsent(deps(), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK })).consentUrl);
    expect(await code(completeAdminConsent(deps(), { provider: "microsoft", state, adminConsent: "True", tenant: TENANT, adminSessionId: "admin-2" }))).toBe("state_session");
    expect(await consumed(state)).toBe(false);
    expect(await readAdminConsent(e, "microsoft")).toBeNull();
    const done = await completeAdminConsent(deps(), { provider: "microsoft", state, adminConsent: "True", tenant: TENANT.toUpperCase(), adminSessionId: "admin-1" });
    expect(done.tenant).toBe(TENANT);
    expect(await readAdminConsent(e, "microsoft")).toEqual(done);
    expect(await code(completeAdminConsent(deps(), { provider: "microsoft", state, adminConsent: "True", tenant: TENANT, adminSessionId: "admin-1" }))).toBe("state_used");
  });

  // Value: protects=an app registered for one organization records only that organization's approval; fails_when=a
  // browser hands back another tenant id (a crafted callback, another organization's admin) and it is shown as approved.
  it("refuses an approval for another organization than the app's own", async () => {
    await e.query(`DELETE FROM config WHERE key = 'connectors.microsoft.admin_consent'`);
    const single = deps({ ...ENV, MEMRAIN_MICROSOFT_OAUTH_TENANT: TENANT });
    const state = stateOf((await startAdminConsent(single, { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK })).consentUrl);
    const other = "11111111-2222-4333-8444-5555555555ab";
    expect(await code(completeAdminConsent(single, { provider: "microsoft", state, adminConsent: "True", tenant: other, adminSessionId: "admin-1" }))).toBe("tenant_mismatch");
    expect(await readAdminConsent(e, "microsoft")).toBeNull();
  });

  // Value: protects=the recorded approval is a display only: no connect, sync or read path consults it; fails_when=code
  // outside the admin list starts trusting a value any browser round trip can write.
  it("is read by the admin connectors list only", () => {
    const src = join(import.meta.dir, "..", "src");
    const files: string[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith(".ts")) files.push(p); } };
    walk(src);
    const readers = files.filter((f) => !f.endsWith("admin-consent.ts") && /readAdminConsent|admin_consent'|adminConsentKey/.test(readFileSync(f, "utf8")))
      .map((f) => f.slice(src.length + 1));
    expect(readers).toEqual(["http/admin-connectors.ts"]);
  });

  // Value: protects=a refused or cancelled consent maps to consent_declined and changes nothing recorded;
  // fails_when=an error callback, or one without admin_consent=True and a tenant id, is recorded as consent.
  it("maps a refusal to consent_declined and records nothing new", async () => {
    await e.query(`DELETE FROM config WHERE key = 'connectors.microsoft.admin_consent'`);
    for (const extra of [{ error: "access_denied" }, { adminConsent: "False", tenant: TENANT }, { adminConsent: "True", tenant: "not-a-tenant" }]) {
      const state = stateOf((await startAdminConsent(deps(), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK })).consentUrl);
      expect(await code(completeAdminConsent(deps(), { provider: "microsoft", state, adminSessionId: "admin-1", ...extra }))).toBe("consent_declined");
      expect(await consumed(state)).toBe(true);
    }
    expect(await readAdminConsent(e, "microsoft")).toBeNull();
  });

  // Value: protects=an admin consent state never finishes as a connect, and a connect state
  // never finishes as a consent; fails_when=the connect path consumes the consent state or the consent path a connect's.
  it("keeps consent and connect states apart", async () => {
    const state = stateOf((await startAdminConsent(deps(), { provider: "microsoft", adminSessionId: "admin-1", redirectUri: CALLBACK })).consentUrl);
    expect(await code(completeConnect(deps(), { provider: "microsoft", state, code: "c", session: { kind: "admin", id: "admin-1" } }))).toBe("state_invalid");
    expect(await consumed(state)).toBe(false);
  });
});

describe("admin consent over HTTP", () => {
  const connectorDeps = () => ({
    storage, publicUrl: ORIGIN, adminSessionId: () => "admin-http", status: () => ({ enabled: true, kekId: kek.id, reason: null }),
    kek: () => kek, providers: registry(), env: ENV,
  });
  const adminRoute = async (method: string, path: string, opts: { accept?: string; form?: Record<string, string> } = {}) => {
    const req = new Request(`${ORIGIN}${path}`, {
      method,
      headers: { origin: ORIGIN, accept: opts.accept ?? "text/html", ...(opts.form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      ...(opts.form ? { body: new URLSearchParams(opts.form).toString() } : {}),
    });
    const res = await handleAdminConnectors(req, new URL(req.url), connectorDeps());
    if (!res) throw new Error(`not handled: ${path}`);
    return res;
  };
  const gate = async (method: string, path: string, opts: { auth?: boolean; fresh?: boolean } = {}) => {
    const req = new Request(`${ORIGIN}${path}`, { method, headers: { origin: ORIGIN } });
    return (await handleAdminApi(req, new URL(req.url), {
      storage, publicUrl: ORIGIN, adminSessionId: () => "admin-http", requireAdmin: () => opts.auth ?? true, sessionFresh: async () => opts.fresh ?? true,
    }))!;
  };
  const callbackPage = async (params: Record<string, string>) => {
    const u = new URL(CALLBACK);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    const page = (await handleConnectorCallbackPage(new Request(u.toString()), u, { engine: e }))!;
    expect(page.status).toBe(200);
    return page.text();
  };

  // Value: protects=the start is an admin-only, step-up-guarded redirect to Microsoft; fails_when=a missing admin
  // session or a stale step-up starts one.
  it("redirects a stepped-up admin to Microsoft, and nobody else", async () => {
    const res = await adminRoute("GET", "/admin/api/connectors/microsoft/admin-consent");
    expect(res.status).toBe(303);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/organizations/v2.0/adminconsent");
    const asJson = await adminRoute("GET", "/admin/api/connectors/microsoft/admin-consent", { accept: "application/json" });
    expect(asJson.status).toBe(200);
    expect(new URL(((await asJson.json()) as { consent_url: string }).consent_url).hostname).toBe("login.microsoftonline.com");

    expect((await gate("GET", "/admin/api/connectors/microsoft/admin-consent", { fresh: false })).status).toBe(403);
    expect((await gate("GET", "/admin/api/connectors/microsoft/admin-consent", { auth: false })).status).toBe(401);
    expect((await gate("POST", "/admin/api/connectors/microsoft/admin-consent/complete", { auth: false })).status).toBe(401);
  });

  // Value: protects=Microsoft's return with our state posts to the admin's consent completion, which records the
  // tenant and lands on Connections; a visit without our state keeps its plain landing page; fails_when=the callback
  // posts a consent anywhere else, or records without the admin session.
  it("finishes through the callback page and shows the consent on the connectors list", async () => {
    await e.query(`DELETE FROM config WHERE key = 'connectors.microsoft.admin_consent'`);
    const start = await adminRoute("GET", "/admin/api/connectors/microsoft/admin-consent");
    const state = stateOf(start.headers.get("location")!);
    const html = await callbackPage({ admin_consent: "True", tenant: TENANT, state, scope: "https://graph.microsoft.com/.default" });
    expect(/action="([^"]+)"/.exec(html)![1]).toBe("/admin/api/connectors/microsoft/admin-consent/complete");
    expect(html).toContain(`name="tenant" value="${TENANT}"`);
    expect(html).not.toContain("<script");
    // Without our state it is the old landing page, with nothing to post.
    expect(await callbackPage({ admin_consent: "True", tenant: TENANT })).not.toContain("<form");

    const done = await adminRoute("POST", "/admin/api/connectors/microsoft/admin-consent/complete", { form: { state, admin_consent: "True", tenant: TENANT } });
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/admin/?connector=admin_consent#connections");
    const list = (await (await adminRoute("GET", "/admin/api/connectors")).json()) as { admin_consent: Record<string, { tenant: string } | null> };
    expect(list.admin_consent.microsoft?.tenant).toBe(TENANT);

    const declinedState = stateOf((await adminRoute("GET", "/admin/api/connectors/microsoft/admin-consent")).headers.get("location")!);
    const declined = await adminRoute("POST", "/admin/api/connectors/microsoft/admin-consent/complete", {
      form: { state: declinedState, error: "access_denied", error_description: "AADSTS65004: declined" },
    });
    expect(declined.headers.get("location")).toBe("/admin/?connector_error=consent_declined#connections");
  });
});
