import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { isGooglePlacesConfigured, parseEnv } from '@/config/env.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createGooglePlacesClient } from '@/lib/integrations/google-places.ts';
import type { RedisCommandClient } from '@/lib/integrations/redis.ts';
import { ErrorResponseSchema, ServiceUnavailableError } from '@/lib/shared/errors.ts';
import {
  createMemoryGoogleReviewsCache,
  createRedisGoogleReviewsCache,
} from '@/modules/google-reviews/google-reviews.cache.ts';
import { GoogleReviewsEnvelopeSchema } from '@/modules/google-reviews/google-reviews.schema.ts';
import { createGoogleReviewsService } from '@/modules/google-reviews/google-reviews.service.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { RecordAuditEventInput } from '@/types/audit.types.ts';
import type {
  GooglePlaceSnapshot,
  GooglePlacesClient,
  GoogleReviewsLanguage,
} from '@/types/google-reviews.types.ts';

const TEST_PLACE_ID = 'ChIJTestPlaceId1234567890';
const TEST_API_KEY = 'AIzaSyTestKey1234567890abcdef';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'google-reviews-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000902',
  email: 'google-reviews-user@tsuzumi.test',
  role: 'user',
};

function createSampleGooglePayload() {
  return {
    id: TEST_PLACE_ID,
    displayName: { text: 'Gudang 29 - Tsuzumi japan technology', languageCode: 'id' },
    rating: 4.9,
    userRatingCount: 128,
    googleMapsUri: 'https://maps.google.com/?cid=9910935913430187169',
    reviews: [
      {
        name: `places/${TEST_PLACE_ID}/reviews/rev-1`,
        relativePublishTimeDescription: '2 weeks ago',
        rating: 5,
        text: { text: 'Genset berkualitas dan pelayanan ramah.', languageCode: 'id' },
        originalText: { text: 'Genset berkualitas dan pelayanan ramah.', languageCode: 'id' },
        authorAttribution: {
          displayName: 'Budi Santoso',
          uri: 'https://www.google.com/maps/contrib/111',
          photoUri: 'https://lh3.googleusercontent.com/a/budi',
        },
        publishTime: '2026-12-01T10:00:00Z',
        googleMapsUri: 'https://www.google.com/maps/reviews/rev-1',
      },
      {
        name: `places/${TEST_PLACE_ID}/reviews/rev-2`,
        relativePublishTimeDescription: '1 month ago',
        rating: 3,
        text: { text: 'Pengiriman agak lama tapi barang bagus.', languageCode: 'id' },
        authorAttribution: {
          displayName: 'Siti Rahma',
          uri: 'https://www.google.com/maps/contrib/222',
        },
        publishTime: '2026-11-15T08:00:00Z',
      },
    ],
  };
}

function createSampleSnapshot(lang: GoogleReviewsLanguage = 'id'): GooglePlaceSnapshot {
  return {
    placeName: 'Gudang 29 - Tsuzumi japan technology',
    rating: 4.9,
    total: 128,
    mapsUri: 'https://maps.google.com/?cid=9910935913430187169',
    languageCode: lang,
    reviews: [
      {
        author: 'Budi Santoso',
        photo: 'https://lh3.googleusercontent.com/a/budi',
        link: 'https://www.google.com/maps/reviews/rev-1',
        rating: 5,
        text: 'Genset berkualitas dan pelayanan ramah.',
        when: '2 weeks ago',
        publishTime: '2026-12-01T10:00:00Z',
        originalLanguageCode: 'id',
      },
      {
        author: 'Siti Rahma',
        photo: null,
        link: 'https://www.google.com/maps/contrib/222',
        rating: 3,
        text: 'Pengiriman agak lama tapi barang bagus.',
        when: '1 month ago',
        publishTime: '2026-11-15T08:00:00Z',
        originalLanguageCode: 'id',
      },
    ],
  };
}

function createTestApp(googleReviewsService: ReturnType<typeof createGoogleReviewsService>) {
  const store = createInMemoryDatastore();
  store.seedUser({
    id: adminActor.id,
    email: adminActor.email,
    passwordHash: 'hash',
    displayName: 'Google Reviews Admin',
    role: 'admin',
  });
  store.seedUser({
    id: userActor.id,
    email: userActor.email,
    passwordHash: 'hash',
    displayName: 'Google Reviews User',
    role: 'user',
  });

  return createApp({
    authService: createAuthService(store.authRepo),
    usersService: createUsersService(store.usersRepo),
    googleReviewsService,
    globalRateLimitMax: 1000,
    authRateLimitMax: 1000,
  });
}

