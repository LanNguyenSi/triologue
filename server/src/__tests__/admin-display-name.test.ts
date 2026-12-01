/**
 * resolveAdminDisplayName decides the display name the seed writes for the
 * admin user. The rule: a trimmed `ADMIN_DISPLAY_NAME` when it is non-empty
 * after trimming, the admin's username otherwise (no built-in fallback name).
 *
 * Branches covered (one per input combination, the winner named in the title):
 *   1. unset ADMIN_DISPLAY_NAME: the username wins
 *   2. empty ADMIN_DISPLAY_NAME: the username wins
 *   3. whitespace-only ADMIN_DISPLAY_NAME (spaces, tabs and newlines): the
 *      username wins
 *   4. set ADMIN_DISPLAY_NAME: it wins over the username
 *   5. set with surrounding whitespace: the trimmed value wins
 *   6. the username is returned as given (the caller already trimmed it)
 *   7. seed.ts source pin: the seed calls the helper with process.env and the
 *      trimmed username, and holds no hard-coded display name (second guard
 *      next to the behavioural test seed-admin-display-name.test.ts)
 */
import fs from 'fs';
import path from 'path';
import { resolveAdminDisplayName } from '../utils/env-validation';

describe('resolveAdminDisplayName', () => {
  const USERNAME = 'ops-person';

  it('uses the username when ADMIN_DISPLAY_NAME is unset', () => {
    expect(resolveAdminDisplayName({}, USERNAME)).toBe(USERNAME);
    expect(resolveAdminDisplayName({ ADMIN_USERNAME: USERNAME }, USERNAME)).toBe(USERNAME);
  });

  it('uses the username when ADMIN_DISPLAY_NAME is empty', () => {
    expect(resolveAdminDisplayName({ ADMIN_DISPLAY_NAME: '' }, USERNAME)).toBe(USERNAME);
  });

  it('uses the username when ADMIN_DISPLAY_NAME is whitespace-only', () => {
    for (const blank of ['   ', '\t', '\n', ' \t \n ']) {
      expect(resolveAdminDisplayName({ ADMIN_DISPLAY_NAME: blank }, USERNAME)).toBe(USERNAME);
    }
  });

  it('uses ADMIN_DISPLAY_NAME when it is set', () => {
    expect(resolveAdminDisplayName({ ADMIN_DISPLAY_NAME: 'Ada' }, USERNAME)).toBe('Ada');
  });

  it('trims surrounding whitespace off ADMIN_DISPLAY_NAME', () => {
    for (const padded of ['  Ada  ', '\tAda\n', ' Ada ']) {
      expect(resolveAdminDisplayName({ ADMIN_DISPLAY_NAME: padded }, USERNAME)).toBe('Ada');
    }
  });

  it('keeps interior whitespace of ADMIN_DISPLAY_NAME', () => {
    expect(resolveAdminDisplayName({ ADMIN_DISPLAY_NAME: '  Ada Lovelace  ' }, USERNAME)).toBe(
      'Ada Lovelace',
    );
  });

  it('returns the username as given, since the caller already trimmed it', () => {
    expect(resolveAdminDisplayName({}, '  as-given  ')).toBe('  as-given  ');
  });
});

describe('seed.ts uses the helper', () => {
  const seedPath = path.resolve(__dirname, '../../prisma/seed.ts');
  const seed = fs.readFileSync(seedPath, 'utf8');

  it('calls resolveAdminDisplayName with process.env and the trimmed username', () => {
    expect(seed).toContain('resolveAdminDisplayName(process.env, username)');
  });

  it('contains no hard-coded display name fallback', () => {
    expect(seed).not.toContain('|| "Lan"');
  });
});
