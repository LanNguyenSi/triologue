#!/usr/bin/env bash
# Test driver for scripts/schema-drift-report.sh and scripts/check-schema-drift.sh.
# No docker or postgres needed: a fake `docker` on PATH stands in for
# `docker compose exec ... prisma migrate diff`; a second fake also emulates
# the container-side wait loop (fake `npx` and `sleep`) so the still-pending
# deferral (skip the diff, record ERROR, bounded wait) is driven end to end.
#   bash scripts/schema-drift.test.sh
# SCHEMA_DRIFT_TMPDIR forces the temp dir base path (needed where
# `mktemp -d` ignores TMPDIR, e.g. macOS).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPORT="$SCRIPT_DIR/schema-drift-report.sh"
CHECK="$SCRIPT_DIR/check-schema-drift.sh"

if [ -n "${SCHEMA_DRIFT_TMPDIR:-}" ]; then
  WORKDIR="$(mktemp -d "${SCHEMA_DRIFT_TMPDIR%/}/sd.XXXXXXXX")"
else
  WORKDIR="$(mktemp -d)"
fi
trap 'rm -rf "$WORKDIR"' EXIT

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Fake docker: prints $FAKE_DOCKER_OUT and exits $FAKE_DOCKER_RC.
mkdir -p "$WORKDIR/bin"
cat > "$WORKDIR/bin/docker" <<'FAKE'
#!/bin/sh
printf '%s\n' "${FAKE_DOCKER_OUT:-}"
exit "${FAKE_DOCKER_RC:-0}"
FAKE
chmod +x "$WORKDIR/bin/docker"

run_report() { # <status file> <rc> <out>; sets rc and out
  rc=0
  out=$(PATH="$WORKDIR/bin:$PATH" DRIFT_STATUS_FILE="$1" FAKE_DOCKER_RC="$2" FAKE_DOCKER_OUT="$3" sh "$REPORT") || rc=$?
}
run_check() { # <status file>; sets rc and out
  rc=0
  out=$(DRIFT_STATUS_FILE="$1" "$CHECK") || rc=$?
}

drift_diff='[-] Removed index on columns (createdBy)
  postgresql://user:secret@db.internal:5432/triologue leaked'

# --- (a) clean database: report OK, exit 0; check prints OK, exit 0 ---
{
  f="$WORKDIR/a/status"
  run_report "$f" 0 "No difference detected."
  if [ "$rc" -eq 0 ] && [ "$(head -n 1 "$f" | awk '{print $2 " " $3}')" = "schema-drift OK" ]; then
    pass "(a) clean report: exit 0, status file says OK"
  else
    fail "(a) clean report: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_check "$f"
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "schema-drift OK:"; then
    pass "(a) clean check: exit 0, OK line"
  else
    fail "(a) clean check: rc=$rc out=$out"
  fi
}

# --- (b) drift: report still exits 0, records DRIFT without a URL; check FAILs ---
{
  f="$WORKDIR/b/status"
  run_report "$f" 2 "$drift_diff"
  if [ "$rc" -eq 0 ] && grep -q "schema-drift DRIFT" "$f" && grep -q "Removed index" "$f" \
    && ! grep -q "postgresql://" "$f" && ! printf '%s' "$out" | grep -q "postgresql://" \
    && printf '%s' "$out" | grep -q "WARNING"; then
    pass "(b) drift report: exit 0, DRIFT recorded, warning printed, URL line dropped"
  else
    fail "(b) drift report: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_check "$f"
  if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q "schema-drift FAIL:.*state=DRIFT"; then
    pass "(b) drift check: exit 1, FAIL line"
  else
    fail "(b) drift check: rc=$rc out=$out"
  fi
}

# --- (c) a later clean report clears an earlier DRIFT record ---
{
  f="$WORKDIR/c/status"
  run_report "$f" 2 "$drift_diff"
  run_report "$f" 0 "No difference detected."
  run_check "$f"
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "schema-drift OK:" && ! grep -q "Removed index" "$f"; then
    pass "(c) clean report after drift: record cleared, check OK"
  else
    fail "(c) clear: rc=$rc out=$out file=$(cat "$f")"
  fi
}

