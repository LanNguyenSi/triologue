#!/usr/bin/env bash
# Test driver for scripts/restore.sh. Uses a fake `docker` on PATH that records
# every call (with the cwd it was called from), captures what psql was given on
# stdin, and prints back the commit marker the stream SELECTs after COMMIT;,
# so no real postgres or container is needed. Run directly or via CI:
#   bash scripts/restore.test.sh
#
# What it proves about the sequence (docs/deployment.md, section Restore):
# the api is stopped before anything touches the database, the dump is loaded
# by a single psql call (no -1) whose stdin starts with BEGIN; + the DROP
# SCHEMA / CREATE SCHEMA pair and ends with COMMIT; + the SQL marker SELECT
# and no backslash command, the run counts as committed only when psql's
# output contains the marker (marker before exit code: a marker plus a
# non-zero psql is a committed run with a post-commit error; a marker that is
# not this run's full token, a foreign one or the own with one digit changed,
# counts for nothing), a dump without pg_dump's exact completion line, with
# that phrase only inside COPY data, with other content after the last
# completion line than comments, blank lines and the matching \unrestrict, or
# with an unpaired \restrict key is refused before anything happens, the
# COMPOSE override and the repository root are honored, the psql output file
# is removed, and the api is started again on every path, including a failing
# dump, a run whose input ended before COMMIT, an interrupted run, and a
# HUP/INT/TERM that arrives while the final start of the api is running.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SUT="$SCRIPT_DIR/restore.sh"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

WORKDIR="$(mktemp -d)"
FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"
trap 'rm -rf "$WORKDIR"' EXIT

export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
export FAKE_DOCKER_PWD="$WORKDIR/docker.pwd"
export FAKE_PSQL_IN="$WORKDIR/psql-stdin.sql"
export FAKE_START_DONE="$WORKDIR/start.done"
export FAKE_HANG_DONE="$WORKDIR/hang.done"
PATH="$FAKE_BIN:$PATH"
export PATH

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Fake docker: records the calls, saves psql's stdin, and fails on demand
# (FAKE_MODE for psql, FAKE_STOP_MODE / FAKE_START_MODE for the api service).
# ok mode behaves like a psql that read the whole stream: it prints ordinary
# output and, like psql executing the stream's last SELECT, prints the
# RESTORE_COMMITTED_* marker the stream carries after COMMIT;.
# nomarker behaves like a psql whose input ended before COMMIT;: normal exit,
# no marker. marker_then_fail behaves like a psql that committed (the marker
# SELECT ran) and then exited non-zero on a post-commit error. foreign_exit0,
# foreign_exit3 and digit_changed print a marker that is not this run's
# (another RESTORE_COMMITTED_ token, or the run's own with one digit
# changed). markerslow prints the marker and then keeps running. A start of
# the api in slow mode takes a second and records that it finished.
cat > "$FAKE_BIN/docker" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_DOCKER_LOG"
echo "$PWD" >> "$FAKE_DOCKER_PWD"
sub=""
for a in "$@"; do case "$a" in exec|stop|start|run) sub=$a; break;; esac; done
print_marker() {
  awk -F\' '$1 == "SELECT " && $3 == " AS restore_marker;" {print $2}' "$FAKE_PSQL_IN"
}
# The key check (`compose exec -T api node - check <tokens>`, or the one-off
# `compose run ... --entrypoint node api - check <tokens>` when the api does not
# answer) runs the real derivation script, which is its stdin, with local node
# and the test keys as the environment of the api container (FAKE_ENCRYPTION_KEY,
# FAKE_INTEGRATION_KEY), so the rule under test is not reimplemented here.
# FAKE_API_UP=0: the exec fails like a stopped container does. FAKE_KEY_MODE:
# ok, garbage (exit 0 with an unexpected answer), fail (exit 1), verdictfail (the
# right answer, then exit 1), hang (does not answer: it ends after 4 s on its
# own, which it records in FAKE_HANG_DONE, so only a time limit that stops it
# earlier leaves that file absent), stuck (the same for 12 s, and it ignores
# TERM, so only the KILL after the limit ends it). FAKE_RUN_MODE does the same for the one-off
# container.
case "$*" in
  *" - check "*)
    mode="${FAKE_KEY_MODE:-ok}"
    if [ "$sub" = exec ] && [ "${FAKE_API_UP:-1}" = 0 ]; then
      echo "service \"api\" is not running" >&2; exit 1
    fi
    if [ "$sub" = run ]; then mode="${FAKE_RUN_MODE:-ok}"; fi
    case "$mode" in
      garbage) cat > /dev/null; echo "Container api-run-1 Created"; echo "ENCRYPTION_KEY match (a log line, not an answer)"; echo "hello"; exit 0 ;;
      fail) cat > /dev/null; echo "key-fingerprint: failed" >&2; exit 1 ;;
      hang) trap 'exit 1' TERM; sleep 4 >/dev/null 2>&1 & wait "$!"; : > "$FAKE_HANG_DONE"; exit 1 ;;
      stuck) trap '' TERM; sleep 12 >/dev/null 2>&1 & wait "$!"; : > "$FAKE_HANG_DONE"; exit 1 ;;
      verdictfail)
        while [ "$1" != - ]; do shift; done
        ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@"
        exit 1 ;;
    esac
    while [ "$1" != - ]; do shift; done
    ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" exec node "$@" ;;
esac
if [ "$1" = compose ] && [ "$sub" = exec ]; then
  cat > "$FAKE_PSQL_IN"
  case "${FAKE_MODE:-ok}" in
    ok) printf '%s\n' BEGIN DROP SCHEMA CREATE SCHEMA 'INSERT 0 1' COMMIT
      print_marker ;;
    nomarker) printf '%s\n' BEGIN 'INSERT 0 1' ;;
    marker_then_fail) printf '%s\n' BEGIN 'INSERT 0 1' COMMIT
      print_marker
      echo "stub psql: error: backslash commands are restricted" >&2
      exit 3 ;;
    fail) echo "stub psql: ERROR: cannot drop constraint t_pkey because other objects depend on it" >&2
      exit 3 ;;
    slow) sleep 3 ;;
    markerslow) printf '%s\n' BEGIN 'INSERT 0 1' COMMIT
      print_marker
      sleep 3 ;;
    foreign_exit0) printf '%s\n' BEGIN 'INSERT 0 1' COMMIT ' RESTORE_COMMITTED_1_2' ;;
    foreign_exit3) printf '%s\n' BEGIN 'INSERT 0 1' COMMIT ' RESTORE_COMMITTED_1_2'
      echo "stub psql: error after a foreign marker" >&2
      exit 3 ;;
    digit_changed) printf '%s\n' BEGIN 'INSERT 0 1' COMMIT
      m="$(print_marker)"; last="${m: -1}"
      printf '%s\n' "${m%?}$(( (last + 1) % 10 ))" ;;
  esac
elif [ "$1" = compose ] && [ "$sub" = stop ]; then
  # Like docker compose, report progress on stderr and fail when that write
  # fails (a closed stderr).
  echo " Container stopped (stub)" >&2 || exit 255
  if [ "${FAKE_STOP_MODE:-ok}" != ok ]; then
    echo "stub docker: cannot stop container" >&2
    exit 1
  fi
elif [ "$1" = compose ] && [ "$sub" = start ]; then
  echo " Container started (stub)" >&2 || exit 255
  case "${FAKE_START_MODE:-ok}" in
    ok) ;;
    # Like the docker CLI (Go's signal.Notify), the stub turns SIGINT and SIGTERM
    # back on even when its parent ignores them.
    slow) perl -e '$SIG{INT} = $SIG{TERM} = "DEFAULT"; sleep 1' || exit $?
      echo done >> "$FAKE_START_DONE" ;;
    slowfail) sleep 1
      echo "stub docker: cannot start container" >&2
      exit 1 ;;
    *) echo "stub docker: cannot start container" >&2
      exit 1 ;;
  esac
fi
STUB
chmod +x "$FAKE_BIN/docker"

dump_body() { # $1 = marker
  printf -- '-- PostgreSQL database dump\n'
  printf -- 'INSERT INTO t VALUES (%s);\n' "$1"
  printf -- '-- PostgreSQL database dump complete\n'
}

# Like pg_dump 15.19: the dump opens with "\restrict <key>" and closes with
# the matching "\unrestrict <key>" as its very last line, after the
# completion line. $3 = cut drops the final \unrestrict line.
dump_body_restrict() { # $1 = marker, $2 = restrict key, $3 = keep|cut
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict %s\n' "$2"
  printf -- 'INSERT INTO t VALUES (%s);\n' "$1"
  printf -- '-- PostgreSQL database dump complete\n'
  if [ "${3:-keep}" = keep ]; then
    printf -- '\\unrestrict %s\n' "$2"
  fi
}

new_case() {
  BACKUP_DIR="$WORKDIR/case-$1"
  export BACKUP_DIR
  mkdir -p "$BACKUP_DIR"
  : > "$FAKE_DOCKER_LOG"
  : > "$FAKE_DOCKER_PWD"
  : > "$FAKE_PSQL_IN"
  : > "$FAKE_START_DONE"
  unset FAKE_MODE FAKE_STOP_MODE FAKE_START_MODE API_SERVICE PG_SERVICE PG_USER PG_DB || true
  unset FILE COMPOSE || true
  unset FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY FAKE_API_UP FAKE_KEY_MODE FAKE_RUN_MODE KEY_FINGERPRINT_TIMEOUT || true
  rm -f "$FAKE_HANG_DONE"
}
answer() { # $1 = reply to the prompt, rest of env as set by the caller
  printf '%s\n' "$1" | bash "$SUT" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt"
}
calls() { cat "$FAKE_DOCKER_LOG"; }
expect_log() { # $1 = expected recorded calls, one per line
  if [ "$(cat "$FAKE_DOCKER_LOG")" = "$1" ]; then pass "docker calls: $(echo "$1" | tr '\n' ' | ')"; else
    fail "docker calls: expected [$1], got [$(tr '\n' '|' < "$FAKE_DOCKER_LOG")]"
  fi
}

