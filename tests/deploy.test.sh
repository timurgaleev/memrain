#!/usr/bin/env bash
# tests/deploy.test.sh — deploy/deploy.sh against stub `docker` and `git`:
# the preflights refuse before anything starts, the data gates stop the app
# before the ingress, maintenance holds the ingress, and the happy path stops
# the ingress, starts the app alone and then the whole set without naming a
# service.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0
FAIL=0
TMPROOT="$(mktemp -d -t deploy-test.XXXXXX)"
finish() {
  rc=$?
  rm -rf "$TMPROOT"
  echo
  echo "deploy.test.sh: PASS=$PASS FAIL=$FAIL"
  if [ "$FAIL" -ne 0 ]; then exit 1; fi
  exit "$rc"
}
trap finish EXIT

die() { echo "  ✗ $*"; FAIL=$((FAIL + 1)); }
pass() { echo "  ✓ $*"; PASS=$((PASS + 1)); }

command -v jq >/dev/null 2>&1 || { echo "deploy.test.sh: jq not installed — skipping"; exit 0; }

# Stub state lives in $WS/stub:
#   pre_running      the app container runs before the deploy
#   legacy_running   a deploy-memex-1 container runs
#   config_fails     `compose config -q` fails
#   build_fails      `compose build` fails
#   status_hangs     `status` on the old app never returns
#   start_ignored    `compose start` leaves the ingress stopped
#   stop_partial     `compose stop` stops only the first service it names, fails
#   ps_fails         the next `compose ps` fails (once)
#   health.json      /health body after the build (version is filled in)
#   pre_build_status.json   `status` before the ingress is stopped
#   status.json      `status` output (pre and post deploy alike unless
#                    pre_status.json exists)
#   services         services `config --services` prints
#   running_after    services `ps --status running --services` prints after
#                    the ingress start; before it, an ingress service runs
#                    until `stop` names it (never, when stop_ignored exists)
#   calls.log        one line per docker/git call
write_stubs() {
  local bin="$1"
  mkdir -p "$bin"
  cat > "$bin/docker" <<'STUB'
#!/usr/bin/env bash
set -u
S="$STUB_DIR"
printf 'docker %s\n' "$*" >> "$S/calls.log"
case "$1" in
  ps)
    if [ -e "$S/legacy_running" ] && printf '%s' "$*" | grep -q memex; then echo deploy-memex-1; fi
    exit 0 ;;
  inspect)
    case "$*" in
      *State.Running*) if [ -e "$S/pre_running" ] || [ -e "$S/up_done" ]; then echo true; else echo false; fi ;;
      *State.Health.Status*) if [ -e "$S/up_done" ]; then echo healthy; else echo missing; fi ;;
    esac
    exit 0 ;;
  exec)
    case "$*" in
      *"cli.ts status"*)
        if [ -e "$S/status_hangs" ] && [ ! -e "$S/up_done" ]; then exec /bin/sleep 30; fi
        # An image older than `status --fast` refuses the flag.
        if [ -e "$S/no_fast" ] && [ ! -e "$S/up_done" ] && printf '%s' "$*" | grep -q -- '--fast'; then echo "unknown flag --fast" >&2; exit 1; fi
        # serve holds the PGLite data-dir lock; a second process cannot open it.
        if grep -q '"db":"pglite"' "$S/health.json"; then echo "PgliteLockedError: open in another process" >&2; exit 1; fi
        if [ ! -e "$S/up_done" ] && [ -e "$S/pre_build_status.json" ] && ! ls "$S"/stopped_* >/dev/null 2>&1; then cat "$S/pre_build_status.json"
        elif [ ! -e "$S/up_done" ] && [ -e "$S/pre_status.json" ]; then cat "$S/pre_status.json"; else cat "$S/status.json"; fi ;;
      *"/health"*) sed "s/@VERSION@/$(cat "$S/version")/" "$S/health.json" ;;
    esac
    exit 0 ;;
  logs) exit 0 ;;
  compose)
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        --env-file|-f) shift 2 ;;
        *) break ;;
      esac
    done
    case "$1" in
      config)
        if [ "${2:-}" = "-q" ]; then
          if [ -e "$S/config_fails" ]; then echo "service \"caddy\" depends on undefined service \"memex\"" >&2; exit 15; fi
          exit 0
        fi
        if [ "${2:-}" = "--services" ]; then cat "$S/services"; exit 0; fi ;;
      build) [ -e "$S/build_fails" ] && { echo "build failed" >&2; exit 17; }; exit 0 ;;
      up) case "$*" in *--no-deps*) touch "$S/up_done" ;; *) touch "$S/ingress_up" ;; esac; exit 0 ;;
      stop)
        shift
        if [ -e "$S/stop_partial" ]; then touch "$S/stopped_$1"; exit 1; fi
        if [ ! -e "$S/stop_ignored" ]; then for svc in "$@"; do touch "$S/stopped_$svc"; done; fi
        exit 0 ;;
      start)
        shift
        if [ ! -e "$S/start_ignored" ]; then for svc in "$@"; do rm -f "$S/stopped_$svc"; done; fi
        exit 0 ;;
      ps)
        if [ -e "$S/ps_fails" ]; then rm -f "$S/ps_fails"; echo "ps failed" >&2; exit 1; fi
        # The ingress is listed as running only from the second look on.
        if [ -e "$S/ingress_up" ] && [ -e "$S/ingress_late" ]; then rm -f "$S/ingress_late"; echo memrain; exit 0; fi
        if [ -e "$S/ingress_up" ]; then cat "$S/running_after" 2>/dev/null; exit 0; fi
        while read -r svc; do
          case "$svc" in
            cloudflared|caddy) [ -e "$S/stopped_$svc" ] || echo "$svc" ;;
          esac
        done < "$S/services"
        exit 0 ;;
    esac
    exit 0 ;;
