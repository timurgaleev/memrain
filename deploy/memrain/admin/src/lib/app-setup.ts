// Ready-to-paste setup for the app a person just connected under
// Apps: one tab per client, filled with Memrain's address and the new key or
// OAuth client. The steps follow docs/clients (CLAUDE_CODE.md, CLAUDE_AI.md,
// CHATGPT.md); keep them in step. Kept free of DOM and React so the root test
// runner can load it.

import { CHATGPT_CALLBACK, CLAUDE_AI_CALLBACKS } from "./onboarding.ts";

export type NewCredential =
  | { kind: "token"; name: string; token: string }
  | { kind: "oauth"; clientId: string; clientSecret: string | null; redirectUris: readonly string[] };

export interface SetupTab {
  id: "claude-code" | "claude-ai" | "chatgpt" | "cursor" | "json";
  label: string;
  /** Values to copy, in order. */
  copies: { label: string; text: string; multiline?: boolean }[];
  steps: string[];
  /** Something to fix before this client can connect. */
  warning?: string;
}

// Claude Code's sign-in listens here; Memrain accepts a registered loopback address on any port.
export const CLAUDE_CODE_CALLBACK = "http://localhost:8765/callback";

const isLoopbackCallback = (uri: string) => {
  try {
    const u = new URL(uri);
    // Claude Code calls back on localhost; 127.0.0.1 is a different host to the redirect check.
    return u.protocol === "http:" && u.hostname === "localhost" && u.pathname === "/callback";
  } catch {
    return false;
  }
};

const missing = (have: readonly string[], want: readonly string[]) => want.filter((w) => !have.includes(w));
// ChatGPT also accepts a per-connection callback of its own.
const CHATGPT_CONNECTOR_PREFIX = "https://chatgpt.com/connector/oauth/";
const hasChatgptCallback = (uris: readonly string[]) => uris.some((u) => u === CHATGPT_CALLBACK || u.startsWith(CHATGPT_CONNECTOR_PREFIX));

function tokenTabs(mcpUrl: string, token: string): SetupTab[] {
  const bearer = `Bearer ${token}`;
  const browserOnly = "This app signs in through the browser and cannot use a key. Use Add an app instead.";
  return [
    {
      id: "claude-code", label: "Claude Code",
      copies: [{ label: "Claude Code command", text: `claude mcp add --transport http --scope user memrain ${mcpUrl} \\\n  --header "Authorization: ${bearer}"`, multiline: true }],
      steps: ["Run this in a terminal. The key is then stored in ~/.claude.json; keep that file private."],
    },
    { id: "claude-ai", label: "Claude.ai", copies: [], steps: [], warning: browserOnly },
    { id: "chatgpt", label: "ChatGPT", copies: [], steps: [], warning: browserOnly },
    {
      id: "cursor", label: "Cursor",
      copies: [{ label: "Cursor configuration", text: JSON.stringify({ mcpServers: { memrain: { url: mcpUrl, headers: { Authorization: bearer } } } }, null, 2), multiline: true }],
      steps: ["Add this to ~/.cursor/mcp.json (merge it into mcpServers if the file has other servers), then restart Cursor."],
    },
    {
      id: "json", label: "Other app",
      copies: [{ label: "Settings for the app", text: JSON.stringify({ mcpServers: { memrain: { type: "http", url: mcpUrl, headers: { Authorization: bearer } } } }, null, 2), multiline: true }],
      steps: ["For any other app that takes a server address and a key."],
    },
  ];
}

