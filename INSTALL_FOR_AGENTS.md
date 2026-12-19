# Memrain install contract for AI agents

This page is for an AI coding agent (Claude Code, Codex, Cursor and the like)
asked to "connect Memrain" or "install Memrain". It says what to run, in what
order, and what to tell the user. People should start at
[docs/QUICKSTART.md](docs/QUICKSTART.md) instead.

Memrain is a remote brain: a server reached over MCP at `<issuer>/mcp`
(`<issuer>` is its public origin, for example `https://brain.example.com`, or
`http://127.0.0.1:18790` for a local try-out). You never install anything into
the brain from the agent's machine; you connect to it.

Rules for every step:

- Ask the user before anything that costs money, creates cloud resources or
  sends their data somewhere new. Installing the server on AWS does all three.
- Never print a token into the chat, a log or a file in a repository. Never put
  it on a command line that is saved in shell history when a prompt or an
  environment variable works.
- A command that fails is reported to the user with its exact error. Do not
  retry with weaker settings.

## Step 1: Is there a server?

Ask the user for the issuer URL. Check it answers:

<!-- install-canary:health -->
```bash
curl -fsS <issuer>/health
```

`{"ok":true,...}` means it runs. No server yet: either try it locally (Docker,
no cloud account, no cost) or install it on AWS ([docs/QUICKSTART.md](docs/QUICKSTART.md),
needs the user's AWS account and their yes, it has a monthly cost).

<!-- install-canary:local -->
```bash
git clone https://github.com/<your-github-username>/memrain.git && cd memrain
make local-up
```

`make local-up` prints the MCP URL and an access token for the local brain.

## Step 2: Get a credential

Someone with a shell on the server mints a personal access token for this
agent. On a Docker host the CLI is `docker exec deploy-memrain-1 bun run src/cli.ts`;
below it is written `memrain`. Without `--source` the token writes to
`default`, the owner's own space.

<!-- install-canary:token -->
```bash
memrain auth create <agent-name> --source default
```

The token is printed once. The user keeps it; you need it only for the next
step. Browser clients (claude.ai, ChatGPT) use OAuth instead and need no
token: see [docs/clients/](docs/clients/).

## Step 3: Connect the agent

`memrain connect` prints the exact commands for a harness, with the token read
from a file or the environment instead of the command line:

<!-- install-canary:connect -->
```bash
memrain connect claude-code --issuer <issuer>
memrain connect codex --issuer <issuer>
```

**Claude Code, plugin (recommended).** The plugin adds the MCP server and the
skills that teach you how to use it. Claude Code asks for the URL and the
token and keeps the token as a secret, outside any settings file.

<!-- install-canary:claude-code-plugin -->
```bash
claude plugin marketplace add <your-github-username>/memrain
claude plugin install memrain@memrain
```

**Codex.** Codex reads the token from an environment variable named in
`~/.codex/config.toml`:

<!-- install-canary:codex -->
```toml
[mcp_servers.memrain]
url = "<issuer>/mcp"
bearer_token_env_var = "BRAIN_MCP_TOKEN"
```

Other clients: [docs/clients/](docs/clients/).

## Step 4: Verify

From any machine with the repository checked out, one command checks health,
OAuth discovery, MCP and what the credential may do:

<!-- install-canary:verify -->
```bash
memrain auth doctor <issuer> --token-file <file with the token, mode 0600>
```

Then, in the agent, call the `whoami` tool: it names the credential's write
source, read sources and callable tools. Tell the user which source you write
to.

## Step 5: First session

Call `context_pack` at the start of a session for the people and projects in
play, and `search` or `query` before answering from your own knowledge. With
the Claude Code plugin a session-start hook does the first call for you (at
most 3 seconds, nothing from the session is sent; `MEMRAIN_HOOKS=0` or the
plugin's "Session context" option turns it off).

For the brain owner, `propose_jobs` (in the `review` tool pack:
`request_tools {"pack": "review"}`) lists a few jobs the brain could take off
the user's hands, ranked by minutes saved. Offer one at a time and ask before
acting on any of them.

Skills: `list_skills` with a query finds the procedure for a task, `get_skill`
reads it. Every skill follows [conventions/ask-before-acting.md](deploy/skills/conventions/ask-before-acting.md).

## Spending and background work

A new brain starts with a $1.00 daily spending limit for paid model calls,
connected accounts allowed and a few background tasks on; nothing syncs until
the owner connects an account. The owner changes all of it in the admin panel
(`<issuer>/admin`). Do not raise a limit or turn a feature on for the user;
tell them where the switch is and let them choose.