describe('Google Places client', () => {
  test('fetches place details with expected headers, field mask, and maps response', async () => {
    let capturedUrl = '';
    let capturedHeaders: Headers | undefined;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === 'string' ? input : input.toString();
      capturedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify(createSampleGooglePayload()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const client = createGooglePlacesClient({
      apiKey: TEST_API_KEY,
      placeId: TEST_PLACE_ID,
      fetchImpl: mockFetch,
    });

    expect(client.isConfigured()).toBe(true);
    const snapshot = await client.fetchPlaceReviews('id');

    expect(capturedUrl).toBe(
      `https://places.googleapis.com/v1/places/${TEST_PLACE_ID}?languageCode=id`,
    );
    expect(capturedHeaders?.get('X-Goog-Api-Key')).toBe(TEST_API_KEY);
    expect(capturedHeaders?.get('X-Goog-FieldMask')).toContain('reviews');
    expect(snapshot.placeName).toBe('Gudang 29 - Tsuzumi japan technology');
    expect(snapshot.rating).toBe(4.9);
    expect(snapshot.total).toBe(128);
    expect(snapshot.reviews).toHaveLength(2);
    expect(snapshot.reviews[0]?.author).toBe('Budi Santoso');
    expect(snapshot.reviews[1]?.link).toBe('https://www.google.com/maps/contrib/222');
  });

  test('falls back to configured maps URL when upstream omits googleMapsUri', async () => {
    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          id: TEST_PLACE_ID,
          rating: 5,
          userRatingCount: 10,
          reviews: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const client = createGooglePlacesClient({
      apiKey: TEST_API_KEY,
      placeId: TEST_PLACE_ID,
      fallbackMapsUrl: 'https://maps.app.goo.gl/fUCZMJQwQpxb8aGf8',
      fetchImpl: mockFetch,
    });

    const snapshot = await client.fetchPlaceReviews('en');
    expect(snapshot.mapsUri).toBe('https://maps.app.goo.gl/fUCZMJQwQpxb8aGf8');
  });

  test('throws GOOGLE_REVIEWS_UNAVAILABLE on upstream error without leaking API key', async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ error: { message: `bad key ${TEST_API_KEY}` } }), {
        status: 403,
      });

    const client = createGooglePlacesClient({
      apiKey: TEST_API_KEY,
      placeId: TEST_PLACE_ID,
      fetchImpl: mockFetch,
    });

    let caught: unknown;
    try {
      await client.fetchPlaceReviews('id');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ServiceUnavailableError);
    expect((caught as ServiceUnavailableError).code).toBe('GOOGLE_REVIEWS_UNAVAILABLE');
    expect((caught as ServiceUnavailableError).message).not.toContain(TEST_API_KEY);
  });

  test('throws GOOGLE_REVIEWS_NOT_CONFIGURED when apiKey or placeId is absent', async () => {
    const client = createGooglePlacesClient({ apiKey: undefined, placeId: undefined });
    expect(client.isConfigured()).toBe(false);
    await expect(client.fetchPlaceReviews('id')).rejects.toMatchObject({
      statusCode: 503,
      code: 'GOOGLE_REVIEWS_NOT_CONFIGURED',
    });
  });
});

describe('Google Reviews cache adapter', () => {
  test('Redis cache stores with EX TTL and fails open on errors', async () => {
    const store = new Map<string, string>();
    const recordedArgs: string[][] = [];
    const mockRedis: RedisCommandClient = {
      async send(command, args) {
        recordedArgs.push([command, ...args]);
        if (command === 'GET') {
          return store.get(args[0] ?? '') ?? null;
        }
        if (command === 'SET') {
          store.set(args[0] ?? '', args[1] ?? '');
          return 'OK';
        }
        return null;
      },
    };

    const cache = createRedisGoogleReviewsCache(mockRedis);
    const entry = { fetchedAtMs: 1_700_000_000_000, snapshot: createSampleSnapshot('id') };
    await cache.set(TEST_PLACE_ID, 'id', entry, 86_400);

    const setCall = recordedArgs.find((c) => c[0] === 'SET');
    expect(setCall?.[3]).toBe('EX');
    expect(setCall?.[4]).toBe('86400');

    const loaded = await cache.get(TEST_PLACE_ID, 'id');
    expect(loaded).toEqual(entry);

    const failingRedis: RedisCommandClient = {
      send: () => Promise.reject(new Error('redis down')),
    };
    const failingCache = createRedisGoogleReviewsCache(failingRedis);
    expect(await failingCache.get(TEST_PLACE_ID, 'id')).toBeNull();
  });
});

