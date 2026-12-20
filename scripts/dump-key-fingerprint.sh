#!/bin/sh
# Records a fingerprint of the two encryption keys at the end of a dump, POSIX
# sh: scripts/backup.sh (bash) and scripts/pre-deploy-backup.sh (busybox ash in
# the relay container, docker CLI only, no node) source this file, so it must
# stay free of bash arrays, [[ ]] and process substitution. The derivation runs
# in the api container (scripts/key-fingerprint.js, streamed in on stdin), which
# is where the server reads ENCRYPTION_KEY and INTEGRATION_ENCRYPTION_KEY; this
# file never sees a key and parses no .env.
#
# The fingerprint is a salted scrypt value (never a plain hash: the server uses
# SHA-256 of INTEGRATION_ENCRYPTION_KEY as a cipher key), written as "--"
# comment lines after the last completion line. The dump still passes
# scripts/dump-complete.sh and a restore of any version, and the lines travel
# with the dump: off the host, and in the pre-deploy dumps.
#
# dump_append_key_fingerprint FILE TMP API_CONTAINER JS TAG
#   FILE           the validated dump (hidden temp file, not yet published)
#   TMP            a scratch path next to FILE, same directory
#   API_CONTAINER  the running api container
#   JS             path of scripts/key-fingerprint.js
#   TAG            message prefix of the caller ("backup:" or "[backup]")
# returns 0 when the lines were appended and the dump still passes
# dump_is_complete, 1 otherwise, with a warning that says why. Either way FILE
# is a complete dump afterwards: the new content is built in TMP and renamed
# over FILE only when it passes the completion check, so a failed write (disk
# full), a failed docker call or an odd answer never damages FILE. A caller
# that wants to publish the dump whatever happens ignores the return value.
# dump_is_complete (scripts/dump-complete.sh) has to be sourced first.
# KEY_FINGERPRINT_TIMEOUT (seconds, default 30) is the limit of the docker call.
dump_append_key_fingerprint() {
  _dkf_file="$1"
  _dkf_tmp="$2"
  _dkf_api="$3"
  _dkf_js="$4"
  _dkf_tag="$5"
  _dkf_what="$_dkf_tag WARNING: no key fingerprint recorded in the dump"
  _dkf_tail="the dump itself is complete and kept; a restore of it cannot warn about a wrong ENCRYPTION_KEY or INTEGRATION_ENCRYPTION_KEY"

  if [ ! -r "$_dkf_js" ]; then
    echo "$_dkf_what ($_dkf_js is missing); $_dkf_tail" >&2
    return 1
  fi
  # The one place that keeps a hanging docker call from holding the script (and
  # the deploy that runs it) longer than about limit + 5 s: the call runs under
  # timeout. A timeout is a failure like any other, "no fingerprint recorded".
  # Without a timeout command there is no unbounded call: the fingerprint is
  # skipped, with a line that says so.
  _dkf_limit="${KEY_FINGERPRINT_TIMEOUT:-30}"
  case "$_dkf_limit" in '' | *[!0-9]* | 0*) _dkf_limit=30 ;; esac
  if ! command -v timeout > /dev/null 2>&1; then
    echo "$_dkf_what (there is no timeout command on this host, so the docker call could not be bounded and was skipped); $_dkf_tail" >&2
    return 1
  fi
  # The script is the stdin of the docker call: a key never reaches a
  # command line, and an api image older than this change needs no new file.
  _dkf_rc=0
  _dkf_lines="$(timeout -k 5 "$_dkf_limit" docker exec -i "$_dkf_api" node - make < "$_dkf_js")" || _dkf_rc=$?
  if [ "$_dkf_rc" -ne 0 ]; then
    case "$_dkf_rc" in
      124 | 137 | 143)
        echo "$_dkf_what (docker exec into $_dkf_api was killed or did not answer within $_dkf_limit s, exit $_dkf_rc); $_dkf_tail" >&2 ;;
      *)
        echo "$_dkf_what (docker exec into $_dkf_api failed with exit $_dkf_rc: the api container is not running, or node failed there); $_dkf_tail" >&2 ;;
    esac
    return 1
  fi
  # Exactly the two expected record lines, in the strict form, or nothing:
  # what is appended to a dump must be a comment line of known shape.
  _dkf_re='^-- triologue-key-fingerprint v1 (ENCRYPTION_KEY|INTEGRATION_ENCRYPTION_KEY) (not-set|salt=[0-9a-f]{32} scrypt=[0-9a-f]{64})$'
  _dkf_l1="$(printf '%s\n' "$_dkf_lines" | sed -n 1p)"
  _dkf_l2="$(printf '%s\n' "$_dkf_lines" | sed -n 2p)"
  _dkf_n="$(printf '%s\n' "$_dkf_lines" | wc -l | tr -d ' ')"
  if [ "$_dkf_n" != 2 ] \
    || ! printf '%s\n' "$_dkf_l1" | grep -Eq "$_dkf_re" \
    || ! printf '%s\n' "$_dkf_l2" | grep -Eq "$_dkf_re" \
    || [ "${_dkf_l1#-- triologue-key-fingerprint v1 ENCRYPTION_KEY }" = "$_dkf_l1" ] \
    || [ "${_dkf_l2#-- triologue-key-fingerprint v1 INTEGRATION_ENCRYPTION_KEY }" = "$_dkf_l2" ]; then
    echo "$_dkf_what (the derivation in $_dkf_api gave an unexpected answer); $_dkf_tail" >&2
    return 1
  fi

  # A blank line first: a dump that does not end in a newline must not get
  # the first record glued to its last line.
  # (Not `if ! { ...; } > file`: bash 5.3 skips the branch when that
  # redirection itself fails, so the status is read explicitly.)
  _dkf_rc=0
  { cat "$_dkf_file" && printf '\n%s\n%s\n' "$_dkf_l1" "$_dkf_l2"; } > "$_dkf_tmp" || _dkf_rc=$?
  if [ "$_dkf_rc" -ne 0 ]; then
    rm -f "$_dkf_tmp" || true
    echo "$_dkf_what (cannot write the extended copy next to it, disk full?); $_dkf_tail" >&2
    return 1
  fi
  if ! dump_is_complete "$_dkf_tmp"; then
    rm -f "$_dkf_tmp" || true
    echo "$_dkf_what (the extended copy failed the completion check); $_dkf_tail" >&2
    return 1
  fi
  if ! mv "$_dkf_tmp" "$_dkf_file"; then
    rm -f "$_dkf_tmp" || true
    echo "$_dkf_what (cannot replace the dump with the extended copy); $_dkf_tail" >&2
    return 1
  fi
  echo "$_dkf_tag key fingerprints recorded at the end of the dump (ENCRYPTION_KEY, INTEGRATION_ENCRYPTION_KEY)"
  return 0
}
