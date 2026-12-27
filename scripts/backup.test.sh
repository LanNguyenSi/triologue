#!/usr/bin/env bash
# Test driver for scripts/backup.sh. Uses a fake `docker` on PATH so no real
# postgres/container is needed. Run directly or via CI:
#   bash scripts/backup.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_SCRIPT="$SCRIPT_DIR/backup.sh"

WORKDIR="$(mktemp -d)"
FAKE_BIN="$WORKDIR/bin"
LOGS="$WORKDIR/logs"
mkdir -p "$FAKE_BIN" "$LOGS"

# Safety: never run the script under test against the real HOME.
export HOME="$WORKDIR/home"
mkdir -p "$HOME"
case "$HOME" in
  "$WORKDIR"/*) ;;
  *) echo "refusing to run: HOME is not inside the scratch dir" >&2; exit 2 ;;
esac

# Fixture for the file archive: an uploads directory on the host.
UPLOADS_FIXTURE="$WORKDIR/uploads"
mkdir -p "$UPLOADS_FIXTURE/sub"
echo "attachment one" > "$UPLOADS_FIXTURE/a.txt"
echo "attachment two" > "$UPLOADS_FIXTURE/sub/b.txt"
export UPLOADS_DIR="$UPLOADS_FIXTURE"
export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
export FAKE_HANG_DONE="$WORKDIR/hang.done"
export FAKE_CAT_STARTED="$WORKDIR/cat.started"
export FAKE_CAT_RELEASE="$WORKDIR/cat.release"

fail_count=0
pass_count=0

pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# A realistic pg_dump 15.18 tail: the completion marker sits exactly 5 lines
# from EOF because of the trailing \unrestrict block newer pg_dump versions
# emit ("--" separator, blank line, \unrestrict line, trailing blank). This
# is the exact shape that left the old `tail -n 5` marker check with zero
# margin, and that a `tail -n 4` regression must still catch as a marker hit
# while a broader window (or a whole-file grep) does. The matching
# \restrict/\unrestrict pair (one key, opener near the top) is what real
# pg_dump 15 writes and what the anchored check pairs.
valid_dump_body() {
  local i
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234\n'
  printf -- '-- some SQL statements here\n'
  for i in $(seq 1 50); do
    printf -- 'INSERT INTO t VALUES (%d);\n' "$i"
  done
  printf -- '-- PostgreSQL database dump complete\n'
  printf -- '--\n'
  printf -- '\n'
  printf -- '\\unrestrict deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234\n'
  printf -- '\n'
}

# Write the valid dump body to a fixture file; the fake docker cats it back
# rather than re-embedding it into a heredoc.
write_valid_fixture() {
  valid_dump_body > "$WORKDIR/valid_dump.sql"
}

write_fake_docker() {
  local mode="$1"
  cat > "$FAKE_BIN/docker" <<EOF
#!/usr/bin/env bash
mode="$mode"
echo "\$*" >> "\$FAKE_DOCKER_LOG"
# \`docker exec -i <container> node - make\` is the key fingerprint call. It
# runs the real derivation script (the stub's stdin) with local node and the
# test keys as the environment of the api container, so the rule under test
# is not reimplemented here. FAKE_KEYS_MODE: ok, down (container not running),
# nodefail (node exits non-zero), garbage (exits 0 with an unexpected answer),
# extra (the right two lines and a third one), swapped (the two lines in the
# other order), dupenc and dupint (the line of one key twice),
# badform1 and badform2 (the right variable, a fingerprint of the wrong form),
# blockfile (the scratch path next to the dump is a dangling symlink, so the
# write to it fails, which stands for a full disk), hang (the call does not
# answer: it ends after 4 s on its own, which it records in FAKE_HANG_DONE, so
# only a time limit that stops it earlier leaves that file absent), stuck (the
# same for 12 s, and it ignores TERM, so only the KILL after the limit ends it).
if [ "\$1" = exec ] && [ "\$2" = -i ] && [ "\$4" = node ]; then
  case "\${FAKE_KEYS_MODE:-ok}" in
    ok) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" exec node "\$@" ;;
    down) echo "Error response from daemon: container \$3 is not running" >&2; exit 1 ;;
    hang) trap 'trap - TERM; kill -TERM \$\$' TERM; sleep 4 >/dev/null 2>&1 & wait "\$!"; : > "\$FAKE_HANG_DONE"; exit 1 ;;
    stuck) trap '' TERM; sleep 12 >/dev/null 2>&1 & wait "\$!"; : > "\$FAKE_HANG_DONE"; exit 1 ;;
    nodefail) cat > /dev/null; echo "key-fingerprint: failed" >&2; exit 1 ;;
    garbage) cat > /dev/null; echo "hello"; exit 0 ;;
    extra) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@"; echo "-- one more comment line"; exit 0 ;;
    swapped) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@" | awk '{a[NR]=\$0} END{for(i=NR;i>0;i--)print a[i]}'; exit 0 ;;
    dupenc) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@" | sed -n '1p;1p'; exit 0 ;;
    dupint) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@" | sed -n '2p;2p'; exit 0 ;;
    badform1) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@" | sed '1s/ scrypt=.*/ scrypt=zz/'; exit 0 ;;
    badform2) shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" node "\$@" | sed '2s/ scrypt=.*/ scrypt=zz/'; exit 0 ;;
    blockfile)
      for t in "\$BACKUP_DIR"/.*.sql.tmp; do [ -f "\$t" ] && ln -s /nonexistent-dir-of-the-test/fp "\${t%.sql.tmp}.fp.sql.tmp"; done
      shift 4; ENCRYPTION_KEY="\${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="\${FAKE_INTEGRATION_KEY-}" exec node "\$@" ;;
  esac
fi
# Everything that is not the key fingerprint call is the pg_dump call.
case "\$mode" in
  fail)
    echo "pg_dump: fatal error" >&2
    exit 1
    ;;
  empty)
    exit 0
    ;;
  no_marker)
    printf -- '-- PostgreSQL database dump\n'
    for i in \$(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "\$i"; done
    exit 0
    ;;
  valid)
    cat "$WORKDIR/valid_dump.sql"
    exit 0
    ;;
  *)
    echo "unknown fake docker mode: \$mode" >&2
    exit 2
    ;;
esac
EOF
  chmod +x "$FAKE_BIN/docker"
}

# Fake cat and mv for the key fingerprint path only: with FAKE_CAT_CUT=1 a cat
# of the hidden dump temp file silently delivers a cut copy (exit 0), and with
# FAKE_MV_FAIL=1 an mv of the extended copy (.fp.sql.tmp) fails. Every other
# call goes to the real tool.
cat > "$FAKE_BIN/cat" <<'STUB'
#!/bin/sh
real=/bin/cat
[ -x "$real" ] || real=/usr/bin/cat
if [ "${FAKE_CAT_CUT:-0}" = 1 ] && [ "$#" = 1 ]; then
  case "$1" in */.*.sql.tmp) exec head -c 600 "$1" ;; esac
fi
# FAKE_CAT_HANG=1: the copy of the dump into the extended file starts, says so
# in FAKE_CAT_STARTED and stays open until FAKE_CAT_RELEASE exists, so a signal
# can arrive while the extended copy is being written.
if [ "${FAKE_CAT_HANG:-0}" = 1 ] && [ "$#" = 1 ]; then
  case "$1" in
    */.*.sql.tmp)
      "$real" "$1"
      : > "$FAKE_CAT_STARTED"
      while [ ! -e "$FAKE_CAT_RELEASE" ]; do sleep 0.1; done
      exit 0 ;;
  esac
fi
exec "$real" "$@"
STUB
cat > "$FAKE_BIN/mv" <<'STUB'
#!/bin/sh
real=/bin/mv
[ -x "$real" ] || real=/usr/bin/mv
if [ "${FAKE_MV_FAIL:-0}" = 1 ]; then
  case "$1" in *.fp.sql.tmp) echo "mv: stub failure" >&2; exit 1 ;; esac
fi
exec "$real" "$@"
STUB
chmod +x "$FAKE_BIN/cat" "$FAKE_BIN/mv"

run_backup() {
  local backup_dir="$1"
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$backup_dir" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$BACKUP_SCRIPT"
}

