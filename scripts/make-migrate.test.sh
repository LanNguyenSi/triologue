#!/usr/bin/env bash
# Behaviour guards for the `make migrate` target. Without the opt-in a failing
# first `prisma migrate deploy` must fail the target right away: the original
# error, then one line naming the opt-in, and no `prisma migrate resolve`
# call. The recovery (two resolve calls and a second deploy) runs only when
# MIGRATE_RECOVERY is exactly 1, as a make variable or in the environment,
# with the make variable winning when both are given; absent, empty and 0 all
# keep it off. With the opt-in a failing second deploy still fails the target
# (the recipe's set -e). The target runs with COMPOSE pointed at a stub that
# logs every call's arguments and fails on demand, so no Docker is needed.
# Also covers restart-api, and `make dev`, `make dev-full` and `make status`
# against the dev stack: they wait for the containers' health and fail on an
# unhealthy container or a failing migration.
# Negative controls run the same checks against mutated Makefile copies in a
# temp dir, so a check weakened to always-true fails this script.
#   bash scripts/make-migrate.test.sh
# MAKE_MIGRATE_TMPDIR forces the temp dir base path (needed where
# `mktemp -d` ignores TMPDIR, e.g. macOS).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MAKEFILE="$ROOT/Makefile"

if [ -n "${MAKE_MIGRATE_TMPDIR:-}" ]; then
  WORKDIR="$(mktemp -d "${MAKE_MIGRATE_TMPDIR%/}/mm.XXXXXXXX")"
else
  WORKDIR="$(mktemp -d)"
fi
trap 'rm -rf "$WORKDIR"' EXIT

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

STUB="$WORKDIR/compose-stub"
cat > "$STUB" <<'STUB_EOF'
#!/usr/bin/env bash
# Stub for the COMPOSE make variable: logs the arguments of every call and
# fails per the mode file next to it. Modes: ok (everything succeeds),
# fail-first-deploy (only the first `prisma migrate deploy` fails),
# fail-all-deploys (every `prisma migrate deploy` fails). Resolve calls
# always succeed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$*" >> "$here/calls.log"
last="${*: -1}"
mode="$(cat "$here/mode")"
kind=other
# restart-api calls (matched on the whole argument string).
case "$*" in
  "restart api") kind=restart_api ;;
  *"up -d --force-recreate --no-deps frontend") kind=frontend ;;
  "ps") kind=ps ;;
esac
case "$last" in
  *"prisma migrate deploy"*) kind=deploy ;;
  *"migrate resolve --rolled-back 20260221_agent_visibility"*) kind=resolve_agent ;;
  *"migrate resolve --rolled-back 20260221_byoa_unified_agents"*) kind=resolve_byoa ;;
esac
case "$mode:$kind" in
  fail-first-deploy:deploy)
    if [ "$(grep -c 'prisma migrate deploy' "$here/calls.log")" -eq 1 ]; then
      echo "STUB deploy error: simulated migrate deploy failure" >&2
      exit 1
    fi
    ;;
  fail-all-deploys:deploy)
    echo "STUB deploy error: simulated migrate deploy failure" >&2
    exit 1
    ;;
  restart-fails:restart_api)
    echo "STUB restart error: simulated api restart failure" >&2
    exit 1
    ;;
  frontend-fails:frontend)
    echo "STUB frontend error: simulated frontend recreate failure" >&2
    exit 1
    ;;
esac
STUB_EOF
chmod +x "$STUB"

OUT=""
STATUS=0
LOG=""
SEQ_DEPLOY="npx prisma migrate deploy"
SEQ_RECOVERY="npx prisma migrate deploy
npx prisma migrate resolve --rolled-back 20260221_agent_visibility
npx prisma migrate resolve --rolled-back 20260221_byoa_unified_agents
npx prisma migrate deploy"

