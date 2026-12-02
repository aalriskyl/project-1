import { z } from 'zod';
import { type Env, env, resolveMailProviderKind } from '@/config/env.ts';
import {
  buildEmailVerificationTemplate,
  buildPasswordResetTemplate,
} from '@/lib/integrations/email-templates.ts';
import { logger } from '@/lib/logging/logger.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';

export interface PasswordResetEmailInput {
  readonly to: string;
  readonly displayName: string;
  readonly resetUrl: string;
  readonly expiresInMinutes: number;
  readonly idempotencyKey?: string;
}

export interface EmailVerificationEmailInput {
  readonly to: string;
  readonly displayName: string;
  readonly verifyUrl: string;
  readonly expiresInHours: number;
  readonly idempotencyKey?: string;
}

export interface InquiryEmailInput {
  readonly to: string;
  readonly replyTo: string;
  readonly subject: string;
  readonly text: string;
  readonly idempotencyKey?: string;
}

export interface MailProvider {
  sendPasswordResetEmail(input: PasswordResetEmailInput): Promise<void>;
  sendEmailVerificationEmail(input: EmailVerificationEmailInput): Promise<void>;
  sendInquiryEmail(input: InquiryEmailInput): Promise<void>;
}

export interface ResendMailConfig {
  readonly apiKey?: string;
  readonly from: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export interface GmailMailConfig {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly refreshToken?: string;
  readonly from: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_ENDPOINT = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';
const MAIL_TIMEOUT_MS = 6_000;
const ACCESS_TOKEN_SKEW_MS = 60_000;

const GoogleOAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

function sanitizeHeaderValue(value: string): string {
  return value.replaceAll('\r', '').replaceAll('\n', '').replaceAll('\0', '');
}

function encodeMimeSubject(subject: string): string {
  const clean = sanitizeHeaderValue(subject);
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
    }
  }
  return clean;
}

function buildRawMimeMessage(input: {
  readonly from: string;
  readonly to: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}): string {
  const baseHeaders = [
    `From: ${sanitizeHeaderValue(input.from)}`,
    `To: ${sanitizeHeaderValue(input.to)}`,
    ...(input.replyTo !== undefined ? [`Reply-To: ${sanitizeHeaderValue(input.replyTo)}`] : []),
    `Subject: ${encodeMimeSubject(input.subject)}`,
    'MIME-Version: 1.0',
  ];

  if (input.html === undefined) {
    const headers = [
      ...baseHeaders,
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
    ];
    const bodyBase64 = Buffer.from(input.text, 'utf8').toString('base64');
    const mime = `${headers.join('\r\n')}\r\n\r\n${bodyBase64}`;
    return Buffer.from(mime, 'utf8').toString('base64url');
  }

  const boundary = `tsuzumi_alt_${crypto.randomUUID().replaceAll('-', '')}`;
  const textBase64 = Buffer.from(input.text, 'utf8').toString('base64');
  const htmlBase64 = Buffer.from(input.html, 'utf8').toString('base64');
  const mime = [
    ...baseHeaders,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    textBase64,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    htmlBase64,
    '',
    `--${boundary}--`,
  ].join('\r\n');
  return Buffer.from(mime, 'utf8').toString('base64url');
}

/**
 * Transactional email adapter backed by the Resend HTTPS API.
 */