# --- (a) docker failure -> exit 1, no .sql published, no .tmp left ---
{
  d="$WORKDIR/case_a"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker fail
  rc=0
  run_backup "$d" >/dev/null 2>&1 || rc=$?
  sql_count=$(find "$d" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')
  tmp_count=$(find "$d" -maxdepth 1 -name '.*.tmp' | wc -l | tr -d ' ')
  if [ "$rc" -ne 0 ] && [ "$sql_count" -eq 0 ] && [ "$tmp_count" -eq 0 ]; then
    pass "(a) docker failure -> exit 1, no .sql, no .tmp"
  else
    fail "(a) docker failure: rc=$rc sql_count=$sql_count tmp_count=$tmp_count"
  fi
}

# --- (b) empty output -> refused ---
{
  d="$WORKDIR/case_b"
  mkdir -p "$d"
  write_fake_docker empty
  rc=0
  run_backup "$d" >/dev/null 2>&1 || rc=$?
  sql_count=$(find "$d" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')
  if [ "$rc" -ne 0 ] && [ "$sql_count" -eq 0 ]; then
    pass "(b) empty output -> refused"
  else
    fail "(b) empty output: rc=$rc sql_count=$sql_count"
  fi
}

# --- (c) output without completion marker -> refused ---
{
  d="$WORKDIR/case_c"
  mkdir -p "$d"
  write_fake_docker no_marker
  rc=0
  run_backup "$d" >/dev/null 2>&1 || rc=$?
  sql_count=$(find "$d" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')
  if [ "$rc" -ne 0 ] && [ "$sql_count" -eq 0 ]; then
    pass "(c) output without completion marker -> refused"
  else
    fail "(c) output without completion marker: rc=$rc sql_count=$sql_count"
  fi
}

# --- (d) valid dump (with trailing \unrestrict line after marker) -> published, perms 0600 ---
{
  d="$WORKDIR/case_d"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  rc=0
  run_backup "$d" >/dev/null 2>&1 || rc=$?
  sql_file=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
  if [ "$rc" -eq 0 ] && [ -n "$sql_file" ]; then
    # GNU stat first (-c fails on BSD/macOS, which then falls back to -f);
    # the reverse order breaks on GNU, where -f means filesystem status and succeeds.
    perms=$(stat -c '%a' "$sql_file" 2>/dev/null || stat -f '%Lp' "$sql_file" 2>/dev/null)
    if [ "$perms" = "600" ]; then
      pass "(d) valid dump -> published with 0600 perms"
    else
      fail "(d) valid dump published but perms=$perms (want 600)"
    fi
  else
    fail "(d) valid dump: rc=$rc sql_file='$sql_file'"
  fi
}

# --- (e) rotation keeps KEEP_FILES newest ---
{
  d="$WORKDIR/case_e"
  mkdir -p "$d"
  # Seed 5 pre-existing .sql files with distinct mtimes, oldest first.
  for i in 1 2 3 4 5; do
    f="$d/2020010${i}_000000.sql"
    echo "seed $i" > "$f"
    touch -t "20200101010${i}" "$f"
  done
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=3 KEEP_DAYS=3650 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  remaining=$(find "$d" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')
  # 5 seeded + 1 new = 6, KEEP_FILES=3 -> 3 newest survive (the new one plus
  # the two most recently seeded).
  newest_seed_gone=1
  [ -f "$d/2020010101_000000.sql" ] && newest_seed_gone=0
  if [ "$rc" -eq 0 ] && [ "$remaining" -eq 3 ] && [ "$newest_seed_gone" -eq 1 ]; then
    pass "(e) rotation keeps KEEP_FILES newest"
  else
    fail "(e) rotation: rc=$rc remaining=$remaining (want 3), oldest-seed-gone=$newest_seed_gone"
  fi
}

count_files() { find "$1" -maxdepth 1 -name "$2" | wc -l | tr -d ' '; }
perms_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1" 2>/dev/null; }

# Seed N old sets (sql + uploads archive) with distinct, old mtimes.
seed_sets() {
  local dir="$1" n="$2" i f
  for i in $(seq 1 "$n"); do
    for kind in sql uploads.tar.gz; do
      f="$dir/2020010${i}_000000.$kind"
      echo "seed $i" > "$f"
      touch -t "20200101010${i}" "$f"
    done
  done
}

# Seed N old *.api_data.tar.gz files (the archives an earlier release wrote;
# backup.sh no longer writes them but still rotates them out).
seed_old_api_data() {
  local dir="$1" n="$2" i f
  for i in $(seq 1 "$n"); do
    f="$dir/2020010${i}_000000.api_data.tar.gz"
    echo "seed $i" > "$f"
    touch -t "20200101010${i}" "$f"
  done
}

# --- (f) valid run -> sql + uploads archives, 0600, right content ---
{
  d="$WORKDIR/case_f"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  rc=0
  run_backup "$d" >/dev/null 2>&1 || rc=$?
  up=$(find "$d" -maxdepth 1 -name '*.uploads.tar.gz' | head -1)
  da_count=$(count_files "$d" '*.api_data.tar.gz')
  if [ "$rc" -eq 0 ] && [ -n "$up" ] \
    && tar -tzf "$up" | grep -q 'sub/b.txt' \
    && [ "$(perms_of "$up")" = "600" ] \
    && [ "$da_count" -eq 0 ]; then
    pass "(f) valid run -> uploads archive with content, 0600, no api_data archive written"
  else
    fail "(f) valid run archives: rc=$rc up='$up' da_count=$da_count"
  fi
}

# --- (g) uploads dir missing -> non-zero, no uploads archive, no tmp, rotation skipped ---
{
  d="$WORKDIR/case_g"
  mkdir -p "$d"
  seed_sets "$d" 4
  write_valid_fixture
  write_fake_docker valid
  rc=0
  UPLOADS_DIR="$WORKDIR/does-not-exist" PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=1 KEEP_DAYS=3650 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  up_count=$(count_files "$d" '*.uploads.tar.gz')
  tmp_count=$(count_files "$d" '.*.tmp')
  # 4 seeded uploads archives remain (no rotation), none new.
  if [ "$rc" -ne 0 ] && [ "$up_count" -eq 4 ] && [ "$tmp_count" -eq 0 ]; then
    pass "(g) uploads failure -> exit non-zero, nothing published for uploads, rotation skipped"
  else
    fail "(g) uploads failure: rc=$rc up=$up_count tmp=$tmp_count"
  fi
}

# --- (j) rotation keeps KEEP_FILES newest of each live archive kind ---
{
  d="$WORKDIR/case_j"
  mkdir -p "$d"
  seed_sets "$d" 5
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=3 KEEP_DAYS=3650 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 3 ] || ok=0
    [ -f "$d/20200101_000000.$kind" ] && ok=0
  done
  if [ "$rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(j) rotation keeps KEEP_FILES newest of each archive kind"
  else
    fail "(j) archive rotation: rc=$rc ok=$ok"
  fi
}

# --- (k) rotation by age removes old archives of the live kinds ---
{
  d="$WORKDIR/case_k"
  mkdir -p "$d"
  seed_sets "$d" 2
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=50 KEEP_DAYS=30 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 1 ] || ok=0
  done
  if [ "$rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(k) KEEP_DAYS removes old archives of every kind"
  else
    fail "(k) age rotation: rc=$rc ok=$ok"
  fi
}

# --- (j2) rotation still removes old *.api_data.tar.gz files (count and age) ---
# backup.sh no longer writes an api_data archive, but the rotation line for
# them stays so the files an earlier release left behind go away. Rows: the
# count pass keeps KEEP_FILES newest, the age pass drops everything old, and
# either run succeeds (a leftover api_data file is never required).
{
  ok=1
  detail=""
  # count pass: 4 old api_data archives, KEEP_FILES=2, nothing old enough to
  # drop by age -> the 2 newest survive, the oldest goes.
  d="$WORKDIR/case_j2_count"
  mkdir -p "$d"
  seed_old_api_data "$d" 4
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=2 KEEP_DAYS=3650 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  da_count=$(count_files "$d" '*.api_data.tar.gz')
  [ "$rc" -eq 0 ] || { ok=0; detail="$detail count-rc=$rc"; }
  [ "$da_count" -eq 2 ] || { ok=0; detail="$detail count-da=$da_count"; }
  [ -f "$d/20200101_000000.api_data.tar.gz" ] && { ok=0; detail="$detail count-oldest-kept"; }
  # age pass: 3 old api_data archives, KEEP_FILES=50 but KEEP_DAYS=30 -> all
  # age out (nothing new is written for that kind).
  d="$WORKDIR/case_j2_age"
  mkdir -p "$d"
  seed_old_api_data "$d" 3
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=50 KEEP_DAYS=30 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  da_count=$(count_files "$d" '*.api_data.tar.gz')
  [ "$rc" -eq 0 ] || { ok=0; detail="$detail age-rc=$rc"; }
  [ "$da_count" -eq 0 ] || { ok=0; detail="$detail age-da=$da_count"; }
  if [ "$ok" -eq 1 ]; then
    pass "(j2) rotation removes old api_data archives by count and by age, run still succeeds"
  else
    fail "(j2) old api_data rotation:$detail"
  fi
}

# --- (l) off-host hook set -> called once after success with the new set, rotation still runs ---
{
  d="$WORKDIR/case_l"
  mkdir -p "$d"
  seed_sets "$d" 4
  write_valid_fixture
  write_fake_docker valid
  hook_log="$WORKDIR/hook_l.log"
  : > "$hook_log"
  # shellcheck disable=SC2016  # the hook text must reach sh -c unexpanded
  hook='for f in "$@"; do [ -s "$f" ] || exit 9; done; printf "%s\n" "$BACKUP_TS" "$@" >> "'"$hook_log"'"'
  rc=0
  BACKUP_REMOTE_CMD="$hook" PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=2 KEEP_DAYS=3650 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  calls=$(grep -c '^[0-9]\{8\}_[0-9]\{6\}$' "$hook_log" || true)
  args=$(grep -c '/20[0-9]\{6\}_[0-9]\{6\}\.\(sql\|uploads\.tar\.gz\)$' "$hook_log" || true)
  old_gone=1
  [ -f "$d/20200101_000000.sql" ] && old_gone=0
  if [ "$rc" -eq 0 ] && [ "$calls" -eq 1 ] && [ "$args" -eq 2 ] && [ "$old_gone" -eq 1 ]; then
    pass "(l) BACKUP_REMOTE_CMD called once with the two new files, then rotation runs"
  else
    fail "(l) off-host hook: rc=$rc calls=$calls args=$args old_gone=$old_gone"
  fi
}

# --- (m) off-host hook fails -> non-zero, local set kept, rotation skipped ---
{
  d="$WORKDIR/case_m"
  mkdir -p "$d"
  seed_sets "$d" 4
  write_valid_fixture
  write_fake_docker valid
  rc=0
  BACKUP_REMOTE_CMD='exit 7' PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=1 KEEP_DAYS=0 \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  ok=1
  for kind in sql uploads.tar.gz; do
    # 4 seeded + 1 new, nothing deleted even with KEEP_FILES=1 and KEEP_DAYS=0.
    [ "$(count_files "$d" "*.$kind")" -eq 5 ] || ok=0
  done
  if [ "$rc" -ne 0 ] && [ "$ok" -eq 1 ]; then
    pass "(m) failing off-host command -> exit non-zero, nothing rotated away"
  else
    fail "(m) failing off-host command: rc=$rc ok=$ok"
  fi
}

# --- (n) archive failure -> off-host command is not called ---
{
  d="$WORKDIR/case_n"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  hook_marker="$WORKDIR/hook_n.called"
  rc=0
  UPLOADS_DIR="$WORKDIR/does-not-exist" BACKUP_REMOTE_CMD='touch "'"$hook_marker"'"' PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 0 ] && [ ! -e "$hook_marker" ]; then
    pass "(n) incomplete local set -> off-host command not called"
  else
    fail "(n) hook after failed archive: rc=$rc marker_exists=$([ -e "$hook_marker" ] && echo yes || echo no)"
  fi
}

# --- (o) hook unset or empty -> default behaviour, exit 0, nothing extra ---
{
  d="$WORKDIR/case_o"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  rc_unset=0
  run_backup "$d" >/dev/null 2>&1 || rc_unset=$?
  rc_empty=0
  BACKUP_REMOTE_CMD='' run_backup "$d" >/dev/null 2>&1 || rc_empty=$?
  if [ "$rc_unset" -eq 0 ] && [ "$rc_empty" -eq 0 ]; then
    pass "(o) hook unset or empty -> backup succeeds as before"
  else
    fail "(o) hook unset/empty: rc_unset=$rc_unset rc_empty=$rc_empty"
  fi
}

# --- (p) API_CONTAINER selects the key fingerprint call, and no archive call ---
{
  d="$WORKDIR/case_p"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  : > "$FAKE_DOCKER_LOG"
  rc=0
  API_CONTAINER=my-api run_backup "$d" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ] \
    && grep -q '^exec -i my-api node - make$' "$FAKE_DOCKER_LOG" \
    && ! grep -q ' tar -C ' "$FAKE_DOCKER_LOG"; then
    pass "(p) API_CONTAINER is honoured for the key fingerprint call, and no api tar archive is requested"
  else
    fail "(p) api container selection: rc=$rc log=$(cat "$FAKE_DOCKER_LOG")"
  fi
}

# --- (q) uploads tar that exits 0 but writes a non-tar file -> refused ---
{
  d="$WORKDIR/case_q"
  mkdir -p "$d" "$WORKDIR/faketar"
  real_tar="$(command -v tar)"
  # Only the uploads call (tar -C <dir> -czf <file> .) is corrupted; every
  # other tar call (tar -t for validation, tar --version for the GNU check)
  # goes to the real tar.
  cat > "$WORKDIR/faketar/tar" <<TAREOF
#!/usr/bin/env bash
if [ "\$1" = -C ] && [ "\$3" = -czf ] && [ "\$4" != - ]; then
  printf 'not a tar archive\n' > "\$4"
  exit 0
fi
exec "$real_tar" "\$@"
TAREOF
  chmod +x "$WORKDIR/faketar/tar"
  write_valid_fixture
  write_fake_docker valid
  rc=0
  PATH="$WORKDIR/faketar:$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$BACKUP_SCRIPT" >/dev/null 2>&1 || rc=$?
  up_count=$(count_files "$d" '*.uploads.tar.gz')
  tmp_count=$(count_files "$d" '.*.tmp')
  if [ "$rc" -ne 0 ] && [ "$up_count" -eq 0 ] && [ "$tmp_count" -eq 0 ]; then
    pass "(q) corrupt uploads archive -> refused"
  else
    fail "(q) corrupt uploads archive: rc=$rc up=$up_count tmp=$tmp_count"
  fi
}

# --- (r) uploads tar exit code and tar kind: only GNU tar's exit 1 is a warning ---
# A file that changed, appeared or vanished while the uploads directory is read
# makes GNU tar exit 1; the archive it wrote is complete for `tar -t`, so it is
# published and the run continues (off-host copy and rotation run) with a note
# that files changed. Exit 2 or above is a real error, and busybox/bsdtar reuse
# exit 1 for hard errors, so those still fail the run. One table, one row per
# combination of (tar kind, exit code, archive readable?). Each row runs with
# two old uploads sets seeded, KEEP_FILES=1 and an off-host hook, so an accepted
# archive shows up as the hook having been called once and rotation having run
# afterwards (both seeded old uploads archives gone); a refused one keeps both
# seeds and calls neither. The last column is the changed-files note the run
# must log: 1 only for the accepted GNU exit 1, 0 for every other row.
{
  ok=1
  detail=""
  real_tar="$(command -v tar)"
  i=0
  # row: label | gnu|other | rc | valid(1/0) | accept|refuse | changed-note(1/0)
  while IFS='|' read -r label kind rc valid want note; do
    i=$((i + 1))
    [ -n "$label" ] || continue
    case "$kind" in
      gnu) banner='tar (GNU tar) 1.35' ;;
      other) banner='tar (BusyBox) 1.36.1 (multicall)' ;;
    esac
    d="$WORKDIR/case_r$i"
    fd="$WORKDIR/faketar_r$i"
    mkdir -p "$d" "$fd"
    cat > "$fd/tar" <<TAREOF
#!/usr/bin/env bash
if [ "\$1" = --version ]; then
  echo "$banner"
  exit 0
fi
if [ "\$1" = -C ] && [ "\$3" = -czf ] && [ "\$4" != - ]; then
  if [ "$valid" = 1 ]; then
    "$real_tar" -C "\$2" -czf "\$4" .
  else
    printf 'not a tar archive\n' > "\$4"
  fi
  exit $rc
fi
exec "$real_tar" "\$@"
TAREOF
    chmod +x "$fd/tar"
    seed_sets "$d" 2
    write_valid_fixture
    write_fake_docker valid
    hook_marker="$WORKDIR/hook_r$i.called"
    rm -f "$hook_marker"
    rc=0
    BACKUP_REMOTE_CMD='touch "'"$hook_marker"'"' PATH="$fd:$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=1 KEEP_DAYS=3650 \
      "$BACKUP_SCRIPT" >"$WORKDIR/run_r$i.log" 2>&1 < /dev/null || rc=$?
    up_new=$(find "$d" -maxdepth 1 -name '*.uploads.tar.gz' ! -name '2020*' | wc -l | tr -d ' ')
    tmp_count=$(count_files "$d" '.*.tmp')
    hook_called=0; [ -e "$hook_marker" ] && hook_called=1
    changed_note=0; grep -q 'files changed while the uploads directory was archived' "$WORKDIR/run_r$i.log" && changed_note=1
    old_up=$(find "$d" -maxdepth 1 -name '2020*.uploads.tar.gz' | wc -l | tr -d ' ')
    if [ "$want" = accept ]; then
      { [ "$rc" -eq 0 ] && [ "$up_new" -eq 1 ] && [ "$tmp_count" -eq 0 ] && [ "$hook_called" -eq 1 ] && [ "$old_up" -eq 0 ]; } \
        || { ok=0; detail="$detail [$label rc=$rc up_new=$up_new tmp=$tmp_count hook=$hook_called old_up=$old_up]"; }
    else
      { [ "$rc" -eq 1 ] && [ "$up_new" -eq 0 ] && [ "$tmp_count" -eq 0 ] && [ "$hook_called" -eq 0 ] && [ "$old_up" -eq 2 ]; } \
        || { ok=0; detail="$detail [$label rc=$rc up_new=$up_new tmp=$tmp_count hook=$hook_called old_up=$old_up]"; }
    fi
    if [ "$changed_note" -ne "$note" ]; then
      ok=0; detail="$detail [$label changed-note=$changed_note want=$note]"
    fi
  done <<'ROWS'
gnu exit 1 readable archive|gnu|1|1|accept|1
gnu exit 1 unreadable archive|gnu|1|0|refuse|0
gnu exit 2 readable archive|gnu|2|1|refuse|0
busybox exit 1 readable archive|other|1|1|refuse|0
busybox exit 0 readable archive|other|0|1|accept|0
ROWS
  if [ "$ok" -eq 1 ]; then
    pass "(r) uploads archive: GNU tar exit 1 published with a changed-files note; exit 2 and a non-GNU exit 1 refused"
  else
    fail "(r) uploads tar exit-code matrix:$detail"
  fi
}

