import { OpenAPIHono } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  RegionCodeParamSchema,
  RegionDetailEnvelopeSchema,
  RegionListEnvelopeSchema,
  RegionListQuerySchema,
  RegionPageEnvelopeSchema,
  RegionSearchQuerySchema,
} from '@/modules/regions/regions.schema.ts';
import type { RegionsService } from '@/modules/regions/regions.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('regions');

const listProvincesRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Regions'],
  summary: 'List Provinces',
  description: 'Cursor-paginated provinces from the official Kepmendagri region codes.',
  request: { query: RegionListQuerySchema },
  responses: {
    200: {
      description: 'Paginated provinces',
      content: { 'application/json': { schema: RegionPageEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const searchRegionsRoute = createRoute({
  method: 'get',
  path: '/search',
  tags: ['Regions'],
  summary: 'Search Regions',
  description: 'Search region names across all four administrative levels.',
  request: { query: RegionSearchQuerySchema },
  responses: {
    200: {
      description: 'Matching regions',
      content: { 'application/json': { schema: RegionListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getRegionRoute = createRoute({
  method: 'get',
  path: '/{code}',
  tags: ['Regions'],
  summary: 'Get Region',
  description: 'Resolve a region code and its full ancestor chain.',
  request: { params: RegionCodeParamSchema },
  responses: {
    200: {
      description: 'Region with ancestors',
      content: { 'application/json': { schema: RegionDetailEnvelopeSchema } },
    },
    404: {
      description: 'Region not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid region code',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listChildrenRoute = createRoute({
  method: 'get',
  path: '/{code}/children',
  tags: ['Regions'],
  summary: 'List Region Children',
  description: 'List the direct children of a region (e.g. regencies of a province).',
  request: {
    params: RegionCodeParamSchema,
    query: RegionListQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated child regions',
      content: { 'application/json': { schema: RegionPageEnvelopeSchema } },
    },
    404: {
      description: 'Region not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid region code or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicRegionsRoutes(service: RegionsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use(
    '*',
    publicCache({ maxAgeSec: 3600, sMaxAgeSec: 86_400, staleWhileRevalidateSec: 86_400 }),
  );

  return router
    .openapi(listProvincesRoute, async (c) => {
      const page = await service.listRegions(c.req.valid('query'), 1);
      return c.json(okPage(page, 'Provinces retrieved'), 200);
    })
    .openapi(searchRegionsRoute, async (c) => {
      const data = await service.searchRegions(c.req.valid('query'));
      return c.json(ok([...data], 'Regions found'), 200);
    })
    .openapi(listChildrenRoute, async (c) => {
      const { code } = c.req.valid('param');
      const page = await service.listRegionChildren(code, c.req.valid('query'));
      return c.json(okPage(page, 'Child regions retrieved'), 200);
    })
    .openapi(getRegionRoute, async (c) => {
      const { code } = c.req.valid('param');
      const data = await service.getRegion(code);
      return c.json(ok(data, 'Region retrieved'), 200);
    });
}
