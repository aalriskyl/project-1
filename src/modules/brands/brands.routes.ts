import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  BrandCursorPageSchema,
  BrandEnvelopeSchema,
  BrandIdParamSchema,
  BrandListEnvelopeSchema,
  BrandSelectListEnvelopeSchema,
  BrandSlugParamSchema,
  CreateBrandBodySchema,
  ListAdminBrandsQuerySchema,
  ListPublicBrandsQuerySchema,
  UpdateBrandBodySchema,
} from '@/modules/brands/brands.schema.ts';
import type { BrandsService } from '@/modules/brands/brands.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('brands');

const listPublicBrandsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Brands'],
  summary: 'List Active Brands',
  description:
    'List active equipment and/or sparepart brands ordered by `sortOrder` ascending, then name. Filter with `?scope=equipment` or `?scope=sparepart` (brands with scope `both` appear in either filter).',
  request: {
    query: ListPublicBrandsQuerySchema,
  },
  responses: {
    200: {
      description: 'Active brands list',
      content: { 'application/json': { schema: BrandListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const selectPublicBrandsRoute = createRoute({
  method: 'get',
  path: '/select',
  tags: ['Brands'],
  summary: 'Select Brands (Dropdown)',
  description:
    'Lightweight unpaginated list of active brands (`{ value, label, slug, scope, logoUrl }`) for product & sparepart form dropdowns and storefront filters.',
  request: {
    query: ListPublicBrandsQuerySchema,
  },
  responses: {
    200: {
      description: 'Brand select options',
      content: { 'application/json': { schema: BrandSelectListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getPublicBrandBySlugRoute = createRoute({
  method: 'get',
  path: '/{slug}',
  tags: ['Brands'],
  summary: 'Get Brand by Slug',
  description: 'Fetch an active brand by slug.',
  request: {
    params: BrandSlugParamSchema,
  },
  responses: {
    200: {
      description: 'Brand detail',
      content: { 'application/json': { schema: BrandEnvelopeSchema } },
    },
    404: {
      description: 'Brand not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid slug',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminBrandsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Brands'],
  summary: 'Admin: List Brands',
  description:
    'List all brands (active and inactive) with cursor or numbered `?page=` pagination, `?scope=equipment|sparepart|both`, `?q=` search, and `?status=active|inactive`.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminBrandsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin brands list',
      content: { 'application/json': { schema: BrandCursorPageSchema } },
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
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminBrandByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Brands'],
  summary: 'Admin: Get Brand by ID',
  description: 'Fetch any brand by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: BrandIdParamSchema,
  },
  responses: {
    200: {
      description: 'Brand detail',
      content: { 'application/json': { schema: BrandEnvelopeSchema } },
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
      description: 'Brand not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createBrandRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Brands'],
  summary: 'Admin: Create Brand',
  description:
    'Create a brand for `equipment`, `sparepart`, or `both`. Optional logo uploaded via `POST /v1/admin/media/upload-url` (`folder: "brands"`).',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateBrandBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Brand created',
      content: { 'application/json': { schema: BrandEnvelopeSchema } },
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
      description: 'Brand slug already exists or media not verified',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateBrandRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Brands'],
  summary: 'Admin: Update Brand',
  description:
    'Update brand name, slug (auto-syncs `brandSlug` on linked products), scope (`equipment` | `sparepart` | `both`), logo, sortOrder, or active status.',
  security: [{ BearerAuth: [] }],
  request: {
    params: BrandIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateBrandBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Brand updated',
      content: { 'application/json': { schema: BrandEnvelopeSchema } },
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
      description: 'Brand not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Brand slug already exists or media not verified',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteBrandRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Brands'],
  summary: 'Admin: Delete Brand',
  description: 'Soft-delete a brand.',
  security: [{ BearerAuth: [] }],
  request: {
    params: BrandIdParamSchema,
  },
  responses: {
    204: {
      description: 'Brand soft-deleted',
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
      description: 'Brand not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicBrandsRoutes(brandsService: BrandsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', publicCache({ maxAgeSec: 300, sMaxAgeSec: 3600, staleWhileRevalidateSec: 3600 }));

  return router
    .openapi(listPublicBrandsRoute, async (c) => {
      const query = c.req.valid('query');
      const data = await brandsService.listPublicBrands(query);
      return c.json(ok(data, 'Brands retrieved successfully'), 200);
    })
    .openapi(selectPublicBrandsRoute, async (c) => {
      const query = c.req.valid('query');
      const data = await brandsService.selectPublicBrands(query);
      return c.json(ok(data, 'Brand select options retrieved successfully'), 200);
    })
    .openapi(getPublicBrandBySlugRoute, async (c) => {
      const { slug } = c.req.valid('param');
      const data = await brandsService.getPublicBrandBySlug(slug);
      return c.json(ok(data, 'Brand retrieved successfully'), 200);
    });
}

export function createAdminBrandsRoutes(
  brandsService: BrandsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(listAdminBrandsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await brandsService.listAdminBrands(actor, query);
      return c.json(okPage(page, 'Admin brands retrieved successfully'), 200);
    })
    .openapi(getAdminBrandByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await brandsService.getAdminBrandById(actor, id);
      return c.json(ok(data, 'Brand retrieved successfully'), 200);
    })
    .openapi(createBrandRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await brandsService.createBrand(actor, body);
      return c.json(ok(data, 'Brand created successfully'), 201);
    })
    .openapi(updateBrandRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await brandsService.updateBrand(actor, id, body);
      return c.json(ok(data, 'Brand updated successfully'), 200);
    })
    .openapi(deleteBrandRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await brandsService.deleteBrand(actor, id);
      return c.body(null, 204);
    });
}
