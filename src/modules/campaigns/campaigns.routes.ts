import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  CampaignCursorPageSchema,
  CampaignEnvelopeSchema,
  CampaignIdParamSchema,
  CampaignListEnvelopeSchema,
  CreateCampaignBodySchema,
  ListAdminCampaignsQuerySchema,
  ListPublicCampaignsQuerySchema,
  UpdateCampaignBodySchema,
} from '@/modules/campaigns/campaigns.schema.ts';
import type { CampaignsService } from '@/modules/campaigns/campaigns.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('campaigns');

const listPublicCampaignsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Campaigns'],
  summary: 'List Active Campaigns',
  description:
    'List active storefront campaigns ordered by `sortOrder` ascending (then newest first).',
  request: {
    query: ListPublicCampaignsQuerySchema,
  },
  responses: {
    200: {
      description: 'Active campaigns',
      content: { 'application/json': { schema: CampaignListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getPublicCampaignByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Campaigns'],
  summary: 'Get Active Campaign by ID',
  description: 'Fetch a single active campaign by UUID.',
  request: {
    params: CampaignIdParamSchema,
  },
  responses: {
    200: {
      description: 'Active campaign detail',
      content: { 'application/json': { schema: CampaignEnvelopeSchema } },
    },
    404: {
      description: 'Campaign not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminCampaignsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Campaigns'],
  summary: 'Admin: List Campaigns',
  description:
    'List all campaigns (active and inactive) with cursor or numbered `?page=` pagination, `?status=active|inactive`, and `?q=` name search.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminCampaignsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin campaigns list',
      content: { 'application/json': { schema: CampaignCursorPageSchema } },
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

const getAdminCampaignByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Campaigns'],
  summary: 'Admin: Get Campaign by ID',
  description: 'Fetch any campaign record (active or inactive) by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: CampaignIdParamSchema,
  },
  responses: {
    200: {
      description: 'Campaign detail',
      content: { 'application/json': { schema: CampaignEnvelopeSchema } },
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
      description: 'Campaign not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createCampaignRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Campaigns'],
  summary: 'Admin: Create Campaign',
  description:
    'Create a campaign with a verified image uploaded via `POST /v1/admin/media/upload-url` (`folder: "campaigns"`).',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateCampaignBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Campaign created',
      content: { 'application/json': { schema: CampaignEnvelopeSchema } },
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

const updateCampaignRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Campaigns'],
  summary: 'Admin: Update Campaign',
  description: 'Update campaign name, image URL, sort order, or active status.',
  security: [{ BearerAuth: [] }],
  request: {
    params: CampaignIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateCampaignBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Campaign updated',
      content: { 'application/json': { schema: CampaignEnvelopeSchema } },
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
      description: 'Campaign not found',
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

const deleteCampaignRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Campaigns'],
  summary: 'Admin: Delete Campaign',
  description: 'Soft-delete a campaign (marks inactive and hides from public endpoints).',
  security: [{ BearerAuth: [] }],
  request: {
    params: CampaignIdParamSchema,
  },
  responses: {
    204: {
      description: 'Campaign soft-deleted',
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
      description: 'Campaign not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicCampaignsRoutes(campaignsService: CampaignsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', publicCache({ maxAgeSec: 300, sMaxAgeSec: 3600, staleWhileRevalidateSec: 3600 }));

  return router
    .openapi(listPublicCampaignsRoute, async (c) => {
      const data = await campaignsService.listPublicCampaigns(c.req.valid('query'));
      return c.json(ok(data, 'Campaigns fetched successfully'), 200);
    })
    .openapi(getPublicCampaignByIdRoute, async (c) => {
      const data = await campaignsService.getPublicCampaignById(c.req.valid('param').id);
      return c.json(ok(data, 'Campaign fetched successfully'), 200);
    });
}

export function createAdminCampaignsRoutes(
  campaignsService: CampaignsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware, requireAdmin);

  return router
    .openapi(listAdminCampaignsRoute, async (c) => {
      const page = await campaignsService.listAdminCampaigns(
        getRequiredUser(c),
        c.req.valid('query'),
      );
      return c.json(okPage(page, 'Campaigns fetched successfully'), 200);
    })
    .openapi(getAdminCampaignByIdRoute, async (c) => {
      const data = await campaignsService.getAdminCampaignById(
        getRequiredUser(c),
        c.req.valid('param').id,
      );
      return c.json(ok(data, 'Campaign fetched successfully'), 200);
    })
    .openapi(createCampaignRoute, async (c) => {
      const data = await campaignsService.createCampaign(getRequiredUser(c), c.req.valid('json'));
      return c.json(ok(data, 'Campaign created successfully'), 201);
    })
    .openapi(updateCampaignRoute, async (c) => {
      const data = await campaignsService.updateCampaign(
        getRequiredUser(c),
        c.req.valid('param').id,
        c.req.valid('json'),
      );
      return c.json(ok(data, 'Campaign updated successfully'), 200);
    })
    .openapi(deleteCampaignRoute, async (c) => {
      await campaignsService.deleteCampaign(getRequiredUser(c), c.req.valid('param').id);
      return c.body(null, 204);
    });
}