# --- (d) check that could not run: ERROR, exit 0, no output text (may name the host) ---
{
  f="$WORKDIR/d/status"
  run_report "$f" 1 "Error: P1001 Can't reach database server at db.internal:5432"
  if [ "$rc" -eq 0 ] && grep -q "schema-drift ERROR" "$f" && ! grep -q "db.internal" "$f" \
    && ! printf '%s' "$out" | grep -q "db.internal"; then
    pass "(d) failed check: exit 0, ERROR recorded without the prisma error text"
  else
    fail "(d) failed check: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_check "$f"
  if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q "state=ERROR"; then
    pass "(d) ERROR check: exit 1"
  else
    fail "(d) ERROR check: rc=$rc out=$out"
  fi
}

# --- (e) no report yet: UNKNOWN, exit 0 ---
{
  run_check "$WORKDIR/e/missing"
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "schema-drift UNKNOWN:"; then
    pass "(e) no report: UNKNOWN, exit 0"
  else
    fail "(e) no report: rc=$rc out=$out"
  fi
}

# --- (f) unwritable status path: report still exits 0 and warns ---
{
  run_report "/dev/null/blocked/status" 2 "$drift_diff"
  if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "could not write"; then
    pass "(f) unwritable status file: exit 0, warning"
  else
    fail "(f) unwritable: rc=$rc out=$out"
  fi
}

# --- (g) garbled status file: FAIL, exit 1 ---
{
  f="$WORKDIR/g/status"
  mkdir -p "$WORKDIR/g"
  echo "garbage" > "$f"
  run_check "$f"
  if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q "state=unreadable"; then
    pass "(g) garbled status: FAIL, exit 1"
  else
    fail "(g) garbled: rc=$rc out=$out"
  fi
}

# --- (h) exit 2 without prisma diff markers is an ERROR, never DRIFT ---
{
  f="$WORKDIR/h/status"
  run_report "$f" 2 "usage: docker exec to db.internal:5432 failed"
  if [ "$rc" -eq 0 ] && grep -q "schema-drift ERROR" "$f" && ! grep -q "schema-drift DRIFT" "$f" \
    && ! grep -q "db.internal" "$f" && ! printf '%s' "$out" | grep -q "db.internal"; then
    pass "(h) exit 2 without diff markers: ERROR, raw text not stored"
  else
    fail "(h) exit 2 without markers: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_check "$f"
  if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q "state=ERROR"; then
    pass "(h) check: exit 1 on that ERROR"
  else
    fail "(h) check: rc=$rc out=$out"
  fi
}

# --- (i) ERROR keeps the prisma error code in the file and the step output ---
{
  f="$WORKDIR/i/status"
  run_report "$f" 1 "Error: P1000 Authentication failed against database server at db.internal:5432"
  if [ "$rc" -eq 0 ] && grep -q "schema-drift ERROR" "$f" && grep -q "P1000" "$f" \
    && printf '%s' "$out" | grep -q "P1000" \
    && ! grep -q "db.internal" "$f" && ! printf '%s' "$out" | grep -q "db.internal"; then
    pass "(i) ERROR records the prisma error code, no host"
  else
    fail "(i) error code: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_report "$f" 1 "boom without a code"
  if grep -q "exit 1" "$f" && ! grep -q "prisma error" "$f"; then
    pass "(i) ERROR without a prisma code: exit code only"
  else
    fail "(i) no code: file=$(cat "$f" 2>/dev/null)"
  fi
}

# --- (j) the container-side wait loop, driven end to end ---
# A fake docker that actually runs the inner `sh -c` script (the one the
# report hands to `docker compose exec ... api sh -c ...`), with a fake `npx`
# (migrate status pending until poll FAKE_OK_AT; migrate diff always reports
# a difference and records that it ran) and a no-op `sleep` that counts polls.
mkdir -p "$WORKDIR/bin2" "$WORKDIR/npxbin"
cat > "$WORKDIR/bin2/docker" <<'FAKE2'
#!/bin/sh
script=""
prev=""
for a in "$@"; do
  [ "$prev" = "-c" ] && script="$a"
  prev="$a"
done
if [ -z "$script" ]; then
  echo "fake docker: no -c script in: $*" >&2
  exit 9
