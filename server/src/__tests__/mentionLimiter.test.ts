/**
 * Tests for src/services/mentionLimiter.ts.
 *
 * The limiter counts with one Redis INCR per user and UTC day. The fake
 * below is the Redis boundary: it keeps integer counters, applies INCR
 * synchronously (as Redis does, one command at a time) and records the
 * expiry it was given. The limit rules themselves run in production code.
 *
 * Mutation-check intent:
 *   - `count > DAILY_LIMIT` -> `count >= DAILY_LIMIT` rejects the 15th
 *     mention; `count > DAILY_LIMIT` -> `count > DAILY_LIMIT + 1` allows a
 *     16th. The boundary table catches both.
 *   - Dropping the `expireAt` call leaves a counter that never expires; the
 *     expiry test catches it.
 *   - Removing the `catch` in consumeMention turns a Redis outage into a
 *     rejected handler; the outage table catches it.
 */

jest.mock('../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
  consumeMention,
  getMentionBudget,
  removeMentionLimitEntry,
  setMentionRedis,
  type MentionRedis,
} from '../services/mentionLimiter';

class FakeRedis implements MentionRedis {
  counters = new Map<string, number>();
  expiries = new Map<string, number>();
  failWith: Error | null = null;

  private check() {
    if (this.failWith) return Promise.reject(this.failWith);
    return null;
  }
  incr(key: string) {
    const failed = this.check();
    if (failed) return failed as Promise<number>;
    const next = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, next);
    return Promise.resolve(next);
  }
  expireAt(key: string, unixSeconds: number) {
    const failed = this.check();
    if (failed) return failed;
    this.expiries.set(key, unixSeconds);
    return Promise.resolve(1);
  }
  get(key: string) {
    const failed = this.check();
    if (failed) return failed as Promise<string | null>;
    const v = this.counters.get(key);
    return Promise.resolve(v === undefined ? null : String(v));
  }
  del(key: string) {
    const failed = this.check();
    if (failed) return failed as Promise<number>;
    this.expiries.delete(key);
    return Promise.resolve(this.counters.delete(key) ? 1 : 0);
  }
}

const day = () => new Date().toISOString().split('T')[0];
const keyFor = (userId: string) => `mention:budget:${userId}:${day()}`;

let redis: FakeRedis;

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MENTION_UNLIMITED_USER_IDS;
  redis = new FakeRedis();
  setMentionRedis(redis);
});

afterAll(() => {
  delete process.env.MENTION_UNLIMITED_USER_IDS;
  setMentionRedis(null);
});

