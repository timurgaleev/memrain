// "Connect an app" setup tabs (admin/src/lib/app-setup.ts): each client gets
// a config filled with the brain's address and the credential just created,
// and a warning when that credential cannot work in it as registered.
import { describe, expect, test } from "bun:test";
import { appSetupTabs, firstTab, CLAUDE_CODE_CALLBACK } from "../admin/src/lib/app-setup.ts";
import { CHATGPT_CALLBACK, CLAUDE_AI_CALLBACKS } from "../admin/src/lib/onboarding.ts";

const URL_ = "https://brain.example.test/mcp";
const tab = (tabs: ReturnType<typeof appSetupTabs>, id: string) => tabs.find((t) => t.id === id)!;

describe("setup for a new key", () => {
  const tabs = appSetupTabs(URL_, { kind: "token", name: "laptop", token: "mrn_secret" });

  test("five tabs in a fixed order", () => {
    expect(tabs.map((t) => t.label)).toEqual(["Claude Code", "Claude.ai", "ChatGPT", "Cursor", "Other app"]);
  });

  test("Claude Code, Cursor and JSON carry the address and the key", () => {
    expect(tab(tabs, "claude-code").copies[0]!.text).toBe(
      `claude mcp add --transport http --scope user memrain ${URL_} \\\n  --header "Authorization: Bearer mrn_secret"`,
    );
    expect(JSON.parse(tab(tabs, "cursor").copies[0]!.text)).toEqual({ mcpServers: { memrain: { url: URL_, headers: { Authorization: "Bearer mrn_secret" } } } });
    expect(JSON.parse(tab(tabs, "json").copies[0]!.text).mcpServers.memrain).toEqual({ type: "http", url: URL_, headers: { Authorization: "Bearer mrn_secret" } });
  });

  test("the browser apps say a key does not work for them", () => {
    for (const id of ["claude-ai", "chatgpt"]) {
      expect(tab(tabs, id).copies).toEqual([]);
      expect(tab(tabs, id).warning).toContain("Add an app");
    }
  });
});

describe("setup for a new OAuth app", () => {
  const app = (redirectUris: string[], clientSecret: string | null = "s3cret") => ({ kind: "oauth" as const, clientId: "c-1", clientSecret, redirectUris });

  test("Claude.ai and ChatGPT get the address, client ID and secret, and warn only without their callback", () => {
    const ok = appSetupTabs(URL_, app([...CLAUDE_AI_CALLBACKS, CHATGPT_CALLBACK]));
    expect(tab(ok, "claude-ai").copies.map((c) => c.text)).toEqual([URL_, "c-1", "s3cret", CLAUDE_AI_CALLBACKS.join("\n")]);
    expect(tab(ok, "chatgpt").copies.map((c) => c.text)).toEqual([URL_, "c-1", "s3cret", CHATGPT_CALLBACK]);
    expect(tab(ok, "claude-ai").warning).toBeUndefined();
    expect(tab(ok, "chatgpt").warning).toBeUndefined();
    // Claude.ai needs both of its callbacks; the warning names the one missing.
    expect(tab(appSetupTabs(URL_, app([CLAUDE_AI_CALLBACKS[1]])), "claude-ai").warning).toBe(
      `Add ${CLAUDE_AI_CALLBACKS[0]} to this app's sign-in addresses first (Manage, then Sign-in addresses).`,
    );
    // ChatGPT's per-connection callback counts as its callback.
    const perConnection = app(["https://chatgpt.com/connector/oauth/abc123"]);
    expect(tab(appSetupTabs(URL_, perConnection), "chatgpt").warning).toBeUndefined();
    expect(firstTab(perConnection)).toBe("chatgpt");
    const none = appSetupTabs(URL_, app(["https://example.com/cb"]));
    expect(tab(none, "claude-ai").warning).toContain(CLAUDE_AI_CALLBACKS[0]);
    expect(tab(none, "chatgpt").warning).toContain(CHATGPT_CALLBACK);
  });

  test("Claude Code signs in on a loopback callback on any port", () => {
    expect(tab(appSetupTabs(URL_, app(["http://localhost:9999/callback"])), "claude-code").warning).toBeUndefined();
    expect(tab(appSetupTabs(URL_, app(["https://localhost/callback"])), "claude-code").warning).toContain(CLAUDE_CODE_CALLBACK);
    // Claude Code calls back on localhost, which the redirect check does not treat as 127.0.0.1.
    expect(tab(appSetupTabs(URL_, app(["http://127.0.0.1:8765/callback"])), "claude-code").warning).toContain(CLAUDE_CODE_CALLBACK);
    expect(tab(appSetupTabs(URL_, app(["http://localhost:8765/callback"])), "claude-code").copies[0]!.text).toContain("--client-id c-1 --client-secret --callback-port 8765");
  });

  test("a public client has no secret anywhere", () => {
    const tabs = appSetupTabs(URL_, app(CLAUDE_AI_CALLBACKS.slice(), null));
    expect(tab(tabs, "claude-ai").copies.map((c) => c.label)).toEqual(["Server address", "Client ID", "Callback addresses this app needs"]);
    expect(tab(tabs, "claude-code").copies[0]!.text).not.toContain("--client-secret");
    expect(JSON.parse(tab(tabs, "json").copies[0]!.text)).not.toHaveProperty("client_secret");
  });

  test("an app with no callback cannot sign in through a browser, and every client tab says so", () => {
    const tabs = appSetupTabs(URL_, app([]));
    expect(tabs.map((t) => t.label)).toEqual(["Claude Code", "Claude.ai", "ChatGPT", "Cursor", "Other app"]);
    for (const t of tabs.slice(0, 4)) {
      expect(t.copies).toEqual([]);
      expect(t.warning).toContain("cannot sign in through a browser");
    }
    expect(JSON.parse(tab(tabs, "json").copies[0]!.text)).toMatchObject({ client_id: "c-1", redirect_uris: [] });
    expect(firstTab(app([]))).toBe("json");
  });

  test("the first tab is the client the callbacks point at", () => {
    expect(firstTab(app([CHATGPT_CALLBACK]))).toBe("chatgpt");
    expect(firstTab(app([CLAUDE_AI_CALLBACKS[0]]))).toBe("claude-ai");
    expect(firstTab(app(["http://localhost:8765/callback"]))).toBe("claude-code");
    // An app none of the tabs is for opens on the plain details, not on a warning about another app.
    expect(firstTab(app(["https://example.com/cb"]))).toBe("json");
    expect(firstTab({ kind: "token", name: "x", token: "t" })).toBe("claude-code");
  });
});
