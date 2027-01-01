/**
 * The brain owner's own app reads server health with the `admin` scope, and
 * nobody else does. Every call goes through the /mcp handler, as an app's would.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { valueHash } from "../src/core/chronicle/ontology.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { updateRefused } from "../src/core/connectors/watermark.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";
import { Storage } from "../src/core/storage.ts";
import { isPublicMcpToolForbidden } from "../src/http/public_guard.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { makeMcpHandler, type McpRequestContext } from "../src/mcp/http_transport.ts";
import { OPERATIONS } from "../src/mcp/operations.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";
import { OPERATOR_ONLY_TOOLS } from "../src/mcp/visibility.ts";

setDefaultTimeout(60000);

const HEALTH = ["advisor", "daemons_status", "get_status_snapshot", "run_doctor", "stats"];
const CLOSED = [...OPERATOR_ONLY_TOOLS].filter((n) => !HEALTH.includes(n)).sort();

let tmp: string;
let storage: Storage;
let handle: ReturnType<typeof makeMcpHandler>;
let seq = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-owner-health-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const roomy = () => new RateLimiter({ capacity: 100_000, refillPerSecond: 1000 });
  handle = makeMcpHandler({ storage, publicRateLimiter: roomy(), internalRateLimiter: roomy(), forbidPublicTool: isPublicMcpToolForbidden });
  const e = storage.engine();
  await registerSource(e, { id: "theirs", kind: "vault", pathPrefix: "/theirs" });
  await e.query(`INSERT INTO members (id, display_name, personal_source_id) VALUES ('m-own', 'Owner', NULL), ('m-two', 'Second', 'theirs')`);
  await setOwner(e, "m-own");
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const app = (memberId: string | undefined, more: Partial<AuthInfo> = {}): AuthInfo => ({
  token: "tok", clientId: "app", scopes: ["read", "write", "admin"], sourceId: "default", isPublic: false,
  principal: { kind: "pat", id: String(++seq) }, ...(memberId === undefined ? {} : { memberId }), ...more,
});
const owner = (more: Partial<AuthInfo> = {}) => app("m-own", more);

async function rpc(ctx: McpRequestContext, method: string, params?: unknown): Promise<any> {
  const res = await handle(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  }), ctx);
  return res.json();
}
const as = (authInfo: AuthInfo): McpRequestContext => ({ isPublic: false, authInfo });
const call = async (ctx: McpRequestContext, name: string, args: Record<string, unknown> = {}): Promise<any> => {
  const r = await rpc(ctx, "tools/call", { name, arguments: args });
  return r.error ?? JSON.parse(r.result.content[0].text);
};
/** What a caller may read of `names`: by calling, in whoami, in whoami's explanation and after it loaded the pack. */
async function open(ctx: McpRequestContext, names: readonly string[]): Promise<string[][]> {
  const called: string[] = [];
  for (const n of names) if (!["permission_denied", "insufficient_scope"].includes((await call(ctx, n)).error)) called.push(n);
  const who = await call(ctx, "whoami", { explain: [...names] });
  await call(ctx, "request_tools", { pack: "ops" });
  const listed = (await rpc(ctx, "tools/list")).result.tools.map((t: { name: string }) => t.name) as string[];
  return [called, names.filter((n) => who.callable_tools.includes(n)),
    who.explain.filter((x: { callable: boolean }) => x.callable).map((x: { tool: string }) => x.tool), names.filter((n) => listed.includes(n))];
}
const all = (names: readonly string[]) => [names, names, names, names].map((n) => [...n]);

