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
#   - the real server/entrypoint.sh, run with stubs, hands the seed every
#     variable and removes the seed-only ones before it starts the server; the
#     removed names are checked against what the seed and the server read;
#   - every compose command stops, naming POSTGRES_PASSWORD and .env, while
#     that variable is unset or empty (needs `docker compose`, skipped without);
#   - docker-compose.yml api sets TRUST_PROXY_HOPS with the default 2 (Traefik
#     and the frontend nginx in front of the api), so req.ip and the IP-keyed
#     rate limiters see the client address, not the Traefik address;
#   - every Makefile wait-healthy.sh invocation lists its stack's redis
#     container, so a broken Redis fails `make status` (the api answers 200 "degraded" on a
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
  local file="$1" found=0 bad=0 line name names
  while IFS= read -r line; do
    # The dev stack has its own names; its frontend is a variable argument,
    # because `make dev` starts none.
    case "$line" in
      *triologue-dev-*) names="triologue-dev-api triologue-dev-postgres triologue-dev-redis" ;;
      *)
        found=$((found + 1))
        names="triologue-api triologue-frontend triologue-postgres triologue-redis"
        ;;
    esac
    for name in $names; do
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
  # The value must follow its option directly: a bare substring would accept
  # 1256mb, above the 512m container limit.
  if ! printf '%s\n' "$block" | grep -Eq -- '"--maxmemory", "256mb"'; then
    echo "redis does not set --maxmemory to exactly 256mb"
    bad=1
  fi
  if ! printf '%s\n' "$block" | grep -Eq -- '"--maxmemory-policy", "noeviction"'; then
    echo "redis does not set --maxmemory-policy to noeviction"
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
# shellcheck disable=SC2016
sed 's/ triologue-dev-redis \$\$frontend/ $$frontend/' "$MAKEFILE" > "$mut/Makefile-no-dev-redis"
if out="$(check_makefile "$mut/Makefile-no-dev-redis" 2>&1)"; then
  fail "control: makefile check passed a Makefile without triologue-dev-redis"
else
  pass "control: makefile check fails a Makefile without triologue-dev-redis"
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

for f in "$COMPOSE_FILE" "$DEV_COMPOSE_FILE"; do
  sed 's/"256mb"/"1256mb"/' "$f" > "$mut/compose-redis-1256.yml"
  if out="$(check_redis_bound "$mut/compose-redis-1256.yml" 2>&1)"; then
    fail "control: redis bound check passed 1256mb in $(basename "$f")"
  else
    pass "control: redis bound check fails 1256mb in $(basename "$f")"
  fi
done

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

# ── Seed-only variables stay out of the server process ──────────────────────