# invoke <makefile> <mode> <env-spec> <cli-spec>; a spec of "-" means unset,
# "" means set but empty. Sets OUT (merged recipe output), STATUS (make's
# exit code) and LOG (the stub call log, one line of arguments per call).
invoke() {
  local makefile="$1" mode="$2" envspec="$3" clispec="$4" dir
  dir="$(mktemp -d "$WORKDIR/case.XXXXXXXX")"
  printf '%s' "$mode" > "$dir/mode"
  cp "$STUB" "$dir/compose"
  chmod +x "$dir/compose"
  unset MIGRATE_RECOVERY
  if [ "$envspec" != "-" ]; then export MIGRATE_RECOVERY="$envspec"; fi
  STATUS=0
  if [ "$clispec" = "-" ]; then
    OUT="$(make -s -C "$ROOT" -f "$makefile" migrate "COMPOSE=$dir/compose" 2>&1)" || STATUS=$?
  else
    OUT="$(make -s -C "$ROOT" -f "$makefile" migrate "MIGRATE_RECOVERY=$clispec" "COMPOSE=$dir/compose" 2>&1)" || STATUS=$?
  fi
  unset MIGRATE_RECOVERY
  LOG="$(cat "$dir/calls.log" 2>/dev/null || true)"
}

# One line per logged call: the inner command the target hands to sh -lc.
inner_seq() {
  printf '%s\n' "$LOG" | sed -n 's/.*sh -lc //p'
}

b_success() { # first deploy succeeds: one deploy call, success line, exit 0
  local mf="$1" bad=0 seq
  invoke "$mf" ok "$2" "$3"
  if [ "$STATUS" -ne 0 ]; then echo "exit code $STATUS, expected 0"; bad=1; fi
  seq="$(inner_seq)"
  if [ "$seq" != "$SEQ_DEPLOY" ]; then echo "unexpected compose calls: $(printf '%s' "$seq" | tr '\n' ';')"; bad=1; fi
  if ! printf '%s\n' "$OUT" | grep -q 'Prisma migrations applied'; then
    echo "the success line is not in the output"
    bad=1
  fi
  return "$bad"
}

