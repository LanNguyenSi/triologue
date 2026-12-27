#!/usr/bin/env bash
# Backup for triologue: Postgres dump plus the uploads directory, safe against
# partial files.
#
# Dumps into a hidden temp file first and only publishes a validated dump,
# so a failed run never leaves a truncated or 0-byte .sql in backups/
# (root cause of the single empty dump from 2026-04-08: the Makefile's
# shell redirect created the file before pg_dump ran, then pg_dump failed).
# The uploads archive follows the same rule and is written next to the dump
# with the same timestamp:
#   <ts>.sql                 pg_dump
#   <ts>.uploads.tar.gz      the uploads directory (host bind mount)
# The dump ends with comment lines that hold a salted fingerprint of
# ENCRYPTION_KEY and INTEGRATION_ENCRYPTION_KEY (never a key), computed in the
# api container (scripts/dump-key-fingerprint.sh): scripts/restore.sh compares
# them with the keys of the installation it restores into. A fingerprint that
# cannot be computed is reported and does not stop the run. Nothing else needs
# the api container to be running.
# If the uploads archive fails the script exits non-zero (the dump, if valid,
# is still kept), skips the off-host copy and skips rotation, so a broken set
# never pushes a complete older set out. A file that changes, appears or
# vanishes while the uploads directory is being read is not such a failure:
# GNU tar signals it with exit 1, and once the archive passes `tar -tzf` it is
# published and the run logs that files changed during archiving. Exit 2 or
# above, and any non-zero exit of a tar that is not GNU tar (busybox and
# bsdtar reuse those codes for real errors), still fail the run.
#
# Optional off-host copy: set BACKUP_REMOTE_CMD to a shell command. After a
# fully successful local set it runs once as `sh -c "$BACKUP_REMOTE_CMD"
# backup-remote <sql> <uploads.tar.gz>`, so the command sees the two paths as
# "$@" (and BACKUP_TS in its environment), for example
#   BACKUP_REMOTE_CMD='scp "$@" backup@backup-host:/srv/triologue/'
# A non-zero exit of the command fails the run and skips rotation. Unset or
# empty: no off-host copy and rotation as before.
#
# Called by `make backup` and by the daily root cron job on VPS-02, installed
# in /etc/cron.d/triologue-backup:
#   17 3 * * * root /apps/triologue/scripts/backup.sh >> /var/log/triologue-backup.log 2>&1
set -euo pipefail
umask 077

# Anchored completion check shared with scripts/pre-deploy-backup.sh. CI
# runs `shellcheck scripts/*.sh` without -x, so the source path cannot be
# followed; the helper scripts/dump-complete.sh is checked as its own file
# by that same glob. Checked before sourcing so a missing helper is reported
# in this script's own style instead of a bare shell error from the source.
helper="$(dirname "$0")/dump-complete.sh"
if [ ! -r "$helper" ]; then
  echo "backup: helper $helper missing, refusing to run" >&2
  exit 1
fi
# shellcheck source=dump-complete.sh
# shellcheck disable=SC1091
. "$helper"
# Key fingerprint at the end of the dump: same reasoning, same two lines.
fp_helper="$(dirname "$0")/dump-key-fingerprint.sh"
fp_js="$(dirname "$0")/key-fingerprint.js"
if [ ! -r "$fp_helper" ]; then
  echo "backup: helper $fp_helper missing, refusing to run" >&2
  exit 1
fi
# shellcheck source=dump-key-fingerprint.sh
# shellcheck disable=SC1091
. "$fp_helper"

BACKUP_DIR="${BACKUP_DIR:-$(cd "$(dirname "$0")/.." && pwd)/backups}"
# Strip trailing slashes (a bare "/" stays) so the paths find prints start
# with "$BACKUP_DIR/", which the rotation's delete guard relies on.
while [ "$BACKUP_DIR" != "/" ] && [ "${BACKUP_DIR%/}" != "$BACKUP_DIR" ]; do
  BACKUP_DIR="${BACKUP_DIR%/}"
done
PG_CONTAINER="${PG_CONTAINER:-triologue-postgres}"
PG_USER="${PG_USER:-triologue_user}"
PG_DB="${PG_DB:-triologue}"
KEEP_FILES="${KEEP_FILES:-10}"
KEEP_DAYS="${KEEP_DAYS:-10}"
UPLOADS_DIR="${UPLOADS_DIR:-$(cd "$(dirname "$0")/.." && pwd)/server/uploads}"
API_CONTAINER="${API_CONTAINER:-triologue-api}"
BACKUP_REMOTE_CMD="${BACKUP_REMOTE_CMD:-}"

