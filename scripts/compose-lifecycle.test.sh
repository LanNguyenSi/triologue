#!/usr/bin/env bash
# Structural guards for the api container lifecycle:
#   - docker-compose.yml and docker-compose.dev.yml api have `init: true` and a
#     `stop_grace_period`, so `docker stop` reaches node (or the init shim) and
#     the grace window is longer than the server.close() timeout of the shutdown
#     handler (DEFAULT_CLOSE_TIMEOUT_MS, parsed from server/src/lib/shutdown.ts);
#   - the api healthcheck start_period in each compose file equals the image's
#     HEALTHCHECK --start-period (server/Dockerfile), so the compose override
#     does not silently shorten the start window the image asks for; and the
#     HEALTH_TIMEOUT default of scripts/wait-healthy.sh is at least that start
#     period, so the wait does not give up on a container that is legitimately
#     still inside its start window (a long migration needs both raised
#     together);
#   - server/entrypoint.sh's last line is `exec node dist/index.js`, so node
#     (not npm) is the long-running process that receives the signal;
#   - docker-compose.yml api sets TRUST_PROXY_HOPS with the default 2 (Traefik
#     and the frontend nginx in front of the api), so req.ip and the IP-keyed
#     rate limiters see the client address, not the Traefik address;
#   - every Makefile wait-healthy.sh invocation lists triologue-redis, so a
#     broken Redis fails `make status` (the api answers 200 "degraded" on a
#     Redis outage on purpose, so the api healthcheck cannot catch it alone).
# The api healthcheck in docker-compose.yml replaces the image HEALTHCHECK
# entirely, so the start period must be repeated there; check_trust_proxy is
# the one prod-only guard (the dev file sets no TRUST_PROXY_HOPS).
# Negative controls run the same checks against mutated copies in a temp dir,
# so a check weakened to always-true fails this script.
#   bash scripts/compose-lifecycle.test.sh
# COMPOSE_LIFECYCLE_TMPDIR forces the temp dir base path (needed where
# `mktemp -d` ignores TMPDIR, e.g. macOS).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE_FILE="$ROOT/docker-compose.yml"
DEV_COMPOSE_FILE="$ROOT/docker-compose.dev.yml"
DOCKERFILE="$ROOT/server/Dockerfile"
ENTRYPOINT_FILE="$ROOT/server/entrypoint.sh"
MAKEFILE="$ROOT/Makefile"
SHUTDOWN_FILE="$ROOT/server/src/lib/shutdown.ts"
WAIT_HEALTHY_FILE="$ROOT/scripts/wait-healthy.sh"

if [ -n "${COMPOSE_LIFECYCLE_TMPDIR:-}" ]; then
  WORKDIR="$(mktemp -d "${COMPOSE_LIFECYCLE_TMPDIR%/}/cl.XXXXXXXX")"
else
  WORKDIR="$(mktemp -d)"
fi
trap 'rm -rf "$WORKDIR"' EXIT

fail_count=0
pass_count=0

pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Each check_* echoes one line per failed expectation (none when all pass)
# and returns 0 when there is nothing to report.

# The `api:` service block: its four-space-indented lines, up to the next
# top-level two-space key.
api_block() {
  awk '/^  api:$/{f=1; next} f && /^  [^ ]/{f=0} f' "$1"
}

check_compose() {
  local file="$1" bad=0 block
  block="$(api_block "$file")"
  if ! printf '%s\n' "$block" | grep -Eq '^    init: true[[:space:]]*$'; then
    echo "api is missing init: true"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -Eq '^    stop_grace_period: [0-9]+s[[:space:]]*$'; then
    echo "api has no stop_grace_period in seconds"
    bad=1
  fi
  return "$bad"
}

check_trust_proxy() {
  local file="$1"
  if ! api_block "$file" | grep -Eq '^      TRUST_PROXY_HOPS: [$][{]TRUST_PROXY_HOPS:-2[}][[:space:]]*$'; then
    echo "api environment is missing TRUST_PROXY_HOPS with the default 2"
    return 1
  fi
}

check_entrypoint() {
  local file="$1" last
  last="$(awk 'NF{line=$0} END{print line}' "$file")"
  if [ "$last" != "exec node dist/index.js" ]; then
    printf 'last line is "%s", expected "exec node dist/index.js"\n' "$last"
    return 1
  fi
}

