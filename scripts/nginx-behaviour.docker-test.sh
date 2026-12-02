#!/usr/bin/env bash
# Behavioural test of the four nginx proxy configs against a real nginx.
# scripts/nginx-configs.test.sh checks the configs structurally (fast, no
# daemon); this script runs each one in the nginx image client/Dockerfile uses
# and proves these invariants at runtime:
#   1. a 10 MB body to /api/ is let through and a 13 MB body gets 413
#      (client_max_body_size 12m in location ^~ /api/),
#   2. GET and POST /api/files/<x> with a secret in the query never put the
#      secret or the query into the access log, while the upstream still
#      receives the query (the probe uses ?token=SECRET, a generic
#      secret-in-query string: the app itself sends a short-lived
#      ?ft=<file token>, and the log drops the query whatever it holds);
#      a request outside /api/files/ still logs its query, so the log check is
#      not vacuous.
# nginx/traefik.conf and client/nginx.conf, a third invariant:
#   3. every response from a location that serves the SPA from disk carries
#      Strict-Transport-Security, X-Content-Type-Options and X-Frame-Options
#      exactly once on the GET requests the script sends (404 included;
#      nginx repeats `always` headers on a 416, which is not asserted), and a
#      proxied location adds none of them (the upstream sends its own).
#      Both configs also prove that /socket.io/x.html and /socket.io/x.js
#      reach the upstream, that /gateway/x.html (and /byoa/x.html in the TLS
#      template) are proxied (not served from disk), that a missing .html
#      file falls back to the SPA shell with the three headers, and that a
#      root file outside /assets/ carries no immutable Cache-Control.
#      client/nginx.default.conf (no security headers, no gateway) is held to
#      the /socket.io/ assertions alone.
# Per config: a private docker network, a stub upstream (nginx answering 200
# and echoing the request line it received) under the config's upstream
# hostname, and the nginx under test with the config copied to
# /etc/nginx/conf.d/default.conf (docker cp, not a bind mount, so it also works
# when the daemon cannot see the host's temp directory). client/nginx.conf is
# the TLS template: a throwaway self-signed certificate is placed at the
# letsencrypt path and requests go over 443 with -k.
#
#   bash scripts/nginx-behaviour.docker-test.sh
#
# Environment:
#   NGINX_BEHAVIOUR_REQUIRE_DOCKER=1   fail instead of skipping when no docker
#                                      daemon answers (the CI job sets it)
#   NGINX_BEHAVIOUR_ONLY=<substring>   only the configs whose path contains it
#   NGINX_BEHAVIOUR_MUTATE=<mutation>  negative control: test a mutated copy of
#                                      every selected config; the run must FAIL
#                                      (exit 1). Mutations:
#                                        no-body-limit       delete client_max_body_size
#                                        default-log-format  files access_log
#                                                            without files_without_query
# Skipped with exit 0 (SKIP: line) when no docker daemon answers.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

CONFIGS=(
  "client/nginx.default.conf:api-host=triologue-api:tls=0"
  "nginx/traefik.conf:api-host=triologue-api:tls=0"
  "nginx/dev.conf:api-host=api:tls=0"
  "client/nginx.conf:api-host=triologue-api:tls=1"
)

if ! command -v docker > /dev/null 2>&1 || ! docker info > /dev/null 2>&1; then
  if [ "${NGINX_BEHAVIOUR_REQUIRE_DOCKER:-}" = "1" ]; then
    echo "FAIL: no docker daemon reachable and NGINX_BEHAVIOUR_REQUIRE_DOCKER=1" >&2
    exit 1
  fi
  echo "SKIP: no Docker daemon reachable (docker info failed); nginx behaviour test not run"
  exit 0
fi

MUTATE="${NGINX_BEHAVIOUR_MUTATE:-}"
case "$MUTATE" in
  "" | no-body-limit | default-log-format) ;;
  *)
    echo "FAIL: unknown NGINX_BEHAVIOUR_MUTATE value: $MUTATE" >&2
    exit 2
    ;;