describe('Google Reviews service', () => {
  test('serves fresh cache, filters by minRating without extra upstream call, and coalesces concurrent misses', async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;

    const placesClient: GooglePlacesClient = {
      placeId: TEST_PLACE_ID,
      isConfigured: () => true,
      async fetchPlaceReviews(lang) {
        fetchCount += 1;
        await Bun.sleep(10);
        return createSampleSnapshot(lang);
      },
    };

    const service = createGoogleReviewsService({
      placesClient,
      cache: createMemoryGoogleReviewsCache(() => nowMs),
      freshTtlSec: 3_600,
      staleTtlSec: 86_400,
      now: () => nowMs,
    });

    // Two concurrent cold requests coalesce into one upstream call
    const [first, second] = await Promise.all([
      service.getReviews({ lang: 'id' }),
      service.getReviews({ lang: 'id' }),
    ]);

    expect(fetchCount).toBe(1);
    expect(first.stale).toBe(false);
    expect(second.reviews).toHaveLength(2);

    // Filtered query within fresh TTL reuses cached snapshot without fetching again
    nowMs += 60_000;
    const filtered = await service.getReviews({ lang: 'id', minRating: 5 });
    expect(fetchCount).toBe(1);
    expect(filtered.rating).toBe(4.9);
    expect(filtered.total).toBe(128);
    expect(filtered.reviews).toHaveLength(1);
    expect(filtered.reviews[0]?.author).toBe('Budi Santoso');
  });

  test('falls back to stale cache when refresh fails after fresh TTL expires', async () => {
    let nowMs = 1_700_000_000_000;
    let shouldFail = false;

    const placesClient: GooglePlacesClient = {
      placeId: TEST_PLACE_ID,
      isConfigured: () => true,
      async fetchPlaceReviews(lang) {
        if (shouldFail) {
          throw new ServiceUnavailableError(
            'Google Maps reviews are temporarily unavailable',
            'GOOGLE_REVIEWS_UNAVAILABLE',
          );
        }
        return createSampleSnapshot(lang);
      },
    };

    const service = createGoogleReviewsService({
      placesClient,
      cache: createMemoryGoogleReviewsCache(() => nowMs),
      freshTtlSec: 3_600,
      staleTtlSec: 86_400,
      now: () => nowMs,
    });

    const initial = await service.getReviews({ lang: 'id' });
    expect(initial.stale).toBe(false);

    // Advance past 1h fresh TTL but within 24h stale TTL
    nowMs += 3_700 * 1_000;
    shouldFail = true;

    const staleFallback = await service.getReviews({ lang: 'id' });
    expect(staleFallback.stale).toBe(true);
    expect(staleFallback.total).toBe(128);
    expect(staleFallback.fetchedAt).toBe(initial.fetchedAt);
  });

  test('admin refresh bypasses fresh TTL, revalidates, logs audit event, and keeps stale cache on failure', async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCount = 0;
    let shouldFail = false;
    const revalidatedTags: string[][] = [];
    const auditEvents: RecordAuditEventInput[] = [];

    const placesClient: GooglePlacesClient = {
      placeId: TEST_PLACE_ID,
      isConfigured: () => true,
      async fetchPlaceReviews(lang) {
        fetchCount += 1;
        if (shouldFail) {
          throw new ServiceUnavailableError(
            'Google Maps reviews are temporarily unavailable',
            'GOOGLE_REVIEWS_UNAVAILABLE',
          );
        }
        return createSampleSnapshot(lang);
      },
    };

    const service = createGoogleReviewsService({
      placesClient,
      cache: createMemoryGoogleReviewsCache(() => nowMs),
      freshTtlSec: 3_600,
      staleTtlSec: 86_400,
      revalidator: {
        notify: async (tags) => {
          revalidatedTags.push([...tags]);
        },
      },
      auditRecorder: {
        record: async (event) => {
          auditEvents.push(event);
        },
      },
      now: () => nowMs,
    });

    const initial = await service.getReviews({ lang: 'id' });
    expect(fetchCount).toBe(1);

    nowMs += 10_000;
    const refreshed = await service.refreshReviews(adminActor, 'id');
    expect(fetchCount).toBe(2);
    expect(refreshed.fetchedAt).not.toBe(initial.fetchedAt);
    expect(revalidatedTags).toEqual([['google-reviews']]);
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.action).toBe('refresh');
    expect(auditEvents[0]?.resource).toBe('google_reviews');

    // Failed admin refresh throws 503 without wiping existing cache
    shouldFail = true;
    await expect(service.refreshReviews(adminActor, 'id')).rejects.toMatchObject({
      statusCode: 503,
      code: 'GOOGLE_REVIEWS_UNAVAILABLE',
    });

    const stillCached = await service.getReviews({ lang: 'id' });
    expect(stillCached.fetchedAt).toBe(refreshed.fetchedAt);
  });
});