# Retention settings are validated before anything is written or deleted: a
# value rotation cannot use sensibly must stop the run here rather than let a
# typo delete the wrong files. KEEP_FILES must be a positive integer (capped
# at 100000), KEEP_DAYS a non-negative one capped at 36500 (0 is allowed:
# every set older than a day goes). An unset or empty setting already took the
# default above (${VAR:-10}) and is never rejected here. Leading zeros are
# accepted and read as decimal, so 08 means 8 and the value never meets bash's
# octal rules (a bare $((08 + 1)) is an error). The digit count of the value
# after leading zeros are stripped is checked BEFORE any arithmetic: a bare
# $((10#$VAR)) of a 19-digit value does not fail but wraps around (KEEP_DAYS
# to a negative number, which the age pass would hand to find -mtime and
# delete every backup), so an over-long value is refused as printed.
validate_retention() {
  # $1 variable name, $2 value as given, $3 min, $4 max, $5 wording of kind
  local name="$1" value="$2" min="$3" max="$4" kind="$5" norm
  case "$value" in
    '' | *[!0-9]*)
      echo "backup: $name must be a $kind integer ($min to $max), got '$value'" >&2
      return 1
      ;;
  esac
  norm="${value#"${value%%[!0]*}"}"
  norm="${norm:-0}"
  if [ "${#norm}" -gt 6 ]; then
    echo "backup: $name must be a $kind integer ($min to $max), got '$value'" >&2
    return 1
  fi
  norm=$((10#$norm))
  if [ "$norm" -lt "$min" ] || [ "$norm" -gt "$max" ]; then
    echo "backup: $name must be a $kind integer ($min to $max), got '$value'" >&2
    return 1
  fi
  printf '%s\n' "$norm"
}
KEEP_FILES="$(validate_retention KEEP_FILES "$KEEP_FILES" 1 100000 positive)" || exit 2
KEEP_DAYS="$(validate_retention KEEP_DAYS "$KEEP_DAYS" 0 36500 'non-negative')" || exit 2
echo "backup: retention KEEP_FILES=$KEEP_FILES KEEP_DAYS=$KEEP_DAYS"

ts="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# Reap stale temp files left behind by a SIGKILL'd run or a reboot mid-dump.
find "$BACKUP_DIR" -maxdepth 1 \( -name '.*.sql.tmp' -o -name '.*.tar.gz.tmp' \) -mtime +1 -delete
tmp="$BACKUP_DIR/.$ts.$$.sql.tmp"
out="$BACKUP_DIR/$ts.sql"
uploads_tmp="$BACKUP_DIR/.$ts.$$.uploads.tar.gz.tmp"
uploads_out="$BACKUP_DIR/$ts.uploads.tar.gz"

fp_tmp="$BACKUP_DIR/.$ts.$$.fp.sql.tmp"

cleanup() { rm -f "$tmp" "$fp_tmp" "$uploads_tmp"; }
trap cleanup EXIT

docker exec "$PG_CONTAINER" pg_dump --clean --if-exists -U "$PG_USER" "$PG_DB" > "$tmp"

# Validate before publishing: non-trivial size and pg_dump's completion marker.
size=$(wc -c < "$tmp" | tr -d ' ')
if [ "$size" -lt 1024 ]; then
  echo "backup: dump too small ($size bytes), refusing to keep it" >&2
  exit 1
fi
# The completion line must be a whole line and the file must end with it:
# only "--" comment lines, blank lines and the "\unrestrict <key>" line
# matching the dump's own "\restrict <key>" opener may follow the last
# completion line (scripts/dump-complete.sh, same rule as scripts/restore.sh
# applies before restoring). A substring match would keep a truncated dump
# whose table data merely contains the phrase, e.g. a chat message.
dump_rc=0
dump_is_complete "$tmp" || dump_rc=$?
if [ "$dump_rc" -ne 0 ]; then
  case "$dump_rc" in
    1) dump_why='it has no whole line "-- PostgreSQL database dump complete"' ;;
    3) dump_why='it opens with a \restrict line but has no matching \unrestrict line after the completion line: the file was cut before its end' ;;
    *) dump_why='it has content after its last completion line other than comments, blank lines and the matching \unrestrict line: the phrase was dumped data, or the file was cut after it' ;;
  esac
  echo "backup: dump is incomplete or corrupt ($dump_why), refusing to keep it" >&2
  exit 1
fi

# Key fingerprint, appended only to the validated dump and checked again
# inside the helper before it replaces the temp file. A failure is reported
# there and does not stop the run: the valid dump is published either way.
dump_append_key_fingerprint "$tmp" "$fp_tmp" "$API_CONTAINER" "$fp_js" "backup:" || true
size=$(wc -c < "$tmp" | tr -d ' ')

mv "$tmp" "$out"
echo "backup: wrote $out ($size bytes)"

# File archives. The uploads archive is written to a temp file, checked with
# tar -t and only then published; a failure is remembered (failed=1) so the
# run still reaches its end and exits non-zero there.
failed=0

# GNU tar exits 1 when a file changed, appeared or vanished while the archive
# was being read: what it wrote is a complete archive of everything it could
# read and `tar -t` reads it back, so for a live uploads directory that code
# is a warning, not a failure. Exit 2 or above is a real error (an unreadable
# file, a full disk). busybox tar and bsdtar reuse exit 1 for hard errors, so
# only GNU tar's exit 1 is forgiven, and the archive is still validated with
# `tar -tzf` before it is published either way. The tar exit code is captured
# into a variable rather than tested in an `&&` chain, so set -e cannot
# swallow it.
tar_is_gnu() {
  # grep without -q so it reads the whole banner (no early exit to race the
  # pipe's exit status under pipefail); the function returns grep's verdict.
  tar --version 2>/dev/null | grep -i 'GNU tar' > /dev/null
}

