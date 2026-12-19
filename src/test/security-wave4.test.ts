import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { createApp } from '@/app.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { ResponseCache } from '@/lib/cache/cache.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { createArticlesService } from '@/modules/articles/articles.service.ts';
import { ListArticlesQuerySchema } from '@/modules/articles/articles.schema.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import { createPortfoliosService } from '@/modules/portfolios/portfolios.service.ts';
import { ListPublicPortfoliosQuerySchema } from '@/modules/portfolios/portfolios.schema.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';

class RecordingCache implements ResponseCache {
  readonly values = new Map<string, unknown>();

  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const raw = this.values.get(key);
    if (raw === undefined) return Promise.resolve(null);
    const parsed = schema.safeParse(raw);
    return Promise.resolve(parsed.success ? parsed.data : null);
  }

  snapshotTags(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }

  setJson(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  invalidateTags(): Promise<void> {
    return Promise.resolve();
  }
}

describe('Wave 1 security audit fixes (H1–H5)', () => {
  test('H1: portfolios ?q= and articles ?tag=/page>5 bypass Redis cache', async () => {
    const store = createInMemoryDatastore();
    const cache = new RecordingCache();
    const portfoliosService = createPortfoliosService(store.portfoliosRepo, { cache });
    const articlesService = createArticlesService(store.articlesRepo, { cache });

    await portfoliosService.listPublicPortfolios(
      ListPublicPortfoliosQuerySchema.parse({ limit: 20, q: 'arbitrary-attacker-string-1' }),
    );
    await portfoliosService.listPublicPortfolios(
      ListPublicPortfoliosQuerySchema.parse({ limit: 20, q: 'arbitrary-attacker-string-2' }),
    );
    expect(cache.values.size).toBe(0);

    await portfoliosService.listPublicPortfolios(
      ListPublicPortfoliosQuerySchema.parse({ limit: 20 }),
    );
    expect(cache.values.size).toBe(1);

    await articlesService.listPublishedArticles(
      ListArticlesQuerySchema.parse({ limit: 10, tag: 'attacker-tag-1' }),
    );
    await articlesService.listPublishedArticles(
      ListArticlesQuerySchema.parse({ limit: 10, page: 6 }),
    );
    expect(cache.values.size).toBe(1);

    await articlesService.listPublishedArticles(
      ListArticlesQuerySchema.parse({ limit: 10, page: 1 }),
    );
    expect(cache.values.size).toBe(2);
  });

  test('H2: sanitizeMarkdown strips container-block reference links and heavily zero-padded numeric entities', () => {
    const blockquoteDef = '> [x]: javascript:alert(1)\n\n[click][x]';
    expect(sanitizeMarkdown(blockquoteDef)).not.toMatch(/javascript:/i);

    const bulletDef = '- [x]: javascript:alert(1)\n\n[click][x]';
    expect(sanitizeMarkdown(bulletDef)).not.toMatch(/javascript:/i);

    const orderedDef = '1. [x]: javascript:alert(1)\n\n[click][x]';
    expect(sanitizeMarkdown(orderedDef)).not.toMatch(/javascript:/i);

    const zeroPaddedEntity = `click [here](javascript&#${'0'.repeat(70)}58;alert(1))`;
    const cleaned = sanitizeMarkdown(zeroPaddedEntity);
    expect(cleaned).not.toContain('](');
    expect(cleaned).not.toMatch(/javascript/i);
  });

  test('H3: cart line cap (50) and retryPayment attempt/window limits are enforced', async () => {
    let currentNow = new Date('2026-12-19T00:00:00.000Z');
    const userId = generateId();
    const state = createInMemoryCommerceState();
    const zoneId = generateId();
    state.zones.set(zoneId, {
      id: zoneId,
      name: 'Jabodetabek',
      provinceCode: '31',
      baseRateIdr: 50_000,
      perKgRateIdr: 1_000,
      maxInstantWeightKg: '500.00',
      isActive: true,
      createdAt: currentNow,
      updatedAt: currentNow,
      createdBy: null,
      updatedBy: null,
    });

    for (let i = 0; i < 51; i += 1) {
      const id = generateId();
      state.products.set(id, {
        id,
        name: `Product ${i}`,
        slug: `product-${i}`,
        sku: `SKU-${i}`,
        priceIdr: 100_000,
        requiresQuote: false,
        stock: 10,
        weightKg: '1.00',
        isActive: true,
        deletedAt: null,
      });
    }

    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: 'test-webhook-token-1234',
      now: () => currentNow,
    });
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      now: () => currentNow,
    });

    const allIds = [...state.products.keys()];
    for (let i = 0; i < 50; i += 1) {
      const id = allIds[i];
      if (id === undefined) throw new Error('Expected product id');
      await service.addToCart(userId, id, 1);
    }
    const overflowId = allIds[50];
    const firstId = allIds[0];
    if (overflowId === undefined || firstId === undefined) {
      throw new Error('Expected product ids');
    }
    await expect(service.addToCart(userId, overflowId, 1)).rejects.toMatchObject({
      statusCode: 409,
    });

    // Clear cart and test payment retry cap (3 max)
    await service.clearCart(userId);
    await service.addToCart(userId, firstId, 1);
    const order = await service.createCheckout(userId, {
      deliveryMethod: 'truck_delivery',
      provinceCode: '31',
      shippingRecipient: 'Test User',
      shippingPhone: '08123456789',
      shippingAddress: 'Jl. Test 123',
      idempotencyKey: 'retry-cap-test',
    });

    // Expire payment 1, retry -> payment 2
    currentNow = new Date(currentNow.getTime() + 25 * 60 * 60 * 1_000);
    await service.retryPayment(userId, order.order.id);
    // Expire payment 2, retry -> payment 3
    for (const [pid, p] of state.payments.entries()) {
      state.payments.set(pid, { ...p, expiresAt: new Date(currentNow.getTime() - 1_000) });
    }
    await service.retryPayment(userId, order.order.id);
    // Expire payment 3, retry -> 4th attempt must be rejected
    for (const [pid, p] of state.payments.entries()) {
      state.payments.set(pid, { ...p, expiresAt: new Date(currentNow.getTime() - 1_000) });
    }
    await expect(service.retryPayment(userId, order.order.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'INVALID_ORDER_STATE',
    });
  });

  test('H4: freeShipping voucher rejected on quote orders; approveQuote validates combined discount', async () => {
    const fixedNow = new Date('2026-12-19T00:00:00.000Z');
    const userId = generateId();
    const admin = { id: generateId(), email: 'admin@tsuzumi.test', role: 'admin' as const };
    const state = createInMemoryCommerceState();
    const prodId = generateId();
    state.products.set(prodId, {
      id: prodId,
      name: 'Quote Genset',
      slug: 'quote-genset',
      sku: 'QG-1',
      priceIdr: 1_000_000,
      requiresQuote: true,
      stock: 5,
      weightKg: '100.00',
      isActive: true,
      deletedAt: null,
    });
    const freeShipId = generateId();
    state.vouchers.set(freeShipId, {
      id: freeShipId,
      code: 'FREESHIP1',
      name: 'Free Shipping',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validUntil: new Date('2026-12-31T23:59:59.000Z'),
      minPurchaseIdr: 0,
      jabodetabekOnly: false,
      allowedRegencyCodes: [],
      applicableProductIds: [],
      oneTimePerCustomer: false,
      maxTotalUses: 10,
      usedCount: 0,
      discountType: 'fixed',
      discountValue: 100_000,
      maxDiscountIdr: null,
      freeShipping: true,
      isActive: true,
      createdAt: fixedNow,
      updatedAt: fixedNow,
      deletedAt: null,
      createdBy: null,
      updatedBy: null,
    });
    const promoId = generateId();
    state.vouchers.set(promoId, {
      id: promoId,
      code: 'DISC200',
      name: '200k Off',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validUntil: new Date('2026-12-31T23:59:59.000Z'),
      minPurchaseIdr: 0,
      jabodetabekOnly: false,
      allowedRegencyCodes: [],
      applicableProductIds: [],
      oneTimePerCustomer: false,
      maxTotalUses: 10,
      usedCount: 0,
      discountType: 'fixed',
      discountValue: 200_000,
      maxDiscountIdr: null,
      freeShipping: false,
      isActive: true,
      createdAt: fixedNow,
      updatedAt: fixedNow,
      deletedAt: null,
      createdBy: null,
      updatedBy: null,
    });

    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: 'test-webhook-token-1234',
      now: () => fixedNow,
    });
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      now: () => fixedNow,
    });

    await service.addToCart(userId, prodId, 1);
    await expect(
      service.createCheckout(userId, {
        deliveryMethod: 'truck_delivery',
        provinceCode: '99',
        shippingRecipient: 'Test',
        shippingPhone: '08123456789',
        shippingAddress: 'Outer Island',
        voucherCode: 'FREESHIP1',
        idempotencyKey: 'h4-freeship',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'VOUCHER_INELIGIBLE' });

    const quoteOrder = await service.createCheckout(userId, {
      deliveryMethod: 'truck_delivery',
      provinceCode: '99',
      shippingRecipient: 'Test',
      shippingPhone: '08123456789',
      shippingAddress: 'Outer Island',
      voucherCode: 'DISC200',
      idempotencyKey: 'h4-disc200',
    });

    await expect(
      service.approveQuote(admin, quoteOrder.order.id, {
        shippingIdr: 100_000,
        discountIdr: 950_000,
      }),
    ).rejects.toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });
  });

  test('H5: refresh token reuse increments tokenVersion and immediately invalidates live JWT', async () => {
    const store = createInMemoryDatastore();
    let verifyToken = '';
    const authService = createAuthService(store.authRepo, {
      mailer: {
        sendPasswordResetEmail: () => Promise.resolve(),
        sendEmailVerificationEmail: (input) => {
          verifyToken = new URL(input.verifyUrl).searchParams.get('token') ?? '';
          return Promise.resolve();
        },
        sendInquiryEmail: () => Promise.resolve(),
        sendOrderNotificationEmail: () => Promise.resolve(),
      },
    });
    const app = createApp({
      authService,
      usersService: createUsersService(store.usersRepo),
      globalRateLimitMax: 1000,
      authRateLimitMax: 1000,
    });

    await authService.register({
      email: 'reuse@example.com',
      password: 'correct-horse-battery-staple',
      displayName: 'Reuse Victim',
    });
    const verified = await authService.verifyEmail({ token: verifyToken });
    const rotated = await authService.refresh({ refreshToken: verified.tokens.refreshToken });

    // Attacker's live access token works before reuse detection
    const before = await app.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${rotated.tokens.accessToken}` },
    });
    expect(before.status).toBe(200);

    // Victim replays the old refresh token -> triggers REFRESH_TOKEN_REUSED
    await expect(
      authService.refresh({ refreshToken: verified.tokens.refreshToken }),
    ).rejects.toMatchObject({ code: 'REFRESH_TOKEN_REUSED' });

    // Live access token from the rotated session MUST now be rejected immediately
    const after = await app.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${rotated.tokens.accessToken}` },
    });
    expect(after.status).toBe(401);
  });

  test('M2 & M4: logout revokes descendant rotated token family and auth responses send Cache-Control: no-store', async () => {
    const store = createInMemoryDatastore();
    let verifyToken = '';
    const authService = createAuthService(store.authRepo, {
      mailer: {
        sendPasswordResetEmail: () => Promise.resolve(),
        sendEmailVerificationEmail: (input) => {
          verifyToken = new URL(input.verifyUrl).searchParams.get('token') ?? '';
          return Promise.resolve();
        },
        sendInquiryEmail: () => Promise.resolve(),
        sendOrderNotificationEmail: () => Promise.resolve(),
      },
    });
    const app = createApp({
      authService,
      usersService: createUsersService(store.usersRepo),
      globalRateLimitMax: 1000,
      authRateLimitMax: 1000,
    });

    await authService.register({
      email: 'logout@example.com',
      password: 'correct-horse-battery-staple',
      displayName: 'Logout User',
    });
    const verified = await authService.verifyEmail({ token: verifyToken });
    const rotated = await authService.refresh({ refreshToken: verified.tokens.refreshToken });

    // Authenticated response carries Cache-Control: no-store
    const meRes = await app.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${rotated.tokens.accessToken}` },
    });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get('Cache-Control')).toBe('no-store');

    // Logging out with the OLD pre-rotated token still revokes the descendant token family
    const logoutRes = await app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: verified.tokens.refreshToken }),
    });
    expect(logoutRes.status).toBe(204);
    expect(logoutRes.headers.get('Cache-Control')).toBe('no-store');

    await expect(
      authService.refresh({ refreshToken: rotated.tokens.refreshToken }),
    ).rejects.toMatchObject({ code: 'INVALID_REFRESH_TOKEN' });
  });

  test('M6 & M12 & M14: 8-digit inquiry numbers, google-places HTTPS URL sanitization, and prod Redis TLS', async () => {
    const { generateInquiryNumber } = await import('@/modules/inquiries/inquiries.service.ts');
    expect(generateInquiryNumber({ now: new Date('2026-12-19T00:00:00.000Z') })).toMatch(
      /^PEN-19122026-\d{8}$/,
    );
    expect(
      generateInquiryNumber({
        salesName: 'Very Long Sales Representative Name',
        now: new Date('2026-12-19T00:00:00.000Z'),
      }).length,
    ).toBeLessThanOrEqual(40);

    const { createGooglePlacesClient } = await import('@/lib/integrations/google-places.ts');
    const client = createGooglePlacesClient({
      apiKey: 'AIzaSyTestKey1234567890abcdef',
      placeId: 'ChIJTestPlaceId1234567890',
      fallbackMapsUrl: 'javascript:alert(1)',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            id: 'ChIJTestPlaceId1234567890',
            rating: 5,
            userRatingCount: 1,
            googleMapsUri: 'javascript:alert(1)',
            reviews: [
              {
                rating: 5,
                authorAttribution: {
                  displayName: 'Bob',
                  photoUri: 'http://insecure.example/photo.png',
                  uri: 'javascript:alert(2)',
                },
                googleMapsUri: 'data:text/html,<script>',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    const snapshot = await client.fetchPlaceReviews('id');
    expect(snapshot.mapsUri).toBeNull();
    expect(snapshot.reviews[0]?.photo).toBeNull();
    expect(snapshot.reviews[0]?.link).toBeNull();

    const { parseEnv } = await import('@/config/env.ts');
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        CORS_ORIGINS: 'https://tsuzumijapan.com',
        DATABASE_URL: 'postgresql://postgres:secret@db.example.com:6543/postgres',
        JWT_ACCESS_SECRET: 'k8f92mX4pQ7vL1wZ6nR3tB5yC0dH8jS2',
        CLIENT_IP_SOURCE: 'railway',
        REDIS_URL: 'redis://external-redis.example.com:6379',
        MAIL_OUTBOX_ENCRYPTION_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        RESEND_API_KEY: 're_prod_k8f92mX4pQ7vL1wZ6nR3',
        APP_PUBLIC_URL: 'https://tsuzumijapan.com',
      }),
    ).toThrow(/REDIS_URL must use rediss:\/\//);
  });

  test('M10 & cache URL hardening: review imageUrls reject legacy S3 & non-reviews paths; Redis cache sanitizes tampered URLs', async () => {
    const { isAllowedReviewImageUrl } = await import('@/lib/shared/asset-url.ts');
    const prodPolicy = {
      nodeEnv: 'production' as const,
      supabaseUrl: 'https://proj.supabase.co',
      bucket: 'public-assets',
    };

    // Legacy S3 host must be rejected for customer reviews
    expect(
      isAllowedReviewImageUrl(
        'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/products/foo.webp',
        prodPolicy,
      ),
    ).toBe(false);
    // Non-reviews folder on Supabase must be rejected for customer reviews
    expect(
      isAllowedReviewImageUrl(
        'https://proj.supabase.co/storage/v1/object/public/public-assets/products/foo.webp',
        prodPolicy,
      ),
    ).toBe(false);
    // Path traversal out of reviews/ must be rejected
    expect(
      isAllowedReviewImageUrl(
        'https://proj.supabase.co/storage/v1/object/public/public-assets/reviews/../products/foo.webp',
        prodPolicy,
      ),
    ).toBe(false);
    // Valid verified reviews/ upload is allowed
    expect(
      isAllowedReviewImageUrl(
        'https://proj.supabase.co/storage/v1/object/public/public-assets/reviews/2026/12/photo.webp',
        prodPolicy,
      ),
    ).toBe(true);

    // Tampered Redis entry in google-reviews cache must drop non-HTTPS/JS URLs on read
    const { createRedisGoogleReviewsCache } =
      await import('@/modules/google-reviews/google-reviews.cache.ts');
    const tampered = JSON.stringify({
      fetchedAtMs: 1_700_000_000_000,
      snapshot: {
        placeName: 'Store',
        rating: 5,
        total: 1,
        mapsUri: 'javascript:alert(1)',
        languageCode: 'id',
        reviews: [
          {
            author: 'Mallory',
            photo: 'http://insecure.example/x.png',
            link: 'data:text/html,<script>',
            rating: 5,
            text: 'hi',
            when: 'today',
            publishTime: null,
            originalLanguageCode: 'id',
          },
        ],
      },
    });
    const cache = createRedisGoogleReviewsCache({
      send: (cmd) => Promise.resolve(cmd === 'GET' ? tampered : 'OK'),
    });
    const loaded = await cache.get('ChIJTestPlaceId1234567890', 'id');
    expect(loaded?.snapshot.mapsUri).toBeNull();
    expect(loaded?.snapshot.reviews[0]?.photo).toBeNull();
    expect(loaded?.snapshot.reviews[0]?.link).toBeNull();
  });
});