esac

# The image the frontend actually ships: the last FROM nginx line of the
# Dockerfile, so a later digest pin is followed without editing this script.
IMAGE="$(awk '$1 == "FROM" && $2 ~ /^nginx([:@]|$)/ { img = $2 } END { print img }' "$REPO_ROOT/client/Dockerfile")"
if [ -z "$IMAGE" ]; then
  echo "FAIL: no 'FROM nginx...' line in client/Dockerfile" >&2
  exit 2
fi

TMP_ROOT="${TMPDIR:-/tmp}"
TMP_ROOT="${TMP_ROOT%/}"
WORK="$(mktemp -d "$TMP_ROOT/nginx-behaviour.XXXXXX")"
RUN_ID="nginxbeh-$$-$(date +%s)"
CREATED_CONTAINERS=()
CREATED_NETWORKS=()

cleanup() {
  local c n
  for c in ${CREATED_CONTAINERS[@]+"${CREATED_CONTAINERS[@]}"}; do
    docker rm -f "$c" > /dev/null 2>&1 || true
  done
  for n in ${CREATED_NETWORKS[@]+"${CREATED_NETWORKS[@]}"}; do
    docker network rm "$n" > /dev/null 2>&1 || true
  done
  CREATED_CONTAINERS=()
  CREATED_NETWORKS=()
}
final_cleanup() {
  cleanup
  # Remove the temp dir only by the literal path mktemp printed, and only if it
  # still has the shape mktemp gave it.
  case "$WORK" in
    "$TMP_ROOT"/nginx-behaviour.??????)
      if [ -d "$WORK" ] && [ ! -L "$WORK" ]; then rm -rf "$WORK"; fi
      ;;
    *) echo "WARN: not removing unexpected temp path: $WORK" >&2 ;;
  esac
}
trap final_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

FAILURES=0
fail() {
  echo "  FAIL: $*"
  FAILURES=$((FAILURES + 1))
}
pass() { echo "  ok: $*"; }

# Write the stub upstream config and the 10/13 MB payload sizes.
cat > "$WORK/stub.conf" << 'STUB'
server {
    listen 3001;
    client_max_body_size 0;
    location / {
        default_type text/plain;
        return 200 "STUB method=$request_method uri=$request_uri\n";
    }
}
STUB

mutate_config() { # mutate_config <src> <dst>
  local src="$1" dst="$2"
  case "$MUTATE" in
    no-body-limit)
      sed -E '/^[[:space:]]*client_max_body_size[[:space:]]/d' "$src" > "$dst"
      ;;
    default-log-format)
      sed -E 's/^([[:space:]]*access_log[[:space:]]+[^ ;]+)[[:space:]]+files_without_query;/\1;/' "$src" > "$dst"
      ;;
  esac
  if cmp -s "$src" "$dst"; then
    echo "FAIL: mutation $MUTATE changed nothing in $src" >&2
    exit 2
  fi
}