esac
exit 0
STUB
  cat > "$bin/git" <<'STUB'
#!/usr/bin/env bash
printf 'git %s\n' "$*" >> "$STUB_DIR/calls.log"
cat "$STUB_DIR/version"
STUB
  cat > "$bin/sleep" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  chmod +x "$bin/docker" "$bin/git" "$bin/sleep"
}

N=0
# ws_new -> a repo-shaped workspace with deploy.sh, the guard library, a .env
# and a healthy postgres brain with 100 pages as the default stub state.
ws_new() {
  N=$((N + 1))
  WS="$TMPROOT/ws$N"
  S="$WS/stub"
  mkdir -p "$WS/deploy/lib" "$WS/deploy/.secrets" "$S/bin"
  cp "$REPO_ROOT/deploy/deploy.sh" "$WS/deploy/"
  cp "$REPO_ROOT/deploy/lib/legacy-guard.sh" "$WS/deploy/lib/"
  printf 'AWS_REGION=eu-west-1\n' > "$WS/.env"
  write_stubs "$S/bin"
  echo v1.0.0 > "$S/version"
  printf '{"ok":true,"db":"postgres","version":"@VERSION@"}\n' > "$S/health.json"
  status_json 100 true 2
  printf 'memrain\ncloudflared\n' > "$S/services"
  printf 'memrain\ncloudflared\n' > "$S/running_after"
}

# status_json PAGES SELF_ISSUED CLIENTS [FILE]
status_json() {
  printf '{\n  "ok": true,\n  "oauth_self_issued": %s,\n  "oauth_clients_live": %s,\n  "stats": {\n    "documents": 7,\n    "pages": %s\n  }\n}\n' \
    "$2" "$3" "$1" > "$S/${4:-status.json}"
}

run_deploy() {
  (cd "$WS" && env -i PATH="$S/bin:$PATH" HOME="$WS" STUB_DIR="$S" "$@" \
    bash deploy/deploy.sh) > "$WS/out.log" 2>&1
}

calls() { cat "$S/calls.log" 2>/dev/null; }
no_up() { ! calls | grep -q 'compose.* up '; }
no_ingress() { ! calls | grep -q 'compose.* up -d --no-build$'; }
stopped() { calls | grep -q 'compose.* stop memrain$'; }
# ingress_down SVC -> SVC was stopped before the app started, no other stop
# named anything but SVC or the app, and the ingress was never started again.
ingress_down() {
  local stop_at up_at
  stop_at="$(calls | grep -nE -- "compose.* stop $1\$" | head -n 1 | cut -d: -f1)"
  up_at="$(calls | grep -nE -- 'compose.* up -d --no-build --no-deps' | head -n 1 | cut -d: -f1)"
  [ -n "$stop_at" ] && [ -n "$up_at" ] && [ "$stop_at" -lt "$up_at" ] \
    && ! calls | grep 'compose.* stop ' | grep -vqE -- "stop ($1|memrain)\$"
}

echo "== deploy.sh =="

# 1. A legacy container is running: refuse before anything starts.
ws_new; touch "$S/legacy_running"
ec=0; run_deploy || ec=$?
if [ "$ec" -ne 0 ] && no_up && grep -q 'docker stop deploy-memex-1 && docker rm deploy-memex-1' "$WS/out.log"; then
  pass "legacy container running: exit $ec, no up, stop/rm printed"
