/**
 * Admin data + provisioning endpoints (increment A2). Each route 401s without
 * an admin session, then wraps Memrain's tenant provisioning + brain stats.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi, type AdminApiDeps } from "../src/http/admin-api.ts";
import { GRAPH_VIEW_LIMIT } from "../admin/src/lib/ring-layout.ts";
import { ADMIN_TOOL_RESPONSE_CAP, ADMIN_TOOLS, sanitizeAdminToolArgs } from "../src/http/admin-tool.ts";
import { PAGE_LIST_CURSOR_MAX } from "../src/core/page-list-cursor.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";
import { adminPanelSearchKnobs, dispatchTool } from "../src/mcp/dispatch.ts";
import { OPERATIONS } from "../src/mcp/operations.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";
import { resolveSearchKnobs } from "../src/core/search/hybrid.ts";
import { __resetHotMemoryMetaCacheForTests } from "../src/core/hot-memory-meta.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { deterministicEmbed, deterministicEmbedQuery } from "./det-embed.ts";
import { _resetTelemetryWriterForTest, getTelemetryWriter } from "../src/core/search/telemetry.ts";
import { adminTimeseries, type AdminTimeseries } from "../src/core/admin-timeseries.ts";
import type { OnboardingStatus } from "../src/core/admin-onboarding.ts";
import { addLink, type GraphHubs } from "../src/core/links.ts";
import { deletePage, putPage, restorePage } from "../src/core/pages.ts";
import { collect, readsExactly } from "./helpers/collections.ts";

const BOOT = "boot-secret";
let tmp: string;
let storage: Storage;
let auth: ReturnType<typeof createAdminAuth>;
let cookie: string;

function req(path: string, init?: RequestInit): Request {
  return new Request(`http://localhost:8080${path}`, init);
}
async function call(
  path: string,
  init?: RequestInit,
  extra?: Pick<AdminApiDeps, "toolLimiter" | "embedQuery">,
): Promise<Response | null> {
  return handleAdminApi(req(path, init), new URL(`http://localhost:8080${path}`), {
    storage,
    requireAdmin: auth.requireAdmin,
    sessionFresh: auth.sessionFresh,
    signGrantPlan: auth.signGrantPlan,
    ...extra,
  });
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-adminapi-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  auth = createAdminAuth({ bootstrapToken: BOOT });
  const login = await auth.handleAuthRoute(
    req("/admin/login", { method: "POST", body: JSON.stringify({ token: BOOT }) }),
    new URL("http://localhost:8080/admin/login"),
  );
  cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const authed = (extra?: RequestInit): RequestInit => ({ ...extra, headers: { ...(extra?.headers ?? {}), cookie } });

describe("admin-api auth gating", () => {
  it("401s every data route without a session", async () => {
    expect((await call("/admin/api/full-stats"))?.status).toBe(401);
    expect((await call("/admin/api/agents"))?.status).toBe(401);
    expect((await call("/admin/api/api-keys"))?.status).toBe(401);
    expect((await call("/admin/api/api-keys", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/api-keys/revoke", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/register-client", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/update-client-ttl", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/rescope-client", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/grant-audit?client_id=x"))?.status).toBe(401);
    expect((await call("/admin/api/revoke-client", { method: "POST", body: "{}" }))?.status).toBe(401);
    expect((await call("/admin/api/timeseries"))?.status).toBe(401);
    expect((await call("/admin/api/graph/hubs"))?.status).toBe(401);
    expect((await call("/admin/api/onboarding"))?.status).toBe(401);
  });
  it("401s an unknown /admin/api path when unauthenticated (no path disclosure)", async () => {
    expect((await call("/admin/api/nope"))?.status).toBe(401);
  });
  it("refuses an authed mutating request from another origin", async () => {
    for (const path of ["/admin/api/api-keys", "/admin/api/revoke-grant", "/admin/api/set-redirect-uris"]) {
      const cross = await call(path, authed({ method: "POST", body: "{}", headers: { origin: "https://evil.localhost:8080" } }));
      expect(cross?.status).toBe(403);
      const sibling = await call(path, authed({ method: "POST", body: "{}", headers: { "sec-fetch-site": "same-site" } }));
      expect(sibling?.status).toBe(403);
    }
    const same = await call("/admin/api/api-keys", authed({ method: "POST", body: "{}", headers: { origin: "http://localhost:8080" } }));
    expect(same?.status).not.toBe(403);
    expect((await call("/admin/api/full-stats", authed({ headers: { origin: "https://evil.localhost:8080" } })))?.status).toBe(200);
  });
  it("returns null for an authed unknown /admin/api path (falls through to 404)", async () => {
    expect(await call("/admin/api/nope", authed())).toBeNull();
  });
});

describe("admin-api data routes (authed)", () => {
  it("full-stats returns health + corpus counts", async () => {
    const r = await call("/admin/api/full-stats", authed());
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { health: unknown; counts: { documents: number } | null };
    expect(body.health).toBeDefined();
    expect(body.counts).not.toBeNull();
  });

  it("full-stats?counts=0 returns health without the corpus counts", async () => {
    const r = await call("/admin/api/full-stats?counts=0", authed());
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { health: unknown; counts: unknown };
    expect(body.health).toBeDefined();
    expect(body.counts).toBeNull();
  });

  it("requests returns a paginated (empty) request log", async () => {
    const r = await call("/admin/api/requests?page=1", authed());
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { page: number; total: number; rows: unknown[] };
    expect(body.page).toBe(1);
    expect(Array.isArray(body.rows)).toBe(true);
  });

  it("jobs/watch returns status counts + recent jobs", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO jobs (id, kind, status) VALUES ('j1','sweep','succeeded')`);
    const r = await call("/admin/api/jobs/watch", authed());
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { counts: { status: string; n: number }[]; recent: { kind: string }[] };
    expect(body.counts.find((c) => c.status === "succeeded")?.n).toBe(1);
    expect(body.recent[0]?.kind).toBe("sweep");
  });

  // Value: protects=Jobs Watch can narrow to one kind and lists the kinds present; fails_when=the filter is
  // ignored or an ill-formed kind reaches the query.
  it("jobs/watch narrows to one kind on request", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO jobs (id, kind, status) VALUES ('j3','sweep','succeeded')`);
    await e.query(`INSERT INTO jobs (id, kind, status, last_error) VALUES ('j2','webhook_voicenotes','failed','unrecoverable: refused: webhook_voicenotes: source_not_writable')`);
    const r = await call("/admin/api/jobs/watch?kind=webhook_voicenotes", authed());
    const body = (await r!.json()) as { recent: { kind: string; error_code: string; last_error?: string }[]; kinds: string[]; counts: { status: string; n: number }[] };
    expect(body.recent.map((j) => j.kind)).toEqual(["webhook_voicenotes"]);
    expect(body.recent[0]!.error_code).toBe("source_not_writable");
    expect(body.recent[0]!.last_error).toBeUndefined();
    expect(body.counts).toEqual([{ status: "failed", n: 1 }]);
    expect(body.kinds).toEqual(expect.arrayContaining(["sweep", "webhook_voicenotes"]));
    await e.query(`INSERT INTO jobs (id, kind, status, last_error) VALUES ('j4','ingest_capture','failed','ingest_capture: page_put failed: private/slug-text quoted')`);
    const all = (await (await call("/admin/api/jobs/watch?kind=Bad Kind", authed()))!.json()) as { recent: { kind: string }[] };
    expect(JSON.stringify(all)).not.toContain("private/slug-text");
    expect(new Set(all.recent.map((j) => j.kind))).toEqual(new Set(["sweep", "webhook_voicenotes", "ingest_capture"]));
  });

  // Value: protects=after a bad night Tasks says per kind of work how much worked, how much failed and why; fails_when=an
  // older run is counted, runs are counted together over kinds, or an error's own text reaches the page.
  it("jobs/watch sums up the last 24 hours per kind, with fixed reasons", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO jobs (id, kind, status, last_error, finished_at, updated_at) VALUES
      ('d1','connector_sync','succeeded','timed out after 600s', now(), now()),
      ('d2','connector_sync','succeeded',NULL, now() - interval '23 hours', now() - interval '23 hours'),
      ('d3','connector_sync','failed','timed out after 600s', now(), now()),
      ('d4','connector_sync','failed','timed out after 601s', now(), now()),
      ('d5','connector_sync','failed','page private/slug-text broke', now(), now()),
      ('d6','connector_sync','failed','timed out after 600s', now() - interval '25 hours', now()),
      ('d7','digest','succeeded',NULL, now(), now()),
      ('d8','digest','pending',NULL, NULL, now())`);
    const body = (await (await call("/admin/api/jobs/watch", authed()))!.json()) as { day: unknown[] };
    expect(body.day).toEqual([
      { kind: "connector_sync", worked: 2, failed: 3, reasons: [{ error_code: "timeout", n: 2 }, { error_code: "unknown", n: 1 }] },
      { kind: "digest", worked: 1, failed: 0, reasons: [] },
    ]);
    expect(JSON.stringify(body)).not.toContain("slug-text");
    const one = (await (await call("/admin/api/jobs/watch?kind=digest", authed()))!.json()) as { day: Array<{ kind: string }> };
    expect(one.day.map((d) => d.kind)).toEqual(["digest"]);
  });

  it("requests + jobs/watch 401 without a session", async () => {
    expect((await call("/admin/api/requests"))?.status).toBe(401);
    expect((await call("/admin/api/jobs/watch"))?.status).toBe(401);
  });

  it("predictions/summary says there is nothing yet on a fresh brain, gated when unauth", async () => {
    expect((await call("/admin/api/predictions/summary"))?.status).toBe(401);
    const r = await call("/admin/api/predictions/summary", authed());
    expect(r?.status).toBe(200);
    expect(await r!.json()).toMatchObject({ counts: { answer: 0, open: 0, resolved: 0, undated: 0 }, record: { all: { known: 0 } }, statements: [], paid: true, judge_again: null });
  });
});

interface AgentRow {
  auth_type: "oauth" | "api_key";
  id: string;
  name: string;
  scope: string | null;
  token_ttl: number | null;
  grant_revision: number | null;
  status: string;
  usage: { requests_today: number; total_requests: number; last_used_at: string | null };
}

describe("admin-api credential management (authed)", () => {
  it("mints, lists, and revokes an API key; the token verifies until revoked", async () => {
    const mint = await call("/admin/api/api-keys", authed({ method: "POST", body: JSON.stringify({ name: "key-1" }) }));
    expect(mint?.status).toBe(200);
    const minted = (await mint!.json()) as { ok: boolean; name: string; token: string };
    expect(minted.ok).toBe(true);
    expect(minted.token.startsWith("memrain_")).toBe(true);

    // Only the hash persists — the plaintext never touches the table.
    const stored = await storage.engine().query<{ token_hash: string }>(
      "SELECT token_hash FROM access_tokens WHERE name = 'key-1'",
    );
    expect(stored.rows[0]?.token_hash).not.toBe(minted.token);

    // The minted token authenticates through the legacy verify path.
    const provider = new OAuthProvider({ engine: storage.engine() });
    const info = await provider.verifyAccessToken(minted.token);
    expect(info.clientName).toBe("key-1");

    // A second active key with the same name is rejected.
    const dup = await call("/admin/api/api-keys", authed({ method: "POST", body: JSON.stringify({ name: "key-1" }) }));
    expect(dup?.status).toBe(400);

    // List shows it active.
    const list = await call("/admin/api/api-keys", authed());
    const listBody = (await list!.json()) as { count: number; keys: Array<{ name: string; status: string }> };
    expect(listBody.keys.find((k) => k.name === "key-1")?.status).toBe("active");

    // Revoke; the token stops verifying and a second revoke 404s.
    const rev = await call("/admin/api/api-keys/revoke", authed({ method: "POST", body: JSON.stringify({ name: "key-1" }) }));
    expect(rev?.status).toBe(200);
    await expect(provider.verifyAccessToken(minted.token)).rejects.toThrow();
    const again = await call("/admin/api/api-keys/revoke", authed({ method: "POST", body: JSON.stringify({ name: "key-1" }) }));
    expect(again?.status).toBe(404);
    const record = async () => (await storage.engine().query(`SELECT event, via, credential AS name, reason FROM admin_auth_events WHERE event = 'key.revoked' ORDER BY id`)).rows;
    expect(await record()).toEqual([{ event: "key.revoked", via: "panel", name: "key-1", reason: expect.stringMatching(/^by admin, key \d+$/) }]);

    // Two old keys of one name: the one with the id asked for ends, the other keeps working.
    const twins = (await storage.engine().query<{ id: string }>(`INSERT INTO access_tokens (name, token_hash) VALUES ('twin', 't1'), ('twin', 't2') RETURNING id::text AS id`)).rows.map((r) => r.id);
    const revoke = async (body: object) => (await call("/admin/api/api-keys/revoke", authed({ method: "POST", body: JSON.stringify(body) })))!;
    const vague = await revoke({ name: "twin" });
    expect([vague.status, ((await vague.json()) as { error: string }).error]).toEqual([409, "name_not_unique"]);
    expect((await revoke({ name: "twin", id: 7 })).status).toBe(400);
    expect((await revoke({ name: "other", id: twins[0] })).status).toBe(404);
    expect((await revoke({ name: "twin", id: twins[0] })).status).toBe(200);
    // The record says which of the two ended.
    expect((await record()).at(-1)).toEqual({ event: "key.revoked", via: "panel", name: "twin", reason: `by admin, key ${twins[0]}` });
    expect((await storage.engine().query(`SELECT id::text AS id FROM access_tokens WHERE name = 'twin' AND revoked_at IS NULL`)).rows).toEqual([{ id: twins[1] }]);
    expect((await revoke({ name: "twin" })).status).toBe(200);
    expect((await record()).length).toBe(3);
  });

  it("reports spend by model, feature and spender", async () => {
    await storage.engine().query(
      `INSERT INTO mcp_spend_log (client_id, operation, spend_cents, model, input_tokens, output_tokens)
       VALUES ('someone', 'think', 150, 'sonnet', 10, 5)`,
    );
    const ok = await call("/admin/api/spend/report?days=3", authed());
    expect(ok?.status).toBe(200);
    const body = (await ok!.json()) as { days: number; total_usd: number; by_client: { key: string }[] };
    expect(body.days).toBe(3);
    expect(body.total_usd).toBeCloseTo(1.5, 9);
    expect(body.by_client[0]?.key).toBe("someone");
    expect((await call("/admin/api/spend/report?days=0", authed()))?.status).toBe(400);
    expect((await call("/admin/api/spend/report"))?.status).toBe(401);
  });

  it("keeps a key's daily cap when the name is revoked and minted again", async () => {
    // Spend is booked under the name, so a fresh row with no cap would uncap it.
    const first = await call("/admin/api/api-keys", authed({ method: "POST", body: JSON.stringify({ name: "capped-key" }) }));
    expect(first?.status).toBe(200);
    const provider = new OAuthProvider({ engine: storage.engine() });
    expect(await provider.setClientBudget("capped-key", 1.5)).toBe(true);
    await call("/admin/api/api-keys/revoke", authed({ method: "POST", body: JSON.stringify({ name: "capped-key" }) }));

    const second = await call("/admin/api/api-keys", authed({ method: "POST", body: JSON.stringify({ name: "capped-key" }) }));
    const minted = (await second!.json()) as { token: string };
    expect((await provider.verifyAccessToken(minted.token)).budgetUsdPerDay).toBe(1.5);
  });

  it("registers an OAuth client with a token_ttl the exchange honors", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-a", scopes: "read write", token_ttl: 120 }) }),
    );
    expect(reg?.status).toBe(200);
    const body = (await reg!.json()) as {
      ok: boolean;
      client_id: string;
      client_secret: string | null;
      grant_types: string[];
      token_ttl: number | null;
    };
    expect(body.client_id.startsWith("memrain_cl_")).toBe(true);
    expect(body.client_secret?.startsWith("memrain_cs_")).toBe(true);
    expect(body.grant_types).toEqual(["client_credentials"]); // no redirect_uris → machine client
    expect(body.token_ttl).toBe(120);

    // The half-wired TTL write side is closed: the exchange reads it back.
    const provider = new OAuthProvider({ engine: storage.engine() });
    const tokens = await provider.exchangeClientCredentials(body.client_id, body.client_secret!, "read");
    expect(tokens.expires_in).toBe(120);
  });

  it("defaults browser clients to authorization_code grants and 400s malformed input", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({
        method: "POST",
        body: JSON.stringify({ name: "web", redirect_uris: ["https://example.com/cb"] }),
      }),
    );
    const body = (await reg!.json()) as { grant_types: string[] };
    expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);

    const badScope = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "x", scopes: ["read write"] }) }),
    );
    expect(badScope?.status).toBe(400); // space-in-element array shape

    const badTtl = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "x", token_ttl: -5 }) }),
    );
    expect(badTtl?.status).toBe(400);

    const ghostSource = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "x", source: "ghost" }) }),
    );
    expect(ghostSource?.status).toBe(400); // explicit source scope is validated

    const ghostRead = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "x", source: "default", read: ["default", "ghost"] }) }),
    );
    expect(ghostRead?.status).toBe(400); // every federated-read id is validated too
  });

  it("rename-client changes only the shown name, never the grant revision, refuses an old one, and agents lists the sources a new app can use", async () => {
    const post = (path: string, body: unknown) => call(path, authed({ method: "POST", body: JSON.stringify(body) }));
    const { client_id } = (await (await post("/admin/api/register-client", { name: "claude-web" }))!.json()) as { client_id: string };
    const revision = async () => (await storage.engine().query<{ r: number }>(
      "SELECT grant_revision::int AS r FROM oauth_clients WHERE client_id = $1", [client_id])).rows[0]!.r;
    const before = await revision();
    expect((await post("/admin/api/rename-client", { client_id, name: "  Claude on my phone ", previous_name: "claude-web" }))?.status).toBe(200);
    // A pending sign-in is bound to the revision: a rename must not end it.
    expect(await revision()).toBe(before);
    const stale = await post("/admin/api/rename-client", { client_id, name: "Old tab", previous_name: "claude-web" });
    expect([stale?.status, await stale?.json()]).toEqual([409, { error: "conflict" }]);
    const list = (await (await call("/admin/api/agents", authed()))!.json()) as {
      agents: { id: string; name: string; scope: string | null }[]; sources: { id: string; name: string }[];
    };
    expect(list.agents.find((a) => a.id === client_id)?.name).toBe("Claude on my phone");
    expect(list.sources.map((s) => s.id)).toContain("default");
    const audit = await storage.engine().query<{ reason: string }>(
      "SELECT reason FROM admin_auth_events WHERE credential = $1 AND event = 'client.renamed'", [client_id]);
    expect(audit.rows).toEqual([{ reason: "claude-web -> Claude on my phone" }]);
    for (const bad of [null, [], { client_id, name: " ", previous_name: "Claude on my phone" }, { client_id, name: "x" }]) {
      expect((await post("/admin/api/rename-client", bad))?.status).toBe(400);
    }
    expect((await post("/admin/api/rename-client", { client_id: "nope", name: "x", previous_name: "y" }))?.status).toBe(404);
  });

  it("update-client-ttl sets and clears the override, 404s unknown clients", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-b" }) }),
    );
    const { client_id } = (await reg!.json()) as { client_id: string };

    const set = await call(
      "/admin/api/update-client-ttl",
      authed({ method: "POST", body: JSON.stringify({ client_id, token_ttl: 900 }) }),
    );
    expect(set?.status).toBe(200);
    let row = await storage.engine().query<{ token_ttl: number | null }>(
      "SELECT token_ttl FROM oauth_clients WHERE client_id = $1",
      [client_id],
    );
    expect(Number(row.rows[0]?.token_ttl)).toBe(900);

    // null clears back to the server default.
    const clear = await call(
      "/admin/api/update-client-ttl",
      authed({ method: "POST", body: JSON.stringify({ client_id, token_ttl: null }) }),
    );
    expect(clear?.status).toBe(200);
    row = await storage.engine().query<{ token_ttl: number | null }>(
      "SELECT token_ttl FROM oauth_clients WHERE client_id = $1",
      [client_id],
    );
    expect(row.rows[0]?.token_ttl).toBeNull();

    const missing = await call(
      "/admin/api/update-client-ttl",
      authed({ method: "POST", body: JSON.stringify({ client_id: "nope", token_ttl: 60 }) }),
    );
    expect(missing?.status).toBe(404);

    const bad = await call(
      "/admin/api/update-client-ttl",
      authed({ method: "POST", body: JSON.stringify({ client_id, token_ttl: "soon" }) }),
    );
    expect(bad?.status).toBe(400);
  });

  it("rescope-client changes the tenancy grant; new tokens carry it", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-e", scopes: "read" }) }),
    );
    const { client_id, client_secret } = (await reg!.json()) as { client_id: string; client_secret: string };

    await registerSource(storage.engine(), { id: "acme", kind: "other", pathPrefix: "/acme" });

    const preview = await call(
      "/admin/api/rescope-client",
      authed({ method: "POST", body: JSON.stringify({ client_id, source: "acme", dry_run: true }) }),
    );
    const { plan_hash, revision } = (await preview!.json()) as { plan_hash: string; revision: number };
    const res = await call(
      "/admin/api/rescope-client",
      authed({ method: "POST", body: JSON.stringify({ client_id, source: "acme", expected_revision: revision, plan_hash }) }),
    );
    expect(res?.status).toBe(200);
    const body = (await res!.json()) as { ok: boolean; source_id: string; federated_read: string[] };
    expect(body.ok).toBe(true);
    expect(body.source_id).toBe("acme");
    // Collections decide what the client reads, so its old read list stays as registration left it.
    expect(body.federated_read).toEqual(["default"]);

    const row = await storage.engine().query<{ source_id: string; federated_read: string[] }>(
      "SELECT source_id, federated_read FROM oauth_clients WHERE client_id = $1",
      [client_id],
    );
    expect(row.rows[0]?.source_id).toBe("acme");
    expect(row.rows[0]?.federated_read).toEqual(["default"]);

    // A token exchanged after the rescope carries the new scope; what it reads is the collections it is granted.
    await readsExactly(storage.engine(), { kind: "client", id: client_id }, ["acme"]);
    const provider = new OAuthProvider({ engine: storage.engine() });
    const tokens = await provider.exchangeClientCredentials(client_id, client_secret);
    const info = await provider.verifyAccessToken(tokens.access_token);
    expect(info.sourceId).toBe("acme");
    expect(info.allowedSources).toEqual(["acme"]);

    // Unknown source ids 400 — write source and read set alike.
    const ghost = await call(
      "/admin/api/rescope-client",
      authed({ method: "POST", body: JSON.stringify({ client_id, source: "ghost", dry_run: true }) }),
    );
    expect(ghost?.status).toBe(400);
    const ghostBody = (await ghost!.json()) as { error: string; reasons: { code: string; detail: string }[] };
    expect(ghostBody.error).toBe("invalid_grant");
    expect(ghostBody.reasons[0]?.code).toBe("unknown_source");
    expect(ghostBody.reasons[0]?.detail).toContain("ghost");
    const ghostRead = await call(
      "/admin/api/rescope-client",
      authed({ method: "POST", body: JSON.stringify({ client_id, source: "acme", read: ["acme", "ghost"], dry_run: true }) }),
    );
    // Collections decide what a client reads: a read list is refused (409), never a server error.
    expect(ghostRead?.status).toBe(409);
    expect(((await ghostRead!.json()) as { error: string }).error).toBe("access_model_collections");

    const missing = await call(
      "/admin/api/rescope-client",
      authed({ method: "POST", body: JSON.stringify({ client_id: "nope", source: "acme", dry_run: true }) }),
    );
    expect(missing?.status).toBe(404);
  });

  it("rescope-client is revision-checked, previewable and audited", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-g", scopes: "read" }) }),
    );
    const { client_id } = (await reg!.json()) as { client_id: string };
    await registerSource(storage.engine(), { id: "acme", kind: "other", pathPrefix: "/acme" });
    const rescope = (payload: Record<string, unknown>) =>
      call("/admin/api/rescope-client", authed({ method: "POST", body: JSON.stringify({ client_id, ...payload }) }));
    const revisionOf = async () =>
      Number(
        (
          await storage.engine().query<{ grant_revision: number }>(
            "SELECT grant_revision FROM oauth_clients WHERE client_id = $1",
            [client_id],
          )
        ).rows[0]?.grant_revision,
      );

    const dry = await rescope({ source: "acme", dry_run: true, bound_slug_prefixes: ["inbox"] });
    expect(dry?.status).toBe(200);
    const dryBody = (await dry!.json()) as { dry_run: boolean; revision: number; changed: string[] };
    expect(dryBody.dry_run).toBe(true);
    expect(dryBody.revision).toBe(0);
    expect(dryBody.changed).toEqual(["source_id", "bound_slug_prefixes"]);
    expect(await revisionOf()).toBe(0);

    // An apply replays the preview's plan with its hash.
    const reviewed = async (payload: Record<string, unknown>) => {
      const p = (await (await rescope({ ...payload, dry_run: true }))!.json()) as { plan_hash: string; revision: number };
      return rescope({ ...payload, expected_revision: p.revision, plan_hash: p.plan_hash });
    };
    const ok = await reviewed({ source: "acme", bound_slug_prefixes: ["inbox"], tenant_mode: "client" });
    expect(ok?.status).toBe(200);
    expect(((await ok!.json()) as { revision: number }).revision).toBe(1);

    const stale = await rescope({ source: "default", expected_revision: 0, plan_hash: "0".repeat(64) });
    expect(stale?.status).toBe(409);
    expect(await stale!.json()).toEqual({
      error: "grant_conflict",
      expected: 0,
      actual: 1,
      current: expect.objectContaining({ client_id, revision: 1, source_id: "acme" }),
    });
    expect(await revisionOf()).toBe(1);

    const invalid = await rescope({ source: "ghost", bound_slug_prefixes: ["NOT A SLUG"], dry_run: true });
    expect(invalid?.status).toBe(400);
    const invalidBody = (await invalid!.json()) as { error: string; reasons: { code: string }[] };
    expect(invalidBody.error).toBe("invalid_grant");
    expect(invalidBody.reasons.map((r) => r.code)).toEqual(["unknown_source", "invalid_prefix"]);

    for (const bad of [{ expected_revision: -1 }, { expected_revision: "0" }, { dry_run: "yes" }, { tenant_mode: "team" }]) {
      expect((await rescope({ source: "acme", ...bad }))?.status).toBe(400);
    }

    // null clears the fence.
    const cleared = await reviewed({ source: "acme", bound_slug_prefixes: null, expected_revision: 1 });
    expect(((await cleared!.json()) as { after: { bound_slug_prefixes: unknown } }).after.bound_slug_prefixes).toBeNull();

    const audit = await call(`/admin/api/grant-audit?client_id=${client_id}`, authed());
    expect(audit?.status).toBe(200);
    const rows = ((await audit!.json()) as { rows: { revision: number; via: string; actor: string; before: unknown }[] }).rows;
    expect(rows.map((r) => r.revision)).toEqual([2, 1]);
    expect(rows[0]).toMatchObject({ via: "admin_api", actor: "admin" });
    expect(JSON.stringify(rows)).not.toContain("secret");

    expect((await call("/admin/api/grant-audit", authed()))?.status).toBe(400);
    expect((await call(`/admin/api/grant-audit?client_id=${client_id}`))?.status).toBe(401);
  });

  it("revoke-client soft-deletes and kills live tokens", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-c", scopes: "read" }) }),
    );
    const { client_id, client_secret } = (await reg!.json()) as { client_id: string; client_secret: string };

    const provider = new OAuthProvider({ engine: storage.engine() });
    const tokens = await provider.exchangeClientCredentials(client_id, client_secret);
    await provider.verifyAccessToken(tokens.access_token); // live before revoke

    const rev = await call(
      "/admin/api/revoke-client",
      authed({ method: "POST", body: JSON.stringify({ client_id }) }),
    );
    expect(rev?.status).toBe(200);
    const revBody = (await rev!.json()) as { revoked: boolean; tokens_deleted: number };
    expect(revBody.revoked).toBe(true);
    expect(revBody.tokens_deleted).toBeGreaterThan(0);

    // Both the issued token and fresh exchanges are dead.
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    await expect(provider.exchangeClientCredentials(client_id, client_secret)).rejects.toThrow();

    const missing = await call(
      "/admin/api/revoke-client",
      authed({ method: "POST", body: JSON.stringify({ client_id: "nope" }) }),
    );
    expect(missing?.status).toBe(404);
  });

  it("agents view unifies OAuth clients + API keys with per-credential usage", async () => {
    const reg = await call(
      "/admin/api/register-client",
      authed({ method: "POST", body: JSON.stringify({ name: "agent-d", token_ttl: 60 }) }),
    );
    const { client_id } = (await reg!.json()) as { client_id: string };
    await call("/admin/api/api-keys", authed({ method: "POST", body: JSON.stringify({ name: "key-d" }) }));

    // Usage joins on token_name (the credential id the request logger stamps).
    await storage.engine().query(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, status, created_at) VALUES
         ($1, 'caller', 'search', 'success', now()),
         ($1, 'caller', 'search', 'success', now() - interval '2 days'),
         ('key-d', 'caller', 'get_page', 'success', now()),
         ($1, 'caller', 'tools/list', 'success', now() + interval '1 minute'),
         ($1, 'caller', 'webhook_ingest', 'error', now() + interval '1 minute')`,
      [client_id],
    );

    const r = await call("/admin/api/agents", authed());
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { count: number; agents: AgentRow[] };
    const oauth = body.agents.find((a) => a.auth_type === "oauth" && a.id === client_id)!;
    const key = body.agents.find((a) => a.auth_type === "api_key" && a.name === "key-d")!;
    expect(oauth.status).toBe("active");
    expect(oauth.token_ttl).toBe(60);
    expect(oauth.grant_revision).toBe(0);
    expect(key.grant_revision).toBe(0);
    // Handshakes and webhook deliveries are not usage: counts and last-used skip them.
    expect(oauth.usage.total_requests).toBe(2);
    expect(oauth.usage.requests_today).toBe(1);
    expect(new Date(oauth.usage.last_used_at!).getTime()).toBeLessThanOrEqual(Date.now());
    expect(key.usage.total_requests).toBe(1);
    expect(key.usage.last_used_at).not.toBeNull();

    // The Status page's poll reads today's rows only, so it never scans the whole log.
    const engine = storage.engine();
    const spy = spyOn(engine, "query");
    const poll = (await (await call("/admin/api/agents?grants=0", authed()))!.json()) as { agents: AgentRow[] };
    const logReads = spy.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.includes("FROM mcp_request_log"));
    spy.mockRestore();
    expect(poll.agents.find((a) => a.id === client_id)?.usage).toMatchObject({ requests_today: 1, total_requests: 1 });
    expect(logReads).toHaveLength(1);
    expect(logReads[0]).toMatch(/created_at >= date_trunc\('day', now\(\)\)\s+GROUP BY/);
  });

  it("agents view lists every credential when one token's grant cannot be resolved", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO access_tokens (name, token_hash) VALUES ('pat-ok', 'h-ok'), ('pat-broken', 'h-broken')`);
    await readsExactly(e, { kind: "token", id: "pat-ok" }, ["default"]);
    const broken = String((await e.query<{ id: string }>(`SELECT id::text AS id FROM access_tokens WHERE name = 'pat-broken'`)).rows[0]!.id);
    const reg = await call("/admin/api/register-client", authed({ method: "POST", body: JSON.stringify({ name: "agent-h" }) }));
    const { client_id } = (await reg!.json()) as { client_id: string };
    const original = OAuthProvider.prototype.resolvePrincipal;
    const spy = spyOn(OAuthProvider.prototype, "resolvePrincipal").mockImplementation(function (this: OAuthProvider, ref) {
      if (ref.kind === "pat" && ref.id === broken) return Promise.reject(new Error("connection reset: secret-dsn"));
      return original.call(this, ref);
    });
    const logged: string[] = [];
    const logSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    try {
      const r = await call("/admin/api/agents", authed());
      expect(r?.status).toBe(200);
      expect(logged.some((l) => l.includes("pat-broken") || l.includes(broken))).toBe(true);
      expect(logged.some((l) => l.includes("secret-dsn"))).toBe(false);
      const body = (await r!.json()) as { agents: Record<string, unknown>[] };
      const pat = (name: string) => body.agents.find((a) => a.auth_type === "api_key" && a.name === name)!;
      expect(pat("pat-broken")).toMatchObject({
        source_id: "default", also_readable: null, takes_holders_effective: null, effective_error: "could not be resolved",
      });
      expect(pat("pat-ok")).toMatchObject({ also_readable: [], takes_holders_effective: ["world"], effective_error: null });
      expect(body.agents.some((a) => a.auth_type === "oauth" && a.id === client_id)).toBe(true);

      // The Status page's poll needs names and usage only: no per-key resolve.
      const resolves = spy.mock.calls.length;
      const poll = (await (await call("/admin/api/agents?grants=0", authed()))!.json()) as { agents: Record<string, unknown>[] };
      expect(spy.mock.calls.length).toBe(resolves);
      const polled = poll.agents.find((a) => a.name === "pat-ok")!;
      expect(polled).toMatchObject({ auth_type: "api_key", source_id: "default", usage: { total_requests: 0 } });
      expect(polled).not.toHaveProperty("also_readable");
    } finally {
      logSpy.mockRestore();
      spy.mockRestore();
    }
  });

  it("agents view shows each token's grant the way the verifier reads it", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO members (id) VALUES ('alice')`);
    for (const id of ["acme", "team-docs"]) await registerSource(e, { id, kind: "other", pathPrefix: `/${id}` });
    await e.query(`INSERT INTO groups (id) VALUES ('team')`);
    await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ('team', 'alice')`);
    // alice's group may use two collections, one holding acme and one holding team-docs.
    for (const [id, src] of [["acme-only", "acme"], ["docs", "team-docs"]] as const) {
      await collect(e, id, [src], { visibility: "restricted", grants: [{ kind: "group", id: "team" }] });
    }
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, member_id, profile, tool_surface, min_trust, budget_usd_per_day, grant_revision)
       VALUES ('pat-array', 'h-array', ARRAY['read'], '{"source_id":["acme","shared"],"takes_holders":["alice"]}'::jsonb,
               'alice', 'reader', 'starter', 'member', 2.50, 3)`,
    );
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('pat-scalar', 'h-scalar', ARRAY['read','write'], '{"source_id":"acme"}'::jsonb)`,
    );
    await e.query(`INSERT INTO access_tokens (name, token_hash) VALUES ('pat-null', 'h-null')`);
    // pat-array reads both sources of its group's collection; pat-scalar reads what its grant names.
    await readsExactly(e, { kind: "token", id: "pat-array" }, ["acme", "team-docs"]);
    await readsExactly(e, { kind: "token", id: "pat-scalar" }, ["acme"]);
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, revoked_at) VALUES ('pat-revoked', 'h-revoked', ARRAY[]::text[], '{"source_id":"acme"}'::jsonb, now())`,
    );
    const reg = await call("/admin/api/register-client", authed({ method: "POST", body: JSON.stringify({ name: "agent-g" }) }));
    const { client_id } = (await reg!.json()) as { client_id: string };

    const body = (await (await call("/admin/api/agents", authed()))!.json()) as { agents: Record<string, unknown>[] };
    const pat = (name: string) => body.agents.find((a) => a.auth_type === "api_key" && a.name === name)!;
    expect(pat("pat-array")).toMatchObject({
      scope: "read", source_id: "acme", federated_read: ["acme", "shared"], redirect_uris: null, tenant_mode: null,
      grant_revision: 3, member_id: "alice", profile: "reader", tool_surface: "starter", min_trust: "member",
      budget_usd_per_day: 2.5, takes_holders: ["alice"], status: "active",
      // pat-array's collections also hold team-docs; acme its grant names already.
      also_readable: ["team-docs"], takes_holders_effective: ["alice"], effective_error: null,
    });
    expect(pat("pat-scalar")).toMatchObject({
      scope: "read write", source_id: "acme", federated_read: ["acme"], member_id: null, tool_surface: "full",
      min_trust: null, budget_usd_per_day: null, takes_holders: null,
      // No holder list stored: a remote call under it sees the world holder only.
      also_readable: [], takes_holders_effective: ["world"], effective_error: null,
    });
    // No recorded grant: the verifier pins it to 'default' with read+write.
    expect(pat("pat-null")).toMatchObject({ scope: "read write", source_id: "default", federated_read: ["default"] });
    // A revoked token still lists its grant; a recorded empty scope set stays empty.
    expect(pat("pat-revoked")).toMatchObject({
      status: "revoked", scope: "", source_id: "acme", also_readable: null, takes_holders_effective: null,
      effective_error: "Credential revoked",
    });

    const oauth = body.agents.find((a) => a.auth_type === "oauth" && a.id === client_id)!;
    expect(Object.keys(oauth).sort()).toEqual([
      "auth_type", "created_at", "federated_read", "grant_revision", "grant_types", "id", "name", "redirect_uris",
      "scope", "source_id", "status", "tenant_mode", "token_ttl", "usage",
    ]);
  });
});

describe("admin-api observability endpoints", () => {
  it("agents/spend reports today's spend + pending vs cap", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO oauth_clients (client_id, client_name, budget_usd_per_day) VALUES ('c1','Client One',1.00)`);
    await e.query(`INSERT INTO mcp_spend_log (client_id, operation, spend_cents) VALUES ('c1', 'think', 50)`);
    await e.query(`INSERT INTO mcp_spend_reservations (reservation_id, client_id, estimated_cents, model, provider, status, expires_at) VALUES ('r1', 'c1', 20, 'm', 'p', 'pending', now() + interval '1 hour')`);
    // A call of yesterday whose outcome is unknown: its hold outlives the day it counts for.
    await e.query(`INSERT INTO mcp_spend_reservations (reservation_id, client_id, estimated_cents, model, provider, status, created_at, expires_at) VALUES ('r0', 'c1', 30, 'm', 'p', 'pending', now() - interval '1 day', now() + interval '1 hour')`);
    const r = await call("/admin/api/agents/spend", authed());
    const body = (await r!.json()) as { agents: Record<string, unknown>[] };
    const row = body.agents.find((a) => a.client_id === "c1")!;
    expect(Number(row.spent_cents_today)).toBe(50);
    expect(Number(row.pending_cents)).toBe(20);
    expect(Number(row.cap_usd_per_day)).toBe(1);
  });

  it("requests filters by operation and returns redacted params", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO mcp_request_log (operation, status, params) VALUES ('search','success','{"q":"hi"}'::jsonb)`);
    await e.query(`INSERT INTO mcp_request_log (operation, status) VALUES ('page_put','success')`);
    const r = await call("/admin/api/requests?operation=search", authed());
    const body = (await r!.json()) as { rows: Record<string, unknown>[]; total: number };
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]?.operation).toBe("search");
    expect(body.rows[0]?.params).toBeTruthy();
    expect(body.total).toBe(1);
  });

  // Value: protects=an app is shown and found by the name its owner gave it; fails_when=only the client id is sent, or only the id finds its calls.
  it("requests name the app that called, and are found by that name or by its id", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('mcp_9f2c','Desk Assistant')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('mcp_9f2c','mcp_9f2c','search','success'), ('laptop','laptop','search','success')`);
    type Page = { rows: Array<{ agent_name: string; app_name: string | null }>; total: number };
    const page = async (agent: string) => (await (await call(`/admin/api/requests?agent=${encodeURIComponent(agent)}`, authed()))!.json()) as Page;
    for (const typed of ["Desk Assistant", "desk assistant", "mcp_9f2c"]) {
      const found = await page(typed);
      expect(found.total).toBe(1);
      expect(found.rows[0]).toMatchObject({ agent_name: "mcp_9f2c", app_name: "Desk Assistant" });
    }
    expect((await page("laptop")).rows[0]).toMatchObject({ agent_name: "laptop", app_name: null });
  });

  // Value: protects=a key can be renamed in Admin and every list then says the new name; fails_when=the rename changes what the log and the grants refer to, or a list keeps the old name.
  it("a renamed key shows its new name and stays the same key", async () => {
    const e = storage.engine();
    await call("/admin/api/api-keys", { ...authed(), method: "POST", body: JSON.stringify({ name: "second", source: "default" }) });
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('second','second','search','success')`);
    const rename = async (body: unknown) => (await call("/admin/api/api-keys/rename", { ...authed(), method: "POST", body: JSON.stringify(body) }))!;
    for (const label of ["", " ", 7, "x".repeat(101)]) expect((await rename({ name: "second", label })).status).toBe(400);
    expect((await rename({ name: "nobody", label: "Work Mac" })).status).toBe(404);
    expect(await (await rename({ name: "second", label: " Work  Mac " })).json()).toMatchObject({ ok: true, label: "Work Mac" });
    const { agents } = (await (await call("/admin/api/agents", authed()))!.json()) as { agents: Array<Record<string, unknown>> };
    expect(agents.find((a) => a["name"] === "second")).toMatchObject({ display_name: "Work Mac" });
    const log = (await (await call("/admin/api/requests?agent=work%20mac", authed()))!.json()) as { rows: Array<Record<string, unknown>> };
    expect(log.rows).toMatchObject([{ agent_name: "second", app_name: "Work Mac" }]);
    expect((await e.query(`SELECT name, display_name FROM access_tokens WHERE display_name IS NOT NULL`)).rows).toEqual([{ name: "second", display_name: "Work Mac" }]);

    // Two old keys of one name: only the one asked for gets the new name, and the record says which.
    const twins = (await e.query<{ id: string }>(`INSERT INTO access_tokens (name, token_hash) VALUES ('old', 'o1'), ('old', 'o2') RETURNING id::text AS id`)).rows.map((r) => r.id);
    const vague = await rename({ name: "old", label: "Desk" });
    expect([vague.status, ((await vague.json()) as { error: string }).error]).toEqual([409, "name_not_unique"]);
    expect((await rename({ name: "old", id: 7, label: "Desk" })).status).toBe(400);
    expect((await rename({ name: "second", id: twins[1], label: "Desk" })).status).toBe(404);
    expect((await rename({ name: "old", id: twins[1], label: "Desk" })).status).toBe(200);
    expect((await e.query(`SELECT id::text AS id, display_name FROM access_tokens WHERE name = 'old' ORDER BY token_hash`)).rows)
      .toEqual([{ id: twins[0], display_name: null }, { id: twins[1], display_name: "Desk" }]);
    expect((await e.query(`SELECT credential, reason FROM admin_auth_events WHERE event = 'key.renamed' ORDER BY id DESC LIMIT 1`)).rows)
      .toEqual([{ credential: "old", reason: `key ${twins[1]} -> Desk` }]);
  });

  // Value: protects=a key carries the name the person typed, and two keys never share one; fails_when=the label is not kept, a taken one is accepted, or a new key takes over the log name of a renamed one.
  it("a key made with a label shows it, and the log name is free for it alone", async () => {
    const e = storage.engine();
    const make = async (body: unknown) => (await call("/admin/api/api-keys", { ...authed(), method: "POST", body: JSON.stringify(body) }))!;
    for (const label of ["", " ", 7, "x".repeat(101)]) expect((await make({ label })).status).toBe(400);
    const first = await (await make({ label: " Desk  Mac " })).json() as Record<string, unknown>;
    expect(first).toMatchObject({ ok: true, name: "Desk Mac", label: "Desk Mac" });
    expect((await make({ label: "Desk Mac" })).status).toBe(400);
    await call("/admin/api/api-keys/rename", { ...authed(), method: "POST", body: JSON.stringify({ name: "Desk Mac", label: "Old Mac" }) });
    const second = await (await make({ label: "Desk Mac" })).json() as { name: string; label: string };
    expect(second.label).toBe("Desk Mac");
    expect(second.name).toMatch(/^Desk Mac-[0-9a-f]{6}$/);
    expect((await e.query(`SELECT name, display_name FROM access_tokens WHERE display_name IS NOT NULL ORDER BY id`)).rows)
      .toEqual([{ name: "Desk Mac", display_name: "Old Mac" }, { name: second.name, display_name: "Desk Mac" }]);
  });

  // Value: protects=Home and the page list say how much there is; fails_when=a deleted page or a forgotten fact counts, or the types do not add up to the total.
  it("numbers counts the pages of each type and the facts", async () => {
    const e = storage.engine();
    const numbers = async () => (await (await call("/admin/api/numbers", authed()))!.json()) as { types: Array<{ type: string | null; pages: number }>; total: number; facts: number };
    const before = await numbers();
    await e.query(`INSERT INTO pages (slug, title, type, markdown_body, content_hash, deleted_at) VALUES ('n/a', 'A', 'connector-file', '', 'a', NULL), ('n/b', 'B', 'connector-file', '', 'b', NULL), ('n/c', 'C', 'note', '', 'c', NULL), ('n/d', 'D', 'connector-file', '', 'd', now())`);
    await e.query(`INSERT INTO entity_facts (entity_slug, fact, source_id, forgotten_at) VALUES ('people/ada','likes tea','default',NULL), ('people/ada','lived abroad','default',now())`);
    const after = await numbers();
    expect([after.total - before.total, after.facts - before.facts]).toEqual([3, 1]);
    expect(after.types.find((t) => t.type === "connector-file")!.pages).toBe(2);
    expect(after.types.reduce((sum, t) => sum + t.pages, 0)).toBe(after.total);
  });

  // Value: protects=the finder on Facts names who has facts but no page; fails_when=only pages are found, or a forgotten fact counts.
  it("subjects names what the facts are about, with how many", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO entity_facts (entity_slug, fact, source_id, forgotten_at) VALUES ('people/zoe-quill','likes tea','default',NULL), ('people/zoe-quill','plays chess','default',NULL), ('people/zoe-quill','lived abroad','default',now())`);
    const found = async (q: string) => ((await (await call(`/admin/api/subjects?q=${encodeURIComponent(q)}`, authed()))!.json()) as { subjects: unknown }).subjects;
    expect(await found("zoe")).toEqual([{ slug: "people/zoe-quill", facts: 2 }]);
    expect(await found("")).toEqual([]);
  });

  it("stats + health-indicators return auth rollups", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('c2','C2')`);
    await e.query(`INSERT INTO mcp_request_log (operation, status) VALUES ('x','error')`);
    const stats = (await (await call("/admin/api/stats", authed()))!.json()) as Record<string, number>;
    expect(stats.connected_agents).toBeGreaterThanOrEqual(1);
    expect(stats.requests_today).toBeGreaterThanOrEqual(1);
    const hi = (await (await call("/admin/api/health-indicators", authed()))!.json()) as Record<string, number>;
    expect(hi.error_rate_24h).toBeGreaterThan(0);
  });

  // Value: protects=Home and Status warn about app access only when it really ends and the owner can act; fails_when=an access
  // token the app renews itself, a dead sign-in or a short-lived credential counts, or a real end is missed; why_new=the count
  // had no test and warned whenever an app was in use; seam=none
  describe("access that ends within 7 days", () => {
    const DAY = 86_400;
    const client = (id: string, deleted = false) => storage.engine().query(
      `INSERT INTO oauth_clients (client_id, client_name, deleted_at) VALUES ($1, $1, CASE WHEN $2::boolean THEN now() END)`, [id, deleted]);
    /** A token issued `age` days ago for `life` days. */
    const token = (id: string, type: "access" | "refresh", age: number, life: number, over: { revoked?: boolean; grant?: string } = {}) => storage.engine().query(
      `INSERT INTO oauth_tokens (token_hash, token_type, client_id, created_at, expires_at, revoked_at, grant_bound, grant_id)
       VALUES ($1, $2, $3, now() - $4::float8 * interval '1 second', extract(epoch FROM now())::bigint + $5::bigint, CASE WHEN $6::boolean THEN now() END, $7::text IS NOT NULL, $7)`,
      [crypto.randomUUID(), type, id, age * DAY, Math.round((life - age) * DAY), over.revoked ?? false, over.grant ?? null]);
    const key = (name: string, age: number, life: number | null, revoked = false) => storage.engine().query(
      `INSERT INTO access_tokens (name, token_hash, created_at, expires_at, revoked_at)
       VALUES ($1, $1, now() - $2::float8 * interval '1 day', now() + $3::float8 * interval '1 day', CASE WHEN $4::boolean THEN now() END)`,
      [name, age, life === null ? null : life - age, revoked]);
    const ending = async () => ((await (await call("/admin/api/health-indicators", authed()))!.json()) as { access_ending_7d: number }).access_ending_7d;

    it("is 0 for an app in use: its access token ends in an hour, its refresh token in 30 days", async () => {
      await client("in-use");
      await token("in-use", "access", 0, 1 / 24);
      await token("in-use", "refresh", 0, 30);
      // An app that mints its own tokens has nothing to renew.
      await client("machine");
      await token("machine", "access", 0, 1 / 24);
      expect(await ending()).toBe(0);
    });

    it("counts an app once when its newest sign-in is almost over", async () => {
      await client("unused");
      await token("unused", "refresh", 26, 30);
      await token("unused", "refresh", 24, 30);
      expect(await ending()).toBe(1);
      // Signed in again: the older ones no longer matter.
      await token("unused", "refresh", 0, 30);
      expect(await ending()).toBe(0);
    });

    it("leaves out sign-ins that are over, revoked, of a removed app, or short by design", async () => {
      for (const id of ["over", "revoked", "short", "grant-revoked"]) await client(id);
      await client("removed", true);
      await token("over", "refresh", 31, 30);
      await token("revoked", "refresh", 25, 30, { revoked: true });
      await token("removed", "refresh", 25, 30);
      await token("short", "refresh", 0, 1);
      await storage.engine().query(
        `INSERT INTO oauth_enrollments (id, code_hash, source_id, federated_read, expires_at, used_at, revoked_at) VALUES ('g1', 'h1', 'default', '{}', now(), now(), now())`);
      await token("grant-revoked", "refresh", 25, 30, { grant: "g1" });
      expect(await ending()).toBe(0);
    });

    it("counts an app key with an end date, not a worker token made for a short job", async () => {
      await key("no-end", 100, null);
      await key("worker", 0, 1 / 24);
      await key("ending-revoked", 85, 90, true);
      await key("far", 1, 90);
      expect(await ending()).toBe(0);
      await key("ending", 85, 90);
      expect(await ending()).toBe(1);
    });

    it("leaves out what the verifier refuses: a key or sign-in of a disabled or removed member", async () => {
      const e = storage.engine();
      await e.query(`INSERT INTO members (id, status, removed_at) VALUES ('ada', 'enabled', NULL), ('ben', 'disabled', NULL), ('cleo', 'removed', now())`);
      for (const member of ["ben", "cleo"]) {
        await key(`key-${member}`, 85, 90);
        await e.query(`UPDATE access_tokens SET member_id = $1 WHERE name = $2`, [member, `key-${member}`]);
        await client(`app-${member}`);
        await e.query(`UPDATE oauth_clients SET member_id = $1 WHERE client_id = $2`, [member, `app-${member}`]);
        await token(`app-${member}`, "refresh", 25, 30);
      }
      // One connector for several people: each sign-in belongs to the member its enrollment names.
      await client("shared");
      for (const member of ["ada", "ben"]) {
        await e.query(
          `INSERT INTO oauth_enrollments (id, code_hash, source_id, federated_read, expires_at, used_at, member_id) VALUES ($1, $1, 'default', '{}', now(), now(), $2)`, [`grant-${member}`, member]);
      }
      await token("shared", "refresh", 25, 30, { grant: "grant-ben" });
      expect(await ending()).toBe(0);
      await token("shared", "refresh", 26, 30, { grant: "grant-ada" });
      expect(await ending()).toBe(1);
      // Ben's newer sign-in does not hide that Ada's is about to end.
      await token("shared", "refresh", 0, 30, { grant: "grant-ben" });
      expect(await ending()).toBe(1);

      // Where every credential must belong to a member, one that names none works no more either.
      await key("no-member", 85, 90);
      expect(await ending()).toBe(2);
      const before = process.env.MEMRAIN_REQUIRE_MEMBER;
      process.env.MEMRAIN_REQUIRE_MEMBER = "1";
      try {
        expect(await ending()).toBe(1);
      } finally {
        if (before === undefined) delete process.env.MEMRAIN_REQUIRE_MEMBER;
        else process.env.MEMRAIN_REQUIRE_MEMBER = before;
      }
    });
  });
});