# --- retention validation helpers ---
# Directory state an untouched run must not change: the names present and the
# directory mode (a run chmods BACKUP_DIR to 700).
dir_state() {
  find "$1" -maxdepth 1 -print | sort
  perms_of "$1"
}

# A dir whose contents show whether the script got to work at all: one stale
# temp file older than a day (the stale-tmp reap deletes it), one old set per
# kind (rotation deletes it) and a mode of 755 (the run would chmod it to 700).
seed_evidence_dir() {
  local d="$1" f kind
  mkdir -p "$d"
  chmod 755 "$d"
  f="$d/.20200101_000000.sql.tmp"
  echo "stale" > "$f"
  touch -t 202001010100 "$f"
  for kind in sql uploads.tar.gz; do
    f="$d/20200101_000000.$kind"
    echo "seed" > "$f"
    touch -t 202001010100 "$f"
  done
}

# Run the script with the given VAR=value settings plus the usual fakes. Sets
# run_rc, run_log and docker_calls (lines the fake docker logged, 0 when the
# script stopped before the dump). The log goes to its own subdirectory so a
# case that watches the scratch dir does not see it.
run_with_settings() {
  local d="$1"
  shift
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log"
  run_rc=0
  PATH="$FAKE_BIN:$PATH" env BACKUP_DIR="$d" "$@" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$BACKUP_SCRIPT" >"$run_log" 2>&1 || run_rc=$?
  docker_calls=$(grep -c . "$FAKE_DOCKER_LOG" || true)
}

# N sets with the current mtime: only the KEEP_FILES count can reduce them,
# the KEEP_DAYS age pass leaves files this new alone.
seed_fresh_sets() {
  local dir="$1" n="$2" i kind f
  for i in $(seq 1 "$n"); do
    for kind in sql uploads.tar.gz; do
      f="$dir/$(printf '202401%02d_000000' "$i").$kind"
      echo "seed $i" > "$f"
    done
  done
}

