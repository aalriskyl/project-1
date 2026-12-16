import { describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import sharp from 'sharp';
import { createApp } from '@/app.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { StorageProvider } from '@/lib/integrations/storage.ts';
import { serializeSafeError } from '@/lib/logging/logger.ts';
import { sanitizeAuditMetadata } from '@/lib/shared/audit-diff.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { createInquiriesService } from '@/modules/inquiries/inquiries.service.ts';
import { createMediaService } from '@/modules/media/media.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { InquiriesRepository } from '@/types/inquiries.types.ts';

const ADMIN_ACTOR: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'admin@tsuzumi.test',
  role: 'admin',
};

describe('Wave 2 security & review media hardening regressions', () => {
  test('H1: rejectControlChars preserves 413 on streaming/chunked oversized JSON and blocks NUL in non-q query params', async () => {
    const store = createInMemoryDatastore();
    const app = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      maxBodyBytes: 64,
    });

    // Streaming body with NO Content-Length header forces bodyLimit to reject on stream read
    const oversizedText = JSON.stringify({ email: 'ada@example.com', password: 'x'.repeat(256) });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(oversizedText));
        controller.close();
      },
    });
    const res = await app.request(
      new Request('http://localhost/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream,
      }),
    );
    expect(res.status).toBe(413);

    // Non-`q` query param carrying %00 NUL byte must be rejected with 422 before hitting DB
    const nulQueryRes = await app.request('/v1/products?category=genset%00admin');
    expect(nulQueryRes.status).toBe(422);
  });

  test('H2: sanitizeMarkdown blocks multiline reference links, 513-999 char labels, declarations, and zero-padded numeric entities', () => {
    // Multiline CommonMark §4.7 link reference definition
    const multilineRef = '[click][a\nb]\n\n[a\nb]: javascript:alert(1)\n\nSafe text';
    const cleanedMulti = sanitizeMarkdown(multilineRef);
    expect(cleanedMulti.toLowerCase()).not.toContain('javascript:');
    expect(cleanedMulti).toContain('Safe text');

    // Label length between 513 and 999 chars
    const longLabel = 'a'.repeat(600);
    const longRef = `[${longLabel}]: javascript:alert(1)\nOK`;
    expect(sanitizeMarkdown(longRef).toLowerCase()).not.toContain('javascript:');

    // Declarations & processing instructions
    expect(sanitizeMarkdown('Hello <![CDATA[<script>alert(1)</script>]]> world')).not.toContain(
      'CDATA',
    );
    expect(sanitizeMarkdown('Hello <?xml version="1.0"?> world')).not.toContain('<?xml');

    // 9+ digit zero-padded numeric entity for ':' (58)
    const zeroPadded = '[click](javascript&#00000000058;alert(1))';
    expect(sanitizeMarkdown(zeroPadded).toLowerCase()).not.toContain('javascript');

    // Benign markdown remains intact
    const safe = 'Read [docs](https://tsuzumijapan.com/specs)!\n\n[ref]: https://tsuzumijapan.com';
    expect(sanitizeMarkdown(safe)).toBe(safe);
  });

  test('H3: forgotPassword invalidates prior reset tokens and enforces rolling 24h cap atomically', async () => {
    const store = createInMemoryDatastore();
    const sentUrls: string[] = [];
    const authService = createAuthService(store.authRepo, {
      forgotPasswordCooldownMs: 0,
      forgotPasswordMinDurationMs: 0,
      mailer: {
        sendPasswordResetEmail: async (payload) => {
          sentUrls.push(payload.resetUrl);
        },
        sendEmailVerificationEmail: async () => {},
        sendOrderNotificationEmail: async () => {},
        sendInquiryEmail: async () => {},
      },
    });

    store.seedUser({
      id: generateId(),
      email: 'reset-cap@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Reset User',
      role: 'user',
    });

    // Issue 2 reset tokens -> first token must be invalidated by the second
    await authService.forgotPassword({ email: 'reset-cap@tsuzumi.test' });
    await authService.forgotPassword({ email: 'reset-cap@tsuzumi.test' });
    expect(sentUrls).toHaveLength(2);

    const firstToken = new URL(sentUrls[0] ?? '').searchParams.get('token') ?? '';
    const secondToken = new URL(sentUrls[1] ?? '').searchParams.get('token') ?? '';
    expect(firstToken.length).toBeGreaterThan(10);
    expect(secondToken.length).toBeGreaterThan(10);

    // First token is now invalidated; attempting reset with it must fail
    await expect(
      authService.resetPassword({ token: firstToken, newPassword: 'NewStrongPassword123!' }),
    ).rejects.toThrow();

    // Rolling 24h cap = 10 tokens total (2 already issued -> 8 more allowed, 11th suppressed)
    for (let i = 0; i < 12; i += 1) {
      await authService.forgotPassword({ email: 'reset-cap@tsuzumi.test' });
    }
    expect(sentUrls).toHaveLength(10);
  });

  test('H9 & H11: admin review uploads use private quarantine and compensate public publish on concurrent orphan sweep', async () => {
    const store = createInMemoryDatastore();
    let recordedQuarantine: boolean | undefined;
    const deletedObjects: Array<{ bucket: string; paths: readonly string[] }> = [];

    const validJpeg = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 20, b: 20 } },
    })
      .jpeg()
      .toBuffer();

    const fakeProvider: StorageProvider = {
      createSignedImageUpload: async (input) => {
        recordedQuarantine = input.quarantine;
        return {
          uploadUrl: 'https://example.supabase.co/upload/signed',
          token: 'signed-token',
          publicUrl:
            'https://example.supabase.co/storage/v1/object/public/public-assets/reviews/test.webp',
          bucket: input.quarantine === true ? 'review-uploads' : 'public-assets',
          objectPath: 'reviews/test.webp',
          expiresInSec: 600,
          requiredHeaders: { 'Content-Type': input.contentType },
        };
      },
      verifyImageUpload: async () => {},
      downloadImage: async () => new Uint8Array(validJpeg),
      publishSanitizedImage: async (objectPath) => ({
        bucket: 'public-assets',
        publicUrl: `https://example.supabase.co/storage/v1/object/public/public-assets/${objectPath}`,
        contentType: 'image/webp',
        expectedBytes: 128,
      }),
      deleteObjects: async (bucket, paths) => {
        deletedObjects.push({ bucket, paths });
      },
    };

    // Simulate concurrent sweepOrphans by making markVerified return null
    const racingRepo = {
      ...store.mediaRepo,
      markVerified: async () => null,
    };

    const mediaService = createMediaService(racingRepo, fakeProvider);
    const issued = await mediaService.createUploadUrl(ADMIN_ACTOR, {
      folder: 'reviews',
      contentType: 'image/jpeg',
      contentLengthBytes: 1024,
    });
    // H11: admin upload to 'reviews' MUST enter private quarantine
    expect(recordedQuarantine).toBe(true);
    expect(issued.bucket).toBe('review-uploads');

    // H9: concurrent orphan sweep returning null from markVerified must trigger compensating public delete
    await expect(mediaService.completeUpload(ADMIN_ACTOR, issued.uploadId)).rejects.toThrow(
      ConflictError,
    );
    expect(deletedObjects).toEqual([{ bucket: 'public-assets', paths: ['reviews/test.webp'] }]);
  });

  test('H13: inquiry retry throws ConflictError (409) instead of raw 500 on repeated unique violations', async () => {
    const store = createInMemoryDatastore();
    const pgUniqueError = Object.assign(
      new postgres.PostgresError('duplicate key inquiry_number'),
      { code: '23505' },
    );
    const collidingRepo: InquiriesRepository = {
      findByIdempotencyKey: async () => null,
      findById: async () => null,
      createWithDelivery: async () => {
        throw pgUniqueError;
      },
      listCursor: async () => [],
      listOffset: async () => ({ items: [], total: 0 }),
      updateById: async () => null,
      bulkUpdateStatus: async () => [],
      bulkDeleteByIds: async () => [],
    };

    const inquiriesService = createInquiriesService({
      inquiriesRepo: collidingRepo,
      productsRepo: store.productsRepo,
    });

    await expect(
      inquiriesService.submit({
        name: 'Budi',
        email: 'budi@example.com',
        phone: '+628123456789',
        message: 'Minta penawaran',
      }),
    ).rejects.toThrow(ConflictError);
  });

  test('logger deep cause truncation & audit-diff snake_case/depth/cycle guards', () => {
    // Deep error cause chain (> MAX_ERR_CAUSE_DEPTH = 4) must truncate rather than leak raw params
    const deepSecretCause = Object.assign(new Error('DB error\nparams: secret_pw_123'), {
      params: ['super-secret-password'],
      query: 'SELECT * FROM users WHERE password_hash = $1',
    });
    let nested: Error = deepSecretCause;
    for (let i = 0; i < 6; i += 1) {
      nested = new Error(`layer ${i}`, { cause: nested });
    }
    const serialized = serializeSafeError(nested);
    const serializedJson = JSON.stringify(serialized);
    expect(serializedJson).toContain('[Truncated cause]');
    expect(serializedJson).not.toContain('super-secret-password');
    expect(serializedJson).not.toContain('secret_pw_123');

    // AggregateError child errors are also scrubbed
    const agg = new AggregateError([deepSecretCause], 'batch failed');
    const aggJson = JSON.stringify(serializeSafeError(agg));
    expect(aggJson).not.toContain('super-secret-password');
    expect(aggJson).not.toContain('secret_pw_123');

    // audit-diff redacts snake_case secrets & safely caps cycles/arrays
    const circular: Record<string, unknown> = {
      api_key: 'sk_live_123',
      google_sub: '10492384',
      private_key: '-----BEGIN KEY-----',
      otp: '123456',
      reset_url: 'https://app.test/reset?token=abc',
      bigArray: Array.from({ length: 80 }, (_, idx) => idx),
    };
    circular['self'] = circular;
    const sanitized = sanitizeAuditMetadata(circular);
    expect(sanitized['api_key']).toBe('[REDACTED]');
    expect(sanitized['google_sub']).toBe('[REDACTED]');
    expect(sanitized['private_key']).toBe('[REDACTED]');
    expect(sanitized['otp']).toBe('[REDACTED]');
    expect(sanitized['reset_url']).toBe('[REDACTED]');
    expect(sanitized['self']).toBe('[Circular]');
    expect(Array.isArray(sanitized['bigArray'])).toBe(true);
    expect((sanitized['bigArray'] as unknown[]).length).toBe(51); // 50 items + truncation marker
  });
});
