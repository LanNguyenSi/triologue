#!/usr/bin/env bash
# Behavioural test of the shipped nginx configs against a real nginx: the four
# proxy configs, and the host nginx example of docs/HTTPS-SETUP.md (extracted
# from its heredoc) for the access-log invariant 5 alone.
# scripts/nginx-configs.test.sh checks the configs structurally (fast, no
# daemon); this script runs each one in the final stage of client/Dockerfile
# (the client bundle replaced by a stub) and proves these invariants at runtime:
#   1. a 10 MB body to /api/ is let through and a 13 MB body gets 413
#      (client_max_body_size 12m in location ^~ /api/),
#   2. GET and POST /api/files/<x> with a secret in the query never put the
#      secret or the query into the access log, while the upstream still
#      receives the query (the probe uses ?token=SECRET, a generic
#      secret-in-query string: the app itself sends a short-lived
#      ?ft=<file token>, and the log drops the query whatever it holds).
#      The log is the container's stdout and stderr, so the error
#      log counts too: a response larger than the proxy buffers, read slowly,
#      and an upstream that closes without answering put no query of a
#      /api/files/ request there (the same two requests under /api/ do, the
#      second with its Referer, which shows the check is not vacuous and what an
#      error line still carries), the failed request stays in the access
#      log with its status, the large response arrives complete without a
#      temporary file, and a slowly sent response reaches the client before
#      the upstream has finished.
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
# All four configs, a fourth invariant: every process in the container, master
# and workers, runs as uid 101 with no capability (effective or in the bounding
# set) and no way to gain one, the files the image copies from the build stage
# are served, a reload replaces the workers, and a stop ends with exit code 0.
# All five configs, a fifth invariant: no access line carries a query string,
# whichever server block answers. One row per kind of request: a header too
# large (HTTP/1.1, and HTTP/2 over TLS), a bad Host, a URI too long, TRACE, a
# client that leaves in the middle of the header, the redirects of the TLS
# configs, a Referer with a file URL, a deep link of the client (logged with
# its own path), a path with an encoded "?" and a request outside /api/files/.
# Each row first waits for its own access line and only then asserts that the
# token is nowhere in the container log (stdout and stderr).
# Per config: a private docker network, a stub upstream (nginx answering 200
# and echoing the request line it received) under the config's upstream
# hostname, and the nginx under test, started with the flags the compose
# frontend service sets (cap_drop ALL, no-new-privileges), with the config
# copied to /etc/nginx/conf.d/default.conf (docker cp, not a bind mount, so it
# also works when the daemon cannot see the host's temp directory).
# client/nginx.conf is the TLS template: a throwaway self-signed certificate is
# placed at the letsencrypt path (key readable for uid 101) and requests go over
# 443 with -k. Test fixtures inside the container are written as root.
#
#   bash scripts/nginx-behaviour.docker-test.sh
#
# Environment:
#   NGINX_BEHAVIOUR_REQUIRE_DOCKER=1   fail instead of skipping when no docker
#                                      daemon answers (the CI job sets it)
#   NGINX_BEHAVIOUR_ONLY=<substring>   only the configs whose path contains it
#   NGINX_BEHAVIOUR_PREFIX=<name>      prefix of the container, network and
#                                      image names (default nginxbeh)
#   NGINX_BEHAVIOUR_MUTATE=<mutation>  negative control: test a mutated copy of
#                                      every selected config; the run must FAIL
#                                      (exit 1). Mutations:
#                                        no-body-limit       delete client_max_body_size
#                                        default-log-format  every access_log
#                                                            without without_query
# Skipped with exit 0 (SKIP: line) when no docker daemon answers.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

