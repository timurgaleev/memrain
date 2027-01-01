/**
 * Which tools an app is shown first (`tool_list`, migration 292): a new
 * connection starts with a short list, one that exists keeps what it sees, and
 * the list never decides what may be called.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { handleAdminApi, type AdminApiDeps } from "../src/http/admin-api.ts";
import { isPublicMcpToolForbidden } from "../src/http/public_guard.ts";
import { makeMcpHandler } from "../src/mcp/http_transport.ts";
import { CORE_TOOLS } from "../src/mcp/packs.ts";
import { __resetPackStateForTests } from "../src/mcp/pack-state.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";
import { newToolList, SHORT_TOOLS, STARTER_TOOLS, type ToolList } from "../src/mcp/surface.ts";
import { visibleToolDefs } from "../src/mcp/visibility.ts";

setDefaultTimeout(60000);

let tmp: string;
let storage: Storage;
let handle: ReturnType<typeof makeMcpHandler>;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-tool-list-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const roomy = () => new RateLimiter({ capacity: 100_000, refillPerSecond: 1000 });
  handle = makeMcpHandler({ storage, publicRateLimiter: roomy(), internalRateLimiter: roomy(), forbidPublicTool: isPublicMcpToolForbidden });
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(() => __resetPackStateForTests());

const app = (toolList: ToolList | undefined, more: Partial<AuthInfo> = {}): AuthInfo => ({
  token: "tok", clientId: "app", scopes: ["read", "write"], sourceId: "default", isPublic: false,
  principal: { kind: "pat", id: "1" }, ...(toolList === undefined ? {} : { toolList }), ...more,
});

async function rpc(authInfo: AuthInfo, method: string, params?: unknown): Promise<any> {
  const res = await handle(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
  }), { isPublic: false, authInfo });
  return res.json();
}
const listed = async (a: AuthInfo): Promise<string[]> => (await rpc(a, "tools/list")).result.tools.map((t: { name: string }) => t.name).sort();
const call = async (a: AuthInfo, name: string, args: Record<string, unknown> = {}): Promise<any> =>
  JSON.parse((await rpc(a, "tools/call", { name, arguments: args })).result.content[0].text);
const callable = (a: AuthInfo) => visibleToolDefs({ isPublic: false, authInfo: a }, isPublicMcpToolForbidden).map((t) => t.name).sort();

describe("what is shown", () => {
  // Value: protects=an app that exists sees its list unchanged and a new one starts short, with the same tools callable;
  // fails_when=an empty value narrows a list, or the list refuses a call; why_new=every app was shown all core tools; seam=none
  it("starts short or with the everyday tools, and refuses nothing for it", async () => {
    expect(await listed(app(undefined))).toEqual([...CORE_TOOLS].sort());
    expect(await listed(app("standard"))).toEqual([...CORE_TOOLS].sort());
    expect(await listed(app("short"))).toEqual([...SHORT_TOOLS].sort());
    expect(await listed(app("everyday"))).toEqual([...STARTER_TOOLS].sort());
    for (const list of ["short", "everyday"] as const) expect(callable(app(list))).toEqual(callable(app(undefined)));
    expect((await call(app("short"), "page_list")).error).toBeUndefined();
  });

  it("shows nothing the grant refuses, and request_tools does not bring it either", async () => {
    const reader = app("short", { scopes: ["read"] });
    expect(await listed(reader)).toEqual([...SHORT_TOOLS].filter((n) => callable(reader).includes(n)).sort());
    expect(await listed(reader)).not.toContain("page_put");
    const r = await call(reader, "request_tools", { pack: "core" });
    expect(r.tools.map((t: { name: string }) => t.name)).not.toContain("page_delete");
    expect(await listed(reader)).toEqual(await listed(app(undefined, { scopes: ["read"], principal: { kind: "pat", id: "2" } })));
    expect(JSON.stringify(await call(reader, "page_delete", { slug: "x" }))).toContain("insufficient_scope");
  });

  it("names the core tools it left out, and adds them all or by name", async () => {
    const a = app("short");
    const shown = await call(a, "request_tools");
    const core = shown.packs.find((p: { pack: string }) => p.pack === "core");
    expect(core.loaded).toBe(false);
    expect(core.tools).toEqual([...CORE_TOOLS].filter((n) => !SHORT_TOOLS.has(n)).sort());
    expect((await call(a, "whoami", { explain: ["page_list"] })).explain[0]).toMatchObject({ callable: true, listed: false, fix: expect.stringContaining('{"tools": ["page_list"]}') });
    expect((await call(a, "request_tools", { tools: ["page_list"] })).added).toEqual(["page_list"]);
    expect(await listed(a)).toEqual([...SHORT_TOOLS, "page_list"].sort());
    expect(await call(a, "request_tools", { pack: "core" })).toMatchObject({ pack: "core", loaded: true, evicted: [] });
    expect(await listed(a)).toEqual([...CORE_TOOLS].sort());
    expect((await call(a, "whoami")).tool_packs.loaded).toContain("core");
    // An app on the standard list is told of no such pack.
    const old = app(undefined, { principal: { kind: "pat", id: "3" } });
    expect((await call(old, "request_tools")).packs.map((p: { pack: string }) => p.pack)).not.toContain("core");
    expect(await call(old, "request_tools", { pack: "core" })).toMatchObject({ loaded: false, tools: [] });
  });

  // Value: protects=a list that could never grow is not cut; fails_when=an app without request_tools starts short; why_new=new lists; seam=none
  it("leaves the list of an app that cannot add tools alone", async () => {
    for (const more of [{ toolSurface: "verbs" }, { toolSurface: "lookup" }, { principal: undefined }] as Partial<AuthInfo>[]) {
      expect(await listed(app("short", more))).toEqual(await listed(app(undefined, more)));
    }
  });
});

describe("who gets which list", () => {
  const stored = async (table: "oauth_clients" | "access_tokens", col: string, id: string) =>
    (await storage.engine().query<{ tool_list: string | null }>(`SELECT tool_list FROM ${table} WHERE ${col} = $1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0]!.tool_list;

  it("gives an app that reads its list once the everyday tools, any other the short list", async () => {
    expect(newToolList("Claude Code (memrain)", ["http://localhost:4123/callback"])).toBe("short");
    expect(newToolList("Claude", ["https://claude.ai/api/mcp/auth_callback"])).toBe("everyday");
    for (const name of ["Codex", "ChatGPT", "Cursor", "timur-chatgpt"]) expect(newToolList(name, []), name).toBe("everyday");

    const provider = new OAuthProvider({ engine: storage.engine() });
    const dcr = await provider.registerClient({ client_name: "Editor", redirect_uris: ["http://localhost:1/cb"] });
    expect(await stored("oauth_clients", "client_id", dcr.client_id)).toBe("short");
    const manual = await provider.registerClientManual("Codex laptop", ["client_credentials"], "read write");
    expect(await stored("oauth_clients", "client_id", manual.clientId)).toBe("everyday");
  });

  it("keeps what a connection has: an empty value through a new key of the same name and through another change", async () => {
    const engine = storage.engine();
    const mint = async (name: string) => {
      const url = new URL("http://localhost/admin/api/api-keys");
      const req = new Request(url.href, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ name, source: "default" }) });
      const res = await handleAdminApi(req, url, { storage, requireAdmin: () => true, sessionFresh: async () => true } satisfies AdminApiDeps);
      expect(res!.status).toBe(200);
      return (await res!.json() as { token: string }).token;
    };
    const provider = new OAuthProvider({ engine });
    const token = await mint("new-key");
    expect(await stored("access_tokens", "name", "new-key")).toBe("everyday");
    expect((await provider.verifyAccessToken(token)).toolList).toBe("everyday");

    await engine.query(`INSERT INTO access_tokens (name, token_hash, scopes, revoked_at) VALUES ('old-key', $1, '{read}', now())`, [createHash("sha256").update("x").digest("hex")]);
    const again = await mint("old-key");
    expect(await stored("access_tokens", "name", "old-key")).toBeNull();
    expect((await provider.verifyAccessToken(again)).toolList).toBeUndefined();

    const { clientId } = await provider.registerClientManual("machine", ["client_credentials"], "read write");
    await engine.query(`UPDATE oauth_clients SET tool_list = NULL WHERE client_id = $1`, [clientId]);
    const other = await provider.rescopeClient(clientId, { budgetUsdPerDay: 1 }, { actor: "test", via: "cli" });
    expect(other.after.tool_list).toBe("standard");
    expect(await stored("oauth_clients", "client_id", clientId)).toBeNull();
    // Changing the list gives no more access, so it asks for no passkey, and the record keeps it.
    const r = await provider.rescopeClient(clientId, { toolList: "short" }, { actor: "test", via: "cli" });
    expect([r.changed, r.widens]).toEqual([["tool_list"], []]);
    expect(await stored("oauth_clients", "client_id", clientId)).toBe("short");
    expect((await provider.listGrantAudit(clientId))[0]!.after.tool_list).toBe("short");
    await expect(provider.rescopeClient(clientId, { toolList: "none" as ToolList }, { actor: "test", via: "cli" })).rejects.toThrow("invalid_surface");
  });

  it("still lets a key in on a database without the column", async () => {
    const engine = storage.engine();
    await engine.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('before', $1, '{read}')`, [createHash("sha256").update("memrain_before").digest("hex")]);
    await engine.query(`ALTER TABLE access_tokens DROP COLUMN tool_list`);
    expect((await new OAuthProvider({ engine }).verifyAccessToken("memrain_before")).scopes).toEqual(["read"]);
  });
});
