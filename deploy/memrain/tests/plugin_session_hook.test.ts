/**
 * The plugin's session-start hook (plugins/memrain/hooks/session-start.sh):
 * prints the session text the server returns, sends the token only as a
 * header, and fails open (nothing printed, exit 0) when the server is down,
 * slow, refuses or answers garbage, when the kill switch is set, or when the
 * session-context option is off.
 * Value: protects=a broken or slow brain never blocks or breaks a new agent session, and the hook sends no session
 * text; fails_when=the hook exits non-zero, waits past its bound, prints a raw reply, or sends a body other than
 * the context_pack call; why_new=new hook; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";

const HOOK = join(import.meta.dir, "..", "..", "..", "plugins", "memrain", "hooks", "session-start.sh");
const TOKEN = "memrain_pat_testtoken0001";

let server: ReturnType<typeof Bun.serve>;
let seen: { auth: string | null; body: string } | null = null;
let mode: "ok" | "slow" | "refuse" | "garbage" = "ok";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen = { auth: req.headers.get("authorization"), body: await req.text() };
      if (mode === "slow") await Bun.sleep(6000);
      if (mode === "refuse") return new Response("no", { status: 401 });
      if (mode === "garbage") return new Response("<html>proxy</html>", { status: 200 });
      const inner = JSON.stringify({ ok: true, text: "Memrain memory for this session:\n- alice: likes tea" });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: inner }] } });
    },
  });
});
afterAll(() => server.stop(true));

// Async: the stub server answers on this process's event loop, which a sync spawn would block.
async function run(env: Record<string, string>): Promise<{ code: number; out: string; ms: number }> {
  const t0 = Date.now();
  const p = Bun.spawn(["sh", HOOK], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdin: "ignore", stdout: "pipe" });
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out, ms: Date.now() - t0 };
}
const base = () => ({ CLAUDE_PLUGIN_OPTION_MCP_URL: `http://127.0.0.1:${server.port}/mcp`, CLAUDE_PLUGIN_OPTION_TOKEN: TOKEN });

describe("plugin session-start hook", () => {
  it("prints the session text and sends only the context_pack call with the bearer header", async () => {
    mode = "ok";
    const r = await run(base());
    expect(r.code).toBe(0);
    expect(r.out).toBe("Memrain memory for this session:\n- alice: likes tea\n");
    expect(seen!.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(seen!.body)).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "context_pack", arguments: { session_start: true } } });
  });

  it("fails open on refusal, garbage, a dead server and a slow one", async () => {
    for (const m of ["refuse", "garbage"] as const) {
      mode = m;
      const r = await run(base());
      expect(`${m}:${r.code}:${r.out}`).toBe(`${m}:0:`);
    }
    mode = "slow";
    const slow = await run(base());
    expect(slow.code).toBe(0);
    expect(slow.out).toBe("");
    expect(slow.ms).toBeLessThan(5000);
    const dead = await run({ ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: "http://127.0.0.1:9/mcp" });
    expect(dead.code).toBe(0);
    expect(dead.out).toBe("");
  }, 15_000);

  it("does nothing under the kill switch, with the option off, without a token, or on a plain-http remote URL", async () => {
    mode = "ok";
    seen = null;
    for (const env of [
      { ...base(), MEMRAIN_HOOKS: "0" },
      { ...base(), CLAUDE_PLUGIN_OPTION_SESSION_CONTEXT: "false" },
      { CLAUDE_PLUGIN_OPTION_MCP_URL: base().CLAUDE_PLUGIN_OPTION_MCP_URL },
      { ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: "http://brain.example.com/mcp" },
      { ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: "http://127.0.0.1.evil.example/mcp" },
      { ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: "http://localhost.evil.example/mcp" },
      // Userinfo hides the real host: a loopback-looking prefix must not pass as this machine.
      { ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: `http://localhost:1@127.0.0.1:${server.port}/mcp` },
      { ...base(), CLAUDE_PLUGIN_OPTION_MCP_URL: `http://127.0.0.1:${server.port}x/mcp` },
      { ...base(), CLAUDE_PLUGIN_OPTION_TOKEN: "bad\"\nurl = \"http://evil.example\"" },
    ]) {
      const r = await run(env);
      expect(r.code).toBe(0);
      expect(r.out).toBe("");
    }
    expect(seen).toBeNull();
  });
});
