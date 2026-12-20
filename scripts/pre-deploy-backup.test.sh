#!/bin/sh
# Test driver for scripts/pre-deploy-backup.sh, written in POSIX sh because the
# script runs under busybox ash in the relay container. Uses a fake `docker` on
# PATH, so no real postgres is needed.
#   sh scripts/pre-deploy-backup.test.sh
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SUT="$SCRIPT_DIR/pre-deploy-backup.sh"

WORKDIR="$(mktemp -d)"
FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"
trap 'rm -rf "$WORKDIR"' EXIT
export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
export FAKE_HANG_DONE="$WORKDIR/hang.done"
export FAKE_CAT_STARTED="$WORKDIR/cat.started"
export FAKE_CAT_RELEASE="$WORKDIR/cat.release"
REAL_PATH="$PATH"
PATH="$FAKE_BIN:$PATH"
export PATH

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Real pg_dump 15 pairs a "\restrict <key>" opener with the matching
# "\unrestrict <key>" line after the completion marker; the anchored check
# pairs them.
valid_dump_body() {
  printf -- '-- PostgreSQL database dump\n'
  printf -- '\\restrict deadbeef\n'
  i=1
  while [ "$i" -le 50 ]; do
    printf -- 'INSERT INTO t VALUES (%d);\n' "$i"
    i=$((i + 1))
  done
  printf -- '-- PostgreSQL database dump complete\n--\n\n\\unrestrict deadbeef\n\n'
}

# Fake docker: FAKE_MODE selects the behaviour of `docker exec ... pg_dump`.
# `docker exec -i <container> node - make` is the key fingerprint call: it runs
# the real derivation script (the stub's stdin) with local node and the test
# keys as the environment of the api container, so the rule under test is not
# reimplemented here. FAKE_KEYS_MODE: ok, down (container not running),
# nodefail (node exits non-zero), garbage (exits 0 with an unexpected answer),
# extra (the right two lines and a third one), swapped (the two lines in the
# other order), dupenc and dupint (the line of one key twice),
# badform1 and badform2 (the right variable, a fingerprint of the wrong form),
# blockfile (the scratch path next to the dump is a dangling symlink, so the
# write to it fails, which stands for a full disk), hang (the call does not
# answer: it ends after 4 s on its own, which it records in FAKE_HANG_DONE, so
# only a time limit that stops it earlier leaves that file absent), stuck (the
# same for 12 s, and it ignores TERM, so only the KILL after the limit ends it).
cat > "$FAKE_BIN/docker" <<'STUB'
#!/bin/sh
echo "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = exec ] && [ "$2" = -i ] && [ "$4" = node ]; then
  case "${FAKE_KEYS_MODE:-ok}" in
    ok) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" exec node "$@" ;;
    down) echo "Error response from daemon: container $3 is not running" >&2; exit 1 ;;
    hang) trap 'trap - TERM; kill -TERM $$' TERM; sleep 4 >/dev/null 2>&1 & wait "$!"; : > "$FAKE_HANG_DONE"; exit 1 ;;
    stuck) trap '' TERM; sleep 12 >/dev/null 2>&1 & wait "$!"; : > "$FAKE_HANG_DONE"; exit 1 ;;
    nodefail) cat > /dev/null; echo "key-fingerprint: failed" >&2; exit 1 ;;
    garbage) cat > /dev/null; echo "hello"; exit 0 ;;
    extra) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@"; echo "-- one more comment line"; exit 0 ;;
    swapped) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@" | awk '{a[NR]=$0} END{for(i=NR;i>0;i--)print a[i]}'; exit 0 ;;
    dupenc) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@" | sed -n '1p;1p'; exit 0 ;;
    dupint) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@" | sed -n '2p;2p'; exit 0 ;;
    badform1) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@" | sed '1s/ scrypt=.*/ scrypt=zz/'; exit 0 ;;
    badform2) shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" node "$@" | sed '2s/ scrypt=.*/ scrypt=zz/'; exit 0 ;;
    blockfile)
      for t in "$BACKUP_DIR"/pre-deploy/.*.sql.tmp; do [ -f "$t" ] && ln -s /nonexistent-dir-of-the-test/fp "${t%.sql.tmp}.fp.sql.tmp"; done
      shift 4; ENCRYPTION_KEY="${FAKE_ENCRYPTION_KEY-}" INTEGRATION_ENCRYPTION_KEY="${FAKE_INTEGRATION_KEY-}" exec node "$@" ;;
  esac
fi
case "${FAKE_MODE:-ok}" in
  ok) cat "$FAKE_DUMP" ;;
  empty) : ;;
  nomarker)
    i=1
    while [ "$i" -le 100 ]; do echo "INSERT INTO t VALUES ($i);"; i=$((i + 1)); done ;;
  # Keeps the temp file open for a few seconds so a signal can hit mid-dump,
  # then completes a valid dump: a run the signal never reached succeeds, so
  # the INT case can only pass when the trap really fired.
  slow) echo "-- partial dump"; sleep 3; cat "$FAKE_DUMP" ;;
  tiny) echo "-- PostgreSQL database dump complete" ;;
  # A complete-looking dump followed by a failing exit: only the exit status
  # can reject it.
  fail) cat "$FAKE_DUMP"; echo "Error: container went away" >&2; exit 1 ;;