EXPECTED_OK_LOG='compose stop api
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U triologue_user -d triologue
compose start api'

# 1. Confirmed run: api stopped first, one psql call without -1, api started
# last, the newest dump is the one loaded, and the stream sent to psql starts
# with BEGIN; + the DROP/CREATE pair and ends with COMMIT; + the SQL marker
# SELECT (a backslash command would be rejected by a \restrict dump after
# the commit had already happened). The marker must come back in psql's
# output, which the script shows to the operator on the way.
new_case success
dump_body OLD > "$BACKUP_DIR/20200101_000000.sql"
dump_body NEW > "$BACKUP_DIR/20200102_000000.sql"
touch -t 202001010000 "$BACKUP_DIR/20200101_000000.sql"
touch -t 202001020000 "$BACKUP_DIR/20200102_000000.sql"
if answer y; then pass "confirmed run exits 0"; else fail "confirmed run exits 0"; cat "$WORKDIR/err.txt"; fi
expect_log "$EXPECTED_OK_LOG"
if [ "$(grep -c psql "$FAKE_DOCKER_LOG")" = 1 ]; then pass "exactly one psql call"; else fail "exactly one psql call"; fi
if grep -E '(^| )-1( |$)' "$FAKE_DOCKER_LOG" > /dev/null; then
  fail "psql is called without -1 (a -1 would commit at end of input): $(calls)"
else
  pass "psql is called without -1 (a -1 would commit at end of input)"
fi
if head -3 "$FAKE_PSQL_IN" | tr '\n' '|' | grep -q '^BEGIN;|DROP SCHEMA public CASCADE;|CREATE SCHEMA public;|'; then
  pass "the stream starts with BEGIN; then DROP SCHEMA public CASCADE and CREATE SCHEMA public"
else
  fail "the stream starts with BEGIN; then DROP SCHEMA public CASCADE and CREATE SCHEMA public: $(head -3 "$FAKE_PSQL_IN" | tr '\n' '|')"
fi
if tail -2 "$FAKE_PSQL_IN" | head -1 | grep -qx 'COMMIT;'; then pass "the stream sends COMMIT; near its end"; else fail "the stream sends COMMIT; near its end: $(tail -2 "$FAKE_PSQL_IN")"; fi
if tail -1 "$FAKE_PSQL_IN" | grep -q "^SELECT 'RESTORE_COMMITTED_[0-9_]*' AS restore_marker;$"; then
  pass "the stream ends with COMMIT; followed by the SQL commit-marker SELECT"
else
  fail "the stream ends with COMMIT; followed by the SQL commit-marker SELECT: $(tail -1 "$FAKE_PSQL_IN")"
fi
if grep -q '\\echo' "$FAKE_PSQL_IN"; then
  fail "the stream carries no backslash command: a \\restrict dump runs psql in restricted mode, which rejects \\echo after the COMMIT;"
else
  pass "the stream carries no backslash command (a \\restrict dump runs psql in restricted mode)"
fi
if grep -q 'INSERT INTO t VALUES (NEW);' "$FAKE_PSQL_IN"; then pass "the newest dump is the one fed to psql"; else fail "the newest dump is the one fed to psql"; fi
if grep -q 'INSERT INTO t VALUES (OLD);' "$FAKE_PSQL_IN"; then fail "the older dump is not fed to psql"; else pass "the older dump is not fed to psql"; fi
if [ "$(grep -c 'INSERT INTO t VALUES (NEW);' "$FAKE_PSQL_IN")" = 1 ]; then pass "the dump is fed exactly once"; else fail "the dump is fed exactly once"; fi
if grep -q 'RESTORE_COMMITTED_' "$WORKDIR/out.txt" && grep -q '^COMMIT$' "$WORKDIR/out.txt"; then
  pass "psql's output (marker included) stays visible to the operator"
else
  fail "psql's output (marker included) stays visible to the operator: $(cat "$WORKDIR/out.txt")"
fi
if [ "$(grep -c 'RESTORE_COMMITTED_' "$FAKE_PSQL_IN")" = 1 ]; then pass "the stream carries the marker exactly once"; else fail "the stream carries the marker exactly once"; fi
if grep -q '✅ Restored from' "$WORKDIR/out.txt" && grep -q '✅ Service api started' "$WORKDIR/out.txt"; then
  pass "success reports the restore and the restarted api"
else
  fail "success reports the restore and the restarted api"
fi

# 2. The prompt: only "y" restores. "n" and a bare Enter do nothing at all.
for reply in n '' N yes Y; do
  new_case "prompt-${reply:-empty}"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  if answer "$reply"; then pass "reply '$reply' exits 0"; else fail "reply '$reply' exits 0"; fi
  if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "reply '$reply' calls no docker"; else fail "reply '$reply' calls no docker: $(calls)"; fi
  if grep -q 'Cancelled.' "$WORKDIR/out.txt"; then pass "reply '$reply' says Cancelled."; else fail "reply '$reply' says Cancelled."; fi
done

# 3. The prompt text says the database is replaced. bash prints a `read -p`
# prompt only for terminal input, so the script echoes the sentence itself.
new_case prompt-text
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
answer n
if grep -qi 'replaced' "$WORKDIR/out.txt"; then pass "the prompt says the database is replaced"; else fail "the prompt says the database is replaced: $(cat "$WORKDIR/out.txt")"; fi

# 4. No backup at all: exit 1 with the message `make restore` printed.
new_case no-backup
if answer y; then fail "no backup exits non-zero"; else pass "no backup exits non-zero"; fi
if grep -q '❌ No backups found' "$WORKDIR/out.txt"; then pass "no backup prints the existing message"; else fail "no backup prints the existing message: $(cat "$WORKDIR/out.txt" "$WORKDIR/err.txt")"; fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "no backup calls no docker"; else fail "no backup calls no docker: $(calls)"; fi

# 5. A failing dump: the api is stopped and started again around the single
# psql call, the run fails and says the database is unchanged.
new_case failing-dump
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_MODE=fail
export FAKE_MODE
if answer y; then fail "failing dump exits non-zero"; else pass "failing dump exits non-zero"; fi
expect_log "$EXPECTED_OK_LOG"
if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "a failing dump still starts the api again"; else fail "a failing dump still starts the api again"; fi
if grep -q 'cannot drop constraint' "$WORKDIR/err.txt"; then pass "the psql error reaches the operator"; else fail "the psql error reaches the operator"; fi
if grep -q 'rolled back' "$WORKDIR/err.txt" && grep -q 'database is unchanged' "$WORKDIR/err.txt"; then
  pass "a failing dump says the transaction rolled back"
else
  fail "a failing dump says the transaction rolled back: $(cat "$WORKDIR/err.txt")"
fi
if grep -q '✅ Restored from' "$WORKDIR/out.txt"; then fail "a failing dump does not claim success"; else pass "a failing dump does not claim success"; fi

# 6. A stop that fails: nothing is restored, the start is still attempted, and
# the failure is reported.
new_case stop-fails
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_STOP_MODE=fail
export FAKE_STOP_MODE
if answer y; then fail "failing stop exits non-zero"; else pass "failing stop exits non-zero"; fi
expect_log 'compose stop api
compose start api'
if grep -q 'the database was not restored' "$WORKDIR/err.txt"; then pass "a failing stop says the database was not restored"; else fail "a failing stop says the database was not restored"; fi
unset FAKE_STOP_MODE

# 7. A start that fails after a good restore: still a failed run.
new_case start-fails
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_START_MODE=fail
export FAKE_START_MODE
if answer y; then fail "a failing start after a good restore exits non-zero"; else pass "a failing start after a good restore exits non-zero"; fi
expect_log "$EXPECTED_OK_LOG"
if grep -q 'Could not start' "$WORKDIR/err.txt"; then pass "a failing start is reported"; else fail "a failing start is reported"; fi
unset FAKE_START_MODE

# 8. An explicit file: positional argument and FILE= both win over the newest
# dump, the argument wins over FILE, and a missing file fails before docker.
new_case explicit-arg
dump_body CHOSEN > "$BACKUP_DIR/20200101_000000.sql"
dump_body NEWEST > "$BACKUP_DIR/20200102_000000.sql"
touch -t 202001010000 "$BACKUP_DIR/20200101_000000.sql"
touch -t 202001020000 "$BACKUP_DIR/20200102_000000.sql"
if printf 'y\n' | bash "$SUT" "$BACKUP_DIR/20200101_000000.sql" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt"; then
  pass "positional file run exits 0"
else
  fail "positional file run exits 0"; cat "$WORKDIR/err.txt"
fi
if grep -q 'INSERT INTO t VALUES (CHOSEN);' "$FAKE_PSQL_IN" && ! grep -q 'INSERT INTO t VALUES (NEWEST);' "$FAKE_PSQL_IN"; then
  pass "the positional file is restored, not the newest dump"
else
  fail "the positional file is restored, not the newest dump"
