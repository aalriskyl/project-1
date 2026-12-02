import { z } from 'zod';
import { type Env, env, resolveWhatsAppProviderKind } from '@/config/env.ts';
import { logger } from '@/lib/logging/logger.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { maskPhoneNumber } from '@/lib/shared/phone.ts';

export interface WhatsAppOtpMessageInput {
  /** Canonical E.164 phone number (e.g. `+6281234567890`). */
  readonly to: string;
  readonly code: string;
  readonly expiresInMinutes: number;
}

export interface WhatsAppProvider {
  readonly name: 'meta' | 'fonnte' | 'mock' | 'unconfigured';
  isConfigured(): boolean;
  sendOtp(input: WhatsAppOtpMessageInput): Promise<void>;
}

export type WhatsAppFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface MetaWhatsAppConfig {
  readonly accessToken: string;
  readonly phoneNumberId: string;
  readonly apiVersion?: string;
  readonly otpTemplateName?: string;
  readonly otpTemplateLang?: string;
  readonly brandName?: string;
  readonly timeoutMs?: number;
  readonly fetch?: WhatsAppFetch;
}

export interface FonnteWhatsAppConfig {
  readonly apiToken: string;
  readonly brandName?: string;
  readonly timeoutMs?: number;
  readonly fetch?: WhatsAppFetch;
}

export interface MockWhatsAppConfig {
  readonly logOtp?: boolean;
  readonly onSend?: (input: WhatsAppOtpMessageInput) => void;
}

const WHATSAPP_TIMEOUT_MS = 8_000;
const DEFAULT_META_API_VERSION = 'v22.0';
const DEFAULT_META_TEMPLATE_LANG = 'id';
const FONNTE_SEND_ENDPOINT = 'https://api.fonnte.com/send';

const FonnteResponseSchema = z.object({
  status: z.boolean(),
  reason: z.string().optional(),
});

function toWhatsAppDigits(phoneE164: string): string {
  return phoneE164.replace(/^\+/, '');
}

/**
 * Builds the customer-facing Bahasa Indonesia WhatsApp OTP message.
 */
export function buildWhatsAppOtpMessage(
  input: Pick<WhatsAppOtpMessageInput, 'code' | 'expiresInMinutes'>,
  brandName: string = env.PUBLIC_SITE_NAME,
): string {
  return [
    `Kode verifikasi ${brandName} Anda adalah *${input.code}*.`,
    `Berlaku selama ${input.expiresInMinutes} menit.`,
    'Jangan bagikan kode ini kepada siapa pun.',
  ].join('\n');
}

/**
 * Official Meta WhatsApp Cloud API adapter.
 * Uses a Meta Authentication template when `otpTemplateName` is set, otherwise
 * sends a plain Bahasa Indonesia text message (ideal for Meta free sandbox test numbers).
 */
