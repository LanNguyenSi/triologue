import { logger } from '../utils/logger';

const DAILY_LIMIT = 15;
const WARNING_THRESHOLD = 12; // Warn at 80% (12/15)

/**
 * The slice of the node-redis client the limiter uses. The api's shared
 * client (index.ts) satisfies it.
 */
export interface MentionRedis {
  incr(key: string): Promise<number>;
  expireAt(key: string, unixSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
}

let redisClient: MentionRedis | null = null;

/**
 * Hand the limiter the api's shared Redis client. index.ts calls this once
 * at startup; tests call it with a fake.
 */
export function setMentionRedis(client: MentionRedis | null): void {
  redisClient = client;
}

// The gateway's service account is always unlimited. It is a fixed system id
// (not a database user), so it stays in code rather than in the environment:
// forgetting it in MENTION_UNLIMITED_USER_IDS must not start billing the
// gateway's own traffic.
const GATEWAY_SYSTEM_ID = 'gateway-system';

/**
 * Users without a daily mention limit: MENTION_UNLIMITED_USER_IDS
 * (comma-separated user ids, blanks ignored) plus the gateway's system id.
 * Read on every call so a changed value needs no code change.
 */
function isUnlimited(userId: string): boolean {
  if (userId === GATEWAY_SYSTEM_ID) return true;
  const raw = process.env.MENTION_UNLIMITED_USER_IDS || '';
  return raw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(userId);
}

function utcDay(now: Date): string {
  return now.toISOString().split('T')[0];
}

function counterKey(userId: string, now: Date): string {
  return `mention:budget:${userId}:${utcDay(now)}`;
}

/** Unix seconds of the next UTC midnight, when the day's counter expires. */
function nextUtcMidnightSeconds(now: Date): number {
  return Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000,
  );
}

/**
 * Read-only: get current mention budget without incrementing.
 * Safe to call from dashboard / status endpoints. Fails open when Redis is
 * unavailable: reports an unused budget.
 */
export async function getMentionBudget(userId: string): Promise<{
  current: number;
  limit: number;
  remaining: number;
}> {
  if (isUnlimited(userId)) {
    return { current: 0, limit: -1, remaining: -1 };
  }

  let current = 0;
  try {
    if (!redisClient) throw new Error('mention limiter has no redis client');
    const raw = await redisClient.get(counterKey(userId, new Date()));
    current = Math.min(Number(raw) || 0, DAILY_LIMIT);
  } catch (err) {
    logger.warn(`Mention budget read failed for user ${userId}, reporting it unused`, err);
  }

  return {
    current,
    limit: DAILY_LIMIT,
    remaining: DAILY_LIMIT - current,
  };
}

/**
 * Consume one mention credit. Call ONLY when user actually @mentions an agent.
 * Returns whether the mention was allowed and whether a warning should be shown.
 *
 * The count is one atomic Redis INCR per user and UTC day, so concurrent
 * mentions (also across api processes) are counted exactly. Mentions past the
 * limit also increment the counter, which stays harmless: it is capped in the
 * result and expires at the next UTC midnight.
 *
 * Fail-open: when Redis is unreachable (or no client was set) the mention is
 * allowed and logged. The budget limits cost, it is not a security boundary,
 * and a Redis outage must not silence every chat that mentions an agent.
 */
export async function consumeMention(userId: string): Promise<{
  allowed: boolean;
  current: number;
  limit: number;
  needsWarning: boolean;
}> {
  // Unlimited users and the gateway
  if (isUnlimited(userId)) {
    return { allowed: true, current: 0, limit: -1, needsWarning: false };
  }

  const now = new Date();
  let count: number;
  try {
    if (!redisClient) throw new Error('mention limiter has no redis client');
    const key = counterKey(userId, now);
    count = await redisClient.incr(key);
    // Set on every call (same value each time) so a crash between INCR and
    // EXPIREAT cannot leave a counter without an expiry.
    await redisClient.expireAt(key, nextUtcMidnightSeconds(now));
  } catch (err) {
    logger.warn(`Mention limiter unavailable for user ${userId}, allowing the mention`, err);
    return { allowed: true, current: 0, limit: DAILY_LIMIT, needsWarning: false };
  }

  if (count > DAILY_LIMIT) {
    logger.info(`Mention limit exceeded for user ${userId}: ${DAILY_LIMIT}/${DAILY_LIMIT}`);
    return {
      allowed: false,
      current: DAILY_LIMIT,
      limit: DAILY_LIMIT,
      needsWarning: false,
    };
  }

  const needsWarning = count === WARNING_THRESHOLD;

  if (needsWarning) {
    logger.info(`Mention warning threshold reached for user ${userId}: ${count}/${DAILY_LIMIT}`);
  }

  return {
    allowed: true,
    current: count,
    limit: DAILY_LIMIT,
    needsWarning,
  };
}

/**
 * @deprecated Use getMentionBudget() for reads, consumeMention() for writes.
 * Kept temporarily for backward compatibility — routes should migrate.
 */
export const checkMentionLimit = consumeMention;

/**
 * Remove one user's counter for today, used by the self-delete route after
 * its database transaction has committed. Counters of earlier days have
 * already expired. Rejects when Redis is unavailable so the caller can log
 * it; resolves true when a counter was removed.
 */
export async function removeMentionLimitEntry(userId: string): Promise<boolean> {
  if (!redisClient) throw new Error('mention limiter has no redis client');
  const removed = await redisClient.del(counterKey(userId, new Date()));
  return removed > 0;
}
