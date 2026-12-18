import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  CreatePortfolioBodySchema,
  ListAdminPortfoliosQuerySchema,
  ListPublicPortfoliosQuerySchema,
  PortfolioCursorPageSchema,
  PortfolioEnvelopeSchema,
  PortfolioIdParamSchema,
  PortfolioListEnvelopeSchema,
  UpdatePortfolioBodySchema,
} from '@/modules/portfolios/portfolios.schema.ts';
import type { PortfoliosService } from '@/modules/portfolios/portfolios.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('portfolios');

const listPublicPortfoliosRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Portfolios'],
  summary: 'List Active Portfolios',
  description:
    'List active project showcase portfolios ordered by `sortOrder` ascending (then newest `projectDate` and `createdAt`). Gallery `images` inside each item are sorted by their own `sortOrder` ascending.',
  request: {
    query: ListPublicPortfoliosQuerySchema,
  },
  responses: {
    200: {
      description: 'Active portfolios',
      content: { 'application/json': { schema: PortfolioListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getPublicPortfolioByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Portfolios'],
  summary: 'Get Active Portfolio by ID',
  description: 'Fetch a single active portfolio project by UUID.',
  request: {
    params: PortfolioIdParamSchema,
  },
  responses: {
    200: {
      description: 'Active portfolio detail',
      content: { 'application/json': { schema: PortfolioEnvelopeSchema } },
    },
    404: {
      description: 'Portfolio not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminPortfoliosRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Portfolios'],
  summary: 'Admin: List Portfolios',
  description:
    'List all portfolios (active and inactive) with cursor or numbered `?page=` pagination, `?status=active|inactive`, and `?q=` title/location search.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminPortfoliosQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin portfolios list',
      content: { 'application/json': { schema: PortfolioCursorPageSchema } },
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
      description: 'Invalid pagination or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminPortfolioByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Portfolios'],
  summary: 'Admin: Get Portfolio by ID',
  description: 'Fetch any portfolio record (active or inactive) by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: PortfolioIdParamSchema,
  },
  responses: {
    200: {
      description: 'Portfolio detail',
      content: { 'application/json': { schema: PortfolioEnvelopeSchema } },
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
      description: 'Portfolio not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createPortfolioRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Portfolios'],
  summary: 'Admin: Create Portfolio',
  description:
    'Create a project portfolio with multiple ordered images uploaded via `POST /v1/admin/media/upload-url` (`folder: "portfolios"`).',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreatePortfolioBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Portfolio created',
      content: { 'application/json': { schema: PortfolioEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Unverified media image URL',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation error',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updatePortfolioRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Portfolios'],
  summary: 'Admin: Update Portfolio',
  description:
    'Update portfolio title, description, ordered images, sort order, project date, location, or active status.',
  security: [{ BearerAuth: [] }],
  request: {
    params: PortfolioIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdatePortfolioBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Portfolio updated',
      content: { 'application/json': { schema: PortfolioEnvelopeSchema } },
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
      description: 'Portfolio not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Unverified media image URL',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation error',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deletePortfolioRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Portfolios'],
  summary: 'Admin: Delete Portfolio',
  description: 'Soft-delete a portfolio (marks inactive and hides from public endpoints).',
  security: [{ BearerAuth: [] }],
  request: {
    params: PortfolioIdParamSchema,
  },
  responses: {
    204: {
      description: 'Portfolio soft-deleted',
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
      description: 'Portfolio not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicPortfoliosRoutes(portfoliosService: PortfoliosService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', publicCache({ maxAgeSec: 300, sMaxAgeSec: 3600, staleWhileRevalidateSec: 3600 }));

  return router
    .openapi(listPublicPortfoliosRoute, async (c) => {
      const data = await portfoliosService.listPublicPortfolios(c.req.valid('query'));
      return c.json(ok(data, 'Portfolios fetched successfully'), 200);
    })
    .openapi(getPublicPortfolioByIdRoute, async (c) => {
      const data = await portfoliosService.getPublicPortfolioById(c.req.valid('param').id);
      return c.json(ok(data, 'Portfolio fetched successfully'), 200);
    });
}

export function createAdminPortfoliosRoutes(
  portfoliosService: PortfoliosService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware, requireAdmin);

  return router
    .openapi(listAdminPortfoliosRoute, async (c) => {
      const page = await portfoliosService.listAdminPortfolios(
        getRequiredUser(c),
        c.req.valid('query'),
      );
      return c.json(okPage(page, 'Portfolios fetched successfully'), 200);
    })
    .openapi(getAdminPortfolioByIdRoute, async (c) => {
      const data = await portfoliosService.getAdminPortfolioById(
        getRequiredUser(c),
        c.req.valid('param').id,
      );
      return c.json(ok(data, 'Portfolio fetched successfully'), 200);
    })
    .openapi(createPortfolioRoute, async (c) => {
      const data = await portfoliosService.createPortfolio(getRequiredUser(c), c.req.valid('json'));
      return c.json(ok(data, 'Portfolio created successfully'), 201);
    })
    .openapi(updatePortfolioRoute, async (c) => {
      const data = await portfoliosService.updatePortfolio(
        getRequiredUser(c),
        c.req.valid('param').id,
        c.req.valid('json'),
      );
      return c.json(ok(data, 'Portfolio updated successfully'), 200);
    })
    .openapi(deletePortfolioRoute, async (c) => {
      await portfoliosService.deletePortfolio(getRequiredUser(c), c.req.valid('param').id);
      return c.body(null, 204);
    });
}