else
  die "legacy container (exit $ec)"; cat "$WS/out.log"
fi

# 2. compose config fails on a legacy overlay: hint printed, no stop, no up.
ws_new; touch "$S/config_fails"
printf 'services:\n  caddy:\n    depends_on:\n      memex:\n        condition: service_healthy\n' > "$WS/overlay.yml"
ec=0; run_deploy COMPOSE_FILE=deploy/docker-compose.yml:overlay.yml || ec=$?
if [ "$ec" -eq 1 ] && no_up && ! calls | grep -q ' stop ' \
   && grep -q 'overlay.yml still names the pre-rename service' "$WS/out.log" \
   && grep -q "sed -i 's/" "$WS/out.log" && grep -q 'UPGRADING' "$WS/out.log"; then
  pass "config -q fails: sed hint for the legacy overlay, nothing touched"
else
  die "config -q failure (exit $ec)"; cat "$WS/out.log"
fi

# 3. db=pglite: the app is stopped and the ingress never starts.
ws_new; printf '{"ok":true,"db":"pglite","version":"@VERSION@"}\n' > "$S/health.json"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress; then
  pass "db=pglite: stop memrain, no ingress"
else
  die "db=pglite (exit $ec)"; cat "$WS/out.log"; calls
fi
# ... unless explicitly allowed: status cannot open a PGLite dir next to serve,
# so a running PGLite container is not pre-read and the page gates are skipped.
ws_new; touch "$S/pre_running"; printf '{"ok":true,"db":"pglite","version":"@VERSION@"}\n' > "$S/health.json"
if run_deploy DEPLOY_ALLOW_PGLITE=1 && ! stopped && ! no_ingress \
   && ! calls | grep -q 'cli.ts status' && grep -q 'WARN: db=pglite' "$WS/out.log"; then
  pass "db=pglite with DEPLOY_ALLOW_PGLITE=1: no status call, ingress started"
else
  die "DEPLOY_ALLOW_PGLITE"; cat "$WS/out.log"; calls
fi
# ... but an explicit page floor that cannot be checked fails closed.
ws_new; printf '{"ok":true,"db":"pglite","version":"@VERSION@"}\n' > "$S/health.json"
ec=0; run_deploy DEPLOY_ALLOW_PGLITE=1 DEPLOY_MIN_PAGES=10 || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress && grep -q 'cannot be checked on PGLite' "$WS/out.log"; then
  pass "db=pglite + DEPLOY_MIN_PAGES: stop, no ingress"
else
  die "pglite floor (exit $ec)"; cat "$WS/out.log"
fi

# 4. pages=0, and pages below the running container's count.
ws_new; status_json 0 true 0
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress && ingress_down cloudflared; then
  pass "pages=0: stop, no ingress; the ingress stopped before the app stays down"
else
  die "pages=0 (exit $ec)"; cat "$WS/out.log"
fi
ws_new; touch "$S/pre_running"; status_json 100 true 0 pre_status.json; status_json 99 true 0
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress && grep -q 'fewer than the 100' "$WS/out.log"; then
  pass "pages < pages of the running container: stop, no ingress"
else
  die "pages < pre (exit $ec)"; cat "$WS/out.log"
fi

# Deleted pages cleared at start lower the count of all rows, not of live ones.
ws_new; touch "$S/pre_running"
printf '{"ok":true,"oauth_self_issued":true,"oauth_clients_live":0,"stats":{"pages":100,"live_pages":90}}\n' > "$S/pre_status.json"
status_json 93 true 0
if run_deploy && ! stopped && ! no_ingress; then
  pass "deleted pages cleared at start: the deploy goes on"
else
  die "cleared deleted pages"; cat "$WS/out.log"
fi
ws_new; touch "$S/pre_running"
printf '{"ok":true,"oauth_self_issued":true,"oauth_clients_live":0,"stats":{"pages":100,"live_pages":90}}\n' > "$S/pre_status.json"
status_json 89 true 0
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && grep -q 'fewer than the 90' "$WS/out.log"; then
  pass "fewer pages than were live: stop"
else
  die "fewer than live (exit $ec)"; cat "$WS/out.log"
fi

# A running image older than `status --fast` is pre-read with plain `status`.
ws_new; touch "$S/pre_running" "$S/no_fast"; status_json 100 true 0 pre_status.json; status_json 100 true 0
if run_deploy && ! stopped && ! no_ingress && calls | grep -q 'cli.ts status$'; then
  pass "old running image without status --fast: pre-read falls back to status"
else
  die "status --fast fallback"; cat "$WS/out.log"; calls
fi

