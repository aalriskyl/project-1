import { describe, expect, test } from 'bun:test';
import { parseEnv } from '@/config/env.ts';
import { generateNumericOtp } from '@/lib/auth/crypto.ts';
import {
  buildWhatsAppOtpMessage,
  createConfiguredWhatsAppProvider,
  createFonnteWhatsAppProvider,
  createMetaWhatsAppProvider,
} from '@/lib/integrations/whatsapp.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { maskPhoneNumber, normalizePhoneToE164 } from '@/lib/shared/phone.ts';

function makeBaseEnv(overrides: Record<string, string | undefined> = {}) {
  return parseEnv({
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/postgres',
    JWT_ACCESS_SECRET: 'a-very-long-random-secret-key-for-testing-123456',
    CORS_ORIGINS: 'http://localhost:3000',
    ...overrides,
  });
}

describe('Phone normalization & OTP crypto', () => {
  test('normalizes Indonesian and international phone numbers to canonical E.164', () => {
    expect(normalizePhoneToE164('0812-3456-7890')).toBe('+6281234567890');
    expect(normalizePhoneToE164('6281234567890')).toBe('+6281234567890');
    expect(normalizePhoneToE164('+62 0812 3456 7890')).toBe('+6281234567890');
    expect(normalizePhoneToE164('62081234567890')).toBe('+6281234567890');
    expect(normalizePhoneToE164('+6281234567890')).toBe('+6281234567890');
    expect(normalizePhoneToE164('+65 9123 4567')).toBe('+6591234567');
  });

  test('masks phone numbers and generates 6-digit numeric OTPs', () => {
    expect(maskPhoneNumber('+6281234567890')).toBe('+62••••7890');
    for (let i = 0; i < 20; i += 1) {
      expect(generateNumericOtp(6)).toMatch(/^\d{6}$/);
    }
  });
});

describe('WhatsApp providers', () => {
  test('Meta Cloud API provider sends plain Bahasa Indonesia text when no template is configured', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const provider = createMetaWhatsAppProvider({
      accessToken: 'meta-access-token-123456',
      phoneNumberId: '9876543210',
      apiVersion: 'v22.0',
      brandName: 'Tsuzumi Japan',
      fetch: (url, init) => {
        calls.push({ url: String(url), init: init ?? {} });
        return Promise.resolve(
          new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 }),
        );
      },
    });

    await provider.sendOtp({ to: '+6281234567890', code: '482910', expiresInMinutes: 5 });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://graph.facebook.com/v22.0/9876543210/messages');
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body['to']).toBe('6281234567890');
    expect(body['type']).toBe('text');
    expect((body['text'] as { body: string }).body).toBe(
      buildWhatsAppOtpMessage({ code: '482910', expiresInMinutes: 5 }, 'Tsuzumi Japan'),
    );
  });

  test('Meta Cloud API provider sends authentication template payload when templateName is configured', async () => {
    let capturedBody: Record<string, unknown> = {};
    const provider = createMetaWhatsAppProvider({
      accessToken: 'meta-access-token-123456',
      phoneNumberId: '9876543210',
      otpTemplateName: 'tsuzumi_otp_auth',
      otpTemplateLang: 'id',
      fetch: (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Promise.resolve(
          new Response(JSON.stringify({ messages: [{ id: 'wamid.2' }] }), { status: 200 }),
        );
      },
    });

    await provider.sendOtp({ to: '+6281234567890', code: '654321', expiresInMinutes: 5 });

    expect(capturedBody['type']).toBe('template');
    const tpl = capturedBody['template'] as { name: string; language: { code: string } };
    expect(tpl.name).toBe('tsuzumi_otp_auth');
    expect(tpl.language.code).toBe('id');
  });

  test('Fonnte provider sends form-encoded payload and rejects status=false responses', async () => {
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody = '';
    const okProvider = createFonnteWhatsAppProvider({
      apiToken: 'fonnte-token-12345',
      brandName: 'Tsuzumi Japan',
      fetch: (url, init) => {
        capturedUrl = String(url);
        capturedAuth = (init?.headers as Record<string, string>)['Authorization'] ?? '';
        capturedBody = String(init?.body);
        return Promise.resolve(
          new Response(JSON.stringify({ status: true, id: ['123'] }), { status: 200 }),
        );
      },
    });

    await okProvider.sendOtp({ to: '+6281234567890', code: '112233', expiresInMinutes: 5 });
    expect(capturedUrl).toBe('https://api.fonnte.com/send');
    expect(capturedAuth).toBe('fonnte-token-12345');
    expect(capturedBody).toContain('target=6281234567890');
    expect(capturedBody).toContain('112233');

    const failProvider = createFonnteWhatsAppProvider({
      apiToken: 'fonnte-token-12345',
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ status: false, reason: 'invalid device' }), {
            status: 200,
          }),
        ),
    });

    await expect(
      failProvider.sendOtp({ to: '+6281234567890', code: '112233', expiresInMinutes: 5 }),
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  test('provider factory auto-selects meta, fonnte, mock, or unconfigured', () => {
    expect(createConfiguredWhatsAppProvider(makeBaseEnv()).name).toBe('unconfigured');
    expect(createConfiguredWhatsAppProvider(makeBaseEnv({ WHATSAPP_PROVIDER: 'mock' })).name).toBe(
      'mock',
    );
    expect(
      createConfiguredWhatsAppProvider(makeBaseEnv({ FONNTE_API_TOKEN: 'fonnte-secret-token' }))
        .name,
    ).toBe('fonnte');
    expect(
      createConfiguredWhatsAppProvider(
        makeBaseEnv({
          WHATSAPP_META_ACCESS_TOKEN: 'meta-access-token-12345',
          WHATSAPP_META_PHONE_NUMBER_ID: '1234567890',
        }),
      ).name,
    ).toBe('meta');
  });
});