export function createMailProvider(
  config: ResendMailConfig = {
    ...(env.RESEND_API_KEY !== undefined ? { apiKey: env.RESEND_API_KEY } : {}),
    from: env.MAIL_FROM,
  },
): MailProvider {
  return {
    async sendPasswordResetEmail(input: PasswordResetEmailInput): Promise<void> {
      if (config.apiKey === undefined) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const { subject, text, html } = buildPasswordResetTemplate(input);

      const response = await (config.fetch ?? fetch)(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          ...(input.idempotencyKey !== undefined
            ? { 'Idempotency-Key': input.idempotencyKey }
            : {}),
        },
        body: JSON.stringify({
          from: config.from,
          to: [input.to],
          subject,
          text,
          html,
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? MAIL_TIMEOUT_MS),
      });

      await response.body?.cancel();
      if (!response.ok) {
        logger.error({ status: response.status }, 'resend password reset email failed');
        throw new ServiceUnavailableError(
          'Email provider rejected delivery',
          'MAIL_DELIVERY_FAILED',
        );
      }
    },

    async sendEmailVerificationEmail(input: EmailVerificationEmailInput): Promise<void> {
      if (config.apiKey === undefined) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const { subject, text, html } = buildEmailVerificationTemplate(input);

      const response = await (config.fetch ?? fetch)(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          ...(input.idempotencyKey !== undefined
            ? { 'Idempotency-Key': input.idempotencyKey }
            : {}),
        },
        body: JSON.stringify({
          from: config.from,
          to: [input.to],
          subject,
          text,
          html,
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? MAIL_TIMEOUT_MS),
      });

      await response.body?.cancel();
      if (!response.ok) {
        logger.error({ status: response.status }, 'resend email verification email failed');
        throw new ServiceUnavailableError(
          'Email provider rejected delivery',
          'MAIL_DELIVERY_FAILED',
        );
      }
    },

    async sendInquiryEmail(input: InquiryEmailInput): Promise<void> {
      if (config.apiKey === undefined) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const response = await (config.fetch ?? fetch)(RESEND_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          ...(input.idempotencyKey !== undefined
            ? { 'Idempotency-Key': input.idempotencyKey }
            : {}),
        },
        body: JSON.stringify({
          from: config.from,
          to: [input.to],
          reply_to: input.replyTo,
          subject: input.subject,
          text: input.text,
        }),
        signal: AbortSignal.timeout(config.timeoutMs ?? MAIL_TIMEOUT_MS),
      });

      await response.body?.cancel();
      if (!response.ok) {
        logger.error({ status: response.status }, 'resend inquiry email failed');
        throw new ServiceUnavailableError(
          'Email provider rejected delivery',
          'MAIL_DELIVERY_FAILED',
        );
      }
    },
  };
}

/**
 * Transactional email adapter backed by the Gmail REST API (`gmail.send` OAuth2 scope).
 * Caches short-lived access tokens with single-flight refresh and retries once on HTTP 401.
 */
