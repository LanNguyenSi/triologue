/**
 * Regression test for the untested setMentionRedis wiring in index.ts.
 *
 * index.ts hands its shared Redis client to the mention limiter at module
 * load (`setMentionRedis(redis)`). If that call disappears, consumeMention
 * has no client, fails open on every call and every mention becomes
 * unlimited. No existing test catches that: mentionLimiter.test.ts injects
 * its own fake client directly, so it keeps passing no matter what
 * index.ts does at startup. This file is the new harness for that
 * regression (per T3: no existing test fails for it; the index-redis-*.test.ts
 * family is this repo's harness for pinning index.ts startup wiring).
 *
 * The test drives the production entry a caller uses: it requires ../index,
 * which is where the wiring call lives. Importing index.ts does not boot
 * the HTTP server or open a Redis connection (the `require.main === module`
 * gate, pinned by index-import.test.ts). The 'redis' module is replaced
 * with a fake client factory, so no real Redis server is needed and no
 * socket is ever opened.
 *
 * The observation point is the public limiter API (T1): after an index.ts
 * import, consumeMention must count through the very client index.ts
 * exports and enforce the daily limit. An unwired limiter answers every
 * mention with { allowed: true, current: 0 } (fail open), which every
 * assertion below catches.
 *
 * Mutation-testability: deleting index.ts's `setMentionRedis(redis);` line
 * makes the first row observe current: 0 instead of 1 and lets the 16th
 * mention through instead of rejecting it. Wiring the limiter to a client
 * other than the exported shared one (e.g. `setMentionRedis(createClient())`)
 * fails the counter read on indexModule.redis, since the factory hands out
 * a distinct client per createClient() call.
 */

import { EventEmitter } from 'events';

interface FakeMentionRedisClient extends EventEmitter {
  counters: Map<string, string>;
  incr(key: string): Promise<number>;
  expireAt(key: string, unixSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

const mockClients: FakeMentionRedisClient[] = [];

jest.mock('redis', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- a jest.mock factory runs before the module's imports exist
  const { EventEmitter: Emitter } = require('events');
  class FakeRedisClient extends Emitter {
    counters = new Map<string, string>();
    incr(key: string) {
      const next = Number(this.counters.get(key) ?? 0) + 1;
      this.counters.set(key, String(next));
      return Promise.resolve(next);
    }
    expireAt() {
      return Promise.resolve(1);
    }
    get(key: string) {
      return Promise.resolve(this.counters.get(key) ?? null);
    }
    del(key: string) {
      return Promise.resolve(this.counters.delete(key) ? 1 : 0);
    }
    connect() {
      return Promise.resolve();
    }
    disconnect() {
      return Promise.resolve();
    }
  }
  // A distinct client per createClient() call (index.ts and routes/rooms.ts
  // each create one), so "the limiter got the client index.ts exported" is
  // a real identity check, not a singleton tautology.
  return {
    createClient: () => {
      const client = new FakeRedisClient() as unknown as FakeMentionRedisClient;
      mockClients.push(client);
      return client;
    },
  };
});

const day = () => new Date().toISOString().split('T')[0];
const keyFor = (userId: string) => `mention:budget:${userId}:${day()}`;

beforeEach(() => {
  jest.resetModules();
  mockClients.length = 0;
  delete process.env.MENTION_UNLIMITED_USER_IDS;
});

afterAll(() => {
  delete process.env.MENTION_UNLIMITED_USER_IDS;
});

async function loadIndexAndLimiter() {
  let indexModule: { redis: FakeMentionRedisClient } | undefined;
  let limiter: typeof import('../services/mentionLimiter') | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- fresh module registry so index.ts re-runs its startup wiring against the fake client
    indexModule = require('../index');
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- same isolated registry as index.ts, so the limiter instance it wired is the one under test
    limiter = require('../services/mentionLimiter');
  });
  return { indexModule: indexModule!, limiter: limiter! };
}

describe('index.ts: setMentionRedis wiring', () => {
  // Rows: number of consumeMention calls made through the wired client.
  // A limiter that lost its client answers { allowed: true, current: 0 }
  // to every row; a limiter wired to the wrong client leaves the shared
  // client's counter empty.
  it.each([
    {
      mentions: 1,
      expected: { allowed: true, current: 1, limit: 15, needsWarning: false },
    },
    {
      mentions: 16,
      expected: { allowed: false, current: 15, limit: 15, needsWarning: false },
    },
  ])('daily limit is enforced through the client index.ts exports after $mentions mentions', async ({
    mentions,
    expected,
  }) => {
    const { indexModule, limiter } = await loadIndexAndLimiter();

    let last: Awaited<ReturnType<typeof limiter.consumeMention>> | undefined;
    for (let i = 0; i < mentions; i++) {
      last = await limiter.consumeMention('user-a');
    }

    expect(last).toEqual(expected);
    // The counter must live on the very client index.ts exported (the one
    // shared with pluginManager, socketService and app.get('redis')),
    // not on some other client the wiring might hand to the limiter.
    expect(await indexModule.redis.get(keyFor('user-a'))).toBe(String(mentions));
  });
});
