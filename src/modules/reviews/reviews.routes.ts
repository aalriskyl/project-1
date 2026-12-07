import { OpenAPIHono } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';

const createRoute = createNamedRoute('reviews');
import type { MiddlewareHandler } from 'hono';
import {
  BulkDeleteBodySchema,
  BulkDeleteEnvelopeSchema,
  BulkUpdateEnvelopeSchema,
} from '@/lib/api/bulk.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import { ProductIdParamSchema } from '@/modules/products/products.schema.ts';
import {
  BulkModerateReviewsBodySchema,
  CreateProductReviewBodySchema,
  ListAdminReviewsQuerySchema,
  ListProductReviewsQuerySchema,
  ModerateReviewBodySchema,
  ProductReviewCursorPageSchema,
  ProductReviewDetailParamSchema,
  ProductReviewEnvelopeSchema,
  ReviewIdParamSchema,
  UpdateOwnReviewBodySchema,
} from '@/modules/reviews/reviews.schema.ts';
import type { ReviewsService } from '@/modules/reviews/reviews.service.ts';
import type { AppEnv } from '@/types/app.ts';

const listProductReviewsRoute = createRoute({
  method: 'get',
  path: '/{id}/reviews',
  tags: ['Reviews'],
  summary: 'List Product Reviews',
  description: 'List published customer reviews for a product with cursor pagination.',
  request: {
    params: ProductIdParamSchema,
    query: ListProductReviewsQuerySchema,
  },
  responses: {
    200: {
      description: 'Cursor-paginated product reviews',
      content: { 'application/json': { schema: ProductReviewCursorPageSchema } },
    },
    404: {
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getProductReviewByIdRoute = createRoute({
  method: 'get',
  path: '/{id}/reviews/{reviewId}',
  tags: ['Reviews'],
  summary: 'Get Product Review Detail',
  description: 'Fetch a single published customer review for a product by review UUID.',
  request: {
    params: ProductReviewDetailParamSchema,
  },
  responses: {
    200: {
      description: 'Product review detail',
      content: { 'application/json': { schema: ProductReviewEnvelopeSchema } },
    },
    404: {
      description: 'Product or published review not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid product or review UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createProductReviewsRoutes(
  reviewsService: ReviewsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use(
    '/:id/reviews',
    publicCache({ maxAgeSec: 60, sMaxAgeSec: 120, staleWhileRevalidateSec: 300 }),
  );
  router.use(
    '/:id/reviews/:reviewId',
    publicCache({ maxAgeSec: 60, sMaxAgeSec: 120, staleWhileRevalidateSec: 300 }),
  );

  const createReviewRoute = createRoute({
    method: 'post',
    path: '/{id}/reviews',
    tags: ['Reviews'],
    summary: 'Create Product Review',
    description:
      'Submit a customer review (1–5 stars) for a product and recalculate its rating rollup.',
    security: [{ BearerAuth: [] }],
    middleware: [authMiddleware] as const,
    request: {
      params: ProductIdParamSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: CreateProductReviewBodySchema } },
      },
    },
    responses: {
      201: {
        description: 'Review created',
        content: { 'application/json': { schema: ProductReviewEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Product not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Duplicate review for this product',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const updateOwnReviewRoute = createRoute({
    method: 'patch',
    path: '/{id}/reviews/me',
    tags: ['Reviews'],
    summary: 'Update Own Product Review',
    description:
      'Edit the authenticated user’s active review (rating or comment) for a product and recalculate its rating rollup.',
    security: [{ BearerAuth: [] }],
    middleware: [authMiddleware] as const,
    request: {
      params: ProductIdParamSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: UpdateOwnReviewBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Review updated',
        content: { 'application/json': { schema: ProductReviewEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Product or active review not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const deleteOwnReviewRoute = createRoute({
    method: 'delete',
    path: '/{id}/reviews/me',
    tags: ['Reviews'],
    summary: 'Delete Own Product Review',
    description:
      'Soft-delete the authenticated user’s active review for a product (`status = "inactive"`) and recalculate its rating rollup.',
    security: [{ BearerAuth: [] }],
    middleware: [authMiddleware] as const,
    request: {
      params: ProductIdParamSchema,
    },
    responses: {
      204: {
        description: 'Review soft-deleted',
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Product or active review not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid product ID',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  return router
    .openapi(listProductReviewsRoute, async (c) => {
      const { id } = c.req.valid('param');
      const query = c.req.valid('query');
      const page = await reviewsService.listProductReviews(id, query);
      return c.json(okPage(page, 'Product reviews retrieved successfully'), 200);
    })
    .openapi(getProductReviewByIdRoute, async (c) => {
      const { id, reviewId } = c.req.valid('param');
      const data = await reviewsService.getProductReviewById(id, reviewId);
      return c.json(ok(data, 'Product review retrieved successfully'), 200);
    })
    .openapi(createReviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await reviewsService.createProductReview(actor, id, body);
      return c.json(ok(data, 'Product review submitted successfully'), 201);
    })
    .openapi(updateOwnReviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await reviewsService.updateOwnProductReview(actor, id, body);
      return c.json(ok(data, 'Product review updated successfully'), 200);
    })
    .openapi(deleteOwnReviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await reviewsService.deleteOwnProductReview(actor, id);
      return c.body(null, 204);
    });
}

const listAdminReviewsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Reviews'],
  summary: 'Admin: List Reviews',
  description:
    'List all product reviews (active/inactive, published/unpublished) with cursor or optional numbered `?page=` pagination and `?status=active|inactive` filter.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminReviewsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated product reviews moderation list',
      content: { 'application/json': { schema: ProductReviewCursorPageSchema } },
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
      description: 'Invalid filter or pagination parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminReviewByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Reviews'],
  summary: 'Admin: Get Review Detail',
  description:
    'Fetch any product review (active/inactive, published/unpublished) by UUID including `imageUrls` and `deletedAt`.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ReviewIdParamSchema,
  },
  responses: {
    200: {
      description: 'Product review detail',
      content: { 'application/json': { schema: ProductReviewEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Review not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const moderateReviewRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Reviews'],
  summary: 'Admin: Moderate Review',
  description:
    'Publish/unpublish or activate/deactivate (restore) a product review and recalculate the product rating.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ReviewIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: ModerateReviewBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Review updated',
      content: { 'application/json': { schema: ProductReviewEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Review not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteReviewRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Reviews'],
  summary: 'Admin: Delete Review',
  description:
    'Soft-delete a product review (`status = "inactive"`, `deletedAt = now()`) and recalculate the product rating. Restorable via `PATCH /v1/admin/reviews/{id}`.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ReviewIdParamSchema,
  },
  responses: {
    204: {
      description: 'Review deleted',
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Review not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkModerateReviewsRoute = createRoute({
  method: 'patch',
  path: '/bulk',
  tags: ['Admin - Reviews'],
  summary: 'Admin: Bulk Moderate Reviews',
  description:
    'Atomically publish/unpublish or activate/deactivate up to 100 reviews and recalculate rating rollups for every affected product.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkModerateReviewsBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Reviews updated and product ratings recalculated',
      content: { 'application/json': { schema: BulkUpdateEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'One or more reviews not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Restoring a review would duplicate an active review for the same user/product',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkDeleteReviewsRoute = createRoute({
  method: 'post',
  path: '/bulk-delete',
  tags: ['Admin - Reviews'],
  summary: 'Admin: Bulk Delete Reviews',
  description:
    'Atomically soft-delete up to 100 product reviews and recalculate rating rollups for every affected product.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkDeleteBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Reviews soft-deleted and product ratings recalculated',
      content: { 'application/json': { schema: BulkDeleteEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'One or more reviews not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAdminReviewsRoutes(
  reviewsService: ReviewsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  // Static segments (/bulk, /bulk-delete) MUST be registered before /{id}.
  return router
    .openapi(listAdminReviewsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await reviewsService.listAdminReviews(actor, query);
      return c.json(okPage(page, 'Product reviews retrieved successfully'), 200);
    })
    .openapi(bulkModerateReviewsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await reviewsService.bulkModerateReviews(actor, body);
      return c.json(ok(data, 'Product reviews updated successfully'), 200);
    })
    .openapi(bulkDeleteReviewsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await reviewsService.bulkDeleteReviews(actor, body);
      return c.json(ok(data, 'Product reviews deleted successfully'), 200);
    })
    .openapi(getAdminReviewByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await reviewsService.getAdminReviewById(actor, id);
      return c.json(ok(data, 'Product review retrieved successfully'), 200);
    })
    .openapi(moderateReviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await reviewsService.moderateReview(actor, id, body);
      return c.json(ok(data, 'Product review updated successfully'), 200);
    })
    .openapi(deleteReviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await reviewsService.deleteReview(actor, id);
      return c.body(null, 204);
    });
}