check_makefile() {
  local file="$1" found=0 bad=0 line name
  while IFS= read -r line; do
    found=$((found + 1))
    for name in triologue-api triologue-frontend triologue-postgres triologue-redis; do
      if ! printf '%s\n' "$line" | grep -q "$name"; then
        echo "wait-healthy.sh invocation is missing $name"
        bad=1
      fi
    done
  done < <(grep 'wait-healthy\.sh' "$file")
  if [ "$found" -eq 0 ]; then
    echo "no wait-healthy.sh invocation found"
    return 1
  fi
  return "$bad"
}

# The restart-api target's recipe: the tab-indented lines after `restart-api:`.
restart_api_block() {
  awk '/^restart-api:/{f=1; next} f && /^\t/{print; next} f && !/^\t/{f=0} f' "$1"
}

# `make restart-api` restarts only the api, then waits for health through the
# shared status target (which already carries the wait-healthy.sh check above),
# and must never stop, restart, recreate or take down postgres or redis.
check_restart_api() {
  local file="$1" block bad=0
  block="$(restart_api_block "$file")"
  if [ -z "$block" ]; then
    echo "no restart-api target found"
    return 1
  fi
  if ! printf '%s\n' "$block" | grep -qF '$(COMPOSE) restart api'; then
    echo "restart-api does not restart the api with the compose variable"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -qF '$(MAKE) status'; then
    echo "restart-api does not end in status, so it does not wait for health"
    bad=1
  fi
  if printf '%s\n' "$block" | grep -Eq 'postgres|redis|[[:space:]]down([[:space:]]|$)|[[:space:]]stop([[:space:]]|$)'; then
    echo "restart-api must not stop, restart, recreate or take down postgres or redis: $(printf '%s' "$block" | tr '\n' ';')"
    bad=1
  fi
  return "$bad"
}

# The `redis:` service block: its indented lines up to the next top-level key.
redis_block() {
  awk '/^  redis:$/{f=1; next} f && /^  [^ ]/{f=0} f' "$1"
}

# Redis runs with a maximum memory and the noeviction policy: at the bound it
# refuses writes rather than evicting, so a mention counter is never silently
# reset and a presence entry is never dropped early. Every other policy
# (allkeys-lru, volatile-*) could evict those keys. Both compose files must set
# it; only production carries the container mem_limit above maxmemory.
check_redis_bound() {
  local file="$1" block bad=0
  block="$(redis_block "$file" | grep -v '^[[:space:]]*#')"
  if [ -z "$block" ]; then
    echo "no redis service found"
    return 1
  fi
  if ! printf '%s\n' "$block" | grep -q -- '--maxmemory'; then
    echo "redis command does not set --maxmemory"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -q '256mb'; then
    echo "redis maxmemory is not 256mb"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -q -- '--maxmemory-policy'; then
    echo "redis command does not set --maxmemory-policy"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -q 'noeviction'; then
    echo "redis maxmemory-policy is not noeviction"
    bad=1
  fi
  if printf '%s\n' "$block" | grep -Eq 'allkeys|volatile-'; then
    echo "redis eviction policy would drop live mention counters or presence keys"
    bad=1
  fi
  return "$bad"
}

check_redis_mem_limit() {
  local file="$1" block
  block="$(redis_block "$file")"
  if ! printf '%s\n' "$block" | grep -Eq '^[[:space:]]*mem_limit: 512m[[:space:]]*$'; then
    echo "redis has no container mem_limit of 512m"
    return 1
  fi
}

# The compose grace period must be longer than the shutdown handler's close
# timeout, otherwise docker kills the container before the handler proceeds.
# Arguments: compose file, shutdown.ts.
check_grace_vs_timeout() {
  local compose="$1" shutdown="$2" grace_s timeout_ms
  grace_s="$(api_block "$compose" | sed -n 's/^    stop_grace_period: \([0-9]*\)s[[:space:]]*$/\1/p')"
  timeout_ms="$(sed -n 's/^export const DEFAULT_CLOSE_TIMEOUT_MS = \([0-9]*\);.*$/\1/p' "$shutdown")"
  if [ -z "$grace_s" ] || [ -z "$timeout_ms" ]; then
    echo "could not parse stop_grace_period (\"$grace_s\") or DEFAULT_CLOSE_TIMEOUT_MS (\"$timeout_ms\")"
    return 1
  fi
  if [ $((grace_s * 1000)) -le "$timeout_ms" ]; then
    echo "stop_grace_period ${grace_s}s is not longer than the ${timeout_ms}ms close timeout"
    return 1
  fi
}