b_off() { # first deploy fails, opt-in not taken: fail fast, no resolve
  local mf="$1" bad=0 seq hints err_line hint_line
  invoke "$mf" fail-first-deploy "$2" "$3"
  if [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero"; bad=1; fi
  seq="$(inner_seq)"
  if [ "$seq" != "$SEQ_DEPLOY" ]; then echo "recovery ran or deploy repeated: $(printf '%s' "$seq" | tr '\n' ';')"; bad=1; fi
  if ! printf '%s\n' "$OUT" | grep -q 'STUB deploy error'; then
    echo "the original deploy error is not in the output"
    bad=1
  fi
  hints="$(printf '%s\n' "$OUT" | grep -c 'MIGRATE_RECOVERY=1' || true)"
  if [ "$hints" != 1 ]; then echo "expected exactly one line naming the opt-in, got $hints"; bad=1; fi
  err_line="$(printf '%s\n' "$OUT" | grep -m1 -n 'STUB deploy error' | cut -d: -f1 || true)"
  hint_line="$(printf '%s\n' "$OUT" | grep -m1 -n 'MIGRATE_RECOVERY=1' | cut -d: -f1 || true)"
  if [ -n "$err_line" ] && [ -n "$hint_line" ] && [ "$err_line" -ge "$hint_line" ]; then
    echo "the opt-in line does not come after the original error"
    bad=1
  fi
  return "$bad"
}

b_on_second_ok() { # opt-in, first deploy fails, second succeeds: full recovery, exit 0
  local mf="$1" bad=0 seq
  invoke "$mf" fail-first-deploy "$2" "$3"
  if [ "$STATUS" -ne 0 ]; then echo "exit code $STATUS, expected 0"; bad=1; fi
  seq="$(inner_seq)"
  if [ "$seq" != "$SEQ_RECOVERY" ]; then echo "unexpected compose calls: $(printf '%s' "$seq" | tr '\n' ';')"; bad=1; fi
  if ! printf '%s\n' "$OUT" | grep -q 'Prisma migrations applied (after recovery)'; then
    echo "the after-recovery success line is not in the output"
    bad=1
  fi
  return "$bad"
}

b_on_second_fail() { # opt-in, both deploys fail: recovery ran, target still fails
  local mf="$1" bad=0 seq
  invoke "$mf" fail-all-deploys "$2" "$3"
  if [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero"; bad=1; fi
  seq="$(inner_seq)"
  if [ "$seq" != "$SEQ_RECOVERY" ]; then echo "unexpected compose calls: $(printf '%s' "$seq" | tr '\n' ';')"; bad=1; fi
  if printf '%s\n' "$OUT" | grep -q 'Prisma migrations applied (after recovery)'; then
    echo "the after-recovery success line appeared although the second deploy failed"
    bad=1
  fi
  return "$bad"
}

# Runs a scenario against the real Makefile and reports one PASS or one FAIL.
guard_case() {
  local label="$1" fn="$2" out
  shift 2
  if out="$("$fn" "$@" 2>&1)"; then
    pass "$label"
  else
    fail "$label: $(printf '%s' "$out" | tr '\n' ';')"
  fi
}

# Runs a scenario against a mutated Makefile copy: it must fail there, or the
# scenario is not actually testing what it claims.
control_case() {
  local label="$1" fn="$2" out
  shift 2
  if out="$("$fn" "$@" 2>&1)"; then
    fail "control: $fn passed against $label: $(printf '%s' "$out" | tr '\n' ';')"
  else
    pass "control: $fn fails against $label"
  fi
}

# ── The real Makefile ───────────────────────────────────────────────────────

# Success behaves the same in both modes.
guard_case "success, no opt-in" b_success "$MAKEFILE" "-" "-"
guard_case "success, opt-in via make variable" b_success "$MAKEFILE" "-" "1"
# Opt-in absent, empty or 0 (as environment or make variable): off.
guard_case "first deploy fails, no opt-in at all" b_off "$MAKEFILE" "-" "-"
guard_case "first deploy fails, MIGRATE_RECOVERY set but empty in the environment" b_off "$MAKEFILE" "" "-"
guard_case "first deploy fails, MIGRATE_RECOVERY set but empty as a make variable" b_off "$MAKEFILE" "-" ""
guard_case "first deploy fails, MIGRATE_RECOVERY=0 in the environment" b_off "$MAKEFILE" "0" "-"
guard_case "first deploy fails, MIGRATE_RECOVERY=0 as a make variable" b_off "$MAKEFILE" "-" "0"
# Precedence: a make variable beats the environment, in both directions.
guard_case "first deploy fails, environment 1 but make variable 0: the make variable wins" b_off "$MAKEFILE" "1" "0"
# Opt-in via either source takes the recovery path.
guard_case "first deploy fails, MIGRATE_RECOVERY=1 in the environment: recovery, second deploy succeeds" b_on_second_ok "$MAKEFILE" "1" "-"
guard_case "first deploy fails, MIGRATE_RECOVERY=1 as a make variable: recovery, second deploy succeeds" b_on_second_ok "$MAKEFILE" "-" "1"
guard_case "first deploy fails, environment 0 but make variable 1: the make variable wins" b_on_second_ok "$MAKEFILE" "0" "1"
guard_case "opt-in and the second deploy fails too: target fails after the recovery" b_on_second_fail "$MAKEFILE" "-" "1"

# ── The restart-api target ──────────────────────────────────────────────────
#
# make restart-api must restart only the api (never postgres/redis), then
# force-recreate the frontend (nginx re-resolves the api address), then end in
# `make status` so it waits for health and fails when the api is not healthy.
# The compose stub logs every call's arguments; scenarios assert on that log and
# on the exit code. No Docker is needed: the health wait is either stopped early
# by a failing compose call, or reached through status with a tiny timeout and a
# docker stub on PATH that reports every container as not found.

# invoke_api <target> <mode> <makefile> [extra make args...]
invoke_api() {
  local target="$1" mode="$2" makefile="$3"; shift 3
  local dir
  dir="$(mktemp -d "$WORKDIR/case.XXXXXXXX")"
  printf '%s' "$mode" > "$dir/mode"
  cp "$STUB" "$dir/compose"
  chmod +x "$dir/compose"
  # A docker whose inspect fails: status reports every container as not found,
  # whatever stack runs on this machine.
  mkdir "$dir/bin"
  printf '#!/bin/sh\nexit 1\n' > "$dir/bin/docker"
  chmod +x "$dir/bin/docker"
  STATUS=0
  OUT="$(PATH="$dir/bin:$PATH" make -s -C "$ROOT" -f "$makefile" "$target" "COMPOSE=$dir/compose" "$@" 2>&1)" || STATUS=$?
  LOG="$(cat "$dir/calls.log" 2>/dev/null || true)"
}

b_restart_order() { # api restarted first, frontend recreated second, never postgres/redis/down
  local mf="$1" bad=0 first second
  invoke_api restart-api frontend-fails "$mf"
  if [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero (frontend recreate failed)"; bad=1; fi
  first="$(printf '%s\n' "$LOG" | sed -n '1p')"
  second="$(printf '%s\n' "$LOG" | sed -n '2p')"
  if [ "$first" != "restart api" ]; then echo "first compose call is '$first', expected 'restart api'"; bad=1; fi
  if [ "$second" != "up -d --force-recreate --no-deps frontend" ]; then echo "second compose call is '$second', expected the frontend recreate"; bad=1; fi
  if printf '%s\n' "$LOG" | grep -Eq 'postgres|redis|[[:space:]]down[[:space:]]|^down[[:space:]]'; then
    echo "restart-api touched postgres, redis or down: $(printf '%s' "$LOG" | tr '\n' ';')"; bad=1
  fi
  return "$bad"
}

b_restart_restart_fails() { # a failing api restart aborts before the frontend recreate and the health wait
  local mf="$1" bad=0 n
  invoke_api restart-api restart-fails "$mf"
  if [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero (api restart failed)"; bad=1; fi
  n="$(printf '%s\n' "$LOG" | grep -c . || true)"
  if [ "$n" != 1 ]; then echo "expected only the restart api call, got: $(printf '%s' "$LOG" | tr '\n' ';')"; bad=1; fi
  if printf '%s\n' "$LOG" | grep -q 'frontend'; then echo "the frontend was recreated although the api restart failed"; bad=1; fi
  return "$bad"
}

b_restart_reaches_status() { # all compose calls ok: delegates the health wait to status (its compose ps) and fails when the api is not healthy
  local mf="$1" bad=0
  invoke_api restart-api restart-ok "$mf" HEALTH_TIMEOUT=1 HEALTH_INTERVAL=1
  if [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero (no healthy triologue-api container)"; bad=1; fi
  if ! printf '%s\n' "$LOG" | grep -qx 'restart api'; then echo "no 'restart api' call in the log"; bad=1; fi
  if ! printf '%s\n' "$LOG" | grep -qx 'up -d --force-recreate --no-deps frontend'; then echo "no frontend recreate in the log"; bad=1; fi
  if ! printf '%s\n' "$LOG" | grep -qx 'ps'; then echo "status (compose ps) was not reached, so it does not wait for health"; bad=1; fi
  if printf '%s\n' "$LOG" | grep -Eq 'postgres|redis'; then echo "restart-api touched postgres or redis"; bad=1; fi
  return "$bad"
}

guard_case "restart-api restarts the api then recreates the frontend, never postgres/redis" b_restart_order "$MAKEFILE"
guard_case "restart-api aborts when the api restart fails" b_restart_restart_fails "$MAKEFILE"
guard_case "restart-api waits for health through status and fails when the api is not healthy" b_restart_reaches_status "$MAKEFILE"

# Negative controls for restart-api.
mut_ra="$WORKDIR/mutated-restart"
mkdir -p "$mut_ra"

# The api restart must not be widened to postgres.
awk 'index($0, "$(COMPOSE) restart api") && !m { sub(/ restart api/, " restart api postgres"); m=1 } { print }' "$MAKEFILE" > "$mut_ra/Makefile-restart-postgres"
control_case "a Makefile that restarts postgres with the api" b_restart_order "$mut_ra/Makefile-restart-postgres"
control_case "a Makefile that restarts postgres with the api (status scenario)" b_restart_reaches_status "$mut_ra/Makefile-restart-postgres"

# Without the status delegation there is no health wait and no failure signal.
# Delete the @$(MAKE) status line only inside the restart-api target (several
# other targets end in status too), so the control really changes restart-api.
awk '
  /^restart-api:/ { inra = 1 }
  /^[a-zA-Z0-9_-]+:/ && !/^restart-api:/ { inra = 0 }
  inra && /\t@\$\(MAKE\) status/ { next }
  { print }
' "$MAKEFILE" > "$mut_ra/Makefile-no-status-wait"
if cmp -s "$mut_ra/Makefile-no-status-wait" "$MAKEFILE"; then
  echo "ERROR: control no-status-wait: the mutation changed nothing" >&2
  exit 2
fi
control_case "a restart-api that does not wait for health through status" b_restart_reaches_status "$mut_ra/Makefile-no-status-wait"

# ── make dev, make dev-full and make status on the dev stack ────────────────
#
# The compose stub logs the calls, a docker stub on PATH answers `inspect` from
# a state file (lines "name status health"; a name not listed does not exist),
# and a node stub stands in for the .env helper. .env is a file in the temp dir.

# invoke_stack <target> <compose mode> <states> [makefile]
invoke_stack() {
  # <target> may carry make variables behind the target name.
  local target="$1" mode="$2" states="$3" makefile="${4:-$MAKEFILE}" dir
  dir="$(mktemp -d "$WORKDIR/case.XXXXXXXX")"
  printf '%s' "$mode" > "$dir/mode"
  cp "$STUB" "$dir/compose"
  mkdir "$dir/bin"
  printf '%s\n' "$states" > "$dir/states"
  cat > "$dir/bin/docker" <<'DOCKER_EOF'
#!/usr/bin/env bash
states="$(dirname "$0")/../states"
name="${*: -1}"
line="$(awk -v n="$name" '$1 == n' "$states")"
[ -n "$line" ] || exit 1
read -r _ status health <<< "$line"
[ "$2" = "--type" ] || echo "$status $health 0"
DOCKER_EOF
  printf '#!/bin/sh\nexit 0\n' > "$dir/bin/node"
  printf '#!/bin/sh\nexit 1\n' > "$dir/bin/curl"
  chmod +x "$dir/compose" "$dir/bin/docker" "$dir/bin/node" "$dir/bin/curl"
  STATUS=0
  # Unquoted on purpose: $target may hold make variables.
  # shellcheck disable=SC2086
  OUT="$(PATH="$dir/bin:$PATH" make -s -C "$ROOT" -f "$makefile" $target "COMPOSE=$dir/compose" \
    "ENV_FILE=$dir/env" "ENV_LOCAL_FALLBACK=$dir/no-fallback" HEALTH_TIMEOUT=2 HEALTH_INTERVAL=1 2>&1)" || STATUS=$?
  LOG="$(cat "$dir/calls.log" 2>/dev/null || true)"
}

# The table below reads these by name.
# shellcheck disable=SC2034
DEV_UP="triologue-dev-api running healthy
triologue-dev-postgres running healthy
triologue-dev-redis running healthy"
# shellcheck disable=SC2034
DEV_UP_FULL="$DEV_UP
triologue-dev-frontend running none"
# shellcheck disable=SC2034
DEV_API_BAD="${DEV_UP_FULL/triologue-dev-api running healthy/triologue-dev-api running unhealthy}"
# shellcheck disable=SC2034
DEV_FRONTEND_DEAD="$DEV_UP
triologue-dev-frontend exited none"
# shellcheck disable=SC2034
PROD_BAD="triologue-api running unhealthy
$DEV_UP"

# b_stack <makefile> <target> <compose mode> <states> <ok|fail> <output substring> <migrate yes|no>
# The compose calls are checked too: the dev targets start their own services
# and migrate with the dev compose file, make status starts and migrates nothing.
b_stack() {
  local mf="$1" target="$2" mode="$3" states="$4" want="$5" text="$6" migrate="$7" bad=0 ran=no
  invoke_stack "$target" "$mode" "$states" "$mf"
  if [ "$want" = ok ] && [ "$STATUS" -ne 0 ]; then echo "exit code $STATUS, expected 0: $OUT"; bad=1; fi
  if [ "$want" = fail ] && [ "$STATUS" -eq 0 ]; then echo "exit code 0, expected non-zero"; bad=1; fi
  if ! grep -qF -- "$text" <<< "$OUT"; then echo "output lacks '$text': $OUT"; bad=1; fi
  if grep -q 'prisma migrate deploy' <<< "$LOG"; then ran=yes; fi
  if [ "$ran" != "$migrate" ]; then echo "migration ran: $ran, expected $migrate"; bad=1; fi
  local up want_up="" migrations
  case "$target" in
    dev | _dev) want_up="-f docker-compose.dev.yml up -d --build postgres redis api" ;;
    dev-full) want_up="-f docker-compose.dev.yml up -d --build" ;;
  esac
  up="$(grep -E '(^| )up ' <<< "$LOG" || true)"
  if [ "$up" != "$want_up" ]; then echo "compose up calls '$up', expected '$want_up'"; bad=1; fi
  migrations="$(grep 'prisma migrate' <<< "$LOG" | grep -v '^-f docker-compose.dev.yml run ' || true)"
  if [ -n "$migrations" ]; then echo "migration without the dev compose file: $migrations"; bad=1; fi
  return "$bad"
}

HEALTHY="all containers up and healthy"
while IFS='|' read -r label target mode states want text migrate; do
  if [ "$text" = HEALTHY ]; then text="$HEALTHY"; fi
  guard_case "$label" b_stack "$MAKEFILE" "$target" "$mode" "${!states}" "$want" "$text" "$migrate"
done <<'CASES'
make dev with healthy containers succeeds, without a frontend|dev|ok|DEV_UP|ok|HEALTHY|yes
make dev ignores a stopped frontend of an earlier dev-full|dev|ok|DEV_FRONTEND_DEAD|ok|HEALTHY|yes
make dev fails on an unhealthy api, before the migration|dev|ok|DEV_API_BAD|fail|triologue-dev-api: ERROR unhealthy|no
make dev fails when the migration fails|dev|fail-all-deploys|DEV_UP|fail|STUB deploy error|yes
make dev-full with healthy containers succeeds|dev-full|ok|DEV_UP_FULL|ok|Frontend: http://localhost:3000|yes
make dev-full fails on a dead frontend|dev-full|ok|DEV_FRONTEND_DEAD|fail|triologue-dev-frontend: ERROR exited|no
make dev-full fails when the frontend container is missing|dev-full|ok|DEV_UP|fail|triologue-dev-frontend: ERROR container not found|no
make dev-full fails when the migration fails|dev-full|fail-all-deploys|DEV_UP_FULL|fail|STUB deploy error|yes
make status finds the dev containers|status|ok|DEV_UP|ok|HEALTHY|no
make status fails on an unhealthy dev api|status|ok|DEV_API_BAD|fail|triologue-dev-api: ERROR unhealthy|no
make status fails on a dead dev frontend|status|ok|DEV_FRONTEND_DEAD|fail|triologue-dev-frontend: ERROR exited|no
make status checks production when a production container exists|status|ok|PROD_BAD|fail|triologue-api: ERROR unhealthy|no
make dev checks the dev stack although a production container exists|dev|ok|PROD_BAD|ok|HEALTHY|yes
make status STATUS_STACK=dev checks dev although a production container exists|status STATUS_STACK=dev|ok|PROD_BAD|ok|HEALTHY|no
make status STATUS_STACK=prod checks production although only dev containers exist|status STATUS_STACK=prod|ok|DEV_UP|fail|triologue-api: ERROR container not found|no
make status refuses an unknown STATUS_STACK|status STATUS_STACK=production|ok|DEV_UP|fail|STATUS_STACK must be empty, prod or dev (got 'production')|no
CASES

# Controls for the dev stack: a tolerated migration failure, and a `make dev`
# that does not wait for health.
# The controls call _dev itself: `make dev` starts it through a sub-make that
# reads the real Makefile, not the mutated copy.
mut_dev="$WORKDIR/mutated-dev"
mkdir -p "$mut_dev"
# shellcheck disable=SC2016
sed 's/^\(\t@$(MAKE) migrate COMPOSE=.*\)$/\1 || true/' "$MAKEFILE" > "$mut_dev/Makefile-migrate-tolerated"
# shellcheck disable=SC2016
sed '/^\t@$(MAKE) status STATUS_STACK=dev/d' "$MAKEFILE" > "$mut_dev/Makefile-no-dev-wait"
for f in "$mut_dev"/Makefile-*; do
  if cmp -s "$f" "$MAKEFILE"; then echo "ERROR: control $(basename "$f"): the mutation changed nothing" >&2; exit 2; fi
done
control_case "a make dev that tolerates a failing migration" b_stack "$mut_dev/Makefile-migrate-tolerated" _dev fail-all-deploys "$DEV_UP" fail "STUB deploy error" yes
control_case "a make dev that does not wait for health" b_stack "$mut_dev/Makefile-no-dev-wait" _dev ok "$DEV_API_BAD" fail "ERROR unhealthy" no

# ── Negative controls: each check must fail on a mutated copy ───────────────

mut="$WORKDIR/mutated"
mkdir -p "$mut"

awk 'index($0, "elif [ \"$(MIGRATE_RECOVERY)\" = \"1\" ]; then") { print "\telif true; then \\"; next } { print }' "$MAKEFILE" > "$mut/Makefile-optin-check-removed"
control_case "a Makefile whose opt-in check always passes" b_off "$mut/Makefile-optin-check-removed" "-" "-"

awk 'index($0, "exit 1; \\") { next } { print }' "$MAKEFILE" > "$mut/Makefile-no-exit"
control_case "a Makefile whose off path does not exit non-zero" b_off "$mut/Makefile-no-exit" "-" "-"

awk 'index($0, "\"npx prisma migrate deploy\";") && ++n == 2 { sub(/";/, "\" || true;") } { print }' "$MAKEFILE" > "$mut/Makefile-second-deploy-tolerated"
control_case "a Makefile that tolerates a failing second deploy" b_on_second_fail "$mut/Makefile-second-deploy-tolerated" "-" "1"

awk 'index($0, "To retry with the recovery") { next } { print }' "$MAKEFILE" > "$mut/Makefile-no-optin-line"
control_case "a Makefile whose off path does not name the opt-in" b_off "$mut/Makefile-no-optin-line" "-" "-"

echo ""
echo "make-migrate.test.sh: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