# 5. No running container: DEPLOY_MIN_PAGES is the floor.
ws_new; status_json 9 true 0
ec=0; run_deploy DEPLOY_MIN_PAGES=10 || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress; then
  pass "no container + DEPLOY_MIN_PAGES=10 + pages=9: stop, no ingress"
else
  die "DEPLOY_MIN_PAGES floor (exit $ec)"; cat "$WS/out.log"
fi
# ... and the larger of the two wins when a container runs.
ws_new; touch "$S/pre_running"; status_json 5 true 0 pre_status.json; status_json 9 true 0
ec=0; run_deploy DEPLOY_MIN_PAGES=10 || ec=$?
if [ "$ec" -eq 1 ] && stopped; then
  pass "running container with fewer pages than DEPLOY_MIN_PAGES: the larger floor wins"
else
  die "max floor (exit $ec)"; cat "$WS/out.log"
fi

# 6. A non-integer DEPLOY_MIN_PAGES fails before anything runs.
for bad in abc -1 1.5 ' 3'; do
  ws_new
  ec=0; run_deploy "DEPLOY_MIN_PAGES=$bad" || ec=$?
  if [ "$ec" -eq 1 ] && no_up && [ ! -s "$S/calls.log" ]; then
    pass "DEPLOY_MIN_PAGES='$bad': exit 1 before any docker call"
  else
    die "DEPLOY_MIN_PAGES='$bad' (exit $ec)"; cat "$WS/out.log"
  fi
done

# 7. OAuth clients exist but self-issued OAuth is off.
ws_new; status_json 100 false 3
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && no_ingress; then
  pass "oauth_self_issued=false with 3 clients: stop, no ingress"
else
  die "oauth gate (exit $ec)"; cat "$WS/out.log"
fi
ws_new; status_json 100 false 0
if run_deploy && ! no_ingress; then
  pass "oauth_self_issued=false with no clients: passes"
else
  die "oauth gate without clients"; cat "$WS/out.log"
fi

# 8. Maintenance: every gate runs, the ingress is held, exit 0.
ws_new; printf '{"ok":true,"db":"postgres","version":"@VERSION@","maintenance":true}\n' > "$S/health.json"
if run_deploy && no_ingress && ! stopped && ingress_down cloudflared \
   && grep -qx 'HELD: maintenance on; ingress not started' "$WS/out.log" \
   && [ "$(grep -c '^HELD' "$WS/out.log")" -eq 1 ] && ! grep -q '^OK:' "$WS/out.log"; then
  pass "maintenance: ingress stopped before the app and not restarted, HELD line, exit 0"
else
  die "maintenance hold"; cat "$WS/out.log"; calls
fi
# ... a failing gate still fails in maintenance.
ws_new; printf '{"ok":true,"db":"postgres","version":"@VERSION@","maintenance":true}\n' > "$S/health.json"
status_json 0 true 0
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && ! grep -q '^HELD' "$WS/out.log"; then
  pass "maintenance + pages=0: the gate still fails"
else
  die "maintenance gate (exit $ec)"; cat "$WS/out.log"
fi
# ... and the override starts the ingress.
ws_new; printf '{"ok":true,"db":"postgres","version":"@VERSION@","maintenance":true}\n' > "$S/health.json"
if run_deploy DEPLOY_ALLOW_INGRESS_IN_MAINTENANCE=1 && ! no_ingress && ! grep -q '^HELD' "$WS/out.log"; then
  pass "maintenance + DEPLOY_ALLOW_INGRESS_IN_MAINTENANCE=1: ingress up"
else
  die "maintenance override"; cat "$WS/out.log"
fi

# 9. Preflight C: Postgres required but no URL staged.
ws_new; printf 'MEMEX_REQUIRE_POSTGRES=1   # inline comment\n' >> "$WS/.env"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && no_up && grep -q 'fetch-secrets.sh' "$WS/out.log"; then
  pass "REQUIRE_POSTGRES=1 (legacy name) without a staged URL: exit 1, no up"
else
  die "REQUIRE without URL (exit $ec)"; cat "$WS/out.log"
fi
ws_new; printf 'MEMRAIN_REQUIRE_POSTGRES=1\n' >> "$WS/.env"
printf 'MEMRAIN_POSTGRES_URL=postgres://u:p@db/x\n' > "$WS/deploy/.secrets/memrain.env"
if run_deploy && ! no_ingress; then
  pass "REQUIRE_POSTGRES=1 with the URL staged in memrain.env: deploys"
else
  die "REQUIRE with URL"; cat "$WS/out.log"
fi

