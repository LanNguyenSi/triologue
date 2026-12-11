#!/usr/bin/env bash
# Guards the shape of .relay.yml the way agent-relay's loader reads it: every
# pre_update and post_update entry must be a YAML string. A plain scalar with a
# ": " inside (for example in an echo text) parses as a mapping, agent-relay
# rejects the file ("post_update.0: Expected string, received object"), and
# every deploy then fails and rolls back before any step runs.
# Also guards the health gate (health_retries, health_interval_seconds): the
# relay reads no Docker health state, so the gate's window must outlast the api
# healthcheck start_period (from docker-compose.yml) and the HEALTH_TIMEOUT
# default (from scripts/wait-healthy.sh), stay inside the relay's bounds
# (retries 1..30, interval 1..60), and the drift report's wait must stay under
# the relay step timeout together with its limits for prisma calls. Negative controls run
# the same guard against mutated copies, so a weakened check fails this script.
# Needs js-yaml from the root node_modules (npm ci at the repository root).
#   bash scripts/relay-config.test.sh [path to .relay.yml]
# RELAY_TEST_TMPDIR forces the temp dir base path (needed where
# `mktemp -d` ignores TMPDIR, e.g. macOS).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONFIG="${1:-$ROOT/.relay.yml}"

cd "$ROOT"
node_bad=0
node - "$CONFIG" <<'NODE' || node_bad=1
const fs = require("fs");
const yaml = require("js-yaml");
const file = process.argv[2];
const doc = yaml.load(fs.readFileSync(file, "utf8"));
let bad = 0;
let total = 0;
for (const key of ["pre_update", "post_update"]) {
  const list = doc[key];
  if (list === undefined) continue;
  if (!Array.isArray(list)) {
    console.log(`FAIL: ${key} is not a list`);
    bad++;
    continue;
  }
  list.forEach((entry, i) => {
    total++;
    if (typeof entry === "string") {
      console.log(`PASS: ${key}.${i} is a string`);
    } else {
      console.log(`FAIL: ${key}.${i} is ${JSON.stringify(entry)}, not a string`);
      bad++;
    }
  });
}
if (total === 0) {
  console.log("FAIL: no pre_update or post_update entries found");
  bad++;
}
// agent-relay runs pre_update against the pre-pull tree, so an image build
// there builds the OLD code (wasted time, and a likely containerd snapshot
// error trigger); the deploy system builds the pulled commit itself after the
// pull. The check is deliberately position-free: within one command segment
// (split at newlines, ;, &, | and their doubled forms) it flags any docker or
// docker-compose token that is followed anywhere by a build, bake or --build
// token, after stripping quotes, parentheses, backticks, `$(` and binary
// paths. Global options, wrappers like `bash -c '...'` and command
// substitution are therefore covered. It over-matches on purpose (for example
// `docker compose run web npm run build` is flagged); such an entry fails
// loudly and can be reworded. A build behind a variable or inside a called
// script is not visible here.
const BUILD_WORDS = new Set(["build", "bake", "--build"]);
function buildsImages(entry) {
  const joined = entry.replace(/\\\r?\n/g, " ");
  return joined.split(/[\n;&|]+/).some((segment) => {
    const tok = segment
      .replace(/[`'"()]|\$\(/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.split("/").pop());
    const start = tok.findIndex((t) => t === "docker" || t === "docker-compose");
    return start !== -1 && tok.slice(start + 1).some((t) => BUILD_WORDS.has(t) || t.startsWith("--build="));
  });
}
// Self-check of the predicate, so a weakened matcher fails this script.
const mustFlag = [
  "docker compose build --no-cache",
  "docker-compose build",
  "docker compose -f docker-compose.yml build",
  "docker compose --profile x build",
  "docker  compose\tbuild",
  "docker compose up -d --build",
  "docker compose up -d --build=true",
  "docker buildx bake",
  "docker buildx build .",
  "docker build .",
  "docker image build .",
  "cd x && docker compose build",
  "docker --context x compose build",
  "docker -H tcp://h compose build",
  "docker builder build .",
  "/usr/bin/docker compose build",
  "bash -c 'docker compose build'",
  "echo $(docker compose build)",
  "(docker compose build)",
  "docker compose build&",
  "docker compose 'build'",
  "docker \\\ncompose build",
];
const mustPass = [
  "docker compose pull",
  "docker compose -f docker-compose.yml up -d",
  "echo rebuild later",
  "cp ../.secrets/triologue.env .env",
  "docker compose pull && echo build skipped",
  "npm run build",
];
for (const s of mustFlag) {
  if (!buildsImages(s)) {
    console.log(`FAIL: predicate misses a build: ${JSON.stringify(s)}`);
    bad++;
  }
}
for (const s of mustPass) {
  if (buildsImages(s)) {
    console.log(`FAIL: predicate flags a non-build: ${JSON.stringify(s)}`);
    bad++;
  }
}
if (Array.isArray(doc.pre_update)) {
  doc.pre_update.forEach((entry, i) => {
    if (typeof entry !== "string") return;
    if (buildsImages(entry)) {
      console.log(`FAIL: pre_update.${i} builds images (pre_update runs pre-pull, the build would use the old tree)`);
      bad++;
    } else {
      console.log(`PASS: pre_update.${i} builds no images`);
    }
  });
}
// The pre-deploy database dump (scripts/pre-deploy-backup.sh) must be a
// pre_update step that runs after the .env self-heal and whose failure is not
// swallowed: pre_update runs before `git pull`, so a non-zero exit aborts the
// deploy with nothing changed. An entry that ends in `|| true` or `|| echo`
// would turn the backup into a decoration.
{
  const pre = Array.isArray(doc.pre_update) ? doc.pre_update : [];
  const isString = (e) => typeof e === "string";
  const backupIdx = pre.findIndex((e) => isString(e) && /(^|\s)sh\s+scripts\/pre-deploy-backup\.sh(\s|$)/m.test(e));
  const healIdx = pre.findIndex((e) => isString(e) && e.includes("../.secrets/triologue.env"));
  if (backupIdx === -1) {
    console.log("FAIL: no pre_update step runs `sh scripts/pre-deploy-backup.sh`");
    bad++;
  } else {
    console.log(`PASS: pre_update.${backupIdx} runs the pre-deploy backup`);
    if (healIdx === -1) {
      console.log("FAIL: the .env self-heal step is missing from pre_update, cannot order the backup after it");
      bad++;
    } else if (backupIdx < healIdx) {
      console.log(`FAIL: pre_update.${backupIdx} (backup) runs before pre_update.${healIdx} (.env self-heal)`);
      bad++;
    } else {
      console.log(`PASS: backup step pre_update.${backupIdx} runs after the .env self-heal pre_update.${healIdx}`);
    }
    // The whole entry must be the bare invocation: any `|| x`, `; true`, a
    // following `true` line or a pipe would let the step succeed after a
    // failed backup.
    if (pre[backupIdx].trim() !== "sh scripts/pre-deploy-backup.sh") {
      console.log(`FAIL: pre_update.${backupIdx} is not exactly \`sh scripts/pre-deploy-backup.sh\` (a failure could be swallowed): ${JSON.stringify(pre[backupIdx])}`);
      bad++;
    } else {
      console.log(`PASS: pre_update.${backupIdx} is exactly the bare backup invocation`);
    }
  }
}
console.log(`checked=${total} failed=${bad}`);
process.exit(bad === 0 ? 0 : 1);
NODE

# ---------------------------------------------------------------------------
# Health gate: the window between the health attempts must outlast both the
# api's start window (the compose healthcheck start_period; the entrypoint
# runs prisma migrate deploy before /api/health answers) and the HEALTH_TIMEOUT
# default of scripts/wait-healthy.sh. The floor is derived from those files, so
# raising either one without raising the gate fails here. The drift report's
# wait (DRIFT_WAIT_TRIES polls of `sleep N`) runs as a post_update step before
# the gate; past the relay's step timeout the step is killed and a killed
# post_update step rolls back a deploy whose migration is merely slow.
# ---------------------------------------------------------------------------
if [ -n "${RELAY_TEST_TMPDIR:-}" ]; then
  WORKDIR="$(mktemp -d "${RELAY_TEST_TMPDIR%/}/rc.XXXXXXXX")"
else
  WORKDIR="$(mktemp -d)"
fi
trap 'rm -rf "$WORKDIR"' EXIT

mkdir -p "$WORKDIR/mut"
cat > "$WORKDIR/health-guard.js" <<'JS'
// One table of checks per invocation; every FAIL line names its reason.
// argv: <config> <compose> <wait-healthy> <schema-drift-report>
const fs = require("fs");
const yaml = require("js-yaml");
const [cfgPath, composePath, waitPath, driftPath] = process.argv.slice(2);
let bad = 0;
const ok = (m) => console.log(`PASS: ${m}`);
const fail = (m) => {
  console.log(`FAIL: ${m}`);
  bad++;
};

const doc = yaml.load(fs.readFileSync(cfgPath, "utf8"));

const compose = yaml.load(fs.readFileSync(composePath, "utf8"));
const spRaw =
  compose && compose.services && compose.services.api && compose.services.api.healthcheck
    ? String(compose.services.api.healthcheck.start_period ?? "")
    : "";
const spm = /^(\d+)s$/.exec(spRaw.trim());
if (!spm) fail(`could not parse the api healthcheck start_period from ${composePath}`);
const startPeriod = spm ? Number(spm[1]) : NaN;

const hm = /\$\{HEALTH_TIMEOUT:-(\d+)\}/.exec(fs.readFileSync(waitPath, "utf8"));
if (!hm) fail("could not parse the HEALTH_TIMEOUT default of scripts/wait-healthy.sh");
const healthTimeout = hm ? Number(hm[1]) : NaN;

const driftSrc = fs.readFileSync(driftPath, "utf8");
const tm = /\$\{DRIFT_WAIT_TRIES:-(\d+)\}/.exec(driftSrc);
const sm = /\bsleep (\d+)\b/.exec(driftSrc);
if (!tm || !sm) fail("could not parse DRIFT_WAIT_TRIES or the poll sleep from scripts/schema-drift-report.sh");
const driftWait = tm && sm ? Number(tm[1]) * Number(sm[1]) : NaN;

// The relay default step timeout is 300 s; .relay.yml may override it, and the
// override is what the post_update step actually gets.
let stepTimeout = 300;
if (doc.step_timeout_seconds !== undefined) {
  if (!Number.isInteger(doc.step_timeout_seconds) || doc.step_timeout_seconds < 1) {
    fail(`step_timeout_seconds=${JSON.stringify(doc.step_timeout_seconds)} is not a positive integer`);
  } else {
    stepTimeout = doc.step_timeout_seconds;
    ok(`step_timeout_seconds=${stepTimeout} overrides the relay default 300`);
  }
}
// Worst case of the step: the wait, the poll under way and the diff, the last
// two at their `timeout -k <grace> <limit>` (both numbers count).
const limit = (cmd) => {
  const m = new RegExp(`timeout -k (\\d+) (\\d+) npx prisma migrate ${cmd}\\b`).exec(driftSrc);
  if (!m) fail(`scripts/schema-drift-report.sh runs prisma migrate ${cmd} without a timeout`);
  return m ? Number(m[1]) + Number(m[2]) : 0;
};
const CALL_LIMITS = limit("status") + limit("diff");
if (Number.isFinite(driftWait)) {
  if (driftWait + CALL_LIMITS <= stepTimeout) {
    ok(`drift wait ${driftWait}s + ${CALL_LIMITS}s for prisma calls fits the step timeout ${stepTimeout}s`);
  } else {
    fail(`drift wait ${driftWait}s + ${CALL_LIMITS}s for prisma calls exceeds the relay step timeout ${stepTimeout}s (a killed post_update step rolls the deploy back)`);
  }
}

const LIMITS = { health_retries: 30, health_interval_seconds: 60 };
const vals = {};
for (const key of Object.keys(LIMITS)) {
  const v = doc[key];
  if (v === undefined) {
    fail(`${key} is missing (agent-relay falls back to its default and the gate is far too short)`);
    continue;
  }
  if (!Number.isInteger(v)) {
    fail(`${key}=${JSON.stringify(v)} is not an integer`);
    continue;
  }
  if (v < 1 || v > LIMITS[key]) {
    fail(`${key}=${v} is outside the relay bounds 1..${LIMITS[key]}`);
    continue;
  }
  ok(`${key}=${v} is set inside the relay bounds 1..${LIMITS[key]}`);
  vals[key] = v;
}
if (Object.keys(vals).length === 2 && Number.isFinite(startPeriod) && Number.isFinite(healthTimeout)) {
  const floor = Math.max(startPeriod, healthTimeout);
  const window = vals.health_retries * vals.health_interval_seconds;
  const between = (vals.health_retries - 1) * vals.health_interval_seconds;
  const why = `(api start_period ${startPeriod}s, HEALTH_TIMEOUT default ${healthTimeout}s)`;
  if (window >= floor) {
    ok(`health window retries x interval = ${window}s covers the floor ${floor}s ${why}`);
  } else {
    fail(`health window retries x interval = ${window}s is less than the required ${floor}s ${why}`);
  }
  if (between >= floor) {
    ok(`health window between the first and last attempt = ${between}s covers the floor ${floor}s`);
  } else {
    fail(`health window between the first and last attempt = ${between}s is less than the required ${floor}s (one reading of the relay schedule counts only the waits between attempts)`);
  }
}
process.exit(bad === 0 ? 0 : 1);
JS

health_guard() { # <config> [compose] [wait-healthy] [schema-drift-report]
  local cfg="$1"
  NODE_PATH="$ROOT/node_modules" node "$WORKDIR/health-guard.js" "$cfg" \
    "${2:-$ROOT/docker-compose.yml}" \
    "${3:-$ROOT/scripts/wait-healthy.sh}" \
    "${4:-$ROOT/scripts/schema-drift-report.sh}"
}

pass_count=0
fail_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

expect_fail() { # <name> <expected message part> <guard args...>
  local name="$1" expect="$2"
  shift 2
  local out rc=0
  out="$(health_guard "$@" 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    fail "control: $name passed, the guard is too weak"
  elif ! printf '%s\n' "$out" | grep -qF -- "$expect"; then
    fail "control: $name failed without the expected reason \"$expect\": $out"
  else
    pass "control: $name fails for the expected reason"
  fi
}
expect_pass() { # <name> <guard args...>
  local name="$1"
  shift 1
  local out rc=0
  out="$(health_guard "$@" 2>&1)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "control: $name failed, it must pass: $out"
  else
    pass "control: $name passes"
  fi
}

main_bad=0
if ! health_guard "$CONFIG"; then
  main_bad=1
fi

# Each control mutates exactly one input of the guard's floor/bounds comparison.
cp "$CONFIG" "$WORKDIR/mut/unmodified.yml"
expect_pass "an unmodified copy of the config" "$WORKDIR/mut/unmodified.yml"
sed '/^health_retries:/d' "$CONFIG" > "$WORKDIR/mut/no-retries.yml"
expect_fail "health_retries removed" "health_retries is missing" "$WORKDIR/mut/no-retries.yml"
sed '/^health_interval_seconds:/d' "$CONFIG" > "$WORKDIR/mut/no-interval.yml"
expect_fail "health_interval_seconds removed" "health_interval_seconds is missing" "$WORKDIR/mut/no-interval.yml"
sed 's/^health_retries: .*/health_retries: 40/' "$CONFIG" > "$WORKDIR/mut/retries-40.yml"
expect_fail "health_retries above the bound" "health_retries=40 is outside the relay bounds 1..30" "$WORKDIR/mut/retries-40.yml"
sed 's/^health_retries: .*/health_retries: 0/' "$CONFIG" > "$WORKDIR/mut/retries-0.yml"
expect_fail "health_retries below the bound" "health_retries=0 is outside the relay bounds 1..30" "$WORKDIR/mut/retries-0.yml"
sed 's/^health_retries: .*/health_retries: 19/' "$CONFIG" > "$WORKDIR/mut/retries-19.yml"
expect_pass "a window between attempts exactly at the floor" "$WORKDIR/mut/retries-19.yml"
sed 's/^health_interval_seconds: .*/health_interval_seconds: 61/' "$CONFIG" > "$WORKDIR/mut/interval-61.yml"
expect_fail "health_interval_seconds above the bound" "health_interval_seconds=61 is outside the relay bounds 1..60" "$WORKDIR/mut/interval-61.yml"
sed 's/^health_retries: .*/health_retries: 2.5/' "$CONFIG" > "$WORKDIR/mut/retries-float.yml"
expect_fail "non-integer health_retries" "health_retries=2.5 is not an integer" "$WORKDIR/mut/retries-float.yml"
sed 's/^health_retries: .*/health_retries: 18/' "$CONFIG" > "$WORKDIR/mut/retries-18.yml"
expect_fail "window between attempts below the floor" "between the first and last attempt = 340s is less than the required 360s" "$WORKDIR/mut/retries-18.yml"
sed 's/^health_retries: .*/health_retries: 15/' "$CONFIG" > "$WORKDIR/mut/retries-15.yml"
expect_fail "total window below the floor" "retries x interval = 300s is less than the required 360s" "$WORKDIR/mut/retries-15.yml"
sed 's/HEALTH_TIMEOUT:-360/HEALTH_TIMEOUT:-420/' "$ROOT/scripts/wait-healthy.sh" > "$WORKDIR/mut/wait-healthy.sh"
expect_fail "HEALTH_TIMEOUT default raised past the window" "is less than the required 420s" "$CONFIG" "$ROOT/docker-compose.yml" "$WORKDIR/mut/wait-healthy.sh"
sed 's/start_period: 300s/start_period: 420s/' "$ROOT/docker-compose.yml" > "$WORKDIR/mut/compose-420.yml"
expect_fail "api start_period raised past the window" "is less than the required 420s" "$CONFIG" "$WORKDIR/mut/compose-420.yml"
sed 's/DRIFT_WAIT_TRIES:-30/DRIFT_WAIT_TRIES:-90/' "$ROOT/scripts/schema-drift-report.sh" > "$WORKDIR/mut/drift-90.sh"
expect_fail "drift wait past the step timeout" "exceeds the relay step timeout 300s" "$CONFIG" "$ROOT/docker-compose.yml" "$ROOT/scripts/wait-healthy.sh" "$WORKDIR/mut/drift-90.sh"
for cmd in status diff; do
  sed "s/timeout -k [0-9]* [0-9]* npx prisma migrate $cmd/npx prisma migrate $cmd/" "$ROOT/scripts/schema-drift-report.sh" > "$WORKDIR/mut/no-limit-$cmd.sh"
  expect_fail "prisma migrate $cmd without a timeout" "runs prisma migrate $cmd without a timeout" "$CONFIG" "$ROOT/docker-compose.yml" "$ROOT/scripts/wait-healthy.sh" "$WORKDIR/mut/no-limit-$cmd.sh"
done
sed 's/timeout -k 5 30/timeout -k 120 30/' "$ROOT/scripts/schema-drift-report.sh" > "$WORKDIR/mut/grace-120.sh"
expect_fail "a kill grace that takes the step past its timeout" "90s + 215s for prisma calls exceeds the relay step timeout 300s" "$CONFIG" "$ROOT/docker-compose.yml" "$ROOT/scripts/wait-healthy.sh" "$WORKDIR/mut/grace-120.sh"
sed 's/DRIFT_WAIT_TRIES:-30/DRIFT_WAIT_TRIES:-40/' "$ROOT/scripts/schema-drift-report.sh" > "$WORKDIR/mut/drift-40.sh"
cp "$CONFIG" "$WORKDIR/mut/step-100.yml"
printf 'step_timeout_seconds: 100\n' >> "$WORKDIR/mut/step-100.yml"
expect_fail "drift wait past an explicit short step timeout" "exceeds the relay step timeout 100s" "$WORKDIR/mut/step-100.yml" "$ROOT/docker-compose.yml" "$ROOT/scripts/wait-healthy.sh" "$WORKDIR/mut/drift-40.sh"
cp "$CONFIG" "$WORKDIR/mut/step-240.yml"
printf 'step_timeout_seconds: 240\n' >> "$WORKDIR/mut/step-240.yml"
expect_pass "an explicit step timeout overrides the 300s default" "$WORKDIR/mut/step-240.yml"

echo "relay health-window checks: failed=$((node_bad + main_bad + fail_count))"
[ "$node_bad" -eq 0 ] && [ "$main_bad" -eq 0 ] && [ "$fail_count" -eq 0 ]
