/**
 * `memrain auth test <url> --token` — the live MCP smoke, exercised hermetically
 * through the injectable fetch (JSON and SSE response shapes, failure paths).
 */
import { describe, expect, it } from "bun:test";
import { parseMcpBody, runAuthTest } from "../src/commands/auth.ts";

type FetchLike = typeof fetch;

function fakeServer(opts: {
  status?: number;
  sse?: boolean;
  /** A tool description, which may itself contain SSE-looking text. */
  description?: string;
  failOn?: "initialize" | "tools/list" | "tools/call";
  /** Answers one method with HTTP 200 and this body. */
  answer?: { method: string; body: unknown };
}): { fetchFn: FetchLike; seen: Array<{ method: string; auth: string | null }> } {
  const seen: Array<{ method: string; auth: string | null }> = [];
  const fetchFn = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string };
    const headers = init?.headers as Record<string, string>;
    seen.push({ method: body.method, auth: headers["Authorization"] ?? null });
    if (opts.failOn === body.method) {
      return new Response("denied", { status: opts.status ?? 401, statusText: "Unauthorized" });
    }
    if (opts.answer?.method === body.method) return new Response(JSON.stringify(opts.answer.body), { status: 200 });
    if (body.method === "tools/list") {
      const payload = JSON.stringify({
        result: { tools: [{ name: "search", description: opts.description ?? "" }, { name: "stats" }] },
      });
      if (opts.sse) {
        return new Response(`event: message\ndata:${payload}\n\n`, { status: 200 });
      }
      return new Response(payload, { status: 200 });
    }
    return new Response(JSON.stringify({ result: {} }), { status: 200 });
  }) as FetchLike;
  return { fetchFn, seen };
}

describe("runAuthTest", () => {
  it("passes the three-step smoke and counts tools (JSON shape)", async () => {
    const { fetchFn, seen } = fakeServer({});
    const r = await runAuthTest("https://brain/mcp", "tok", fetchFn);
    expect(r.ok).toBe(true);
    expect(r.toolCount).toBe(2);
    expect(r.steps.map((s) => s.step)).toEqual(["initialize", "tools/list", "tools/call"]);
    // Every request carried the bearer.
    expect(seen.every((s) => s.auth === "Bearer tok")).toBe(true);
    // The third step is a REAL tool call against `stats`.
    expect(seen[2]!.method).toBe("tools/call");
  });

  it("parses SSE-framed tools/list responses", async () => {
    const { fetchFn } = fakeServer({ sse: true });
    const r = await runAuthTest("https://brain/mcp", "tok", fetchFn);
    expect(r.ok).toBe(true);
    expect(r.toolCount).toBe(2);
  });

  it("fails fast when initialize is rejected", async () => {
    const { fetchFn, seen } = fakeServer({ failOn: "initialize" });
    const r = await runAuthTest("https://brain/mcp", "bad", fetchFn);
    expect(r.ok).toBe(false);
    expect(r.steps.length).toBe(1);
    expect(r.steps[0]!.ok).toBe(false);
    expect(seen.length).toBe(1); // no further calls after the failure
  });

  it("reports a tools/call failure as the failing step", async () => {
    const { fetchFn } = fakeServer({ failOn: "tools/call", status: 500 });
    const r = await runAuthTest("https://brain/mcp", "tok", fetchFn);
    expect(r.ok).toBe(false);
    expect(r.steps[2]!.step).toBe("tools/call");
    expect(r.steps[2]!.ok).toBe(false);
  });

  it("fails on an error the server sends with HTTP 200", async () => {
    const error = { error: { code: -32600, message: "not allowed" } };
    for (const [i, method] of (["initialize", "tools/list", "tools/call"] as const).entries()) {
      const r = await runAuthTest("https://brain/mcp", "tok", fakeServer({ answer: { method, body: error } }).fetchFn);
      expect(r.ok).toBe(false);
      expect(r.steps[i]).toEqual({ step: method, ok: false, detail: "not allowed" });
    }
    const tool = { result: { isError: true, content: [{ type: "text", text: "permission_denied" }] } };
    const r = await runAuthTest("https://brain/mcp", "tok", fakeServer({ answer: { method: "tools/call", body: tool } }).fetchFn);
    expect(r.steps[2]).toEqual({ step: "tools/call", ok: false, detail: "permission_denied" });
  });

  it("refuses to send the bearer over http:// to a non-local host", async () => {
    // The guard must fire BEFORE any request goes out — inject a fetch that
    // throws if it is ever reached.
    const boom = ((_url: unknown, _init?: RequestInit): Promise<Response> => {
      throw new Error("fetch must not run when the guard rejects");
    }) as FetchLike;
    await expect(runAuthTest("http://brain/mcp", "tok", boom)).rejects.toThrow(
      /refusing to send the token/,
    );
  });

  it("allows http:// for a local host (dev loopback)", async () => {
    const { fetchFn } = fakeServer({});
    const r = await runAuthTest("http://localhost:8080/mcp", "tok", fetchFn);
    expect(r.ok).toBe(true);
  });
});

// Value: protects=a plain JSON tools/list is parsed as JSON even when a string in it reads "event:"/"data:";
// fails_when=SSE framing is chosen by substring instead of by the body's shape; why_new=the SSE/JSON
// shape tests above never put SSE-looking text inside JSON; seam=none (parseMcpBody is already exported).
describe("parseMcpBody", () => {
  it("parses a JSON body whose strings contain event: and data:", () => {
    const body = JSON.stringify({ result: { tools: [{ description: "log a friction event: what\ndata: broke" }] } });
    expect(parseMcpBody(body)).toEqual({ result: { tools: [{ description: "log a friction event: what\ndata: broke" }] } });
  });

  it("parses a real SSE body from its data: line", () => {
    expect(parseMcpBody('event: message\ndata: {"result":{"ok":true}}\n\n')).toEqual({ result: { ok: true } });
    expect(parseMcpBody('event: message\r\ndata: {"result":{"ok":true}}\r\n\r\n')).toEqual({ result: { ok: true } });
  });

  it("returns null for a body that is neither JSON nor SSE", () => {
    expect(parseMcpBody("<html>bad gateway</html>")).toBeNull();
  });

  it("runAuthTest counts the tools when a description says event:", async () => {
    const { fetchFn } = fakeServer({ description: "Record a friction event: anything that slowed you down." });
    const r = await runAuthTest("https://brain.example.com/mcp", "tok", fetchFn);
    expect(r.toolCount).toBe(2);
  });
});