# --- (t) invalid KEEP_FILES -> non-zero before the dump, the mkdir and any delete ---
{
  ok=1
  detail=""
  i=0
  for bad in 0 -1 abc 1.5 "1 2"; do
    i=$((i + 1))
    d="$WORKDIR/case_t$i"
    seed_evidence_dir "$d"
    before=$(dir_state "$d")
    run_with_settings "$d" KEEP_FILES="$bad" KEEP_DAYS=3650
    [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail KEEP_FILES=$bad:rc=$run_rc"; }
    grep -q "KEEP_FILES must be a positive integer" "$run_log" \
      || { ok=0; detail="$detail KEEP_FILES=$bad:message"; }
    [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail KEEP_FILES=$bad:docker_calls=$docker_calls"; }
    [ "$(dir_state "$d")" = "$before" ] || { ok=0; detail="$detail KEEP_FILES=$bad:dir-changed"; }
  done
  if [ "$ok" -eq 1 ]; then
    pass "(t) KEEP_FILES 0, -1, abc, 1.5 and '1 2' -> non-zero naming KEEP_FILES, docker untouched, dir untouched"
  else
    fail "(t) invalid KEEP_FILES:$detail"
  fi
}

# --- (u) invalid KEEP_DAYS -> same; negative counts even though 0 would be valid ---
{
  ok=1
  detail=""
  i=0
  for bad in -1 abc 1.5 "1 2"; do
    i=$((i + 1))
    d="$WORKDIR/case_u$i"
    seed_evidence_dir "$d"
    before=$(dir_state "$d")
    run_with_settings "$d" KEEP_FILES=3 KEEP_DAYS="$bad"
    [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail KEEP_DAYS=$bad:rc=$run_rc"; }
    grep -q "KEEP_DAYS must be a non-negative integer" "$run_log" \
      || { ok=0; detail="$detail KEEP_DAYS=$bad:message"; }
    [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail KEEP_DAYS=$bad:docker_calls=$docker_calls"; }
    [ "$(dir_state "$d")" = "$before" ] || { ok=0; detail="$detail KEEP_DAYS=$bad:dir-changed"; }
  done
  if [ "$ok" -eq 1 ]; then
    pass "(u) KEEP_DAYS -1, abc, 1.5 and '1 2' -> non-zero naming KEEP_DAYS, docker untouched, dir untouched"
  else
    fail "(u) invalid KEEP_DAYS:$detail"
  fi
}

# --- (v) KEEP_DAYS=0 is valid: rotation runs and keeps the fresh set ---
{
  d="$WORKDIR/case_v"
  mkdir -p "$d"
  seed_sets "$d" 2
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=50 KEEP_DAYS=0
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 1 ] || ok=0
  done
  grep -q 'retention KEEP_FILES=50 KEEP_DAYS=0' "$run_log" || ok=0
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(v) KEEP_DAYS=0 accepted -> everything older than a day rotated away, fresh set kept"
  else
    fail "(v) KEEP_DAYS=0: rc=$run_rc ok=$ok out=$(cat "$run_log")"
  fi
}

# --- (w) empty KEEP_FILES and KEEP_DAYS mean unset -> the default 10 wins ---
{
  d="$WORKDIR/case_w"
  mkdir -p "$d"
  seed_fresh_sets "$d" 12
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES= KEEP_DAYS=
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 10 ] || ok=0
  done
  grep -q 'retention KEEP_FILES=10 KEEP_DAYS=10' "$run_log" || ok=0
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(w) empty KEEP_FILES and KEEP_DAYS -> default 10 per kind (13 sets become 10)"
  else
    fail "(w) empty retention settings: rc=$run_rc ok=$ok counts=$(for k in sql uploads.tar.gz; do printf '%s=%s ' "$k" "$(count_files "$d" "*.$k")"; done) out=$(cat "$run_log")"
  fi
}

# --- (x) leading zeros are accepted and read as decimal (08 means 8) ---
{
  d="$WORKDIR/case_x"
  mkdir -p "$d"
  seed_fresh_sets "$d" 10
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=08 KEEP_DAYS=0010
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 8 ] || ok=0
  done
  grep -q 'retention KEEP_FILES=8 KEEP_DAYS=10' "$run_log" || ok=0
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(x) KEEP_FILES=08 and KEEP_DAYS=0010 accepted as decimal 8 and 10"
  else
    fail "(x) leading zeros: rc=$run_rc ok=$ok out=$(cat "$run_log")"
  fi
}

# --- (y) BACKUP_DIR with spaces rotates by count, nothing sees a path fragment ---
{
  spaced="$WORKDIR/backup dir with spaces"
  mkdir -p "$spaced"
  seed_sets "$spaced" 5
  write_valid_fixture
  write_fake_docker valid
  : > "$FAKE_DOCKER_LOG"
  outside_before=$(find "$WORKDIR" -maxdepth 1 -print | grep -v "^$spaced$" | sort)
  run_with_settings "$spaced" KEEP_FILES=3 KEEP_DAYS=3650
  ok=1
  for kind in sql uploads.tar.gz; do
    # 5 seeded + 1 new, keep 3 newest: the oldest seed goes, the newest stays.
    [ "$(count_files "$spaced" "*.$kind")" -eq 3 ] || ok=0
    [ -f "$spaced/20200101_000000.$kind" ] && ok=0
    [ -f "$spaced/20200105_000000.$kind" ] || ok=0
  done
  outside_after=$(find "$WORKDIR" -maxdepth 1 -print | grep -v "^$spaced$" | sort)
  [ "$outside_after" = "$outside_before" ] || ok=0
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(y) BACKUP_DIR with spaces -> KEEP_FILES newest of each kind survive, nothing else touched"
  else
    fail "(y) spaced BACKUP_DIR: rc=$run_rc ok=$ok out=$(cat "$run_log") state=$(find "$spaced" -maxdepth 1 -print | sort)"
  fi
}

# --- (z) rotation keeps the newest by mtime, not by name ---
# The names run opposite to the mtimes here, so an implementation that ordered
# the listing by name would keep 20200103 and delete 20200101.
{
  d="$WORKDIR/case_z"
  mkdir -p "$d"
  i=0
  for kind in sql uploads.tar.gz; do
    for n in 1 2 3; do
      f="$d/2020010${n}_000000.$kind"
      echo "seed $n" > "$f"
      # name 01 gets the newest mtime (01:03), name 03 the oldest (01:01)
      i=$((4 - n))
      touch -t "20200101010${i}" "$f"
    done
  done
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=3 KEEP_DAYS=3650
  ok=1
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 3 ] || ok=0
    [ -f "$d/20200101_000000.$kind" ] || ok=0
    [ -f "$d/20200102_000000.$kind" ] || ok=0
    [ -f "$d/20200103_000000.$kind" ] && ok=0
  done
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(z) rotation orders by mtime, so the file with the oldest mtime goes even when its name is newest"
  else
    fail "(z) mtime ordering: rc=$run_rc ok=$ok state=$(find "$d" -maxdepth 1 -name '*.sql' | sort)"
  fi
}