# 9b. Only the pre-rename memex.env is staged: refuse before anything starts.
ws_new; printf 'MEMEX_PUBLIC_BEARER=x\n' > "$WS/deploy/.secrets/memex.env"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && no_up && grep -q 'memrain.env does not' "$WS/out.log" && grep -q 'fetch-secrets.sh' "$WS/out.log"; then
  pass "legacy memex.env without memrain.env: exit 1, no up"
else
  die "legacy memex.env only (exit $ec)"; cat "$WS/out.log"
fi
ws_new; printf 'MEMEX_PUBLIC_BEARER=x\n' > "$WS/deploy/.secrets/memex.env"
printf 'MEMRAIN_PUBLIC_BEARER=x\n' > "$WS/deploy/.secrets/memrain.env"
if run_deploy && ! no_ingress; then
  pass "memex.env next to memrain.env: deploys"
else
  die "both env files"; cat "$WS/out.log"
fi

# 10. Happy path: the order of the calls and the shape of each.
ws_new; printf 'COMPOSE_FILE=deploy/docker-compose.yml:/etc/memrain/compose.caddy.yml\n' >> "$WS/.env"
printf 'memrain\ncaddy\nbackup\n' > "$S/services"; printf 'memrain\ncaddy\nbackup\n' > "$S/running_after"
if run_deploy; then
  # First occurrence of each step, in the order the steps must run.
  in_order=1 prev=0
  for pat in 'compose.* config -q' '^docker ps ' '^git describe' 'compose.* build memrain$' \
             'compose.* stop caddy$' 'compose.* ps --status running' 'compose.* up -d --no-build --no-deps' \
             'State.Health' 'exec deploy-memrain-1 wget' 'cli.ts status' 'compose.* up -d --no-build$'; do
    at="$(calls | grep -nE -- "$pat" | head -n 1 | cut -d: -f1)"
    if [ -z "$at" ] || [ "$at" -le "$prev" ]; then in_order=0; echo "    out of order or missing: $pat"; fi
    prev="${at:-$prev}"
  done
  up_app="$(calls | grep 'compose.* up -d --no-build --no-deps')"
  up_all="$(calls | grep 'compose.* up -d --no-build$')"
  if [ "$in_order" -eq 1 ] \
     && printf '%s' "$up_app" | grep -q -- '-f deploy/docker-compose.yml -f /etc/memrain/compose.caddy.yml' \
     && printf '%s' "$up_app" | grep -q -- 'up -d --no-build --no-deps memrain$' \
     && ! calls | grep -q -- 'up .*--build' \
     && printf '%s' "$up_all" | grep -q -- 'up -d --no-build$' \
     && calls | grep -q 'compose.* stop caddy$' && ! calls | grep -qE 'stop .*(cloudflared|backup|memrain)' \
     && ! calls | grep -q -- '--remove-orphans' \
     && ! calls | grep -qE 'up .*cloudflared' \
     && calls | grep -qx "git describe --tags --match v\[0-9\]\* --always --dirty" \
     && grep -qx 'OK: deploy-memrain-1 healthy, serving v1.0.0, db=postgres, pages=100, ingress up' "$WS/out.log"; then
    pass "happy path: preflights → build → caddy stopped → app alone → gates → ingress; two -f; no orphans flag; no named ingress"
  else
    die "happy path shape"; calls; cat "$WS/out.log"
  fi
else
  die "happy path failed"; cat "$WS/out.log"; calls
fi

# 11. The stamp gate: a container serving another version fails.
ws_new; printf '{"ok":true,"db":"postgres","version":"v0.9.9"}\n' > "$S/health.json"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && no_ingress && grep -q "container serves 'v0.9.9'" "$WS/out.log"; then
  pass "stamp mismatch: exit 1, no ingress"
else
  die "stamp gate (exit $ec)"; cat "$WS/out.log"
fi

# 12. A service that did not come up after the ingress start fails the deploy.
ws_new; printf 'memrain\n' > "$S/running_after"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && grep -q 'not running after the ingress start: cloudflared' "$WS/out.log"; then
  pass "ingress service not running: exit 1"
else
  die "running-services check (exit $ec)"; cat "$WS/out.log"
fi

# ... but one that needs a moment to be listed as running does not.
ws_new; touch "$S/ingress_late"
if run_deploy && grep -q 'ingress up' "$WS/out.log"; then
  pass "ingress service running a moment later: deploy succeeds"
else
  die "late ingress"; cat "$WS/out.log"
fi

# 13. A log line printed before the status JSON does not break the gates.
ws_new; { echo '[memrain] note: something on stdout'; cat "$S/status.json"; } > "$S/status.tmp" && mv "$S/status.tmp" "$S/status.json"
if run_deploy && grep -q 'pages=100, ingress up' "$WS/out.log"; then
  pass "status with a log line before the JSON: gates still read it"