esac
STUB
chmod +x "$FAKE_BIN/docker"
# FAKE_CAT_HANG=1: the copy of the dump into the extended file starts, says so
# in FAKE_CAT_STARTED and stays open until FAKE_CAT_RELEASE exists, so a signal
# can arrive while the extended copy is being written. Every other call goes to
# the real cat.
cat > "$FAKE_BIN/cat" <<'STUB'
#!/bin/sh
real=/bin/cat
[ -x "$real" ] || real=/usr/bin/cat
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
chmod +x "$FAKE_BIN/cat"
# A directory with the tools of the script under test, found through the real
# PATH, and without `timeout`: a host without it (the stubs in $FAKE_BIN come
# first on the PATH of such a run).
NO_TIMEOUT_BIN="$WORKDIR/bin-no-timeout"
mkdir -p "$NO_TIMEOUT_BIN"
for tool in sh bash env date mkdir chmod find rm wc tr sed grep head tail tar gzip cut sort stat awk ls dirname basename mktemp sleep touch cmp cat mv cp ln node perl id uname readlink tee xargs seq kill; do
  tool_path="$(PATH="$REAL_PATH" command -v "$tool" 2>/dev/null || true)"
  case "$tool_path" in /*) ln -s "$tool_path" "$NO_TIMEOUT_BIN/$tool" ;; esac
done
export FAKE_DUMP="$WORKDIR/valid.sql"
valid_dump_body > "$FAKE_DUMP"

new_case() {
  BACKUP_DIR="$WORKDIR/case-$1/backups"
  export BACKUP_DIR
  mkdir -p "$BACKUP_DIR"
  : > "$FAKE_DOCKER_LOG"
  unset KEEP_PRE_DEPLOY PG_CONTAINER PG_USER PG_DB API_CONTAINER || true
}
run_sut() {
  sh "$SUT" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt"
}
count_in() { # dir, count entries (including hidden) in dir
  n=0
  for e in "$1"/* "$1"/.[!.]*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    n=$((n + 1))
  done
  echo "$n"
}
STAMP_RE='[0-9]\{8\}_[0-9]\{6\}Z\.sql'

# 1. Success publishes exactly one dump, mode 600 in a 700 dir, with the stub's content.
new_case success
FAKE_MODE=ok; export FAKE_MODE
if run_sut; then
  d="$BACKUP_DIR/pre-deploy"
  if [ "$(count_in "$d")" = 1 ]; then pass "success leaves exactly one file"; else fail "success leaves exactly one file ($(count_in "$d"))"; fi
  # shellcheck disable=SC2012
  f=$(ls "$d")
  if echo "$f" | grep -q "^$STAMP_RE\$"; then pass "dump name is a UTC stamp .sql"; else fail "dump name is a UTC stamp .sql ($f)"; fi
  # The dumped content is the prefix of the published file (the key fingerprint
  # lines follow it, see below).
  if head -c "$(wc -c < "$FAKE_DUMP" | tr -d ' ')" "$d/$f" | cmp -s - "$FAKE_DUMP"; then pass "published dump has the dumped content"; else fail "published dump has the dumped content"; fi
  # shellcheck disable=SC2012
  if [ "$(ls -ld "$d" | cut -c1-10)" = "drwx------" ] && [ "$(ls -l "$d/$f" | cut -c1-10)" = "-rw-------" ]; then pass "dir 700 and file 600"; else fail "dir 700 and file 600"; fi
else
  fail "success run exits 0"; cat "$WORKDIR/err.txt"
fi

# 2. Docker arguments and the overrides PG_CONTAINER / PG_USER / PG_DB.
if grep -q '^exec triologue-postgres pg_dump --clean --if-exists -U triologue_user triologue$' "$FAKE_DOCKER_LOG"; then pass "default container, user and database"; else fail "default container, user and database: $(cat "$FAKE_DOCKER_LOG")"; fi
new_case overrides
PG_CONTAINER=pgx PG_USER=u1 PG_DB=db1 run_sut || fail "override run exits 0"
if grep -q '^exec pgx pg_dump --clean --if-exists -U u1 db1$' "$FAKE_DOCKER_LOG"; then pass "PG_* overrides are used"; else fail "PG_* overrides are used: $(cat "$FAKE_DOCKER_LOG")"; fi

# 3. Empty, unmarked and failing dumps fail with FATAL and leave nothing behind.
for mode in empty tiny nomarker fail; do
  new_case "bad-$mode"
  FAKE_MODE=$mode; export FAKE_MODE
  if run_sut; then
    fail "$mode dump exits non-zero"
  else
    pass "$mode dump exits non-zero"
  fi
  if grep -q '^\[backup\] FATAL' "$WORKDIR/err.txt"; then pass "$mode dump prints [backup] FATAL"; else fail "$mode dump prints [backup] FATAL"; fi
  if [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ]; then pass "$mode dump leaves no file (not even a temp file)"; else fail "$mode dump leaves no file"; fi
  if ! grep -q ' node ' "$FAKE_DOCKER_LOG"; then pass "$mode dump is refused before any key fingerprint call"; else fail "$mode dump is refused before any key fingerprint call"; fi
done
FAKE_MODE=ok; export FAKE_MODE

# 4. Retention: keep the newest N matching files; never touch anything else.
seed_old() {
  d="$BACKUP_DIR/pre-deploy"
  mkdir -p "$d"
  for day in 01 02 03 04 05 06 07; do : > "$d/202001${day}_120000Z.sql"; done
  echo keep > "$d/notes.txt"
  echo keep > "$d/.hidden.sql"
  echo keep > "$d/20200101_120000Z.sql.bak"
  echo keep > "$d/x20200101_120000Z.sql"
  mkdir "$d/20200102_120000Z.dir"
  echo keep > "$BACKUP_DIR/20200101_000000.sql"
  echo keep > "$BACKUP_DIR/20200101_000000.uploads.tar.gz"
}
matching() { # count files with the pre-deploy name shape
  # shellcheck disable=SC2010
  ls "$BACKUP_DIR/pre-deploy" | grep -c "^$STAMP_RE\$" || true
}
others_intact() {
  d="$BACKUP_DIR/pre-deploy"
  [ -f "$d/notes.txt" ] && [ -f "$d/.hidden.sql" ] && [ -f "$d/20200101_120000Z.sql.bak" ] \
    && [ -f "$d/x20200101_120000Z.sql" ] && [ -d "$d/20200102_120000Z.dir" ] \
    && [ -f "$BACKUP_DIR/20200101_000000.sql" ] && [ -f "$BACKUP_DIR/20200101_000000.uploads.tar.gz" ]
}
new_case retention-default
seed_old
if run_sut; then
  if [ "$(matching)" = 5 ]; then pass "default keeps 5 dumps"; else fail "default keeps 5 dumps ($(matching))"; fi
  d="$BACKUP_DIR/pre-deploy"
  if [ ! -e "$d/20200101_120000Z.sql" ] && [ ! -e "$d/20200103_120000Z.sql" ] && [ -e "$d/20200104_120000Z.sql" ] && [ -e "$d/20200107_120000Z.sql" ]; then pass "oldest dumps are dropped, newest old ones stay"; else fail "oldest dumps are dropped, newest old ones stay"; fi
  if others_intact; then pass "default run leaves non-matching files and backups/ untouched"; else fail "default run leaves non-matching files and backups/ untouched"; fi
else
  fail "retention run exits 0"
fi
new_case retention-2
seed_old
KEEP_PRE_DEPLOY=2 run_sut || fail "KEEP_PRE_DEPLOY=2 run exits 0"
if [ "$(matching)" = 2 ]; then pass "KEEP_PRE_DEPLOY=2 keeps 2 dumps"; else fail "KEEP_PRE_DEPLOY=2 keeps 2 dumps ($(matching))"; fi
if [ -e "$BACKUP_DIR/pre-deploy/20200107_120000Z.sql" ] && others_intact; then pass "newest old dump and other files survive KEEP_PRE_DEPLOY=2"; else fail "newest old dump and other files survive KEEP_PRE_DEPLOY=2"; fi
new_case retention-fewer
mkdir -p "$BACKUP_DIR/pre-deploy"; : > "$BACKUP_DIR/pre-deploy/20200101_120000Z.sql"
run_sut || fail "fewer-than-N run exits 0"
if [ "$(matching)" = 2 ]; then pass "below N nothing is deleted"; else fail "below N nothing is deleted ($(matching))"; fi

# Symlinks named like a dump are neither counted nor deleted.
new_case retention-symlink
mkdir -p "$BACKUP_DIR/pre-deploy"
echo outside > "$WORKDIR/outside-target"
ln -s "$WORKDIR/outside-target" "$BACKUP_DIR/pre-deploy/20190101_120000Z.sql"
for day in 01 02 03; do : > "$BACKUP_DIR/pre-deploy/202001${day}_120000Z.sql"; done
KEEP_PRE_DEPLOY=2 run_sut || fail "symlink run exits 0"
if [ -L "$BACKUP_DIR/pre-deploy/20190101_120000Z.sql" ] && [ -f "$WORKDIR/outside-target" ]; then pass "a symlink with a dump name is left alone"; else fail "a symlink with a dump name is left alone"; fi
if [ ! -e "$BACKUP_DIR/pre-deploy/20200101_120000Z.sql" ] && [ ! -e "$BACKUP_DIR/pre-deploy/20200102_120000Z.sql" ] && [ -e "$BACKUP_DIR/pre-deploy/20200103_120000Z.sql" ]; then pass "regular dumps still rotate next to a symlink"; else fail "regular dumps still rotate next to a symlink"; fi

# 5. A failed run does not rotate. (A prefix assignment on a shell function
# call persists in dash, so the failing mode is set in a subshell.)
new_case fail-no-rotate
seed_old
if (FAKE_MODE=fail; export FAKE_MODE; run_sut); then fail "failing run exits non-zero"; else pass "failing run exits non-zero"; fi
if [ "$(matching)" = 7 ] && others_intact; then pass "a failed run deletes nothing"; else fail "a failed run deletes nothing ($(matching))"; fi

# 6. Invalid KEEP_PRE_DEPLOY stops before docker is called; empty means default.
for v in 0 abc -1 1001 007 99999 '1 2'; do
  new_case "keep-$(echo "$v" | tr -c 'A-Za-z0-9\n' _)"
  if KEEP_PRE_DEPLOY="$v" run_sut; then fail "KEEP_PRE_DEPLOY='$v' is refused"; else pass "KEEP_PRE_DEPLOY='$v' is refused"; fi
  if [ ! -s "$FAKE_DOCKER_LOG" ] && grep -q '^\[backup\] FATAL' "$WORKDIR/err.txt"; then pass "KEEP_PRE_DEPLOY='$v' fails before docker with FATAL"; else fail "KEEP_PRE_DEPLOY='$v' fails before docker with FATAL"; fi
done
new_case keep-empty
seed_old
KEEP_PRE_DEPLOY='' run_sut || fail "empty KEEP_PRE_DEPLOY exits 0"
if [ "$(matching)" = 5 ]; then pass "empty KEEP_PRE_DEPLOY means the default 5"; else fail "empty KEEP_PRE_DEPLOY means the default 5 ($(matching))"; fi

# 7. A TERM, INT or HUP during the dump leaves no temp file behind. ash acts on
# the signal once the running docker call returns, hence the short sleep in the
# stub; without the trap the shell dies at once and the temp file stays (on
# shells that run the EXIT trap themselves, such as bash, this check cannot
# tell; it discriminates under dash and busybox).
for sig in TERM HUP; do
  new_case "signal-$sig"
  FAKE_MODE=slow; export FAKE_MODE
  sh "$SUT" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" < /dev/null &
  spid=$!
  tries=0
  while [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ] && [ "$tries" -lt 50 ]; do
    sleep 0.1; tries=$((tries + 1))
  done
  if [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 1 ]; then pass "$sig case: temp file exists mid-dump"; else fail "$sig case: temp file exists mid-dump"; fi
  kill -$sig "$spid" 2> /dev/null || true
  rc=0
  wait "$spid" || rc=$?
  if [ "$rc" -ne 0 ]; then pass "$sig exits non-zero"; else fail "$sig exits non-zero"; fi
  if [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ]; then pass "$sig leaves no temp file"; else fail "$sig leaves no temp file ($(ls -A "$BACKUP_DIR/pre-deploy"))"; fi
done
# INT: a background non-interactive sh ignores SIGINT, so the script runs in the
# foreground here and a background helper reads its pid from the temp file name
# (.<stamp>.<pid>.sql.tmp) and sends INT. If this test shell itself was started
# with SIGINT ignored (for example from a background job) the signal has no
# effect and the case is skipped instead of failing.
new_case signal-INT
FAKE_MODE=slow; export FAKE_MODE
(
  tries=0
  while [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ] && [ "$tries" -lt 50 ]; do
    sleep 0.1; tries=$((tries + 1))
  done
  # shellcheck disable=SC2012
  f=$(ls -A "$BACKUP_DIR/pre-deploy" | head -1)
  f=${f%.sql.tmp}
  kill -INT "${f##*.}" 2> /dev/null || true
) &
helper=$!
rc=0
sh "$SUT" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" < /dev/null || rc=$?
wait "$helper" || true
if [ "$rc" -eq 0 ]; then
  echo "SKIP: INT case (SIGINT is ignored in this context, the script finished normally)"
  rm -f "$BACKUP_DIR"/pre-deploy/*.sql
else
  pass "INT exits non-zero"
  if [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ]; then pass "INT leaves no temp file"; else fail "INT leaves no temp file ($(ls -A "$BACKUP_DIR/pre-deploy"))"; fi
fi
FAKE_MODE=ok; export FAKE_MODE

# 8. Stale hidden temp files of this script's shape are reaped; everything else
# (fresh temp, other hidden names, regular dumps) stays.
new_case stale-sweep
d="$BACKUP_DIR/pre-deploy"
mkdir -p "$d"
: > "$d/.20200101_120000Z.111.sql.tmp"
: > "$d/.20200101_120000Z.222.sql.tmp"
: > "$d/.other.sql.tmp"
: > "$d/.20200101_120000Z.333.sql.tmp.keep"
: > "$d/.20200101_120000Z.444.sql.tmp"
: > "$d/.20200101_120000Zx.sql.tmp"
touch -t 202001011200 "$d/.20200101_120000Zx.sql.tmp" "$d/.20200101_120000Z.111.sql.tmp" "$d/.20200101_120000Z.222.sql.tmp" "$d/.other.sql.tmp" "$d/.20200101_120000Z.333.sql.tmp.keep"
# 444 keeps its fresh mtime: a concurrent run's temp file
run_sut || fail "stale sweep run exits 0"
if [ ! -e "$d/.20200101_120000Z.111.sql.tmp" ] && [ ! -e "$d/.20200101_120000Z.222.sql.tmp" ]; then pass "old temp files of the script's shape are removed"; else fail "old temp files of the script's shape are removed"; fi
if [ -e "$d/.20200101_120000Z.444.sql.tmp" ]; then pass "a fresh temp file is kept"; else fail "a fresh temp file is kept"; fi
if [ -e "$d/.other.sql.tmp" ] && [ -e "$d/.20200101_120000Z.333.sql.tmp.keep" ] && [ -e "$d/.20200101_120000Zx.sql.tmp" ]; then pass "old hidden files of another shape are kept"; else fail "old hidden files of another shape are kept"; fi

# 9. Anchored completion rule (scripts/dump-complete.sh, shared with
# backup.sh): a dump that is not complete at its end is refused. Refused:
# the phrase only inside a comment or inside data with no whole completion
# line, a data line (quoting the phrase) after the last completion line, a
# \restrict opener without its matching \unrestrict line, a mismatched key,
# the right \unrestrict key with extra characters after it. Published: the
# matching pair, also when the COPY data contains the completion line as its
# own line (the check must anchor on the LAST whole completion line).
write_dump_shape() {
  {
    printf -- '-- PostgreSQL database dump\n'
    case "$1" in
      phrase_in_comment)
        # The completion line quoted inside a comment: an unanchored match
        # exists, no whole line does, and every line passes the trailing
        # filter, so only the -x anchors refuse this.
        printf -- '-- a chat message quoted: -- PostgreSQL database dump complete\n'
        i=1
        while [ "$i" -le 40 ]; do
          printf -- '-- padding comment line %02d for the 1024 byte size floor\n' "$i"
          i=$((i + 1))
        done
        ;;
      phrase_in_data)
        printf -- 'COPY messages (content) FROM stdin;\n'
        printf -- 'chat message: PostgreSQL database dump complete\n'
        printf -- '\\.\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        ;;
      data_after_marker)
        printf -- '\\restrict deadbeef\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        printf -- '-- PostgreSQL database dump complete\n'
        printf -- 'INSERT INTO t VALUES (51);\n'
        printf -- '-- quoted completion line: -- PostgreSQL database dump complete\n'
        printf -- '--\n\n\\unrestrict deadbeef\n\n'
        ;;
      restrict_unpaired)
        printf -- '\\restrict deadbeef\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        printf -- '-- PostgreSQL database dump complete\n--\n\n\n'
        ;;
      restrict_wrong_key)
        printf -- '\\restrict deadbeef\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        printf -- '-- PostgreSQL database dump complete\n--\n\n\\unrestrict otherkey\n\n'
        ;;
      unrestrict_extra)
        # The right key plus one extra character: only an exact whole-line
        # match with the dump's own \unrestrict line publishes this.
        printf -- '\\restrict deadbeef\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        printf -- '-- PostgreSQL database dump complete\n--\n\n\\unrestrict deadbeefX\n\n'
        ;;
      marker_in_copy_data)
        # COPY data that contains the completion line as its own line,
        # then the real marker: the anchor is the LAST whole completion
        # line, so this dump is complete at its end and must be published.
        printf -- '\\restrict deadbeef\n'
        i=1
        while [ "$i" -le 50 ]; do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; i=$((i + 1)); done
        printf -- 'COPY messages (content) FROM stdin;\n'
        printf -- '-- PostgreSQL database dump complete\n'
        printf -- '\\.\n'
        printf -- '-- PostgreSQL database dump complete\n'
        printf -- '--\n\n\\unrestrict deadbeef\n\n'
        ;;
      pair_ok)
        valid_dump_body
        ;;
    esac
  } > "$FAKE_DUMP"
}
FAKE_MODE=ok; export FAKE_MODE
for shape in phrase_in_comment phrase_in_data data_after_marker restrict_unpaired restrict_wrong_key unrestrict_extra marker_in_copy_data pair_ok; do
  new_case "dump-$shape"
  write_dump_shape "$shape"
  rc=0
  run_sut || rc=$?
  d="$BACKUP_DIR/pre-deploy"
  case "$shape" in
    pair_ok | marker_in_copy_data)
      if [ "$rc" -eq 0 ] && [ "$(count_in "$d")" = 1 ]; then pass "a $shape dump is published"; else fail "a $shape dump is published (rc=$rc files=$(count_in "$d"))"; fi
      ;;
    *)
      if [ "$rc" -ne 0 ] && [ "$(count_in "$d")" = 0 ]; then pass "a $shape dump is refused"; else fail "a $shape dump is refused (rc=$rc files=$(count_in "$d"))"; fi
      if grep -q '^\[backup\] FATAL' "$WORKDIR/err.txt"; then pass "$shape prints [backup] FATAL"; else fail "$shape prints [backup] FATAL"; fi
      ;;
  esac
done
valid_dump_body > "$FAKE_DUMP"

# 10. Missing helper: the script copied alone into a scratch dir (without
# dump-complete.sh next to it) fails with the documented [backup] FATAL
# prefix, not with a bare shell error from sourcing, and before it creates
# or writes anything.
new_case missing-helper
lonely_dir="$WORKDIR/lonely-pre-deploy"
mkdir -p "$lonely_dir"
cp "$SUT" "$lonely_dir/pre-deploy-backup.sh"
rc=0
sh "$lonely_dir/pre-deploy-backup.sh" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" || rc=$?
if [ "$rc" -ne 0 ]; then pass "missing helper exits non-zero"; else fail "missing helper exits non-zero"; fi
if grep -q '^\[backup\] FATAL helper .* missing; the deploy is aborted before anything changed' "$WORKDIR/err.txt"; then pass "missing helper prints [backup] FATAL helper"; else fail "missing helper prints [backup] FATAL helper: $(cat "$WORKDIR/err.txt")"; fi
if [ ! -e "$BACKUP_DIR/pre-deploy" ] && [ "$(count_in "$BACKUP_DIR")" = 0 ]; then pass "missing helper creates nothing"; else fail "missing helper creates nothing"; fi
if [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "missing helper never calls docker"; else fail "missing helper never calls docker"; fi

# 11. Key fingerprint at the end of the dump (scripts/dump-key-fingerprint.sh,
# scripts/key-fingerprint.js). Made-up, recognisable keys: the scan below looks
# for them, and for SHA-256 of each (the server's cipher key of the stored
# OAuth tokens), in every file and recorded call of the run.
KEY_A='unit-test-ENCRYPTION-key-0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d'
KEY_B='unit-test-INTEGRATION-key-9f8e7d6c5b4a39281706f5e4d3c2b1a0'
FP_RE_ENC='^-- triologue-key-fingerprint v1 ENCRYPTION_KEY (not-set|salt=[0-9a-f]{32} scrypt=[0-9a-f]{64})$'
FP_RE_INT='^-- triologue-key-fingerprint v1 INTEGRATION_ENCRYPTION_KEY (not-set|salt=[0-9a-f]{32} scrypt=[0-9a-f]{64})$'
# The anchored completion check, the same helper the script under test uses.
# shellcheck source=dump-complete.sh
# shellcheck disable=SC1091
. "$SCRIPT_DIR/dump-complete.sh"
sha256_hex() { printf '%s' "$1" | node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(0)).digest("hex"))'; }
published() { # the one published dump of the current case
  # shellcheck disable=SC2012
  echo "$BACKUP_DIR/pre-deploy/$(ls "$BACKUP_DIR/pre-deploy" | head -1)"
}
secret_files() { # files of the run that hold a key or SHA-256 of a key
  grep -rlaF -e "$KEY_A" -e "$KEY_B" -e "$(sha256_hex "$KEY_A")" -e "$(sha256_hex "$KEY_B")" "$WORKDIR" || true
}
# Rows: ENCRYPTION_KEY and INTEGRATION_ENCRYPTION_KEY as given to the api
# container, and the expected record form of each. An empty key is not set.
FAKE_MODE=ok; export FAKE_MODE
FAKE_KEYS_MODE=ok; export FAKE_KEYS_MODE
n=0
while IFS='|' read -r enc int want_enc want_int; do
  n=$((n + 1))
  new_case "keys-$n"
  FAKE_ENCRYPTION_KEY="$enc"; FAKE_INTEGRATION_KEY="$int"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
  if run_sut; then
    f=$(published)
    ok=1
    dump_is_complete "$f" || ok=0
    [ "$(grep -c '^-- triologue-key-fingerprint ' "$f")" = 2 ] || ok=0
    grep '^-- triologue-key-fingerprint ' "$f" | sed -n 1p | grep -Eq "$FP_RE_ENC" || ok=0
    grep '^-- triologue-key-fingerprint ' "$f" | sed -n 2p | grep -Eq "$FP_RE_INT" || ok=0
    grep '^-- triologue-key-fingerprint ' "$f" | sed -n 1p | grep -q "$want_enc" || ok=0
    grep '^-- triologue-key-fingerprint ' "$f" | sed -n 2p | grep -q "$want_int" || ok=0
    [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 1 ] || ok=0
    # The size the run reports is the size of the dump it published.
    grep -qF "pre-deploy dump written: $f ($(wc -c < "$f" | tr -d ' ') bytes)" "$WORKDIR/out.txt" || ok=0
    if [ "$ok" = 1 ]; then pass "keys row $n: complete dump ends with a record per key ($want_enc, $want_int)"; else fail "keys row $n: complete dump ends with a record per key ($want_enc, $want_int)"; fi
    if [ -z "$(secret_files)" ]; then pass "keys row $n: no key or SHA-256 of a key in any file or docker call"; else fail "keys row $n: key material in $(secret_files)"; fi
  else
    fail "keys row $n: run exits 0"; cat "$WORKDIR/err.txt"
  fi
done <<ROWS
$KEY_A|$KEY_B|scrypt=|scrypt=
$KEY_A||scrypt=|not-set
|$KEY_B|not-set|scrypt=
||not-set|not-set
ROWS
unset FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY

# The api container is the one API_CONTAINER names (default triologue-api).
new_case api-container
FAKE_ENCRYPTION_KEY="$KEY_A"; export FAKE_ENCRYPTION_KEY
run_sut || fail "default api container run exits 0"
if grep -q '^exec -i triologue-api node - make$' "$FAKE_DOCKER_LOG"; then pass "the key fingerprint is computed in triologue-api by default"; else fail "default api container: $(cat "$FAKE_DOCKER_LOG")"; fi
new_case api-container-override
API_CONTAINER=my-api run_sut || fail "overridden api container run exits 0"
if grep -q '^exec -i my-api node - make$' "$FAKE_DOCKER_LOG"; then pass "API_CONTAINER selects the api container"; else fail "API_CONTAINER override: $(cat "$FAKE_DOCKER_LOG")"; fi
unset FAKE_ENCRYPTION_KEY

# A fresh salt per dump, a label per key (equal keys, unequal values), and no
# value equal to SHA-256 of a key.
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_A"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
new_case salt-1
run_sut || fail "salt run 1 exits 0"
grep '^-- triologue-key-fingerprint ' "$(published)" > "$WORKDIR/fp1.txt"
new_case salt-2
run_sut || fail "salt run 2 exits 0"
grep '^-- triologue-key-fingerprint ' "$(published)" > "$WORKDIR/fp2.txt"
salt1=$(sed -n 1p "$WORKDIR/fp1.txt" | sed 's/.* salt=\([0-9a-f]*\) .*/\1/')
salt2=$(sed -n 1p "$WORKDIR/fp2.txt" | sed 's/.* salt=\([0-9a-f]*\) .*/\1/')
v_enc=$(sed -n 1p "$WORKDIR/fp1.txt" | sed 's/.* scrypt=//')
v_int=$(sed -n 2p "$WORKDIR/fp1.txt" | sed 's/.* scrypt=//')
if [ -n "$salt1" ] && [ "$salt1" != "$salt2" ]; then pass "a fresh salt per dump"; else fail "a fresh salt per dump ($salt1 / $salt2)"; fi
if [ -n "$v_enc" ] && [ "$v_enc" != "$v_int" ]; then pass "equal keys give different values per label"; else fail "equal keys give different values per label"; fi
if [ "$v_enc" != "$(sha256_hex "$KEY_A")" ] && [ "$v_int" != "$(sha256_hex "$KEY_A")" ]; then pass "no recorded value is SHA-256 of a key"; else fail "no recorded value is SHA-256 of a key"; fi
unset FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY

