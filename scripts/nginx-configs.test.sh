#!/usr/bin/env bash
# Structural checks for every nginx config that proxies /api/
# (client/nginx.conf, client/nginx.default.conf, nginx/traefik.conf,
# nginx/dev.conf), and the access-log checks alone for the fifth shipped
# config, the host nginx example of docs/HTTPS-SETUP.md (extracted from its
# heredoc). The checks run in scripts/nginx-config-lint.py, which
# tokenises each file close to how nginx reads it (comments stripped outside
# quotes, quoted strings kept whole, directives split at ; and blocks at
# { and }), so a spelling nginx treats as the same directive cannot dodge a
# check the way it could dodge a line scan: two directives on one line, a
# log_format string spread over lines, ${var} braces, a respaced location
# header, a commented-out directive. Inside the two /api/ blocks only an
# allow-list of directives is accepted (proxying, timeouts, the body limit,
# access_log, absolute_redirect, the nested files location); rewrite,
# error_page and include are refused anywhere in the file, if/return/set/break
# are refused at server level in the server that holds the /api/ blocks, an
# access_log path with a variable is refused, and a "${" word that is not
# ${name} is refused as unparsable. Not modelled (accepted residual): a
# second server block in the same file that takes /api/ traffic. What it asserts, per config:
#   - location ^~ /api/ sets one client_max_body_size, finite and at least
#     the server's upload limit (0 is nginx's "unlimited"), and carries a
#     comment naming where that limit lives (MAX_FILE_SIZE in
#     server/src/routes/upload.ts), so the two stay in step,
#   - both /api/ locations use the ^~ prefix modifier (a regex location such
#     as location ~ \.html$ beats a plain prefix, so /api/files/x.html?ft=
#     would be served as the SPA page and logged with the token); any other
#     /api/ location header fails, and a missing block fails, never skips,
#   - every proxied prefix location carries the ^~ or = modifier at every
#     level of the location tree whose level also holds a regex (~, ~*) or a
#     predicate ($) location: nginx resolves locations one level at a time
#     and tries a regex or predicate before a plain prefix wins, so without
#     ^~ a regex like location ~ \.html$ takes a matching path under the
#     proxy prefix (/socket.io/x.html, /gateway/x.html) and serves it from
#     disk instead of proxying it; nested locations are followed too, so a
#     nested proxy reached only through a plain outer location fails even
#     when the nested block itself is ^~, a nested regex or predicate
#     location fails a plain proxied prefix nested in the same outer block,
#     and a regex or predicate nested directly inside the proxying location
#     fails it whatever modifier that location carries, since no ^~ keeps a
#     taker at its own level away and only moving or removing the taker
#     helps; an exact-match location needs no modifier at the levels above
#     it, because nginx returns NGX_OK up the chain from an exact match, so a
#     nested exact proxy under a plain outer prefix is accepted; the modifier
#     is read spaced or joined (location ~x, ~*x, =x, ^~x), a
#     one-word header starting with $ is a predicate location whose path is
#     the variable name as written, a proxy_pass held only inside an if
#     block of the location counts as proxying, an exact-match location (=)
#     and a named location (@name) are exempt, and a proxying predicate
#     location is never reported as a plain prefix,
#   - no access log line carries a query string: every server block sets an
#     access_log of its own (nginx picks the server, and its log, also for a
#     request it rejects before location matching), and every access_log
#     anywhere in the file names a log_format defined at the top level of the
#     same file (these files are included inside http {}), looked up ignoring
#     case as nginx does and not named main or combined; that format uses
#     exactly the variables of nginx's default "main" format with the request
#     spelled out as "$request_method $path_without_query $server_protocol"
#     and the Referer as $referer_without_query. It is an allow-list because
#     $request_uri, $arg_<name> and $http_referer carry the query and $uri
#     changes with internal redirects; $name and ${name} are both read, each
#     format string on its own as nginx reads it, and any $ the reader cannot
#     consume fails. The two maps behind those variables
#     hold exactly their canonical entries (the first "?" or %3F cuts the
#     value) and nothing else names the variables, ignoring case, in any
#     directive argument or map entry (a second map, set, a named capture),
#   - the files route has its own location ^~ /api/files/,
#   - the files location sets absolute_redirect off, so a redirect built from
#     the request line cannot spell the ?ft= file token out in an absolute URL,
#   - the files location proxies to the same upstream as location ^~ /api/,
#     with a path that matches its location and nothing that rewrites $args,
#   - every proxy_set_header and proxy_*_timeout of location ^~ /api/ also
#     appears in location ^~ /api/files/ (Upgrade and Connection excepted),
#   - the access log is never switched off anywhere in the file, and no
#     access_log path holds a variable,
#   - the files location may also carry error_log, from level crit, and
#     proxy_max_temp_file_size 0; the /api/ block may not.
# Accepted residual: a token written into the path itself (;ft=) is part of the
# path and is logged. Error lines, whose format cannot be set, still carry the
# request line with its query and the Referer as sent: from level crit in the
# files location, at warn and error for every other request, which includes a
# path not spelled /api/files/ (/api/Files/).
# Needs python3 for the structural checks. If nginx is on PATH the test also
# runs nginx -t against a wrapper that includes each file inside http {}; the
# wrapper lives in its own mktemp -d directory, removed by an EXIT trap. The
# compose upstream hostnames and the TLS template's certificate paths only
# exist inside the deployed container, so an nginx -t that fails only for one
# of those is reported as a skip.
#   bash scripts/nginx-configs.test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