# --- (aa) over-long or over-cap values are refused before any work, with the
# value shown as given (not a wrapped one); the upper caps themselves are accepted ---
{
  ok=1
  detail=""
  i=0
  for bad in 9999999999999999999 9223372036854775808 18446744073709551616 36501; do
    i=$((i + 1))
    d="$WORKDIR/case_aa_days$i"
    seed_evidence_dir "$d"
    before=$(dir_state "$d")
    run_with_settings "$d" KEEP_FILES=3 KEEP_DAYS="$bad"
    [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail KEEP_DAYS=$bad:rc=$run_rc"; }
    grep -q "KEEP_DAYS must be a non-negative integer" "$run_log" \
      || { ok=0; detail="$detail KEEP_DAYS=$bad:message"; }
    grep -qF "'$bad'" "$run_log" \
      || { ok=0; detail="$detail KEEP_DAYS=$bad:value-as-given"; }
    [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail KEEP_DAYS=$bad:docker_calls=$docker_calls"; }
    [ "$(dir_state "$d")" = "$before" ] || { ok=0; detail="$detail KEEP_DAYS=$bad:dir-changed"; }
  done
  j=0
  for bad in 18446744073709551617 100001; do
    j=$((j + 1))
    d="$WORKDIR/case_aa_files$j"
    seed_evidence_dir "$d"
    before=$(dir_state "$d")
    run_with_settings "$d" KEEP_FILES="$bad" KEEP_DAYS=3650
    [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail KEEP_FILES=$bad:rc=$run_rc"; }
    grep -q "KEEP_FILES must be a positive integer" "$run_log" \
      || { ok=0; detail="$detail KEEP_FILES=$bad:message"; }
    grep -qF "'$bad'" "$run_log" \
      || { ok=0; detail="$detail KEEP_FILES=$bad:value-as-given"; }
    [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail KEEP_FILES=$bad:docker_calls=$docker_calls"; }
    [ "$(dir_state "$d")" = "$before" ] || { ok=0; detail="$detail KEEP_FILES=$bad:dir-changed"; }
  done
  d="$WORKDIR/case_aa_bounds"
  mkdir -p "$d"
  seed_sets "$d" 2
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=100000 KEEP_DAYS=36500
  if [ "$run_rc" -eq 0 ] && grep -q 'retention KEEP_FILES=100000 KEEP_DAYS=36500' "$run_log"; then
    for kind in sql uploads.tar.gz; do
      # 2 seeded + 1 new: the caps keep every file, nothing is rotated away.
      [ "$(count_files "$d" "*.$kind")" -eq 3 ] || { ok=0; detail="$detail bounds:$kind"; }
    done
  else
    ok=0
    detail="$detail bounds:rc=$run_rc"
  fi
  if [ "$ok" -eq 1 ]; then
    pass "(aa) KEEP_DAYS 19-digit/overflow/36501 and KEEP_FILES 19-digit/100001 refused with the value as given, dir and docker untouched; caps 100000 and 36500 accepted"
  else
    fail "(aa) retention overflow and caps:$detail"
  fi
}

# --- (bb) a file name with a newline rotates whole: the NUL-delimited listing
# never splits it into fragments, so an unrelated file in the script's cwd
# whose name looks like one of those fragments survives ---
{
  d="$WORKDIR/case_bb"
  cwd_dir="$WORKDIR/case_bb_cwd"
  mkdir -p "$d" "$cwd_dir"
  # The crafted name is "a<newline>1<tab>victim<newline>.sql". With a
  # newline-delimited pipeline its single record would be read as three:
  # "mtime<tab>a", "1<tab>victim" and ".sql"; the second hands the path
  # "victim" to rm, relative to the script's cwd. The run below therefore
  # has case_bb_cwd as its cwd and a sentinel "victim" inside it.
  crafted_name="$(printf 'a\n1\tvictim\n.sql')"
  crafted="$d/$crafted_name"
  echo crafted > "$crafted"
  touch -t 202001010100 "$crafted"
  seed_sets "$d" 3
  write_valid_fixture
  write_fake_docker valid
  echo sentinel > "$cwd_dir/victim"
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log_bb"
  run_rc=0
  ( cd "$cwd_dir" && PATH="$FAKE_BIN:$PATH" env BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
      KEEP_FILES=2 KEEP_DAYS=36500 "$BACKUP_SCRIPT" ) >"$run_log" 2>&1 || run_rc=$?
  ok=1
  [ "$run_rc" -eq 0 ] || { ok=0; detail="rc=$run_rc"; }
  if [ ! -f "$cwd_dir/victim" ] || [ "$(cat "$cwd_dir/victim")" != "sentinel" ]; then
    ok=0
    detail="$detail victim-gone-or-changed"
  fi
  # The crafted file is the oldest .sql, so KEEP_FILES=2 must delete it whole.
  [ -e "$crafted" ] && { ok=0; detail="$detail crafted-still-there"; }
  for kind in sql uploads.tar.gz; do
    # 3 seeded + 1 new, keep 2 newest: the newest seed survives, the oldest goes.
    [ "$(count_files "$d" "*.$kind")" -eq 2 ] || { ok=0; detail="$detail count-$kind=$(count_files "$d" "*.$kind")"; }
    [ -f "$d/20200103_000000.$kind" ] || { ok=0; detail="$detail newest-seed-$kind-gone"; }
    [ -f "$d/20200101_000000.$kind" ] && { ok=0; detail="$detail oldest-seed-$kind-kept"; }
  done
  if [ "$ok" -eq 1 ]; then
    pass "(bb) file name with a newline rotates whole, sentinel 'victim' in the cwd survives"
  else
    fail "(bb) newline file name rotation: $detail out=$(cat "$run_log")"
  fi
}

# --- (cc) BACKUP_DIR given as a symlink rotates by count through the link ---
{
  real="$WORKDIR/case_cc_real"
  link="$WORKDIR/case_cc_link"
  mkdir -p "$real"
  ln -s "$real" "$link"
  seed_sets "$real" 5
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$link" KEEP_FILES=3 KEEP_DAYS=36500
  ok=1
  detail=""
  for kind in sql uploads.tar.gz; do
    # 5 seeded + 1 new through the link, keep 3 newest: without -L on the
    # rotation find the symlink is not followed and nothing is rotated.
    [ "$(count_files "$real" "*.$kind")" -eq 3 ] || { ok=0; detail="$detail count-$kind=$(count_files "$real" "*.$kind")"; }
    [ -f "$real/20200101_000000.$kind" ] && { ok=0; detail="$detail oldest-$kind-kept"; }
    [ -f "$real/20200105_000000.$kind" ] || { ok=0; detail="$detail newest-seed-$kind-gone"; }
  done
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(cc) BACKUP_DIR as a symlink -> count rotation deletes through the link"
  else
    fail "(cc) symlinked BACKUP_DIR: rc=$run_rc $detail out=$(cat "$run_log")"
  fi
}

# --- (dd) leading zeros are stripped before the digit count: a long
# zero-padded valid value is accepted, a long zero-padded over-cap value is
# refused with the value as given ---
{
  ok=1
  detail=""
  d="$WORKDIR/case_dd_ok"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=0000000000000000000005 KEEP_DAYS=00000000000000000000036500
  [ "$run_rc" -eq 0 ] || { ok=0; detail="$detail ok-rc=$run_rc"; }
  grep -q "retention KEEP_FILES=5 KEEP_DAYS=36500" "$run_log" || { ok=0; detail="$detail ok-retention-line"; }
  d="$WORKDIR/case_dd_bad"
  seed_evidence_dir "$d"
  before=$(dir_state "$d")
  run_with_settings "$d" KEEP_FILES=3 KEEP_DAYS=0000000000000000000036501
  [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail bad-rc=$run_rc"; }
  grep -q "0000000000000000000036501" "$run_log" || { ok=0; detail="$detail bad-value-as-given"; }
  [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail bad-docker=$docker_calls"; }
  [ "$(dir_state "$d")" = "$before" ] || { ok=0; detail="$detail bad-dir-changed"; }
  if [ "$ok" -eq 1 ]; then
    pass "(dd) zero-padded KEEP_FILES=...05 accepted as 5; zero-padded KEEP_DAYS=...36501 refused as given"
  else
    fail "(dd) zero-padded retention values:$detail out=$(cat "$run_log")"
  fi
}

# --- (ee) a file whose mtime cannot be read is skipped instead of shifting
# the "<mtime><TAB><path>" split: with an empty mtime field a path containing
# a tab would be cut at the tab and its tail removed relative to the cwd ---
{
  d="$WORKDIR/case_ee"
  cwd_dir="$WORKDIR/case_ee_cwd"
  stub_bin="$WORKDIR/case_ee_bin"
  mkdir -p "$d" "$cwd_dir" "$stub_bin"
  real_stat=$(command -v stat)
  cat > "$stub_bin/stat" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in *RACE*) exit 1 ;; esac
done
exec "$real_stat" "\$@"
EOF
  chmod +x "$stub_bin/stat"
  crafted="$d/$(printf 'x\tRACE.sql')"
  echo crafted > "$crafted"
  seed_sets "$d" 2
  write_valid_fixture
  write_fake_docker valid
  echo sentinel > "$cwd_dir/RACE.sql"
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log_ee"
  run_rc=0
  ( cd "$cwd_dir" && PATH="$stub_bin:$FAKE_BIN:$PATH" env BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
      KEEP_FILES=1 KEEP_DAYS=36500 "$BACKUP_SCRIPT" ) >"$run_log" 2>&1 || run_rc=$?
  ok=1
  detail=""
  [ "$run_rc" -eq 0 ] || { ok=0; detail="rc=$run_rc"; }
  if [ ! -f "$cwd_dir/RACE.sql" ] || [ "$(cat "$cwd_dir/RACE.sql")" != "sentinel" ]; then
    ok=0
    detail="$detail cwd-sentinel-gone"
  fi
  [ -e "$crafted" ] || { ok=0; detail="$detail unreadable-mtime-file-deleted"; }
  if [ "$ok" -eq 1 ]; then
    pass "(ee) a file whose mtime cannot be read is skipped; the cwd sentinel survives"
  else
    fail "(ee) unreadable mtime with a tab in the path:$detail out=$(cat "$run_log")"
  fi
}

# --- (ff) a symlink loop named *.sql does not fail a good run, and the kept
# count counts files, not lines ---
{
  d="$WORKDIR/case_ff"
  mkdir -p "$d"
  ln -s loop.sql "$d/loop.sql"
  printf 'n\n' > "$d/$(printf 'n\nl.sql')"
  touch -t 202001010100 "$d/$(printf 'n\nl.sql')"
  seed_sets "$d" 2
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d" KEEP_FILES=5 KEEP_DAYS=36500
  if [ "$run_rc" -eq 0 ] && grep -q "rotation done (4 backups kept)" "$run_log"; then
    pass "(ff) symlink loop named *.sql: exit 0; kept count 4 with a newline-named file"
  else
    fail "(ff) symlink loop: rc=$run_rc out=$(cat "$run_log")"
  fi
}

# --- (gg) a BACKUP_DIR with a trailing slash still rotates by count (find
# prints "dir/x", and the delete guard matches "$BACKUP_DIR"/*) ---
{
  d="$WORKDIR/case_gg"
  mkdir -p "$d"
  seed_sets "$d" 4
  write_valid_fixture
  write_fake_docker valid
  run_with_settings "$d/" KEEP_FILES=2 KEEP_DAYS=36500
  ok=1
  detail=""
  for kind in sql uploads.tar.gz; do
    [ "$(count_files "$d" "*.$kind")" -eq 2 ] || { ok=0; detail="$detail count-$kind=$(count_files "$d" "*.$kind")"; }
  done
  if [ "$run_rc" -eq 0 ] && [ "$ok" -eq 1 ]; then
    pass "(gg) BACKUP_DIR with a trailing slash -> count rotation still runs"
  else
    fail "(gg) trailing-slash BACKUP_DIR: rc=$run_rc $detail out=$(cat "$run_log")"
  fi
}

# --- (hh) anchored completion check (scripts/dump-complete.sh): the dump
# must be complete at its end. Refused: the phrase only inside a comment or
# inside data with no whole completion line, a data line (quoting the phrase)
# after the last completion line, a \restrict opener without its matching
# \unrestrict line, a mismatched key, the right \unrestrict key with extra
# characters after it. Published: the matching pair, also when the COPY data
# contains the completion line as its own line (the check must anchor on the
# LAST whole completion line, not the first). ---
{
  ok=1
  detail=""
  hh_key=deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234
  write_fake_docker valid
  i=0
  for shape in phrase_in_comment phrase_in_data data_after_marker restrict_unpaired restrict_wrong_key unrestrict_extra marker_in_copy_data pair_ok; do
    i=$((i + 1))
    d="$WORKDIR/case_hh$i"
    mkdir -p "$d"
    {
      printf -- '-- PostgreSQL database dump\n'
      case "$shape" in
        phrase_in_comment)
          # The completion line quoted inside a comment: an unanchored match
          # exists, no whole line does, and every line passes the trailing
          # filter, so only the -x anchors refuse this.
          printf -- '-- a chat message quoted: -- PostgreSQL database dump complete\n'
          for n in $(seq 1 40); do
            printf -- '-- padding comment line %02d for the 1024 byte size floor\n' "$n"
          done
          ;;
        phrase_in_data)
          printf -- 'COPY messages (content) FROM stdin;\n'
          printf -- 'chat message: PostgreSQL database dump complete\n'
          printf -- '\\.\n'
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          ;;
        data_after_marker)
          printf -- '\\restrict %s\n' "$hh_key"
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          printf -- '-- PostgreSQL database dump complete\n'
          printf -- 'INSERT INTO t VALUES (51);\n'
          printf -- '-- quoted completion line: -- PostgreSQL database dump complete\n'
          printf -- '--\n\n\\unrestrict %s\n\n' "$hh_key"
          ;;
        restrict_unpaired)
          printf -- '\\restrict %s\n' "$hh_key"
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          printf -- '-- PostgreSQL database dump complete\n--\n\n\n'
          ;;
        restrict_wrong_key)
          printf -- '\\restrict %s\n' "$hh_key"
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          printf -- '-- PostgreSQL database dump complete\n--\n\n\\unrestrict otherkey0000\n\n'
          ;;
        unrestrict_extra)
          # The right key plus one extra character: only an exact whole-line
          # match with the dump's own \unrestrict line publishes this.
          printf -- '\\restrict %s\n' "$hh_key"
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          printf -- '-- PostgreSQL database dump complete\n--\n\n\\unrestrict %sX\n\n' "$hh_key"
          ;;
        marker_in_copy_data)
          # COPY data that contains the completion line as its own line,
          # then the real marker: the anchor is the LAST whole completion
          # line, so this dump is complete at its end and must be published.
          printf -- '\\restrict %s\n' "$hh_key"
          for n in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$n"; done
          printf -- 'COPY messages (content) FROM stdin;\n'
          printf -- '-- PostgreSQL database dump complete\n'
          printf -- '\\.\n'
          printf -- '-- PostgreSQL database dump complete\n'
          printf -- '--\n\n\\unrestrict %s\n\n' "$hh_key"
          ;;
        pair_ok)
          valid_dump_body
          ;;
      esac
    } > "$WORKDIR/valid_dump.sql"
    rc=0
    run_backup "$d" >/dev/null 2>&1 || rc=$?
    sql_count=$(count_files "$d" '*.sql')
    tmp_count=$(count_files "$d" '.*.tmp')
    case "$shape" in
      pair_ok | marker_in_copy_data)
        { [ "$rc" -eq 0 ] && [ "$sql_count" -eq 1 ]; } \
          || { ok=0; detail="$detail $shape:rc=$rc sql=$sql_count"; }
        ;;
      *)
        { [ "$rc" -ne 0 ] && [ "$sql_count" -eq 0 ]; } \
          || { ok=0; detail="$detail $shape:rc=$rc sql=$sql_count"; }
        ;;
    esac
    [ "$tmp_count" -eq 0 ] || { ok=0; detail="$detail $shape:tmp=$tmp_count"; }
  done
  if [ "$ok" -eq 1 ]; then
    pass "(hh) phrase in comment or data only, data after the last completion line, unpaired, mismatched or trailing-extra \\restrict/\\unrestrict refused; matching pair published, also with the phrase as a COPY data line"
  else
    fail "(hh) anchored completion check:$detail"
  fi
}

