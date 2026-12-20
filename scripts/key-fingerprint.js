'use strict';
// Key fingerprints for the database dumps (scripts/dump-key-fingerprint.sh
// records them at the end of a dump, scripts/restore.sh checks them).
//
// Not a file the api image carries: the shell scripts stream it into the node
// of the api container (`docker exec -i <api> node - make < this file`), so it
// reads ENCRYPTION_KEY and INTEGRATION_ENCRYPTION_KEY from the environment the
// server itself runs in, and works with an api image older than this file.
//
//   node - make
//       prints one record line per key (form fixed by PREFIX below) with a
//       fresh random salt, or "not-set" for a key that is unset or empty (the
//       server treats an empty key as not set too).
//   node - check <VARIABLE>=not-set | <VARIABLE>=<salt hex>:<fingerprint hex> ...
//       (the record lines of a dump, cut down by restore.sh to these tokens)
//       compares each token with the key of this environment and prints one
//       "<VARIABLE> <verdict>" line per valid token: match, mismatch,
//       not-set-now (recorded, but this environment has no such key) or
//       unchecked (the record says "not set" and a key exists now, so
//       nothing in the dump depends on it).
//
// Invariant: a key value never leaves this process. Only the scrypt output
// below and the verdict words are printed, errors print a fixed message, and
// no key goes into an argument, a file or a message. scrypt with a salt and
// a deliberately slow cost, not a plain hash: INTEGRATION_ENCRYPTION_KEY is
// hashed with SHA-256 alone to become the AES key of the stored OAuth tokens,
// so a SHA-256 fingerprint would hand the cipher key to everybody who reads a
// dump, and a typed phrase as a key must not be cheap to guess from it.
//
// The cost is fixed per format version (v1) in this file. A record comes from
// a file that may have been off the host: a token is matched strictly against
// TOKEN, and no cost parameter, shell text or script text is ever taken from
// it.
const crypto = require('crypto');

const LABELS = ['ENCRYPTION_KEY', 'INTEGRATION_ENCRYPTION_KEY'];
const PREFIX = '-- triologue-key-fingerprint v1 ';
const SALT_BYTES = 16;
const FINGERPRINT_BYTES = 32;
// scrypt cost of format v1: about 50 ms per key. maxmem has to be raised for
// this N (node's default limit is 32 MiB, this N and r need 32 MiB plus slack).
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
// A check token: the variable name, then "not-set" or salt and fingerprint in
// lower-case hex. Nothing else is accepted.
const TOKEN = new RegExp(
  '^(' + LABELS.join('|') + ')=(not-set|([0-9a-f]{' + SALT_BYTES * 2 + '}):([0-9a-f]{' + FINGERPRINT_BYTES * 2 + '}))$',
);

function currentKey(label) {
  const value = process.env[label];
  return typeof value === 'string' && value !== '' ? value : null;
}

// The label is part of the scrypt salt, so two equal keys never give equal
// fingerprints, and the version label keeps the value apart from every other
// derivation of these keys (the server's own cipher keys are HMAC or SHA-256
// based and use no scrypt).
function fingerprint(label, key, salt) {
  const scryptSalt = Buffer.concat([Buffer.from('triologue/key-fingerprint/v1/' + label + '\0'), salt]);
  return crypto.scryptSync(key, scryptSalt, FINGERPRINT_BYTES, COST);
}

function make() {
  const salt = crypto.randomBytes(SALT_BYTES);
  const lines = LABELS.map((label) => {
    const key = currentKey(label);
    if (key === null) return PREFIX + label + ' not-set';
    return PREFIX + label + ' salt=' + salt.toString('hex') + ' scrypt=' + fingerprint(label, key, salt).toString('hex');
  });
  return lines.join('\n') + '\n';
}

function check(tokens) {
  const seen = new Set();
  const out = [];
  for (const token of tokens) {
    const match = TOKEN.exec(token);
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    const label = match[1];
    const key = currentKey(label);
    let verdict;
    if (match[2] === 'not-set') {
      verdict = key === null ? 'match' : 'unchecked';
    } else if (key === null) {
      verdict = 'not-set-now';
    } else {
      const recorded = Buffer.from(match[4], 'hex');
      const now = fingerprint(label, key, Buffer.from(match[3], 'hex'));
      verdict = crypto.timingSafeEqual(recorded, now) ? 'match' : 'mismatch';
    }
    out.push(label + ' ' + verdict);
  }
  return out.length > 0 ? out.join('\n') + '\n' : '';
}

try {
  // With the script on stdin (`node -`), argv is [node, '-', mode, ...].
  const args = process.argv.slice(2);
  if (args[0] === 'make' && args.length === 1) {
    process.stdout.write(make());
  } else if (args[0] === 'check') {
    process.stdout.write(check(args.slice(1)));
  } else {
    process.stderr.write('key-fingerprint: usage: make | check <token>...\n');
    process.exitCode = 2;
  }
} catch (err) {
  // A fixed message: an error text may quote an argument or a value.
  process.stderr.write('key-fingerprint: failed' + (err && typeof err.code === 'string' ? ' (' + err.code + ')' : '') + '\n');
  process.exitCode = 1;
}