# 12. A fingerprint that cannot be computed never blocks the deploy: the valid
# dump is published byte for byte as pg_dump gave it, the script exits 0, the
# warning names the reason and is no FATAL, and no temp file is left.
# Rows: fake api mode -> reason text.
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
while IFS='|' read -r mode reason; do
  new_case "keysfail-$mode"
  FAKE_KEYS_MODE=$mode; export FAKE_KEYS_MODE
  rm -f "$FAKE_HANG_DONE"
  rc=0
  case "$mode" in
    # A call that does not answer is stopped by a short limit; a host without
    # a timeout command makes no docker call for the fingerprint at all.
    hang | stuck) (KEY_FINGERPRINT_TIMEOUT=1; export KEY_FINGERPRINT_TIMEOUT; run_sut) || rc=$? ;;
    notimeout) FAKE_KEYS_MODE=ok; export FAKE_KEYS_MODE; (PATH="$FAKE_BIN:$NO_TIMEOUT_BIN"; export PATH; run_sut) || rc=$? ;;
    *) run_sut || rc=$? ;;
  esac
  if [ ! -e "$FAKE_HANG_DONE" ]; then pass "$mode: no docker call is waited for"; else fail "$mode: the hanging call was waited for"; fi
  if [ "$mode" = notimeout ]; then
    if ! grep -q ' node ' "$FAKE_DOCKER_LOG"; then pass "$mode: no docker call for the fingerprint"; else fail "$mode: docker was called: $(cat "$FAKE_DOCKER_LOG")"; fi
  fi
  d="$BACKUP_DIR/pre-deploy"
  if [ "$rc" -eq 0 ] && [ "$(count_in "$d")" = 1 ] && cmp -s "$(published)" "$FAKE_DUMP"; then pass "$mode: dump published unchanged, exit 0"; else fail "$mode: dump published unchanged, exit 0 (rc=$rc files=$(count_in "$d"))"; fi
  if grep -q '^\[backup\] WARNING: no key fingerprint recorded in the dump' "$WORKDIR/err.txt" && grep -q "$reason" "$WORKDIR/err.txt" && ! grep -q 'FATAL' "$WORKDIR/err.txt"; then pass "$mode: warning names the reason, no FATAL"; else fail "$mode: warning: $(cat "$WORKDIR/err.txt")"; fi
  if [ -z "$(secret_files)" ]; then pass "$mode: no key material in any file or output"; else fail "$mode: key material in $(secret_files)"; fi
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
hang|docker exec into triologue-api was killed or did not answer within 1 s, exit
stuck|docker exec into triologue-api was killed or did not answer within 1 s, exit 137
notimeout|there is no timeout command on this host
ROWS
FAKE_KEYS_MODE=ok; export FAKE_KEYS_MODE
unset FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY

