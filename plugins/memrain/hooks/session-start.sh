#!/bin/sh
# Memrain session-start hook (Claude Code plugin).
#
# Asks the brain for this session's context (the context_pack tool with
# session_start) and prints it, so it reaches the agent as session context.
#
# Fail-open: any problem (no curl, no token, server down, slow answer, bad
# reply) prints nothing and exits 0, so the session starts as if the hook
# were not there. Bounded: one request, at most 3 seconds.
# Kill switch: MEMRAIN_HOOKS=0 in the environment, or turn the plugin's
# "Session context" option off.
# Token: read from CLAUDE_PLUGIN_OPTION_TOKEN (the plugin's sensitive setting)
# and handed to curl on stdin as a config line, never on a command line.
# Nothing from the session (prompt, transcript) is sent.

[ "${MEMRAIN_HOOKS:-1}" = "0" ] && exit 0
case "${CLAUDE_PLUGIN_OPTION_SESSION_CONTEXT:-true}" in false|0|no|off) exit 0 ;; esac
url="${CLAUDE_PLUGIN_OPTION_MCP_URL:-}"
token="${CLAUDE_PLUGIN_OPTION_TOKEN:-}"
[ -n "$url" ] && [ -n "$token" ] || exit 0
# Plain http only to this machine: the host must end at a port or a path.
case "$url" in https://*|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*|http://\[::1\]:*) ;; *) exit 0 ;; esac
command -v curl >/dev/null 2>&1 || exit 0
case "$token" in *'"'*|*'\'*|*"
"*) exit 0 ;; esac

body='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"context_pack","arguments":{"session_start":true}}}'
reply=$(printf 'header = "Authorization: Bearer %s"\n' "$token" |
  curl -fsS --max-time 3 --proto '=https,http' -K - \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    --data "$body" "$url" 2>/dev/null) || exit 0
[ -n "$reply" ] || exit 0

# The tool's answer is JSON inside the JSON-RPC reply; print its `text` field.
text=""
if command -v jq >/dev/null 2>&1; then
  text=$(printf '%s' "$reply" | jq -r '.result.content[0].text | fromjson | .text // empty' 2>/dev/null)
elif command -v node >/dev/null 2>&1; then
  text=$(printf '%s' "$reply" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const t=JSON.parse(JSON.parse(s).result.content[0].text).text;if(typeof t==="string")process.stdout.write(t)}catch{}})' 2>/dev/null)
elif [ -x /usr/bin/plutil ]; then
  inner=$(printf '%s' "$reply" | /usr/bin/plutil -extract result.content.0.text raw -o - - 2>/dev/null) &&
    text=$(printf '%s' "$inner" | /usr/bin/plutil -extract text raw -o - - 2>/dev/null)
fi
[ -n "$text" ] && printf '%s\n' "$text"
exit 0