else
  die "status prefix line"; cat "$WS/out.log"
fi

# 14. The ingress does not stop: the app is never started.
ws_new; touch "$S/stop_ignored"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && no_up && grep -q 'cloudflared is still running after stop' "$WS/out.log"; then
  pass "ingress still running after stop: exit 1, app not started"
else
  die "ingress stop verification (exit $ec)"; cat "$WS/out.log"; calls
fi

# 15. The stamp gate exits without gate_fail: the ingress still stays down.
ws_new; printf '{"ok":true,"db":"postgres","version":"v0.9.9"}\n' > "$S/health.json"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && ingress_down cloudflared && no_ingress; then
  pass "stamp mismatch: the ingress stopped before the app stays down"
else
  die "stamp gate ingress (exit $ec)"; cat "$WS/out.log"; calls
fi

# 16. No ingress service in the set: nothing is stopped.
ws_new; printf 'memrain\n' > "$S/services"; printf 'memrain\n' > "$S/running_after"
if run_deploy && ! calls | grep -q 'compose.* stop '; then
  pass "no ingress service: no stop call, deploy passes"
else
  die "no ingress service"; cat "$WS/out.log"; calls
fi

# 17. A failed build: the ingress is never stopped and the running app is
# never touched.
ws_new; touch "$S/pre_running" "$S/build_fails"
ec=0; run_deploy || ec=$?
if [ "$ec" -ne 0 ] && calls | grep -q 'compose.* build memrain$' \
   && ! calls | grep -qE 'compose.* (stop|up|ps) '; then
  pass "build fails: exit $ec, ingress never stopped, app untouched"
else
  die "build failure (exit $ec)"; cat "$WS/out.log"; calls
fi

# 18. The page floor is read after the ingress is down: writes that land
# while the image builds count, and the snapshot sits between the ingress
# stop and the app start.
ws_new; touch "$S/pre_running"
status_json 50 true 0 pre_build_status.json; status_json 100 true 0 pre_status.json; status_json 99 true 0
ec=0; run_deploy || ec=$?
stop_at="$(calls | grep -nE 'compose.* stop cloudflared$' | head -n 1 | cut -d: -f1)"
snap_at="$(calls | grep -n 'cli.ts status' | head -n 1 | cut -d: -f1)"
up_at="$(calls | grep -nE 'compose.* up -d --no-build --no-deps' | head -n 1 | cut -d: -f1)"
build_at="$(calls | grep -nE 'compose.* build memrain$' | head -n 1 | cut -d: -f1)"
if [ "$ec" -eq 1 ] && stopped && no_ingress && grep -q 'fewer than the 100' "$WS/out.log" \
   && [ -n "$build_at" ] && [ -n "$stop_at" ] && [ -n "$snap_at" ] && [ -n "$up_at" ] \
   && [ "$build_at" -lt "$stop_at" ] && [ "$stop_at" -lt "$snap_at" ] && [ "$snap_at" -lt "$up_at" ]; then
  pass "page floor taken after the ingress stop (100, not the pre-build 50): build → stop → snapshot → app up"
else
  die "floor after ingress stop (exit $ec)"; cat "$WS/out.log"; calls
fi

# 19. The old app's page count cannot be read: the old app was never touched,
# so the ingress is started again and the new app is not.
ws_new; touch "$S/pre_running"; printf '{"ok":true}\n' > "$S/pre_status.json"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && calls | grep -q 'compose.* start cloudflared$' \
   && ! calls | grep -q 'compose.* up ' && grep -q 'page count cannot be read' "$WS/out.log" \
   && grep -q 'ingress restarted (cloudflared)' "$WS/out.log"; then
  pass "unreadable floor after the ingress stop: exit 1, ingress started again, app not started"
else
  die "unreadable floor (exit $ec)"; cat "$WS/out.log"; calls
fi

# 20. The old app's status read hangs: it is cut off after
# DEPLOY_STATUS_TIMEOUT, the ingress is started again and confirmed running,
# and the new app is never started.
ws_new; touch "$S/pre_running" "$S/status_hangs"
t0=$SECONDS
ec=0; run_deploy DEPLOY_STATUS_TIMEOUT=1 || ec=$?
took=$((SECONDS - t0))
start_at="$(calls | grep -nE 'compose.* start cloudflared$' | head -n 1 | cut -d: -f1)"
ps_after="$(calls | sed -n "${start_at:-1},\$p" | grep -c 'compose.* ps --status running')"
if [ "$ec" -eq 1 ] && [ "$took" -lt 20 ] && [ -n "$start_at" ] && [ "$ps_after" -ge 1 ] \
   && [ ! -e "$S/stopped_cloudflared" ] && ! calls | grep -q 'compose.* up ' \
   && grep -q 'ingress restarted (cloudflared)' "$WS/out.log"; then
  pass "status read hangs: cut off after 1s, ingress restarted and verified, app not started"
