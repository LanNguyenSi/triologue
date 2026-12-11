#!/bin/sh
# Read-only schema drift report, run by the .relay.yml post_update step.
#
# Compares the live database with server/prisma/schema.prisma inside the api
# container (`prisma migrate diff ... --exit-code`: 0 = no difference,
# 2 = drift) and records the result in a durable status file that
# scripts/check-schema-drift.sh can turn into a log line from an optional,
# operator-installed cron entry; no reader of that log is known. The file is
# rewritten on every run, so a clean run replaces an earlier DRIFT record.
#
# This script always exits 0: a failing post_update step makes agent-relay
# roll the deploy back, and a rollback cannot repair a database.
#
# POSIX sh on purpose: agent-relay runs post_update steps with /bin/sh -c.
# Nothing here reads or writes secrets. The status file holds the diff text
# (schema object names) only when prisma exits 2; for any other failure it
# holds the exit code and the prisma error code (for example P1001) alone,
# because prisma connection errors can name the database host. Lines
# containing a URL are dropped from the diff as well.
#
# When the wait ends and the migrations are not finished, the diff is skipped:
# a diff taken mid-migration can show differences the migration would remove,
# so the run is recorded as ERROR ("migrations not finished"), never as a final
# DRIFT. prisma migrate status prints the same "have failed" text for a
# migration that is still running and for one that failed, so the record names
# both. Rerun the script (or deploy again) once the api has finished starting
# to get the verdict. Any other status failure (an unreachable database) goes
# on to the diff, whose error code is recorded.
#
# The wait ends after DRIFT_WAIT_TRIES polls or DRIFT_WAIT_TRIES x 3 seconds on
# the clock, whichever comes first (default: 90 s plus the poll under way), and
# `timeout` ends a hanging prisma call (30 s for a poll, 60 s for the diff; the
# record is then ERROR with exit 124, or 137 when it had to be killed). The relay
# kills any step past its 300 s step timeout and a killed post_update step rolls
# the deploy back: a migration that is merely slow must not time the step out.
# scripts/relay-config.test.sh fails when the wait and both limits together
# exceed the step timeout. A hanging docker command itself has no limit here.
#
# Environment:
#   DRIFT_STATUS_FILE  status file path (default: <repo>/backups/schema-drift.status)
#   DRIFT_MAX_LINES    diff lines kept in the status file (default 40)
#   DRIFT_WAIT_TRIES   migrate-status polls, 3 s apart, before the diff (default 30)
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATUS_FILE="${DRIFT_STATUS_FILE:-$ROOT/backups/schema-drift.status}"
MAX_LINES="${DRIFT_MAX_LINES:-40}"
WAIT_TRIES="${DRIFT_WAIT_TRIES:-30}"

ts="$(date -u +%FT%TZ)"

# The api container's entrypoint may still be applying migrations when this
# runs, so poll until none is pending (about 90 s at the default) before
# diffing. When the wait ends with migrations not finished, the inner check
# prints DRIFT-WAIT-EXHAUSTED and exits 3 instead of diffing: the live schema
# may be mid-change and a diff now could name objects the migration would still
# create, so it must not be recorded as a final DRIFT.
out="$(docker compose exec -T -e HOME=/tmp -e "DRIFT_WAIT_TRIES=$WAIT_TRIES" api sh -c '
  i=0
  start=$(date +%s)
  until st=$(timeout -k 5 30 npx prisma migrate status 2>&1); do
    rc=$?
    if [ "$i" -ge "$DRIFT_WAIT_TRIES" ] || [ $(($(date +%s) - start)) -ge $((DRIFT_WAIT_TRIES * 3)) ]; then
      case "$st" in
        *"have not yet been applied"* | *"have failed"*)
          echo DRIFT-WAIT-EXHAUSTED
          exit 3
          ;;
      esac
      # a status call that hung says nothing about the migrations: no diff
      case "$rc" in 124 | 137) exit "$rc" ;; esac
      break
    fi
    i=$((i+1))
    sleep 3
  done
  timeout -k 5 60 npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
' 2>&1)"
rc=$?

# DRIFT only when prisma exited 2 AND the output carries diff markers
# ("[+]", "[-]" or "[*]" at the start of a line); any other exit 2 (a usage
# error from sh or docker) is an ERROR, so its raw text is never stored.
body=""
case "$rc" in
  0)
    state="OK"
    ;;
  2)
    if printf '%s\n' "$out" | grep -Eq '^ *\[[-+*]\]'; then
      state="DRIFT"
      body="$(printf '%s\n' "$out" | grep -v '://' | head -n "$MAX_LINES")"
    else
      state="ERROR"
      body="check could not run (exit $rc)"
    fi
    ;;
  3)
    # Only the inner wait path (marker) defers; any other exit 3 is an ERROR.
    if printf '%s\n' "$out" | grep -qx 'DRIFT-WAIT-EXHAUSTED'; then
      state="ERROR"
      body="check deferred: migrations not finished when the wait ended (still running, or failed: see the api log); diff skipped, not a verdict (re-run the report once the api finished starting)"
    else
      state="ERROR"
      body="check could not run (exit $rc)"
    fi
    ;;
  *)
    state="ERROR"
    body="check could not run (exit $rc)"
    ;;
esac
# On ERROR keep the file sanitized but add the prisma error code (P1000,
# P1001, ...), which names neither host nor credential.
if [ "$state" = "ERROR" ]; then
  code="$(printf '%s\n' "$out" | grep -Eo 'P[0-9]{4}' | head -n 1)"
  [ -n "$code" ] && body="$body, prisma error $code"
fi

status_dir="$(dirname "$STATUS_FILE")"
tmp="$STATUS_FILE.tmp.$$"
if mkdir -p "$status_dir" 2>/dev/null && {
  printf '%s schema-drift %s\n' "$ts" "$state"
  [ -n "$body" ] && printf '%s\n' "$body"
  :
} > "$tmp" 2>/dev/null && mv "$tmp" "$STATUS_FILE" 2>/dev/null; then
  recorded="recorded in $STATUS_FILE"
else
  rm -f "$tmp" 2>/dev/null
  recorded="WARNING: could not write $STATUS_FILE"
fi

case "$state" in
  OK)
    echo "[drift-check] live database matches prisma/schema.prisma ($recorded)"
    ;;
  DRIFT)
    printf '%s\n' "$body"
    echo "[drift-check] WARNING: live database differs from prisma/schema.prisma (diff above; $recorded); the deploy continues"
    ;;
  *)
    echo "[drift-check] WARNING: $body ($recorded); the deploy continues"
    ;;
esac
exit 0
