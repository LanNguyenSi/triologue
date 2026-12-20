/**
 * The file bound of src/utils/logger.ts across a restart: a fresh logger on a
 * logs directory that already holds five full files keeps five, and the newest
 * line is in the base file. New file because no other test touches the File
 * transports.
 */

import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import type { Logger } from 'winston';

const MAXSIZE = 10_000_000; // logger.ts maxsize

function loadLogger(): Logger {
  // Fresh module load so the File transports open under the temp cwd set below.
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  return require('../utils/logger').logger as Logger;
}

async function waitContains(file: string, needle: string): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      if (fs.readFileSync(file, 'utf8').includes(needle)) return;
    } catch {
      // not created yet
    }
    if (Date.now() - start > 5000) throw new Error(`timed out waiting for ${needle} in ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('logger file transports', () => {
  let dir: string;
  let cwd: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-bound-'));
    cwd = process.cwd();
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
    jest.resetModules();
  });

  it('writes logs/error.log and logs/combined.log and routes by level', async () => {
    const logger = loadLogger();
    logger.error('e-mark-xyz');
    logger.info('i-mark-abc');
    logger.close();
    await waitContains(path.join(dir, 'logs', 'error.log'), 'e-mark-xyz');
    await waitContains(path.join(dir, 'logs', 'combined.log'), 'i-mark-abc');
    // error.log stays at the error level: the info line is not in it.
    expect(fs.readFileSync(path.join(dir, 'logs', 'error.log'), 'utf8')).not.toContain('i-mark-abc');
  });

  it.each(['error', 'combined'])('a restart on a %s file just under the size limit keeps appending to it', async (name) => {
    const logs = path.join(dir, 'logs');
    fs.mkdirSync(logs);
    fs.writeFileSync(path.join(logs, `${name}.log`), 'old-0\n'.padEnd(MAXSIZE - 5000, 'x'));

    const logger = loadLogger();
    logger.error('newest-line');
    await waitContains(path.join(logs, `${name}.log`), 'newest-line');
    logger.close();

    // Below the limit nothing rotates: the history is one file and the new line joins it.
    expect(fs.readdirSync(logs).filter((f) => f.startsWith(name))).toEqual([`${name}.log`]);
    expect(fs.readFileSync(path.join(logs, `${name}.log`), 'utf8').slice(0, 5)).toBe('old-0');
  });

  it.each(['error', 'combined'])('a restart on five full %s files keeps five, newest line in the base file', async (name) => {
    const logs = path.join(dir, 'logs');
    const names = [`${name}.log`, 1, 2, 3, 4].map((n) => (typeof n === 'number' ? `${name}${n}.log` : n));
    fs.mkdirSync(logs);
    names.forEach((file, i) => fs.writeFileSync(path.join(logs, file), `old-${i}\n`.padEnd(MAXSIZE, 'x')));

    const logger = loadLogger();
    logger.error('newest-line');
    await waitContains(path.join(logs, `${name}.log`), 'newest-line');
    logger.close();

    const left = fs.readdirSync(logs).filter((f) => f.startsWith(name)).sort();
    expect(left).toEqual([...names].sort());
    expect(fs.statSync(path.join(logs, `${name}.log`)).size).toBeLessThan(1000);
    // The full base file moved one step on; the oldest of the five is gone.
    expect(fs.readFileSync(path.join(logs, `${name}1.log`), 'utf8').slice(0, 5)).toBe('old-0');
    expect(left.some((f) => fs.readFileSync(path.join(logs, f), 'utf8').startsWith('old-4'))).toBe(false);
  });
});