# The compose healthcheck replaces the image HEALTHCHECK entirely, so the api
# start_period it repeats must not shorten the image's start window: it must
# equal server/Dockerfile's --start-period (both parsed to seconds). The rule is
# equality, so a shorter value (the bug) and a drifted longer value both fail.
# Arguments: compose file, Dockerfile.
check_start_period() {
  local compose="$1" dockerfile="$2" compose_s image_s
  compose_s="$(api_block "$compose" | sed -n 's/^      start_period: \([0-9]*\)s[[:space:]]*$/\1/p')"
  image_s="$(sed -n 's/.*--start-period=\([0-9]*\)s.*/\1/p' "$dockerfile")"
  if [ -z "$compose_s" ] || [ -z "$image_s" ]; then
    echo "could not parse api start_period (\"$compose_s\") or Dockerfile --start-period (\"$image_s\")"
    return 1
  fi
  if [ "$compose_s" -ne "$image_s" ]; then
    echo "api start_period ${compose_s}s is not equal to the image --start-period ${image_s}s"
    return 1
  fi
}

# The compose healthcheck replaces the image HEALTHCHECK entirely, so the api
# start window is the compose start_period, and wait-healthy.sh can only wait
# for a container that is still inside it: a default HEALTH_TIMEOUT shorter
# than that start_period would fail a deploy over a migration that is still
# running, exactly what the 300s/360s pair is for. The rule is >=; a longer
# wait is allowed. Arguments: compose file, scripts/wait-healthy.sh.
check_health_timeout() {
  local compose="$1" script="$2" compose_s timeout_s
  compose_s="$(api_block "$compose" | sed -n 's/^      start_period: \([0-9]*\)s[[:space:]]*$/\1/p')"
  # shellcheck disable=SC2016  # the sed pattern must match the literal expansion
  timeout_s="$(sed -n 's/^HEALTH_TIMEOUT="\${HEALTH_TIMEOUT:-\([0-9]*\)}"$/\1/p' "$script")"
  if [ -z "$compose_s" ] || [ -z "$timeout_s" ]; then
    echo "could not parse api start_period (\"$compose_s\") or the HEALTH_TIMEOUT default of wait-healthy.sh (\"$timeout_s\")"
    return 1
  fi
  if [ "$timeout_s" -lt "$compose_s" ]; then
    echo "HEALTH_TIMEOUT default ${timeout_s}s is shorter than the api start_period ${compose_s}s"
    return 1
  fi
}

# Runs a check against a broken copy. It passes only when the check fails with
# the expected message, so a copy the check cannot even parse is not mistaken
# for proof that the comparison works.
expect_failure() {
  local label="$1" expected="$2" out
  shift 2
  if out="$("$@" 2>&1)"; then
    fail "control: the check passed $label"
  elif [[ "$out" != *"$expected"* ]]; then
    fail "control: the check failed $label for another reason: $out"
  else
    pass "control: the check fails $label"
  fi
}

# Runs a check against the real file and reports one PASS or one FAIL.
guard() {
  local label="$1" out
  shift
  if out="$("$@" 2>&1)" && [ -z "$out" ]; then
    pass "$label"
  else
    fail "$label: $(printf '%s' "$out" | tr '\n' ';')"
  fi
}

guard "compose: api lifecycle keys" check_compose "$COMPOSE_FILE"
guard "compose: stop_grace_period is longer than the close timeout" check_grace_vs_timeout "$COMPOSE_FILE" "$SHUTDOWN_FILE"
guard "compose: api start_period matches the image HEALTHCHECK" check_start_period "$COMPOSE_FILE" "$DOCKERFILE"
guard "compose: HEALTH_TIMEOUT default covers the api start_period" check_health_timeout "$COMPOSE_FILE" "$WAIT_HEALTHY_FILE"
guard "compose: api trusts two proxy hops by default" check_trust_proxy "$COMPOSE_FILE"
guard "compose.dev: api lifecycle keys" check_compose "$DEV_COMPOSE_FILE"
guard "compose.dev: stop_grace_period is longer than the close timeout" check_grace_vs_timeout "$DEV_COMPOSE_FILE" "$SHUTDOWN_FILE"
guard "compose.dev: api start_period matches the image HEALTHCHECK" check_start_period "$DEV_COMPOSE_FILE" "$DOCKERFILE"
guard "entrypoint: exec node dist/index.js" check_entrypoint "$ENTRYPOINT_FILE"
guard "makefile: status waits for all four containers" check_makefile "$MAKEFILE"
guard "makefile: restart-api restarts only the api and waits for health via status" check_restart_api "$MAKEFILE"
guard "compose: redis is bounded to 256mb with noeviction" check_redis_bound "$COMPOSE_FILE"
guard "compose: redis carries a 512m container limit above maxmemory" check_redis_mem_limit "$COMPOSE_FILE"
guard "compose.dev: redis is bounded to 256mb with noeviction" check_redis_bound "$DEV_COMPOSE_FILE"

