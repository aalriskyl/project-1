import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  GetGoogleReviewsQuerySchema,
  GoogleReviewsEnvelopeSchema,
  RefreshGoogleReviewsBodySchema,
} from '@/modules/google-reviews/google-reviews.schema.ts';
import type { GoogleReviewsService } from '@/modules/google-reviews/google-reviews.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('google-reviews');

const getGoogleReviewsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Google Reviews'],
  summary: 'Get Google Maps Reviews',
  description:
    'Returns the cached Google Maps rating summary and latest reviews for the configured store location. Supports `?lang=id|en` and `?minRating=1..5`. Serves a stale cached snapshot if Google Places is temporarily unreachable.',
  request: {
    query: GetGoogleReviewsQuerySchema,
  },
  responses: {
    200: {
      description: 'Google Maps place rating summary and reviews',
      content: { 'application/json': { schema: GoogleReviewsEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'Google Places is not configured or upstream failed with no cached fallback',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const refreshAdminGoogleReviewsRoute = createRoute({
  method: 'post',
  path: '/refresh',
  tags: ['Admin - Google Reviews'],
  summary: 'Admin: Force Refresh Google Maps Reviews',
  description:
    'Forces a live fetch from Google Places API (New v1) for the requested language (`id` by default), updates the Redis cache, triggers storefront revalidation, and records an audit log.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: RefreshGoogleReviewsBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Refreshed Google Maps reviews snapshot',
      content: { 'application/json': { schema: GoogleReviewsEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid request body',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'Google Places is not configured or upstream refresh failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicGoogleReviewsRoutes(service: GoogleReviewsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use(
    '/',
    publicCache({
      maxAgeSec: 300,
      sMaxAgeSec: 900,
      staleWhileRevalidateSec: 3_600,
    }),
  );

  return router.openapi(getGoogleReviewsRoute, async (c) => {
    const query = c.req.valid('query');
    const data = await service.getReviews(query);
    return c.json(ok(data, 'Google reviews retrieved'), 200);
  });
}

export function createAdminGoogleReviewsRoutes(
  service: GoogleReviewsService,
  authGuard: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authGuard, requireAdmin);

  return router.openapi(refreshAdminGoogleReviewsRoute, async (c) => {
    const actor = getRequiredUser(c);
    const body = c.req.valid('json');
    const lang = body?.lang ?? 'id';
    const data = await service.refreshReviews(actor, lang);
    return c.json(ok(data, 'Google reviews refreshed'), 200);
  });
}