CONFIGS=(
  client/nginx.conf
  client/nginx.default.conf
  nginx/traefik.conf
  nginx/dev.conf
)

# The server accepts uploads of exactly this many MB (MAX_FILE_SIZE in
# server/src/routes/upload.ts); the nginx limit must not stay below it.
MIN_UPLOAD_MB=10

fails=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; fails=$((fails + 1)); }
skip() { echo "SKIP: $*"; }

for rel in "${CONFIGS[@]}"; do
  f="$ROOT/$rel"
  if [ ! -f "$f" ]; then
    fail "$rel: not found"
    continue
  fi
  rc=0
  out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$f" "$rel" "$MIN_UPLOAD_MB")" || rc=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  nfail="$(printf '%s\n' "$out" | grep -c '^FAIL:' || true)"
  fails=$((fails + nfail))
  # A non-zero exit with no FAIL line is a crashed or misused linter, never a pass.
  if [ "$rc" -ne 0 ] && [ "$nfail" -eq 0 ]; then
    fail "$rel: nginx-config-lint.py exited $rc without a verdict"
  fi
done

# ── The host nginx example of docs/HTTPS-SETUP.md ──────────────────────────
# The fifth shipped config. Only the access-log checks apply: its upstreams and
# locations differ from the compose configs on purpose. An empty extraction
# has no server block and fails.
DOC_REL="docs/HTTPS-SETUP.md"
doc_dir="$(mktemp -d)"
wrapper_dir=""
trap 'rm -rf "$doc_dir" ${wrapper_dir:+"$wrapper_dir"}' EXIT
awk '/sites-available\/triologue << .EOF.$/ { f = 1; next } /^EOF$/ { f = 0 } f' "$ROOT/$DOC_REL" > "$doc_dir/host-nginx.conf"
rc=0
out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$doc_dir/host-nginx.conf" "$DOC_REL" "$MIN_UPLOAD_MB" --access-log)" || rc=$?
[ -z "$out" ] || printf '%s\n' "$out"
nfail="$(printf '%s\n' "$out" | grep -c '^FAIL:' || true)"
fails=$((fails + nfail))
if [ "$rc" -ne 0 ] && [ "$nfail" -eq 0 ]; then
  fail "$DOC_REL: access-log check exited $rc without a verdict"
fi
# A heredoc the extraction no longer finds is an empty file, never a pass.
: > "$doc_dir/empty.conf"
rc=0
out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$doc_dir/empty.conf" empty "$MIN_UPLOAD_MB" --access-log)" || rc=$?
if [ "$rc" -eq 1 ] && grep -q '^FAIL: empty: no server block' <<< "$out"; then
  pass "access-log check refuses a config with no server block"