# --- (ii) the rotation delete guard: a fake find (used only for the rotation
# listing call, the first -print0 call; every other find goes to the real
# one) emits a path outside BACKUP_DIR among the *.sql records; KEEP_FILES=1
# must reach the guard with it, and rm must never see it ---
{
  d="$WORKDIR/case_ii"
  outside_dir="$WORKDIR/case_ii_outside"
  fake_find_dir="$WORKDIR/case_ii_find"
  mkdir -p "$d" "$outside_dir" "$fake_find_dir"
  victim="$outside_dir/victim.sql"
  echo sentinel > "$victim"
  touch -t 202001010100 "$victim"
  real_find="$(command -v find)"
  # Only the rotation listings and the kept-count listing pass -print0 to
  # find; the extra victim path is emitted for the very first one (the
  # rotation of *.sql), which is the call the guard protects.
  cat > "$fake_find_dir/find" <<FFEOF
#!/usr/bin/env bash
print0=
for a in "\$@"; do
  [ "\$a" = "-print0" ] && { print0=1; break; }
done
if [ -z "\$print0" ]; then
  exec "$real_find" "\$@"
fi
n=0
[ -f "\$FAKE_FIND_N" ] && n=\$(cat "\$FAKE_FIND_N")
n=\$((n + 1))
echo "\$n" > "\$FAKE_FIND_N"
rc=0
"$real_find" "\$@" || rc=\$?
if [ "\$n" -eq 1 ]; then printf '%s\0' "\$FAKE_FIND_VICTIM"; fi
exit "\$rc"
FFEOF
  chmod +x "$fake_find_dir/find"
  write_valid_fixture
  write_fake_docker valid
  run_log="$LOGS/run_log_ii"
  run_rc=0
  PATH="$fake_find_dir:$FAKE_BIN:$PATH" \
    env BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x KEEP_FILES=1 KEEP_DAYS=36500 \
    FAKE_FIND_N="$WORKDIR/case_ii_findn" FAKE_FIND_VICTIM="$victim" \
    "$BACKUP_SCRIPT" >"$run_log" 2>&1 || run_rc=$?
  ok=1
  detail=""
  [ "$run_rc" -eq 0 ] || { ok=0; detail="$detail rc=$run_rc"; }
  if [ ! -f "$victim" ] || [ "$(cat "$victim")" != "sentinel" ]; then
    ok=0
    detail="$detail victim-outside-backup-dir-deleted-or-changed"
  fi
  # Normal end of a run: rotation ran and kept the fresh set.
  grep -q 'rotation done (1 backups kept)' "$run_log" || { ok=0; detail="$detail no-rotation-done-line"; }
  if [ "$ok" -eq 1 ]; then
    pass "(ii) a path outside BACKUP_DIR in the rotation listing never reaches rm; the run finishes normally"
  else
    fail "(ii) rotation delete guard:$detail out=$(cat "$run_log")"
  fi
}

# --- (jj) missing helper: the script copied alone into a scratch dir
# (without scripts/dump-complete.sh next to it) must fail with its own
# fatal message before any work, not with a bare shell error from sourcing ---
{
  d="$WORKDIR/case_jj"
  mkdir -p "$d"
  lonely_dir="$WORKDIR/case_jj_lonely"
  mkdir -p "$lonely_dir"
  cp "$BACKUP_SCRIPT" "$lonely_dir/backup.sh"
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log_jj"
  run_rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$lonely_dir/backup.sh" >"$run_log" 2>&1 || run_rc=$?
  docker_calls=$(grep -c . "$FAKE_DOCKER_LOG" || true)
  ok=1
  detail=""
  [ "$run_rc" -ne 0 ] || { ok=0; detail="$detail rc=$run_rc"; }
  grep -q '^backup: helper .* missing, refusing to run' "$run_log" \
    || { ok=0; detail="$detail no-fatal-message"; }
  [ -z "$(find "$d" -mindepth 1 -print)" ] || { ok=0; detail="$detail dir-not-empty"; }
  [ "$docker_calls" -eq 0 ] || { ok=0; detail="$detail docker_calls=$docker_calls"; }
  if [ "$ok" -eq 1 ]; then
    pass "(jj) missing helper -> non-zero with 'backup: helper ... missing', no dump attempt, nothing written"
  else
    fail "(jj) missing helper:$detail out=$(cat "$run_log")"
  fi
}

