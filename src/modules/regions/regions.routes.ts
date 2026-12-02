import { OpenAPIHono } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  ListCitiesQuerySchema,
  ListDistrictsQuerySchema,
  ListVillagesQuerySchema,
  NamedRegionListQuerySchema,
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

const listProvincesNamedRoute = createRoute({
  method: 'get',
  path: '/provinces',
  tags: ['Regions'],
  summary: 'List All Provinces (Provinsi)',
  description:
    'Returns all 38 Indonesian provinces in a single array (no pagination limit) for select dropdowns. Supports optional `?q=` filtering.',
  request: { query: NamedRegionListQuerySchema },
  responses: {
    200: {
      description: 'All provinces',
      content: { 'application/json': { schema: RegionListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listCitiesRoute = createRoute({
  method: 'get',
  path: '/cities',
  tags: ['Regions'],
  summary: 'List All Cities / Regencies (Kota/Kabupaten)',
  description:
    'Returns all kota/kabupaten inside a province (`?provinceCode=31`) with no pagination limit for select dropdowns.',
  request: { query: ListCitiesQuerySchema },
  responses: {
    200: {
      description: 'All cities/regencies in the province',
      content: { 'application/json': { schema: RegionListEnvelopeSchema } },
    },
    404: {
      description: 'Province not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid provinceCode or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listDistrictsRoute = createRoute({
  method: 'get',
  path: '/districts',
  tags: ['Regions'],
  summary: 'List All Districts (Kecamatan)',
  description:
    'Returns all kecamatan inside a kota/kabupaten (`?cityCode=3171` or `?cityCode=31.71`) with no pagination limit.',
  request: { query: ListDistrictsQuerySchema },
  responses: {
    200: {
      description: 'All districts in the city/regency',
      content: { 'application/json': { schema: RegionListEnvelopeSchema } },
    },
    404: {
      description: 'City/regency not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid cityCode or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listVillagesRoute = createRoute({
  method: 'get',
  path: '/villages',
  tags: ['Regions'],
  summary: 'List All Villages (Kelurahan/Desa)',
  description:
    'Returns all kelurahan/desa inside a kecamatan (`?districtCode=317101` or `?districtCode=31.71.01`) with no pagination limit.',
  request: { query: ListVillagesQuerySchema },
  responses: {
    200: {
      description: 'All villages in the district',
      content: { 'application/json': { schema: RegionListEnvelopeSchema } },
    },
    404: {
      description: 'District not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid districtCode or query parameters',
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
  description:
    'Resolve a region code (dotted e.g. `31.71.01.1001` or undotted e.g. `3171011001`) and its full ancestor chain.',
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
  description:
    'List the direct children of a region (accepts both dotted e.g. `31.71` and undotted e.g. `3171`).',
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
    .openapi(listProvincesNamedRoute, async (c) => {
      const data = await service.listAllProvinces(c.req.valid('query'));
      return c.json(ok([...data], 'Provinces retrieved'), 200);
    })
    .openapi(listCitiesRoute, async (c) => {
      const { provinceCode, ...query } = c.req.valid('query');
      const data = await service.listAllChildren(provinceCode, query);
      return c.json(ok([...data], 'Cities retrieved'), 200);
    })
    .openapi(listDistrictsRoute, async (c) => {
      const { cityCode, ...query } = c.req.valid('query');
      const data = await service.listAllChildren(cityCode, query);
      return c.json(ok([...data], 'Districts retrieved'), 200);
    })
    .openapi(listVillagesRoute, async (c) => {
      const { districtCode, ...query } = c.req.valid('query');
      const data = await service.listAllChildren(districtCode, query);
      return c.json(ok([...data], 'Villages retrieved'), 200);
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
