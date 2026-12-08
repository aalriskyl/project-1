import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import {
  CreateAdminWarrantyBodySchema,
  ListAdminWarrantiesQuerySchema,
  ListMyWarrantiesQuerySchema,
  UpdateAdminWarrantyBodySchema,
  WarrantyCursorPageSchema,
  WarrantyEnvelopeSchema,
  WarrantyIdParamSchema,
} from '@/modules/warranties/warranties.schema.ts';
import type { WarrantiesService } from '@/modules/warranties/warranties.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('warranties');

const listMyWarrantiesRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Warranties'],
  summary: 'List my warranties (Garansi)',
  description:
    'Read-only cursor-paginated list of warranty cards issued to the authenticated customer, with effective status calculation.',
  security: [{ BearerAuth: [] }],
  request: { query: ListMyWarrantiesQuerySchema },
  responses: {
    200: {
      description: 'Customer warranties retrieved',
      content: { 'application/json': { schema: WarrantyCursorPageSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid query parameters or cursor',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getMyWarrantyByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Warranties'],
  summary: 'Get warranty detail',
  description: 'Fetch a single warranty card by ID (enforces owner or admin access).',
  security: [{ BearerAuth: [] }],
  request: { params: WarrantyIdParamSchema },
  responses: {
    200: {
      description: 'Warranty retrieved',
      content: { 'application/json': { schema: WarrantyEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Warranty not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminWarrantiesRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Warranties'],
  summary: 'Admin: List Warranties',
  description: 'List all issued warranty cards with filters and cursor pagination.',
  security: [{ BearerAuth: [] }],
  request: { query: ListAdminWarrantiesQuerySchema },
  responses: {
    200: {
      description: 'Warranties retrieved',
      content: { 'application/json': { schema: WarrantyCursorPageSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createAdminWarrantyRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Warranties'],
  summary: 'Admin: Issue Warranty Card',
  description: 'Issue a warranty card for a customer and product (optionally linked to an order).',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateAdminWarrantyBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Warranty issued',
      content: { 'application/json': { schema: WarrantyEnvelopeSchema } },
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
      description: 'Referenced user, product, or order not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Warranty code already exists',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminWarrantyByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Warranties'],
  summary: 'Admin: Get Warranty by ID',
  description: 'Fetch a single warranty card by UUID.',
  security: [{ BearerAuth: [] }],
  request: { params: WarrantyIdParamSchema },
  responses: {
    200: {
      description: 'Warranty retrieved',
      content: { 'application/json': { schema: WarrantyEnvelopeSchema } },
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
      description: 'Warranty not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteAdminWarrantyRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Warranties'],
  summary: 'Admin: Void Warranty Card',
  description:
    'Void a warranty card (`status = "voided"`). Reversible via `PATCH /v1/admin/warranties/{id}`.',
  security: [{ BearerAuth: [] }],
  request: { params: WarrantyIdParamSchema },
  responses: {
    204: {
      description: 'Warranty voided',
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
      description: 'Warranty not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateAdminWarrantyRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Warranties'],
  summary: 'Admin: Update Warranty Card',
  description: 'Update warranty status (active, expired, voided), serial number, expiry, or notes.',
  security: [{ BearerAuth: [] }],
  request: {
    params: WarrantyIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateAdminWarrantyBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Warranty updated',
      content: { 'application/json': { schema: WarrantyEnvelopeSchema } },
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
      description: 'Warranty not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicWarrantiesRoutes(
  warrantiesService: WarrantiesService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware);

  return router
    .openapi(listMyWarrantiesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await warrantiesService.listMyWarranties(actor, query);
      return c.json(okPage(page, 'Warranties retrieved'), 200);
    })
    .openapi(getMyWarrantyByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await warrantiesService.getWarrantyById(actor, id);
      return c.json(ok(data, 'Warranty retrieved'), 200);
    });
}

export function createAdminWarrantiesRoutes(
  warrantiesService: WarrantiesService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(listAdminWarrantiesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await warrantiesService.listAdminWarranties(actor, query);
      return c.json(okPage(page, 'Warranties retrieved'), 200);
    })
    .openapi(createAdminWarrantyRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await warrantiesService.createWarranty(actor, body);
      return c.json(ok(data, 'Warranty issued'), 201);
    })
    .openapi(getAdminWarrantyByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await warrantiesService.getWarrantyById(actor, id);
      return c.json(ok(data, 'Warranty retrieved'), 200);
    })
    .openapi(updateAdminWarrantyRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await warrantiesService.updateWarranty(actor, id, body);
      return c.json(ok(data, 'Warranty updated'), 200);
    })
    .openapi(deleteAdminWarrantyRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await warrantiesService.voidWarranty(actor, id);
      return c.body(null, 204);
    });
}
