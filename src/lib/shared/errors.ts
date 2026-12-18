import { type Hook, z } from '@hono/zod-openapi';
import type { AppEnv } from '@/types/app.ts';

export type ErrorStatusCode = 400 | 401 | 403 | 404 | 405 | 409 | 413 | 422 | 429 | 500 | 503;

/** Every machine-readable error code the API can emit. Also published in OpenAPI. */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'RESOURCE_NOT_FOUND',
  'CONFLICT',
  'VALIDATION_ERROR',
  'RATE_LIMIT_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_SERVER_ERROR',
  'ROUTE_NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAYMENT_PROVIDER_NOT_CONFIGURED',
  'INSUFFICIENT_STOCK',
  'PRODUCT_UNAVAILABLE',
  'INVALID_ORDER_STATE',
  'PAYMENT_ATTEMPT_IN_PROGRESS',
  'ORDER_NOT_FOUND',
  'SHIPPING_ZONE_NOT_FOUND',
  'SHIPPING_ZONE_ALREADY_EXISTS',
  'WARRANTY_NOT_FOUND',
  'WARRANTY_CODE_ALREADY_EXISTS',
  'AUDIT_LOG_NOT_FOUND',
  'VOUCHER_NOT_FOUND',
  'VOUCHER_CODE_ALREADY_EXISTS',
  'VOUCHER_INELIGIBLE',
  'PAYLOAD_TOO_LARGE',
  'REQUEST_TIMEOUT',
  'ADMIN_REQUIRED',
  'INVALID_GOOGLE_TOKEN',
  'INVALID_TOKEN',
  'MISSING_TOKEN',
  'ACCOUNT_INACTIVE',
  'TOKEN_REVOKED',
  'OAUTH_NOT_CONFIGURED',
  'UNVERIFIED_GOOGLE_EMAIL',
  'INVALID_CREDENTIALS',
  'GOOGLE_LINK_REQUIRED',
  'GOOGLE_ACCOUNT_MISMATCH',
  'MAIL_NOT_CONFIGURED',
  'INVALID_RESET_TOKEN',
  'EMAIL_NOT_VERIFIED',
  'INVALID_VERIFICATION_TOKEN',
  'WHATSAPP_NOT_CONFIGURED',
  'WHATSAPP_DELIVERY_FAILED',
  'INVALID_OTP',
  'OTP_MAX_ATTEMPTS_EXCEEDED',
  'PHONE_ALREADY_EXISTS',
  'PHONE_VERIFICATION_REQUIRED',
  'PASSWORD_NOT_SET',
  'INVALID_REFRESH_TOKEN',
  'REFRESH_TOKEN_EXPIRED',
  'REFRESH_TOKEN_REUSED',
  'EMAIL_ALREADY_EXISTS',
  'GOOGLE_SUB_MISMATCH',
  'GOOGLE_ALREADY_LINKED',
  'LAST_ADMIN_REQUIRED',
  'USER_NOT_FOUND',
  'USER_FORBIDDEN',
  'ADDRESS_NOT_FOUND',
  'ADDRESS_LIMIT_EXCEEDED',
  'CANNOT_DEACTIVATE_SELF',
  'CANNOT_DEMOTE_SELF',
  'SLUG_ALREADY_EXISTS',
  'SKU_ALREADY_EXISTS',
  'PARENT_CATEGORY_NOT_FOUND',
  'CATEGORY_DEPTH_CONFLICT',
  'CATEGORY_NOT_FOUND',
  'CATEGORY_HAS_CHILDREN',
  'CATEGORY_HAS_PRODUCTS',
  'BRAND_NOT_FOUND',
  'BRAND_SCOPE_MISMATCH',
  'PRODUCT_NOT_FOUND',
  'COMPARE_PRODUCTS_NOT_FOUND',
  'SPAREPART_PRODUCT_NOT_FOUND',
  'ARTICLE_NOT_FOUND',
  'CLIENT_NOT_FOUND',
  'CAMPAIGN_NOT_FOUND',
  'PORTFOLIO_NOT_FOUND',
  'REGION_NOT_FOUND',
  'REVIEW_NOT_FOUND',
  'REVIEW_ALREADY_EXISTS',
  'GOOGLE_REVIEWS_NOT_CONFIGURED',
  'GOOGLE_REVIEWS_UNAVAILABLE',
  'ORDER_NOT_COMPLETED',
  'MEDIA_NOT_FOUND',
  'MEDIA_DELETING',
  'MEDIA_CLEANUP_DISABLED',
  'MEDIA_NOT_VERIFIED',
  'MEDIA_UPLOAD_MISSING',
  'MEDIA_UPLOAD_MISMATCH',
  'STORAGE_UNAVAILABLE',
  'STORAGE_NOT_CONFIGURED',
  'STORAGE_SIGN_FAILED',
  'STORAGE_DELETE_FAILED',
  'STORAGE_BUCKET_UNSAFE',
  'FILE_TOO_LARGE',
  'MAIL_DELIVERY_FAILED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ValidationIssueDetail {
  readonly field: string;
  readonly message: string;
}

