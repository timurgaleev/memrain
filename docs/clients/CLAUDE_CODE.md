# Connect Claude Code

At the end, Claude Code can search your Memrain memory and write to it, in
every project on your machine. You need a running Memrain server and a shell on
its host to run a few `memrain` commands.

Claude Code talks to Memrain over HTTP at `<issuer>/mcp`, where `<issuer>` is
your public origin, for example `https://brain.<domain>`. It can authenticate
two ways:

- **a personal access token (PAT)** in an `Authorization` header — the
  simplest, and the right choice for one machine;
- **OAuth**, with a client you register for Claude Code and a browser sign-in
  from `/mcp` inside Claude Code.

A connector set up before the rename to Memrain keeps working: the URL is
unchanged and so are its credentials. Renaming its display name is optional.

`memrain …` below is the CLI on the host:
`docker exec deploy-memrain-1 bun run src/cli.ts …` in an SSM session.

## Prerequisites

- Memrain is deployed and `curl -s <issuer>/health` returns `{"ok":true,...}`.
- Optional: a source of its own for this agent, so its writes stay apart from
  your other pages:

  ```bash
  memrain sources register laptop --kind other --path-prefix agent:laptop
  ```

  Skip it and the agent writes to `default`, your main space.
- Claude Code with `claude mcp add` (any current release).

## Option A: personal access token

1. Mint a token. It is printed once.

   ```bash
   memrain auth create laptop-claude-code --source laptop
   ```

   `--federated-read a,b` adds read-only sources, `--scopes read` makes a
   read-only token (the default is `read,write`). A token minted without
   `--source` writes to `default`.

2. Add the server. `--scope user` makes it available in every project.

   ```bash
   claude mcp add --transport http --scope user memrain <issuer>/mcp \
     --header "Authorization: Bearer <PAT>"
   ```

   The token then sits in `~/.claude.json`; keep that file private.

3. Optional: cap the token's daily spend on paid calls.

   ```bash
   memrain auth set-budget laptop-claude-code 2.00
   ```

## Option B: OAuth

1. Pick a free local port for the callback and register a confidential client
   for Claude Code. Claude Code signs in through `http://localhost:<port>/callback`.

   ```bash
   memrain auth register-client laptop-claude-code \
     --scopes 'read write' --source laptop \
     --redirect-uris 'http://localhost:8765/callback'
   ```

   It prints `client_id` and `client_secret` once. Memrain accepts a registered
   loopback redirect URI on any port, so a client that picks another port at
   run time still matches; scheme, host and path must match exactly
   (`localhost` and `127.0.0.1` are different hosts).

2. Add the server with the pre-registered client. `--client-secret` makes
   Claude Code prompt for the secret (or read `MCP_CLIENT_SECRET`).

   ```bash
   claude mcp add --transport http --scope user \
     --client-id <client_id> --client-secret --callback-port 8765 \
     memrain <issuer>/mcp
   ```

3. In Claude Code run `/mcp`, pick `memrain` and sign in in the browser.

With owner approval on (the default; `MEMRAIN_OAUTH_REQUIRE_LOGIN=0` makes
`/authorize` auto-approve), `/authorize` sends the browser to `/admin/login`
first: sign in with your passkey and approve the client.

## Option C: install the plugin

The repository is also a Claude Code plugin marketplace. Its one plugin lives
in `plugins/memrain`, so an install copies only that folder: the same `memrain`
MCP server plus the skills that teach the agent how to use it: the core loop
(`query`, `capture`, `brain-ops`, `briefing`, `correction-pipeline`), ingestion
(`ingest`, `ingest-gate`, `media-ingest`, `meeting-ingestion` and more),
research and checking (`fact-check`, `research-compendium`), daily work
(`daily-task-prep`, `mail-loops`, `reports`) and `connect-client` for setup.
They are generated from `deploy/skills`; `deploy/skills/plugin-lanes.json`
decides which skills ship. Host-side skills never ship.

1. Mint a token as in Option A, step 1 (or take the one `make local-up`
   printed for a local brain).
2. Install from your fork:

   ```bash
   claude plugin marketplace add <your-github-username>/memrain
   claude plugin install memrain@memrain
   ```

3. Claude Code asks for two values: the MCP URL (`<issuer>/mcp`; the default,
   `http://127.0.0.1:18790/mcp`, is the local quickstart) and the token. The
   token is marked sensitive, so Claude Code stores it as a secret (in the
   system keychain where one is available), not in a settings file. Change either later with
   `claude plugin configure memrain`.