else
  die "hanging status (exit $ec, ${took}s)"; cat "$WS/out.log"; calls
fi

# 21. The restart does not bring the ingress back: that is reported.
ws_new; touch "$S/pre_running" "$S/start_ignored"; printf '{"ok":true}\n' > "$S/pre_status.json"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && grep -q 'cloudflared is not running after the restart' "$WS/out.log"; then
  pass "ingress restart not confirmed: exit 1, reported"
else
  die "restart verification (exit $ec)"; cat "$WS/out.log"
fi

# 22. A bad DEPLOY_STATUS_TIMEOUT fails before any docker call.
for bad in 0 abc -5 1.5; do
  ws_new
  ec=0; run_deploy "DEPLOY_STATUS_TIMEOUT=$bad" || ec=$?
  if [ "$ec" -eq 1 ] && [ ! -s "$S/calls.log" ] && grep -q 'DEPLOY_STATUS_TIMEOUT must be a positive integer' "$WS/out.log"; then
    pass "DEPLOY_STATUS_TIMEOUT='$bad': exit 1 before any docker call"
  else
    die "DEPLOY_STATUS_TIMEOUT='$bad' (exit $ec)"; cat "$WS/out.log"
  fi
done

# 23. No `timeout` on the host: fail before any docker call.
ws_new; mkdir -p "$S/tools"
for tool in bash env jq sed tail grep cat dirname printf; do
  p="$(command -v "$tool" 2>/dev/null)" && [ -x "$p" ] && ln -sf "$p" "$S/tools/$tool"
done
ec=0
(cd "$WS" && env -i PATH="$S/bin:$S/tools" HOME="$WS" STUB_DIR="$S" bash deploy/deploy.sh) > "$WS/out.log" 2>&1 || ec=$?
if [ "$ec" -eq 1 ] && [ ! -s "$S/calls.log" ] && grep -q 'timeout is required' "$WS/out.log"; then
  pass "no timeout binary: exit 1 before any docker call"
else
  die "missing timeout (exit $ec)"; cat "$WS/out.log"
fi

# 24. Any failure between the ingress stop and the app swap restores the
# ingress: a stop that fails midway, and a failing running-services check.
ws_new; touch "$S/pre_running" "$S/stop_partial"
printf 'memrain\ncaddy\ncloudflared\n' > "$S/services"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && calls | grep -q 'compose.* start caddy cloudflared$' \
   && [ ! -e "$S/stopped_caddy" ] && [ ! -e "$S/stopped_cloudflared" ] \
   && ! calls | grep -q 'compose.* up ' && grep -q 'ingress restarted (caddy cloudflared)' "$WS/out.log"; then
  pass "stop fails midway: exit 1, ingress restored and verified, app not started"
else
  die "partial stop (exit $ec)"; cat "$WS/out.log"; calls
fi
ws_new; touch "$S/pre_running" "$S/ps_fails"
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && calls | grep -q 'compose.* start cloudflared$' \
   && [ ! -e "$S/stopped_cloudflared" ] && ! calls | grep -q 'compose.* up ' \
   && grep -q 'cannot confirm the ingress stopped' "$WS/out.log" \
   && grep -q 'ingress restarted (cloudflared)' "$WS/out.log"; then
  pass "running-services check fails: exit 1, ingress restored and verified, app not started"
else
  die "ps failure (exit $ec)"; cat "$WS/out.log"; calls
fi
# ... and after the swap a failed gate still leaves the ingress down.
ws_new; touch "$S/pre_running"; status_json 0 true 0
ec=0; run_deploy || ec=$?
if [ "$ec" -eq 1 ] && stopped && ! calls | grep -q 'compose.* start ' && [ -e "$S/stopped_cloudflared" ]; then
  pass "gate failure after the swap: no ingress restore"
else
  die "post-swap gate (exit $ec)"; cat "$WS/out.log"; calls
fi