fi
new_case explicit-env
dump_body CHOSEN > "$BACKUP_DIR/20200101_000000.sql"
dump_body NEWEST > "$BACKUP_DIR/20200102_000000.sql"
touch -t 202001010000 "$BACKUP_DIR/20200101_000000.sql"
touch -t 202001020000 "$BACKUP_DIR/20200102_000000.sql"
export FILE="$BACKUP_DIR/20200101_000000.sql"
if answer y; then pass "FILE= run exits 0"; else fail "FILE= run exits 0"; fi
unset FILE
if grep -q 'INSERT INTO t VALUES (CHOSEN);' "$FAKE_PSQL_IN" && ! grep -q 'INSERT INTO t VALUES (NEWEST);' "$FAKE_PSQL_IN"; then
  pass "FILE= is restored, not the newest dump"
else
  fail "FILE= is restored, not the newest dump"
fi
new_case arg-wins-over-file
dump_body CHOSEN > "$BACKUP_DIR/20200101_000000.sql"
dump_body OTHER > "$BACKUP_DIR/20200103_000000.sql"
touch -t 202001010000 "$BACKUP_DIR/20200101_000000.sql"
touch -t 202001030000 "$BACKUP_DIR/20200103_000000.sql"
export FILE="$BACKUP_DIR/20200103_000000.sql"
if printf 'y\n' | bash "$SUT" "$BACKUP_DIR/20200101_000000.sql" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt"; then
  :
else
  fail "argument plus FILE exits 0"
fi
unset FILE
if grep -q 'INSERT INTO t VALUES (CHOSEN);' "$FAKE_PSQL_IN" && ! grep -q 'INSERT INTO t VALUES (OTHER);' "$FAKE_PSQL_IN"; then
  pass "the positional argument wins over FILE"
else
  fail "the positional argument wins over FILE"
fi
new_case missing-file
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
if printf 'y\n' | bash "$SUT" "$BACKUP_DIR/nope.sql" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt"; then
  fail "a missing dump file exits non-zero"
else
  pass "a missing dump file exits non-zero"
fi
if grep -q 'No such dump file' "$WORKDIR/err.txt" && [ ! -s "$FAKE_DOCKER_LOG" ]; then
  pass "a missing dump file fails before docker"
else
  fail "a missing dump file fails before docker"
fi

# 9. Settings overrides: PG_SERVICE, PG_USER, PG_DB, API_SERVICE.
new_case overrides
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
PG_SERVICE=pgs PG_USER=u1 PG_DB=d1 API_SERVICE=web answer y || fail "override run exits 0"
expect_log 'compose stop web
compose exec -T pgs psql -v ON_ERROR_STOP=1 -U u1 -d d1
compose start web'

# 10. A dump without pg_dump's completion marker is truncated: it is refused
# before the prompt and before the api is stopped, with no docker call at all.
new_case truncated-dump
printf -- '-- PostgreSQL database dump\nINSERT INTO t VALUES (NEW);\n' > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "a dump without the completion marker exits non-zero"; else pass "a dump without the completion marker exits non-zero"; fi
if grep -q 'PostgreSQL database dump complete' "$WORKDIR/err.txt"; then
  pass "a truncated dump names the missing completion marker"
else
  fail "a truncated dump names the missing completion marker: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "a truncated dump calls no docker"; else fail "a truncated dump calls no docker: $(calls)"; fi
if grep -q 'Restoring from' "$WORKDIR/out.txt"; then fail "a truncated dump is refused before the prompt"; else pass "a truncated dump is refused before the prompt"; fi

# 10b. The completion phrase inside COPY data is not a completion line: a
# dump cut at a statement boundary whose copied rows contain the phrase (a
# chat message quoting it) is refused, with no docker call at all.
new_case phrase-inside-copy-data
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- 'COPY public.messages (id, body) FROM stdin;\n'
  printf -- 'msg-1\thello -- PostgreSQL database dump complete\n'
  printf -- '\\.\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "a dump with the phrase only inside COPY data exits non-zero"; else pass "a dump with the phrase only inside COPY data exits non-zero"; fi
if grep -q 'PostgreSQL database dump complete' "$WORKDIR/err.txt"; then
  pass "a dump with the phrase only inside COPY data names the missing completion line"
else
  fail "a dump with the phrase only inside COPY data names the missing completion line: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "a dump with the phrase only inside COPY data calls no docker"; else fail "a dump with the phrase only inside COPY data calls no docker: $(calls)"; fi
if grep -q 'Restoring from' "$WORKDIR/out.txt"; then fail "a dump with the phrase only inside COPY data is refused before the prompt"; else pass "a dump with the phrase only inside COPY data is refused before the prompt"; fi

# 10c. pg_dump 15.19 closes with "\unrestrict <key>" as its very last line:
# a dump that opens with "\restrict K" but has no "\unrestrict K" after the
# completion line was cut before its end and would leave psql in restricted
# mode: refuse it before the prompt, no docker call.
new_case restrict-without-unrestrict
dump_body_restrict NEW K3f9a1 cut > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "a dump with \\restrict but no \\unrestrict exits non-zero"; else pass "a dump with \\restrict but no \\unrestrict exits non-zero"; fi
if grep -q 'unrestrict K3f9a1' "$WORKDIR/err.txt"; then
  pass "the refusal of an unpaired \\restrict names the missing \\unrestrict line"
else
  fail "the refusal of an unpaired \\restrict names the missing \\unrestrict line: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "a dump with \\restrict but no \\unrestrict calls no docker"; else fail "a dump with \\restrict but no \\unrestrict calls no docker: $(calls)"; fi
if grep -q 'Restoring from' "$WORKDIR/out.txt"; then fail "a dump with \\restrict but no \\unrestrict is refused before the prompt"; else pass "a dump with \\restrict but no \\unrestrict is refused before the prompt"; fi

# 10d. The \unrestrict line must carry the same key as the \restrict line:
# any other \unrestrict does not pair.
new_case restrict-wrong-unrestrict-key
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict KEYAAA\n'
  printf -- 'INSERT INTO t VALUES (NEW);\n'
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- '\\unrestrict KEYBBB\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "a dump whose \\unrestrict key differs exits non-zero"; else pass "a dump whose \\unrestrict key differs exits non-zero"; fi
if grep -q 'unrestrict KEYAAA' "$WORKDIR/err.txt"; then
  pass "the refusal names the \\unrestrict line matching the \\restrict key"
else
  fail "the refusal names the \\unrestrict line matching the \\restrict key: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "a dump whose \\unrestrict key differs calls no docker"; else fail "a dump whose \\unrestrict key differs calls no docker: $(calls)"; fi

# 10e. A dump with "\restrict K", the completion line and the matching
# "\unrestrict K" after it is complete: it is restored.
new_case restrict-pair-passes
dump_body_restrict NEW K3f9a1 keep > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then pass "a dump with the \\restrict/\\unrestrict pair exits 0"; else fail "a dump with the \\restrict/\\unrestrict pair exits 0"; cat "$WORKDIR/err.txt"; fi
expect_log "$EXPECTED_OK_LOG"
if grep -q 'INSERT INTO t VALUES (NEW);' "$FAKE_PSQL_IN"; then pass "the paired dump is the one fed to psql"; else fail "the paired dump is the one fed to psql"; fi

# 10f. An older dump without any \restrict line: the pairing check does not
# apply to it, the exact completion line is enough.
new_case no-restrict-line-passes
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then pass "a dump without \\restrict but with the exact completion line exits 0"; else fail "a dump without \\restrict but with the exact completion line exits 0"; cat "$WORKDIR/err.txt"; fi
expect_log "$EXPECTED_OK_LOG"

# 10g. The completion line is anchored at the end of the file: an exact
# phrase line that is dumped data (a COPY row, no \restrict in this older
# dump) followed by more statements is refused, no docker call.
new_case phrase-then-statements
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- 'COPY public.messages (body) FROM stdin;\n'
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- '\\.\n'
  printf -- 'INSERT INTO t VALUES (NEW);\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "an exact phrase line followed by statements exits non-zero"; else pass "an exact phrase line followed by statements exits non-zero"; fi
if grep -q 'after its last pg_dump completion line' "$WORKDIR/err.txt"; then
  pass "the refusal says what may follow the completion line"
else
  fail "the refusal says what may follow the completion line: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "an exact phrase line followed by statements calls no docker"; else fail "an exact phrase line followed by statements calls no docker: $(calls)"; fi
if grep -q 'Restoring from' "$WORKDIR/out.txt"; then fail "an exact phrase line followed by statements is refused before the prompt"; else pass "an exact phrase line followed by statements is refused before the prompt"; fi

# 10h. Same with a \restrict dump: statements between the phrase line and the
# \unrestrict line are not allowed either.
new_case restrict-phrase-then-statements
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict K3f9a1\n'
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- 'INSERT INTO t VALUES (NEW);\n'
  printf -- '\\unrestrict K3f9a1\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "statements between the phrase and the \\unrestrict line exit non-zero"; else pass "statements between the phrase and the \\unrestrict line exit non-zero"; fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "statements between the phrase and the \\unrestrict line call no docker"; else fail "statements between the phrase and the \\unrestrict line call no docker: $(calls)"; fi

# 10i. The \unrestrict line counts only after the completion line: one before
# it (and none after) does not pair with the \restrict line.
new_case unrestrict-before-completion
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict K3f9a1\n'
  printf -- 'INSERT INTO t VALUES (NEW);\n'
  printf -- '\\unrestrict K3f9a1\n'
  printf -- '-- PostgreSQL database dump complete\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then fail "an \\unrestrict line before the completion line exits non-zero"; else pass "an \\unrestrict line before the completion line exits non-zero"; fi