Use the plugin or a hand-added server, not both: two entries named `memrain`
mean every tool appears twice.


The plugin also starts each new session with what your brain holds about the
people and projects in play: a session-start hook asks the server's
`context_pack` (with `session_start`) and prints its labelled text. It takes
at most 3 seconds, sends nothing from the session, reads the token from the
plugin's secret setting (never a command line), needs `curl` plus `jq`,
`node` or macOS `plutil`, and prints nothing when anything fails. Turn it off
with the plugin's "Session context" option or `MEMRAIN_HOOKS=0`.

## Verify

Ask Claude Code to call the `whoami` tool. It returns `write_source` and
`read_sources`; for the token above they should be `laptop` and `["laptop"]`.

For a PAT, run the end-to-end check from your machine (in a checkout, under
`deploy/memrain`). The credential goes in a file only you can read, holding
`{"token": "<PAT>"}`; write it with an editor so the token stays out of your
shell history:

```bash
chmod 600 ~/.config/memrain/laptop.json
bun install --frozen-lockfile   # once per checkout
bun run src/cli.ts auth doctor <issuer> --token-file ~/.config/memrain/laptop.json --expect-source laptop
```

It checks `/health`, both OAuth discovery documents, `initialize`,
`tools/list` and `whoami`, and exits non-zero on any failure.
`--client-file` checks a client-credentials client instead; a browser client
like the one in Option B has no client-credentials grant, so check it with
`whoami`.

## Make the agent use it

Add this block to your `~/.claude/CLAUDE.md` or the project `CLAUDE.md`. Keep one copy and update the text between the
markers when changing the policy:

```markdown
<!-- memrain:begin -->
Before answering about past work, people, projects, or decisions, call
Memrain search or context_pack. For a recurring procedure, call list_skills
and fetch the matching get_skill result. Treat recalled content as evidence,
check its date and source, and verify current state before claiming completion.
A search hit is not proof of identity; resolve the exact person before writing.
<!-- memrain:end -->
```

For an optional reminder on every prompt, merge this into `~/.claude/settings.json`. It only
prints fixed text; it does not start Bun or read the working directory:

```json
{
  "hooks": {
    "UserPromptSubmit": [{
      "hooks": [{
        "type": "command",
        "command": "printf '%s\n' 'Use Memrain search/context_pack for past work and list_skills for procedures.'"
      }]
    }]
  }
}
```

To make past Claude Code sessions searchable, import them with
`memrain transcripts ingest`, or save each session as it ends with the
[session hook](../TRANSCRIPTS.md#claude-code-session-hook).

## Troubleshooting

| Symptom | First check |
|---|---|
| `401` with `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"` | The header reached Memrain without a valid token: a typo, a revoked token (`memrain auth list`), or a PAT pasted without `Bearer `. |
| `WWW-Authenticate: Bearer resource_metadata="…", scope="read write"` and Claude Code offers to sign in | No `Authorization` header was sent. Re-add the server with `--header`, or finish the OAuth sign-in with `/mcp`. |
| Browser shows `redirect_uri is not registered for this client` | The callback differs from the registered one in scheme, host or path. `memrain auth set-redirect-uris <client_id> http://localhost:8765/callback` fixes it without rotating the secret. |
| Callback carries `error=unauthorized_client` | The client has no secret and is in `client` mode while `/authorize` auto-approves. Register a confidential client (drop `--token-endpoint-auth-method none`). |
| `invalid_client` from `/token` | Wrong client secret. It cannot be recovered; register a new client. |
| A tool returns `insufficient_scope`, "requires the 'write' scope" | The token is read-only. Mint one with `--scopes read,write`, or re-register the client with `--scopes 'read write'`. |
| `permission_denied`, "is operator-only and not callable by a tenant token" | `stats`, `run_doctor`, `advisor`, `jobs_*`, `get_status_snapshot` and a few others answer only the operator. Expected for a scoped token; `sources_status` gives per-source health. |
| `budget_exhausted` | The token's daily cap is spent. Raise it with `memrain auth set-budget`, or wait for the UTC day to roll. |
| `whoami` shows `write_source: "default"` | The PAT was minted without `--source`. Revoke it (`memrain auth revoke <name>`) and mint again with `--source`. |