fi
PATH="$NPX_DIR:$PATH" sh -c 'echo $$ > "$INNER_PID_FILE"; eval "$1"' sh "$script"
FAKE2
cat > "$WORKDIR/npxbin/npx" <<'FAKEN'
#!/bin/sh
case "$*" in
  *"migrate status"*)
    n=$(cat "$POLL_COUNT_FILE" 2>/dev/null || echo 0)
    n=$((n + 1))
    printf '%s' "$n" > "$POLL_COUNT_FILE"
    [ "$n" -ge "${FAKE_OK_AT:-999}" ] && exit 0
    if [ "$n" -gt 50 ]; then # a wait without a limit must fail, not hang
      kill "$(cat "$INNER_PID_FILE")"
      exit 1
    fi
    # what prisma 5 prints for the state under test
    case "${FAKE_STATUS:-running}" in
      running) echo "Following migration have failed:" ;;
      pending) echo "Following migrations have not yet been applied:" ;;
      hanging) exit 124 ;; # what `timeout` returns for a call it ended
      killed) exit 137 ;;  # ... and for one that ignored the first signal
      unreachable) echo "Error: P1001: Can't reach database server at \`db:5432\`" ;;
    esac
    exit 1
    ;;
  *"migrate diff"*)
    : > "$DIFF_RAN_FILE"
    if [ "${FAKE_STATUS:-running}" = "unreachable" ]; then
      echo "Error: P1001: Can't reach database server at \`db:5432\`"
      exit 1
    fi
    printf '%s\n' '[-] Removed index on columns (createdBy)'
    exit 2
    ;;
esac
exit 9
FAKEN
cat > "$WORKDIR/npxbin/sleep" <<'FAKES'
#!/bin/sh
printf 'x' >> "$SLEEP_LOG"
FAKES
# `timeout -k <grace> <limit> cmd...`: run cmd (macOS has no timeout).
cat > "$WORKDIR/npxbin/timeout" <<'FAKET'
#!/bin/sh
shift 3
exec "$@"
FAKET
# A clock that advances FAKE_TICK seconds per reading (0: it stands still).
cat > "$WORKDIR/npxbin/date" <<'FAKED'
#!/bin/sh
t=$(cat "$CLOCK_FILE" 2>/dev/null || echo 1000)
echo "$t"
echo $((t + ${FAKE_TICK:-0})) > "$CLOCK_FILE"
FAKED
chmod +x "$WORKDIR/bin2/docker" "$WORKDIR/npxbin/npx" "$WORKDIR/npxbin/sleep" "$WORKDIR/npxbin/date" "$WORKDIR/npxbin/timeout"

run_report_inner() { # <status file> <ok-at> [status kind] [clock tick]; sets rc, out
  rc=0
  out=$(PATH="$WORKDIR/bin2:$PATH" NPX_DIR="$WORKDIR/npxbin" DRIFT_STATUS_FILE="$1" \
    FAKE_OK_AT="$2" POLL_COUNT_FILE="$1.polls" DIFF_RAN_FILE="$1.diff" SLEEP_LOG="$1.sleep" \
    FAKE_STATUS="${3:-running}" FAKE_TICK="${4:-0}" CLOCK_FILE="$1.clock" INNER_PID_FILE="$1.pid" \
    DRIFT_WAIT_TRIES=3 sh "$REPORT") || rc=$?
}

# (j1) migrations never finish inside the wait: bounded wait, no diff, ERROR
# recorded (not DRIFT, not a verdict), exit 0, check FAILs on state=ERROR.
{
  f="$WORKDIR/j1/status"
  mkdir -p "$WORKDIR/j1"
  run_report_inner "$f" 999
  sleeps=$(wc -c < "$f.sleep" 2>/dev/null | tr -d ' ')
  if [ "$rc" -eq 0 ] \
    && grep -q "schema-drift ERROR" "$f" && grep -q "migrations not finished" "$f" \
    && grep -q "diff skipped" "$f" && ! grep -q "schema-drift DRIFT" "$f" \
    && ! printf '%s' "$out" | grep -q '^\[-\]' \
    && [ ! -e "$f.diff" ] && [ "${sleeps:-x}" = "3" ]; then
    pass "(j1) wait exhausted mid-migration: wait capped at DRIFT_WAIT_TRIES sleeps, diff skipped, ERROR not DRIFT"
  else
    fail "(j1) wait exhausted: rc=$rc sleeps=$sleeps out=$out file=$(cat "$f" 2>/dev/null)"
  fi
  run_check "$f"
  if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q "state=ERROR"; then
    pass "(j1) deferred record: check exits 1 with state=ERROR"
  else
    fail "(j1) deferred check: rc=$rc out=$out"
  fi
}

