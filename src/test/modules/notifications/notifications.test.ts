import { describe, expect, test } from 'bun:test';
import pino from 'pino';
import { z } from 'zod';
import {
  buildEmailVerificationTemplate,
  buildOrderLifecycleTemplate,
  buildPasswordResetTemplate,
} from '@/lib/integrations/email-templates.ts';
import {
  decryptMail,
  decryptOutboxMail,
  encryptEmailVerificationMail,
  encryptMail,
  encryptOrderNotificationMail,
} from '@/lib/integrations/mail-outbox-crypto.ts';
import { createGmailMailProvider, createMailProvider } from '@/lib/integrations/mailer.ts';
import { createNotificationsService } from '@/modules/notifications/notifications.service.ts';
import type { NotificationsRepository } from '@/types/notifications.types.ts';
import type { MailOutboxRow } from '@/db/schema/mail-outbox.ts';

const key = 'a'.repeat(64);
const email = {
  to: 'ada@example.com',
  displayName: 'Ada',
  resetUrl: 'https://example.com/reset?token=sensitive',
  expiresInMinutes: 30,
};
describe('Durable password-reset delivery', () => {
  test('encrypts reset links and authenticates ciphertext', async () => {
    const payload = await encryptMail(email, key);
    expect(payload).not.toContain('sensitive');
    expect(payload).not.toContain(email.to);
    expect(await decryptMail(payload, key)).toEqual(email);
    await expect(decryptMail(payload, 'b'.repeat(64))).rejects.toThrow();
    await expect(decryptMail(`${payload}.extra`, key)).rejects.toThrow();
  });
  test('retains jobs for retry, reuses idempotency key, and clears successful payloads', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    let row: MailOutboxRow | null = {
      id: '01936c8e-7f2a-7000-8000-000000000111',
      payload: await encryptMail(email, key),
      attempts: 1,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 1800000),
      nextAttemptAt: now,
      leaseId: '01936c8e-7f2a-7000-8000-000000000112',
      leaseUntil: new Date(now.getTime() + 30000),
      finishedAt: null,
    };
    const retries: Date[] = [];
    const finished: string[] = [];
    const keys: (string | undefined)[] = [];
    const repo: NotificationsRepository = {
      enqueue: () => Promise.resolve(),
      claim: () => Promise.resolve(row),
      retry(_id, _lease, next) {
        retries.push(next);
        return Promise.resolve();
      },
      finish(id) {
        finished.push(id);
        row = null;
        return Promise.resolve();
      },
      pruneFinished: () => Promise.resolve(0),
    };
    let fail = true;
    const service = createNotificationsService(
      repo,
      {
        sendPasswordResetEmail(input) {
          keys.push(input.idempotencyKey);
          return fail ? Promise.reject(new Error('provider failure')) : Promise.resolve();
        },
        sendEmailVerificationEmail() {
          return Promise.resolve();
        },
        sendInquiryEmail() {
          return Promise.resolve();
        },
        sendOrderNotificationEmail() {
          return Promise.resolve();
        },
      },
      key,
      pino({ level: 'silent' }),
      () => now,
    );
    expect(await service.processNext()).toBe(true);
    expect(retries[0]?.getTime()).toBe(now.getTime() + 5000);
    expect(finished).toHaveLength(0);
    fail = false;
    expect(await service.processNext()).toBe(true);
    expect(finished).toHaveLength(1);
    expect(keys[0]).toBe(keys[1]);
    expect(await service.processNext()).toBe(false);
  });
  test('throws on missing credentials and non-success delivery responses', async () => {
    await expect(
      createMailProvider({ from: 'noreply@example.com' }).sendPasswordResetEmail(email),
    ).rejects.toMatchObject({ code: 'MAIL_NOT_CONFIGURED' });
    const mockFetch: typeof fetch = Object.assign(
      () => Promise.resolve(new Response(null, { status: 429 })),
      { preconnect: fetch.preconnect },
    );
    await expect(
      createMailProvider({
        from: 'noreply@example.com',
        apiKey: 'test-only-key',
        fetch: mockFetch,
      }).sendPasswordResetEmail(email),
    ).rejects.toMatchObject({ code: 'MAIL_DELIVERY_FAILED' });
  });

  test('sends via Gmail OAuth2, caches access tokens, encodes UTF-8 MIME headers, and refreshes on 401', async () => {
    await expect(
      createGmailMailProvider({
        from: 'Tsuzumi Japan <no-reply@example.com>',
      }).sendPasswordResetEmail(email),
    ).rejects.toMatchObject({ code: 'MAIL_NOT_CONFIGURED' });

    const tokenCalls: string[] = [];
    const sendCalls: Array<{
      readonly auth: string | null;
      readonly mime: string;
    }> = [];
    let currentTime = 1_000_000;
    let tokenSeq = 0;
    let forceSend401 = false;

    const mockFetch: typeof fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          const rawBody = init?.body;
          tokenCalls.push(
            rawBody instanceof URLSearchParams ? rawBody.toString() : String(rawBody ?? ''),
          );
          tokenSeq += 1;
          return new Response(
            JSON.stringify({ access_token: `access-token-${tokenSeq}`, expires_in: 3600 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        const headers = new Headers(init?.headers);
        const bodyObj = z.object({ raw: z.string() }).parse(JSON.parse(String(init?.body ?? '{}')));
        const mime = Buffer.from(bodyObj.raw, 'base64url').toString('utf8');
        sendCalls.push({ auth: headers.get('Authorization'), mime });

        if (forceSend401) {
          forceSend401 = false;
          return new Response(null, { status: 401 });
        }
        return new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
      },
      { preconnect: fetch.preconnect },
    );

    const gmail = createGmailMailProvider({
      clientId: 'client-id-123456',
      clientSecret: 'client-secret-123456',
      refreshToken: 'refresh-token-123456',
      from: 'Tsuzumi Japan <no-reply@example.com>',
      fetch: mockFetch,
      now: () => currentTime,
    });

    await gmail.sendPasswordResetEmail(email);
    await gmail.sendInquiryEmail({
      to: 'sales@example.com',
      replyTo: 'buyer@example.com\r\nBcc: evil@attacker.com',
      subject: 'Penawaran Genset 30kVA — PT Maju',
      text: 'Halo tim sales, mohon penawaran.',
    });

    // Single OAuth refresh used for both sends because cached token is still valid.
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]).toContain('grant_type=refresh_token');
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[0]?.auth).toBe('Bearer access-token-1');
    expect(sendCalls[0]?.mime).toContain('Subject: Reset kata sandi akun Tsuzumi Japan Anda\r\n');
    expect(sendCalls[1]?.auth).toBe('Bearer access-token-1');
    expect(sendCalls[1]?.mime).toContain('Reply-To: buyer@example.comBcc: evil@attacker.com\r\n');
    expect(sendCalls[1]?.mime).toContain('Subject: =?UTF-8?B?');

    // 401 from Gmail API forces one token refresh and succeeds on retry.
    forceSend401 = true;
    currentTime += 10_000;
    await gmail.sendPasswordResetEmail(email);
    expect(tokenCalls).toHaveLength(2);
    expect(sendCalls).toHaveLength(4);
    expect(sendCalls[2]?.auth).toBe('Bearer access-token-1');
    expect(sendCalls[3]?.auth).toBe('Bearer access-token-2');

    // Non-OK token response maps cleanly to MAIL_DELIVERY_FAILED.
    const failingFetch: typeof fetch = Object.assign(
      () => Promise.resolve(new Response(null, { status: 400 })),
      { preconnect: fetch.preconnect },
    );
    await expect(
      createGmailMailProvider({
        clientId: 'client-id-123456',
        clientSecret: 'client-secret-123456',
        refreshToken: 'bad-refresh-token',
        from: 'no-reply@example.com',
        fetch: failingFetch,
      }).sendPasswordResetEmail(email),
    ).rejects.toMatchObject({ code: 'MAIL_DELIVERY_FAILED' });
  });

  test('renders escaped HTML email templates with CTA button and dispatches v3 verification outbox jobs', async () => {
    const verifyInput = {
      to: 'budi@example.com',
      displayName: 'Budi <script>alert(1)</script> & Co',
      verifyUrl: 'https://tsuzumi.example.com/auth/verify-email?token=abc&mode=web',
      expiresInHours: 24,
    };

    const verifyTpl = buildEmailVerificationTemplate(verifyInput);
    expect(verifyTpl.subject).toContain('Verifikasi alamat email');
    expect(verifyTpl.html).toContain('Verifikasi Email');
    expect(verifyTpl.html).toContain('lang="id"');
    expect(verifyTpl.html).toContain(
      'href="https://tsuzumi.example.com/auth/verify-email?token=abc&amp;mode=web"',
    );
    expect(verifyTpl.html).toContain('Budi &lt;script&gt;alert(1)&lt;/script&gt; &amp; Co');
    expect(verifyTpl.html).not.toContain('<script>');
    expect(verifyTpl.text).toContain(verifyInput.verifyUrl);

    const resetTpl = buildPasswordResetTemplate({
      displayName: 'Ada <b>Admin</b>',
      resetUrl: 'https://tsuzumi.example.com/reset-password?token=xyz',
      expiresInMinutes: 30,
    });
    expect(resetTpl.html).toContain('Reset Kata Sandi');
    expect(resetTpl.html).toContain('Ada &lt;b&gt;Admin&lt;/b&gt;');
    expect(resetTpl.text).toContain('30 menit');

    // Resend provider sends both html and text payloads
    const resendPayloads: Array<Record<string, unknown>> = [];
    const resendFetch: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        resendPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Promise.resolve(new Response(JSON.stringify({ id: 'resend-1' }), { status: 200 }));
      },
      { preconnect: fetch.preconnect },
    );
    const resend = createMailProvider({
      from: 'Tsuzumi Japan <no-reply@example.com>',
      apiKey: 're_test_key',
      fetch: resendFetch,
    });
    await resend.sendEmailVerificationEmail(verifyInput);
    expect(resendPayloads).toHaveLength(1);
    expect(typeof resendPayloads[0]?.html).toBe('string');
    expect(String(resendPayloads[0]?.html)).toContain('Verifikasi Email');
    expect(typeof resendPayloads[0]?.text).toBe('string');

    // Gmail provider encodes multipart/alternative MIME with text/plain + text/html parts
    const gmailMimes: string[] = [];
    const gmailFetch: typeof fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://oauth2.googleapis.com/token') {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'tok-html', expires_in: 3600 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        const bodyObj = z.object({ raw: z.string() }).parse(JSON.parse(String(init?.body ?? '{}')));
        gmailMimes.push(Buffer.from(bodyObj.raw, 'base64url').toString('utf8'));
        return Promise.resolve(new Response(JSON.stringify({ id: 'gmail-1' }), { status: 200 }));
      },
      { preconnect: fetch.preconnect },
    );
    const gmail = createGmailMailProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      refreshToken: 'rtok',
      from: 'Tsuzumi Japan <no-reply@example.com>',
      fetch: gmailFetch,
    });
    await gmail.sendEmailVerificationEmail(verifyInput);
    expect(gmailMimes).toHaveLength(1);
    const rawMime = gmailMimes[0] ?? '';
    expect(rawMime).toContain('Content-Type: multipart/alternative; boundary=');
    expect(rawMime).toContain('Content-Type: text/plain; charset="UTF-8"');
    expect(rawMime).toContain('Content-Type: text/html; charset="UTF-8"');
    const htmlPartMatch =
      /Content-Type: text\/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=]+)/.exec(
        rawMime,
      );
    expect(htmlPartMatch).not.toBeNull();
    const decodedHtml = Buffer.from(htmlPartMatch?.[1] ?? '', 'base64').toString('utf8');
    expect(decodedHtml).toContain('Verifikasi Email');
    expect(decodedHtml).toContain('href="https://tsuzumi.example.com/auth/verify-email');

    // Outbox v3 encrypt/decrypt round-trip + notifications worker dispatch
    const encrypted = await encryptEmailVerificationMail(verifyInput, key);
    expect(encrypted.startsWith('v3.')).toBe(true);
    expect(encrypted).not.toContain('abc&mode');
    const decoded = await decryptOutboxMail(encrypted, key);
    expect(decoded).toEqual({ kind: 'email-verification', input: verifyInput });

    const now = new Date('2026-01-01T00:00:00Z');
    let row: MailOutboxRow | null = {
      id: '01936c8e-7f2a-7000-8000-000000000222',
      payload: encrypted,
      attempts: 1,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      nextAttemptAt: now,
      leaseId: '01936c8e-7f2a-7000-8000-000000000223',
      leaseUntil: new Date(now.getTime() + 30_000),
      finishedAt: null,
    };
    const delivered: Array<{ readonly to: string; readonly idempotencyKey?: string }> = [];
    const repo: NotificationsRepository = {
      enqueue: () => Promise.resolve(),
      claim: () => Promise.resolve(row),
      retry: () => Promise.resolve(),
      finish() {
        row = null;
        return Promise.resolve();
      },
      pruneFinished: () => Promise.resolve(0),
    };
    const worker = createNotificationsService(
      repo,
      {
        sendPasswordResetEmail: () => Promise.resolve(),
        sendEmailVerificationEmail(input) {
          delivered.push({ to: input.to, idempotencyKey: input.idempotencyKey });
          return Promise.resolve();
        },
        sendInquiryEmail: () => Promise.resolve(),
        sendOrderNotificationEmail: () => Promise.resolve(),
      },
      key,
      pino({ level: 'silent' }),
      () => now,
    );
    expect(await worker.processNext()).toBe(true);
    expect(delivered).toEqual([
      {
        to: 'budi@example.com',
        idempotencyKey: 'email-verification/01936c8e-7f2a-7000-8000-000000000222',
      },
    ]);
  });

  test('renders escaped order lifecycle templates, encrypts v4 outbox payloads, and dispatches via worker', async () => {
    const template = buildOrderLifecycleTemplate({
      event: 'shipped',
      displayName: 'Budi <script>alert(1)</script>',
      orderNumber: 'ORD-2026-0001',
      totalIdr: 12_500_000,
      orderUrl: 'https://tsuzumi.example.com/orders/01936c8e-7f2a-7000-8000-000000000333',
      shippingCourier: 'Truk Tsuzumi <B 1234 XY>',
      trackingNumber: 'RESI-9988',
      notes: 'Harap siapkan forklift',
    });
    expect(template.subject).toContain('ORD-2026-0001');
    expect(template.html).not.toContain('<script>');
    expect(template.html).toContain('&lt;script&gt;');
    expect(template.html).toContain('Rp 12.500.000');
    expect(template.html).toContain('RESI-9988');
    expect(template.text).toContain('Rp 12.500.000');
    expect(template.text).toContain('RESI-9988');

    const quoteTemplate = buildOrderLifecycleTemplate({
      event: 'quote_approved',
      displayName: 'PT Pelangi',
      orderNumber: 'ORD-2026-0002',
      totalIdr: 50_000_000,
      orderUrl: 'https://tsuzumi.example.com/orders/01936c8e-7f2a-7000-8000-000000000334',
      paymentUrl: 'https://pay.paper.id/inv-123',
    });
    expect(quoteTemplate.html).toContain('Bayar Sekarang');
    expect(quoteTemplate.html).toContain('https://pay.paper.id/inv-123');

    const orderInput = {
      to: 'buyer@example.com',
      event: 'payment_confirmed' as const,
      displayName: 'Budi',
      orderNumber: 'ORD-2026-0003',
      totalIdr: 750_000,
      orderUrl: 'https://tsuzumi.example.com/orders/01936c8e-7f2a-7000-8000-000000000335',
    };
    const encrypted = await encryptOrderNotificationMail(orderInput, key);
    expect(encrypted.startsWith('v4.')).toBe(true);
    expect(encrypted).not.toContain('buyer@example.com');
    expect(encrypted).not.toContain('ORD-2026-0003');
    expect(await decryptOutboxMail(encrypted, key)).toEqual({
      kind: 'order-notification',
      input: orderInput,
    });

    const now = new Date('2026-01-01T00:00:00Z');
    let row: MailOutboxRow | null = {
      id: '01936c8e-7f2a-7000-8000-000000000336',
      payload: encrypted,
      attempts: 1,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 86_400_000),
      nextAttemptAt: now,
      leaseId: '01936c8e-7f2a-7000-8000-000000000337',
      leaseUntil: new Date(now.getTime() + 30_000),
      finishedAt: null,
    };
    const delivered: Array<{
      readonly to: string;
      readonly event: string;
      readonly idempotencyKey?: string;
    }> = [];
    const repo: NotificationsRepository = {
      enqueue: () => Promise.resolve(),
      claim: () => Promise.resolve(row),
      retry: () => Promise.resolve(),
      finish() {
        row = null;
        return Promise.resolve();
      },
      pruneFinished: () => Promise.resolve(0),
    };
    const worker = createNotificationsService(
      repo,
      {
        sendPasswordResetEmail: () => Promise.resolve(),
        sendEmailVerificationEmail: () => Promise.resolve(),
        sendInquiryEmail: () => Promise.resolve(),
        sendOrderNotificationEmail(input) {
          delivered.push({
            to: input.to,
            event: input.event,
            idempotencyKey: input.idempotencyKey,
          });
          return Promise.resolve();
        },
      },
      key,
      pino({ level: 'silent' }),
      () => now,
    );
    expect(await worker.processNext()).toBe(true);
    expect(delivered).toEqual([
      {
        to: 'buyer@example.com',
        event: 'payment_confirmed',
        idempotencyKey: 'order-notification/01936c8e-7f2a-7000-8000-000000000336',
      },
    ]);
  });
});