else
  fail "access-log check accepted a config with no server block (exit $rc)"
fi

# ── Known bypasses must be refused ─────────────────────────────────────────
# Each fixture is a copy of nginx/traefik.conf that nginx accepts but that
# leaks the token into the access log, loses the body limit for some
# requests or lets a regex or predicate location take a proxied path off its
# proxy (access_log only inside an if or a nested location, an include in
# the files block, a nested location with a smaller body limit, a "${" word
# that hides directives from a naive tokenizer, a rewrite, try_files or
# error_page that moves the request to another location, a proxied prefix
# without ^~ (written spaced, with the modifier joined into the path such as
# location ~x or ~*x, or holding its proxy_pass only inside an if block), a
# nested ^~ proxy reached only through a plain outer location, a plain
# proxied prefix next to a nested regex in the same outer block, a plain
# proxied prefix in a file whose only taker is a predicate location $name, or
# a regex or predicate location nested directly inside the proxying location,
# or a plain proxy nested inside a predicate location).
# The lint must FAIL each one, and only for its own defect: every fixture
# other than the plain_prefix_*, joined_*, if_scoped_proxy_*,
# nested_noregex_under_plain, nested_plain_under_noregex_with_nested_regex,
# predicate_takes_plain_proxy, nested_regex_taker_under_noregex_proxy,
# the files_error_log_*, files_temp_file_size_* and api_temp_file_size ones,
# nested_predicate_taker_under_noregex_proxy and proxy_nested_in_predicate
# ones keeps the ^~ of the base config. The access-log fixtures (a server or
# location without the query-free log, a map that keeps the query, a raw
# Referer, a second or overwritten map variable also under another case or
# through a named capture, a log_format that is shadowed, reserved, nested,
# drops a field, holds a stray $ or splits a variable name over two strings,
# the log switched off, an include) must print exactly one FAIL line, with
# their own message. Four of those are not leaks on their own: nginx refuses
# log_format_nested and log_format_stray_dollar, and neither
# log_format_dropped_variable nor log_format_builtin_name puts a token in the
# log. They pin that the lint does not pass them.
# A refusal counts only when the lint exits 1 and prints a FAIL line (a
# crash is not a refusal), and the fixture set must not be empty. The
# fixtures of the error-log directives, the access-log ones and the six that
# exercise the nested and predicate message branches must also
# print a FAIL line with a substring of that branch's message, so the branch
# that fired is pinned and not just the fact that some FAIL fired.
EXPECTED_REJECT_FIXTURES=53
seen=0

# The distinguishing substring each of those fixtures' FAIL line must hold,
# or 1 when the fixture has no pinned message (exit 1 plus a FAIL is enough).
# The substrings name nginx variables literally.
# shellcheck disable=SC2016
expected_fail_text() {
  case "$1" in
    nested_noregex_under_plain)
      printf 'nested inside location /socket.io/' ;;
    nested_plain_under_noregex_with_nested_regex)
      printf 'inside location ^~ /x/' ;;
    predicate_takes_plain_proxy)
      printf 'predicate location' ;;
    nested_regex_taker_under_noregex_proxy)
      printf 'out of location ^~ /socket.io/' ;;
    nested_predicate_taker_under_noregex_proxy)
      printf 'directly holds nested taker location' ;;
    proxy_nested_in_predicate)
      printf 'which is no plain prefix' ;;
    files_error_log_no_level | files_error_log_second_info | files_error_log_error_level)
      printf 'must name the level' ;;
    files_temp_file_size_nonzero)
      printf 'must be 0' ;;
    api_temp_file_size)
      printf "'proxy_max_temp_file_size 0' inside location ^~ /api/ is not on the allow-list" ;;
    files_access_log_var_path)
      printf 'contains a variable' ;;
    server_without_access_log | redirect_server_without_access_log)
      printf 'server block sets no access_log of its own' ;;
    location_access_log_bare)
      printf 'names no log_format' ;;
    location_access_log_main)
      printf 'names the format "main"' ;;
    path_map_keeps_query)
      printf 'the map for $path_without_query' ;;
    path_map_from_decoded_uri)
      printf 'with the source $request_uri' ;;
    referer_map_keeps_query)
      printf 'the map for $referer_without_query' ;;
    raw_referer_in_format)
      printf 'uses variable(s) $http_referer' ;;
    map_variable_overwritten | set_case_variant | map_entry_named_capture | if_named_capture)
      printf 'outside its map' ;;
    map_defined_twice | map_case_variant_overwrite)
      printf 'found 2 map(s)' ;;
    log_format_case_shadow | log_format_split_variable)
      printf 'uses variable(s) $request,' ;;
    log_format_reserved_name)
      printf 'names the format "Main"' ;;
    log_format_builtin_name)
      printf 'names the format "COMBINED"' ;;
    log_format_nested)
      printf 'is not at http level' ;;
    log_format_stray_dollar)
      printf 'has a $ that is neither' ;;
    log_format_dropped_variable)
      printf 'drops variable(s) $http_x_forwarded_for' ;;
    server_access_log_off)
      printf 'switches the access log off' ;;
    server_include)
      printf 'the included file is not read' ;;
    *) return 1 ;;
  esac
}