describe('consumeMention: daily limit and warning', () => {
  // `before` is the count already stored for today.
  it.each([
    { before: 0, allowed: true, current: 1, needsWarning: false },
    { before: 10, allowed: true, current: 11, needsWarning: false },
    { before: 11, allowed: true, current: 12, needsWarning: true },
    { before: 12, allowed: true, current: 13, needsWarning: false },
    { before: 14, allowed: true, current: 15, needsWarning: false },
    { before: 15, allowed: false, current: 15, needsWarning: false },
    { before: 40, allowed: false, current: 15, needsWarning: false },
  ])('with $before used: allowed=$allowed current=$current warn=$needsWarning', async (row) => {
    redis.counters.set(keyFor('user-a'), row.before);

    const result = await consumeMention('user-a');

    expect(result).toEqual({
      allowed: row.allowed,
      current: row.current,
      limit: 15,
      needsWarning: row.needsWarning,
    });
  });

  it('counts two parallel mentions as two', async () => {
    const [a, b] = await Promise.all([consumeMention('user-a'), consumeMention('user-a')]);

    expect([a.current, b.current].sort()).toEqual([1, 2]);
    expect(redis.counters.get(keyFor('user-a'))).toBe(2);
  });

  it('lets exactly the limit through when 20 mentions arrive in parallel', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => consumeMention('user-a')),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(15);
  });

  it('keeps users apart', async () => {
    redis.counters.set(keyFor('user-a'), 15);

    await expect(consumeMention('user-b')).resolves.toMatchObject({ allowed: true, current: 1 });
  });

  it('sets the counter to expire at the next UTC midnight', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-05T23:59:30Z'));
    try {
      await consumeMention('user-a');

      expect(redis.expiries.get('mention:budget:user-a:2026-03-05')).toBe(
        Date.UTC(2026, 2, 6) / 1000,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('keys the counter by UTC day, so a new day starts at 1', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-05T23:59:59Z'));
    try {
      redis.counters.set('mention:budget:user-a:2026-03-05', 15);
      await expect(consumeMention('user-a')).resolves.toMatchObject({ allowed: false });

      jest.setSystemTime(new Date('2026-03-06T00:00:01Z'));
      await expect(consumeMention('user-a')).resolves.toMatchObject({ allowed: true, current: 1 });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('unlimited users', () => {
  // Rows: configured value, user asked about, unlimited?
  it.each([
    { env: undefined, userId: 'gateway-system', unlimited: true },
    { env: undefined, userId: 'user-a', unlimited: false },
    { env: 'user-a', userId: 'user-a', unlimited: true },
    { env: 'user-x, user-a ,,user-y', userId: 'user-a', unlimited: true },
    { env: 'user-a', userId: 'user-b', unlimited: false },
    { env: 'user-a', userId: 'gateway-system', unlimited: true },
    { env: '', userId: 'user-a', unlimited: false },
    { env: 'user-x,', userId: '', unlimited: false },
  ])('env=$env user=$userId unlimited=$unlimited', async ({ env, userId, unlimited }) => {
    if (env !== undefined) process.env.MENTION_UNLIMITED_USER_IDS = env;

    const consumed = await consumeMention(userId);
    const budget = await getMentionBudget(userId);

    if (unlimited) {
      expect(consumed).toEqual({ allowed: true, current: 0, limit: -1, needsWarning: false });
      expect(budget).toEqual({ current: 0, limit: -1, remaining: -1 });
      expect(redis.counters.size).toBe(0);
    } else {
      expect(consumed.limit).toBe(15);
      expect(budget.limit).toBe(15);
    }
  });
});

describe('Redis unavailable: fail open, never throw', () => {
  it.each([
    { name: 'the client rejects', setup: () => { redis.failWith = new Error('ClientOfflineError'); } },
    { name: 'no client was set', setup: () => setMentionRedis(null) },
  ])('consumeMention allows the mention when $name', async ({ setup }) => {
    setup();

    await expect(consumeMention('user-a')).resolves.toEqual({
      allowed: true,
      current: 0,
      limit: 15,
      needsWarning: false,
    });
  });

  it.each([
    { name: 'the client rejects', setup: () => { redis.failWith = new Error('ClientOfflineError'); } },
    { name: 'no client was set', setup: () => setMentionRedis(null) },
  ])('getMentionBudget reports an unused budget when $name', async ({ setup }) => {
    setup();

    await expect(getMentionBudget('user-a')).resolves.toEqual({
      current: 0,
      limit: 15,
      remaining: 15,
    });
  });
});

describe('getMentionBudget: read-only', () => {
  it('caps the reported count at the limit when the stored count is higher', async () => {
    redis.counters.set(keyFor('user-a'), 40);

    await expect(getMentionBudget('user-a')).resolves.toEqual({
      current: 15,
      limit: 15,
      remaining: 0,
    });
  });


  it('reports the remaining budget without incrementing', async () => {
    redis.counters.set(keyFor('user-a'), 5);

    await expect(getMentionBudget('user-a')).resolves.toEqual({
      current: 5,
      limit: 15,
      remaining: 10,
    });
    expect(redis.counters.get(keyFor('user-a'))).toBe(5);
  });
});

describe('removeMentionLimitEntry', () => {
  it("removes only the given user's counter for today", async () => {
    redis.counters.set(keyFor('user-gone'), 7);
    redis.counters.set(keyFor('user-stays'), 3);

    await expect(removeMentionLimitEntry('user-gone')).resolves.toBe(true);

    expect(redis.counters.has(keyFor('user-gone'))).toBe(false);
    expect(redis.counters.get(keyFor('user-stays'))).toBe(3);
  });

  it('resolves false when the user has no counter', async () => {
    await expect(removeMentionLimitEntry('user-gone')).resolves.toBe(false);
  });

  it('rejects when no client was set', async () => {
    setMentionRedis(null);

    await expect(removeMentionLimitEntry('user-gone')).rejects.toThrow('no redis client');
  });

  it('rejects when Redis fails so the caller can log it', async () => {
    redis.failWith = new Error('connection refused');

    await expect(removeMentionLimitEntry('user-gone')).rejects.toThrow('connection refused');
  });
});