export class AppError extends Error {
  public readonly statusCode: ErrorStatusCode;
  public readonly code: ErrorCode;
  public readonly details?: readonly ValidationIssueDetail[];

  constructor(
    statusCode: ErrorStatusCode,
    code: ErrorCode,
    message: string,
    details?: readonly ValidationIssueDetail[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class BadRequestError extends AppError {
  constructor(message: string = 'Bad request', code: ErrorCode = 'BAD_REQUEST') {
    super(400, code, message);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string = 'Authentication required', code: ErrorCode = 'UNAUTHORIZED') {
    super(401, code, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(
    message: string = 'You do not have permission to access this resource',
    code: ErrorCode = 'FORBIDDEN',
  ) {
    super(403, code, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string = 'Resource not found', code: ErrorCode = 'RESOURCE_NOT_FOUND') {
    super(404, code, message);
  }
}

export class ConflictError extends AppError {
  constructor(
    message: string = 'Resource conflict',
    code: ErrorCode = 'CONFLICT',
    options?: ErrorOptions,
  ) {
    super(409, code, message, undefined, options);
  }
}

export class ValidationError extends AppError {
  constructor(
    message: string = 'Request validation failed',
    details: readonly ValidationIssueDetail[] = [],
    code: ErrorCode = 'VALIDATION_ERROR',
  ) {
    super(422, code, message, details);
  }
}

export class RateLimitError extends AppError {
  public readonly retryAfterSec: number;

  constructor(retryAfterSec: number, message?: string) {
    const resolvedMessage =
      message ??
      `Too many requests. Please wait ${retryAfterSec} ${retryAfterSec === 1 ? 'second' : 'seconds'} before trying again.`;
    super(429, 'RATE_LIMIT_EXCEEDED', resolvedMessage);
    this.retryAfterSec = retryAfterSec;
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(
    message: string = 'Service temporarily unavailable',
    code: ErrorCode = 'SERVICE_UNAVAILABLE',
    options?: ErrorOptions,
  ) {
    super(503, code, message, undefined, options);
  }
}

export const ValidationIssueSchema = z
  .object({
    field: z.string().openapi({ example: 'email' }),
    message: z.string().openapi({ example: 'Invalid email address' }),
  })
  .openapi('ValidationIssue');

export const ErrorResponseSchema = z
  .object({
    success: z.literal(false),
    message: z.string().openapi({ example: 'Request validation failed' }),
    errorCode: z.enum(ERROR_CODES).openapi({ example: 'VALIDATION_ERROR' }),
    requestId: z.string().optional().openapi({ example: '01936c8e-7f2a-7000-8000-000000000001' }),
    retryAfterSec: z.number().int().positive().optional().openapi({ example: 60 }),
    details: z.array(ValidationIssueSchema).optional(),
  })
  .openapi('ErrorResponse');

export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;

const FRIENDLY_TYPE_NAMES: Readonly<Record<string, string>> = {
  string: 'text string',
  number: 'number',
  int: 'whole number',
  boolean: 'true/false boolean',
  array: 'list',
  object: 'JSON object',
  date: 'valid date',
};

function friendlyTypeName(raw: unknown): string {
  if (typeof raw !== 'string') return 'valid value';
  return FRIENDLY_TYPE_NAMES[raw] ?? raw;
}

type RawZodIssue = {
  readonly code: string;
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly expected?: unknown;
  readonly received?: unknown;
  readonly format?: unknown;
  readonly values?: readonly unknown[];
  readonly keys?: readonly string[];
  readonly minimum?: unknown;
  readonly maximum?: unknown;
  readonly origin?: unknown;
  readonly inclusive?: boolean;
  readonly errors?: readonly (readonly RawZodIssue[])[];
};

function isDefaultZodMessage(message: string): boolean {
  return (
    message.startsWith('Invalid input') ||
    message.startsWith('Invalid option') ||
    message.startsWith('Invalid ') ||
    message.startsWith('Too small:') ||
    message.startsWith('Too big:') ||
    message.startsWith('Unrecognized key')
  );
}

/**
 * Converts a raw Zod v4 issue into a clear, human-readable message while preserving
 * any custom message authored on the schema.
 */
export function formatZodIssueMessage(issue: RawZodIssue): string {
  // Preserve custom schema messages (e.g. from `.refine()` or explicit messages)
  if (!isDefaultZodMessage(issue.message) && issue.code !== 'unrecognized_keys') {
    return issue.message;
  }

  switch (issue.code) {
    case 'invalid_type': {
      if (issue.received === 'undefined' || issue.message.includes('received undefined')) {
        return 'This field is required';
      }
      if (issue.received === 'null' || issue.message.includes('received null')) {
        return 'Cannot be null';
      }
      return `Must be a ${friendlyTypeName(issue.expected)}`;
    }
    case 'invalid_format': {
      if (issue.format === 'uuid') return 'Must be a valid UUID';
      if (issue.format === 'email') return 'Must be a valid email address';
      if (issue.format === 'url') return 'Must be a valid URL (e.g. https://example.com)';
      if (issue.format === 'datetime') {
        return 'Must be a valid ISO 8601 date-time (e.g. 2026-12-15T10:00:00Z)';
      }
      return issue.message;
    }
    case 'invalid_value': {
      if (Array.isArray(issue.values) && issue.values.length > 0) {
        const list = issue.values.map((v) => String(v)).join(', ');
        return `Must be one of: ${list}`;
      }
      return issue.message;
    }
    case 'unrecognized_keys': {
      if (Array.isArray(issue.keys) && issue.keys.length > 0) {
        const quoted = issue.keys.map((k) => `'${k}'`).join(', ');
        return issue.keys.length === 1
          ? `Unknown field ${quoted} is not allowed`
          : `Unknown fields ${quoted} are not allowed`;
      }
      return 'Contains unknown field(s) that are not allowed';
    }
    case 'too_small': {
      const min = issue.minimum;
      if (typeof min === 'number') {
        const prefix = issue.inclusive === false ? 'Must be greater than' : 'Must be at least';
        if (issue.origin === 'string') {
          return min === 1 ? 'Cannot be empty' : `${prefix} ${min} characters`;
        }
        if (issue.origin === 'array') {
          return `${prefix} ${min} ${min === 1 ? 'item' : 'items'}`;
        }
        return `${prefix} ${min}`;
      }
      return issue.message;
    }
    case 'too_big': {
      const max = issue.maximum;
      if (typeof max === 'number') {
        const prefix = issue.inclusive === false ? 'Must be less than' : 'Must be at most';
        if (issue.origin === 'string') return `${prefix} ${max} characters`;
        if (issue.origin === 'array') {
          return `${prefix} ${max} ${max === 1 ? 'item' : 'items'}`;
        }
        return `${prefix} ${max}`;
      }
      return issue.message;
    }
    default:
      return issue.message;
  }
}

function flattenZodIssues(
  issues: readonly RawZodIssue[],
  fallbackField: string,
): ValidationIssueDetail[] {
  const out: ValidationIssueDetail[] = [];

  for (const issue of issues) {
    if (issue.code === 'invalid_union' && Array.isArray(issue.errors) && issue.errors.length > 0) {
      // Pick the branch with the fewest errors (closest match to what the caller sent)
      const bestBranch = [...issue.errors].sort((a, b) => a.length - b.length)[0];
      if (bestBranch !== undefined && bestBranch.length > 0) {
        out.push(...flattenZodIssues(bestBranch, fallbackField));
        continue;
      }
    }

    const basePath = issue.path.length > 0 ? issue.path.map(String).join('.') : fallbackField;
    if (
      issue.code === 'unrecognized_keys' &&
      Array.isArray(issue.keys) &&
      issue.keys.length === 1 &&
      issue.keys[0] !== undefined
    ) {
      const fullField =
        issue.path.length > 0
          ? `${issue.path.map(String).join('.')}.${issue.keys[0]}`
          : issue.keys[0];
      out.push({ field: fullField, message: formatZodIssueMessage(issue) });
      continue;
    }

    out.push({
      field: basePath,
      message: formatZodIssueMessage(issue),
    });
  }

  return out;
}

export function summarizeValidationIssues(details: readonly ValidationIssueDetail[]): string {
  if (details.length === 0) return 'Request validation failed';
  const first = details[0];
  if (details.length === 1 && first !== undefined) {
    if (first.message === 'This field is required') {
      return `Missing required field '${first.field}'`;
    }
    return `Invalid '${first.field}': ${first.message}`;
  }
  const uniqueFields = [...new Set(details.map((d) => d.field))];
  const shown = uniqueFields.slice(0, 3).join(', ');
  const remaining = uniqueFields.length - 3;
  const fieldSummary = remaining > 0 ? `${shown}, and ${remaining} more` : shown;
  return `Validation failed on ${uniqueFields.length} fields (${fieldSummary}). Check 'details' for specifics.`;
}

export const defaultOpenApiHook: Hook<unknown, AppEnv, string, Response | undefined> = (
  result,
  c,
) => {
  if (!result.success) {
    const details = flattenZodIssues(result.error.issues as readonly RawZodIssue[], result.target);

    return c.json(
      {
        success: false as const,
        message: summarizeValidationIssues(details),
        errorCode: 'VALIDATION_ERROR',
        requestId: c.get('requestId'),
        details,
      },
      422,
    );
  }
  return undefined;
};
