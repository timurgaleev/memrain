/**
 * Tool packs (mcp/packs.ts): tools/list shows core plus the packs a credential
 * loaded with request_tools; calls stay governed by the grant alone.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { makeMcpHandler, type McpRequestContext } from "../src/mcp/http_transport.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";
import { isPublicMcpToolForbidden } from "../src/http/public_guard.ts";
import { OPERATIONS } from "../src/mcp/operations.ts";
import { TOOL_DEFS } from "../src/mcp/tool_defs.ts";
import { STARTER_TOOLS } from "../src/mcp/surface.ts";
import { dispatchRefusal, OPERATOR_ONLY_TOOLS, visibleToolDefs } from "../src/mcp/visibility.ts";
import { CORE_TOOLS, packOps, TOOL_PACK_NAMES, TOOL_PACKS, UNLISTED_TOOLS } from "../src/mcp/packs.ts";
import { __resetPackStateForTests, loadedPacks, loadPack, PACK_STATE_IDLE_TTL_MS, touchPackState } from "../src/mcp/pack-state.ts";

setDefaultTimeout(60000);

let tmp: string;
let storage: Storage;
let handle: ReturnType<typeof makeMcpHandler>;

function token(overrides: Partial<AuthInfo>): AuthInfo {
  return { token: "tok", clientId: "shared-connector", scopes: ["read", "write"], sourceId: "default", isPublic: false, ...overrides };
}
const fam = (id: string) => token({ principal: { kind: "oauth_family", id, client_id: "shared-connector" } });
const oauthTok = (id: string) => token({ principal: { kind: "oauth_token", id, client_id: "shared-connector" } });
const pat = (id: string, scopes = ["read", "write"]) => token({ principal: { kind: "pat", id }, scopes });
const ctxOf = (authInfo: AuthInfo): McpRequestContext => ({ isPublic: false, authInfo });
const NOT_OWNER = { owner: false, folderRules: false };
const OPERATOR: McpRequestContext = { isPublic: false, internalAuthOk: true };

async function post(ctx: McpRequestContext, body: unknown, accept = "application/json"): Promise<Response> {
  return handle(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: accept },
      body: JSON.stringify(body),
    }),
    ctx,
  );
}
async function rpc(ctx: McpRequestContext, method: string, params?: unknown): Promise<any> {
  return (await post(ctx, { jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) })).json();
}
async function listed(ctx: McpRequestContext): Promise<string[]> {
  return (await rpc(ctx, "tools/list")).result.tools.map((t: { name: string }) => t.name);
}
async function call(ctx: McpRequestContext, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await rpc(ctx, "tools/call", { name, arguments: args });
  return JSON.parse(r.result.content[0].text);
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-tool-packs-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const roomy = () => new RateLimiter({ capacity: 100_000, refillPerSecond: 1000 });
  handle = makeMcpHandler({ storage, publicRateLimiter: roomy(), internalRateLimiter: roomy(), forbidPublicTool: isPublicMcpToolForbidden });
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => {
  __resetPackStateForTests();
  delete process.env["MEMRAIN_MCP_TOOL_PACKS"];
});

describe("partition", () => {
  it("puts every tool in exactly one of core or a pack, reveal_secret in none", () => {
    const seen = new Map<string, number>();
    for (const n of [...CORE_TOOLS, ...TOOL_PACK_NAMES.flatMap((p) => [...packOps(p)])]) seen.set(n, (seen.get(n) ?? 0) + 1);
    const names = OPERATIONS.map((o) => o.name);
    expect(names.filter((n) => !UNLISTED_TOOLS.has(n) && seen.get(n) !== 1)).toEqual([]);
    expect([...seen.keys()].filter((n) => !names.includes(n))).toEqual([]);
    expect(seen.has("reveal_secret")).toBe(false);
  });

  it("keeps every starter tool in core and the request_tools enum equal to the packs", () => {
    for (const n of STARTER_TOOLS) expect(CORE_TOOLS.has(n), n).toBe(true);
    const op = OPERATIONS.find((o) => o.name === "request_tools")!;
    expect(op.params["pack"]!.enum).toEqual([...TOOL_PACK_NAMES]);
    expect(TOOL_DEFS.find((t) => t.name === "request_tools")!.annotations.readOnlyHint).toBe(true);
  });
});

describe("listing", () => {
  it("hides pack tools until requested, then lists them, with their schemas inline in the reply", async () => {
    const ctx = ctxOf(fam("f1"));
    expect(await listed(ctx)).not.toContain("code_def");
    expect(await listed(ctx)).toContain("request_tools");
    const r = await call(ctx, "request_tools", { pack: "code" });
    expect(r).toMatchObject({ ok: true, pack: "code", loaded: true, evicted: [], notified: false });
    expect(r.tools.map((t: { name: string }) => t.name).sort()).toEqual([...TOOL_PACKS.code.ops].sort());
    expect(r.tools.find((t: { name: string }) => t.name === "code_def").inputSchema).toEqual(TOOL_DEFS.find((t) => t.name === "code_def")!.inputSchema);
    expect(r.note).toContain("next session");
    expect(await listed(ctx)).toContain("code_def");
  });

  it("keeps a hidden but granted tool callable", async () => {
    const ctx = ctxOf(fam("f2"));
    expect(await listed(ctx)).not.toContain("code_def");
    const r = await call(ctx, "code_def", { name: "nothing_here" });
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
  });

  it("lists exactly the callable tools in core and loaded packs, never one the grant refuses", async () => {
    const ctx = ctxOf(pat("7", ["read"]));
    const r = await call(ctx, "request_tools", { pack: "ops" });
    const expected = [...packOps("ops")].filter((n) => dispatchRefusal(n, ctx.authInfo) === null).sort();
    expect(r.tools.map((t: { name: string }) => t.name).sort()).toEqual(expected);
    for (const n of ["source_health", "sources_status", "get_raw_data", "get_ingest_log"]) expect(expected).toContain(n);
    for (const n of ["jobs_submit", "stats", "put_raw_data", "index", "purge_deleted_pages"]) expect(expected).not.toContain(n);
    const names = await listed(ctx);
    const callable = new Set(visibleToolDefs(ctx, isPublicMcpToolForbidden).map((t) => t.name));
    for (const n of names) expect(callable.has(n), n).toBe(true);
    expect(names.filter((n) => packOps("ops").has(n)).sort()).toEqual(expected);

    const denied = await call(ctx, "request_tools", { tools: ["jobs_submit", "no_such_tool", "page_get"] });
    expect(denied.tools.map((t: { name: string }) => t.name)).toEqual(["page_get"]);
    expect(denied.not_callable.map((e: { name: string }) => e.name)).toEqual(["jobs_submit", "no_such_tool"]);
  });

  it("never shows a tenant an operator-only tool, in any pack", async () => {
    const ctx = ctxOf(pat("8", ["read", "write", "admin", "agent"]));
    for (const pack of TOOL_PACK_NAMES) {
      const r = await call(ctx, "request_tools", { pack });
      for (const t of r.tools) expect(OPERATOR_ONLY_TOOLS.has(t.name), t.name).toBe(false);
    }
    const catalog = await call(ctx, "request_tools", {});
    for (const p of catalog.packs) for (const n of p.tools) expect(OPERATOR_ONLY_TOOLS.has(n), n).toBe(false);
    for (const n of await listed(ctx)) expect(OPERATOR_ONLY_TOOLS.has(n), n).toBe(false);
  });

  it("lists an owner-only tool only to who may call it, and says so in whoami and request_tools", async () => {
    // Value: protects=an agent is never shown a tool that will refuse it; fails_when=tools/list, whoami or request_tools offers
    // learned, propose_jobs or first_session to a non-owner, or the folder-wide two to the owner under folder rules; why_new=dispatch alone checked the owner; seam=none
    const OWNER_ONLY = ["learned", "propose_jobs", "first_session"];
    const e = storage.engine();
    await e.query(`INSERT INTO members (id, display_name) VALUES ('m-own', 'Owner'), ('m-two', 'Second')`);
    await setOwner(e, "m-own");
    const owner = ctxOf(token({ principal: { kind: "pat", id: "o1" }, memberId: "m-own" }));
    const other = ctxOf(token({ principal: { kind: "pat", id: "o2" }, memberId: "m-two" }));
    const seen = async (ctx: McpRequestContext) => {
      const loaded = (await call(ctx, "request_tools", { pack: "review" })).tools.map((t: { name: string }) => t.name) as string[];
      const inList = await listed(ctx);
      const who = await call(ctx, "whoami", { explain: OWNER_ONLY });
      const explained = who.explain.filter((x: { callable: boolean }) => x.callable).map((x: { tool: string }) => x.tool) as string[];
      return [loaded, inList, who.callable_tools as string[], explained].map((names) => OWNER_ONLY.filter((n) => names.includes(n)));
    };
    try {
      expect(await seen(other)).toEqual([[], [], [], []]);
      expect(await seen(owner)).toEqual([OWNER_ONLY, OWNER_ONLY, OWNER_ONLY, OWNER_ONLY]);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.folder_rules_enabled', '1')`);
      await e.query(`INSERT INTO access_rules (source_id, prefix, rule_id, readers, revision, created_by) VALUES ('default', 'closed/', 'closed', '{}', 1, 'test')`);
      const left = ["first_session"];
      expect(await seen(owner)).toEqual([left, left, left, left]);
      expect(await seen(OPERATOR)).toEqual([left, left, left, left]);
    } finally {
      await e.query(`DELETE FROM access_rules`);
      await e.query(`DELETE FROM config WHERE key IN ('access.folder_rules_enabled', 'access.owner_member')`);
      await e.query(`DELETE FROM members`);
    }
  });

  it("drops a pack tool from the listing once the grant no longer allows it", async () => {
    await call(ctxOf(pat("9", ["read", "write"])), "request_tools", { pack: "takes" });
    expect(await listed(ctxOf(pat("9", ["read", "write"])))).toContain("takes_add");
    const after = await listed(ctxOf(pat("9", ["read"])));
    expect(after).not.toContain("takes_add");
    expect(after).toContain("takes_search");
  });

  it("lets a floored credential call request_tools", async () => {
    const ctx = ctxOf(token({ principal: { kind: "pat", id: "10" }, minTrust: "member" }));
    expect(await listed(ctx)).toContain("request_tools");
    expect((await call(ctx, "request_tools", {})).ok).toBe(true);
  });
});

describe("pack state per credential", () => {
  it("keeps two OAuth sessions on one client apart", async () => {
    await call(ctxOf(fam("a")), "request_tools", { pack: "graph" });
    expect(await listed(ctxOf(fam("a")))).toContain("find_orphans");
    expect(await listed(ctxOf(fam("b")))).not.toContain("find_orphans");
  });

  it("keeps two family-less OAuth tokens on one client apart", async () => {
    await call(ctxOf(oauthTok("hash-1")), "request_tools", { pack: "graph" });
    expect(await listed(ctxOf(oauthTok("hash-1")))).toContain("find_orphans");
    expect(await listed(ctxOf(oauthTok("hash-2")))).not.toContain("find_orphans");
  });

  it("keeps two PATs apart", async () => {
    await call(ctxOf(pat("1")), "request_tools", { pack: "chronicle" });
    expect(await listed(ctxOf(pat("1")))).toContain("chronicle_day");
    expect(await listed(ctxOf(pat("2")))).not.toContain("chronicle_day");
  });

  it("evicts the oldest pack past the budget and says so; a restart or the idle TTL returns to core", async () => {
    const ctx = ctxOf(pat("3", ["read", "write", "admin", "agent"]));
    const evicted: string[] = [];
    for (const pack of TOOL_PACK_NAMES) evicted.push(...(await call(ctx, "request_tools", { pack })).evicted);
    expect(evicted).toEqual(["code", "takes", "graph"]);
    const names = await listed(ctx);
    expect(names).not.toContain("code_def");
    expect(names).toContain("ontology_get");
    expect(Buffer.byteLength(JSON.stringify({ tools: (await rpc(ctx, "tools/list")).result.tools }))).toBeLessThanOrEqual(94_000);

    expect(loadedPacks("pat:3", Date.now() + PACK_STATE_IDLE_TTL_MS + 1)).toEqual([]);
    await call(ctx, "request_tools", { pack: "code" });
    __resetPackStateForTests();
    expect((await listed(ctx)).filter((n) => !CORE_TOOLS.has(n))).toEqual([]);
  });

  it("counts any request as activity for the idle TTL", () => {
    const t0 = 1_000_000;
    loadPack("pat:5", "code", t0);
    touchPackState("pat:5", t0 + PACK_STATE_IDLE_TTL_MS - 1);
    expect(loadedPacks("pat:5", t0 + PACK_STATE_IDLE_TTL_MS + 1000)).toEqual(["code"]);
  });

  it("gives the public bearer core only, with schemas in the reply", async () => {
    const pub: McpRequestContext = { isPublic: true };
    const callable = new Set(visibleToolDefs(pub, isPublicMcpToolForbidden).map((t) => t.name));
    const pack = TOOL_PACK_NAMES.find((p) => [...packOps(p)].some((n) => callable.has(n)))!;
    const r = await call(pub, "request_tools", { pack });
    expect(r.loaded).toBe(false);
    expect(r.tools.length).toBeGreaterThan(0);
    for (const n of r.tools.map((t: { name: string }) => t.name)) expect(await listed(pub)).not.toContain(n);
  });
});

describe("whoami and get_skill", () => {
  it("keeps callable_tools as the grant and reports tool_packs", async () => {
    const ctx = ctxOf(pat("4", ["read"]));
    await call(ctx, "request_tools", { pack: "code" });
    const w = await call(ctx, "whoami");
    expect(w.callable_tools).toEqual(visibleToolDefs({ ...ctx, ownerGate: NOT_OWNER }, isPublicMcpToolForbidden).map((t) => t.name));
    expect(w.callable_tools).toContain("find_orphans");
    expect(w.tool_packs.loaded).toEqual(["code"]);
    expect(w.tool_packs.available).toContain("graph");
  });
});

describe("tools/list_changed", () => {
  const load = (id: number, pack: string) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "request_tools", arguments: { pack } } });

  it("sends the notification, then the result, on an SSE answer", async () => {
    const res = await post(OPERATOR, load(1, "code"), "application/json, text/event-stream");
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = (await res.text()).split("\n\n").filter(Boolean).map((e) => JSON.parse(e.split("data: ")[1]!));
    expect(events[0]).toEqual({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    expect(JSON.parse(events[1].result.content[0].text).notified).toBe(true);
    expect(events).toHaveLength(2);
  });

  it("answers plain JSON with notified:false when the client does not accept SSE", async () => {
    const res = await post(OPERATOR, load(1, "code"));
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = await res.json() as any;
    const r = JSON.parse(body.result.content[0].text);
    expect(r.notified).toBe(false);
    expect(r.note).toContain("Re-list tools");
  });

  it("sends one notification for a batch", async () => {
    const res = await post(OPERATOR, [load(1, "code"), load(2, "graph")], "text/event-stream");
    const events = (await res.text()).split("\n\n").filter(Boolean).map((e) => JSON.parse(e.split("data: ")[1]!));
    expect(events.filter((e) => e.method === "notifications/tools/list_changed")).toHaveLength(1);
    expect(events[1]).toHaveLength(2);
  });

  it("answers plain JSON when the client refuses SSE with q=0", async () => {
    const res = await post(OPERATOR, load(1, "code"), "application/json, text/event-stream;q=0");
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("advertises listChanged on initialize", async () => {
    expect((await rpc(OPERATOR, "initialize")).result.capabilities.tools).toEqual({ listChanged: true });
  });
});

describe("MEMRAIN_MCP_TOOL_PACKS=off", () => {
  it("lists every callable tool, refuses request_tools and drops listChanged", async () => {
    process.env["MEMRAIN_MCP_TOOL_PACKS"] = "off";
    const ctx = ctxOf(fam("off"));
    const names = await listed(ctx);
    expect(names).toEqual(visibleToolDefs({ ...ctx, ownerGate: NOT_OWNER }, isPublicMcpToolForbidden).map((t) => t.name));
    expect(names).toContain("code_def");
    expect(names).not.toContain("request_tools");
    expect((await call(ctx, "request_tools", {})).error).toBe("permission_denied");
    expect((await rpc(OPERATOR, "initialize")).result.capabilities.tools).toEqual({});
  });
});