# env_reads <mode>: the environment variable names the sources read, one per
# line. "seed": server/prisma/seed.ts and the declarations it imports from
# ../src (with everything they reference in the same file). "server": all other
# code under server/src (tests excluded). Exits 1 on a read it cannot name, and
# on an alias or destructuring of the environment that it cannot follow.
# ENV_READS_ROOT is the server directory to read.
env_reads() {
  (cd "${ENV_READS_ROOT:-$ROOT/server}" && node - "$1" <<'NODE'
const fs = require("fs");
const path = require("path");
const mode = process.argv[2];
const die = (m) => { console.error(m); process.exit(1); };
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\s\/\/ .*$/gm, "");

const seedText = strip(fs.readFileSync("prisma/seed.ts", "utf8"));
const wanted = new Map(); // src file -> names the seed imports from it
for (const m of seedText.matchAll(/^import\s+([^;"']*?)\s+from\s+["'](\.[^"']*)["']/gm)) {
  const named = /^\{([\s\S]*)\}$/.exec(m[1]);
  if (!named) die(`seed.ts: cannot follow the import of ${m[2]}`);
  const names = named[1].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type "));
  wanted.set(path.join("prisma", m[2]) + ".ts", names);
}

// Top-level declarations of a file, keyed by name.
function declarations(text) {
  const out = new Map();
  for (const chunk of text.split(/^(?=(?:export )?(?:async )?(?:const|let|function|class|interface|type) )/m)) {
    const m = /^(?:export )?(?:async )?(?:const|let|function|class|interface|type) ([A-Za-z0-9_]+)/.exec(chunk);
    if (m) out.set(m[1], chunk);
  }
  return out;
}

const seedParts = [seedText];
const taken = new Map(); // src file -> declarations the seed reaches
for (const [file, names] of wanted) {
  const decls = declarations(strip(fs.readFileSync(file, "utf8")));
  const reached = new Set();
  const visit = (name) => {
    if (reached.has(name) || !decls.has(name)) return;
    reached.add(name);
    for (const other of decls.keys()) if (new RegExp(`\\b${other}\\b`).test(decls.get(name))) visit(other);
  };
  for (const name of names) {
    if (!decls.has(name)) die(`${file}: no declaration of ${name}`);
    visit(name);
  }
  taken.set(file, [...reached].map((n) => decls.get(n)));
  seedParts.push(...taken.get(file));
}

// Functions that take the environment in a parameter named env: reads inside
// them are found by that name.
const takesEnv = new Set();
function collect(text) {
  const decl = /(?:\bfunction\s+(\w+)|\b(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?)\s*(?:<[^>()]*>)?\(([^)]*)\)/g;
  for (const m of text.matchAll(decl)) {
    if (/(?:^|,)\s*env\??\s*:/.test(m[3])) takesEnv.add(m[1] || m[2]);
  }
}

// The name of the function whose argument list is open at the end of `before`.
function callee(before) {
  let depth = 0;
  for (let i = before.length - 1; i >= 0; i--) {
    if (")]}".includes(before[i])) depth++;
    else if ("([{".includes(before[i])) {
      if (depth === 0) return before[i] === "(" ? (/(\w+)\s*$/.exec(before.slice(0, i)) || [])[1] : undefined;
      depth--;
    }
  }
}

// Every use of the environment object has to be one the name scan can follow: a
// property read, the value of something named env, or an argument of a function
// in takesEnv. Anything else (another name, destructuring, a copy) fails.
function followable(text, where) {
  const die2 = (at) => die(`${where}: an alias or destructuring of the environment this check cannot follow: ${text.slice(text.lastIndexOf("\n", at) + 1).split("\n")[0].trim()} (write process.env.NAME, or pass it to a parameter named env)`);
  if (/\{[^{}]*\benv\b[^{}]*\}\s*=\s*process\b(?!\.)/.test(text)) die(`${where}: destructures env out of process`);
  for (const m of text.matchAll(/\bprocess\.env\b/g)) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (/^\s*(?:\?\.|\.|\[)/.test(after)) continue;
    const ends = /^\s*(?:[,);]|\n|$)/.test(after);
    if (ends && /\benv\??\s*(?::[^=;(){}]+)?=\s*$/.test(before)) continue;
    if (/[(,]\s*$/.test(before) && /^\s*[,)]/.test(after) && takesEnv.has(callee(before))) continue;
    die2(m.index);
  }
  for (const m of text.matchAll(/(?<![.\w])env\b/g)) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (/(?:=|\.\.\.|=>|\breturn)\s*$/.test(before) && /^\s*(?:[,);}]|\n|$)/.test(after)) die2(m.index);
    if (/[(,]\s*$/.test(before) && /^\s*[,)]/.test(after)) {
      const name = callee(before);
      if (name && !takesEnv.has(name)) die2(m.index);
    }
  }
}