CONFIGS=(
  "client/nginx.default.conf:api-host=triologue-api:tls=0"
  "nginx/traefik.conf:api-host=triologue-api:tls=0"
  "nginx/dev.conf:api-host=api:tls=0"
  "client/nginx.conf:api-host=triologue-api:tls=1"
  "docs/HTTPS-SETUP.md:api-host=localhost:tls=1"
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
RUN_ID="${NGINX_BEHAVIOUR_PREFIX:-nginxbeh}-$$-$(date +%s)"
BUILT_IMAGE="$RUN_ID-image"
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
  docker image rm "$BUILT_IMAGE" > /dev/null 2>&1 || true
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
    # A response larger than nginx's proxy buffers, at once and slowly.
    location = /api/big { alias /usr/share/nginx/html/big.bin; }
    location = /api/files/big { alias /usr/share/nginx/html/big.bin; }
    location = /api/files/slow { alias /usr/share/nginx/html/big.bin; limit_rate 4m; }
    # An upstream that closes the connection without an answer.
    location = /api/dead { return 444; }
    location = /api/files/dead { return 444; }
    location / {
        default_type text/plain;
        return 200 "STUB method=$request_method uri=$request_uri\n";
    }
}
STUB

# The stub of the docs example: its two upstream ports on localhost.
cat > "$WORK/host-stub.conf" << 'STUB'
server {
    listen 4000;
    listen 4001;
    listen [::]:4000;
    listen [::]:4001;
    location / {
        default_type text/plain;
        return 200 "STUB method=$request_method uri=$request_uri\n";
    }
}
STUB

head -c 16777216 /dev/urandom > "$WORK/big.bin"
chmod 644 "$WORK/big.bin"

mutate_config() { # mutate_config <src> <dst>
  local src="$1" dst="$2"
  case "$MUTATE" in
    no-body-limit)
      sed -E '/^[[:space:]]*client_max_body_size[[:space:]]/d' "$src" > "$dst"
      ;;
    default-log-format)
      sed -E 's/^([[:space:]]*access_log[[:space:]]+[^ ;]+)[[:space:]]+without_query;/\1;/' "$src" > "$dst"
      ;;
  esac
  if cmp -s "$src" "$dst"; then
    echo "FAIL: mutation $MUTATE changed nothing in $src" >&2
    exit 2
  fi
}

# One row of invariant 5. The access log is the container's stdout (the error
# log is stderr). The line has to exist before the absence of the token means
# anything.
log_row() { # log_row <container> <label> <access line regex> <token> <command...>
  local ngx="$1" label="$2" want="$3" token="$4" before new all i
  shift 4
  before="$(docker logs "$ngx" 2> /dev/null | wc -l | tr -d ' ')"
  docker exec "$ngx" "$@" > /dev/null 2>&1 || true
  for ((i = 0; i < 40; i++)); do
    new="$(docker logs "$ngx" 2> /dev/null | tail -n "+$((before + 1))")"
    # One request, one access line: stop waiting at the first one, matching or not.
    if grep -q '\] "' <<< "$new"; then break; fi
    sleep 0.25
  done
  all="$(docker logs "$ngx" 2>&1 || true)"
  if ! grep -Eq -- "$want" <<< "$new"; then
    fail "$label: no access line matching $want (new lines: $(cut -c 1-200 <<< "$new" | tr '\n' '|'))"
  elif grep -qF -- "$token" <<< "$all"; then
    fail "$label: $token is in the container log: $(grep -F -- "$token" <<< "$all" | cut -c 1-200 | tr '\n' '|')"
  elif grep -qiE -- '\?|%3f' <<< "$new"; then
    fail "$label: an access line holds a query: $(cut -c 1-200 <<< "$new" | tr '\n' '|')"
  else
    pass "$label: has its access line, the token is not in the log"
  fi
}