# (j2) migrations finish while waiting: the diff runs after the wait and its
# result is recorded normally (the deferral must not become unconditional).
{
  f="$WORKDIR/j2/status"
  mkdir -p "$WORKDIR/j2"
  run_report_inner "$f" 3
  if [ "$rc" -eq 0 ] && grep -q "schema-drift DRIFT" "$f" && grep -q "Removed index" "$f" \
    && [ -e "$f.diff" ]; then
    pass "(j2) wait ends while waiting: diff runs after the pending polls, DRIFT recorded"
  else
    fail "(j2) wait completes: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
}

# (j3) migrations listed as not yet applied are deferred like a running one.
{
  f="$WORKDIR/j3/status"
  mkdir -p "$WORKDIR/j3"
  run_report_inner "$f" 999 pending
  if [ "$rc" -eq 0 ] && grep -q "migrations not finished" "$f" && [ ! -e "$f.diff" ]; then
    pass "(j3) migrations not yet applied: deferred, diff skipped"
  else
    fail "(j3) not yet applied: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
}

# (j4) an unreachable database is not a migration: the prisma code is recorded.
{
  f="$WORKDIR/j4/status"
  mkdir -p "$WORKDIR/j4"
  run_report_inner "$f" 999 unreachable
  if [ "$rc" -eq 0 ] && grep -q "schema-drift ERROR" "$f" && grep -q "prisma error P1001" "$f" \
    && ! grep -q "migrations not finished" "$f" && ! grep -q "db:5432" "$f"; then
    pass "(j4) unreachable database: ERROR with the prisma code, not the deferral text"
  else
    fail "(j4) unreachable database: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
}

# (j5) slow polls: the clock ends the wait (3 tries x 3 s = 9 s) before the
# poll count does.
{
  f="$WORKDIR/j5/status"
  mkdir -p "$WORKDIR/j5"
  run_report_inner "$f" 999 running 5
  sleeps=$(wc -c < "$f.sleep" 2>/dev/null | tr -d ' ')
  if [ "$rc" -eq 0 ] && grep -q "migrations not finished" "$f" && [ "${sleeps:-x}" = "1" ]; then
    pass "(j5) slow polls: the wait ends on the clock, not on the poll count"
  else
    fail "(j5) slow polls: rc=$rc sleeps=$sleeps out=$out file=$(cat "$f" 2>/dev/null)"
  fi
}

# (j6) status calls that hang until their limit: no verdict, so no diff either.
for row in hanging:124 killed:137; do
  f="$WORKDIR/j6-${row%:*}/status"
  mkdir -p "$(dirname "$f")"
  run_report_inner "$f" 999 "${row%:*}"
  if [ "$rc" -eq 0 ] && grep -q "check could not run (exit ${row#*:})" "$f" && [ ! -e "$f.diff" ]; then
    pass "(j6) ${row%:*} status calls: ERROR with exit ${row#*:}, diff skipped"
  else
    fail "(j6) ${row%:*} status calls: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
done

# --- (k) exit 3 without the wait-exhausted marker is a plain ERROR ---
{
  f="$WORKDIR/k/status"
  run_report "$f" 3 $'[-] Removed index on columns (createdBy)\nsome other exit 3'
  if [ "$rc" -eq 0 ] && grep -q "schema-drift ERROR" "$f" \
    && grep -q "check could not run (exit 3)" "$f" && ! grep -q "schema-drift DRIFT" "$f"; then
    pass "(k) bare exit 3 with diff-like output: ERROR, not DRIFT and not the deferral text"
  else
    fail "(k) bare exit 3: rc=$rc out=$out file=$(cat "$f" 2>/dev/null)"
  fi
}

echo "passed=$pass_count failed=$fail_count"
[ "$fail_count" -eq 0 ]