if [ ! -d "$UPLOADS_DIR" ]; then
  echo "backup: uploads archive of $UPLOADS_DIR failed, refusing to keep it" >&2
  rm -f "$uploads_tmp"
  failed=1
else
  uploads_rc=0
  tar -C "$UPLOADS_DIR" -czf "$uploads_tmp" . || uploads_rc=$?
  uploads_ok=0
  uploads_changed=0
  case "$uploads_rc" in
    0)
      if tar -tzf "$uploads_tmp" > /dev/null; then uploads_ok=1; fi
      ;;
    1)
      if tar_is_gnu && tar -tzf "$uploads_tmp" > /dev/null; then
        uploads_ok=1
        uploads_changed=1
      fi
      ;;
  esac
  if [ "$uploads_ok" -eq 1 ]; then
    mv "$uploads_tmp" "$uploads_out"
    size_up="$(wc -c < "$uploads_out" | tr -d ' ')"
    if [ "$uploads_changed" -eq 1 ]; then
      echo "backup: wrote $uploads_out ($size_up bytes); files changed while the uploads directory was archived"
    else
      echo "backup: wrote $uploads_out ($size_up bytes)"
    fi
  else
    echo "backup: uploads archive of $UPLOADS_DIR failed, refusing to keep it" >&2
    rm -f "$uploads_tmp"
    failed=1
  fi
fi

# Off-host copy only after a complete local set.
if [ "$failed" -eq 0 ] && [ -n "$BACKUP_REMOTE_CMD" ]; then
  if BACKUP_TS="$ts" sh -c "$BACKUP_REMOTE_CMD" backup-remote "$out" "$uploads_out"; then
    echo "backup: off-host copy done"
  else
    echo "backup: off-host copy command failed" >&2
    failed=1
  fi
fi

# A failed run keeps everything it has: rotating now could delete the last
# complete (or last uploaded) set in favour of a broken one.
if [ "$failed" -ne 0 ]; then
  echo "backup: FAILED, rotation skipped" >&2
  exit 1
fi

mtime_epoch() {
  # GNU stat first (-c fails on BSD/macOS, which then falls back to -f);
  # the reverse order breaks on GNU, where -f means filesystem status and succeeds.
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"
}

# Rotation: per file kind, keep at most KEEP_FILES files and nothing older than KEEP_DAYS days.
#
# The listing stays NUL-delimited from find to the inner loop (find -print0,
# printf '%s\t%s\0', sort -z, read -d ''), so it needs neither a parsed `ls`
# nor an `xargs rm`: names and paths are read whole even when a file name
# contains spaces, tabs or newlines, so no name is split into several entries.
# Each record is "<mtime><TAB><path>"; the path is read as the rest of the
# record, so tabs and spaces inside it survive. A file whose mtime cannot be
# read (it vanished between find and stat) is skipped, because an empty mtime
# field would shift the split, and rm only ever gets a path inside BACKUP_DIR.
# The two layers overlap on purpose: while the delete guard is in place, the
# skip alone changes no outcome; each one still stops the fragment by itself.
rotate() {
  local pattern="$1"
  local f path count=0
  # The mtime field is only there to sort by; the path is the rest of the record.
  while IFS=$'\t' read -r -d '' _ path; do
    count=$((count + 1))
    if [ "$count" -gt "$KEEP_FILES" ]; then
      case "$path" in
        "$BACKUP_DIR"/*) rm -f "$path" ;;
      esac
    fi
  done < <(
    find -L "$BACKUP_DIR" -maxdepth 1 -name "$pattern" -type f -print0 2>/dev/null |
      while IFS= read -r -d '' f; do
        m=$(mtime_epoch "$f") || continue
        case "$m" in ('' | *[!0-9]*) continue ;; esac
        printf '%s\t%s\0' "$m" "$f"
      done |
      sort -z -rn -k1,1
  )
  find "$BACKUP_DIR" -name "$pattern" -mtime +"$KEEP_DAYS" -delete
}
rotate '*.sql'
rotate '*.uploads.tar.gz'
# The api_data archive is no longer written (the api_data volume is gone), but
# hosts updated from an earlier release still have *.api_data.tar.gz files in
# backups/; keep rotating them so they age out under KEEP_DAYS and are dropped
# by KEEP_FILES. This line can go once every host has run past KEEP_DAYS days
# of new backups and no old api_data archive is left.
rotate '*.api_data.tar.gz'
# Count NUL terminators, not lines (a name may contain a newline), and do not
# let a find error (a symlink loop named *.sql) fail an otherwise good run.
kept=$({ find -L "$BACKUP_DIR" -maxdepth 1 -name '*.sql' -type f -print0 2>/dev/null || true; } | tr -dc '\000' | wc -c | tr -d ' ')
echo "backup: rotation done ($kept backups kept)"
