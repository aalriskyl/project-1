import type { ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { AppError, type ErrorStatusCode, RateLimitError } from '@/lib/shared/errors.ts';
import { logger as rootLogger } from '@/lib/logging/logger.ts';
import type { AppEnv } from '@/types/app.ts';

function mapHttpException(err: HTTPException): {
  readonly statusCode: ErrorStatusCode;
  readonly code: string;
  readonly message: string;
} {
  switch (err.status) {
    case 400:
      return {
        statusCode: 400,
        code: 'BAD_REQUEST',
        message:
          'Request body is not valid JSON. Check syntax and ensure Content-Type is application/json.',
      };
    case 401:
      return {
        statusCode: 401,
        code: 'UNAUTHORIZED',
        message: 'Authentication required. Please sign in and include a valid Bearer token.',
      };
    case 403:
      return {
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'You do not have permission to perform this action.',
      };
    case 404:
      return { statusCode: 404, code: 'RESOURCE_NOT_FOUND', message: 'Resource not found.' };
    case 413:
      return {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body is too large and exceeds the maximum allowed size.',
      };
    // @hono/zod-openapi rejects a JSON route with a non-JSON Content-Type via HTTPException(415).
    // Fold it into the documented 400 contract instead of surfacing it as a server error.
    case 415:
      return {
        statusCode: 400,
        code: 'BAD_REQUEST',
        message: 'Unsupported Content-Type header. Expected application/json.',
      };
    case 408:
    case 504:
      return {
        statusCode: 503,
        code: 'REQUEST_TIMEOUT',
        message: 'The request timed out. Please try again.',
      };
    default:
      return {
        statusCode: 500,
        code: 'INTERNAL_SERVER_ERROR',
        message:
          'Something went wrong on our end. Please try again or share the requestId with support.',
      };
  }
}

export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get('requestId');
  const reqLogger = c.get('logger') ?? rootLogger;

  if (err instanceof AppError) {
    if (err instanceof RateLimitError) {
      c.header('Retry-After', String(err.retryAfterSec));
    }

    if (err.statusCode >= 500) {
      reqLogger.error(
        {
          err,
          errorCode: err.code,
          statusCode: err.statusCode,
          path: c.req.path,
          method: c.req.method,
        },
        'application error',
      );
    }

    return c.json(
      {
        success: false as const,
        message: err.message,
        errorCode: err.code,
        requestId,
        ...(err instanceof RateLimitError ? { retryAfterSec: err.retryAfterSec } : {}),
        ...(err.details !== undefined ? { details: [...err.details] } : {}),
      },
      err.statusCode,
    );
  }

  if (err instanceof HTTPException) {
    const mapped = mapHttpException(err);
    if (mapped.statusCode >= 500) {
      reqLogger.error({ err, path: c.req.path, method: c.req.method }, 'http exception');
    }
    return c.json(
      {
        success: false as const,
        message: mapped.message,
        errorCode: mapped.code,
        requestId,
      },
      mapped.statusCode,
    );
  }

  // Never leak stack traces, SQL errors, or internal state to clients.
  reqLogger.error({ err, path: c.req.path, method: c.req.method }, 'unhandled exception');

  return c.json(
    {
      success: false as const,
      message:
        'Something went wrong on our end. Please try again or share the requestId with support.',
      errorCode: 'INTERNAL_SERVER_ERROR',
      requestId,
    },
    500,
  );
};

function compileRoutePattern(path: string): RegExp {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  const source = segments
    .map((segment) => {
      if (segment.startsWith(':')) return '[^/]+';
      if (segment === '*') return '.*';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^/${source}/?$`);
}

interface RegisteredRoute {
  readonly method: string;
  readonly path: string;
}

/**
 * Distinguishes an unknown path (404) from an unsupported method on a known
 * path (405 + Allow). Hono's default router reports both as not-found.
 */
export function createNotFoundHandler(routes: readonly RegisteredRoute[]): NotFoundHandler<AppEnv> {
  const routesByMethod = routes
    .filter((route) => route.method !== 'ALL' && route.method !== 'all')
    .map((route) => ({
      method: route.method.toUpperCase(),
      pattern: compileRoutePattern(route.path),
    }));

  return (c) => {
    const requestId = c.get('requestId');
    const allowed = [
      ...new Set(
        routesByMethod
          .filter((route) => route.pattern.test(c.req.path))
          .map((route) => route.method),
      ),
    ].sort();

    if (allowed.length > 0) {
      c.header('Allow', allowed.join(', '));
      return c.json(
        {
          success: false as const,
          message: `HTTP ${c.req.method} is not allowed on this endpoint. Allowed methods: ${allowed.join(', ')}.`,
          errorCode: 'METHOD_NOT_ALLOWED',
          requestId,
        },
        405,
      );
    }

    return c.json(
      {
        success: false as const,
        message: `Endpoint ${c.req.method} ${c.req.path} does not exist.`,
        errorCode: 'ROUTE_NOT_FOUND',
        requestId,
      },
      404,
    );
  };
}

export const notFoundHandler = createNotFoundHandler([]);