# The fixtures whose only defect is the access log: one FAIL line, no more.
sole_reason() {
  case "$1" in
    server_without_access_log | redirect_server_without_access_log | \
      location_access_log_bare | location_access_log_main | path_map_keeps_query | \
      path_map_from_decoded_uri | referer_map_keeps_query | raw_referer_in_format | \
      map_variable_overwritten | map_defined_twice | server_access_log_off | \
      server_include | set_case_variant | map_entry_named_capture | if_named_capture | \
      map_case_variant_overwrite | log_format_case_shadow | log_format_split_variable | \
      log_format_reserved_name | log_format_builtin_name | log_format_nested | log_format_stray_dollar | \
      log_format_dropped_variable) return 0 ;;
    *) return 1 ;;
  esac
}

for fx in "$ROOT"/scripts/fixtures/nginx-lint-reject/*.conf; do
  [ -f "$fx" ] || continue
  seen=$((seen + 1))
  name="$(basename "$fx" .conf)"
  rc=0
  out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$fx" "$name" "$MIN_UPLOAD_MB" 2>&1)" || rc=$?
  if [ "$rc" -ne 1 ] || ! printf '%s\n' "$out" | grep -q '^FAIL:'; then
    fail "fixture $name: the lint did not refuse a config known to leak the token or lose the body limit (exit $rc)"
  elif sole_reason "$name" && [ "$(printf '%s\n' "$out" | grep -c '^FAIL:')" -ne 1 ]; then
    fail "fixture $name: refused for more than its own reason: $(printf '%s\n' "$out" | grep '^FAIL:' | tr '\n' '|')"
  elif want="$(expected_fail_text "$name")"; then
    if printf '%s\n' "$out" | grep -qF -- "$want"; then
      pass "fixture $name: refused with its own message"
    else
      fail "fixture $name: refused, but no FAIL line holds the message substring $want"
    fi
  else
    pass "fixture $name: refused"
  fi
done
if [ "$seen" -ne "$EXPECTED_REJECT_FIXTURES" ]; then
  fail "expected $EXPECTED_REJECT_FIXTURES reject fixtures in scripts/fixtures/nginx-lint-reject, found $seen"
fi

# ── Security headers of the frontend configs (nginx/traefik.conf, client/nginx.conf) ─────
# Every location that serves files from disk must send the three headers with
# their exact value and `always`, computed with nginx's inheritance rule (a
# location with an add_header of its own inherits none from the server level),
# and no proxied location may add one of them (the upstream sets its own).
# Each fixture breaks one part of that and the check must refuse it.
for hdr_cfg in nginx/traefik.conf client/nginx.conf; do
  rc=0
  out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$ROOT/$hdr_cfg" "$hdr_cfg" "$MIN_UPLOAD_MB" --security-headers)" || rc=$?
  [ -z "$out" ] || printf '%s\n' "$out"
  nfail="$(printf '%s\n' "$out" | grep -c '^FAIL:' || true)"
  fails=$((fails + nfail))
  if [ "$rc" -ne 0 ] && [ "$nfail" -eq 0 ]; then
    fail "$hdr_cfg: security-header check exited $rc without a verdict"
  fi
done
EXPECTED_HEADER_FIXTURES=14
seen=0
for fx in "$ROOT"/scripts/fixtures/nginx-headers-reject/*.conf; do
  [ -f "$fx" ] || continue
  seen=$((seen + 1))
  name="$(basename "$fx" .conf)"
  rc=0
  out="$(python3 "$ROOT/scripts/nginx-config-lint.py" "$fx" "$name" "$MIN_UPLOAD_MB" --security-headers 2>&1)" || rc=$?
  if [ "$rc" -eq 1 ] && printf '%s\n' "$out" | grep -q '^FAIL:'; then
    pass "header fixture $name: refused"
  else
    fail "header fixture $name: the check did not refuse a config with missing or duplicated security headers (exit $rc)"
  fi
done
if [ "$seen" -ne "$EXPECTED_HEADER_FIXTURES" ]; then
  fail "expected $EXPECTED_HEADER_FIXTURES header fixtures in scripts/fixtures/nginx-headers-reject, found $seen"
fi

# Valid configs the security-header check must still accept.
for fx in "$ROOT"/scripts/fixtures/nginx-headers-accept/*.conf; do
  [ -f "$fx" ] || { fail "no header accept fixture found"; continue; }
  name="$(basename "$fx" .conf)"
  if python3 "$ROOT/scripts/nginx-config-lint.py" "$fx" "$name" "$MIN_UPLOAD_MB" --security-headers >/dev/null 2>&1; then
    pass "header accept fixture $name: passes"
  else
    fail "header accept fixture $name: the check refused a valid config"
  fi
done

# Valid nginx the lint must still accept: ")" right after a closing quote
# (if ($x = "a")) outside the /api/ blocks, a latin-1 byte in a comment, a
# proxied exact-match and a proxied named location (spaced and with the =
# modifier joined into the path), which need no ^~, a nested plain proxy
# whose ^~ outer prefix keeps the server-level regex away from it, a nested
# exact-match proxy under a plain outer prefix (the exact match returns
# NGX_OK up the chain, so the regex at the levels above is never tried), and
# a proxying predicate location ($name) next to a regex, which is no plain
# prefix.
for fx in "$ROOT"/scripts/fixtures/nginx-lint-accept/*.conf; do
  [ -f "$fx" ] || { fail "no accept fixture found"; continue; }
  name="$(basename "$fx" .conf)"
  if python3 "$ROOT/scripts/nginx-config-lint.py" "$fx" "$name" "$MIN_UPLOAD_MB" >/dev/null 2>&1; then
    pass "accept fixture $name: passes"
  else
    fail "accept fixture $name: the lint refused valid nginx"
  fi
done

# ── nginx -t against a wrapper, when nginx is on PATH ──────────────────────
if command -v nginx >/dev/null 2>&1; then
  wrapper_dir="$(mktemp -d)"
  for rel in "${CONFIGS[@]}"; do
    printf 'events {}\nhttp {\n    include %s;\n}\n' "$ROOT/$rel" > "$wrapper_dir/nginx-t-wrapper.conf"
    if out="$(nginx -t -c "$wrapper_dir/nginx-t-wrapper.conf" 2>&1)"; then
      pass "$rel: nginx -t accepts it inside http {}"
    elif printf '%s' "$out" | grep -Eq 'host not found in upstream|cannot load certificate'; then
      skip "$rel: nginx -t only failed on the compose upstream or the certificate paths, which exist only in the deployed container"
    else
      fail "$rel: nginx -t rejected the file: $out"
    fi
  done
else
  skip "nginx not on PATH: the nginx -t check did not run, the checks above are structural"
fi

echo "nginx-configs: checked failed=$fails"
if [ "$fails" -gt 0 ]; then
  exit 1
fi
