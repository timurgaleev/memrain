#!/bin/bash
# Retired. This script used to fetch the static public bearer from Secrets
# Manager and register it in Claude Code. The bearer no longer rotates, and
# with MEMRAIN_PUBLIC_AUTH=oauth the server has none, so a registration made
# from it would fail on every call. It now stops before any AWS or `claude`
# call, so it can never put a dead bearer back.
#
# Connect Claude Code with a personal access token or OAuth instead:
# docs/clients/CLAUDE_CODE.md.

cat >&2 <<'MSG'
[mcp-refresh] retired: it no longer registers the static public bearer.
[mcp-refresh] Connect Claude Code with a personal access token (or OAuth) once:
[mcp-refresh]   claude mcp add --transport http --scope user memrain https://<host>/mcp \
[mcp-refresh]     --header "Authorization: Bearer <PAT>"
[mcp-refresh] Mint the PAT on the host with `memrain auth create <name> --source <src>`.
[mcp-refresh] Details: docs/clients/CLAUDE_CODE.md
MSG
exit 1