# 25. The checkout the code index reads follows the deployed commit. Real git
# here: only `describe` is stubbed.
REAL_GIT="$(command -v git)"
ws_code() {
  ws_new; CODE="$TMPROOT/code$N"
  cat > "$S/bin/git" <<STUB
#!/usr/bin/env bash
printf 'git %s\n' "\$*" >> "\$STUB_DIR/calls.log"
[ "\$1" = describe ] && { cat "\$STUB_DIR/version"; exit 0; }
exec "$REAL_GIT" "\$@"
STUB
  local g=("$REAL_GIT" -C "$WS" -c user.name=t -c user.email=t@example.test)
  "$REAL_GIT" init -q "$WS"
  echo old > "$WS/a.ts"; "${g[@]}" add a.ts deploy/deploy.sh; "${g[@]}" commit -qm one
  "$REAL_GIT" clone -q "$WS" "$CODE"
  echo new > "$WS/a.ts"; "${g[@]}" commit -qam two
  printf 'EFS_REPO=%s\n' "$CODE" >> "$WS/.env"
}
ws_code
if run_deploy && [ "$(cat "$CODE/a.ts")" = new ] && grep -q 'code index checkout moved' "$WS/out.log"; then
  pass "code index checkout moves to the deployed commit"
else
  die "code index checkout did not move"; cat "$WS/out.log"
fi
ws_code; echo mine > "$CODE/a.ts"
if run_deploy && [ "$(cat "$CODE/a.ts")" = mine ] && grep -q 'has local changes' "$WS/out.log"; then
  pass "code index checkout with local changes is left alone, the deploy goes on"
else
  die "code index checkout with local changes"; cat "$WS/out.log"
fi
ws_code; rm -rf "$CODE/.git"; "$REAL_GIT" init -q "$CODE"; rm -rf "$CODE/deploy"
if run_deploy && [ "$(cat "$CODE/a.ts")" = old ]; then
  pass "another project in EFS_REPO is not touched"
else
  die "another project in EFS_REPO"; cat "$WS/out.log"
fi
# A clean checkout with a deploy/deploy.sh of its own is still another project:
# one with its own history, and one that split off from this history.
foreign="$TMPROOT/foreign"
fg=("$REAL_GIT" -C "$foreign" -c user.name=t -c user.email=t@example.test)
"$REAL_GIT" init -q "$foreign"; mkdir -p "$foreign/deploy"
echo theirs > "$foreign/a.ts"; echo 'echo theirs' > "$foreign/deploy/deploy.sh"
"${fg[@]}" add a.ts deploy/deploy.sh; "${fg[@]}" commit -qm theirs
for other in "with its own history" "split off from this one"; do
  ws_code
  if [ "$other" = "with its own history" ]; then
    rm -rf "$CODE"; "$REAL_GIT" clone -q "$foreign" "$CODE"
  else
    echo theirs > "$CODE/a.ts"; "$REAL_GIT" -C "$CODE" -c user.name=t -c user.email=t@example.test commit -qam theirs
  fi
  before="$("$REAL_GIT" -C "$CODE" rev-parse HEAD)"; deployed="$("$REAL_GIT" -C "$WS" rev-parse HEAD)"
  if run_deploy && [ "$("$REAL_GIT" -C "$CODE" rev-parse HEAD)" = "$before" ] && [ "$(cat "$CODE/a.ts")" = theirs ] \
     && "$REAL_GIT" -C "$CODE" symbolic-ref -q HEAD >/dev/null \
     && ! "$REAL_GIT" -C "$CODE" cat-file -e "$deployed" 2>/dev/null && grep -q 'not a checkout of this project' "$WS/out.log"; then
    pass "a checkout ${other} is neither fetched into nor moved, the deploy goes on"
  else
    die "a checkout ${other}"; cat "$WS/out.log"
  fi
done
# A shallow clone of this project knows only its tip, which this checkout has.
ws_code; rm -rf "$CODE"; "$REAL_GIT" clone -q --depth 1 --branch "$("$REAL_GIT" -C "$WS" branch --show-current)" "file://$WS" "$CODE"
echo newer > "$WS/a.ts"; "$REAL_GIT" -C "$WS" -c user.name=t -c user.email=t@example.test commit -qam three
if [ -f "$CODE/.git/shallow" ] && run_deploy && [ "$(cat "$CODE/a.ts")" = newer ]; then
  pass "a shallow code index checkout moves too"
else
  die "shallow code index checkout"; cat "$WS/out.log"
fi
# Back to an older release: the checkout is ahead of the deployed commit.
ws_code; "$REAL_GIT" -C "$CODE" pull -q; "$REAL_GIT" -C "$WS" checkout -q --detach HEAD~1
was="$(cat "$CODE/a.ts")"
if run_deploy && [ "$was" = new ] && [ "$(cat "$CODE/a.ts")" = old ]; then
  pass "code index checkout follows a rollback"
else
  die "code index checkout on a rollback"; cat "$WS/out.log"
fi