describe('Google Reviews HTTP routes', () => {
  test('GET /v1/google-reviews supports caching headers, ETag 304, minRating, and validation errors', async () => {
    const placesClient: GooglePlacesClient = {
      placeId: TEST_PLACE_ID,
      isConfigured: () => true,
      fetchPlaceReviews: async (lang) => createSampleSnapshot(lang),
    };

    const service = createGoogleReviewsService({
      placesClient,
      cache: createMemoryGoogleReviewsCache(),
    });
    const app = createTestApp(service);

    const res = await app.request('/v1/google-reviews?lang=id&minRating=5');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('public');
    const etag = res.headers.get('ETag');
    expect(etag).toBeTruthy();

    const parsed = GoogleReviewsEnvelopeSchema.parse(await res.json());
    expect(parsed.data.rating).toBe(4.9);
    expect(parsed.data.reviews).toHaveLength(1);

    const notModified = await app.request('/v1/google-reviews?lang=id&minRating=5', {
      headers: { 'If-None-Match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);

    const invalidLang = await app.request('/v1/google-reviews?lang=fr');
    expect(invalidLang.status).toBe(422);
    const errBody = ErrorResponseSchema.parse(await invalidLang.json());
    expect(errBody.errorCode).toBe('VALIDATION_ERROR');
  });

  test('GET /v1/google-reviews returns 503 when unconfigured', async () => {
    const service = createGoogleReviewsService({
      placesClient: createGooglePlacesClient({ apiKey: undefined, placeId: undefined }),
      cache: createMemoryGoogleReviewsCache(),
    });
    const app = createTestApp(service);

    const res = await app.request('/v1/google-reviews');
    expect(res.status).toBe(503);
    const errBody = ErrorResponseSchema.parse(await res.json());
    expect(errBody.errorCode).toBe('GOOGLE_REVIEWS_NOT_CONFIGURED');
  });

  test('POST /v1/admin/google-reviews/refresh enforces auth and admin role', async () => {
    const service = createGoogleReviewsService({
      placesClient: {
        placeId: TEST_PLACE_ID,
        isConfigured: () => true,
        fetchPlaceReviews: async (lang) => createSampleSnapshot(lang),
      },
      cache: createMemoryGoogleReviewsCache(),
    });
    const app = createTestApp(service);

    const unauth = await app.request('/v1/admin/google-reviews/refresh', { method: 'POST' });
    expect(unauth.status).toBe(401);

    const userToken = (await signAccessToken(userActor)).token;
    const forbidden = await app.request('/v1/admin/google-reviews/refresh', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ lang: 'id' }),
    });
    expect(forbidden.status).toBe(403);

    const adminToken = (await signAccessToken(adminActor)).token;
    const okRes = await app.request('/v1/admin/google-reviews/refresh', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ lang: 'en' }),
    });
    expect(okRes.status).toBe(200);
    const parsed = GoogleReviewsEnvelopeSchema.parse(await okRes.json());
    expect(parsed.data.languageCode).toBe('en');
  });
});

describe('Google Places env validation', () => {
  const baseEnv: Record<string, string> = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/test',
    JWT_ACCESS_SECRET: 'a-very-strong-random-test-secret-0123456789',
  };

  test('requires GOOGLE_PLACES_API_KEY and GOOGLE_PLACES_PLACE_ID together', () => {
    expect(() =>
      parseEnv({
        ...baseEnv,
        GOOGLE_PLACES_API_KEY: TEST_API_KEY,
      }),
    ).toThrow(/GOOGLE_PLACES_API_KEY and GOOGLE_PLACES_PLACE_ID must be set together/);

    const valid = parseEnv({
      ...baseEnv,
      GOOGLE_PLACES_API_KEY: TEST_API_KEY,
      GOOGLE_PLACES_PLACE_ID: TEST_PLACE_ID,
    });
    expect(isGooglePlacesConfigured(valid)).toBe(true);
  });

  test('rejects stale TTL smaller than fresh cache TTL', () => {
    expect(() =>
      parseEnv({
        ...baseEnv,
        GOOGLE_PLACES_CACHE_TTL_SEC: '3600',
        GOOGLE_PLACES_STALE_TTL_SEC: '600',
      }),
    ).toThrow(/GOOGLE_PLACES_STALE_TTL_SEC/);
  });
});
