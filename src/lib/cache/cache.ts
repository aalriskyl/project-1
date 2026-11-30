import { z } from 'zod';
import { generateId } from '@/lib/auth/id.ts';
import { logger } from '@/lib/logging/logger.ts';
import { type RedisCommandClient, redisClient } from '@/lib/integrations/redis.ts';

export type TagVersionSnapshot = Readonly<Record<string, string>>;

export interface ResponseCache {
  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null>;
  snapshotTags(tags: readonly string[]): Promise<TagVersionSnapshot | null>;
  setJson(
    key: string,
    value: unknown,
    ttlSec: number,
    tags?: readonly string[],
    tagSnapshot?: TagVersionSnapshot | null,
  ): Promise<void>;
  invalidateTags(tags: readonly string[]): Promise<void>;
}

const CACHE_KEY_PREFIX = 'cache:v2:';
const TAG_VERSION_KEY_PREFIX = 'cache:v2:tagver:';
// Tag version tokens must live far longer than any cached entry so an invalidated
// tag never expires back to the default empty version while an older entry is live.
const MAX_CACHE_ENTRY_TTL_SEC = 3_600;
const TAG_VERSION_TTL_SEC = 86_400;
const WARNING_THROTTLE_MS = 60_000;
const lastWarningAt = new Map<string, number>();

const CachedEnvelopeSchema = z.object({
  v: z.record(z.string(), z.string()),
  d: z.unknown(),
});

function warnThrottled(key: string, err: unknown, message: string): void {
  const now = Date.now();
  if (now - (lastWarningAt.get(key) ?? 0) < WARNING_THROTTLE_MS) return;
  if (lastWarningAt.size > 200) lastWarningAt.clear();
  lastWarningAt.set(key, now);
  logger.warn({ err, cacheKey: key }, message);
}

function normalizeTagVersion(raw: unknown): string {
  return typeof raw === 'string' ? raw : '';
}

export const noopCache: ResponseCache = {
  getJson: () => Promise.resolve(null),
  snapshotTags: () => Promise.resolve({}),
  setJson: () => Promise.resolve(),
  invalidateTags: () => Promise.resolve(),
};

/**
 * Fail-open Redis JSON cache with schema validation and O(1) versioned tag
 * invalidation (`MGET` + `SET EX`). Avoids unbounded tag sets, non-volatile
 * `EXPIRE ... GT` leaks, and Lua `unpack` stack limits.
 */
export function createRedisCache(client: RedisCommandClient): ResponseCache {
  return {
    async getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
      try {
        const raw = await client.send('GET', [`${CACHE_KEY_PREFIX}${key}`]);
        if (typeof raw !== 'string') {
          return null;
        }
        const envelope = CachedEnvelopeSchema.safeParse(JSON.parse(raw));
        if (!envelope.success) {
          warnThrottled(
            key,
            undefined,
            'redis cache entry failed envelope validation; ignoring stale value',
          );
          return null;
        }

        const tagEntries = Object.entries(envelope.data.v);
        if (tagEntries.length > 0) {
          const tagKeys = tagEntries.map(([tag]) => `${TAG_VERSION_KEY_PREFIX}${tag}`);
          const currentVersions = await client.send('MGET', tagKeys);
          if (!Array.isArray(currentVersions) || currentVersions.length !== tagEntries.length) {
            return null;
          }
          for (let i = 0; i < tagEntries.length; i += 1) {
            const expectedVersion = tagEntries[i]?.[1] ?? '';
            if (normalizeTagVersion(currentVersions[i]) !== expectedVersion) {
              return null;
            }
          }
        }

        const parsed = schema.safeParse(envelope.data.d);
        if (!parsed.success) {
          warnThrottled(
            key,
            undefined,
            'redis cache entry failed schema validation; ignoring stale value',
          );
          return null;
        }
        return parsed.data;
      } catch (err: unknown) {
        warnThrottled(key, err, 'redis cache read failed; falling back to database');
        return null;
      }
    },

    async snapshotTags(tags: readonly string[]): Promise<TagVersionSnapshot | null> {
      const uniqueTags = [...new Set(tags.filter((t) => t.length > 0))];
      if (uniqueTags.length === 0) {
        return {};
      }
      try {
        const tagKeys = uniqueTags.map((tag) => `${TAG_VERSION_KEY_PREFIX}${tag}`);
        const currentVersions = await client.send('MGET', tagKeys);
        if (!Array.isArray(currentVersions) || currentVersions.length !== uniqueTags.length) {
          return null;
        }
        const snapshot: Record<string, string> = {};
        for (let i = 0; i < uniqueTags.length; i += 1) {
          const tag = uniqueTags[i];
          if (tag !== undefined) {
            snapshot[tag] = normalizeTagVersion(currentVersions[i]);
          }
        }
        return snapshot;
      } catch (err: unknown) {
        warnThrottled(uniqueTags.join(','), err, 'redis tag snapshot failed; skipping cache write');
        return null;
      }
    },

    async setJson(
      key: string,
      value: unknown,
      ttlSec: number,
      tags: readonly string[] = [],
      tagSnapshot?: TagVersionSnapshot | null,
    ): Promise<void> {
      if (tagSnapshot === null) {
        return;
      }
      const fullKey = `${CACHE_KEY_PREFIX}${key}`;
      const boundedTtl = Math.min(MAX_CACHE_ENTRY_TTL_SEC, Math.max(1, Math.floor(ttlSec)));
      const uniqueTags = [...new Set(tags.filter((t) => t.length > 0))];

      try {
        let tagVersions: TagVersionSnapshot;
        if (tagSnapshot !== undefined) {
          tagVersions = tagSnapshot;
        } else if (uniqueTags.length > 0) {
          const readSnapshot = await this.snapshotTags(uniqueTags);
          if (readSnapshot === null) {
            return;
          }
          tagVersions = readSnapshot;
        } else {
          tagVersions = {};
        }

        const serialized = JSON.stringify({ v: tagVersions, d: value });
        await client.send('SET', [fullKey, serialized, 'EX', String(boundedTtl)]);
      } catch (err: unknown) {
        warnThrottled(key, err, 'redis cache write failed');
      }
    },

    async invalidateTags(tags: readonly string[]): Promise<void> {
      const uniqueTags = [...new Set(tags.filter((t) => t.length > 0))];
      if (uniqueTags.length === 0) {
        return;
      }

      try {
        const nextVersion = generateId();
        await Promise.all(
          uniqueTags.map((tag) =>
            client.send('SET', [
              `${TAG_VERSION_KEY_PREFIX}${tag}`,
              nextVersion,
              'EX',
              String(TAG_VERSION_TTL_SEC),
            ]),
          ),
        );
      } catch (err: unknown) {
        warnThrottled(uniqueTags.join(','), err, 'redis cache tag invalidation failed');
      }
    },
  };
}

export const responseCache: ResponseCache =
  redisClient === undefined ? noopCache : createRedisCache(redisClient);