function oauthTabs(mcpUrl: string, c: Extract<NewCredential, { kind: "oauth" }>): SetupTab[] {
  const ids = [
    { label: "Client ID", text: c.clientId },
    ...(c.clientSecret ? [{ label: "Client secret", text: c.clientSecret }] : []),
  ];
  const callbackWarning = (lack: readonly string[]) =>
    lack.length > 0 ? `Add ${lack.join(" and ")} to this app's sign-in addresses first (Manage, then Sign-in addresses).` : undefined;
  if (c.redirectUris.length === 0) {
    // Without a callback the server registers a machine client: no browser sign-in, and no Redirect addresses button.
    const noBrowser = "This app has no sign-in address, so it cannot sign in through a browser. Add it again and choose the app you use, or use Create a key.";
    return [
      ...(["claude-code", "claude-ai", "chatgpt", "cursor"] as const).map((id) => ({
        id, label: { "claude-code": "Claude Code", "claude-ai": "Claude.ai", chatgpt: "ChatGPT", cursor: "Cursor" }[id], copies: [], steps: [], warning: noBrowser,
      })),
      jsonTab(mcpUrl, c),
    ];
  }
  return [
    {
      id: "claude-code", label: "Claude Code",
      copies: [{
        label: "Claude Code command",
        text: `claude mcp add --transport http --scope user \\\n  --client-id ${c.clientId}${c.clientSecret ? " --client-secret" : ""} --callback-port 8765 \\\n  memrain ${mcpUrl}`,
        multiline: true,
      }, ...(c.clientSecret ? [{ label: "Client secret", text: c.clientSecret }] : [])],
      steps: [
        ...(c.clientSecret ? ["Run this in a terminal and paste the client secret when it asks."] : ["Run this in a terminal."]),
        "In Claude Code run /mcp, pick memrain and sign in in the browser.",
      ],
      ...(c.redirectUris.some(isLoopbackCallback) ? {} : { warning: `Add ${CLAUDE_CODE_CALLBACK} to this app's sign-in addresses first (Manage, then Sign-in addresses).` }),
    },
    {
      id: "claude-ai", label: "Claude.ai",
      copies: [{ label: "Server address", text: mcpUrl }, ...ids, { label: "Callback addresses this app needs", text: CLAUDE_AI_CALLBACKS.join("\n"), multiline: true }],
      steps: [
        "In Claude.ai open Customize, then Connectors, click + and choose Add custom connector.",
        "Name it and paste the server address.",
        "Open Advanced settings and paste the client ID and secret.",
        "Click Connect. Memrain opens: sign in there and press Allow. Then you are back in Claude.",
      ],
      ...(callbackWarning(missing(c.redirectUris, CLAUDE_AI_CALLBACKS)) ? { warning: callbackWarning(missing(c.redirectUris, CLAUDE_AI_CALLBACKS))! } : {}),
    },
    {
      id: "chatgpt", label: "ChatGPT",
      copies: [{ label: "Server address", text: mcpUrl }, ...ids, { label: "Callback address this app needs", text: CHATGPT_CALLBACK }],
      steps: [
        "In ChatGPT open Settings, then Security and login, and turn on Developer mode.",
        "Create an app, paste the server address, choose OAuth for signing in, and paste the client ID and secret.",
        "Click Connect. Memrain opens: sign in there and press Allow. Then you are back in ChatGPT.",
        "If ChatGPT says the redirect address is not registered, copy the address it shows and add it here under Manage, then Sign-in addresses.",
      ],
      ...(hasChatgptCallback(c.redirectUris) ? {} : { warning: callbackWarning([CHATGPT_CALLBACK])! }),
    },
    { id: "cursor", label: "Cursor", copies: [], steps: [], warning: "Cursor connects with a key. Use Create a key for it." },
    jsonTab(mcpUrl, c),
  ];
}

function jsonTab(mcpUrl: string, c: Extract<NewCredential, { kind: "oauth" }>): SetupTab {
  return {
    id: "json", label: "Other app",
    copies: [{
      label: "OAuth client details",
      text: JSON.stringify({ mcp_url: mcpUrl, client_id: c.clientId, ...(c.clientSecret ? { client_secret: c.clientSecret } : {}), redirect_uris: c.redirectUris }, null, 2),
      multiline: true,
    }],
    steps: ["Enter these in the app’s settings. Keep them private: they hold the secret."],
  };
}

export function appSetupTabs(mcpUrl: string, cred: NewCredential): SetupTab[] {
  return cred.kind === "token" ? tokenTabs(mcpUrl, cred.token) : oauthTabs(mcpUrl, cred);
}

/** The tab to open first: the client the app's redirect addresses point at, else the plain details. */
export function firstTab(cred: NewCredential): SetupTab["id"] {
  if (cred.kind === "token") return "claude-code";
  if (cred.redirectUris.length === 0) return "json";
  if (cred.redirectUris.some((u) => (CLAUDE_AI_CALLBACKS as readonly string[]).includes(u))) return "claude-ai";
  if (hasChatgptCallback(cred.redirectUris)) return "chatgpt";
  return cred.redirectUris.some(isLoopbackCallback) ? "claude-code" : "json";
}