run_config() { # run_config <repo-relative config> <upstream host> <tls 0|1>
  local rel="$1" api_host="$2" tls="$3"
  local tag net stub ngx conf scheme dir
  tag="$RUN_ID-$(basename "$rel" .conf | tr -c 'a-z0-9\n' '-')"
  net="$tag-net"
  stub="$tag-stub"
  ngx="$tag-ngx"
  dir="$WORK/$(basename "$rel")"
  mkdir -p "$dir"
  conf="$REPO_ROOT/$rel"
  if [ -n "$MUTATE" ]; then
    mutate_config "$conf" "$dir/default.conf"
    conf="$dir/default.conf"
    echo "  mutation: $MUTATE"
  fi
  scheme=http
  [ "$tls" = 1 ] && scheme=https

  CREATED_NETWORKS+=("$net")
  docker network create "$net" > /dev/null

  CREATED_CONTAINERS+=("$stub")
  docker create --name "$stub" --network "$net" --network-alias "$api_host" "$IMAGE" > /dev/null
  docker cp "$WORK/stub.conf" "$stub:/etc/nginx/conf.d/default.conf"
  docker start "$stub" > /dev/null

  CREATED_CONTAINERS+=("$ngx")
  docker create --name "$ngx" --network "$net" "$IMAGE" > /dev/null
  docker cp "$conf" "$ngx:/etc/nginx/conf.d/default.conf"
  if [ "$tls" = 1 ]; then
    local cert="$dir/stage/etc/letsencrypt/live/opentriologue.ai"
    mkdir -p "$cert"
    if ! openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=opentriologue.ai" \
      -keyout "$cert/privkey.pem" -out "$cert/fullchain.pem" > /dev/null 2>&1; then
      echo "FAIL: openssl could not create the test certificate" >&2
      exit 2
    fi
    tar -C "$dir/stage" -cf - etc | docker cp - "$ngx:/"
  fi
  docker start "$ngx" > /dev/null

  # Readiness: bounded loop (30 x 0.5 s), any HTTP status counts.
  local i code ready=0 curl_base=(curl -s -k -m 20)
  [ "$tls" = 1 ] && curl_base+=(-H "Host: opentriologue.ai")
  for ((i = 0; i < 60; i++)); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$ngx" 2> /dev/null)" != "true" ]; then break; fi
    code="$(docker exec "$ngx" "${curl_base[@]}" -o /dev/null -w '%{http_code}' "$scheme://127.0.0.1/api/ready" 2> /dev/null || true)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then
      ready=1
      break
    fi
    sleep 0.5
  done
  if [ "$ready" != 1 ]; then
    fail "nginx did not become ready"
    docker logs "$ngx" 2>&1 | tail -n 10 | sed 's/^/    /'
    cleanup
    return
  fi

  docker exec "$ngx" sh -c 'head -c 10485760 /dev/zero > /tmp/b10m; head -c 13631488 /dev/zero > /tmp/b13m'

  req() { docker exec "$ngx" "${curl_base[@]}" "$@" || true; }
  status() { req -o /dev/null -w '%{http_code}' "$@"; }

  # 1. Body limit.
  code="$(status -X POST --data-binary @/tmp/b10m "$scheme://127.0.0.1/api/x")"
  if [ "$code" = 200 ]; then pass "10 MB POST /api/x -> $code"; else fail "10 MB POST /api/x -> $code (want 200)"; fi
  code="$(status -X POST --data-binary @/tmp/b13m "$scheme://127.0.0.1/api/x")"
  if [ "$code" = 413 ]; then pass "13 MB POST /api/x -> 413"; else fail "13 MB POST /api/x -> $code (want 413)"; fi

  # 2. Token never logged, query still reaches the upstream.
  local body
  body="$(req "$scheme://127.0.0.1/api/files/x?token=SECRET123")"
  case "$body" in
    *"method=GET uri=/api/files/x?token=SECRET123"*) pass "GET files: upstream got the query" ;;
    *) fail "GET files: upstream did not get the query (got: $body)" ;;
  esac
  body="$(req -X POST -d a=b "$scheme://127.0.0.1/api/files/x?token=SECRET123")"
  case "$body" in
    *"method=POST uri=/api/files/x?token=SECRET123"*) pass "POST files: upstream got the query" ;;
    *) fail "POST files: upstream did not get the query (got: $body)" ;;
  esac
  # A .html name under /api/files/ must not fall to a regex location
  # (location ~ \.html$) that would serve the SPA page and log the token.
  body="$(req "$scheme://127.0.0.1/api/files/x.html?token=SECRET123")"
  case "$body" in
    *"method=GET uri=/api/files/x.html?token=SECRET123"*) pass "GET files/x.html: upstream got the query" ;;
    *) fail "GET files/x.html: upstream did not get the query (got: $body)" ;;
  esac
  # A request outside /api/files/ keeps the default format, query included.
  status "$scheme://127.0.0.1/api/other?plain=VISIBLE456" > /dev/null

  local log files_lines
  sleep 0.5
  log="$(docker logs "$ngx" 2> /dev/null || true)"
  files_lines="$(printf '%s\n' "$log" | grep -c '/api/files/x' || true)"
  if [ "$files_lines" -ge 3 ]; then pass "access log has $files_lines /api/files/x lines"; else fail "access log has $files_lines /api/files/x lines (want >= 3)"; fi
  if printf '%s\n' "$log" | grep -q 'SECRET123'; then
    fail "SECRET123 found in nginx access log"
    printf '%s\n' "$log" | grep 'SECRET123' | head -n 3 | sed 's/^/    /'
  else
    pass "no SECRET123 in access log"
  fi
  if printf '%s\n' "$log" | grep '/api/files/x' | grep -q 'token='; then
    fail "token= found in a /api/files/ access log line"
  else
    pass "no token= in /api/files/ access log lines"
  fi
  if printf '%s\n' "$log" | grep -q 'plain=VISIBLE456'; then
    pass "non-files request still logs its query (log check not vacuous)"
  else
    fail "non-files request did not log its query; the log check would be vacuous"
  fi

  # 3. Security headers (the two frontend configs): files nginx
  # serves from disk carry the three headers, a proxied response carries none
  # from nginx (the stub upstream sets none, so any header here is nginx's).
  # / and /some/spa/route end in the .html location through the try_files
  # redirect to /index.html; /probe.txt is the request that location / itself
  # answers.
  if [ "$rel" = "nginx/traefik.conf" ] || [ "$rel" = "client/nginx.conf" ]; then
    docker exec "$ngx" sh -c 'mkdir -p /usr/share/nginx/html/assets; echo "x" > /usr/share/nginx/html/assets/probe.js; echo "x" > /usr/share/nginx/html/probe.txt'
    local hpath hdrs name
    for hpath in / /index.html /probe.txt /some/spa/route /assets/probe.js /assets/missing.js; do
      hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1$hpath" | tr -d '\r')"
      for name in "Strict-Transport-Security: max-age=15552000; includeSubDomains" "X-Content-Type-Options: nosniff" "X-Frame-Options: SAMEORIGIN"; do
        if [ "$(printf '%s\n' "$hdrs" | grep -c -i -x -F "$name")" = 1 ]; then
          pass "GET $hpath carries '$name' once"
        else
          fail "GET $hpath does not carry '$name' exactly once (got: $(printf '%s' "$hdrs" | tr '\n' '|'))"
        fi
      done
    done
    hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1/api/x" | tr -d '\r')"
    if printf '%s\n' "$hdrs" | grep -q -i -E '^(strict-transport-security|x-content-type-options|x-frame-options):'; then
      fail "GET /api/x carries a security header although the stub upstream sets none (got: $(printf '%s' "$hdrs" | tr '\n' '|'))"
    else
      pass "GET /api/x carries no security header from nginx"
    fi
    # Both configs keep every regex location away from the proxied
    # prefixes (^~): a .html or .js name under them must be proxied, not
    # served from disk. /socket.io/ goes to the stub and echoes the request;
    # /gateway/ (and /byoa/ in the TLS template) go to the gateway address on
    # the docker host, which nothing answers on this private network, so a
    # proxied request ends in 502 or 504, while a file served from disk would
    # answer 200 or 404.
    if [ "$rel" = "client/nginx.conf" ] || [ "$rel" = "nginx/traefik.conf" ]; then
      local ppath
      for ppath in /socket.io/x.js /socket.io/x.html; do
        body="$(req "$scheme://127.0.0.1$ppath")"
        case "$body" in
          *"method=GET uri=$ppath"*) pass "GET $ppath reaches the upstream" ;;
          *) fail "GET $ppath did not reach the upstream (got: $body)" ;;
        esac
      done
      # A missing .html name falls back to the SPA shell (200) in both
      # configs, with the three headers once.
      docker exec "$ngx" sh -c 'echo "SPA-SHELL" > /usr/share/nginx/html/index.html'
      body="$(req "$scheme://127.0.0.1/missing.html")"
      code="$(status "$scheme://127.0.0.1/missing.html")"
      if [ "$code" = 200 ] && [ "$body" = "SPA-SHELL" ]; then pass "GET /missing.html falls back to the SPA shell (200)"; else fail "GET /missing.html answered $code with body '$body' (want 200 and the SPA shell)"; fi
      hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1/missing.html" | tr -d '\r')"
      for name in "Strict-Transport-Security: max-age=15552000; includeSubDomains" "X-Content-Type-Options: nosniff" "X-Frame-Options: SAMEORIGIN"; do
        if [ "$(printf '%s\n' "$hdrs" | grep -c -i -x -F "$name")" = 1 ]; then pass "GET /missing.html carries '$name' once"; else fail "GET /missing.html does not carry '$name' exactly once"; fi
      done
      # Only /assets/ is cached as immutable; a root file is not.
      docker exec "$ngx" sh -c 'echo "x" > /usr/share/nginx/html/favicon.svg'
      hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1/favicon.svg" | tr -d '\r')"
      if printf '%s\n' "$hdrs" | grep -q -i '^cache-control:.*immutable'; then fail "GET /favicon.svg carries an immutable Cache-Control (got: $(printf '%s' "$hdrs" | tr '\n' '|'))"; else pass "GET /favicon.svg carries no immutable Cache-Control"; fi
      hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1/assets/probe.js" | tr -d '\r')"
      if printf '%s\n' "$hdrs" | grep -q -i '^cache-control:.*immutable'; then pass "GET /assets/probe.js is cached as immutable"; else fail "GET /assets/probe.js carries no immutable Cache-Control"; fi
      # /gateway/ exists in both configs; /byoa/ only in the TLS template.
      local gpaths="/gateway/x.html"
      if [ "$rel" = "client/nginx.conf" ]; then gpaths="$gpaths /byoa/x.html"; fi
      for ppath in $gpaths; do
        code="$(status "$scheme://127.0.0.1$ppath")"
        case "$code" in
          502 | 504) pass "GET $ppath is proxied (gateway unreachable here, $code)" ;;
          *) fail "GET $ppath answered $code, not a proxy error: it may be served from disk" ;;
        esac
      done
    fi
  fi

  # client/nginx.default.conf has no security headers and no gateway, but its
  # /socket.io/ proxy must beat the regex location the same way.
  if [ "$rel" = "client/nginx.default.conf" ]; then
    local spath
    for spath in /socket.io/x.js /socket.io/x.html; do
      body="$(req "$scheme://127.0.0.1$spath")"
      case "$body" in
        *"method=GET uri=$spath"*) pass "GET $spath reaches the upstream" ;;
        *) fail "GET $spath did not reach the upstream (got: $body)" ;;
      esac
    done
  fi

  cleanup
}

echo "image: $IMAGE"
RAN=0
for entry in "${CONFIGS[@]}"; do
  rel="${entry%%:*}"
  rest="${entry#*:}"
  api_host="${rest#api-host=}"
  api_host="${api_host%%:*}"
  tls="${entry##*tls=}"
  if [ -n "${NGINX_BEHAVIOUR_ONLY:-}" ] && [[ "$rel" != *"$NGINX_BEHAVIOUR_ONLY"* ]]; then continue; fi
  echo "== $rel (upstream $api_host, tls=$tls)"
  before=$FAILURES
  run_config "$rel" "$api_host" "$tls"
  RAN=$((RAN + 1))
  if [ "$FAILURES" -eq "$before" ]; then echo "PASS: $rel"; else echo "FAIL: $rel"; fi
done

if [ "$RAN" -eq 0 ]; then
  echo "FAIL: NGINX_BEHAVIOUR_ONLY matched no config" >&2
  exit 2
fi
if [ "$FAILURES" -gt 0 ]; then
  echo "FAIL: $FAILURES check(s) failed"
  exit 1
fi
echo "PASS: all $RAN config(s)"