# ── Negative controls: each check must fail on a mutated copy ───────────────

mut="$WORKDIR/mutated"
mkdir -p "$mut"

sed '/^    init: true$/d' "$COMPOSE_FILE" > "$mut/compose-no-init.yml"
if out="$(check_compose "$mut/compose-no-init.yml" 2>&1)"; then
  fail "control: compose check passed a file without init: true"
else
  pass "control: compose check fails a file without init: true"
fi

sed '/^    stop_grace_period: /d' "$COMPOSE_FILE" > "$mut/compose-no-grace.yml"
if out="$(check_compose "$mut/compose-no-grace.yml" 2>&1)"; then
  fail "control: compose check passed a file without stop_grace_period"
else
  pass "control: compose check fails a file without stop_grace_period"
fi

sed 's/^    stop_grace_period: .*$/    stop_grace_period: 5s/' "$COMPOSE_FILE" > "$mut/compose-short-grace.yml"
if out="$(check_grace_vs_timeout "$mut/compose-short-grace.yml" "$SHUTDOWN_FILE" 2>&1)"; then
  fail "control: grace check passed a 5s stop_grace_period"
else
  pass "control: grace check fails a 5s stop_grace_period"
fi

sed 's/^export const DEFAULT_CLOSE_TIMEOUT_MS = .*;/export const DEFAULT_CLOSE_TIMEOUT_MS = 100000;/' "$SHUTDOWN_FILE" > "$mut/shutdown-long-timeout.ts"
if out="$(check_grace_vs_timeout "$COMPOSE_FILE" "$mut/shutdown-long-timeout.ts" 2>&1)"; then
  fail "control: grace check passed a 100000ms close timeout"
else
  pass "control: grace check fails a 100000ms close timeout"
fi

sed '/^      TRUST_PROXY_HOPS: /d' "$COMPOSE_FILE" > "$mut/compose-no-trust-proxy.yml"
if out="$(check_trust_proxy "$mut/compose-no-trust-proxy.yml" 2>&1)"; then
  fail "control: trust proxy check passed a file without TRUST_PROXY_HOPS"
else
  pass "control: trust proxy check fails a file without TRUST_PROXY_HOPS"
fi

sed 's/TRUST_PROXY_HOPS:-2}/TRUST_PROXY_HOPS:-1}/' "$COMPOSE_FILE" > "$mut/compose-one-hop.yml"
if out="$(check_trust_proxy "$mut/compose-one-hop.yml" 2>&1)"; then
  fail "control: trust proxy check passed a default of 1"
else
  pass "control: trust proxy check fails a default of 1"
fi

# The variable only in another service must not satisfy the api check.
awk '/^      TRUST_PROXY_HOPS: /{next} {print} /^  frontend:$/{print "    environment:"; print "      TRUST_PROXY_HOPS: ${TRUST_PROXY_HOPS:-2}"}' "$COMPOSE_FILE" > "$mut/compose-trust-proxy-on-frontend.yml"
if out="$(check_trust_proxy "$mut/compose-trust-proxy-on-frontend.yml" 2>&1)"; then
  fail "control: trust proxy check passed TRUST_PROXY_HOPS on the frontend service only"
else
  pass "control: trust proxy check fails TRUST_PROXY_HOPS on the frontend service only"
fi

{ sed '$d' "$ENTRYPOINT_FILE"; echo "exec npm start"; } > "$mut/entrypoint-npm-start.sh"
if out="$(check_entrypoint "$mut/entrypoint-npm-start.sh" 2>&1)"; then
  fail "control: entrypoint check passed an exec npm start copy"
else
  pass "control: entrypoint check fails an exec npm start copy"
fi

sed 's/ triologue-redis//' "$MAKEFILE" > "$mut/Makefile-no-redis"
if out="$(check_makefile "$mut/Makefile-no-redis" 2>&1)"; then
  fail "control: makefile check passed a Makefile without triologue-redis"