# 13. Missing fingerprint helper: the script next to dump-complete.sh only
# fails with the documented [backup] FATAL prefix before it creates anything.
new_case missing-fp-helper
lonely_dir="$WORKDIR/lonely-pre-deploy-fp"
mkdir -p "$lonely_dir"
cp "$SUT" "$lonely_dir/pre-deploy-backup.sh"
cp "$SCRIPT_DIR/dump-complete.sh" "$lonely_dir/dump-complete.sh"
rc=0
sh "$lonely_dir/pre-deploy-backup.sh" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" || rc=$?
if [ "$rc" -ne 0 ] && grep -q '^\[backup\] FATAL helper .*dump-key-fingerprint.sh missing; the deploy is aborted before anything changed' "$WORKDIR/err.txt" && [ ! -e "$BACKUP_DIR/pre-deploy" ] && [ ! -s "$FAKE_DOCKER_LOG" ]; then pass "missing fingerprint helper: FATAL before anything is created or called"; else fail "missing fingerprint helper: rc=$rc $(cat "$WORKDIR/err.txt")"; fi

# 14. The derivation script missing next to the helpers: a warning, the dump is
# published as is and the exit stays 0 (the deploy is not blocked).
new_case missing-fp-js
lonely_dir="$WORKDIR/lonely-pre-deploy-js"
mkdir -p "$lonely_dir"
cp "$SUT" "$SCRIPT_DIR/dump-complete.sh" "$SCRIPT_DIR/dump-key-fingerprint.sh" "$lonely_dir/"
rc=0
sh "$lonely_dir/pre-deploy-backup.sh" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" || rc=$?
if [ "$rc" -eq 0 ] && [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 1 ] && cmp -s "$(published)" "$FAKE_DUMP" \
  && grep -q '^\[backup\] WARNING: no key fingerprint recorded in the dump (.*key-fingerprint.js is missing)' "$WORKDIR/err.txt" \
  && ! grep -q ' node ' "$FAKE_DOCKER_LOG"; then
  pass "derivation script missing: warning, dump published as is, exit 0, no docker call for it"