# 5. No access line carries a query string, whichever server block answers.
check_access_log() { # check_access_log <container> <tls 0|1> <Host> <repo-relative config>
  local ngx="$1" tls="$2" host="$3" rel="$4"
  local scheme=http gopher=gopher port=80
  if [ "$tls" = 1 ]; then
    scheme=https
    gopher=gophers
    port=443
  fi
  local url="$scheme://127.0.0.1" send=(curl -s -k -m 20 -H "Host: $host")
  local ref="https://opentriologue.ai/api/files/abc"
  local ref_line='HTTP/[0-9.]+" 200 [0-9]+ "https://opentriologue\.ai/api/files/abc" '
  local big huge
  big="$(head -c 9000 /dev/zero | tr '\0' a)"
  huge="$big$big$big$big"

  log_row "$ngx" "header too large, HTTP/1.1" '"GET /row/header HTTP/1\.1" 400 ' TKN-header \
    "${send[@]}" --http1.1 -H "X-Big: $big" "$url/row/header?ft=TKN-header"
  log_row "$ngx" "bad Host" '"GET /row/badhost HTTP/1\.1" 400 ' TKN-badhost \
    curl -s -k -m 20 --http1.1 -H "Host: bad host/x" "$url/row/badhost?ft=TKN-badhost"
  # nginx gives up on the request line itself: the line has no method or path.
  log_row "$ngx" "URI too long" '" 414 ' TKN-long \
    "${send[@]}" --http1.1 "$url/row/long?ft=TKN-long&p=$big"
  log_row "$ngx" "TRACE" '"TRACE /row/trace HTTP/[0-9.]+" 405 ' TKN-trace \
    "${send[@]}" -X TRACE "$url/row/trace?ft=TKN-trace"
  # curl's gopher sends the decoded selector and one CRLF, then waits: the
  # request line and no end of the header, until -m closes the connection.
  log_row "$ngx" "client leaves in the header" '"GET /row/gone HTTP/1\.1" 400 0 ' TKN-gone \
    curl -s -k -m 1 "$gopher://127.0.0.1:$port/_GET%20/row/gone%3Fft=TKN-gone%20HTTP/1.1"
  log_row "$ngx" "Referer with a file URL" "\"GET /row/referer $ref_line" TKN-referer \
    "${send[@]}" -H "Referer: $ref?ft=TKN-referer" "$url/row/referer"
  log_row "$ngx" "Referer with an encoded ?" "\"GET /row/referer-encoded $ref_line" TKN-refenc \
    "${send[@]}" -H "Referer: $ref%3Fft=TKN-refenc" "$url/row/referer-encoded"
  # try_files redirects this one to /index.html (in the proxy configs); the log
  # keeps the requested path, and "-" for the Referer it does not have.
  log_row "$ngx" "deep link of the client" '"GET /row/deep/link HTTP/[0-9.]+" 200 [0-9]+ "-" ' TKN-deep \
    "${send[@]}" "$url/row/deep/link?ft=TKN-deep"
  log_row "$ngx" "path with %3F" '"GET /api/files/enc HTTP/[0-9.]+" 200 ' TKN-enc \
    "${send[@]}" "$url/api/files/enc%3Fft=TKN-enc"
  log_row "$ngx" "path with %3f" '"GET /api/files/low HTTP/[0-9.]+" 200 ' TKN-low \
    "${send[@]}" "$url/api/files/low%3fft=TKN-low"
  log_row "$ngx" "request outside /api/files/" '"GET /api/other HTTP/[0-9.]+" 200 ' VISIBLE456 \
    "${send[@]}" "$url/api/other?plain=VISIBLE456"

  [ "$tls" = 1 ] || return 0
  # HTTP/2 logs its refusal of a header over the buffers with status 000.
  log_row "$ngx" "header too large, HTTP/2" '"GET /row/header2 HTTP/2\.0" (000|4[0-9][0-9]) ' TKN-header2 \
    "${send[@]}" -H "X-Big: $huge" "$url/row/header2?ft=TKN-header2"
  # Over HTTP/2 nginx logs no path for a bad Host ("GET - HTTP/2.0", and "-"
  # with the default format), so the token was never in this line: the row
  # shows no leak being closed, only that the refusal uses the format.
  log_row "$ngx" "bad Host, HTTP/2" '"GET [^" ]+ HTTP/2\.0" 400 ' TKN-badhost2 \
    curl -s -k -m 20 -H "Host: bad host/x" "$url/row/badhost2?ft=TKN-badhost2"
  log_row "$ngx" "redirect to https" '"GET /row/redirect HTTP/1\.1" 301 ' TKN-redirect \
    "${send[@]}" "http://127.0.0.1/row/redirect?ft=TKN-redirect"
  log_row "$ngx" "client leaves in the header, port 80" '"GET /row/gone80 HTTP/1\.1" 400 0 ' TKN-gone80 \
    curl -s -m 1 "gopher://127.0.0.1:80/_GET%20/row/gone80%3Fft=TKN-gone80%20HTTP/1.1"
  if [ "$rel" = "client/nginx.conf" ]; then
    log_row "$ngx" "redirect from www" '"GET /row/www HTTP/2\.0" 301 ' TKN-www \
      curl -s -k -m 20 -H "Host: www.opentriologue.ai" "$url/row/www?ft=TKN-www"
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
  # The docs example is a config of a host nginx: its upstreams are localhost
  # ports, so the stub shares the network namespace, and only the access log
  # is checked.
  local logs_only=0 domain=opentriologue.ai stub_conf="$WORK/stub.conf" stub_net="$net" ready_want='[1-9][0-9][0-9]'
  if [ "$rel" = "docs/HTTPS-SETUP.md" ]; then
    logs_only=1
    domain=your.domain
    stub_conf="$WORK/host-stub.conf"
    stub_net="container:$ngx"
    ready_want=200
    conf="$dir/host-nginx.conf"
    awk '/sites-available\/triologue << .EOF.$/ { f = 1; next } /^EOF$/ { f = 0 } f' "$REPO_ROOT/$rel" > "$conf"
  fi
  if [ -n "$MUTATE" ]; then
    mutate_config "$conf" "$dir/default.conf"
    conf="$dir/default.conf"
    echo "  mutation: $MUTATE"
  fi
  scheme=http
  [ "$tls" = 1 ] && scheme=https

  CREATED_NETWORKS+=("$net")
  docker network create "$net" > /dev/null

  if [ "$logs_only" = 0 ]; then
    CREATED_CONTAINERS+=("$stub")
    docker create --name "$stub" --network "$stub_net" --network-alias "$api_host" "$IMAGE" > /dev/null
    docker cp "$stub_conf" "$stub:/etc/nginx/conf.d/default.conf"
    docker cp "$WORK/big.bin" "$stub:/usr/share/nginx/html/big.bin"
    docker start "$stub" > /dev/null
  fi

  CREATED_CONTAINERS+=("$ngx")
  docker create --name "$ngx" --network "$net" --cap-drop ALL \
    --security-opt no-new-privileges:true "$BUILT_IMAGE" > /dev/null
  docker cp "$conf" "$ngx:/etc/nginx/conf.d/default.conf"
  if [ "$tls" = 1 ]; then
    local cert="$dir/stage/etc/letsencrypt/live/$domain"
    mkdir -p "$cert"
    if ! openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$domain" \
      -keyout "$cert/privkey.pem" -out "$cert/fullchain.pem" > /dev/null 2>&1; then
      echo "FAIL: openssl could not create the test certificate" >&2
      exit 2
    fi
    # openssl writes the key 0600 for the host user; nginx reads it as uid 101,
    # and the tar stream also carries the directory modes into the container.
    chmod -R a+rX "$dir/stage"
    tar -C "$dir/stage" -cf - etc | docker cp - "$ngx:/"
  fi
  docker start "$ngx" > /dev/null
  if [ "$logs_only" = 1 ]; then
    CREATED_CONTAINERS+=("$stub")
    docker create --name "$stub" --network "$stub_net" "$IMAGE" > /dev/null
    docker cp "$stub_conf" "$stub:/etc/nginx/conf.d/default.conf"
    docker start "$stub" > /dev/null
  fi

  # Readiness: bounded loop (60 x 0.5 s), any HTTP status counts (for the docs
  # example: 200, so its stub is up too).
  local i code ready=0 curl_base=(curl -s -k -m 20)
  [ "$tls" = 1 ] && curl_base+=(-H "Host: $domain")
  for ((i = 0; i < 60; i++)); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$ngx" 2> /dev/null)" != "true" ]; then break; fi
    code="$(docker exec "$ngx" "${curl_base[@]}" -o /dev/null -w '%{http_code}' "$scheme://127.0.0.1/api/ready" 2> /dev/null || true)"
    if [[ "$code" =~ ^$ready_want$ ]]; then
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
  if [ "$logs_only" = 1 ]; then
    check_access_log "$ngx" "$tls" "$domain" "$rel"
    cleanup
    return
  fi

  docker exec "$ngx" sh -c 'head -c 10485760 /dev/zero > /tmp/b10m; head -c 13631488 /dev/zero > /tmp/b13m'

  req() { docker exec "$ngx" "${curl_base[@]}" "$@" || true; }
  status() { req -o /dev/null -w '%{http_code}' "$@"; }

  # The bundle the image copied from its build stage is served to the image's
  # user. Checked before any fixture below overwrites a file of it.
  local served spath_want
  for spath_want in "/index.html STUB-SHELL" "/assets/stub-bundle.js STUB-BUNDLE"; do
    served="$(req "$scheme://127.0.0.1${spath_want% *}")"
    if [ "$served" = "${spath_want#* }" ]; then
      pass "GET ${spath_want% *} serves the copied bundle"
    else
      fail "GET ${spath_want% *} does not serve the copied bundle (got: $(printf '%s' "$served" | tr '\n' '|'))"
    fi
  done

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
  # A response larger than the proxy buffers, read slowly, under /api/files/:
  # it arrives complete, and nginx never spools it to a temporary file (the
  # temp directory is empty until the first response is spooled).
  local want got spooled out
  # The reader takes nothing for two seconds, so curl stops reading the socket
  # and nginx holds more of the response than its buffers take.
  slow_read() { # slow_read <url> <file>; prints the status
    docker exec "$ngx" sh -c 'url=$1; out=$2; shift 2; "$@" -o - -w "%{stderr}%{http_code}" "$url" 2> /tmp/code | { sleep 2; cat > "$out"; }; cat /tmp/code' \
      sh "$1" "$2" "${curl_base[@]}" || true
  }
  want="$(docker exec "$stub" sha256sum /usr/share/nginx/html/big.bin | awk '{print $1}')"
  out="$(slow_read "$scheme://127.0.0.1/api/files/big?token=SECRET123" /tmp/got)"
  got="$(docker exec "$ngx" sha256sum /tmp/got 2> /dev/null | awk '{print $1}' || true)"
  if [ "$out" = 200 ] && [ -n "$want" ] && [ "$got" = "$want" ]; then
    pass "large /api/files/ response arrives complete for a slow client"
  else
    fail "large /api/files/ response: status $out, sha256 '$got' (want 200 and '$want')"
  fi
  spooled="$(temp_entries "$ngx")"
  if [ "$spooled" = 0 ]; then pass "large /api/files/ response is not spooled to a temporary file"; else fail "large /api/files/ response left $spooled entries under proxy_temp"; fi
  # Streaming: the first byte arrives long before a slowly sent response ends.
  out="$(req -o /dev/null -w '%{http_code} %{size_download} %{time_starttransfer} %{time_total}' "$scheme://127.0.0.1/api/files/slow?token=SECRET123")"
  if awk '{ exit !($1 == 200 && $2 == 16777216 && $4 >= 1.5 && $3 < $4 / 3) }' <<< "$out"; then
    pass "slowly sent /api/files/ response streams to the client"
  else
    fail "slowly sent /api/files/ response: status, bytes, first byte, total = $out"
  fi
  # An upstream that does not answer.
  code="$(status "$scheme://127.0.0.1/api/files/dead?token=SECRET123")"
  if [ "$code" = 502 ]; then pass "GET /api/files/dead -> 502"; else fail "GET /api/files/dead -> $code (want 502)"; fi

  # The same two requests outside /api/files/: they must reach the error log
  # with their query (the second also with its Referer), or the check of the
  # log below proves nothing.
  slow_read "$scheme://127.0.0.1/api/big?plain=CTRLBIG789" /tmp/got-ctrl > /dev/null
  status -H "Referer: https://opentriologue.ai/api/files/a?ft=CTRLREF789" \
    "$scheme://127.0.0.1/api/dead?plain=CTRLDEAD789" > /dev/null

  local log files_lines
  sleep 0.5
  log="$(docker logs "$ngx" 2>&1 || true)"
  files_lines="$(printf '%s\n' "$log" | grep -c '/api/files/x' || true)"
  if [ "$files_lines" -ge 3 ]; then pass "access log has $files_lines /api/files/x lines"; else fail "access log has $files_lines /api/files/x lines (want >= 3)"; fi
  if printf '%s\n' "$log" | grep -q 'SECRET123'; then
    fail "SECRET123 found in the container log"
    printf '%s\n' "$log" | grep 'SECRET123' | head -n 5 | cut -c 1-260 | sed 's/^/    /'
  else
    pass "no SECRET123 in the container log (stdout and stderr)"
  fi
  if printf '%s\n' "$log" | grep '/api/files/' | grep -q 'token='; then
    fail "token= found in a /api/files/ log line"
  else
    pass "no token= in /api/files/ log lines"
  fi
  if grep -q '"GET /api/files/dead HTTP/[0-9.]*" 502 ' <<< "$log"; then
    pass "access log shows the failed /api/files/ request with its status"
  else
    fail "access log has no 502 line for /api/files/dead"
  fi
  if grep -q '\[warn\].*buffered to a temporary file.*plain=CTRLBIG789' <<< "$log"; then
    pass "the large response under /api/ logs the buffering warning with its query"
  else
    fail "no buffering warning for /api/big; the large-response check would be vacuous"
  fi
  if grep -q '\[error\].*plain=CTRLDEAD789.*referrer: "[^"]*ft=CTRLREF789"' <<< "$log"; then
    pass "the dead upstream under /api/ logs an error with its query and its Referer as sent"
  else
    fail "no error line for /api/dead; the dead-upstream check would be vacuous"
  fi

  # 3. Security headers (the two frontend configs): files nginx
  # serves from disk carry the three headers, a proxied response carries none
  # from nginx (the stub upstream sets none, so any header here is nginx's).
  # / and /some/spa/route end in the .html location through the try_files
  # redirect to /index.html; /probe.txt is the request that location / itself
  # answers.
  if [ "$rel" = "nginx/traefik.conf" ] || [ "$rel" = "client/nginx.conf" ]; then
    docker exec -u 0 "$ngx" sh -c 'mkdir -p /usr/share/nginx/html/assets; echo "x" > /usr/share/nginx/html/assets/probe.js; echo "x" > /usr/share/nginx/html/probe.txt'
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
      docker exec -u 0 "$ngx" sh -c 'echo "SPA-SHELL" > /usr/share/nginx/html/index.html'
      body="$(req "$scheme://127.0.0.1/missing.html")"
      code="$(status "$scheme://127.0.0.1/missing.html")"
      if [ "$code" = 200 ] && [ "$body" = "SPA-SHELL" ]; then pass "GET /missing.html falls back to the SPA shell (200)"; else fail "GET /missing.html answered $code with body '$body' (want 200 and the SPA shell)"; fi
      hdrs="$(req -D - -o /dev/null "$scheme://127.0.0.1/missing.html" | tr -d '\r')"
      for name in "Strict-Transport-Security: max-age=15552000; includeSubDomains" "X-Content-Type-Options: nosniff" "X-Frame-Options: SAMEORIGIN"; do
        if [ "$(printf '%s\n' "$hdrs" | grep -c -i -x -F "$name")" = 1 ]; then pass "GET /missing.html carries '$name' once"; else fail "GET /missing.html does not carry '$name' exactly once"; fi
      done
      # Only /assets/ is cached as immutable; a root file is not.
      docker exec -u 0 "$ngx" sh -c 'echo "x" > /usr/share/nginx/html/favicon.svg'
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

  check_access_log "$ngx" "$tls" "$([ "$tls" = 1 ] && echo "$domain" || echo localhost)" "$rel"

  check_runtime "$ngx" "$scheme"

  cleanup
}

