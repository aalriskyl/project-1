import { describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import pino from 'pino';
import postgres from 'postgres';
import { z } from 'zod';
import { createApp } from '@/app.ts';
import { isMailDeliveryConfigured, parseEnv, resolveMailProviderKind } from '@/config/env.ts';
import * as schema from '@/db/schema/index.ts';
import { REDACTED_PATHS, serializeSafeError } from '@/lib/logging/logger.ts';
import { ErrorResponseSchema, ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { errorHandler } from '@/middlewares/error/error-handler.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import type { RateLimitStore } from '@/middlewares/security/rate-limit.ts';
import { createAuthRepository } from '@/modules/auth/auth.repository.ts';
import { AuthSessionEnvelopeSchema } from '@/modules/auth/auth.schema.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { createUsersRepository } from '@/modules/users/users.repository.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AppEnv } from '@/types/app.ts';

const OpenApiSummarySchema = z.object({
  openapi: z.string(),
  paths: z.record(z.string(), z.unknown()),
  components: z.object({
    securitySchemes: z.record(z.string(), z.unknown()),
  }),
});

describe('Application core invariants', () => {
  test('GET /health, GET /ready (200 & 503), GET /v1/openapi.json, and 404 envelope', async () => {
    const store = createInMemoryDatastore();
    let dbHealthy = true;

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      checkReadiness: () => Promise.resolve(dbHealthy),
    });

    const healthRes = await testApp.request('/health', {
      headers: { 'X-Request-Id': 'req-valid_123' },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('X-Request-Id')).toBe('req-valid_123');
    expect(healthRes.headers.get('X-Content-Type-Options')).toBe('nosniff');

    // Unsafe incoming X-Request-Id must be replaced rather than reflected.
    const unsafeIdRes = await testApp.request('/health', {
      headers: { 'X-Request-Id': 'bad id with spaces!' },
    });
    const sanitizedId = unsafeIdRes.headers.get('X-Request-Id') ?? '';
    expect(sanitizedId).toMatch(/^[a-zA-Z0-9._-]{1,128}$/);
    expect(sanitizedId).not.toBe('bad id with spaces!');

    const readyOk = await testApp.request('/ready');
    expect(readyOk.status).toBe(200);

    dbHealthy = false;
    const readyDown = await testApp.request('/ready');
    expect(readyDown.status).toBe(503);

    const openApiRes = await testApp.request('/v1/openapi.json');
    expect(openApiRes.status).toBe(200);
    const spec = OpenApiSummarySchema.parse(await openApiRes.json());
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/v1/auth/register']).toBeDefined();
    expect(spec.paths['/v1/users/me']).toBeDefined();
    expect(spec.components.securitySchemes['BearerAuth']).toBeDefined();

    // Compresses large JSON responses when client advertises gzip
    const gzippedOpenApiRes = await testApp.request('/v1/openapi.json', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(gzippedOpenApiRes.status).toBe(200);
    expect(gzippedOpenApiRes.headers.get('Content-Encoding')).toBe('gzip');

    const notFoundRes = await testApp.request('/v1/does-not-exist');
    expect(notFoundRes.status).toBe(404);
    const notFoundBody = ErrorResponseSchema.parse(await notFoundRes.json());
    expect(notFoundBody.success).toBe(false);
    expect(notFoundBody.errorCode).toBe('ROUTE_NOT_FOUND');

    const methodRes = await testApp.request('/v1/products', { method: 'POST' });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get('Allow')).toContain('GET');
    const methodBody = ErrorResponseSchema.parse(await methodRes.json());
    expect(methodBody.errorCode).toBe('METHOD_NOT_ALLOWED');
  });

  test('enforces CORS allowlist, body size limit, and hides internal SQL/stack errors on 500', async () => {
    const store = createInMemoryDatastore();
    const failingApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      checkReadiness: () =>
        Promise.reject(new Error('SELECT password_hash FROM users WHERE secret = 1')),
      maxBodyBytes: 64,
    });

    const allowedCors = await failingApp.request('/health', {
      headers: { Origin: 'http://localhost:3000' },
    });
    expect(allowedCors.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000');

    const disallowedCors = await failingApp.request('/health', {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(disallowedCors.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const oversizedRes = await failingApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'x'.repeat(200) }),
    });
    expect(oversizedRes.status).toBe(413);

    const internalErrRes = await failingApp.request('/ready');
    expect(internalErrRes.status).toBe(500);
    const rawText = await internalErrRes.text();
    expect(rawText).not.toContain('password_hash');
    expect(rawText).not.toContain('SELECT');
  });

  test('parseEnv rejects wildcard CORS, short JWT secrets, and invalid DB URLs', () => {
    const validBase = {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/db',
      CORS_ORIGINS: 'http://localhost:3000',
      JWT_ACCESS_SECRET: 'aB3dE5gH7jK9mN2pQ4rS6tV8xZ0aB3dE5gH',
    };

    expect(() => parseEnv(validBase)).not.toThrow();
    expect(() => parseEnv({ ...validBase, CORS_ORIGINS: '*' })).toThrow();
    expect(() => parseEnv({ ...validBase, JWT_ACCESS_SECRET: 'too-short' })).toThrow();
    expect(() => parseEnv({ ...validBase, DATABASE_URL: 'mysql://localhost/db' })).toThrow();
    expect(() => parseEnv({ ...validBase, DATABASE_URL: 'postgres://' })).toThrow();
    expect(() =>
      parseEnv({ ...validBase, NEXTJS_REVALIDATE_URL: 'http://localhost:3001/api/revalidate' }),
    ).toThrow(/NEXTJS_REVALIDATE/);
    expect(() => parseEnv({ ...validBase, NEXTJS_REVALIDATE_SECRET: 'a'.repeat(16) })).toThrow(
      /NEXTJS_REVALIDATE/,
    );
    expect(() => parseEnv({ ...validBase, NODE_ENV: 'production' })).toThrow();
    const production = {
      ...validBase,
      NODE_ENV: 'production',
      CORS_ORIGINS: 'https://app.example.com',
      REDIS_URL: 'redis://localhost:6379',
      RESEND_API_KEY: 're_x9K2mP7vQ4tR8nW1zC5bY6hJ3dF0gLqW7eR4tY8uI2oP5aS',
      MAIL_OUTBOX_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
      APP_PUBLIC_URL: 'https://example.com',
      CLIENT_IP_SOURCE: 'socket',
    };
    expect(() => parseEnv(production)).not.toThrow();
    expect(() => parseEnv({ ...production, CORS_ORIGINS: 'https://app.example.com/' })).toThrow(
      /CORS_ORIGINS/,
    );
    expect(() => parseEnv({ ...production, MAIL_OUTBOX_ENCRYPTION_KEY: 'a'.repeat(64) })).toThrow(
      /MAIL_OUTBOX_ENCRYPTION_KEY/,
    );
    expect(() => parseEnv({ ...production, CORS_ORIGINS: 'http://app.example.com' })).toThrow(
      /CORS_ORIGINS/,
    );
    expect(() => parseEnv({ ...production, RESEND_API_KEY: 're_your_resend_api_key' })).toThrow(
      /RESEND_API_KEY/,
    );
    expect(() => parseEnv({ ...production, APP_PUBLIC_URL: 'http://example.com' })).toThrow();
    expect(() => parseEnv({ ...production, TRUSTED_PROXY_IPS: 'trusted.example.com' })).toThrow();
    expect(() => parseEnv({ ...production, CLIENT_IP_SOURCE: undefined })).toThrow(
      /CLIENT_IP_SOURCE/,
    );
    expect(() => parseEnv({ ...production, CLIENT_IP_SOURCE: 'railway' })).not.toThrow();
    expect(() => parseEnv({ ...production, DATABASE_CA_CERT: 'not a pem' })).toThrow(
      /DATABASE_CA_CERT/,
    );
    expect(() => parseEnv({ ...production, CLIENT_IP_SOURCE: 'trusted-proxy' })).toThrow(
      /TRUSTED_PROXY_IPS/,
    );
    expect(() =>
      parseEnv({
        ...production,
        CLIENT_IP_SOURCE: 'trusted-proxy',
        TRUSTED_PROXY_IPS: '127.0.0.1',
      }),
    ).not.toThrow();
    expect(() =>
      parseEnv({
        ...production,
        JWT_ACCESS_SECRET: 'change-me-to-a-cryptographically-random-secret',
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);

    // Gmail OAuth2 mailer configuration in production (no RESEND_API_KEY needed)
    const { RESEND_API_KEY: _omittedResend, ...prodWithoutResend } = production;
    void _omittedResend;
    const gmailCreds = {
      GMAIL_CLIENT_ID: '123456789012-abcDEFghiJKL.apps.googleusercontent.com',
      GMAIL_CLIENT_SECRET: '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lW',
      GMAIL_REFRESH_TOKEN: '1//0gX9K2mP7vQ4tR8nW1zC5bY6hJ3dF0gLqW7eR4tY',
    };
    const explicitGmail = parseEnv({
      ...prodWithoutResend,
      MAIL_PROVIDER: 'gmail',
      ...gmailCreds,
    });
    expect(resolveMailProviderKind(explicitGmail)).toBe('gmail');
    expect(isMailDeliveryConfigured(explicitGmail)).toBe(true);

    const autoGmail = parseEnv({ ...prodWithoutResend, ...gmailCreds });
    expect(resolveMailProviderKind(autoGmail)).toBe('gmail');

    expect(() => parseEnv(prodWithoutResend)).toThrow(/RESEND_API_KEY/);
    expect(() => parseEnv({ ...prodWithoutResend, MAIL_PROVIDER: 'gmail' })).toThrow(
      /GMAIL_CLIENT_ID/,
    );
    expect(() => parseEnv({ ...prodWithoutResend, MAIL_PROVIDER: 'resend' })).toThrow(
      /RESEND_API_KEY/,
    );
    expect(() => parseEnv({ ...validBase, GMAIL_CLIENT_ID: gmailCreds.GMAIL_CLIENT_ID })).toThrow(
      /GMAIL_CLIENT_ID/,
    );
    expect(() =>
      parseEnv({
        ...prodWithoutResend,
        MAIL_PROVIDER: 'gmail',
        ...gmailCreds,
        GMAIL_CLIENT_SECRET: 'your-gmail-oauth-client-secret',
      }),
    ).toThrow(/GMAIL_CLIENT_SECRET/);
    expect(() =>
      parseEnv({
        ...prodWithoutResend,
        MAIL_PROVIDER: 'gmail',
        ...gmailCreds,
        GMAIL_REFRESH_TOKEN: 'replace-with-gmail-refresh-token',
      }),
    ).toThrow(/GMAIL_REFRESH_TOKEN/);
  });

  test('parseEnv defaults CORS to localhost:3000 outside production and requires it in production', () => {
    const base = {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/db',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
    };

    expect(parseEnv(base).CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(parseEnv({ ...base, NODE_ENV: 'test' }).CORS_ORIGINS).toEqual(['http://localhost:3000']);
    expect(parseEnv({ ...base, CORS_ORIGINS: 'http://localhost:5173' }).CORS_ORIGINS).toEqual([
      'http://localhost:5173',
    ]);
    expect(() => parseEnv({ ...base, NODE_ENV: 'production' })).toThrow(/CORS_ORIGINS/);
  });

  test('logs 5xx AppErrors server-side without leaking them to clients', async () => {
    const lines: string[] = [];
    const capturedLogger = pino(
      { level: 'error' },
      {
        write: (line: string) => {
          lines.push(line);
        },
      },
    );
    const probe = new Hono<AppEnv>();
    probe.use('*', (c, next) => {
      c.set('logger', capturedLogger);
      return next();
    });
    probe.get('/boom', () => {
      throw new ServiceUnavailableError('Dependency is down', 'SERVICE_UNAVAILABLE');
    });
    probe.onError(errorHandler);

    const res = await probe.request('/boom');
    expect(res.status).toBe(503);
    const body = ErrorResponseSchema.parse(await res.json());
    expect(body.errorCode).toBe('SERVICE_UNAVAILABLE');
    expect(lines.some((line) => line.includes('SERVICE_UNAVAILABLE'))).toBe(true);
  });

  test('maps an unsupported Content-Type to 400 instead of a server error', async () => {
    const store = createInMemoryDatastore();
    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
    });

    const res = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    const body = ErrorResponseSchema.parse(await res.json());
    expect(body.errorCode).toBe('BAD_REQUEST');
  });

  test('applies the global rate limiter once to the OpenAPI spec route', async () => {
    let count = 0;
    const rateLimitStore: RateLimitStore = {
      increment: () => Promise.resolve({ count: ++count, resetAtMs: Date.now() + 60_000 }),
    };
    const testApp = createApp({ rateLimitStore, globalRateLimitMax: 5 });

    expect((await testApp.request('/v1/openapi.json')).headers.get('RateLimit-Remaining')).toBe(
      '4',
    );
    expect((await testApp.request('/v1/openapi.json')).headers.get('RateLimit-Remaining')).toBe(
      '3',
    );
  });

  test('rejects NUL bytes in JSON object keys and public query params, while bounding publicCache ETag reads', async () => {
    const store = createInMemoryDatastore();
    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
    });

    // NUL byte inside a JSON key must be rejected with 422
    const nulKeyRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email\\u0000":"ada@example.com","password":"secret"}',
    });
    expect(nulKeyRes.status).toBe(422);
    expect(ErrorResponseSchema.parse(await nulKeyRes.json()).errorCode).toBe('VALIDATION_ERROR');

    // Uppercase Content-Type must not bypass rejectControlChars
    const upperContentTypeRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'Application/JSON' },
      body: '{"email":"ada\\u0000@example.com","password":"secret"}',
    });
    expect(upperContentTypeRes.status).toBe(422);
    expect(ErrorResponseSchema.parse(await upperContentTypeRes.json()).errorCode).toBe(
      'VALIDATION_ERROR',
    );

    // Logger error serializer strips DrizzleQueryError params/PII before writing stdout JSON
    const logLines: string[] = [];
    const safeLogger = pino(
      {
        level: 'error',
        serializers: { err: serializeSafeError },
        redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
      },
      { write: (line: string) => logLines.push(line) },
    );
    const drizzleErr = new DrizzleQueryError(
      'SELECT * FROM users WHERE email = $1',
      ['secret@example.com', '$argon2id$v=19$secret-hash'],
      new Error('invalid byte sequence'),
    );
    safeLogger.error({ err: drizzleErr }, 'db failure');
    const serializedLog = logLines.join('\n');
    expect(serializedLog).not.toContain('secret@example.com');
    expect(serializedLog).not.toContain('$argon2id$');
    expect(serializedLog).toContain('[REDACTED]');

    // NUL bytes in query params must be rejected with 422
    expect((await testApp.request('/v1/articles?tag=a%00b')).status).toBe(422);
    expect((await testApp.request('/v1/seo/structured-data?type=product&slug=a%00b')).status).toBe(
      422,
    );
    expect((await testApp.request('/v1/products?specs=engine:contains:a%00b')).status).toBe(422);

    // publicCache skips ETag when JSON response exceeds maxEtagBodyBytes even without Content-Length
    const probe = new Hono<AppEnv>();
    probe.use('*', publicCache({ maxAgeSec: 60, maxEtagBodyBytes: 64 }));
    probe.get('/small', (c) => c.json({ ok: true }));
    probe.get('/large', (c) => c.json({ payload: 'x'.repeat(256) }));

    const smallRes = await probe.request('/small');
    expect(smallRes.headers.get('Cache-Control')).toContain('public');
    expect(smallRes.headers.get('ETag')).toBeTruthy();

    const largeRes = await probe.request('/large');
    expect(largeRes.headers.get('Cache-Control')).toContain('public');
    expect(largeRes.headers.get('ETag')).toBeNull();

    // 304 responses must not retain or resurrect a prior Content-Length header
    const withLenProbe = new Hono<AppEnv>();
    withLenProbe.use('*', publicCache({ maxAgeSec: 60 }));
    withLenProbe.get('/sized', (c) => c.body('{"ok":true}', 200, { 'Content-Length': '11' }));
    const firstSized = await withLenProbe.request('/sized');
    const sizedEtag = firstSized.headers.get('ETag') ?? '';
    const notModSized = await withLenProbe.request('/sized', {
      headers: { 'If-None-Match': sizedEtag },
    });
    expect(notModSized.status).toBe(304);
    expect(notModSized.headers.get('Content-Length')).toBeNull();
  });
});