if grep -q 'unrestrict K3f9a1' "$WORKDIR/err.txt"; then
  pass "an \\unrestrict line before the completion line is reported as the missing pair"
else
  fail "an \\unrestrict line before the completion line is reported as the missing pair: $(cat "$WORKDIR/err.txt")"
fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "an \\unrestrict line before the completion line calls no docker"; else fail "an \\unrestrict line before the completion line calls no docker: $(calls)"; fi

# 10j. The LAST exact completion line anchors the check: an earlier exact
# phrase line inside COPY data, then the real end with blank lines, comment
# lines and the matching \unrestrict line after it, is a complete dump.
new_case last-completion-line-anchors
{
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict K3f9a1\n'
  printf -- 'COPY public.messages (body) FROM stdin;\n'
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- 'second row\n'
  printf -- '\\.\n'
  printf -- 'INSERT INTO t VALUES (NEW);\n'
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- '\n'
  printf -- '-- trailing comment\n'
  printf -- '\\unrestrict K3f9a1\n'
  printf -- '\n'
} > "$BACKUP_DIR/20200101_000000.sql"
if answer y; then pass "the last completion line anchors a dump with blank and comment lines after it"; else fail "the last completion line anchors a dump with blank and comment lines after it"; cat "$WORKDIR/err.txt"; fi
expect_log "$EXPECTED_OK_LOG"

# 11. psql exits 0 but its output has no commit marker: the input ended before
# COMMIT; (Ctrl-C on the client, a hangup, a dump cut inside a COPY), so
# nothing committed. The exit code alone must not be trusted.
new_case no-commit-marker
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_MODE=nomarker
export FAKE_MODE
if answer y; then fail "a stream ending before COMMIT exits non-zero"; else pass "a stream ending before COMMIT exits non-zero"; fi
unset FAKE_MODE
if grep -qi 'not committed' "$WORKDIR/err.txt" && grep -q 'database is unchanged' "$WORKDIR/err.txt"; then
  pass "a missing commit marker says the restore did not commit"
else
  fail "a missing commit marker says the restore did not commit: $(cat "$WORKDIR/err.txt")"
fi
if grep -q '✅ Restored from' "$WORKDIR/out.txt"; then fail "a missing commit marker does not claim success"; else pass "a missing commit marker does not claim success"; fi
if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "a not-committed run still starts the api again"; else fail "a not-committed run still starts the api again: $(calls)"; fi

# 11b. psql printed the marker (the COMMIT; ran) and then exited non-zero:
# the run committed. It exits non-zero and says so, never "rolled back" or
# "unchanged", reports no plain success, and starts the api again.
new_case marker-then-fail
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_MODE=marker_then_fail
export FAKE_MODE
if answer y; then fail "a committed run whose psql then fails exits non-zero"; else pass "a committed run whose psql then fails exits non-zero"; fi
unset FAKE_MODE
if grep -qi 'committed' "$WORKDIR/err.txt" && grep -q 'after COMMIT;' "$WORKDIR/err.txt"; then
  pass "a committed run whose psql then fails says it committed, with a post-commit error"
else
  fail "a committed run whose psql then fails says it committed: $(cat "$WORKDIR/err.txt")"
fi
if grep -qi 'rolled back\|unchanged\|not committed' "$WORKDIR/err.txt" "$WORKDIR/out.txt"; then
  fail "a committed run whose psql then fails never says rolled back or unchanged: $(cat "$WORKDIR/err.txt")"
else
  pass "a committed run whose psql then fails never says rolled back or unchanged"
fi
if grep -q '✅ Restored from' "$WORKDIR/out.txt"; then fail "a post-commit psql error is not reported as a plain success"; else pass "a post-commit psql error is not reported as a plain success"; fi
if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "a committed run whose psql then fails still starts the api"; else fail "a committed run whose psql then fails still starts the api: $(calls)"; fi

# 11c. Only this run's full marker token counts. A foreign RESTORE_COMMITTED_
# token (psql exiting 0 or non-zero) and the run's own token with one digit
# changed are not a commit: not committed, no success, api started again.
for mode in foreign_exit0 foreign_exit3 digit_changed; do
  new_case "marker-$mode"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_MODE=$mode
  export FAKE_MODE
  if answer y; then fail "$mode: exits non-zero"; else pass "$mode: exits non-zero"; fi
  unset FAKE_MODE
  if grep -qi 'not committed' "$WORKDIR/err.txt" && grep -q 'database is unchanged' "$WORKDIR/err.txt"; then
    pass "$mode: is reported as not committed"
  else
    fail "$mode: is reported as not committed: $(cat "$WORKDIR/err.txt")"
  fi
  if grep -q '✅ Restored from' "$WORKDIR/out.txt"; then fail "$mode: does not claim success"; else pass "$mode: does not claim success"; fi
  if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "$mode: still starts the api again"; else fail "$mode: still starts the api again: $(calls)"; fi
done

# 11d. The file psql's output is written to is removed on every path.
for mode in ok fail nomarker marker_then_fail; do
  new_case "tmpfile-$mode"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  mkdir "$WORKDIR/tmp-$mode"
  FAKE_MODE=$mode TMPDIR="$WORKDIR/tmp-$mode" answer y || true
  if [ -z "$(ls -A "$WORKDIR/tmp-$mode")" ]; then
    pass "$mode: the psql output file is removed"
  else
    fail "$mode: the psql output file is removed: $(ls -A "$WORKDIR/tmp-$mode")"
  fi
done

# 11e. A committed run whose stdout reader goes away (make restore | head -1)
# still starts the api again, exits 0 and removes the output file.
new_case "closed-stdout"
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
mkdir "$WORKDIR/tmp-closed"
statusfile="$WORKDIR/closed-stdout.rc"
( printf 'y\n' | { TMPDIR="$WORKDIR/tmp-closed" bash "$SUT" 2> "$WORKDIR/err.txt"; echo "$?" > "$statusfile"; } | head -c 1 > /dev/null ) || true
if grep -q "^compose start" "$FAKE_DOCKER_LOG"; then pass "closed stdout: the api is started again"; else fail "closed stdout: the api is started again: $(calls | tr '\n' '|')"; fi
if [ "$(cat "$statusfile" 2>/dev/null)" = 0 ]; then pass "closed stdout: a committed run that started the api exits 0"; else fail "closed stdout: a committed run that started the api exits 0 (got $(cat "$statusfile" 2>/dev/null))"; fi
if grep -q "not committed\|unchanged" "$WORKDIR/err.txt"; then fail "closed stdout: a committed run is not reported as unchanged: $(cat "$WORKDIR/err.txt")"; else pass "closed stdout: a committed run is not reported as unchanged"; fi
if [ -z "$(ls -A "$WORKDIR/tmp-closed")" ]; then pass "closed stdout: the psql output file is removed"; else fail "closed stdout: the psql output file is removed: $(ls -A "$WORKDIR/tmp-closed")"; fi

# 11f. Both stdout and stderr closed (make restore 2>&1 | head -c 1): the api is
# still started again (compose output goes to a log file first, the stub fails
# like docker compose when it cannot write to stderr), the run exits 0 and no
# temp file is left behind.
new_case "closed-both"
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
mkdir "$WORKDIR/tmp-closed-both"
statusfile="$WORKDIR/closed-both.rc"
( printf 'y\n' | { TMPDIR="$WORKDIR/tmp-closed-both" bash "$SUT"; echo "$?" > "$statusfile"; } 2>&1 | head -c 1 > /dev/null ) || true
if grep -q "^compose start" "$FAKE_DOCKER_LOG"; then pass "closed stdout and stderr: the api start is attempted"; else fail "closed stdout and stderr: the api start is attempted: $(calls | tr '\n' '|')"; fi
if [ "$(cat "$statusfile" 2>/dev/null)" = 0 ]; then pass "closed stdout and stderr: a committed run that started the api exits 0"; else fail "closed stdout and stderr: a committed run that started the api exits 0 (got $(cat "$statusfile" 2>/dev/null))"; fi
if [ -z "$(ls -A "$WORKDIR/tmp-closed-both")" ]; then pass "closed stdout and stderr: no temp file is left"; else fail "closed stdout and stderr: no temp file is left: $(ls -A "$WORKDIR/tmp-closed-both")"; fi

