import { z } from 'zod';
import { normalizePem } from '@/db/ssl.ts';

const DEV_DEFAULT_CORS_ORIGIN = 'http://localhost:3000';

const PostgresUrlSchema = z.url().refine((val) => {
  try {
    const parsed = new URL(val);
    return (
      (parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}, 'Must be a valid postgres:// or postgresql:// connection string');

const CorsOriginsSchema = z
  .string()
  .min(1)
  .transform((raw) =>
    raw
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
  )
  .refine((origins) => origins.length > 0, {
    message: 'CORS_ORIGINS must contain at least one allowed origin',
  })
  .refine(
    (origins) =>
      origins.every((origin) => {
        if (origin === '*') return false;
        try {
          const parsed = new URL(origin);
          return (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.origin === origin
          );
        } catch {
          return false;
        }
      }),
    {
      message:
        'CORS_ORIGINS entries must be exact http(s) origins (wildcard "*" and paths/trailing slashes are forbidden)',
    },
  );

const PLACEHOLDER_SECRET_PATTERNS = [
  /change-me/i,
  /replace-with/i,
  /your[-_]?/i,
  /example/i,
  /test-only/i,
  /local-dev/i,
] as const;

function isPlaceholderSecret(secret: string): boolean {
  return (
    PLACEHOLDER_SECRET_PATTERNS.some((pattern) => pattern.test(secret)) || new Set(secret).size < 10
  );
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
    CORS_ORIGINS: CorsOriginsSchema,
    MAX_BODY_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(1024 * 1024),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),

    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    INQUIRY_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    REDIS_URL: z
      .url()
      .refine((v) => /^rediss?:\/\//.test(v))
      .optional(),
    // Explicit choice required in production: 'socket' uses the peer address only,
    // 'trusted-proxy' reads forwarded headers from the listed proxies, and 'railway'
    // reads the X-Real-IP header set by Railway's edge (which has no fixed proxy IPs).
    CLIENT_IP_SOURCE: z.enum(['socket', 'trusted-proxy', 'railway']).optional(),
    TRUSTED_PROXY_IPS: z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.union([z.ipv4(), z.ipv6()]))),

    DATABASE_URL: PostgresUrlSchema,
    DIRECT_URL: PostgresUrlSchema.optional(),
    DATABASE_CA_CERT: z
      .string()
      .transform(normalizePem)
      .refine(
        (pem) => pem.startsWith('-----BEGIN CERTIFICATE-----'),
        'DATABASE_CA_CERT must be a PEM certificate',
      )
      .optional(),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(3),
    EXPECTED_MAX_REPLICAS: z.coerce.number().int().min(1).max(100).optional(),
    DB_IDLE_TIMEOUT_SEC: z.coerce.number().int().positive().default(20),
    DB_CONNECT_TIMEOUT_SEC: z.coerce.number().int().positive().default(10),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ISSUER: z.string().min(1).default('project-1-api'),
    JWT_AUDIENCE: z.string().min(1).default('project-1-client'),
    JWT_ACCESS_TTL_SEC: z.coerce.number().int().min(60).max(86_400).default(900),
    REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().min(300).max(2_592_000).default(604_800),

    NEXTJS_REVALIDATE_URL: z.url().optional(),
    NEXTJS_REVALIDATE_SECRET: z.string().min(16).optional(),

    // Payment gateway selection. The mock is the default for tests; production
    // requires an explicit opt-in flag before it can be used.
    PAYMENT_PROVIDER: z.enum(['mock', 'paper']).optional(),
    PAYMENT_ALLOW_MOCK: z.enum(['true', 'false']).default('false'),
    PAYMENT_MOCK_WEBHOOK_SECRET: z.string().min(8).optional(),
    PAPER_API_BASE_URL: z.url().optional(),
    PAPER_CLIENT_ID: z.string().min(8).optional(),
    PAPER_CLIENT_SECRET: z.string().min(8).optional(),
    PAPER_WEBHOOK_SECRET: z.string().min(16).optional(),

    SUPABASE_URL: z.url().optional(),
    SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),
    SUPABASE_STORAGE_BUCKET: z.string().min(1).max(63).default('public-assets'),
    // Private bucket holding raw customer photos until they are re-encoded.
    SUPABASE_REVIEW_UPLOAD_BUCKET: z.string().min(1).max(63).default('review-uploads'),
    MEDIA_CLEANUP_ENABLED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    GOOGLE_OAUTH_CLIENT_ID: z.string().min(10).optional(),
    GOOGLE_PLACES_API_KEY: z.string().min(10).optional(),
    GOOGLE_PLACES_PLACE_ID: z
      .string()
      .regex(/^[A-Za-z0-9_-]{10,256}$/, 'GOOGLE_PLACES_PLACE_ID must be a valid Google Place ID')
      .optional(),
    GOOGLE_PLACES_MAPS_URL: z.url().default('https://maps.app.goo.gl/fUCZMJQwQpxb8aGf8'),
    GOOGLE_PLACES_CACHE_TTL_SEC: z.coerce.number().int().min(60).max(86_400).default(3_600),
    GOOGLE_PLACES_STALE_TTL_SEC: z.coerce.number().int().min(300).max(604_800).default(86_400),
    MAIL_PROVIDER: z.enum(['resend', 'gmail']).optional(),
    RESEND_API_KEY: z.string().min(10).optional(),
    GMAIL_CLIENT_ID: z.string().min(10).optional(),
    GMAIL_CLIENT_SECRET: z.string().min(10).optional(),
    GMAIL_REFRESH_TOKEN: z.string().min(10).optional(),
    MAIL_OUTBOX_ENCRYPTION_KEY: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),
    MAIL_FROM: z.string().min(3).max(160).default('Tsuzumi Japan <no-reply@tsuzumijapan.com>'),
    // Where RFQ/pre-order requests are emailed. Omit to store inquiries without email.
    INQUIRY_NOTIFICATION_EMAIL: z.email().optional(),
    APP_PUBLIC_URL: z.url().default('http://localhost:3001'),
    // Public website origin used to build absolute URLs in JSON-LD. Falls back to
    // the first CORS origin when omitted so existing deployments keep working.
    PUBLIC_SITE_URL: z.url().optional(),
    PUBLIC_SITE_NAME: z.string().trim().min(1).max(120).default('Tsuzumi Japan'),
    PASSWORD_RESET_TTL_SEC: z.coerce.number().int().min(300).max(86_400).default(1_800),
    EMAIL_VERIFICATION_TTL_SEC: z.coerce.number().int().min(300).max(604_800).default(86_400),

    // WhatsApp OTP provider (`meta` for Meta Cloud API, `fonnte` for Fonnte, `mock` for dev/test).
    WHATSAPP_PROVIDER: z.enum(['meta', 'fonnte', 'mock']).optional(),
    WHATSAPP_ALLOW_MOCK: z.enum(['true', 'false']).default('false'),
    WHATSAPP_META_ACCESS_TOKEN: z.string().min(10).optional(),
    WHATSAPP_META_PHONE_NUMBER_ID: z
      .string()
      .regex(/^\d{5,32}$/, 'WHATSAPP_META_PHONE_NUMBER_ID must be a numeric Meta phone ID')
      .optional(),
    WHATSAPP_META_API_VERSION: z
      .string()
      .regex(/^v\d+\.\d+$/)
      .default('v22.0'),
    WHATSAPP_META_OTP_TEMPLATE_NAME: z.string().trim().min(1).max(128).optional(),
    WHATSAPP_META_OTP_TEMPLATE_LANG: z.string().trim().min(2).max(16).default('id'),
    FONNTE_API_TOKEN: z.string().min(8).optional(),
    WHATSAPP_OTP_TTL_SEC: z.coerce.number().int().min(60).max(900).default(300),
    WHATSAPP_OTP_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(10).default(5),
  })
  .superRefine((value, ctx) => {
    if (
      (value.GOOGLE_PLACES_API_KEY === undefined) !==
      (value.GOOGLE_PLACES_PLACE_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_PLACES_API_KEY'],
        message: 'GOOGLE_PLACES_API_KEY and GOOGLE_PLACES_PLACE_ID must be set together',
      });
    }
    if (value.GOOGLE_PLACES_STALE_TTL_SEC < value.GOOGLE_PLACES_CACHE_TTL_SEC) {
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_PLACES_STALE_TTL_SEC'],
        message:
          'GOOGLE_PLACES_STALE_TTL_SEC must be greater than or equal to GOOGLE_PLACES_CACHE_TTL_SEC',
      });
    }
    if (
      (value.WHATSAPP_META_ACCESS_TOKEN === undefined) !==
      (value.WHATSAPP_META_PHONE_NUMBER_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_META_ACCESS_TOKEN'],
        message:
          'WHATSAPP_META_ACCESS_TOKEN and WHATSAPP_META_PHONE_NUMBER_ID must be set together',
      });
    }
    if (
      value.WHATSAPP_PROVIDER === 'meta' &&
      (value.WHATSAPP_META_ACCESS_TOKEN === undefined ||
        value.WHATSAPP_META_PHONE_NUMBER_ID === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_META_ACCESS_TOKEN'],
        message:
          'WHATSAPP_META_ACCESS_TOKEN and WHATSAPP_META_PHONE_NUMBER_ID are required when WHATSAPP_PROVIDER=meta',
      });
    }
    if (value.WHATSAPP_PROVIDER === 'fonnte' && value.FONNTE_API_TOKEN === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['FONNTE_API_TOKEN'],
        message: 'FONNTE_API_TOKEN is required when WHATSAPP_PROVIDER=fonnte',
      });
    }
    if (
      (value.NEXTJS_REVALIDATE_URL === undefined) !==
      (value.NEXTJS_REVALIDATE_SECRET === undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['NEXTJS_REVALIDATE_URL'],
        message: 'NEXTJS_REVALIDATE_URL and NEXTJS_REVALIDATE_SECRET must be set together',
      });
    }
    const hasAnyGmail =
      value.GMAIL_CLIENT_ID !== undefined ||
      value.GMAIL_CLIENT_SECRET !== undefined ||
      value.GMAIL_REFRESH_TOKEN !== undefined;
    const hasAllGmail =
      value.GMAIL_CLIENT_ID !== undefined &&
      value.GMAIL_CLIENT_SECRET !== undefined &&
      value.GMAIL_REFRESH_TOKEN !== undefined;
    if ((hasAnyGmail || value.MAIL_PROVIDER === 'gmail') && !hasAllGmail) {
      ctx.addIssue({
        code: 'custom',
        path: ['GMAIL_CLIENT_ID'],
        message:
          'GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and GMAIL_REFRESH_TOKEN must all be set together for Gmail delivery',
      });
    }
    if (value.MAIL_PROVIDER === 'resend' && value.RESEND_API_KEY === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message: 'RESEND_API_KEY is required when MAIL_PROVIDER=resend',
      });
    }
    if ((value.PAPER_CLIENT_ID === undefined) !== (value.PAPER_CLIENT_SECRET === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAPER_CLIENT_ID'],
        message: 'PAPER_CLIENT_ID and PAPER_CLIENT_SECRET must be set together',
      });
    }
    if (value.NODE_ENV !== 'production') return;
    if (isPlaceholderSecret(value.JWT_ACCESS_SECRET))
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ACCESS_SECRET'],
        message: 'JWT_ACCESS_SECRET must be a high-entropy secret, not a documented placeholder',
      });
    if (value.CORS_ORIGINS.some((origin) => !origin.startsWith('https://')))
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'CORS_ORIGINS entries must use https:// in production',
      });
    for (const field of [
      'NEXTJS_REVALIDATE_SECRET',
      'PAPER_CLIENT_SECRET',
      'PAPER_WEBHOOK_SECRET',
      'PAYMENT_MOCK_WEBHOOK_SECRET',
      'SUPABASE_SERVICE_ROLE_KEY',
      'RESEND_API_KEY',
      'GMAIL_CLIENT_SECRET',
      'GMAIL_REFRESH_TOKEN',
      'WHATSAPP_META_ACCESS_TOKEN',
      'FONNTE_API_TOKEN',
      'GOOGLE_PLACES_API_KEY',
    ] as const) {
      if (value[field] !== undefined && isPlaceholderSecret(value[field])) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} must be a high-entropy secret, not a documented placeholder`,
        });
      }
    }
    if (value.SUPABASE_URL !== undefined && !value.SUPABASE_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['SUPABASE_URL'],
        message: 'SUPABASE_URL must use https:// in production',
      });
    }
    if (
      value.NEXTJS_REVALIDATE_URL !== undefined &&
      !value.NEXTJS_REVALIDATE_URL.startsWith('https://')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['NEXTJS_REVALIDATE_URL'],
        message: 'NEXTJS_REVALIDATE_URL must use https:// in production',
      });
    }
    if (value.WHATSAPP_PROVIDER === 'mock' && value.WHATSAPP_ALLOW_MOCK !== 'true') {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_PROVIDER'],
        message:
          'WHATSAPP_PROVIDER=mock is not allowed in production without WHATSAPP_ALLOW_MOCK=true',
      });
    }
    if (
      value.PAYMENT_PROVIDER === 'mock' &&
      value.PAYMENT_ALLOW_MOCK === 'true' &&
      value.PAYMENT_MOCK_WEBHOOK_SECRET === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_MOCK_WEBHOOK_SECRET'],
        message:
          'PAYMENT_MOCK_WEBHOOK_SECRET is required in production when PAYMENT_ALLOW_MOCK=true',
      });
    }
    if (
      value.PAPER_API_BASE_URL !== undefined &&
      !value.PAPER_API_BASE_URL.startsWith('https://')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAPER_API_BASE_URL'],
        message: 'PAPER_API_BASE_URL must use https:// in production',
      });
    }
    if (value.PAYMENT_PROVIDER === 'paper' || value.PAPER_CLIENT_ID !== undefined) {
      for (const field of [
        'PAPER_CLIENT_ID',
        'PAPER_CLIENT_SECRET',
        'PAPER_WEBHOOK_SECRET',
      ] as const) {
        if (value[field] === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required in production when Paper.id is enabled`,
          });
        }
      }
    }
    if (value.SUPABASE_REVIEW_UPLOAD_BUCKET === value.SUPABASE_STORAGE_BUCKET)
      ctx.addIssue({
        code: 'custom',
        path: ['SUPABASE_REVIEW_UPLOAD_BUCKET'],
        message: 'SUPABASE_REVIEW_UPLOAD_BUCKET must differ from the public storage bucket',
      });
    if (value.CLIENT_IP_SOURCE === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['CLIENT_IP_SOURCE'],
        message:
          'CLIENT_IP_SOURCE must be set explicitly in production (socket, trusted-proxy or railway)',
      });
    if (
      value.EXPECTED_MAX_REPLICAS !== undefined &&
      value.DB_POOL_MAX * value.EXPECTED_MAX_REPLICAS > 50
    )
      ctx.addIssue({
        code: 'custom',
        path: ['DB_POOL_MAX'],
        message:
          'DB_POOL_MAX * EXPECTED_MAX_REPLICAS exceeds 50; reduce the pool or the replica count',
      });
    if (value.CLIENT_IP_SOURCE === 'trusted-proxy' && value.TRUSTED_PROXY_IPS.length === 0)
      ctx.addIssue({
        code: 'custom',
        path: ['TRUSTED_PROXY_IPS'],
        message: 'TRUSTED_PROXY_IPS must be non-empty when CLIENT_IP_SOURCE=trusted-proxy',
      });
    for (const field of ['REDIS_URL', 'MAIL_OUTBOX_ENCRYPTION_KEY'] as const) {
      if (value[field] === undefined)
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is required in production`,
        });
    }
    if (value.MAIL_PROVIDER === undefined && value.RESEND_API_KEY === undefined && !hasAllGmail) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_API_KEY'],
        message:
          'Either RESEND_API_KEY or Gmail OAuth2 credentials (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN) are required in production',
      });
    }
    if (
      value.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined &&
      new Set(value.MAIL_OUTBOX_ENCRYPTION_KEY.toLowerCase()).size < 8
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['MAIL_OUTBOX_ENCRYPTION_KEY'],
        message: 'MAIL_OUTBOX_ENCRYPTION_KEY must be a high-entropy 64-char hex key',
      });
    }
    if (!value.APP_PUBLIC_URL.startsWith('https://'))
      ctx.addIssue({
        code: 'custom',
        path: ['APP_PUBLIC_URL'],
        message: 'Production reset links must use HTTPS',
      });
    if (value.PUBLIC_SITE_URL !== undefined && !value.PUBLIC_SITE_URL.startsWith('https://'))
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_SITE_URL'],
        message: 'PUBLIC_SITE_URL must use HTTPS in production',
      });
    if (!value.GOOGLE_PLACES_MAPS_URL.startsWith('https://'))
      ctx.addIssue({
        code: 'custom',
        path: ['GOOGLE_PLACES_MAPS_URL'],
        message: 'GOOGLE_PLACES_MAPS_URL must use HTTPS in production',
      });
    if (value.REDIS_URL !== undefined && !value.REDIS_URL.startsWith('rediss://')) {
      try {
        const redisHost = new URL(value.REDIS_URL).hostname;
        const isInternal =
          redisHost.endsWith('.railway.internal') ||
          redisHost === 'localhost' ||
          redisHost === '127.0.0.1';
        if (!isInternal) {
          ctx.addIssue({
            code: 'custom',
            path: ['REDIS_URL'],
            message:
              'REDIS_URL must use rediss:// (TLS) in production for non-internal Redis hosts',
          });
        }
      } catch {
        // Already rejected by URL schema
      }
    }
  });

export type Env = Omit<z.infer<typeof EnvSchema>, 'LOG_LEVEL'> & {
  readonly LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
};

export function parseEnv(rawEnv: Record<string, string | undefined>): Env {
  const corsOrigins =
    rawEnv['CORS_ORIGINS'] ??
    (rawEnv['NODE_ENV'] === 'production' ? undefined : DEV_DEFAULT_CORS_ORIGIN);
  const parsed = EnvSchema.safeParse({
    ...rawEnv,
    ...(corsOrigins !== undefined ? { CORS_ORIGINS: corsOrigins } : {}),
  });
  if (!parsed.success) {
    const formattedIssues = parsed.error.issues.map((issue) => ({
      field: issue.path.join('.'),
      message: issue.message,
    }));
    throw new Error(`Invalid environment configuration: ${JSON.stringify(formattedIssues)}`);
  }
  return {
    ...parsed.data,
    LOG_LEVEL: parsed.data.LOG_LEVEL ?? (parsed.data.NODE_ENV === 'test' ? 'silent' : 'info'),
  };
}

/**
 * Proxy IPs whose forwarded headers may be trusted. Unset CLIENT_IP_SOURCE keeps
 * the previous behaviour for non-production environments that already configured
 * TRUSTED_PROXY_IPS; production must make the choice explicitly.
 */
export function resolveTrustedProxyIps(environment: Env): readonly string[] {
  return environment.CLIENT_IP_SOURCE === 'socket' || environment.CLIENT_IP_SOURCE === 'railway'
    ? []
    : environment.TRUSTED_PROXY_IPS;
}

/** Absolute origin of the public website, used for canonical and JSON-LD URLs. */
export function resolvePublicSiteUrl(environment: Env): string {
  return environment.PUBLIC_SITE_URL ?? environment.CORS_ORIGINS[0] ?? 'http://localhost:3000';
}

/** Resolves the active mail transport (`'resend' | 'gmail'`) or `null` when unconfigured. */
export function resolveMailProviderKind(environment: Env): 'resend' | 'gmail' | null {
  const hasAllGmail =
    environment.GMAIL_CLIENT_ID !== undefined &&
    environment.GMAIL_CLIENT_SECRET !== undefined &&
    environment.GMAIL_REFRESH_TOKEN !== undefined;

  if (environment.MAIL_PROVIDER === 'gmail') {
    return hasAllGmail ? 'gmail' : null;
  }
  if (environment.MAIL_PROVIDER === 'resend') {
    return environment.RESEND_API_KEY !== undefined ? 'resend' : null;
  }
  if (environment.RESEND_API_KEY !== undefined) {
    return 'resend';
  }
  return hasAllGmail ? 'gmail' : null;
}

/** Returns `true` when at least one complete transactional mail provider configuration is active. */
export function isMailDeliveryConfigured(environment: Env): boolean {
  return resolveMailProviderKind(environment) !== null;
}

/** Resolves the active WhatsApp OTP transport (`'meta' | 'fonnte' | 'mock'`) or `null` when unconfigured. */
export function resolveWhatsAppProviderKind(environment: Env): 'meta' | 'fonnte' | 'mock' | null {
  const hasMeta =
    environment.WHATSAPP_META_ACCESS_TOKEN !== undefined &&
    environment.WHATSAPP_META_PHONE_NUMBER_ID !== undefined;
  const hasFonnte = environment.FONNTE_API_TOKEN !== undefined;

  if (environment.WHATSAPP_PROVIDER === 'mock') {
    if (environment.NODE_ENV === 'production' && environment.WHATSAPP_ALLOW_MOCK !== 'true') {
      return null;
    }
    return 'mock';
  }
  if (environment.WHATSAPP_PROVIDER === 'meta') {
    return hasMeta ? 'meta' : null;
  }
  if (environment.WHATSAPP_PROVIDER === 'fonnte') {
    return hasFonnte ? 'fonnte' : null;
  }
  if (hasMeta) {
    return 'meta';
  }
  if (hasFonnte) {
    return 'fonnte';
  }
  return null;
}

/** Returns `true` when a WhatsApp OTP delivery provider is configured and permitted. */
export function isWhatsAppDeliveryConfigured(environment: Env): boolean {
  return resolveWhatsAppProviderKind(environment) !== null;
}

/** Returns `true` when Google Places API credentials and Place ID are configured. */
export function isGooglePlacesConfigured(environment: Env): boolean {
  return (
    environment.GOOGLE_PLACES_API_KEY !== undefined &&
    environment.GOOGLE_PLACES_PLACE_ID !== undefined
  );
}

export const env: Env = parseEnv(process.env);
