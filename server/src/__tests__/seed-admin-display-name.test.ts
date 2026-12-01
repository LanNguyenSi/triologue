/**
 * prisma/seed.ts and ADMIN_DISPLAY_NAME.
 *
 * The seed runs main() on import, so this runs it as a child process (the same
 * `ts-node prisma/seed.ts` the entrypoint runs, transpile-only for speed) with
 * @prisma/client replaced by an in-memory stand-in (helpers/fakePrismaClientPreload.js),
 * so no database is needed. The stand-in prints the value of every non-secret
 * write-argument key, so each scenario pins the exact `displayName` string the
 * admin create carries.
 *
 * The rule under test is resolveAdminDisplayName's, seen through the seed's
 * wiring: a trimmed ADMIN_DISPLAY_NAME when it is non-empty after trimming,
 * the trimmed ADMIN_USERNAME otherwise.
 *
 *   unset / empty / whitespace-only ADMIN_DISPLAY_NAME -> the username wins
 *   set ADMIN_DISPLAY_NAME                             -> it wins, trimmed
 *
 * ADMIN_USERNAME is padded with whitespace in every scenario and the fake
 * database is empty, so the admin is always created and its displayName can
 * only come from the helper called with the seed's resolved (trimmed)
 * username: a seed that passed the raw ADMIN_USERNAME instead would write
 * ' ops ' and fail the exact-line assertions below.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const SERVER_DIR = path.resolve(__dirname, '../..');
const TS_NODE_BIN = require.resolve('ts-node/dist/bin.js');
const PRELOAD = path.join(__dirname, 'helpers', 'fakePrismaClientPreload.js');
const STRONG = 'a-strong-admin-pass-1';

let scratch: string;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-admin-display-name-'));
});

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/**
 * One seed run against an empty fake database, ADMIN_USERNAME ' ops ' and a
 * strong ADMIN_PASSWORD (so the admin is created); `adminDisplayName` is
 * ADMIN_DISPLAY_NAME for the run, unset when omitted. A fresh cwd keeps a
 * developer's real server/.env from leaking into a scenario.
 */
function runSeed(adminDisplayName?: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: scratch,
    TMPDIR: scratch,
    TS_NODE_TRANSPILE_ONLY: '1',
    FAKE_EXISTING_USERNAMES: '',
    FAKE_EXISTING_RECORDS: '',
    ADMIN_USERNAME: ' ops ',
    ADMIN_PASSWORD: STRONG,
  };
  if (adminDisplayName !== undefined) env.ADMIN_DISPLAY_NAME = adminDisplayName;
  const cwd = fs.mkdtempSync(path.join(scratch, 'cwd-'));
  const seedScript = path.join(SERVER_DIR, 'prisma', 'seed.ts');
  const result = spawnSync(process.execPath, ['-r', PRELOAD, TS_NODE_BIN, seedScript], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 90_000,
    killSignal: 'SIGKILL',
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, error: result.error };
}

// The displayName values the seed wrote for the admin (the user upsert; the
// sample agents are user.create lines with their own names), as the stand-in's
// exact FAKE_FIELD lines (a padded value is pinned exactly: the trailing
// space is part of the line).
const adminDisplayNameFields = (output: string) =>
  output
    .split('\n')
    .filter(line => line.startsWith('FAKE_FIELD model=user method=upsert') && line.includes(' key=displayName '));

describe('seed admin displayName', () => {
  const cases: Array<[string, string | undefined, string]> = [
    ['unset: the trimmed username wins', undefined, 'ops'],
    ['empty: the trimmed username wins', '', 'ops'],
    ['whitespace-only: the trimmed username wins', ' \t ', 'ops'],
    ['set: it wins over the username, trimmed', '  Ada  ', 'Ada'],
  ];

  for (const [label, value, expected] of cases) {
    it(`writes the admin create with displayName ${JSON.stringify(expected)} when ADMIN_DISPLAY_NAME is ${label}`, () => {
      const { status, output, error } = runSeed(value);
      expect(error).toBeUndefined();
      expect(status).toBe(0);
      expect(output).toContain('Seed complete');
      // The admin is created under the trimmed username, and its create carries
      // exactly one displayName, pinned as a complete stand-in line.
      expect(output).toContain('FAKE_CREATED_USER=ops');
      expect(adminDisplayNameFields(output)).toEqual([
        `FAKE_FIELD model=user method=upsert path=create key=displayName value=${expected}`,
      ]);
    }, 120_000);
  }
});
