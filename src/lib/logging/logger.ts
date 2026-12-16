import pino, { type Logger } from 'pino';
import { env } from '@/config/env.ts';

export const REDACTED_PATHS = [
  'recipient',
  'to',
  'email',
  '*.email',
  'phone',
  '*.phone',
  '*.recipient',
  'resetUrl',
  '*.resetUrl',
  'verifyUrl',
  '*.verifyUrl',
  'idToken',
  '*.idToken',
  'payload',
  '*.payload',
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  'password',
  '*.password',
  'currentPassword',
  '*.currentPassword',
  'newPassword',
  '*.newPassword',
  'passwordHash',
  '*.passwordHash',
  'refreshToken',
  '*.refreshToken',
  'accessToken',
  '*.accessToken',
  'token',
  '*.token',
  'otp',
  '*.otp',
  'codeHash',
  '*.codeHash',
  'secret',
  '*.secret',
  'err.params',
  'err.parameters',
  'err.query',
  'err.detail',
  '*.params',
  '*.parameters',
];

const SENSITIVE_ERR_KEYS = new Set([
  'params',
  'parameters',
  'args',
  'values',
  'query',
  'detail',
  'where',
]);
const MAX_ERR_CAUSE_DEPTH = 4;

function scrubSqlParamsText(text: string): string {
  return text.replace(/\nparams:[\s\S]*$/m, '\nparams: [REDACTED]');
}

function sanitizeSerializedError(
  raw: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_ERR_KEYS.has(key)) {
      continue;
    }
    if ((key === 'message' || key === 'stack') && typeof value === 'string') {
      out[key] = scrubSqlParamsText(value);
      continue;
    }
    if (key === 'cause') {
      if (value === null || value === undefined) continue;
      if (depth >= MAX_ERR_CAUSE_DEPTH) {
        out[key] = '[Truncated cause]';
      } else if (value instanceof Error) {
        out[key] = serializeSafeError(value, depth + 1);
      } else if (typeof value === 'object') {
        out[key] = sanitizeSerializedError(value as Record<string, unknown>, depth + 1);
      } else {
        out[key] = scrubSqlParamsText(String(value));
      }
      continue;
    }
    if ((key === 'errors' || key === 'aggregateErrors') && Array.isArray(value)) {
      out[key] =
        depth >= MAX_ERR_CAUSE_DEPTH
          ? '[Truncated errors]'
          : value.map((entry) => serializeSafeError(entry, depth + 1));
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Scrubs bind parameter arrays and `params:` suffixes emitted by DrizzleQueryError
 * so database failures never log PII or password/token hashes to stdout.
 */
export function serializeSafeError(err: unknown, depth: number = 0): Record<string, unknown> {
  if (err instanceof Error) {
    const serialized = pino.stdSerializers.errWithCause(err) as Record<string, unknown>;
    return sanitizeSerializedError(serialized, depth);
  }
  if (err !== null && typeof err === 'object') {
    return sanitizeSerializedError(err as Record<string, unknown>, depth);
  }
  return { message: String(err) };
}

export const logger: Logger = pino({
  level: env.LOG_LEVEL,
  base: {
    service: 'project-1-api',
    env: env.NODE_ENV,
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  serializers: {
    err: (err: unknown) => serializeSafeError(err),
  },
  redact: {
    paths: REDACTED_PATHS,
    censor: '[REDACTED]',
  },
});