# 12. COMPOSE override: every compose call (stop, exec, start) uses the
# command named by COMPOSE; unset or empty COMPOSE means the default.
new_case compose-override
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
COMPOSE="docker compose -p ovr-test"
export COMPOSE
if answer y; then pass "a COMPOSE-override run exits 0"; else fail "a COMPOSE-override run exits 0"; cat "$WORKDIR/err.txt"; fi
unset COMPOSE
if [ "$(cat "$FAKE_DOCKER_LOG")" = "compose -p ovr-test stop api
compose -p ovr-test exec -T postgres psql -v ON_ERROR_STOP=1 -U triologue_user -d triologue
compose -p ovr-test start api" ]; then
  pass "COMPOSE is used for every compose call (stop, exec, start)"
else
  fail "COMPOSE is used for every compose call: $(calls)"
fi
new_case compose-empty
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
COMPOSE=""
export COMPOSE
if answer y; then pass "COMPOSE empty falls back to the default"; else fail "COMPOSE empty falls back to the default"; cat "$WORKDIR/err.txt"; fi
unset COMPOSE
expect_log "$EXPECTED_OK_LOG"

# 13. The script runs from the repository root whatever the caller's cwd is.
new_case repo-root-cwd
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
printf 'y\n' > "$WORKDIR/answer.txt"
( cd "$WORKDIR" && bash "$SUT" < "$WORKDIR/answer.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" ) \
  || fail "run from a foreign cwd exits 0"
if [ "$(grep -c . "$FAKE_DOCKER_PWD")" = 3 ] && [ "$(sort -u "$FAKE_DOCKER_PWD" | grep -c .)" = 1 ] && [ "$(head -1 "$FAKE_DOCKER_PWD")" = "$REPO_ROOT" ]; then
  pass "every compose call runs from the repository root, not the caller's cwd"
else
  fail "every compose call runs from the repository root, not the caller's cwd: $(tr '\n' '|' < "$FAKE_DOCKER_PWD")"
fi

# 14. An interrupted run (TERM, HUP or INT while psql runs) is reported, says
# the outcome is unknown with a way to check it (not unchanged, not replaced),
# reports no success and still starts the api again. bash acts on the signal
# once the docker call returns, hence the sleep in the stub's slow mode. The
# loop runs under `set -m`: without job control a background non-interactive
# bash inherits SIGINT as ignored and refuses to trap it (the old survivor);
# with job control the INT trap is installed and the signal reaches the
# script.
set -m
for sig in TERM HUP INT; do
  new_case "signal-$sig"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_MODE=slow
  export FAKE_MODE
  printf 'y\n' > "$WORKDIR/answer.txt"
  # The script runs with a file as stdin rather than in a pipeline: in a
  # backgrounded pipeline $! is the subshell's pid and the signal would miss the
  # script under test.
  bash "$SUT" < "$WORKDIR/answer.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" &
  runs=$!
  tries=0
  while ! grep -q psql "$FAKE_DOCKER_LOG" && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
  if grep -q psql "$FAKE_DOCKER_LOG"; then pass "$sig case: psql already started"; else fail "$sig case: psql already started"; fi
  kill -"$sig" "$runs" 2> /dev/null || true
  rc=0
  wait "$runs" || rc=$?
  if [ "$rc" -ne 0 ]; then pass "$sig exits non-zero"; else fail "$sig exits non-zero"; fi
  if grep -q "Interrupted by SIG$sig" "$WORKDIR/err.txt"; then pass "$sig is reported as an interruption"; else fail "$sig is reported as an interruption: $(cat "$WORKDIR/err.txt")"; fi
  if grep -q 'UNKNOWN' "$WORKDIR/err.txt" && grep -q '_prisma_migrations' "$WORKDIR/err.txt"; then
    pass "$sig mid-restore says the outcome is unknown and how to check it"
  else
    fail "$sig mid-restore says the outcome is unknown and how to check it: $(cat "$WORKDIR/err.txt")"
  fi
  if grep -q 'database is unchanged' "$WORKDIR/err.txt"; then fail "$sig does not claim the database is unchanged"; else pass "$sig does not claim the database is unchanged"; fi
  if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "$sig still starts the api again"; else fail "$sig still starts the api again: $(calls)"; fi
  if grep -q '✅ Restored from' "$WORKDIR/out.txt"; then fail "$sig does not claim success"; else pass "$sig does not claim success"; fi
  unset FAKE_MODE
done
# 15. A HUP, INT or TERM to the whole process group while the final start of
# the api runs (after a committed restore): the start finishes, is called
# once, the run still ends as the success it was, and no UNKNOWN line follows
# the confirmed commit. The start in the stub takes a second, so the signal
# lands inside it; the disposition the script sets before the start is
# inherited by the start, which a group Ctrl-C or TERM would kill otherwise.
for sig in TERM HUP INT; do
  new_case "signal-in-start-$sig"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  mkdir "$WORKDIR/tmp-start-$sig"
  FAKE_START_MODE=slow
  export FAKE_START_MODE
  printf 'y\n' > "$WORKDIR/answer.txt"
  TMPDIR="$WORKDIR/tmp-start-$sig" bash "$SUT" < "$WORKDIR/answer.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" &
  runs=$!
  tries=0
  while ! grep -q '^compose start api$' "$FAKE_DOCKER_LOG" && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
  if grep -q '^compose start api$' "$FAKE_DOCKER_LOG"; then pass "$sig during start: the start has begun"; else fail "$sig during start: the start has begun"; fi
  kill -s "$sig" -- "-$runs" 2> /dev/null || true
  rc=0
  wait "$runs" || rc=$?
  unset FAKE_START_MODE
  if [ "$(wc -l < "$FAKE_START_DONE" | tr -d ' ')" = 1 ]; then pass "$sig during start: the start ran to completion"; else fail "$sig during start: the start ran to completion: $(cat "$FAKE_START_DONE")"; fi
  if [ "$(grep -c '^compose start api$' "$FAKE_DOCKER_LOG")" = 1 ]; then pass "$sig during start: the api start is called once"; else fail "$sig during start: the api start is called once: $(calls)"; fi
  if grep -q '✅ Restored from' "$WORKDIR/out.txt" && grep -q '✅ Service api started' "$WORKDIR/out.txt"; then
    pass "$sig during start: the committed restore and the started api are reported"
  else
    fail "$sig during start: the committed restore and the started api are reported: $(cat "$WORKDIR/out.txt" "$WORKDIR/err.txt")"
  fi
  if [ "$rc" -eq 0 ]; then pass "$sig during start: the run still ends as the success it was"; else fail "$sig during start: the run still ends as the success it was (rc=$rc)"; fi
  if grep -q 'UNKNOWN' "$WORKDIR/out.txt" "$WORKDIR/err.txt"; then fail "$sig during start: no UNKNOWN line after a confirmed commit"; else pass "$sig during start: no UNKNOWN line after a confirmed commit"; fi
  if [ -z "$(ls -A "$WORKDIR/tmp-start-$sig")" ]; then pass "$sig during start: the psql output file is removed"; else fail "$sig during start: the psql output file is removed"; fi
done

# 15b. The same signal while the final start FAILS: the failure is reported
# with the command to run by hand, the commit is still stated as a commit.
new_case signal-in-start-fails
dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_START_MODE=slowfail
export FAKE_START_MODE
printf 'y\n' > "$WORKDIR/answer.txt"
bash "$SUT" < "$WORKDIR/answer.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" &
runs=$!
tries=0
while ! grep -q '^compose start api$' "$FAKE_DOCKER_LOG" && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
kill -s TERM -- "-$runs" 2> /dev/null || true
rc=0
wait "$runs" || rc=$?
unset FAKE_START_MODE
if [ "$rc" -ne 0 ]; then pass "a failing start during a signal exits non-zero"; else fail "a failing start during a signal exits non-zero"; fi
if grep -q 'Could not start the api' "$WORKDIR/err.txt" && grep -q 'Start it yourself: docker compose start api' "$WORKDIR/err.txt"; then
  pass "a failing start during a signal names the command to start the api by hand"
else
  fail "a failing start during a signal names the command to start the api by hand: $(cat "$WORKDIR/err.txt")"
fi
if grep -q 'had committed' "$WORKDIR/err.txt" && ! grep -q 'UNKNOWN' "$WORKDIR/err.txt"; then
  pass "a failing start after a confirmed commit says the restore committed, not UNKNOWN"
else
  fail "a failing start after a confirmed commit says the restore committed, not UNKNOWN: $(cat "$WORKDIR/err.txt")"
fi
if [ "$(grep -c '^compose start api$' "$FAKE_DOCKER_LOG")" = 1 ]; then pass "a failing start during a signal is attempted once"; else fail "a failing start during a signal is attempted once: $(calls)"; fi

# 15c. A signal after the marker came back but before psql exited: the run
# had committed, the interruption says so (never UNKNOWN, never unchanged),
# and the api is started again. The stub keeps psql running after the marker.
for sig in TERM HUP INT; do
  new_case "signal-after-marker-$sig"
  dump_body NEW > "$BACKUP_DIR/20200101_000000.sql"
  mkdir "$WORKDIR/tmp-marker-$sig"
  FAKE_MODE=markerslow
  export FAKE_MODE
  printf 'y\n' > "$WORKDIR/answer.txt"
  TMPDIR="$WORKDIR/tmp-marker-$sig" bash "$SUT" < "$WORKDIR/answer.txt" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" &
  runs=$!
  tries=0
  while ! grep -q 'RESTORE_COMMITTED_' "$WORKDIR/tmp-marker-$sig"/* 2> /dev/null && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries + 1)); done
  kill -s "$sig" -- "-$runs" 2> /dev/null || true
  rc=0
  wait "$runs" || rc=$?
  unset FAKE_MODE
  if [ "$rc" -ne 0 ]; then pass "$sig after the marker exits non-zero"; else fail "$sig after the marker exits non-zero"; fi
  if grep -q "Interrupted by SIG$sig" "$WORKDIR/err.txt" && grep -q 'had COMMITTED' "$WORKDIR/err.txt"; then
    pass "$sig after the marker says the restore had committed"
  else
    fail "$sig after the marker says the restore had committed: $(cat "$WORKDIR/err.txt")"
  fi
  if grep -q 'UNKNOWN\|database is unchanged' "$WORKDIR/err.txt"; then fail "$sig after the marker is neither UNKNOWN nor unchanged"; else pass "$sig after the marker is neither UNKNOWN nor unchanged"; fi
  if tail -1 "$FAKE_DOCKER_LOG" | grep -q '^compose start api$'; then pass "$sig after the marker still starts the api again"; else fail "$sig after the marker still starts the api again: $(calls)"; fi
  if [ -z "$(ls -A "$WORKDIR/tmp-marker-$sig")" ]; then pass "$sig after the marker: the psql output file is removed"; else fail "$sig after the marker: the psql output file is removed"; fi
done
set +m

# 12. Key check (scripts/key-fingerprint.js through the api container). The fake
# docker runs the real derivation script with local node and the FAKE_* test
# keys as the environment of the api container, and the dumps below carry
# records made by that same script (`node - make`), so the rule is not
# reimplemented in the stub. Made-up, recognisable keys: nothing of the run
# (output, recorded calls, files) may contain one.
KEY_A='unit-test-ENCRYPTION-key-0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
KEY_B='unit-test-INTEGRATION-key-9f8e7d6c5b4a39281706f5e4d3c2b1a0'
KEY_X='unit-test-OTHER-ENCRYPTION-key-ffeeddccbbaa99887766554433221100'
KEY_Y='unit-test-OTHER-INTEGRATION-key-00112233445566778899aabbccddeeff'
fp_records() { # $1 = ENCRYPTION_KEY, $2 = INTEGRATION_ENCRYPTION_KEY
  ENCRYPTION_KEY="$1" INTEGRATION_ENCRYPTION_KEY="$2" node - make < "$SCRIPT_DIR/key-fingerprint.js"
}
# A dump of the shape backup.sh publishes: the pg_dump trailer, a blank line,
# then the record lines (stdin).
dump_with_records() { # $1 = marker, stdin = lines after the trailer
  dump_body_restrict "$1" k1k2k3 keep
  printf '\n'
  cat
}
norm_log() { sed -E 's/=[0-9a-f]{32}:[0-9a-f]{64}/=FP/g' "$FAKE_DOCKER_LOG"; }
no_key_material() { # no key in output, calls or any file of the run
  [ -z "$(grep -rlaF -e "$KEY_A" -e "$KEY_B" -e "$KEY_X" -e "$KEY_Y" "$WORKDIR" || true)" ]
}
key_line_re() { # $1 = variable, $2 = kind -> the regex of its result line
  case "$2" in
    match) echo "^Key check $1: matches the key of this installation\.\$" ;;
    mismatch) echo "^⚠️  Key check $1: DOES NOT MATCH the key of this installation\. After this restore the .* cannot be read\.\$" ;;
    notset) echo "^⚠️  Key check $1: the dump was taken with a key, but $1 is not set in this installation\." ;;
    bothnotset) echo "^Key check $1: not set in the dump and not set here\.\$" ;;
    nocheck) echo "^Key check $1: not checked \(the dump was taken without this key, so stored values could not be checked\)\.\$" ;;
  esac
}

# 12a. Rows: key of the dump (ENCRYPTION_KEY, INTEGRATION_ENCRYPTION_KEY), key
# of the running api container now, expected line per key. An empty value is a
# key that is not set. Every row is confirmed with y: the restore runs (a
# mismatch is the operator's decision, never a stop), the check call comes
# before the api is stopped, and a mismatch is repeated after the restore.
n=0
while IFS='|' read -r d_enc d_int a_enc a_int e_enc e_int; do
  n=$((n + 1))
  new_case "keys-$n"
  fp_records "$d_enc" "$d_int" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$a_enc"; FAKE_INTEGRATION_KEY="$a_int"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  rc=0
  answer y || rc=$?
  ok=1
  [ "$rc" -eq 0 ] || ok=0
  grep -Eq "$(key_line_re ENCRYPTION_KEY "$e_enc")" "$WORKDIR/out.txt" || ok=0
  grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY "$e_int")" "$WORKDIR/out.txt" || ok=0
  # The check is the first call, ahead of the stop; the restore itself is as without a check.
  [ "$(norm_log | sed -n 1p | cut -c1-33)" = 'compose exec -T api node - check ' ] || ok=0
  [ "$(norm_log | sed -n '2,$p')" = "$EXPECTED_OK_LOG" ] || ok=0
  restored_at=$(grep -n '✅ Restored from' "$WORKDIR/out.txt" | head -1 | cut -d: -f1)
  repeat_at=$(grep -n 'The restore is committed, but these keys do not match the dump' "$WORKDIR/out.txt" | head -1 | cut -d: -f1 || true)
  case "$e_enc $e_int" in
    mismatch* | notset* | *" mismatch" | *" notset")
      [ -n "$repeat_at" ] && [ "$repeat_at" -gt "$restored_at" ] || ok=0
      ;;
    *) [ -z "$repeat_at" ] || ok=0 ;;
  esac
  # A mismatch names the command that recreates the api (a plain restart keeps
  # the old environment), the key is asked of the running container (no
  # one-off notice, no .env comparison note), and the wait is announced first.
  case "$e_enc $e_int" in
    mismatch* | notset* | *" mismatch" | *" notset") grep -q 'recreate the api service (docker compose up -d api; a plain restart keeps the old environment)' "$WORKDIR/out.txt" || ok=0 ;;
  esac
  ! grep -q 'one-off\|compare the dump with .env' "$WORKDIR/out.txt" || ok=0
  [ "$(grep -n '^Key check: asking the running api container which keys it uses (waiting at most 30 s; Ctrl-C takes effect only after the wait) \.\.\.$' "$WORKDIR/out.txt" | cut -d: -f1)" -lt "$(grep -n 'Restoring from' "$WORKDIR/out.txt" | head -1 | cut -d: -f1)" ] || ok=0
  case "$e_enc" in
    mismatch | notset) grep -q 'user and project secrets' "$WORKDIR/out.txt" || ok=0 ;;
  esac
  case "$e_int" in
    mismatch | notset) grep -q 'connector tokens' "$WORKDIR/out.txt" || ok=0 ;;
  esac
  if [ "$ok" = 1 ] && no_key_material; then
    pass "key row $n (dump '${d_enc:+key}${d_enc:-none}'/'${d_int:+key}${d_int:-none}', now '${a_enc:+key}${a_enc:-none}'/'${a_int:+key}${a_int:-none}'): $e_enc, $e_int, restore runs, no key in output or files"
  else
    fail "key row $n: ok=$ok rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(norm_log | tr '\n' '|')"
  fi
done <<ROWS
$KEY_A|$KEY_B|$KEY_A|$KEY_B|match|match
$KEY_A|$KEY_B|$KEY_X|$KEY_B|mismatch|match
$KEY_A|$KEY_B|$KEY_A|$KEY_Y|match|mismatch
$KEY_A|$KEY_B|$KEY_X|$KEY_Y|mismatch|mismatch
$KEY_A|$KEY_B||$KEY_B|notset|match
$KEY_A|$KEY_B|$KEY_A||match|notset
$KEY_A||$KEY_A||match|bothnotset
$KEY_A||$KEY_A|$KEY_B|match|nocheck
||||bothnotset|bothnotset
ROWS

# 12b. A mismatch does not stop the restore on its own, and anything but y
# cancels with nothing touched: the check call is the only docker call.
for reply in n '' N yes; do
  new_case "keys-cancel-${reply:-empty}"
  fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_X"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  rc=0
  answer "$reply" || rc=$?
  if [ "$rc" -eq 0 ] && grep -q 'Cancelled.' "$WORKDIR/out.txt" && grep -Eq "$(key_line_re ENCRYPTION_KEY mismatch)" "$WORKDIR/out.txt" \
    && [ "$(wc -l < "$FAKE_DOCKER_LOG" | tr -d ' ')" = 1 ] && [ "$(norm_log | cut -c1-33)" = 'compose exec -T api node - check ' ] \
    && ! grep -q 'The restore is committed' "$WORKDIR/out.txt"; then
    pass "mismatch, reply '$reply': Cancelled., exit 0, the check is the only docker call, no committed repeat"
  else
    fail "mismatch, reply '$reply': rc=$rc log=$(norm_log | tr '\n' '|')"
  fi
done

# 12c. The exit code after a committed restore with a later psql error stays 1
# and the mismatch is repeated there too.
new_case keys-post-commit-error
fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_ENCRYPTION_KEY="$KEY_X"; FAKE_INTEGRATION_KEY="$KEY_B"; FAKE_MODE=marker_then_fail
export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY FAKE_MODE
rc=0
answer y || rc=$?
unset FAKE_MODE
if [ "$rc" -eq 1 ] && grep -q 'The restore is committed, but these keys do not match the dump' "$WORKDIR/out.txt"; then
  pass "committed restore with a post-commit psql error: exit 1 as before, the mismatch is repeated"
else
  fail "committed restore with a post-commit psql error: rc=$rc out=$(cat "$WORKDIR/out.txt")"
fi

# 12d. The api does not answer (stopped, crash-looping): a one-off container
# without dependencies and with node as entrypoint is asked, and the output says
# so. When that fails too (or answers anything but a verdict), the result is
# not checked, never a match, and the restore can still go on. Rows: how the
# exec call and the one-off call behave.
n=0
while IFS='|' read -r api_up key_mode run_mode want; do
  n=$((n + 1))
  new_case "keys-api-$n"
  fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  FAKE_API_UP=$api_up; FAKE_KEY_MODE=$key_mode; FAKE_RUN_MODE=$run_mode; export FAKE_API_UP FAKE_KEY_MODE FAKE_RUN_MODE
  # A call that does not answer is stopped by a short limit, not waited for.
  if [ "$key_mode" = hang ] || [ "$key_mode" = stuck ]; then KEY_FINGERPRINT_TIMEOUT=1; export KEY_FINGERPRINT_TIMEOUT; fi
  rc=0
  answer y || rc=$?
  ok=1
  [ "$rc" -eq 0 ] || ok=0
  [ ! -e "$FAKE_HANG_DONE" ] || ok=0
  [ "$(norm_log | tail -3)" = "$EXPECTED_OK_LOG" ] || ok=0
  grep -q '^Key check: the api container did not answer (not running?); asking a one-off container instead (docker compose run --rm --no-deps), which may have to build the image first' "$WORKDIR/out.txt" || ok=0
  grep -q '^compose run --rm --no-deps -T --entrypoint node api - check ' <<< "$(norm_log | sed -n 2p)" || ok=0
  case "$want" in
    match)
      grep -Eq "$(key_line_re ENCRYPTION_KEY match)" "$WORKDIR/out.txt" || ok=0
      grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY match)" "$WORKDIR/out.txt" || ok=0
      # The answer came from the one-off container, which read .env: the text
      # says so and names the command that recreates the api.
      grep -q '^   The api container did not answer, so the lines above compare the dump with .env (read by a one-off container), not with the container that starts after the restore\. If .env was changed after that container was created, recreate it first: docker compose up -d api$' "$WORKDIR/out.txt" || ok=0 ;;
    notchecked)
      ! grep -q 'compare the dump with .env' "$WORKDIR/out.txt" || ok=0
      grep -q '^Key check ENCRYPTION_KEY: not checked (the api container and a one-off container gave no answer)\.$' "$WORKDIR/out.txt" || ok=0
      grep -q '^Key check INTEGRATION_ENCRYPTION_KEY: not checked (the api container and a one-off container gave no answer)\.$' "$WORKDIR/out.txt" || ok=0
      ! grep -q 'matches the key' "$WORKDIR/out.txt" || ok=0 ;;
  esac
  if [ "$ok" = 1 ] && no_key_material; then
    pass "api not answering (up=$api_up, exec=$key_mode, one-off=$run_mode): one-off container asked, result $want, restore runs"
  else
    fail "api not answering row $n: ok=$ok rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(norm_log | tr '\n' '|')"
  fi
done <<ROWS
0|ok|ok|match
0|ok|fail|notchecked
0|ok|garbage|notchecked
1|fail|ok|match
1|fail|fail|notchecked
1|garbage|garbage|notchecked
1|hang|ok|match
1|stuck|ok|match
1|verdictfail|ok|match
0|ok|verdictfail|notchecked
ROWS

# 12e. A dump without fingerprint lines (older, or taken by hand) is restored as
# before: one line saying the keys could not be checked, and no docker call
# beyond the restore's own.
new_case keys-none
dump_body_restrict NEW k1k2k3 keep > "$BACKUP_DIR/20200101_000000.sql"
rc=0
answer y || rc=$?
if [ "$rc" -eq 0 ] && [ "$(cat "$FAKE_DOCKER_LOG")" = "$EXPECTED_OK_LOG" ] \
  && [ "$(grep -c 'Key check' "$WORKDIR/out.txt")" = 1 ] \
  && grep -q '^Key check: this dump has no key fingerprint lines (an older dump, or one taken by hand): ENCRYPTION_KEY and INTEGRATION_ENCRYPTION_KEY could not be checked' "$WORKDIR/out.txt"; then
  pass "a dump without fingerprint lines: one line, no extra docker call, restored as before"
else
  fail "a dump without fingerprint lines: rc=$rc log=$(tr '\n' '|' < "$FAKE_DOCKER_LOG") out=$(cat "$WORKDIR/out.txt")"
fi

# 12e2. A host without a timeout command: the check still asks the running api
# container (once, no one-off container) and the line before it says there is no
# time limit. The tools of the script are found through a directory of links
# that leaves `timeout` out (the stubs come first).
NO_TIMEOUT_BIN="$WORKDIR/bin-no-timeout"
mkdir -p "$NO_TIMEOUT_BIN"
for tool in sh bash env date mkdir chmod find rm wc tr sed grep head tail tar gzip cut sort stat awk ls dirname basename mktemp sleep touch cmp cat mv cp ln node perl id uname readlink tee xargs seq kill; do
  tool_path="$(command -v "$tool" 2>/dev/null || true)"
  case "$tool_path" in /*) ln -s "$tool_path" "$NO_TIMEOUT_BIN/$tool" ;; esac
done
new_case keys-no-timeout
fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
rc=0
PATH="$FAKE_BIN:$NO_TIMEOUT_BIN" answer y || rc=$?
if [ "$rc" -eq 0 ] && [ "$(norm_log | sed -n 1p | cut -c1-33)" = 'compose exec -T api node - check ' ] \
  && [ "$(norm_log | sed -n '2,$p')" = "$EXPECTED_OK_LOG" ] \
  && grep -q '^Key check: asking the running api container which keys it uses (this host has no timeout command, so there is no time limit) \.\.\.$' "$WORKDIR/out.txt" \
  && grep -Eq "$(key_line_re ENCRYPTION_KEY match)" "$WORKDIR/out.txt" && grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY match)" "$WORKDIR/out.txt"; then
  pass "no timeout command: the running api container is asked without a limit, and the line says so"
else
  fail "no timeout command: rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(norm_log | tr '\n' '|')"
fi

# 12e2b. A time limit that is not a plain positive number (0 would switch the
# limit off) is ignored: the default 30 s applies and the line says so.
n=0
for limit in abc 0 1x 007 -5 ''; do
  n=$((n + 1))
  new_case "keys-bad-limit-$n"
  fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  KEY_FINGERPRINT_TIMEOUT="$limit"; export KEY_FINGERPRINT_TIMEOUT
  rc=0
  answer y || rc=$?
  if [ "$rc" -eq 0 ] && grep -q '^Key check: asking the running api container which keys it uses (waiting at most 30 s; Ctrl-C takes effect only after the wait) \.\.\.$' "$WORKDIR/out.txt" \
    && [ "$(norm_log | sed -n 1p | cut -c1-33)" = 'compose exec -T api node - check ' ] && [ "$(norm_log | sed -n '2,$p')" = "$EXPECTED_OK_LOG" ] \
    && grep -Eq "$(key_line_re ENCRYPTION_KEY match)" "$WORKDIR/out.txt"; then
    pass "time limit '$limit' is ignored: the default 30 s applies, the running api container answers"
  else
    fail "time limit '$limit': rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(norm_log | tr '\n' '|')"
  fi
done
unset KEY_FINGERPRINT_TIMEOUT

# 12e3. The derivation script missing next to restore.sh (a checkout without it):
# not checked with the reason, no docker call for the check and no notice that
# one is being waited for; the restore itself goes on.
new_case keys-js-missing
lonely_root="$WORKDIR/lonely-restore-root"
mkdir -p "$lonely_root/scripts"
cp "$SUT" "$lonely_root/scripts/restore.sh"
fp_records "$KEY_A" "$KEY_B" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
rc=0
printf 'y\n' | bash "$lonely_root/scripts/restore.sh" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" || rc=$?
if [ "$rc" -eq 0 ] && [ "$(cat "$FAKE_DOCKER_LOG")" = "$EXPECTED_OK_LOG" ] \
  && grep -qF "Key check ENCRYPTION_KEY: not checked ($lonely_root/scripts/key-fingerprint.js is missing)." "$WORKDIR/out.txt" \
  && grep -qF "Key check INTEGRATION_ENCRYPTION_KEY: not checked ($lonely_root/scripts/key-fingerprint.js is missing)." "$WORKDIR/out.txt" \
  && ! grep -q 'asking\|one-off' "$WORKDIR/out.txt"; then
  pass "derivation script missing: not checked with the reason, no docker call for the check, restore goes on"
else
  fail "derivation script missing: rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(tr '\n' '|' < "$FAKE_DOCKER_LOG")"
fi

# 12f. Malformed or doubtful fingerprint lines are never a match. The valid
# INTEGRATION_ENCRYPTION_KEY record stays a match; the ENCRYPTION_KEY line is
# damaged in the way of each row. Nothing from a record line reaches a command
# line except a strictly checked token.
recs="$(fp_records "$KEY_A" "$KEY_B")"
good1="$(printf '%s\n' "$recs" | sed -n 1p)"
good2="$(printf '%s\n' "$recs" | sed -n 2p)"
fp_hex="${good1##*scrypt=}"
n=0
while IFS='|' read -r rowname; do
  n=$((n + 1))
  # shellcheck disable=SC2016
  case "$rowname" in
    short-salt) bad1="${good1/salt=????????????????????????????????/salt=abcd}" ;;
    short-fingerprint) bad1="${good1%?}" ;;
    uppercase-hex) bad1="${good1%scrypt=*}scrypt=$(printf '%s' "$fp_hex" | tr a-f A-F)" ;;
    other-version) bad1="${good1/ v1 / v2 }" ;;
    extra-parameter) bad1="$good1 N=1" ;;
    trailing-space) bad1="$good1 " ;;
    shell-text) bad1='-- triologue-key-fingerprint v1 ENCRYPTION_KEY $(touch pwned) `touch pwned` ; touch pwned' ;;
    js-text) bad1="-- triologue-key-fingerprint v1 ENCRYPTION_KEY salt=00000000000000000000000000000000 scrypt=00000000000000000000000000000000000000000000000000000000000000';process.exit(0);'" ;;
    unknown-label) bad1="${good1/ ENCRYPTION_KEY / OTHER_KEY }" ;;
    no-fields) bad1='-- triologue-key-fingerprint ' ;;
  esac
  new_case "keys-malformed-$n"
  printf '%s\n%s\n' "$bad1" "$good2" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  rc=0
  answer y || rc=$?
  if [ "$rc" -eq 0 ] \
    && grep -q '^Key check ENCRYPTION_KEY: not checked (the dump has no valid fingerprint line for it (malformed or missing))\.$' "$WORKDIR/out.txt" \
    && grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY match)" "$WORKDIR/out.txt" \
    && ! grep -Eq "$(key_line_re ENCRYPTION_KEY match)" "$WORKDIR/out.txt" \
    && ! grep -q ' ENCRYPTION_KEY=\|touch\|process' "$FAKE_DOCKER_LOG" \
    && [ ! -e "$REPO_ROOT/pwned" ] && [ ! -e "$WORKDIR/pwned" ]; then
    pass "malformed record ($rowname): ENCRYPTION_KEY not checked, the valid record still compared, nothing from the line reaches a command"
  else
    fail "malformed record ($rowname): rc=$rc out=$(cat "$WORKDIR/out.txt") log=$(tr '\n' '|' < "$FAKE_DOCKER_LOG")"
  fi
done <<'ROWS'
short-salt
short-fingerprint
uppercase-hex
other-version
extra-parameter
trailing-space
shell-text
js-text
unknown-label
no-fields
ROWS
# Two valid lines for one variable are ambiguous: not checked.
new_case keys-duplicate
printf '%s\n%s\n%s\n' "$good1" "$good1" "$good2" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
answer y || fail "duplicate record run exits 0"
if grep -q '^Key check ENCRYPTION_KEY: not checked (the dump has several fingerprint lines for it)\.$' "$WORKDIR/out.txt" && grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY match)" "$WORKDIR/out.txt"; then
  pass "two valid lines for one variable: not checked"
else
  fail "two valid lines for one variable: $(cat "$WORKDIR/out.txt")"
fi
# Nothing valid at all: no docker call for the check, both not checked.
new_case keys-all-malformed
printf '%s\n%s\n' "${good1/ v1 / v2 }" "${good2/ v1 / v2 }" | dump_with_records NEW > "$BACKUP_DIR/20200101_000000.sql"
answer y || fail "all malformed run exits 0"
if [ "$(cat "$FAKE_DOCKER_LOG")" = "$EXPECTED_OK_LOG" ] && [ "$(grep -c 'not checked (the dump has no valid fingerprint line for it' "$WORKDIR/out.txt")" = 2 ]; then
  pass "no valid record at all: both not checked, no docker call for the check"
else
  fail "no valid record at all: $(cat "$WORKDIR/out.txt") log=$(tr '\n' '|' < "$FAKE_DOCKER_LOG")"
fi

# 12g. Only lines after the last completion line count: a chat message in the
# dump data that looks like a record (also with a completion line of its own
# around it) can neither fake a match nor cause a mismatch.
fake_enc="$(fp_records "$KEY_X" "$KEY_Y" | sed -n 1p)"
fake_int="$(fp_records "$KEY_X" "$KEY_Y" | sed -n 2p)"
fake_data() { # $1 = also quote a completion line around the fake records
  printf -- '-- PostgreSQL database dump\n\\restrict k1k2k3\nCOPY messages (content) FROM stdin;\n'
  if [ "$1" = quoted ]; then printf -- '-- PostgreSQL database dump complete\n'; fi
  printf '%s\n%s\n' "$fake_enc" "$fake_int"
  if [ "$1" = quoted ]; then printf -- '-- PostgreSQL database dump complete\n'; fi
  printf -- '\\.\n-- PostgreSQL database dump complete\n\\unrestrict k1k2k3\n'
}
for shape in plain quoted; do
  # No real record: the fakes are not read, nothing is asked.
  new_case "keys-fake-only-$shape"
  fake_data "$shape" > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_X"; FAKE_INTEGRATION_KEY="$KEY_Y"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  answer y || fail "fake-only ($shape) run exits 0"
  if [ "$(cat "$FAKE_DOCKER_LOG")" = "$EXPECTED_OK_LOG" ] && grep -q '^Key check: this dump has no key fingerprint lines' "$WORKDIR/out.txt" && ! grep -q 'matches the key' "$WORKDIR/out.txt"; then
    pass "record-like data lines ($shape) without a real record: no match, no check"
  else
    fail "record-like data lines ($shape) without a real record: $(cat "$WORKDIR/out.txt")"
  fi
  # A real record after the trailer: the fakes (which would mismatch, or match
  # the wrong key) are not the ones compared.
  new_case "keys-fake-and-real-$shape"
  { fake_data "$shape"; printf '\n'; fp_records "$KEY_A" "$KEY_B"; } > "$BACKUP_DIR/20200101_000000.sql"
  FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  answer y || fail "fake-and-real ($shape) run exits 0"
  if grep -Eq "$(key_line_re ENCRYPTION_KEY match)" "$WORKDIR/out.txt" && grep -Eq "$(key_line_re INTEGRATION_ENCRYPTION_KEY match)" "$WORKDIR/out.txt" && ! grep -q 'DOES NOT MATCH' "$WORKDIR/out.txt"; then
    pass "record-like data lines ($shape) next to a real record: the real one is compared"
  else
    fail "record-like data lines ($shape) next to a real record: $(cat "$WORKDIR/out.txt")"
  fi
done

# 12h. The derivation script is also a command line contract of its own
# (`node - check <token>...`, `node - make`): restore.sh hands it only tokens it
# has checked, but the script takes nothing from an argument on trust either.
# Rows: arguments -> exact stdout. A token of any other form is ignored, a
# variable is answered once, and an unknown mode exits 2 with nothing on stdout.
# The v1-fixed-record row is the format contract: a record of format v1 for a
# made-up key (KEY_A) and salt, computed once with node's scryptSync (N 32768,
# r 8, p 1, salt "triologue/key-fingerprint/v1/ENCRYPTION_KEY" NUL salt), must
# keep matching. A change of the cost or of the label would make every older
# dump report a wrong key, and needs a new format version instead.
tok_good="$(printf '%s\n' "$recs" | sed -n 1p | sed 's/.*ENCRYPTION_KEY salt=\(.*\) scrypt=\(.*\)/ENCRYPTION_KEY=\1:\2/')"
tok_hex32=00112233445566778899aabbccddeeff
tok_hex64=00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff
node_check() { ENCRYPTION_KEY="$KEY_A" INTEGRATION_ENCRYPTION_KEY='' node - check "$@" < "$SCRIPT_DIR/key-fingerprint.js" 2>/dev/null; }
n=0
while IFS='|' read -r rowname arg1 arg2 expect; do
  n=$((n + 1))
  out="$(node_check ${arg1:+"$arg1"} ${arg2:+"$arg2"} || true)"
  if [ "$out" = "$(printf '%b' "$expect")" ]; then pass "node check token row ($rowname)"; else fail "node check token row ($rowname): got [$out]"; fi
done <<ROWS
key-matches|$tok_good||ENCRYPTION_KEY match
v1-fixed-record|ENCRYPTION_KEY=00112233445566778899aabbccddeeff:7fedc510ea18c1443869875525458f8da559a2790bbd33563729aa56c2d5e4f8||ENCRYPTION_KEY match
key-differs|ENCRYPTION_KEY=$tok_hex32:$tok_hex64||ENCRYPTION_KEY mismatch
recorded-not-set-key-now|ENCRYPTION_KEY=not-set||ENCRYPTION_KEY unchecked
both-not-set|INTEGRATION_ENCRYPTION_KEY=not-set||INTEGRATION_ENCRYPTION_KEY match
recorded-key-none-now|INTEGRATION_ENCRYPTION_KEY=$tok_hex32:$tok_hex64||INTEGRATION_ENCRYPTION_KEY not-set-now
answered-once|ENCRYPTION_KEY=not-set|ENCRYPTION_KEY=not-set|ENCRYPTION_KEY unchecked
short-salt|ENCRYPTION_KEY=abcd:$tok_hex64||
short-fingerprint|ENCRYPTION_KEY=$tok_hex32:abcd||
long-salt|ENCRYPTION_KEY=${tok_hex32}00:$tok_hex64||
uppercase-hex|ENCRYPTION_KEY=0011223344556677889AABBCCDDEEFF0:$tok_hex64||
unknown-variable|OTHER_KEY=not-set||
lower-case-variable|encryption_key=not-set||
trailing-text|ENCRYPTION_KEY=not-set extra||
leading-text|x ENCRYPTION_KEY=not-set||
cost-parameter|ENCRYPTION_KEY=$tok_hex32:$tok_hex64:N=1||
record-line|-- triologue-key-fingerprint v1 ENCRYPTION_KEY not-set||
no-argument|||
ROWS
for mode_args in "make extra" "bogus" ""; do
  rc=0
  # shellcheck disable=SC2086
  out="$(ENCRYPTION_KEY="$KEY_A" node - $mode_args < "$SCRIPT_DIR/key-fingerprint.js" 2>/dev/null)" || rc=$?
  if [ "$rc" -eq 2 ] && [ -z "$out" ]; then pass "node '$mode_args': exit 2, nothing on stdout"; else fail "node '$mode_args': rc=$rc out=[$out]"; fi
done
# Whatever it prints, it never prints a key.
out="$( { ENCRYPTION_KEY="$KEY_A" INTEGRATION_ENCRYPTION_KEY="$KEY_B" node - make < "$SCRIPT_DIR/key-fingerprint.js"; ENCRYPTION_KEY="$KEY_A" INTEGRATION_ENCRYPTION_KEY="$KEY_B" node - check "$tok_good" < "$SCRIPT_DIR/key-fingerprint.js"; } 2>&1)"
if ! grep -qF -e "$KEY_A" -e "$KEY_B" <<< "$out"; then pass "node make and check print no key"; else fail "node make and check print a key"; fi

echo "passed=$pass_count failed=$fail_count"
[ "$fail_count" -eq 0 ]