export function createMetaWhatsAppProvider(config: MetaWhatsAppConfig): WhatsAppProvider {
  const apiVersion = config.apiVersion ?? DEFAULT_META_API_VERSION;
  const templateLang = config.otpTemplateLang ?? DEFAULT_META_TEMPLATE_LANG;
  const brandName = config.brandName ?? env.PUBLIC_SITE_NAME;
  const timeoutMs = config.timeoutMs ?? WHATSAPP_TIMEOUT_MS;
  const fetchImpl = config.fetch ?? fetch;
  const endpoint = `https://graph.facebook.com/${apiVersion}/${config.phoneNumberId}/messages`;

  return {
    name: 'meta',
    isConfigured(): boolean {
      return true;
    },
    async sendOtp(input: WhatsAppOtpMessageInput): Promise<void> {
      const recipient = toWhatsAppDigits(input.to);
      const body =
        config.otpTemplateName !== undefined
          ? {
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: recipient,
              type: 'template',
              template: {
                name: config.otpTemplateName,
                language: { code: templateLang },
                components: [
                  {
                    type: 'body',
                    parameters: [{ type: 'text', text: input.code }],
                  },
                  {
                    type: 'button',
                    sub_type: 'url',
                    index: '0',
                    parameters: [{ type: 'text', text: input.code }],
                  },
                ],
              },
            }
          : {
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: recipient,
              type: 'text',
              text: {
                preview_url: false,
                body: buildWhatsAppOtpMessage(input, brandName),
              },
            };

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        logger.error(
          { err, provider: 'meta', phoneMasked: maskPhoneNumber(input.to) },
          'whatsapp meta request failed',
        );
        throw new ServiceUnavailableError(
          'WhatsApp OTP delivery failed',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }

      await response.body?.cancel();
      if (!response.ok) {
        logger.error(
          { status: response.status, provider: 'meta', phoneMasked: maskPhoneNumber(input.to) },
          'whatsapp meta API rejected OTP delivery',
        );
        throw new ServiceUnavailableError(
          'WhatsApp provider rejected OTP delivery',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }
    },
  };
}

/**
 * Fonnte WhatsApp gateway adapter (popular Indonesian gateway with a free starter tier).
 */
export function createFonnteWhatsAppProvider(config: FonnteWhatsAppConfig): WhatsAppProvider {
  const brandName = config.brandName ?? env.PUBLIC_SITE_NAME;
  const timeoutMs = config.timeoutMs ?? WHATSAPP_TIMEOUT_MS;
  const fetchImpl = config.fetch ?? fetch;

  return {
    name: 'fonnte',
    isConfigured(): boolean {
      return true;
    },
    async sendOtp(input: WhatsAppOtpMessageInput): Promise<void> {
      // `target` already carries the full E.164 country code, so `countryCode: '0'`
      // prevents Fonnte from prepending `62` to non-Indonesian numbers.
      const formBody = new URLSearchParams({
        target: toWhatsAppDigits(input.to),
        message: buildWhatsAppOtpMessage(input, brandName),
        countryCode: '0',
      });

      let response: Response;
      try {
        response = await fetchImpl(FONNTE_SEND_ENDPOINT, {
          method: 'POST',
          headers: {
            Authorization: config.apiToken,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: formBody,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        logger.error(
          { err, provider: 'fonnte', phoneMasked: maskPhoneNumber(input.to) },
          'whatsapp fonnte request failed',
        );
        throw new ServiceUnavailableError(
          'WhatsApp OTP delivery failed',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }

      if (!response.ok) {
        await response.body?.cancel();
        logger.error(
          { status: response.status, provider: 'fonnte', phoneMasked: maskPhoneNumber(input.to) },
          'whatsapp fonnte API rejected OTP delivery',
        );
        throw new ServiceUnavailableError(
          'WhatsApp provider rejected OTP delivery',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }

      let rawPayload: unknown;
      try {
        rawPayload = await response.json();
      } catch {
        logger.error(
          { provider: 'fonnte', phoneMasked: maskPhoneNumber(input.to) },
          'whatsapp fonnte response was not JSON',
        );
        throw new ServiceUnavailableError(
          'WhatsApp provider returned an invalid response',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }

      const parsed = FonnteResponseSchema.safeParse(rawPayload);
      if (!parsed.success || !parsed.data.status) {
        logger.error(
          {
            provider: 'fonnte',
            phoneMasked: maskPhoneNumber(input.to),
            reason: parsed.success ? parsed.data.reason : 'invalid_schema',
          },
          'whatsapp fonnte reported delivery failure',
        );
        throw new ServiceUnavailableError(
          'WhatsApp provider rejected OTP delivery',
          'WHATSAPP_DELIVERY_FAILED',
        );
      }
    },
  };
}

/**
 * Local development / test mock WhatsApp provider.
 * Never logs raw OTPs when `logOtp` is false (production default).
 */
export function createMockWhatsAppProvider(config: MockWhatsAppConfig = {}): WhatsAppProvider {
  const shouldLogOtp = config.logOtp ?? env.NODE_ENV !== 'production';

  return {
    name: 'mock',
    isConfigured(): boolean {
      return true;
    },
    async sendOtp(input: WhatsAppOtpMessageInput): Promise<void> {
      config.onSend?.(input);
      if (shouldLogOtp) {
        logger.info(
          {
            provider: 'mock',
            phoneMasked: maskPhoneNumber(input.to),
            devOtp: input.code,
            expiresInMinutes: input.expiresInMinutes,
          },
          'mock WhatsApp OTP generated (dev/test only)',
        );
      }
    },
  };
}

export function createUnconfiguredWhatsAppProvider(): WhatsAppProvider {
  return {
    name: 'unconfigured',
    isConfigured(): boolean {
      return false;
    },
    async sendOtp(): Promise<void> {
      throw new ServiceUnavailableError(
        'WhatsApp OTP delivery is not configured',
        'WHATSAPP_NOT_CONFIGURED',
      );
    },
  };
}

/**
 * Selects the active WhatsApp OTP transport (`meta`, `fonnte`, `mock`, or `unconfigured`)
 * from environment config without breaking app boot when unconfigured.
 */
export function createConfiguredWhatsAppProvider(environment: Env = env): WhatsAppProvider {
  const kind = resolveWhatsAppProviderKind(environment);

  if (kind === 'meta') {
    const accessToken = environment.WHATSAPP_META_ACCESS_TOKEN;
    const phoneNumberId = environment.WHATSAPP_META_PHONE_NUMBER_ID;
    if (accessToken !== undefined && phoneNumberId !== undefined) {
      return createMetaWhatsAppProvider({
        accessToken,
        phoneNumberId,
        apiVersion: environment.WHATSAPP_META_API_VERSION,
        otpTemplateLang: environment.WHATSAPP_META_OTP_TEMPLATE_LANG,
        brandName: environment.PUBLIC_SITE_NAME,
        ...(environment.WHATSAPP_META_OTP_TEMPLATE_NAME !== undefined
          ? { otpTemplateName: environment.WHATSAPP_META_OTP_TEMPLATE_NAME }
          : {}),
      });
    }
  }

  if (kind === 'fonnte' && environment.FONNTE_API_TOKEN !== undefined) {
    return createFonnteWhatsAppProvider({
      apiToken: environment.FONNTE_API_TOKEN,
      brandName: environment.PUBLIC_SITE_NAME,
    });
  }

  if (kind === 'mock') {
    return createMockWhatsAppProvider({
      logOtp: environment.NODE_ENV !== 'production',
    });
  }

  return createUnconfiguredWhatsAppProvider();
}

export const whatsAppProvider: WhatsAppProvider = createConfiguredWhatsAppProvider(env);
