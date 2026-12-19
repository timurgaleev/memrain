/**
 * `memrain connect <harness> --issuer URL [--token-file F] [--json]`
 *
 * Prints the commands that connect one agent harness (Claude Code, Codex) to
 * this brain. It runs nothing, writes nothing and never reads the token: the
 * printed lines take it from a file or an environment variable when they run,
 * so it stays out of shell history and out of this command's output.
 */

export const CONNECT_HARNESSES = ["claude-code", "codex"] as const;
export type ConnectHarness = typeof CONNECT_HARNESSES[number];

export interface ConnectPlan {
  harness: ConnectHarness;
  mcp_url: string;
  /** Shell lines, in order. */
  steps: string[];
  /** A file to edit, when the harness is configured by file (Codex). */
  config?: { path: string; body: string };
  notes: string[];
}

/** The issuer as an origin URL (http or https, no path beyond `/`), else an error. */
export function normalizeIssuer(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`memrain connect: --issuer must be a URL like https://brain.example.com (got ${JSON.stringify(raw)})`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("memrain connect: --issuer must be http or https");
  if (url.username || url.password || url.search || url.hash) throw new Error("memrain connect: --issuer takes no credentials, query or fragment");
  // The origin is printed into shell lines and a TOML file: a host name, an IPv4 or a bracketed IPv6 only.
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/i.test(url.hostname)) {
    throw new Error(`memrain connect: --issuer has an unusable host name (${JSON.stringify(url.hostname)})`);
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "" && path !== "/mcp") throw new Error("memrain connect: --issuer is the server's origin, e.g. https://brain.example.com");
  return url.origin;
}

/** Single-quote a value for a POSIX shell. */
const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export function connectPlan(harness: ConnectHarness, issuer: string, tokenFile?: string): ConnectPlan {
  const origin = normalizeIssuer(issuer);
  const mcp = `${origin}/mcp`;
  const file = tokenFile ?? "<file holding the token, mode 0600>";
  const quotedFile = tokenFile ? sq(tokenFile) : file;
  if (harness === "claude-code") {
    return {
      harness,
      mcp_url: mcp,
      steps: [
        "claude plugin marketplace add <your-github-username>/memrain",
        "claude plugin install memrain@memrain",
      ],
      notes: [
        `When Claude Code asks, give the MCP URL ${mcp} and the token. The plugin keeps the token as a secret, not in a settings file.`,
        `Without the plugin: claude mcp add --transport http --scope user memrain ${sq(mcp)} --header "Authorization: Bearer $(cat ${quotedFile})" (the token is then stored in ~/.claude.json; keep that file private).`,
        `Check: memrain auth doctor ${sq(origin)} --token-file ${quotedFile}`,
      ],
    };
  }
  return {
    harness,
    mcp_url: mcp,
    steps: [`export BRAIN_MCP_TOKEN="$(cat ${quotedFile})"`],
    config: {
      path: "~/.codex/config.toml",
      body: `[mcp_servers.memrain]\nurl = "${mcp}"\nbearer_token_env_var = "BRAIN_MCP_TOKEN"\n`,
    },
    notes: [
      "Put the export where Codex starts (your shell profile or a secrets manager), not in a repository.",
      `Check: memrain auth doctor ${sq(origin)} --token-file ${quotedFile}`,
    ],
  };
}

export function renderConnectPlan(plan: ConnectPlan): string {
  const out = [`Connect ${plan.harness} to ${plan.mcp_url}`, ""];
  if (plan.config) out.push(`Add to ${plan.config.path}:`, "", ...plan.config.body.trimEnd().split("\n").map((l) => `  ${l}`), "");
  out.push("Run:", "", ...plan.steps.map((s) => `  ${s}`), "");
  for (const note of plan.notes) out.push(`- ${note}`);
  return out.join("\n");
}

export function runConnect(positional: readonly string[], opts: { issuer?: string; tokenFile?: string; json?: boolean }): number {
  const harness = positional[0];
  if (!harness || !(CONNECT_HARNESSES as readonly string[]).includes(harness)) {
    console.error(`memrain connect: name a harness: ${CONNECT_HARNESSES.join(" | ")}`);
    return 1;
  }
  if (opts.issuer === undefined) {
    console.error("memrain connect: --issuer <url> is required (the brain's public origin)");
    return 1;
  }
  const plan = connectPlan(harness as ConnectHarness, opts.issuer, opts.tokenFile);
  console.log(opts.json ? JSON.stringify({ ok: true, ...plan }) : renderConnectPlan(plan));
  return 0;
}
