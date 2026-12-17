import { z } from 'zod';
import { type RedisCommandClient, redisClient } from '@/lib/integrations/redis.ts';
import { logger } from '@/lib/logging/logger.ts';
import { createWarnThrottler } from '@/lib/shared/warn-throttle.ts';
import {
  InMemoryRateLimitStore,
  type RateLimitStore,
  type RateLimitWindowState,
} from '@/middlewares/security/rate-limit.ts';

const INCREMENT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;
const WindowSchema = z.tuple([z.number().int().positive(), z.number().int().nonnegative()]);
const FALLBACK_MAX_BUCKETS = 10_000;
const DEFAULT_RATE_LIMIT_COMMAND_TIMEOUT_MS = 500;
const warnDegraded = createWarnThrottler();

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Redis rate limit command timed out'));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Redis-backed fixed-window limiter. On Redis failure or stall (command timeout)
 * it degrades to a bounded in-memory limiter rather than stalling requests or
 * returning 503: traffic stays metered, with an effective limit of `max * replicas`
 * until Redis recovers. Bucket keys are namespaced so degraded state cannot be
 * confused with Redis state.
 */
export function createRedisRateLimitStore(
  client: RedisCommandClient,
  fallback: RateLimitStore = new InMemoryRateLimitStore(FALLBACK_MAX_BUCKETS),
  commandTimeoutMs: number = DEFAULT_RATE_LIMIT_COMMAND_TIMEOUT_MS,
): RateLimitStore {
  return {
    async increment(key: string, windowMs: number): Promise<RateLimitWindowState> {
      try {
        const pending = client.send('EVAL', [
          INCREMENT_SCRIPT,
          '1',
          `rate-limit:${key}`,
          String(windowMs),
        ]);
        pending.catch(() => {});
        const [count, ttl] = WindowSchema.parse(await raceWithTimeout(pending, commandTimeoutMs));
        return { count, resetAtMs: Date.now() + ttl };
      } catch (err: unknown) {
        warnDegraded('degraded', () =>
          logger.warn(
            { err },
            'Redis rate limit store degraded; using bounded per-instance buckets',
          ),
        );
        return fallback.increment(`degraded:${key}`, windowMs);
      }
    },
  };
}

export const redisRateLimitStore =
  redisClient === undefined ? undefined : createRedisRateLimitStore(redisClient);