function reads(text, where, strict) {
  followable(text, where);
  const found = new Set();
  for (const m of text.matchAll(/\benv(?:\.|\[["'])([A-Z][A-Z0-9_]*)/g)) found.add(m[1]);
  for (const m of text.matchAll(/[A-Za-z]Env: ["']([A-Z][A-Z0-9_]*)["']/g)) found.add(m[1]);
  if (strict) {
    const rest = text.replace(/\benv\[["'][A-Z0-9_]+["']\]/g, "").replace(/process\.env\[agentDef\.webhookUrlEnv\]/g, "");
    if (/\benv\[/.test(rest) || /\}\s*=\s*(?:process\.)?env\b/.test(rest)) die(`${where}: a read of the environment this check cannot name`);
  }
  return found;
}

let found;
if (mode === "seed") {
  collect(seedParts.join("\n"));
  found = reads(seedParts.join("\n"), "seed", true);
} else {
  found = new Set();
  const sources = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "__tests__") walk(p); continue; }
      if (!/\.[jt]s$/.test(e.name) || /\.test\.[jt]s$/.test(e.name)) continue;
      let text = strip(fs.readFileSync(p, "utf8"));
      collect(text);
      for (const part of taken.get(p) || []) text = text.replace(part, "");
      sources.push([p, text]);
    }
  };
  walk("src");
  for (const [p, text] of sources) for (const n of reads(text, p, false)) found.add(n);
  // Names src reads through a list (required/optional checks): quoted entries.
  const validation = strip(fs.readFileSync("src/utils/env-validation.ts", "utf8"));
  for (const m of validation.matchAll(/const (?:required|optional)\b[^=]*=\s*\[([\s\S]*?)\]/g)) {
    for (const q of m[1].matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)) found.add(q[1]);
  }
}
console.log([...found].sort().join("\n"));
NODE
  )
}

# check_entrypoint_env <entrypoint>: runs the file with /app/ pointed at a temp
# tree and npx, node and sleep stubbed, in an otherwise empty environment that
# holds a dummy value for every name the seed or the server reads. The stubs
# record only which names are set. The seed must see all of them; the server
# must see exactly the ones it reads.
check_entrypoint_env() {
  local file="$1" tree="$WORKDIR/ep-env" seed_names server_names name bad=0
  local -a vars=()
  rm -rf "$tree"
  mkdir -p "$tree/bin" "$tree/uploads" "$tree/logs"
  if ! seed_names="$(env_reads seed)" || ! server_names="$(env_reads server)"; then
    echo "could not read the variable names from the sources"
    return 1
  fi
  printf '%s\n%s\n' "$seed_names" "$server_names" | grep -vxE 'PATH|HOME' | sort -u > "$tree/names"
  while IFS= read -r name; do vars+=("$name=dummy"); done < "$tree/names"
  cat > "$tree/bin/record" <<STUB
#!/bin/sh
while IFS= read -r name; do
  eval "if [ -n \"\\\${\$name+x}\" ]; then echo \$name; fi"
done < "$tree/names" > "$tree/\$1"
STUB
  cat > "$tree/bin/npx" <<STUB
#!/bin/sh
if [ "\$1" = "ts-node" ]; then "$tree/bin/record" seed-saw; fi
STUB
  cat > "$tree/bin/node" <<STUB
#!/bin/sh
"$tree/bin/record" server-saw
STUB
  printf '#!/bin/sh\n' > "$tree/bin/sleep"
  chmod +x "$tree/bin/"*
  sed "s#/app/#$tree/#g" "$file" > "$tree/entrypoint.sh"
  if ! env -i PATH="$tree/bin:/usr/bin:/bin" "${vars[@]}" sh "$tree/entrypoint.sh" > "$tree/out" 2>&1; then
    echo "the entrypoint failed: $(tail -1 "$tree/out")"
    return 1
  fi
  if [ ! -f "$tree/seed-saw" ] || [ ! -f "$tree/server-saw" ]; then
    echo "the entrypoint did not run both the seed and the server"
    return 1
  fi
  while IFS= read -r name; do
    if ! grep -qx "$name" "$tree/seed-saw"; then
      echo "the seed does not see $name"
      bad=1
    fi
    if grep -qx "$name" <<<"$server_names"; then
      if ! grep -qx "$name" "$tree/server-saw"; then
        echo "the server does not see $name, which it reads"
        bad=1
      fi
    elif grep -qx "$name" "$tree/server-saw"; then
      echo "the server sees $name, which only the seed reads"
      bad=1
    fi
  done < "$tree/names"
  return "$bad"
}

guard "entrypoint: seed-only variables reach the seed, not the server" check_entrypoint_env "$ENTRYPOINT_FILE"

sed 's/ AGENT_TASKS_MCP_TOKEN//' "$ENTRYPOINT_FILE" > "$WORKDIR/entrypoint-keeps-token.sh"
expect_failure "an entrypoint that keeps AGENT_TASKS_MCP_TOKEN" "the server sees AGENT_TASKS_MCP_TOKEN" \
  check_entrypoint_env "$WORKDIR/entrypoint-keeps-token.sh"
{ sed -n '/^unset /p' "$ENTRYPOINT_FILE"; sed '/^unset /d' "$ENTRYPOINT_FILE"; } > "$WORKDIR/entrypoint-unset-first.sh"
expect_failure "an entrypoint that removes the variables before the seed" "the seed does not see ADMIN_USERNAME" \
  check_entrypoint_env "$WORKDIR/entrypoint-unset-first.sh"
sed 's/^unset ADMIN_USERNAME /unset JWT_SECRET ADMIN_USERNAME /' "$ENTRYPOINT_FILE" > "$WORKDIR/entrypoint-drops-jwt.sh"
expect_failure "an entrypoint that removes JWT_SECRET" "the server does not see JWT_SECRET" \
  check_entrypoint_env "$WORKDIR/entrypoint-drops-jwt.sh"

# A use of the environment the scan cannot follow must not pass unnoticed.
# <mode> <file under server/> <line to append>
env_reads_with() {
  local tree="$WORKDIR/env-src"
  rm -rf "$tree"
  mkdir -p "$tree/prisma"
  cp -R "$ROOT/server/src" "$tree/src"
  cp "$ROOT/server/prisma/seed.ts" "$tree/prisma/seed.ts"
  printf '%s\n' "$3" >> "$tree/$2"
  ENV_READS_ROOT="$tree" env_reads "$1"
}

expect_failure "a seed that reads through an alias of process.env" "an alias or destructuring" \
  env_reads_with seed prisma/seed.ts 'const vars = process.env; void vars.NEW_SEED_ONLY;'
expect_failure "a seed that passes process.env to a parameter with another name" "an alias or destructuring" \
  env_reads_with seed prisma/seed.ts 'function readsVars(vars: NodeJS.ProcessEnv) { return vars.NEW_SEED_ONLY; } readsVars(process.env);'
expect_failure "a server that destructures process.env" "an alias or destructuring" \
  env_reads_with server src/index.ts 'const { ADMIN_PASSWORD } = process.env;'

# ── An unset or empty database password stops compose ───────────────────────

# compose_config <file> <env arguments...>: the resolved configuration, with an
# empty .env beside a copy of the file and nothing inherited from the caller.
compose_config() {
  local file="$1" dir="$WORKDIR/compose"
  shift
  mkdir -p "$dir"
  cp "$file" "$dir/docker-compose.yml"
  : > "$dir/.env"
  env -i PATH="$PATH" HOME="$HOME" "$@" docker compose -f "$dir/docker-compose.yml" config
}

# check_compose_password <file>: each use of the variable is checked on its own,
# with every other use replaced by a literal, so one guarded use cannot cover for
# an unguarded one.
check_compose_password() {
  local file="$1" uses i out state bad=0 one="$WORKDIR/one-use.yml"
  local -a vars
  uses="$(grep -o '[$]{POSTGRES_PASSWORD[^}]*}' "$file" | wc -l | tr -d ' ')"
  if [ "$uses" -lt 2 ]; then
    echo "found $uses uses of POSTGRES_PASSWORD, expected the database and DATABASE_URL"
    return 1
  fi
  for ((i = 1; i <= uses; i++)); do
    awk -v keep="$i" '{
      out = ""
      while (match($0, /[$][{]POSTGRES_PASSWORD[^}]*}/)) {
        out = out substr($0, 1, RSTART - 1) (++n == keep ? substr($0, RSTART, RLENGTH) : "literal")
        $0 = substr($0, RSTART + RLENGTH)
      }
      print out $0
    }' "$file" > "$one"
    for state in unset empty; do
      vars=()
      if [ "$state" = empty ]; then vars=(POSTGRES_PASSWORD=); fi
      if out="$(compose_config "$one" ${vars[@]+"${vars[@]}"} 2>&1)"; then
        echo "use $i resolves with the variable $state"
        bad=1
      elif [[ "$out" != *"set POSTGRES_PASSWORD in .env"* ]]; then
        echo "use $i, $state: the message does not name the variable and .env: $out"
        bad=1
      fi
    done
  done
  if ! out="$(compose_config "$file" POSTGRES_PASSWORD=dummy-value 2>&1)"; then
    echo "the file does not resolve with a value: $out"
    bad=1
  elif ! grep -q 'POSTGRES_PASSWORD: dummy-value$' <<<"$out" || ! grep -q 'triologue_user:dummy-value@postgres' <<<"$out"; then
    echo "the value does not reach both the database and DATABASE_URL"
    bad=1
  fi
  return "$bad"
}

if docker compose version > /dev/null 2>&1; then
  for f in "$COMPOSE_FILE" "$DEV_COMPOSE_FILE"; do
    guard "$(basename "$f"): an unset or empty POSTGRES_PASSWORD stops compose" check_compose_password "$f"
  done
  # ":?" also refuses an empty value, "?" only an unset one.
  sed 's/POSTGRES_PASSWORD:?/POSTGRES_PASSWORD?/' "$COMPOSE_FILE" > "$WORKDIR/compose-unset-only.yml"
  expect_failure "a compose file that accepts an empty password" "resolves with the variable empty" \
    check_compose_password "$WORKDIR/compose-unset-only.yml"
  sed 's/ in [.]env}/}/g' "$COMPOSE_FILE" > "$WORKDIR/compose-no-env-hint.yml"
  expect_failure "a compose message that does not name .env" "the message does not name the variable and .env" \
    check_compose_password "$WORKDIR/compose-no-env-hint.yml"
else
  echo "SKIP: the POSTGRES_PASSWORD cases need docker compose"
fi

echo ""
echo "compose-lifecycle.test.sh: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