else
  fail "derivation script missing: rc=$rc err=$(cat "$WORKDIR/err.txt")"
fi

# 15. A TERM while the extended copy is being written leaves no temp file and
# publishes nothing: the scratch file of the copy is part of the cleanup. ash
# acts on the signal once the running copy returns.
new_case signal-extended-copy
FAKE_ENCRYPTION_KEY="$KEY_A"; FAKE_INTEGRATION_KEY="$KEY_B"; export FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY
rm -f "$FAKE_CAT_STARTED" "$FAKE_CAT_RELEASE"
FAKE_CAT_HANG=1 sh "$SUT" > "$WORKDIR/out.txt" 2> "$WORKDIR/err.txt" < /dev/null &
spid=$!
tries=0
while [ ! -e "$FAKE_CAT_STARTED" ] && [ "$tries" -lt 100 ]; do
  sleep 0.1; tries=$((tries + 1))
done
seen_copy=0
if [ -e "$FAKE_CAT_STARTED" ] && [ -n "$(find "$BACKUP_DIR/pre-deploy" -maxdepth 1 -name '.*.fp.sql.tmp' -print)" ]; then seen_copy=1; fi
kill -TERM "$spid" 2> /dev/null || true
: > "$FAKE_CAT_RELEASE"
rc=0
wait "$spid" || rc=$?
if [ "$seen_copy" = 1 ] && [ "$rc" -ne 0 ] && [ "$(count_in "$BACKUP_DIR/pre-deploy")" = 0 ]; then
  pass "a TERM during the extended copy: exit non-zero, no temp file, nothing published"
else
  fail "a TERM during the extended copy: seen_copy=$seen_copy rc=$rc left=$(find "$BACKUP_DIR/pre-deploy" -mindepth 1 -maxdepth 1 | tr '\n' ' ')"
fi
unset FAKE_ENCRYPTION_KEY FAKE_INTEGRATION_KEY

echo "passed=$pass_count failed=$fail_count"
[ "$fail_count" -eq 0 ]