# Files and directories nginx created for spooled proxy responses.
temp_entries() { # temp_entries <container>
  docker exec "$1" sh -c 'find /var/cache/nginx/proxy_temp -mindepth 1 2> /dev/null | wc -l' | tr -d ' '
}

# One line per process of the container: pid, uid (all four ids), effective
# capabilities, capability bounding set, NoNewPrivs, command line. The listing
# shell runs as the image's user too.
processes() {
  docker exec "$1" sh -c 'for d in /proc/[0-9]*; do
    [ -r "$d/status" ] || continue
    awk -v pid="${d#/proc/}" -v cmd="$(tr "\000\n" "  " < "$d/cmdline" 2> /dev/null)" \
      "/^Uid:/ { uid = \$2 \",\" \$3 \",\" \$4 \",\" \$5 }
       /^CapEff:/ { cap = \$2 }
       /^CapBnd:/ { bnd = \$2 }
       /^NoNewPrivs:/ { nnp = \$2 }
       END { if (uid != \"\") print pid, uid, cap, bnd, nnp, cmd }" "$d/status" 2> /dev/null
  done' || true
}
worker_pids() { processes "$1" | grep 'nginx: worker process' | awk '{print $1}' | sort -n | tr '\n' ' '; }

# 4. Unprivileged runtime, reload, stop.
check_runtime() { # check_runtime <container> <scheme>
  local ngx="$1" scheme="$2" procs bad before after i code exit_code
  procs="$(processes "$ngx")"
  bad="$(printf '%s\n' "$procs" | awk '$2 != "101,101,101,101" || $3 !~ /^0+$/ || $4 !~ /^0+$/ || $5 != 1')"
  if grep -q '^1 .*nginx: master process' <<< "$procs" \
    && grep -q 'nginx: worker process' <<< "$procs" && [ -z "$bad" ]; then
    pass "master (pid 1) and workers run as uid 101 without capabilities, no-new-privileges"
  else
    fail "not every process runs unprivileged (pid uid CapEff CapBnd NoNewPrivs cmd): $(printf '%s' "$procs" | tr '\n' '|')"
  fi

  before="$(worker_pids "$ngx")"
  if docker exec "$ngx" nginx -s reload > /dev/null 2>&1; then
    after="$before"
    for ((i = 0; i < 20; i++)); do
      sleep 0.5
      after="$(worker_pids "$ngx")"
      [ -n "$after" ] && [ "$after" != "$before" ] && break
    done
    code="$(status "$scheme://127.0.0.1/api/x")"
    if [ -n "$after" ] && [ "$after" != "$before" ] && [ "$code" = 200 ]; then
      pass "reload replaces the workers and /api/x still answers 200"
    else
      fail "reload: workers before '$before', after '$after', /api/x -> $code"
    fi
  else
    fail "nginx -s reload failed"
  fi

  docker stop -t 10 "$ngx" > /dev/null
  exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$ngx")"
  if [ "$exit_code" = 0 ]; then
    pass "docker stop ends nginx with exit code 0"
  else
    fail "docker stop: exit code $exit_code"
  fi
  if docker logs "$ngx" 2>&1 | grep -E '\[(warn|alert|emerg|crit)\].*(Permission denied|"user" directive)'; then
    fail "nginx logged a permission or user-directive problem"
  else
    pass "no permission or user-directive message in the log"
  fi
}

# The image under test: the final stage of client/Dockerfile, unchanged, behind
# a stub stage named builder. The stub stands in for the npm build and provides
# /app/dist with an index.html and one asset.
{
  printf 'FROM %s AS builder\n' "$IMAGE"
  printf 'RUN mkdir -p /app/dist/assets && echo STUB-SHELL > /app/dist/index.html && echo STUB-BUNDLE > /app/dist/assets/stub-bundle.js\n'
  awk '$1 == "FROM" { stage = "" } { stage = stage $0 "\n" } END { printf "%s", stage }' \
    "$REPO_ROOT/client/Dockerfile"
} > "$WORK/Dockerfile"
# The build context holds the baked default config with mode 0600, as a checkout
# under umask 077 would have it: the image must make it readable by itself.
mkdir "$WORK/context"
cp "$REPO_ROOT/client/nginx.default.conf" "$WORK/context/"
chmod 600 "$WORK/context/nginx.default.conf"
docker build -q -t "$BUILT_IMAGE" -f "$WORK/Dockerfile" "$WORK/context" > /dev/null

echo "image: $IMAGE"
if docker run --rm --name "$RUN_ID-read" --cap-drop ALL --security-opt no-new-privileges:true \
  --entrypoint sh "$BUILT_IMAGE" -c 'test -r /etc/nginx/conf.d/default.conf' > /dev/null 2>&1; then
  pass "the image's default config is readable by its user although the build context file is 0600"
else
  fail "the image's default config is not readable by the image's user"
fi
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