# --- key fingerprint at the end of the dump (scripts/dump-key-fingerprint.sh,
# scripts/key-fingerprint.js). The fake docker runs the real derivation script
# with local node and the test keys below as the api container's environment.
# Made-up values, recognisable on purpose: the scan below looks for them in
# every output and file of the run.
KEY_A='unit-test-ENCRYPTION-key-0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
KEY_B='unit-test-INTEGRATION-key-9f8e7d6c5b4a39281706f5e4d3c2b1a0'
FP_RE_ENC='^-- triologue-key-fingerprint v1 ENCRYPTION_KEY (not-set|salt=[0-9a-f]{32} scrypt=[0-9a-f]{64})$'
FP_RE_INT='^-- triologue-key-fingerprint v1 INTEGRATION_ENCRYPTION_KEY (not-set|salt=[0-9a-f]{32} scrypt=[0-9a-f]{64})$'
# The anchored completion check, the same helper the script under test uses.
# shellcheck source=dump-complete.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/dump-complete.sh"
sha256_hex() { printf '%s' "$1" | node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(0)).digest("hex"))'; }
# Lines after the last completion line that look like fingerprint records.
fp_lines_of() { grep -- '^-- triologue-key-fingerprint ' "$1" || true; }
# A run with keys in the fake api container: $1 dir, rest = VAR=value pairs.
run_backup_keys() {
  local dir="$1"
  shift
  env "$@" PATH="${RUN_PATH:-$FAKE_BIN:$PATH}" BACKUP_DIR="$dir" PG_CONTAINER=x PG_USER=x PG_DB=x "$BACKUP_SCRIPT"
}
# A directory with the tools of the scripts under test, found through the real
# PATH, and without `timeout`: a host without it. A run with PATH="$FAKE_BIN:$NO_TIMEOUT_BIN"
# does not find it; the stubs in $FAKE_BIN come first.
NO_TIMEOUT_BIN="$WORKDIR/bin-no-timeout"
mkdir -p "$NO_TIMEOUT_BIN"
for tool in sh bash env date mkdir chmod find rm wc tr sed grep head tail tar gzip cut sort stat awk ls dirname basename mktemp sleep touch cmp cat mv cp ln node perl id uname readlink tee xargs seq kill; do
  tool_path="$(command -v "$tool" 2>/dev/null || true)"
  case "$tool_path" in /*) ln -s "$tool_path" "$NO_TIMEOUT_BIN/$tool" ;; esac
done

# --- (kk) the published dump ends with one record per key, or "not-set", whole
# dump still complete, original content untouched in front, 0600; no key value
# in any output or file of the run (also not SHA-256 of a key, which the
# server uses as a cipher key), and nothing key-like on any recorded docker
# call. Rows: ENCRYPTION_KEY, INTEGRATION_ENCRYPTION_KEY as given to the api
# container -> expected record form per key. An empty key counts as not set. ---
{
  ok=1
  detail=""
  write_valid_fixture
  write_fake_docker valid
  i=0
  while IFS='|' read -r enc int want_enc want_int; do
    i=$((i + 1))
    d="$WORKDIR/case_kk$i"
    mkdir -p "$d"
    : > "$FAKE_DOCKER_LOG"
    run_log="$LOGS/run_log_kk$i"
    rc=0
    run_backup_keys "$d" FAKE_ENCRYPTION_KEY="$enc" FAKE_INTEGRATION_KEY="$int" >"$run_log" 2>&1 || rc=$?
    sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
    if ! { [ "$rc" -eq 0 ] && [ -n "$sql" ]; }; then ok=0; detail="$detail row$i:rc=$rc sql=$sql"; continue; fi
    dump_is_complete "$sql" || { ok=0; detail="$detail row$i:not-complete"; }
    [ "$(perms_of "$sql")" = 600 ] || { ok=0; detail="$detail row$i:perms"; }
    # The original dump is the prefix of the published one.
    orig_size=$(wc -c < "$WORKDIR/valid_dump.sql" | tr -d ' ')
    head -c "$orig_size" "$sql" | cmp -s - "$WORKDIR/valid_dump.sql" || { ok=0; detail="$detail row$i:prefix"; }
    [ "$(fp_lines_of "$sql" | wc -l | tr -d ' ')" = 2 ] || { ok=0; detail="$detail row$i:count"; }
    fp_l1="$(fp_lines_of "$sql" | sed -n 1p)"
    fp_l2="$(fp_lines_of "$sql" | sed -n 2p)"
    grep -Eq "$FP_RE_ENC" <<< "$fp_l1" || { ok=0; detail="$detail row$i:enc-form"; }
    grep -Eq "$FP_RE_INT" <<< "$fp_l2" || { ok=0; detail="$detail row$i:int-form"; }
    grep -q "$want_enc" <<< "$fp_l1" || { ok=0; detail="$detail row$i:enc-want-$want_enc"; }
    grep -q "$want_int" <<< "$fp_l2" || { ok=0; detail="$detail row$i:int-want-$want_int"; }
    grep -q 'key fingerprints recorded' "$run_log" || { ok=0; detail="$detail row$i:no-note"; }
    # The size the run reports is the size of the dump it published.
    grep -qF "backup: wrote $sql ($(wc -c < "$sql" | tr -d ' ') bytes)" "$run_log" || { ok=0; detail="$detail row$i:size-in-message"; }
    # AC3: the key values, and the SHA-256 of each key, are in no file and no
    # recorded call of the whole run (published files, temp files, logs).
    if grep -rlaF -e "$KEY_A" -e "$KEY_B" -e "$(sha256_hex "$KEY_A")" -e "$(sha256_hex "$KEY_B")" "$WORKDIR" >/dev/null 2>&1; then
      ok=0
      detail="$detail row$i:key-material-in-files($(grep -rlaF -e "$KEY_A" -e "$KEY_B" -e "$(sha256_hex "$KEY_A")" -e "$(sha256_hex "$KEY_B")" "$WORKDIR" | tr '\n' ' '))"
    fi
  done <<ROWS
$KEY_A|$KEY_B|scrypt=|scrypt=
$KEY_A||scrypt=|not-set
|$KEY_B|not-set|scrypt=
||not-set|not-set
ROWS
  if [ "$ok" -eq 1 ]; then
    pass "(kk) dump ends with a record per key (fingerprint or not-set), stays complete, prefix intact, 0600, no key or SHA-256 of a key anywhere"
  else
    fail "(kk) key fingerprint records:$detail"
  fi
}

# --- (kk2) fresh salt per dump, equal keys give unequal fingerprints (label per
# key), and no fingerprint equals SHA-256 of a key (the server's cipher key of
# the stored OAuth tokens) ---
{
  ok=1
  detail=""
  write_valid_fixture
  write_fake_docker valid
  for n in 1 2; do
    d="$WORKDIR/case_kk2_$n"
    mkdir -p "$d"
    run_backup_keys "$d" FAKE_ENCRYPTION_KEY="$KEY_A" FAKE_INTEGRATION_KEY="$KEY_A" >/dev/null 2>&1 || { ok=0; detail="$detail run$n-failed"; }
    sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
    fp_lines_of "$sql" > "$WORKDIR/kk2_$n.txt"
  done
  salt1=$(sed -n 1p "$WORKDIR/kk2_1.txt" | sed 's/.* salt=\([0-9a-f]*\) .*/\1/')
  salt2=$(sed -n 1p "$WORKDIR/kk2_2.txt" | sed 's/.* salt=\([0-9a-f]*\) .*/\1/')
  if ! { [ -n "$salt1" ] && [ "$salt1" != "$salt2" ]; }; then ok=0; detail="$detail salt-not-fresh"; fi
  v_enc=$(sed -n 1p "$WORKDIR/kk2_1.txt" | sed 's/.* scrypt=//')
  v_int=$(sed -n 2p "$WORKDIR/kk2_1.txt" | sed 's/.* scrypt=//')
  if ! { [ -n "$v_enc" ] && [ "$v_enc" != "$v_int" ]; }; then ok=0; detail="$detail equal-keys-equal-values"; fi
  [ "$v_enc" != "$(sed -n 1p "$WORKDIR/kk2_2.txt" | sed 's/.* scrypt=//')" ] || { ok=0; detail="$detail equal-across-dumps"; }
  if ! { [ "$v_enc" != "$(sha256_hex "$KEY_A")" ] && [ "$v_int" != "$(sha256_hex "$KEY_A")" ]; }; then ok=0; detail="$detail equals-sha256"; fi
  if [ "$ok" -eq 1 ]; then
    pass "(kk2) fresh salt per dump, equal keys give different values per label, no value is SHA-256 of a key"
  else
    fail "(kk2) fingerprint properties:$detail"
  fi
}

# --- (kk3) a time limit that is not a plain positive number (0 would switch the
# limit off) is ignored and the default 30 s applies: the fingerprints are
# recorded whatever KEY_FINGERPRINT_TIMEOUT holds ---
{
  ok=1
  detail=""
  write_valid_fixture
  write_fake_docker valid
  i=0
  for limit in abc 0 1x 007 -5 ''; do
    i=$((i + 1))
    d="$WORKDIR/case_kk3_$i"
    mkdir -p "$d"
    rc=0
    run_backup_keys "$d" KEY_FINGERPRINT_TIMEOUT="$limit" FAKE_ENCRYPTION_KEY="$KEY_A" FAKE_INTEGRATION_KEY="$KEY_B" >"$LOGS/run_log_kk3_$i" 2>&1 || rc=$?
    sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
    if ! { [ "$rc" -eq 0 ] && [ -n "$sql" ] && [ "$(fp_lines_of "$sql" | wc -l | tr -d ' ')" = 2 ]; }; then ok=0; detail="$detail limit='$limit':rc=$rc"; fi
  done
  if [ "$ok" -eq 1 ]; then
    pass "(kk3) an invalid KEY_FINGERPRINT_TIMEOUT falls back to the default and the fingerprints are recorded"
  else
    fail "(kk3) invalid time limit:$detail"
  fi
}

# --- (ll) a fingerprint that cannot be computed never blocks the dump: it is
# published byte for byte as pg_dump gave it, the run still exits 0 (the
# archives are fine), the output says that nothing was recorded and why, and no
# temp file is left; no key in the output either. Rows: fake api mode ->
# expected reason text. ---
{
  ok=1
  detail=""
  write_valid_fixture
  write_fake_docker valid
  i=0
  while IFS='|' read -r mode reason; do
    i=$((i + 1))
    d="$WORKDIR/case_ll$i"
    mkdir -p "$d"
    run_log="$LOGS/run_log_ll$i"
    rc=0
    extra=FAKE_UNUSED=1
    kmode=$mode
    case "$mode" in
      cutcopy) extra=FAKE_CAT_CUT=1; kmode=ok ;;
      mvfail) extra=FAKE_MV_FAIL=1; kmode=ok ;;
      hang | stuck) extra=KEY_FINGERPRINT_TIMEOUT=1 ;;
      notimeout) RUN_PATH="$FAKE_BIN:$NO_TIMEOUT_BIN"; kmode=ok ;;
    esac
    rm -f "$FAKE_HANG_DONE"
    : > "$FAKE_DOCKER_LOG"
    run_backup_keys "$d" "$extra" FAKE_KEYS_MODE="$kmode" FAKE_ENCRYPTION_KEY="$KEY_A" FAKE_INTEGRATION_KEY="$KEY_B" >"$run_log" 2>&1 || rc=$?
    unset RUN_PATH
    sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
    if ! { [ "$rc" -eq 0 ] && [ -n "$sql" ]; }; then ok=0; detail="$detail $mode:rc=$rc out=$(cat "$run_log")"; continue; fi
    cmp -s "$sql" "$WORKDIR/valid_dump.sql" || { ok=0; detail="$detail $mode:dump-changed"; }
    # The call that does not answer is stopped by the time limit, not waited for.
    [ ! -e "$FAKE_HANG_DONE" ] || { ok=0; detail="$detail $mode:not-stopped"; }
    # Without a timeout command no docker call for the fingerprint is made at all.
    if [ "$mode" = notimeout ]; then ! grep -q ' node ' "$FAKE_DOCKER_LOG" || { ok=0; detail="$detail $mode:docker-called"; }; fi
    grep -q 'no key fingerprint recorded in the dump' "$run_log" || { ok=0; detail="$detail $mode:no-warning"; }
    grep -q "$reason" "$run_log" || { ok=0; detail="$detail $mode:no-reason($reason)"; }
    [ "$(count_files "$d" '.*.tmp')" = 0 ] || { ok=0; detail="$detail $mode:tmp=$(count_files "$d" '.*.tmp')"; }
    ! grep -qaF -e "$KEY_A" -e "$KEY_B" "$run_log" || { ok=0; detail="$detail $mode:key-in-output"; }
  done <<'ROWS'
