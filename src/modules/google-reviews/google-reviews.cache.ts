import { z } from 'zod';
import { logger } from '@/lib/logging/logger.ts';
import { sanitizeHttpsUrl } from '@/lib/integrations/google-places.ts';
import type { RedisCommandClient } from '@/lib/integrations/redis.ts';
import { createWarnThrottler } from '@/lib/shared/warn-throttle.ts';
import {
  GOOGLE_REVIEWS_LANGUAGES,
  type CachedGoogleReviewsEntry,
  type GoogleReviewsCache,
  type GoogleReviewsLanguage,
} from '@/types/google-reviews.types.ts';

const CACHE_KEY_PREFIX = 'google-reviews:v1:';
const warnOnce = createWarnThrottler();

const SafeCachedHttpsUrlSchema = z
  .string()
  .nullable()
  .transform((val) => sanitizeHttpsUrl(val));

const CachedReviewSchema = z.object({
  author: z.string(),
  photo: SafeCachedHttpsUrlSchema,
  link: SafeCachedHttpsUrlSchema,
  rating: z.number().int().min(1).max(5),
  text: z.string(),
  when: z.string(),
  publishTime: z.string().nullable(),
  originalLanguageCode: z.string().nullable(),
});

const CachedEntrySchema = z.object({
  fetchedAtMs: z.number().int().nonnegative(),
  snapshot: z.object({
    placeName: z.string().nullable(),
    rating: z.number().min(0).max(5).nullable(),
    total: z.number().int().min(0),
    mapsUri: SafeCachedHttpsUrlSchema,
    languageCode: z.enum(GOOGLE_REVIEWS_LANGUAGES),
    reviews: z.array(CachedReviewSchema),
  }),
});

function buildKey(placeId: string, languageCode: GoogleReviewsLanguage): string {
  return `${CACHE_KEY_PREFIX}${placeId}:${languageCode}`;
}

/**
 * Redis-backed cache for Google Maps review snapshots with independent stale-TTL storage.
 * Fails open on Redis errors so upstream requests can still proceed.
 */
export function createRedisGoogleReviewsCache(client: RedisCommandClient): GoogleReviewsCache {
  return {
    async get(
      placeId: string,
      languageCode: GoogleReviewsLanguage,
    ): Promise<CachedGoogleReviewsEntry | null> {
      const key = buildKey(placeId, languageCode);
      try {
        const raw = await client.send('GET', [key]);
        if (typeof raw !== 'string') {
          return null;
        }
        const parsed = CachedEntrySchema.safeParse(JSON.parse(raw));
        if (!parsed.success) {
          warnOnce(key, () =>
            logger.warn({ cacheKey: key }, 'google reviews cache entry failed schema validation'),
          );
          return null;
        }
        return parsed.data;
      } catch (err: unknown) {
        warnOnce(key, () =>
          logger.warn({ err, cacheKey: key }, 'google reviews redis cache read failed'),
        );
        return null;
      }
    },

    async set(
      placeId: string,
      languageCode: GoogleReviewsLanguage,
      entry: CachedGoogleReviewsEntry,
      ttlSec: number,
    ): Promise<void> {
      const key = buildKey(placeId, languageCode);
      const boundedTtl = Math.max(1, Math.floor(ttlSec));
      try {
        await client.send('SET', [key, JSON.stringify(entry), 'EX', String(boundedTtl)]);
      } catch (err: unknown) {
        warnOnce(key, () =>
          logger.warn({ err, cacheKey: key }, 'google reviews redis cache write failed'),
        );
      }
    },
  };
}

/**
 * In-memory fallback cache used when `REDIS_URL` is unset (local dev/tests).
 */
export function createMemoryGoogleReviewsCache(
  now: () => number = () => Date.now(),
): GoogleReviewsCache {
  const store = new Map<
    string,
    { readonly expiresAtMs: number; readonly entry: CachedGoogleReviewsEntry }
  >();

  return {
    get(
      placeId: string,
      languageCode: GoogleReviewsLanguage,
    ): Promise<CachedGoogleReviewsEntry | null> {
      const key = buildKey(placeId, languageCode);
      const item = store.get(key);
      if (item === undefined) {
        return Promise.resolve(null);
      }
      if (now() >= item.expiresAtMs) {
        store.delete(key);
        return Promise.resolve(null);
      }
      return Promise.resolve(item.entry);
    },

    set(
      placeId: string,
      languageCode: GoogleReviewsLanguage,
      entry: CachedGoogleReviewsEntry,
      ttlSec: number,
    ): Promise<void> {
      const key = buildKey(placeId, languageCode);
      const boundedTtl = Math.max(1, Math.floor(ttlSec));
      store.set(key, {
        expiresAtMs: now() + boundedTtl * 1_000,
        entry,
      });
      return Promise.resolve();
    },
  };
}