else
  pass "control: makefile check fails a Makefile without triologue-redis"
fi

# dev api lifecycle controls: the dev file is checked by the same guards as prod.
sed '/^    init: true$/d' "$DEV_COMPOSE_FILE" > "$mut/compose-dev-no-init.yml"
if out="$(check_compose "$mut/compose-dev-no-init.yml" 2>&1)"; then
  fail "control: compose check passed the dev file without init: true"
else
  pass "control: compose check fails the dev file without init: true"
fi

sed '/^    stop_grace_period: /d' "$DEV_COMPOSE_FILE" > "$mut/compose-dev-no-grace.yml"
if out="$(check_compose "$mut/compose-dev-no-grace.yml" 2>&1)"; then
  fail "control: compose check passed the dev file without stop_grace_period"
else
  pass "control: compose check fails the dev file without stop_grace_period"
fi

sed 's/^    stop_grace_period: .*$/    stop_grace_period: 10s/' "$DEV_COMPOSE_FILE" > "$mut/compose-dev-short-grace.yml"
if out="$(check_grace_vs_timeout "$mut/compose-dev-short-grace.yml" "$SHUTDOWN_FILE" 2>&1)"; then
  fail "control: grace check passed a dev 10s stop_grace_period"
else
  pass "control: grace check fails a dev 10s stop_grace_period"
fi

# start period controls: the compose value must equal the image value, and the
# HEALTH_TIMEOUT default of wait-healthy.sh must cover it. The baseline of
# every control below is parsed from the file it mutates, never hard-coded: a
# literal that no longer matches the file mutates nothing, and the control
# would then run empty and pass on the untouched copy. An empty parse fails
# the control loudly instead.
compose_sp="$(api_block "$COMPOSE_FILE" | sed -n 's/^      start_period: \([0-9]*\)s[[:space:]]*$/\1/p')"
dev_sp="$(api_block "$DEV_COMPOSE_FILE" | sed -n 's/^      start_period: \([0-9]*\)s[[:space:]]*$/\1/p')"
image_sp="$(sed -n 's/.*--start-period=\([0-9]*\)s.*/\1/p' "$DOCKERFILE")"
# shellcheck disable=SC2016  # the sed pattern must match the literal expansion
timeout_default="$(sed -n 's/^HEALTH_TIMEOUT="\${HEALTH_TIMEOUT:-\([0-9]*\)}"$/\1/p' "$WAIT_HEALTHY_FILE")"

if [ -z "$compose_sp" ]; then
  fail "control: could not parse the prod compose api start_period"
else
  sed "s/^      start_period: ${compose_sp}s\$/      start_period: $((compose_sp + 30))s/" "$COMPOSE_FILE" > "$mut/compose-start-period-shifted.yml"
  expect_failure "a prod compose start_period shifted from ${compose_sp}s" "is not equal to the image --start-period" \
    check_start_period "$mut/compose-start-period-shifted.yml" "$DOCKERFILE"
fi

if [ -z "$dev_sp" ]; then
  fail "control: could not parse the dev compose api start_period"
else
  sed "s/^      start_period: ${dev_sp}s\$/      start_period: $((dev_sp + 30))s/" "$DEV_COMPOSE_FILE" > "$mut/compose-dev-start-period-shifted.yml"
  expect_failure "a dev compose start_period shifted from ${dev_sp}s" "is not equal to the image --start-period" \
    check_start_period "$mut/compose-dev-start-period-shifted.yml" "$DOCKERFILE"
fi

if [ -z "$image_sp" ]; then
  fail "control: could not parse the image --start-period"
else
  sed "s/--start-period=${image_sp}s/--start-period=$((image_sp + 30))s/" "$DOCKERFILE" > "$mut/Dockerfile-start-period-shifted"
  expect_failure "an image --start-period shifted from ${image_sp}s against a ${compose_sp}s compose" "is not equal to the image --start-period" \
    check_start_period "$COMPOSE_FILE" "$mut/Dockerfile-start-period-shifted"
fi

if [ -z "$timeout_default" ] || [ -z "$compose_sp" ]; then
  fail "control: could not parse the HEALTH_TIMEOUT default or the prod compose api start_period"
