#!/usr/bin/env bash
# Guards the root package.json deploy script. `make deploy` is the deploy path
# that backs up first and ends in the health wait (`backup`, `build`, `update`,
# `status`, stopping at the first failure); a root npm script that runs
# `docker compose up -d --build` instead deploys straight around the backup and
# the health gate. The guard therefore accepts only an absent `scripts.deploy`
# or the exact string `make deploy`: a widened prefix would still let a script
# like `make deploy && docker compose up -d --build` through, and a trim would
# still let padded variants through. The value is read with a node JSON parse
# of the file (no dependencies), so a reformatted package.json cannot slip past
# a textual match.
# Negative controls run the same check against mutated copies in a temp dir:
# every value that is not exactly `make deploy` must be rejected and the copy
# without the key must be accepted, so a check weakened to always-true, to a
# prefix match or to a failing absent-key branch fails this script.
#   bash scripts/package-scripts.test.sh [path to package.json]
# PACKAGE_SCRIPTS_TMPDIR forces the temp dir base path (needed where
# `mktemp -d` ignores TMPDIR, e.g. macOS).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="${1:-$ROOT/package.json}"

if [ ! -f "$PKG" ]; then
  echo "FAIL: no package.json at $PKG"
  exit 1
fi

if [ -n "${PACKAGE_SCRIPTS_TMPDIR:-}" ]; then
  WORKDIR="$(mktemp -d "${PACKAGE_SCRIPTS_TMPDIR%/}/ps.XXXXXXXX")"
else
  WORKDIR="$(mktemp -d)"
fi
trap 'rm -rf "$WORKDIR"' EXIT

fail_count=0
pass_count=0

pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# check_deploy prints one line saying which case it found and returns non-zero
# when the deploy script is not allowed. The absent-key case is an accepted
# outcome of its own: the key may be dropped, it may not be replaced by
# anything else.
check_deploy() {
  node - "$1" <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const scripts = pkg.scripts;
const has = scripts !== undefined && scripts !== null
  && Object.prototype.hasOwnProperty.call(scripts, "deploy");
if (!has) {
  console.log("no deploy script, `make deploy` is the only deploy path");
  process.exit(0);
}
const value = scripts.deploy;
if (typeof value !== "string") {
  console.log(`deploy is ${JSON.stringify(value)}, not a string`);
  process.exit(1);
}
if (value !== "make deploy") {
  console.log(`deploy is ${JSON.stringify(value)}, not exactly "make deploy"`);
  process.exit(1);
}
console.log("deploy is exactly `make deploy`");
NODE
}

# Writes a copy of $PKG at the path in $1 with scripts.deploy set to $2.
pkg_with_deploy() {
  node - "$PKG" "$1" "$2" <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (pkg.scripts === null || typeof pkg.scripts !== "object") pkg.scripts = {};
pkg.scripts.deploy = process.argv[4];
fs.writeFileSync(process.argv[3], JSON.stringify(pkg, null, 2) + "\n");
NODE
}

# Copies of $PKG with the deploy key dropped, and with the whole scripts
# object dropped.
pkg_without_deploy() {
  node - "$PKG" "$1" <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (pkg.scripts !== null && typeof pkg.scripts === "object") delete pkg.scripts.deploy;
fs.writeFileSync(process.argv[3], JSON.stringify(pkg, null, 2) + "\n");
NODE
}

pkg_without_scripts() {
  node - "$PKG" "$1" <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
delete pkg.scripts;
fs.writeFileSync(process.argv[3], JSON.stringify(pkg, null, 2) + "\n");
NODE
}

if out="$(check_deploy "$PKG" 2>&1)"; then
  pass "package.json: $out"
else
  fail "package.json: $out"
fi

# ── Negative controls: the check must reject every other deploy value ────────

mut="$WORKDIR/mutated"
mkdir -p "$mut"
ctl=0

# One copy per value; the check must reject all of them.
must_reject() {
  local value="$1" file out
  ctl=$((ctl + 1))
  file="$mut/deploy-$ctl.json"
  pkg_with_deploy "$file" "$value"
  if out="$(check_deploy "$file" 2>&1)"; then
    fail "control: deploy check passed a copy with deploy=\"$value\": $out"
  else
    pass "control: deploy check rejects a copy with deploy=\"$value\""
  fi
}

must_reject "docker compose up -d --build"
must_reject "make deploy && docker compose up -d"
must_reject "make build"
must_reject ""
must_reject "make deploy "
must_reject "  make deploy"
must_reject "MAKE DEPLOY"
must_reject "npm run deploy"

# A non-string value is not a runnable script either.
nonstring="$mut/deploy-non-string.json"
node - "$PKG" "$nonstring" <<'NODE'
const fs = require("fs");
const pkg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (pkg.scripts === null || typeof pkg.scripts !== "object") pkg.scripts = {};
pkg.scripts.deploy = ["make", "deploy"];
fs.writeFileSync(process.argv[3], JSON.stringify(pkg, null, 2) + "\n");
NODE
if out="$(check_deploy "$nonstring" 2>&1)"; then
  fail "control: deploy check passed a copy with a non-string deploy: $out"
else
  pass "control: deploy check rejects a copy with a non-string deploy"
fi

# The accepted variants: no deploy key, no scripts object.
absent="$mut/deploy-absent.json"
pkg_without_deploy "$absent"
if out="$(check_deploy "$absent" 2>&1)"; then
  pass "control: deploy check accepts a copy without the deploy key"
else
  fail "control: deploy check rejected a copy without the deploy key: $out"
fi

noscripts="$mut/no-scripts.json"
pkg_without_scripts "$noscripts"
if out="$(check_deploy "$noscripts" 2>&1)"; then
  pass "control: deploy check accepts a copy without a scripts object"
else
  fail "control: deploy check rejected a copy without a scripts object: $out"
fi

echo ""
echo "package-scripts.test.sh: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