describe("who reads server health", () => {
  // Value: protects=only the owner's admin app reads whole-brain health; fails_when=another caller gets one of the five, or the owner's app none;
  // why_new=every signed-in app was refused; seam=none
  it("opens the five read tools to the owner's app with the admin scope, the same in the list, whoami and the call", async () => {
    for (const n of HEALTH) {
      const op = OPERATIONS.find((o) => o.name === n)!;
      expect([n, op.scope ?? "read", Object.keys(op.params)]).toEqual([n, "read", []]);
    }
    expect(await open(as(owner()), HEALTH)).toEqual(all(HEALTH));
    for (const n of HEALTH) expect([n, (await call(as(owner()), n)).error]).toEqual([n, undefined]);
  });

  it("keeps jobs, concepts, held pages and secrets closed to the owner's app", async () => {
    for (const n of ["jobs_list", "jobs_get", "jobs_logs", "jobs_submit", "jobs_cancel", "retry_job", "get_job_progress", "list_concepts", "quarantine_list", "extraction_review", "reveal_secret", "chronicle_backfill"]) {
      expect(CLOSED).toContain(n);
    }
    expect(await open(as(owner({ scopes: ["read", "write", "admin", "agent"] })), CLOSED)).toEqual(all([]));
  });

  const refused: Array<[string, () => McpRequestContext, string]> = [
    ["a member's app, admin scope or not", () => as(app("m-two")), "permission_denied"],
    ["an app bound to nobody", () => as(app(undefined)), "permission_denied"],
    ["the owner's app without the admin scope", () => as(owner({ scopes: ["read", "write"] })), "insufficient_scope"],
    ["the owner's app with slug prefixes", () => as(owner({ boundSlugPrefixes: ["notes"] })), "permission_denied"],
    ["the owner's app on the smallest tool set", () => as(owner({ toolSurface: "verbs" })), "permission_denied"],
  ];
  for (const [who, ctx, code] of refused) {
    it(`refuses ${who}`, async () => {
      for (const n of HEALTH) expect([n, (await call(ctx(), n)).error]).toEqual([n, code]);
      const c = ctx();
      if (c.authInfo!.toolSurface === undefined) expect(await open(c, HEALTH)).toEqual(all([]));
    });
  }

  it("refuses the public token, a public app of the owner, and the owner who is no longer one", async () => {
    for (const ctx of [{ isPublic: true }, { isPublic: true, authInfo: owner({ isPublic: true }) }] as McpRequestContext[]) {
      for (const n of HEALTH) expect([n, (await call(ctx, n)).message]).toEqual([n, `tool ${n} is not callable from the public ingress`]);
    }
    for (const n of HEALTH) expect([n, (await call(as(owner({ isPublic: true })), n)).error]).toEqual([n, "permission_denied"]);
    await setOwner(storage.engine(), "m-two");
    try {
      for (const n of HEALTH) expect([n, (await call(as(owner()), n)).error]).toEqual([n, "permission_denied"]);
    } finally {
      await setOwner(storage.engine(), "m-own");
    }
  });

  it("refuses the owner's app under folder rules, and lists none of the five", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO config (key, value) VALUES ('access.folder_rules_enabled', '1')`);
    await e.query(`INSERT INTO access_rules (source_id, prefix, rule_id, readers, revision, created_by) VALUES ('default', 'closed/', 'closed', '{}', 1, 'test')`);
    try {
      for (const n of HEALTH) expect(await call(as(owner()), n)).toMatchObject({ error: "permission_denied", message: expect.stringContaining("folder rules") });
      expect(await open(as(owner()), HEALTH)).toEqual(all([]));
    } finally {
      await e.query(`DELETE FROM access_rules`);
      await e.query(`DELETE FROM config WHERE key = 'access.folder_rules_enabled'`);
    }
  });

  it("opens nothing to a call inside the server that carries the owner's grant", async () => {
    for (const n of HEALTH) {
      const r = await dispatchTool(storage, { name: n, arguments: {} }, { authInfo: owner(), isPublic: false });
      expect([n, JSON.parse(r.content[0]!.text).error]).toEqual([n, "permission_denied"]);
    }
  });
});

describe("what the health answers hold", () => {
  const ANNA = "theirs";
  const LABEL = "second@example.test"; // shown to nobody, the server key included
  /** Nothing of these may reach an app that does not read the space: words, names, reasons, hosts. */
  const PRIVATE = ["therapy", ANNA, "empty-of-second", "microsoft/", "refresh refused", "salary", "people/kim", "Second's helper", "told me", "admin-person", "brain-host-1", "brain-host-2"];
  const answers = async (ctx: () => McpRequestContext) => {
    const out: Record<string, any> = {};
    for (const n of HEALTH) {
      out[n] = await call(ctx(), n);
      expect([n, out[n].error]).toEqual([n, undefined]);
    }
    return out;
  };
  const check = (r: any, name: string) => r.checks.find((c: { name: string }) => c.name === name).detail as string;

  beforeAll(async () => {
    const e = storage.engine();
    await registerSource(e, { id: "empty-of-second", kind: "vault", pathPrefix: "/second" });
    await e.query(`INSERT INTO pages (slug, type, title, compiled_truth, source_id, content_hash) VALUES
      ('second/x', 'therapy-session', 'Secret', '{}', $1, 'h1'), ('second/y', 'note', 'Other', '{}', $1, 'h2'), ('mine', 'note', 'Mine', '{}', 'default', 'h3')`, [ANNA]);
    await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, member_id, status, status_reason) VALUES
      ('11111111-1111-4111-8111-aaaaaaaaaaaa', $1, 'microsoft', 'member:m-two', 'second@example.test', 'm-two', 'needs_reconnect', 'refresh refused'),
      ('22222222-2222-4222-8222-bbbbbbbbbbbb', 'default', 'google', 'member:m-own', 'own@example.test', 'm-own', 'needs_reconnect', 'signed out')`, [ANNA]);
    await e.query(`INSERT INTO connector_notices (account_id, kind, detail) VALUES ('11111111-1111-4111-8111-aaaaaaaaaaaa', 'items_held', 'salary items held')`);
    await e.query(`INSERT INTO daemon_controls (daemon, source_id, last_run_at, last_outcome, consecutive_failures, paused_by, paused_reason, paused_at) VALUES
      ('digest', $1, NOW(), 'failed', 3, 'admin-person', 'Second told me', NOW()), ('digest', 'default', NOW(), 'sent', 0, NULL, NULL, NULL)
      ON CONFLICT (daemon, source_id) DO NOTHING`, [ANNA]);
    await e.query(`UPDATE daemon_controls SET paused = true WHERE paused_by IS NOT NULL`);
    await e.query(`INSERT INTO worker_lock (id, holder, heartbeat_at, ttl_seconds) VALUES ('memrain-jobs-worker', 'brain-host-1:42', NOW(), 60) ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder`);
    await e.query(`INSERT INTO cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at) VALUES ('memrain-daemons', 42, 'brain-host-2', NOW(), NOW() + interval '1 hour') ON CONFLICT (id) DO UPDATE SET holder_host = EXCLUDED.holder_host`);
    await new OAuthProvider({ engine: e }).registerClientManual("Second's helper", ["client_credentials"], "read");
    await updateRefused(e, `connector:gmail:box@${ANNA}`, new Set(), [{ slug: "mail/2027/salary-talk", code: "too_long", reason: "Subject: salary", at: "2027-01-01T00:00:00Z" }]);
    for (const [value, from] of [["advisor", "reports/a"], ["investor", "reports/b"]]) {
      await e.query(
        `INSERT INTO entity_facts (entity_slug, fact, kind, visibility, dimension, value, value_hash, dim_status, confidence, source_slug, valid_from, source_id)
         VALUES ('people/kim', $1, 'fact', 'world', 'role', $1, $2, 'active', 0.8, $3, CURRENT_DATE, $4)`, [value, valueHash(value!), from, ANNA]);
    }
  });

  // Value: protects=a member's space stays unknown to an app that does not read it; fails_when=a page type word, account, run, space, app name,
  // reason or host of it is in a health answer; why_new=only the server key read health before, and it reads everything; seam=none
  it("tells the owner's app only numbers of a space it does not read, in all five answers", async () => {
    const server = JSON.stringify([await answers(() => ({ isPublic: false })),
      await dispatchTool(storage, { name: "advisor", arguments: {} }, {})]);
    expect(PRIVATE.filter((word) => !server.includes(word)).join()).toBe("");

    for (const shape of [{ allowedSources: ["default"] }, { sourceId: undefined }] as Partial<AuthInfo>[]) {
      const mine = await answers(() => as(owner(shape)));
      const closed = [...PRIVATE, LABEL].filter((word) => word !== "empty-of-second" || shape.allowedSources);
      expect(HEALTH.flatMap((n) => closed.filter((word) => JSON.stringify(mine[n]).includes(word)).map((word) => `${n}: ${word}`)).join()).toBe("");
      expect(mine.stats.page_types).toMatchObject({ by_type: [{ type: "note", count: 1 }], unknown_types: [], pages_elsewhere: 2 });
      const digest = mine.daemons_status.daemons.find((d: { name: string }) => d.name === "digest");
      expect(digest.sources.map((s: { source_id: string }) => s.source_id)).toEqual(["default"]);
      expect(digest.sources_elsewhere).toBe(1);
      const connectors = check(mine.run_doctor, "connector-health");
      expect(connectors).toContain("google/22222222 into default");
      expect(connectors).toContain("3 more problem(s) in spaces this app does not read");
      expect(check(mine.run_doctor, "oauth-client-hygiene")).toContain("1 client(s) with no call in 90 days \u2014");
      expect(check(mine.run_doctor, "source-routing-health")).toMatch(shape.allowedSources ? /zero documents: \d+ more in spaces this app does not read/ : /zero documents: .*empty-of-second/);
      expect(mine.run_doctor.status).toBe((await call({ isPublic: false }, "run_doctor")).status);
    }
  });
});