else
  sed "s/^HEALTH_TIMEOUT=\"\${HEALTH_TIMEOUT:-${timeout_default}}\"\$/HEALTH_TIMEOUT=\"\${HEALTH_TIMEOUT:-$((compose_sp - 1))}\"/" "$WAIT_HEALTHY_FILE" > "$mut/wait-healthy-short-timeout.sh"
  expect_failure "a HEALTH_TIMEOUT default of $((compose_sp - 1))s against a ${compose_sp}s start_period" "is shorter than the api start_period" \
    check_health_timeout "$COMPOSE_FILE" "$mut/wait-healthy-short-timeout.sh"

  # The rule is >=: a timeout equal to the start period is allowed.
  sed "s/^HEALTH_TIMEOUT=\"\${HEALTH_TIMEOUT:-${timeout_default}}\"\$/HEALTH_TIMEOUT=\"\${HEALTH_TIMEOUT:-${compose_sp}}\"/" "$WAIT_HEALTHY_FILE" > "$mut/wait-healthy-equal-timeout.sh"
  if cmp -s "$WAIT_HEALTHY_FILE" "$mut/wait-healthy-equal-timeout.sh" && [ "$timeout_default" != "$compose_sp" ]; then
    fail "control: the equal-timeout copy was not changed"
  else
    guard "control: health timeout check accepts a default equal to the ${compose_sp}s start_period" \
      check_health_timeout "$COMPOSE_FILE" "$mut/wait-healthy-equal-timeout.sh"
  fi
fi

# restart-api controls: the target must restart only the api and end in status.
sed 's/^\t\$(COMPOSE) restart api$/& postgres/' "$MAKEFILE" > "$mut/Makefile-restart-postgres"
if out="$(check_restart_api "$mut/Makefile-restart-postgres" 2>&1)"; then
  fail "control: restart-api check passed a target that restarts postgres too"
else
  pass "control: restart-api check fails a target that restarts postgres too"
fi

awk 'BEGIN{t="\t"; s=t"@$(MAKE) status"} /^restart-api:/{print; f=1; next} f && index($0,s)>0 {next} f && /^\t/{print; next} f{f=0} !f{print}' "$MAKEFILE" > "$mut/Makefile-restart-no-status"
if ! grep -qF "$(printf '\t')$(printf '@$(MAKE) status')" "$mut/Makefile-restart-no-status" || out="$(check_restart_api "$mut/Makefile-restart-no-status" 2>&1)"; then
  fail "control: restart-api check passed a target with no health wait"
else
  pass "control: restart-api check fails a target with no health wait"
fi

sed 's/^\t\$(COMPOSE) restart api$/\t$(COMPOSE) down/' "$MAKEFILE" > "$mut/Makefile-restart-down"
if out="$(check_restart_api "$mut/Makefile-restart-down" 2>&1)"; then
  fail "control: restart-api check passed a target that takes the stack down"
else
  pass "control: restart-api check fails a target that takes the stack down"
fi

# redis bound controls: a policy that evicts, a missing maxmemory, or a policy
# drift on the dev file must all fail the bound check.
sed 's/noeviction/allkeys-lru/' "$COMPOSE_FILE" > "$mut/compose-redis-lru.yml"
if out="$(check_redis_bound "$mut/compose-redis-lru.yml" 2>&1)"; then
  fail "control: redis bound check passed an allkeys-lru policy"
else
  pass "control: redis bound check fails an allkeys-lru policy"
fi

sed '/--maxmemory/d' "$COMPOSE_FILE" > "$mut/compose-redis-nomax.yml"
if out="$(check_redis_bound "$mut/compose-redis-nomax.yml" 2>&1)"; then
  fail "control: redis bound check passed a redis without --maxmemory"
else
  pass "control: redis bound check fails a redis without --maxmemory"
fi

sed 's/noeviction/volatile-ttl/' "$DEV_COMPOSE_FILE" > "$mut/compose-dev-redis-ttl.yml"
if out="$(check_redis_bound "$mut/compose-dev-redis-ttl.yml" 2>&1)"; then
  fail "control: redis bound check passed a dev volatile-ttl policy"
else
  pass "control: redis bound check fails a dev volatile-ttl policy"
fi

sed '/^    mem_limit: 512m$/d' "$COMPOSE_FILE" > "$mut/compose-redis-nolimit.yml"
if out="$(check_redis_mem_limit "$mut/compose-redis-nolimit.yml" 2>&1)"; then
  fail "control: redis mem_limit check passed a redis without the 512m limit"
else
  pass "control: redis mem_limit check fails a redis without the 512m limit"
fi

echo ""
echo "compose-lifecycle.test.sh: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