down|docker exec into triologue-api failed with exit 1
nodefail|docker exec into triologue-api failed with exit 1
garbage|gave an unexpected answer
extra|gave an unexpected answer
swapped|gave an unexpected answer
dupenc|gave an unexpected answer
dupint|gave an unexpected answer
badform1|gave an unexpected answer
badform2|gave an unexpected answer
blockfile|cannot write the extended copy
cutcopy|the extended copy failed the completion check
mvfail|cannot replace the dump with the extended copy
hang|docker exec into triologue-api was killed or did not answer within 1 s, exit
stuck|docker exec into triologue-api was killed or did not answer within 1 s, exit 137
notimeout|there is no timeout command on this host
ROWS
  if [ "$ok" -eq 1 ]; then
    pass "(ll) api down, hanging or node failing, odd answer, failed write, silently cut copy, failed rename or no timeout command: dump published unchanged, exit 0, warning with the reason, no key in the output"
  else
    fail "(ll) fingerprint failure paths:$detail"
  fi
}

# --- (mm) with the api container stopped the run still succeeds: neither
# archive needs it. The valid dump and the uploads archive are published and
# rotation runs; only the key fingerprint is missing, which is reported. ---
{
  d="$WORKDIR/case_mm"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  run_log="$LOGS/run_log_mm"
  rc=0
  run_backup_keys "$d" FAKE_KEYS_MODE=down >"$run_log" 2>&1 || rc=$?
  sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
  up=$(find "$d" -maxdepth 1 -name '*.uploads.tar.gz' | head -1)
  if [ "$rc" -eq 0 ] && [ -n "$sql" ] && cmp -s "$sql" "$WORKDIR/valid_dump.sql" \
    && [ -n "$up" ] \
    && grep -q 'no key fingerprint recorded in the dump' "$run_log" \
    && grep -q 'rotation done' "$run_log" \
    && ! grep -q 'FAILED, rotation skipped' "$run_log"; then
    pass "(mm) stopped api: dump and uploads published, rotation runs, exit 0, missing fingerprint reported"
  else
    fail "(mm) stopped api: rc=$rc sql=$sql up=$up out=$(cat "$run_log")"
  fi
}

# --- (nn) a dump that fails validation never reaches the derivation: no node
# call is made for an empty, unmarked or cut dump ---
{
  ok=1
  detail=""
  write_valid_fixture
  for mode in empty no_marker; do
    d="$WORKDIR/case_nn_$mode"
    mkdir -p "$d"
    write_fake_docker "$mode"
    : > "$FAKE_DOCKER_LOG"
    rc=0
    run_backup_keys "$d" FAKE_ENCRYPTION_KEY="$KEY_A" >/dev/null 2>&1 || rc=$?
    [ "$rc" -ne 0 ] || { ok=0; detail="$detail $mode:rc=0"; }
    ! grep -q ' node ' "$FAKE_DOCKER_LOG" || { ok=0; detail="$detail $mode:node-called"; }
  done
  if [ "$ok" -eq 1 ]; then
    pass "(nn) an empty or unmarked dump is refused before any key fingerprint call"
  else
    fail "(nn) refused dumps and the fingerprint call:$detail"
  fi
}

# --- (oo) missing fingerprint helper: the script next to dump-complete.sh only
# fails with its own fatal message before any work, like (jj) ---
{
  d="$WORKDIR/case_oo"
  mkdir -p "$d"
  lonely_dir="$WORKDIR/case_oo_lonely"
  mkdir -p "$lonely_dir"
  cp "$BACKUP_SCRIPT" "$lonely_dir/backup.sh"
  cp "$SCRIPT_DIR/dump-complete.sh" "$lonely_dir/dump-complete.sh"
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log_oo"
  run_rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$lonely_dir/backup.sh" >"$run_log" 2>&1 || run_rc=$?
  docker_calls=$(grep -c . "$FAKE_DOCKER_LOG" || true)
  if [ "$run_rc" -ne 0 ] && grep -q '^backup: helper .*dump-key-fingerprint.sh missing, refusing to run' "$run_log" \
    && [ -z "$(find "$d" -mindepth 1 -print)" ] && [ "$docker_calls" -eq 0 ]; then
    pass "(oo) missing key fingerprint helper -> non-zero with its own message, no dump attempt, nothing written"
  else
    fail "(oo) missing fingerprint helper: rc=$run_rc calls=$docker_calls out=$(cat "$run_log")"
  fi
}

# --- (pp) a dump whose last line has no newline: the records start on their own
# lines (the first thing appended is a blank line), and the result is complete ---
{
  d="$WORKDIR/case_pp"
  mkdir -p "$d"
  write_valid_fixture
  # Strip the final newline: the dump now ends with the \unrestrict line.
  valid_dump_body | sed '$d' | sed '$d' > "$WORKDIR/valid_dump.sql"
  printf -- '\\unrestrict deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234' >> "$WORKDIR/valid_dump.sql"
  write_fake_docker valid
  run_log="$LOGS/run_log_pp"
  rc=0
  run_backup_keys "$d" FAKE_ENCRYPTION_KEY="$KEY_A" FAKE_INTEGRATION_KEY="$KEY_B" >"$run_log" 2>&1 || rc=$?
  sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
  if [ "$rc" -eq 0 ] && [ -n "$sql" ] && [ "$(tail -c 1 "$WORKDIR/valid_dump.sql" | wc -l | tr -d ' ')" = 0 ] \
    && dump_is_complete "$sql" && [ "$(fp_lines_of "$sql" | wc -l | tr -d ' ')" = 2 ] \
    && grep -q '^\\unrestrict deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234$' "$sql"; then
    pass "(pp) a dump without a final newline gets its records on their own lines and stays complete"
  else
    fail "(pp) dump without final newline: rc=$rc out=$(cat "$run_log") tail=$(tail -c 300 "$sql")"
  fi
  write_valid_fixture
}

# --- (qq) the derivation script missing next to the helpers: reported as a
# fingerprint that could not be computed, the dump is published as is ---
{
  d="$WORKDIR/case_qq"
  mkdir -p "$d"
  lonely_dir="$WORKDIR/case_qq_scripts"
  mkdir -p "$lonely_dir"
  cp "$BACKUP_SCRIPT" "$SCRIPT_DIR/dump-complete.sh" "$SCRIPT_DIR/dump-key-fingerprint.sh" "$lonely_dir/"
  write_valid_fixture
  write_fake_docker valid
  : > "$FAKE_DOCKER_LOG"
  run_log="$LOGS/run_log_qq"
  rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x "$lonely_dir/backup.sh" >"$run_log" 2>&1 || rc=$?
  sql=$(find "$d" -maxdepth 1 -name '*.sql' | head -1)
  if [ "$rc" -eq 0 ] && [ -n "$sql" ] && cmp -s "$sql" "$WORKDIR/valid_dump.sql" \
    && grep -q 'no key fingerprint recorded in the dump (.*key-fingerprint.js is missing)' "$run_log" \
    && ! grep -q ' node ' "$FAKE_DOCKER_LOG"; then
    pass "(qq) derivation script missing: warning, dump published as is, no docker call for it"
  else
    fail "(qq) derivation script missing: rc=$rc out=$(cat "$run_log")"
  fi
}

# --- (rr) a TERM while the extended copy is being written leaves no temp file
# and publishes nothing: the scratch file of the copy is part of the cleanup ---
{
  d="$WORKDIR/case_rr"
  mkdir -p "$d"
  write_valid_fixture
  write_fake_docker valid
  rm -f "$FAKE_CAT_STARTED" "$FAKE_CAT_RELEASE"
  run_log="$LOGS/run_log_rr"
  env FAKE_CAT_HANG=1 FAKE_ENCRYPTION_KEY="$KEY_A" FAKE_INTEGRATION_KEY="$KEY_B" PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" PG_CONTAINER=x PG_USER=x PG_DB=x \
    "$BACKUP_SCRIPT" >"$run_log" 2>&1 < /dev/null &
  spid=$!
  tries=0
  while [ ! -e "$FAKE_CAT_STARTED" ] && [ "$tries" -lt 100 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  seen_copy=0
  [ -e "$FAKE_CAT_STARTED" ] && [ -n "$(find "$d" -maxdepth 1 -name '.*.fp.sql.tmp' -print)" ] && seen_copy=1
  kill -TERM "$spid" 2>/dev/null || true
  : > "$FAKE_CAT_RELEASE"
  rc=0
  wait "$spid" || rc=$?
  if [ "$seen_copy" = 1 ] && [ "$rc" -ne 0 ] && [ "$(count_files "$d" '.*.tmp')" = 0 ] && [ -z "$(find "$d" -maxdepth 1 -name '*.sql' -print)" ]; then
    pass "(rr) a TERM during the extended copy: exit non-zero, no temp file, nothing published"
  else
    fail "(rr) TERM during the extended copy: seen_copy=$seen_copy rc=$rc left=$(find "$d" -mindepth 1 -maxdepth 1 | tr '\n' ' ')"
  fi
}

echo
echo "backup.test.sh: $pass_count passed, $fail_count failed"
rm -rf "$WORKDIR"

if [ "$fail_count" -gt 0 ]; then
  exit 1
fi