export function createGmailMailProvider(config: GmailMailConfig): MailProvider {
  const fetchImpl = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? MAIL_TIMEOUT_MS;
  const now = config.now ?? Date.now;

  let cachedToken: { accessToken: string; expiresAtMs: number } | null = null;
  let pendingRefresh: Promise<string> | null = null;

  async function refreshAccessToken(
    clientId: string,
    clientSecret: string,
    refreshToken: string,
  ): Promise<string> {
    const response = await fetchImpl(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      await response.body?.cancel();
      logger.error({ status: response.status }, 'gmail oauth token refresh failed');
      throw new ServiceUnavailableError(
        'Email provider authentication failed',
        'MAIL_DELIVERY_FAILED',
      );
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      logger.error('gmail oauth token response was not valid JSON');
      throw new ServiceUnavailableError(
        'Email provider authentication failed',
        'MAIL_DELIVERY_FAILED',
      );
    }

    const parsed = GoogleOAuthTokenResponseSchema.safeParse(payload);
    if (!parsed.success) {
      logger.error('gmail oauth token response failed validation');
      throw new ServiceUnavailableError(
        'Email provider authentication failed',
        'MAIL_DELIVERY_FAILED',
      );
    }

    cachedToken = {
      accessToken: parsed.data.access_token,
      expiresAtMs: now() + parsed.data.expires_in * 1_000,
    };
    return parsed.data.access_token;
  }

  async function getAccessToken(forceRefresh = false): Promise<string> {
    const { clientId, clientSecret, refreshToken } = config;
    if (clientId === undefined || clientSecret === undefined || refreshToken === undefined) {
      throw new ServiceUnavailableError('Email delivery is not configured', 'MAIL_NOT_CONFIGURED');
    }

    if (
      !forceRefresh &&
      cachedToken !== null &&
      now() + ACCESS_TOKEN_SKEW_MS < cachedToken.expiresAtMs
    ) {
      return cachedToken.accessToken;
    }

    if (pendingRefresh !== null) {
      return pendingRefresh;
    }

    const request = refreshAccessToken(clientId, clientSecret, refreshToken).finally(() => {
      pendingRefresh = null;
    });
    pendingRefresh = request;
    return request;
  }

  async function postGmailMessage(raw: string, accessToken: string): Promise<Response> {
    return fetchImpl(GMAIL_SEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async function sendRaw(
    raw: string,
    kind: 'password-reset' | 'email-verification' | 'inquiry',
  ): Promise<void> {
    let token = await getAccessToken(false);
    let response = await postGmailMessage(raw, token);

    if (response.status === 401) {
      await response.body?.cancel();
      cachedToken = null;
      token = await getAccessToken(true);
      response = await postGmailMessage(raw, token);
    }

    await response.body?.cancel();
    if (!response.ok) {
      logger.error({ status: response.status, kind }, 'gmail message send failed');
      throw new ServiceUnavailableError('Email provider rejected delivery', 'MAIL_DELIVERY_FAILED');
    }
  }

  return {
    async sendPasswordResetEmail(input: PasswordResetEmailInput): Promise<void> {
      if (
        config.clientId === undefined ||
        config.clientSecret === undefined ||
        config.refreshToken === undefined
      ) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const { subject, text, html } = buildPasswordResetTemplate(input);
      const raw = buildRawMimeMessage({
        from: config.from,
        to: input.to,
        subject,
        text,
        html,
      });
      await sendRaw(raw, 'password-reset');
    },

    async sendEmailVerificationEmail(input: EmailVerificationEmailInput): Promise<void> {
      if (
        config.clientId === undefined ||
        config.clientSecret === undefined ||
        config.refreshToken === undefined
      ) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const { subject, text, html } = buildEmailVerificationTemplate(input);
      const raw = buildRawMimeMessage({
        from: config.from,
        to: input.to,
        subject,
        text,
        html,
      });
      await sendRaw(raw, 'email-verification');
    },

    async sendInquiryEmail(input: InquiryEmailInput): Promise<void> {
      if (
        config.clientId === undefined ||
        config.clientSecret === undefined ||
        config.refreshToken === undefined
      ) {
        throw new ServiceUnavailableError(
          'Email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const raw = buildRawMimeMessage({
        from: config.from,
        to: input.to,
        replyTo: input.replyTo,
        subject: input.subject,
        text: input.text,
      });
      await sendRaw(raw, 'inquiry');
    },
  };
}

/** Selects the active transactional email provider (`gmail` or `resend`) from environment config. */
export function createConfiguredMailProvider(environment: Env = env): MailProvider {
  const providerKind = resolveMailProviderKind(environment);
  if (providerKind === 'gmail') {
    return createGmailMailProvider({
      ...(environment.GMAIL_CLIENT_ID !== undefined
        ? { clientId: environment.GMAIL_CLIENT_ID }
        : {}),
      ...(environment.GMAIL_CLIENT_SECRET !== undefined
        ? { clientSecret: environment.GMAIL_CLIENT_SECRET }
        : {}),
      ...(environment.GMAIL_REFRESH_TOKEN !== undefined
        ? { refreshToken: environment.GMAIL_REFRESH_TOKEN }
        : {}),
      from: environment.MAIL_FROM,
    });
  }

  return createMailProvider({
    ...(environment.RESEND_API_KEY !== undefined ? { apiKey: environment.RESEND_API_KEY } : {}),
    from: environment.MAIL_FROM,
  });
}

export const mailProvider: MailProvider = createConfiguredMailProvider(env);