describe("admin tool route", () => {
  const TOOL = "/admin/api/tool";
  const json = { "content-type": "application/json" };
  const post = (body: unknown, headers: Record<string, string> = json): RequestInit =>
    authed({ method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers });
  const tool = (name: string, args?: Record<string, unknown>, extra?: Pick<AdminApiDeps, "toolLimiter" | "embedQuery">) =>
    call(TOOL, post(args === undefined ? { name } : { name, arguments: args }), {
      embedQuery: deterministicEmbedQuery,
      ...extra,
    });
  const seedPage = async (slug: string, body = "Alice works on the graph explorer.") => {
    const r = await dispatchTool(storage, { name: "page_put", arguments: { slug, markdown_body: body } });
    expect(r.isError).toBeFalsy();
  };
  const seedDoc = async (id: string, text: string) => {
    await writeDocumentTransaction(
      storage,
      { documentId: id, sourcePath: `/${id}.md`, title: id, frontmatter: {}, embeddingModel: "deterministic-test" },
      [{ text, entities: [], embedding: deterministicEmbed(text) }],
    );
  };
  const withEnv = async (vars: Record<string, string>, run: () => Promise<void>) => {
    const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      await run();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const logRows = async (op: string, want: number) => {
    let rows: { agent_name: string | null; token_name: string | null; status: string }[] = [];
    for (let i = 0; i < 20; i++) {
      rows = (
        await storage.engine().query<{ agent_name: string | null; token_name: string | null; status: string }>(
          "SELECT agent_name, token_name, status FROM mcp_request_log WHERE operation = $1 ORDER BY id",
          [op],
        )
      ).rows;
      if (rows.length >= want) break;
      await Bun.sleep(50);
    }
    return rows;
  };

  it("B-T1 401s without a session and 403s a cross-origin POST", async () => {
    expect((await call(TOOL, { method: "POST", body: "{}", headers: json }))?.status).toBe(401);
    const cross = await call(TOOL, post({ name: "get_tags", arguments: { slug: "a" } }, { ...json, origin: "http://evil.example" }));
    expect(cross?.status).toBe(403);
  });

  it("B-T2 405s a GET", async () => {
    const r = await call(TOOL, authed());
    expect(r?.status).toBe(405);
    expect(await r!.json()).toEqual({ ok: false, error: "method_not_allowed" });
  });

  it("B-T3 accepts only the exact application/json media type", async () => {
    const body = { name: "get_tags", arguments: { slug: "notes/a" } };
    expect((await call(TOOL, post(body, {})))?.status).toBe(415);
    expect((await call(TOOL, post(body, { "content-type": "text/plain" })))?.status).toBe(415);
    const tricky = await call(TOOL, post(body, { "content-type": "text/plain; application/json" }));
    expect(tricky?.status).toBe(415);
    expect(await tricky!.json()).toEqual({ ok: false, error: "unsupported_media_type" });
    await seedPage("notes/a");
    const ok = await call(TOOL, post(body, { "content-type": "Application/JSON; charset=utf-8" }));
    expect(ok?.status).toBe(200);
  });

  it("B-T4 413s a declared or streamed body over the cap", async () => {
    const declared = await call(TOOL, post("{}", { ...json, "content-length": "20000" }));
    expect(declared?.status).toBe(413);
    const big = new TextEncoder().encode(`{"name":"get_tags","arguments":{"slug":"${"a".repeat(20_000)}"}}`);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < big.length; i += 4096) c.enqueue(big.slice(i, i + 4096));
        c.close();
      },
    });
    const streamed = await call(TOOL, authed({ method: "POST", body: stream, headers: json, duplex: "half" } as RequestInit));
    expect(streamed?.status).toBe(413);
  });

  it("B-T5 400s a malformed request body", async () => {
    const invalidJson = await call(TOOL, post("{nope", json));
    expect(invalidJson?.status).toBe(400);
    expect(((await invalidJson!.json()) as { error: string }).error).toBe("invalid_json");
    for (const body of [{ name: "get_tags", arguments: [] }, { name: "get_tags", arguments: null }, { name: 7 }, [], "str", null]) {
      const r = await call(TOOL, post(JSON.stringify(body)));
      expect(r?.status).toBe(400);
      expect(((await r!.json()) as { error: string }).error).toBe("invalid_request");
    }
  });

  it("B-T6 refuses every tool off the allowlist, prototype names included", async () => {
    for (const name of ["think", "jobs_submit", "jobs_cancel", "page_put", "query", "Search", "search ", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const r = await tool(name, {});
      expect(r?.status).toBe(403);
      expect(await r!.json()).toEqual({ ok: false, error: "tool_not_allowed" });
    }
  });

  it("B-T6 allowlist holds 16 read tools, the two tag writes and the owner's reveal_secret", () => {
    expect([...ADMIN_TOOLS].sort()).toEqual([
      "add_tag", "chronicle_day", "chronicle_on_this_day", "chronicle_since", "entity_facts", "entity_recall",
      "entity_timeline", "fact_supersessions", "get_links", "get_tags", "graph_neighbors", "page_get",
      "page_list", "page_versions", "recall", "remove_tag", "resolve_slugs", "reveal_secret", "search",
    ]);
    for (const name of ADMIN_TOOLS) {
      const op = OPERATIONS.find((o) => o.name === name);
      expect(op).toBeDefined();
      if (name === "add_tag" || name === "remove_tag") expect(op!.scope).toBe("write");
      else if (name === "reveal_secret") expect(op!.scope).toBe("admin");
      else expect(op!.scope).toBeUndefined();
    }
  });

  it("B-T7 sanitiser keeps listed keys, clamps numbers and drops the rest", () => {
    const s = sanitizeAdminToolArgs("search", { q: "alice", k: 1000, offset: -5, mode: "tokenmax", expand: true, explain: true, token_budget: 5 });
    expect(s).toEqual({ ok: true, args: { q: "alice", k: 20, offset: 0 } });
    // One more than the graph draws: how it knows that there are more.
    expect(sanitizeAdminToolArgs("graph_neighbors", { slug: "a", limit: GRAPH_VIEW_LIMIT + 1 })).toEqual({ ok: true, args: { slug: "a", limit: GRAPH_VIEW_LIMIT + 1 } });
    expect(sanitizeAdminToolArgs("search", { q: "a", k: 3.9 })).toEqual({ ok: true, args: { q: "a", k: 3 } });
    expect(sanitizeAdminToolArgs("search", { q: "a", k: Number.NaN })).toEqual({ ok: true, args: { q: "a" } });
    expect(sanitizeAdminToolArgs("entity_recall", { slug: "people/alice", mode: "tokenmax", redact_body: false })).toEqual({
      ok: true,
      args: { slug: "people/alice" },
    });
    const proto = sanitizeAdminToolArgs("search", JSON.parse("{\"__proto__\":{\"polluted\":1},\"q\":\"x\"}") as Record<string, unknown>);
    expect(proto.ok).toBe(true);
    if (proto.ok) {
      expect(Object.hasOwn(proto.args, "__proto__")).toBe(false);
      expect(Object.getPrototypeOf(proto.args)).toBe(Object.prototype);
      expect((proto.args as Record<string, unknown>)["polluted"]).toBeUndefined();
    }
    const long = sanitizeAdminToolArgs("page_get", { slug: "a".repeat(600) });
    expect(long.ok).toBe(false);
    expect(sanitizeAdminToolArgs("page_list", { limit: "5", include_deleted: true })).toEqual({ ok: true, args: {} });
    expect(sanitizeAdminToolArgs("page_list", { sort: "random", limit: 500 })).toEqual({ ok: true, args: { limit: 50 } });
    const meetings = { kind: "meeting", recorded_by: "voicenotes", cursor: "c".repeat(PAGE_LIST_CURSOR_MAX), limit: 50 };
    expect(sanitizeAdminToolArgs("page_list", meetings)).toEqual({ ok: true, args: meetings });
    expect(["emails", null, "", []].map((group) => sanitizeAdminToolArgs("page_list", { group }))).toEqual([{ ok: true, args: { group: "emails" } }, ...Array(3).fill({ ok: true, args: {} })]);
    // A filter the server does not know must not widen the list; a connected app is refused the same way.
    for (const [name, wrong] of [["page_list", { group: "every" }], ["page_list", { group: 42 }], ["page_list", { group: ["emails"] }], ["page_list", { kind: "wrong" }], ["page_list", { recorded_by: "nobody" }], ["search", { q: "a", kind: "wrong" }]] as const) {
      const said = sanitizeAdminToolArgs(name, wrong);
      expect([JSON.stringify(wrong), said.ok, said.ok ? "" : said.error]).toEqual([JSON.stringify(wrong), false, expect.stringContaining("must be one of: ")]);
    }
    expect(sanitizeAdminToolArgs("search", { q: "a", kind: "meeting" })).toEqual({ ok: true, args: { q: "a", kind: "meeting" } });
    expect(sanitizeAdminToolArgs("page_get", { slug: "a", fuzzy: "yes", include_deleted: true })).toEqual({ ok: true, args: { slug: "a" } });
    expect(sanitizeAdminToolArgs("recall", { id: "42" })).toEqual({ ok: true, args: { id: 42 } });
    expect(sanitizeAdminToolArgs("recall", { id: "0x2a" })).toEqual({ ok: true, args: {} });
    expect(sanitizeAdminToolArgs("recall", { id: 0 })).toEqual({ ok: true, args: { id: 1 } });
    // A marker's fingerprint is `k:` and 16 hex digits.
    const marker = { slug: "a", fingerprint: `k:${"0a".repeat(8)}` };
    expect(sanitizeAdminToolArgs("reveal_secret", marker)).toEqual({ ok: true, args: marker });
    expect(sanitizeAdminToolArgs("chronicle_day", { date: "2026-10-01", narrative: true })).toEqual({ ok: true, args: { date: "2026-10-01" } });
  });

  // Value: protects=the Meetings page naming who recorded each meeting and reading on past its first page;
  // fails_when=the route drops kind, recorded_by or cursor, and every meeting reads "Written by hand";
  // why_new=the page's own arguments were tested against a mock only; seam=none
  it("B-T7 lists meetings with their recorder, one page after another", async () => {
    for (const day of ["01", "02"]) await seedPage(`voicenotes/2026-10-${day}-panel`);
    await seedPage("notes/no-meeting");
    const list = async (args: Record<string, unknown>) => {
      const r = await tool("page_list", { kind: "meeting", ...args });
      expect(r?.status).toBe(200);
      return ((await r!.json()) as { data: { pages: { slug: string; recorded_by: string | null }[]; next_cursor?: string | null } }).data;
    };
    const first = await list({ recorded_by: "voicenotes", limit: 1 });
    const second = await list({ recorded_by: "voicenotes", limit: 1, cursor: first.next_cursor });
    expect([...first.pages, ...second.pages].map((p) => [p.slug, p.recorded_by]).sort()).toEqual([["voicenotes/2026-10-01-panel", "voicenotes"], ["voicenotes/2026-10-02-panel", "voicenotes"]]);
    expect((await list({ recorded_by: "hand" })).pages).toEqual([]);
  });

  it("B-T7 rejects an over-long string through the route", async () => {
    const r = await tool("get_tags", { slug: "a".repeat(600) });
    expect(r?.status).toBe(400);
    expect(((await r!.json()) as { error: string }).error).toBe("invalid_arguments");
  });

  it("B-T8 strips include_deleted even with LENIENT args on", async () => {
    await seedPage("notes/gone");
    const del = await dispatchTool(storage, { name: "page_delete", arguments: { slug: "notes/gone" } });
    expect(del.isError).toBeFalsy();
    await withEnv({ MEMRAIN_MCP_LENIENT_ARGS: "1" }, async () => {
      const r = await tool("page_list", { include_deleted: true });
      expect(r?.status).toBe(200);
      const body = (await r!.json()) as { data: { pages: { slug: string }[] } };
      expect(body.data.pages.map((p) => p.slug)).not.toContain("notes/gone");
    });
  });

  it("B-T9 returns the page without _meta even with hot-memory meta on", async () => {
    await seedPage("people/alice");
    await storage.engine().query(
      `INSERT INTO entity_facts (entity_slug, fact, kind, source_id) VALUES ('people/alice', 'likes graphs', 'fact', 'default')`,
    );
    await withEnv({ MEMRAIN_HOT_MEMORY_META: "1" }, async () => {
      __resetHotMemoryMetaCacheForTests();
      const control = await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/alice" } });
      expect(control._meta).toBeDefined();
      const panel = await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/alice" } }, { adminPanel: true });
      expect(panel._meta).toBeUndefined();
      const r = await tool("page_get", { slug: "people/alice" });
      expect(r?.status).toBe(200);
      const body = (await r!.json()) as Record<string, unknown> & { ok: boolean; data: { ok: boolean; page: { slug: string } } };
      expect(body.ok).toBe(true);
      expect(body.data.ok).toBe(true);
      expect(body.data.page.slug).toBe("people/alice");
      expect(Object.keys(body).sort()).toEqual(["data", "ok"]);
      expect(JSON.stringify(body)).not.toContain("brain_hot_memory");
    });
    __resetHotMemoryMetaCacheForTests();
  });

  it("B-T10 panel page_get leaves last_retrieved_at alone; MCP page_get bumps it", async () => {
    await seedPage("notes/touch");
    const read = async () =>
      (await storage.engine().query<{ t: string | null }>("SELECT last_retrieved_at::text AS t FROM pages WHERE slug = 'notes/touch'")).rows[0]?.t ?? null;
    expect(await read()).toBeNull();
    expect((await tool("page_get", { slug: "notes/touch" }))?.status).toBe(200);
    expect(await read()).toBeNull();
    await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/touch" } }, {});
    expect(await read()).not.toBeNull();
  });

  it("B-T11 page_list rows carry no body or compiled truth", async () => {
    await seedPage("notes/listed");
    const r = await tool("page_list", { limit: 10 });
    expect(r?.status).toBe(200);
    const body = (await r!.json()) as { data: { pages: Record<string, unknown>[] } };
    expect(body.data.pages.length).toBeGreaterThan(0);
    for (const row of body.data.pages) {
      expect(row).not.toHaveProperty("markdown_body");
      expect(row).not.toHaveProperty("compiled_truth");
      expect(typeof row.slug).toBe("string");
    }
  });

  it("B-T12 maps tool errors to 422 without leaking raw text", async () => {
    const missing = await tool("page_get", {});
    expect(missing?.status).toBe(422);
    expect(((await missing!.json()) as { error: string }).error).toBe("invalid_params");
    const unknown = await tool("page_get", { slug: "notes/never-written" });
    expect(unknown?.status).toBe(422);
    expect(((await unknown!.json()) as { error: string }).error).toBe("not_found");
    // A plain-text failure (not an envelope) is reduced to a constant code.
    const plain = await tool("page_get", { slug: "Bad Slug!" });
    expect(plain?.status).toBe(422);
    expect(await plain!.json()).toEqual({ ok: false, error: "tool_error" });
  });

  it("B-T13 writes an audit row as admin-panel with no token name, flag off", async () => {
    const prev = process.env.MEMRAIN_REQUEST_LOG_DB;
    delete process.env.MEMRAIN_REQUEST_LOG_DB;
    try {
      await seedPage("notes/audited");
      expect((await tool("page_get", { slug: "notes/audited" }))?.status).toBe(200);
      expect((await tool("page_get", { slug: "notes/nope" }))?.status).toBe(422);
      const rows = await logRows("page_get", 2);
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.agent_name === "admin-panel" && r.token_name === null)).toBe(true);
      expect(rows.map((r) => r.status)).toEqual(["success", "error"]);
    } finally {
      if (prev !== undefined) process.env.MEMRAIN_REQUEST_LOG_DB = prev;
    }
  });

  it("B-T13c audits refused calls: unknown tool, bad arguments, rate limit", async () => {
    const prev = process.env.MEMRAIN_REQUEST_LOG_DB;
    delete process.env.MEMRAIN_REQUEST_LOG_DB;
    try {
      expect((await tool("page_put", { slug: "x" }))?.status).toBe(403);
      expect((await tool("search", { q: "x".repeat(5000) }))?.status).toBe(400);
      const toolLimiter = new RateLimiter({ capacity: 0, refillPerSecond: 0 });
      expect((await tool("search", { q: "alice" }, { toolLimiter }))?.status).toBe(429);
      expect((await logRows("page_put", 1)).map((r) => [r.agent_name, r.status])).toEqual([["admin-panel", "error"]]);
      expect((await logRows("search", 2)).map((r) => r.status)).toEqual(["error", "error"]);
    } finally {
      if (prev !== undefined) process.env.MEMRAIN_REQUEST_LOG_DB = prev;
    }
  });

  // Value: protects=a list of long pages opens in the panel; fails_when=page_list reads the bodies it does not show and
  // 50 transcripts pass the response cap, so Meetings shows an error; why_new=seen on a live brain; seam=none
  it("lists pages whose bodies together pass the response cap", async () => {
    for (const n of [1, 2]) await seedPage(`voicenotes/2026-10-0${n}-long`, "word ".repeat(ADMIN_TOOL_RESPONSE_CAP / 8));
    const r = await tool("page_list", { kind: "meeting", slug_prefix: "voicenotes/2026-10-0", limit: 50 });
    expect(r?.status).toBe(200);
    const { data } = await r!.json() as { data: { pages: Record<string, unknown>[] } };
    expect(data.pages.filter((p) => String(p["slug"]).endsWith("-long")).map((p) => [p["recorded_by"], "markdown_body" in p, "compiled_truth" in p])).toEqual([["voicenotes", false, false], ["voicenotes", false, false]]);
  });

  it("B-T13b logs an oversized result as an error, not a success", async () => {
    const prev = process.env.MEMRAIN_REQUEST_LOG_DB;
    delete process.env.MEMRAIN_REQUEST_LOG_DB;
    try {
      await seedPage("notes/huge", "word ".repeat(ADMIN_TOOL_RESPONSE_CAP / 4));
      const r = await tool("page_get", { slug: "notes/huge" });
      expect(r?.status).toBe(422);
      expect(await r!.json()).toEqual({ ok: false, error: "response_too_large" });
      const rows = await logRows("page_get", 1);
      expect(rows.map((row) => row.status)).toEqual(["error"]);
    } finally {
      if (prev !== undefined) process.env.MEMRAIN_REQUEST_LOG_DB = prev;
    }
  });

  it("B-T13d keeps the admin page-view body contract below its response cap", async () => {
    const body = "ordinary prose ".repeat(22_000);
    await putPage(storage, { slug: "notes/window-sized", markdown_body: body });
    const response = await tool("page_get", { slug: "notes/window-sized" });
    expect(response?.status).toBe(200);
    const { data } = await response!.json() as { data: { page: { markdown_body?: string; body_window?: string } } };
    expect(data.page.markdown_body).toBe(body);
    expect(data.page.body_window).toBeUndefined();
  });

  it("B-T14 rate-limits only the embedding calls", async () => {
    await seedPage("people/alice");
    const toolLimiter = new RateLimiter({ capacity: 1, refillPerSecond: 0 });
    expect((await tool("search", { q: "alice" }, { toolLimiter }))?.status).toBe(200);
    const limited = await tool("search", { q: "alice" }, { toolLimiter });
    expect(limited?.status).toBe(429);
    expect(limited!.headers.get("Retry-After")).toBe("2");
    expect(await limited!.json()).toEqual({ ok: false, error: "rate_limited", retry_after_s: 2 });
    expect((await tool("entity_recall", { slug: "people/alice", query: "graphs" }, { toolLimiter }))?.status).toBe(429);
    expect((await tool("entity_recall", { slug: "people/alice", query: "  " }, { toolLimiter }))?.status).toBe(200);
    expect((await tool("entity_recall", { slug: "people/alice" }, { toolLimiter }))?.status).toBe(200);
    expect((await tool("page_get", { slug: "people/alice" }, { toolLimiter }))?.status).toBe(200);
  });

  it("B-T14b a search the browser dropped skips its query embed", async () => {
    await seedDoc("doc_alice", "alice works on the graph explorer");
    let embeds = 0;
    const embedQuery = async (text: string) => {
      embeds++;
      return deterministicEmbedQuery(text);
    };
    const body = { name: "search", arguments: { q: "alice graph" } };
    const dropped = new AbortController();
    dropped.abort();
    const r = await call(TOOL, { ...post(body), signal: dropped.signal }, { embedQuery });
    expect(r?.status).toBe(499);
    expect(await r!.json()).toEqual({ ok: false, error: "client_aborted" });
    expect(embeds).toBe(0);
    expect((await call(TOOL, post(body), { embedQuery }))?.status).toBe(200);
    expect(embeds).toBe(1);
    // The entity page asks entity_recall with a topic, which embeds too.
    await seedPage("people/alice");
    const recall = { name: "entity_recall", arguments: { slug: "people/alice", query: "graphs" } };
    const gone = await call(TOOL, { ...post(recall), signal: dropped.signal }, { embedQuery });
    expect(gone?.status).toBe(499);
    expect(embeds).toBe(1);
    expect((await call(TOOL, post(recall), { embedQuery }))?.status).toBe(200);
    expect(embeds).toBe(2);
  });

  it("B-T15 search runs with every paid stage off under every paid env flag", async () => {
    await seedDoc("doc_alice", "alice works on the graph explorer");
    await withEnv(
      {
        MEMRAIN_INTENT_LLM: "1",
        MEMRAIN_GRAPH_RERANK: "1",
        MEMRAIN_RERANK: "1",
        MEMRAIN_QUERY_EXPANSION: "1",
        MEMRAIN_GRAPH_SIGNALS: "1",
        MEMRAIN_COSINE_RESCORE: "1",
        MEMRAIN_RELATIONAL_ARM: "1",
        MEMRAIN_SEARCH_MODE: "tokenmax",
      },
      async () => {
        const knobs = adminPanelSearchKnobs("who is alice");
        expect(knobs.intent).toBe("factual");
        const resolved = resolveSearchKnobs({ ...knobs });
        expect(resolved.rerankWanted).toBe(false);
        expect(resolved.graphRerankOn).toBe(false);
        expect(resolved.expansionEnabled).toBe(false);
        expect(resolved.graphSignalsOn).toBe(false);
        expect(resolved.cosineRescoreOn).toBe(false);
        expect(resolved.relationalArmOn).toBe(false);
        const r = await tool("search", { q: "alice graph explorer", mode: "tokenmax", expand: true });
        expect(r?.status).toBe(200);
        const body = (await r!.json()) as { ok: boolean; data: { ok: boolean; hits: unknown[]; meta?: { degraded: string[] } } };
        expect(body.data.ok).toBe(true);
        expect(body.data.hits.length).toBeGreaterThan(0);
        // Every paid stage books a reservation before it calls Bedrock, even one
        // that then fails for want of credentials.
        const booked = await storage.engine().query<{ n: number }>(
          `SELECT ((SELECT count(*) FROM mcp_spend_reservations) + (SELECT count(*) FROM mcp_spend_log))::int AS n`,
        );
        expect(booked.rows[0]?.n).toBe(0);
      },
    );
  });

  it("B-T16 panel searches are not captured as eval candidates", async () => {
    await seedDoc("doc_alice", "alice works on the graph explorer");
    const config = storage.config();
    expect(config).not.toBeNull();
    config!.evalCapture = { enabled: true };
    const count = async () =>
      Number((await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM eval_candidates")).rows[0]?.n ?? 0);
    expect((await tool("search", { q: "alice graph" }))?.status).toBe(200);
    expect(await count()).toBe(0);
    const control = await dispatchTool(storage, { name: "search", arguments: { q: "alice graph" } }, { embedQuery: deterministicEmbedQuery });
    expect(control.isError).toBeFalsy();
    expect(await count()).toBeGreaterThan(0);
  });

  it("B-T16b panel searches leave the query cache and search telemetry alone", async () => {
    await seedDoc("doc_alice", "alice works on the graph explorer");
    _resetTelemetryWriterForTest();
    const e = storage.engine();
    const counts = async () => {
      await getTelemetryWriter().flush();
      await new Promise((r) => setTimeout(r, 50));
      const r = await e.query<{ cache: number; tele: number }>(
        `SELECT (SELECT count(*) FROM query_cache)::int AS cache,
                (SELECT COALESCE(sum(count), 0) FROM search_telemetry)::int AS tele`,
      );
      return r.rows[0]!;
    };
    expect((await tool("search", { q: "alice graph" }))?.status).toBe(200);
    expect(await counts()).toEqual({ cache: 0, tele: 0 });
    const control = await dispatchTool(storage, { name: "search", arguments: { q: "alice graph" } }, { embedQuery: deterministicEmbedQuery });
    expect(control.isError).toBeFalsy();
    const after = await counts();
    expect(after.cache).toBeGreaterThan(0);
    expect(after.tele).toBeGreaterThan(0);
    _resetTelemetryWriterForTest();
  });

  it("B-T17 full-stats counts facts, entities and links", async () => {
    const r = await call("/admin/api/full-stats", authed());
    const body = (await r!.json()) as { counts: Record<string, unknown> };
    expect(typeof body.counts.facts).toBe("number");
    expect(typeof body.counts.entities).toBe("number");
    expect(typeof body.counts.links).toBe("number");
  });

  it("B-T18 panel log rows do not count as agent traffic or errors", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO mcp_request_log (agent_name, operation, status) VALUES (NULL, 'search', 'success')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('pat-a', 'admin-panel', 'search', 'success')`);
    const read = async () => ({
      stats: (await (await call("/admin/api/stats", authed()))!.json()) as Record<string, number>,
      hi: (await (await call("/admin/api/health-indicators", authed()))!.json()) as Record<string, number>,
    });
    const before = await read();
    expect(before.stats.requests_today).toBe(2);
    expect(before.hi.error_rate_24h).toBe(0);
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES (NULL, 'admin-panel', 'page_get', 'error')`);
    const after = await read();
    expect(after.stats.requests_today).toBe(before.stats.requests_today);
    expect(after.hi.error_rate_24h).toBe(0);
    // Handshakes and webhook deliveries are not agent calls either.
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('pat-a', 'pat', 'tools/list', 'error')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('pat-a', 'pat', 'webhook_ingest', 'error')`);
    const handshakes = await read();
    expect(handshakes.stats.requests_today).toBe(before.stats.requests_today);
    expect(handshakes.hi.error_rate_24h).toBe(0);
  });
});

describe("admin overview charts, graph hubs and onboarding", () => {
  const DAY = 86_400_000;
  const dayKey = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 10);
  const getJson = async <T>(path: string): Promise<T> => {
    const r = await call(path, authed());
    expect(r?.status).toBe(200);
    return (await r!.json()) as T;
  };
  const series = <T extends { day: string }>(rows: T[], daysAgo: number) => rows.find((r) => r.day === dayKey(daysAgo));
  const withEnv = async (vars: Record<string, string | undefined>, run: () => Promise<void>) => {
    const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await run();
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("timeseries rejects days outside 7, 30 and 90", async () => {
    for (const bad of ["0", "8", "367", "7.5", "abc", ""]) {
      const r = await call(`/admin/api/timeseries?days=${bad}`, authed());
      expect(r?.status).toBe(400);
      expect(await r!.json()).toEqual({ error: "days must be 7, 30 or 90" });
    }
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries");
    expect(body.days).toBe(30);
    expect(body.buckets).toHaveLength(30);
  });

  it("timeseries returns exactly N zero-filled UTC buckets on an empty brain", async () => {
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(body.days).toBe(7);
    expect(body.buckets).toHaveLength(7);
    expect([...body.buckets].sort()).toEqual(body.buckets);
    expect(body.buckets[6]).toBe(dayKey(0));
    expect(body.buckets[0]).toBe(dayKey(6));
    expect(body.since).toBe(`${dayKey(6)}T00:00:00.000Z`);
    for (const arr of [body.requests, body.searches, body.spend, body.content]) {
      expect(arr.map((r) => r.day)).toEqual(body.buckets);
    }
    expect(body.requests.every((r) => r.requests === 0 && r.errors === 0)).toBe(true);
    expect(body.searches.every((r) => r.searches === 0)).toBe(true);
    expect(body.spend.every((r) => r.usd === 0 && r.priced_calls === 0 && r.unpriced_calls === 0)).toBe(true);
    expect(body.content.every((r) => r.pages_created === 0 && r.page_edits === 0 && r.facts_added === 0)).toBe(true);
    const zero = { requests: 0, errors: 0, searches: 0, usd: 0, priced_calls: 0, unpriced_calls: 0, pages_created: 0, page_edits: 0, facts_added: 0 };
    expect(body.totals).toEqual(zero);
    expect(body.previous).toEqual(zero);
    expect(body.spend_models).toEqual([]);
    expect(body.top_tools).toEqual([]);
    expect(body.top_agents).toEqual([]);
    expect(body.request_log.rows_in_window).toBe(0);
    expect(body.corpus_now).toEqual({ pages: 0, facts: 0 });
  });

  it("timeseries counts agent requests by day and drops panel, handshake and webhook rows", async () => {
    const e = storage.engine();
    const row = (token: string | null, agent: string | null, op: string, status: string, ago: string) =>
      e.query(
        `INSERT INTO mcp_request_log (token_name, agent_name, operation, status, created_at)
         VALUES ($1, $2, $3, $4, now() - $5::interval)`,
        [token, agent, op, status, ago],
      );
    await row("pat-a", "pat", "search", "success", "0 seconds");
    await row("pat-a", "pat", "search", "success", "0 seconds");
    await row("pat-a", "pat", "page_get", "error", "0 seconds");
    await row("pat-x", "admin-panel", "page_get", "success", "0 seconds");
    await row("pat-a", "pat", "rate_limited", "error", "0 seconds");
    await row("pat-a", "pat", "search", "success", "2 days");
    await row("pat-a", "pat", "search", "success", "40 days");
    await row(null, "admin-panel", "search", "success", "0 seconds");
    await row("pat-a", "pat", "tools/list", "success", "0 seconds");
    await row("pat-a", "pat", "webhook_ingest", "success", "0 seconds");
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(series(body.requests, 0)).toEqual({ day: dayKey(0), requests: 5, errors: 2 });
    expect(series(body.requests, 2)).toEqual({ day: dayKey(2), requests: 1, errors: 0 });
    expect(body.requests.reduce((s, r) => s + r.requests, 0)).toBe(6);
    expect(body.totals.requests).toBe(6);
    expect(body.totals.errors).toBe(2);
    expect(body.request_log.rows_in_window).toBe(6);
    expect(body.top_tools).toEqual([
      { operation: "search", calls: 3, errors: 0 },
      { operation: "page_get", calls: 2, errors: 1 },
      { operation: "rate_limited", calls: 1, errors: 1 },
    ]);
    expect(body.top_tools.reduce((s, t) => s + t.calls, 0)).toBe(body.totals.requests);
    const longer = await getJson<AdminTimeseries>("/admin/api/timeseries?days=90");
    expect(longer.totals.requests).toBe(7);
  });

  it("timeseries spend drops refused calls, counts unpriced rows separately and folds models beyond the top four into __other", async () => {
    const e = storage.engine();
    const spend = (model: string, cents: number | null, outcome: string | null = "ok") =>
      e.query(
        `INSERT INTO mcp_spend_log (client_id, operation, spend_cents, model, outcome) VALUES ('c', 'think', $1, $2, $3)`,
        [cents, model, outcome],
      );
    await spend("alpha", 600);
    await spend("other", 500);
    await spend("gamma", 400);
    await spend("delta", 300);
    await spend("eps", 200);
    await spend("zeta", 100);
    await spend("alpha", 9999, "refused");
    await spend("alpha", null);
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(body.spend_models).toEqual([
      { key: "alpha", label: "alpha" },
      { key: "other", label: "other" },
      { key: "gamma", label: "gamma" },
      { key: "delta", label: "delta" },
      { key: "__other", label: "Other" },
    ]);
    const today = series(body.spend, 0)!;
    expect(today.by_model.__other).toBeCloseTo(3, 9);
    expect(today.by_model.other).toBeCloseTo(5, 9);
    expect(today.usd).toBeCloseTo(Object.values(today.by_model).reduce((s, v) => s + v, 0), 9);
    expect(today.usd).toBeCloseTo(21, 9);
    expect(today.priced_calls).toBe(6);
    expect(today.unpriced_calls).toBe(1);
    expect(body.totals.usd).toBeCloseTo(21, 9);
    expect(body.totals.priced_calls).toBe(6);
    expect(body.totals.unpriced_calls).toBe(1);
    expect(series(body.spend, 1)!.by_model).toEqual({ alpha: 0, other: 0, gamma: 0, delta: 0, __other: 0 });
  });

  it("timeseries content counts creations and edits as separate events", async () => {
    await putPage(storage, { slug: "notes/p", type: "note", markdown_body: "first" });
    await putPage(storage, { slug: "notes/p", type: "note", markdown_body: "second" });
    await deletePage(storage, "notes/p");
    await restorePage(storage, "notes/p");
    await putPage(storage, { slug: "notes/q", type: "note", markdown_body: "only" });
    await deletePage(storage, "notes/q");
    const e = storage.engine();
    await e.query(`INSERT INTO entity_facts (entity_slug, fact) VALUES ('people/alice', 'leads the launch')`);
    await e.query(`INSERT INTO entity_facts (entity_slug, fact, forgotten_at) VALUES ('people/alice', 'old claim', now())`);
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(series(body.content, 0)).toEqual({ day: dayKey(0), pages_created: 2, page_edits: 1, facts_added: 2 });
    expect(body.totals.pages_created).toBe(2);
    expect(body.totals.page_edits).toBe(1);
    expect(body.totals.facts_added).toBe(2);
    expect(body.corpus_now).toEqual({ pages: 1, facts: 1 });
  });

  it("timeseries previous window has the same length and cutoff", async () => {
    const e = storage.engine();
    const at = async (iso: string) => {
      await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status, created_at) VALUES ('t', 'a', 'search', 'success', $1::timestamptz)`, [iso]);
      await e.query(`INSERT INTO mcp_spend_log (client_id, operation, spend_cents, model, outcome, created_at) VALUES ('c', 'think', 100, 'm', 'ok', $1::timestamptz)`, [iso]);
    };
    await at("2026-03-03T00:20:00Z");
    await at("2026-03-03T00:40:00Z");
    await at("2026-03-04T00:10:00Z");
    const early = await adminTimeseries(e, { days: 7, now: new Date("2026-03-10T00:30:00Z") });
    expect(early.since).toBe("2026-03-04T00:00:00.000Z");
    expect(early.totals.requests).toBe(1);
    expect(early.previous.requests).toBe(1);
    expect(early.totals.usd).toBeCloseTo(1, 9);
    expect(early.previous.usd).toBeCloseTo(1, 9);

    await at("2026-03-03T11:50:00Z");
    await at("2026-03-03T12:10:00Z");
    const midday = await adminTimeseries(e, { days: 7, now: new Date("2026-03-10T12:00:00Z") });
    expect(midday.totals.requests).toBe(1);
    // 00:20, 00:40 and 11:50 on 03-03 fall before the 12:00 cutoff; 12:10 does not.
    expect(midday.previous.requests).toBe(3);
    expect(midday.previous.priced_calls).toBe(3);
  });

  it("timeseries reads searches from search_telemetry by date", async () => {
    const e = storage.engine();
    const tele = (date: string, mode: string, intent: string, count: number) =>
      e.query(`INSERT INTO search_telemetry (date, mode, intent, count) VALUES ($1, $2, $3, $4)`, [date, mode, intent, count]);
    await tele(dayKey(0), "hybrid", "general", 3);
    await tele(dayKey(0), "keyword", "entity", 2);
    await tele(dayKey(1), "hybrid", "general", 4);
    await tele(dayKey(1), "keyword", "entity", 1);
    // Outcome counters share the table but are not searches.
    await tele(dayKey(1), "search_outcome", "outcome:broad_unfiltered:normal", 9);
    await tele(dayKey(8), "hybrid", "general", 6);
    await tele(dayKey(7), "hybrid", "general", 50);
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(series(body.searches, 0)?.searches).toBe(5);
    expect(series(body.searches, 1)?.searches).toBe(5);
    expect(body.totals.searches).toBe(5);
    // The previous period's partial day (7 days ago) is left out like today's.
    expect(body.previous.searches).toBe(6);
  });

  it("timeseries top agents show the OAuth client name, not its id", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('memrain_cl_live', 'Desk Agent')`);
    await e.query(`INSERT INTO oauth_clients (client_id, client_name, deleted_at) VALUES ('memrain_cl_gone', 'Old Agent', now())`);
    const row = (token: string, n: number) =>
      e.query(
        `INSERT INTO mcp_request_log (token_name, agent_name, operation, status)
         SELECT $1, $1, 'search', 'success' FROM generate_series(1, $2::int)`,
        [token, n],
      );
    await row("memrain_cl_live", 3);
    await row("memrain_cl_gone", 2);
    await row("pat-z", 1);
    const body = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
    expect(body.top_agents).toEqual([
      { id: "memrain_cl_live", agent: "Desk Agent", calls: 3 },
      { id: "memrain_cl_gone", agent: "Old Agent", calls: 2 },
      { id: "pat-z", agent: "pat-z", calls: 1 },
    ]);
  });

  const page = (slug: string) => putPage(storage, { slug, type: "note", title: slug.toUpperCase(), markdown_body: "plain text" });
  const link = (s: string, t: string) => addLink(storage, { source_slug: s, target_slug: t, type: "mentions" });

  it("graph hubs counts only links between visible pages", async () => {
    for (const s of ["notes/a", "notes/b", "notes/c", "notes/d"]) await page(s);
    await link("notes/a", "notes/b");
    await link("notes/c", "notes/b");
    await link("notes/b", "notes/d");
    await link("notes/a", "notes/x");
    await link("notes/b", "notes/c");
    await deletePage(storage, "notes/d");
    const body = await getJson<GraphHubs>("/admin/api/graph/hubs");
    expect(body.hubs.map((h) => h.slug)).toEqual(["notes/b", "notes/c", "notes/a"]);
    expect(body.hubs[0]).toEqual({ slug: "notes/b", title: "NOTES/B", type: "note", in_degree: 2, out_degree: 1, degree: 3 });
    expect(body.hubs[1]).toMatchObject({ in_degree: 1, out_degree: 1, degree: 2 });
    expect(body.hubs[2]).toMatchObject({ in_degree: 0, out_degree: 1, degree: 1 });
    expect(body.total_links).toBe(3);
    expect(body.linked_pages).toBe(3);
    expect(body.total_pages).toBe(3);

    for (const s of ["notes/e", "notes/f"]) await page(s);
    await link("notes/e", "notes/f");
    const tied = await getJson<GraphHubs>("/admin/api/graph/hubs");
    // Equal degree orders by in-degree, then by slug.
    expect(tied.hubs.map((h) => h.slug)).toEqual(["notes/b", "notes/c", "notes/f", "notes/a", "notes/e"]);
  });

  // Value: protects=a held or archived page is not shown as a hub; fails_when=the hub list reads the pages table alone.
  it("graph hubs leave out a page whose document is archived or quarantined", async () => {
    for (const s of ["notes/a", "notes/b", "notes/archived", "notes/held"]) await page(s);
    await link("notes/a", "notes/b");
    for (const s of ["notes/archived", "notes/held"]) {
      await link("notes/a", s);
      await link(s, "notes/b");
      await writeDocumentTransaction(storage, { documentId: s, sourcePath: `page://${s}`, title: s, frontmatter: s === "notes/held" ? { quarantine: { patterns: ["test"] } } : {} },
        [{ text: s, entities: [] }]);
    }
    await storage.engine().query(`UPDATE documents SET archived = TRUE WHERE id = 'notes/archived'`);
    const body = await getJson<GraphHubs>("/admin/api/graph/hubs");
    expect(body.hubs.map((h) => [h.slug, h.degree])).toEqual([["notes/b", 1], ["notes/a", 1]]);
    expect([body.total_links, body.linked_pages, body.total_pages]).toEqual([1, 2, 2]);
  });

  it("graph hubs on a brain with no links", async () => {
    await page("notes/lonely");
    const body = await getJson<GraphHubs>("/admin/api/graph/hubs");
    expect(body).toEqual({ hubs: [], linked_pages: 0, total_links: 0, total_pages: 1 });
  });

  it("graph hubs clamps limit and rejects a non-integer", async () => {
    for (let i = 0; i < 60; i++) await page(`notes/n${i}`);
    for (let i = 0; i < 59; i++) await link(`notes/n${i}`, `notes/n${i + 1}`);
    expect((await getJson<GraphHubs>("/admin/api/graph/hubs")).hubs).toHaveLength(20);
    expect((await getJson<GraphHubs>("/admin/api/graph/hubs?limit=500")).hubs).toHaveLength(50);
    expect((await getJson<GraphHubs>("/admin/api/graph/hubs?limit=0")).hubs).toHaveLength(1);
    for (const bad of ["abc", "7.5", ""]) {
      const r = await call(`/admin/api/graph/hubs?limit=${bad}`, authed());
      expect(r?.status).toBe(400);
      expect(await r!.json()).toEqual({ error: "limit must be a whole number from 1 to 50" });
    }
  });

  it("onboarding on a fresh brain reports every step undone", async () => {
    await withEnv({ MEMRAIN_PUBLIC_URL: "https://brain.example.com" }, async () => {
      const body = await getJson<OnboardingStatus>("/admin/api/onboarding");
      expect(body).toEqual({
        mcp_url: "https://brain.example.com/mcp",
        public_url_set: true,
        steps: {
          credential: { done: false },
          agent_connected: { done: false, last_seen: null },
          first_page: { done: false, pages: 0 },
          first_search: { done: false, source: null },
          spend_limit: { done: false },
          source: { done: false, accounts: 0 },
          ask: { done: false },
          alerts: { done: false },
          passkeys: { done: false, count: 0 },
        },
        // The first read starts the setup clock; no step is done yet.
        timing: { started_at: expect.any(String), first_done: {}, setup_minutes: null },
      });
    });
    await withEnv({ MEMRAIN_PUBLIC_URL: undefined }, async () => {
      const body = await getJson<OnboardingStatus>("/admin/api/onboarding");
      expect(body.mcp_url).toBe("http://localhost:8080/mcp");
      expect(body.public_url_set).toBe(false);
    });
  });

  it("onboarding marks each step done from real rows", async () => {
    const e = storage.engine();
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, last_used_at) VALUES ('laptop', 'h1', '2026-01-02T03:04:05Z')`,
    );
    await page("notes/first");
    await e.query(`INSERT INTO search_telemetry (date, mode, intent, count) VALUES ($1, 'hybrid', 'general', 1)`, [dayKey(0)]);
    const body = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(body.steps).toMatchObject({
      credential: { done: true },
      agent_connected: { done: true, last_seen: "2026-01-02T03:04:05.000Z" },
      first_page: { done: true, pages: 1 },
      first_search: { done: true, source: "any" },
    });
    await e.query(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, status, created_at)
       VALUES ('laptop', 'pat', 'search', 'success', '2026-02-01T00:00:00Z')`,
    );
    const after = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(after.steps.first_search.source).toBe("agent");
    expect(after.steps.agent_connected.last_seen).toBe("2026-02-01T00:00:00.000Z");
  });

  it("onboarding ignores failed calls and keeps a revoked credential's history", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES ('pat-q', 'pat', 'search', 'error')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, agent_name, operation, status) VALUES (NULL, 'admin-panel', 'search', 'success')`);
    const failed = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(failed.steps.agent_connected).toEqual({ done: false, last_seen: null });
    expect(failed.steps.first_search).toEqual({ done: false, source: null });

    await e.query(
      `INSERT INTO access_tokens (name, token_hash, last_used_at, revoked_at)
       VALUES ('gone', 'h2', '2026-01-05T00:00:00Z', '2026-01-06T00:00:00Z')`,
    );
    const revoked = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(revoked.steps.agent_connected.done).toBe(true);
    expect(revoked.steps.credential.done).toBe(false);
  });

  it("onboarding keeps progress after the first page is deleted and the client revoked", async () => {
    const e = storage.engine();
    await page("notes/only");
    await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('memrain_cl_r', 'Gone Agent')`);
    await e.query(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, status, created_at)
       VALUES ('memrain_cl_r', 'memrain_cl_r', 'page_get', 'success', '2026-03-01T00:00:00Z')`,
    );
    await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/only'`);
    await e.query(`UPDATE oauth_clients SET deleted_at = now() WHERE client_id = 'memrain_cl_r'`);
    const body = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(body.steps.first_page).toEqual({ done: true, pages: 0 });
    expect(body.steps.agent_connected).toEqual({ done: true, last_seen: "2026-03-01T00:00:00.000Z" });
    expect(body.steps.credential.done).toBe(false);
  });

  it("onboarding counts a completed OAuth sign-in as a connection", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('memrain_cl_o', 'Web Agent')`);
    const before = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(before.steps.credential.done).toBe(true);
    expect(before.steps.agent_connected.done).toBe(false);
    await e.query(
      `INSERT INTO oauth_tokens (token_hash, token_type, client_id, created_at) VALUES ('th', 'access', 'memrain_cl_o', '2026-01-09T00:00:00Z')`,
    );
    const after = await getJson<OnboardingStatus>("/admin/api/onboarding");
    expect(after.steps.agent_connected).toEqual({ done: true, last_seen: "2026-01-09T00:00:00.000Z" });
  });

  it("onboarding reports the owner steps from settings and rows", async () => {
    const e = storage.engine();
    await withEnv({ MEMRAIN_DAILY_BUDGET_USD: "1.00", MEMRAIN_CHAT: "1", MEMRAIN_NOTIFY_WEBHOOK_URL: "https://hooks.example.test/memrain", MEMRAIN_NOTIFY_WEBHOOK_SECRET: "s".repeat(40) }, async () => {
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ('aaaaaaaa-0000-4000-8000-aaaaaaaaaaa1', 'default', 'google', 'p1', 'owner@example.test')`);
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, status) VALUES ('aaaaaaaa-0000-4000-8000-aaaaaaaaaaa2', 'default', 'google', 'p2', 'old@example.test', 'revoked')`);
      await e.query(`INSERT INTO admin_passkeys (id, public_key, device_type, label, created_via) VALUES ('k1', 'pk', 'multiDevice', 'Laptop', 'setup_link')`);
      const one = await getJson<OnboardingStatus>("/admin/api/onboarding");
      expect(one.steps).toMatchObject({
        spend_limit: { done: true }, source: { done: true, accounts: 1 }, ask: { done: true }, alerts: { done: true }, passkeys: { done: false, count: 1 },
      });
      await e.query(`INSERT INTO admin_passkeys (id, public_key, device_type, label, created_via) VALUES ('k2', 'pk', 'multiDevice', 'Phone', 'session')`);
      expect((await getJson<OnboardingStatus>("/admin/api/onboarding")).steps.passkeys).toEqual({ done: true, count: 2 });
    });
    // Ask switched on with no limit still counts as on: the limit is its own step.
    await withEnv({ MEMRAIN_DAILY_BUDGET_USD: undefined, MEMRAIN_CHAT: "1" }, async () => {
      const body = await getJson<OnboardingStatus>("/admin/api/onboarding");
      expect(body.steps).toMatchObject({ spend_limit: { done: false }, ask: { done: true } });
    });
  });

  it("requests response carries db_enabled", async () => {
    await withEnv({ MEMRAIN_REQUEST_LOG_DB: undefined }, async () => {
      const off = await getJson<{ db_enabled: boolean }>("/admin/api/requests");
      expect(off.db_enabled).toBe(false);
    });
    await withEnv({ MEMRAIN_REQUEST_LOG_DB: "1" }, async () => {
      const on = await getJson<{ db_enabled: boolean }>("/admin/api/requests");
      expect(on.db_enabled).toBe(true);
      const ts = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
      expect(ts.request_log.db_enabled).toBe(true);
    });
  });

  it("requests and timeseries carry the request-log retention window", async () => {
    await withEnv({ MEMRAIN_REQUEST_LOG_RETENTION_DAYS: undefined }, async () => {
      const r = await getJson<{ retention_days: number | null }>("/admin/api/requests");
      expect(r.retention_days).toBe(180);
      const ts = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
      expect(ts.request_log.retention_days).toBe(180);
    });
    await withEnv({ MEMRAIN_REQUEST_LOG_RETENTION_DAYS: "0" }, async () => {
      const r = await getJson<{ retention_days: number | null }>("/admin/api/requests");
      expect(r.retention_days).toBeNull();
      const ts = await getJson<AdminTimeseries>("/admin/api/timeseries?days=7");
      expect(ts.request_log.retention_days).toBeNull();
    });
  });
});