const liveTestDbUrl = process.env['TEST_DATABASE_URL'];

describe.skipIf(!liveTestDbUrl)('PostgreSQL integration suite (real test DB)', () => {
  test('verifies RLS enabled on public tables and runs end-to-end auth + users flow', async () => {
    if (!liveTestDbUrl) {
      return;
    }

    const client = postgres(liveTestDbUrl, { prepare: false, max: 2, onnotice: false });
    const testDb = drizzle(client, { schema });

    try {
      const rlsRows = await testDb.execute<{ tablename: string; rowsecurity: boolean }>(sql`
        select tablename, rowsecurity
        from pg_tables
        where schemaname = 'public'
      `);
      expect(rlsRows.length).toBeGreaterThanOrEqual(14);
      for (const row of rlsRows) {
        expect(row.rowsecurity, `RLS must be enabled on public.${row.tablename}`).toBe(true);
      }

      const liveApp = createApp({
        authService: createAuthService(createAuthRepository(testDb)),
        usersService: createUsersService(createUsersRepository(testDb)),
        checkReadiness: async () => {
          await testDb.execute(sql`select 1`);
          return true;
        },
      });

      const uniqueEmail = `itest-${Date.now()}@example.com`;
      const regRes = await liveApp.request('/v1/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: uniqueEmail,
          password: 'correct-horse-battery-staple',
          displayName: 'Integration User',
        }),
      });
      expect(regRes.status).toBe(201);
      const regJson = AuthSessionEnvelopeSchema.parse(await regRes.json());

      const meRes = await liveApp.request('/v1/users/me', {
        headers: { Authorization: `Bearer ${regJson.data.tokens.accessToken}` },
      });
      expect(meRes.status).toBe(200);
    } finally {
      await client.end({ timeout: 5 });
    }
  });
});
