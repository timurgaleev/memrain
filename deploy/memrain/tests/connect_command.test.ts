/**
 * `memrain connect` prints connection steps and never the token: the lines it
 * prints read the token from a file or an environment variable at run time.
 * Value: protects=the token stays out of shell history and command output, and a bad issuer is refused;
 * fails_when=a printed line embeds a token value, the MCP URL is built wrong, or a non-origin issuer is accepted;
 * why_new=new command; seam=none
 */
import { describe, expect, it } from "bun:test";
import { connectPlan, normalizeIssuer, renderConnectPlan } from "../src/commands/connect.ts";

describe("memrain connect", () => {
  it("builds the MCP URL from the origin and keeps the token in the file", () => {
    const plan = connectPlan("codex", "https://brain.example.com/", "/home/me/.memrain token");
    expect(plan.mcp_url).toBe("https://brain.example.com/mcp");
    expect(plan.config?.body).toContain('bearer_token_env_var = "BRAIN_MCP_TOKEN"');
    expect(plan.steps).toEqual([`export BRAIN_MCP_TOKEN="$(cat '/home/me/.memrain token')"`]);
    const text = renderConnectPlan(connectPlan("claude-code", "https://brain.example.com/mcp"));
    expect(text).toContain("claude plugin install memrain@memrain");
    expect(text).toContain("https://brain.example.com/mcp");
  });

  it("refuses an issuer that is not an http(s) origin", () => {
    for (const bad of ["brain.example.com", "ftp://x.example", "https://u:p@x.example", "https://x.example/other", "https://x.example/?t=1", "https://brain.example$(id)", "https://a`id`.example"]) {
      expect(() => normalizeIssuer(bad)).toThrow();
    }
    expect(normalizeIssuer("http://127.0.0.1:18790")).toBe("http://127.0.0.1:18790");
  });

  it("quotes a token-file path so the shell cannot run it", () => {
    const plan = connectPlan("codex", "https://b.example", "x'; rm -rf ~; '");
    expect(plan.steps[0]).toBe(`export BRAIN_MCP_TOKEN="$(cat 'x'\\''; rm -rf ~; '\\''')"`);
  });
});
