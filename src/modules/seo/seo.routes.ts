import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';

const createRoute = createNamedRoute('seo');
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok } from '@/lib/api/response.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  SitemapPageEnvelopeSchema,
  SitemapPageQuerySchema,
  SitemapResponseSchema,
} from '@/modules/catalog/catalog.schema.ts';
import type { CatalogService } from '@/modules/catalog/catalog.service.ts';
import {
  RedirectEnvelopeSchema,
  SeoConflictsEnvelopeSchema,
  SeoConflictsQuerySchema,
  StructuredDataEnvelopeSchema,
  StructuredDataQuerySchema,
} from '@/modules/seo/seo.schema.ts';
import type { SeoService } from '@/modules/seo/seo.service.ts';
import type { AppEnv } from '@/types/app.ts';

// Shared-cache windows are attached per route so the /sitemap prefix middleware
// cannot also match /sitemap/page and apply a second Cache-Control policy.
const indexableCache = publicCache({
  maxAgeSec: 300,
  sMaxAgeSec: 600,
  staleWhileRevalidateSec: 600,
});
const redirectCache = publicCache({ maxAgeSec: 60, sMaxAgeSec: 60 });

const getSitemapRoute = createRoute({
  method: 'get',
  path: '/sitemap',
  middleware: [indexableCache] as const,
  tags: ['SEO'],
  summary: 'Get SEO Sitemap Feed',
  description:
    'Return indexable (`noIndex = false`) slugs and `updatedAt` timestamps for Next.js `app/sitemap.ts`.',
  responses: {
    200: {
      description: 'Sitemap entries across categories, products, and articles',
      content: { 'application/json': { schema: SitemapResponseSchema } },
    },
  },
});

const getSitemapPageRoute = createRoute({
  method: 'get',
  path: '/sitemap/page',
  middleware: [indexableCache] as const,
  tags: ['SEO'],
  summary: 'Get Paginated SEO Sitemap Entries',
  description:
    'Cursor-paged indexable slugs for one entity type, for sitemap files that exceed the 50,000-entry cap of /sitemap. Cursor is the last slug, ascending.',
  request: {
    query: SitemapPageQuerySchema,
  },
  responses: {
    200: {
      description: 'One page of sitemap entries plus a next cursor',
      content: { 'application/json': { schema: SitemapPageEnvelopeSchema } },
    },
    422: {
      description: 'Invalid type, limit, or cursor',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getStructuredDataRoute = createRoute({
  method: 'get',
  path: '/structured-data',
  middleware: [indexableCache] as const,
  tags: ['SEO'],
  summary: 'Get JSON-LD Structured Data',
  description:
    'Build a schema.org `@graph` (Product, CollectionPage, Article, BreadcrumbList) for an entity slug. The frontend injects the returned object into a `<script type="application/ld+json">` tag during server rendering.',
  request: {
    query: StructuredDataQuerySchema,
  },
  responses: {
    200: {
      description: 'JSON-LD graph ready to be serialized into the page head',
      content: { 'application/json': { schema: StructuredDataEnvelopeSchema } },
    },
    404: {
      description: 'No published entity exists for the given type and slug',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid type or slug query parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getSiteStructuredDataRoute = createRoute({
  method: 'get',
  path: '/site',
  middleware: [indexableCache] as const,
  tags: ['SEO'],
  summary: 'Get Site-Level Organization & WebSite JSON-LD',
  description:
    'Build the homepage schema.org `@graph` containing `Organization` and `WebSite` with a `SearchAction` for Google Sitelinks Search Box.',
  responses: {
    200: {
      description: 'Homepage Organization + WebSite JSON-LD graph',
      content: { 'application/json': { schema: StructuredDataEnvelopeSchema } },
    },
  },
});

const getRedirectRoute = createRoute({
  method: 'get',
  path: '/redirect',
  middleware: [redirectCache] as const,
  tags: ['SEO'],
  summary: 'Resolve a Permanent Slug Redirect',
  description:
    'Resolve an old category/product/article slug to its current slug after a rename, so the frontend can issue a 301 instead of serving a 404.',
  request: {
    query: StructuredDataQuerySchema,
  },
  responses: {
    200: {
      description: 'Permanent redirect target for the old slug',
      content: { 'application/json': { schema: RedirectEnvelopeSchema } },
    },
    404: {
      description: 'No permanent redirect is registered for this slug',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid type or slug query parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createSeoRoutes(catalogService: CatalogService, seoService: SeoService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  return router
    .openapi(getSitemapRoute, async (c) => {
      const data = await catalogService.getSitemap();
      return c.json(ok(data, 'Sitemap feed retrieved successfully'), 200);
    })
    .openapi(getSitemapPageRoute, async (c) => {
      const data = await catalogService.getSitemapPage(c.req.valid('query'));
      return c.json(ok(data, 'Sitemap page retrieved successfully'), 200);
    })
    .openapi(getStructuredDataRoute, async (c) => {
      const data = await seoService.getStructuredData(c.req.valid('query'));
      return c.json(ok(data, 'Structured data generated successfully'), 200);
    })
    .openapi(getSiteStructuredDataRoute, (c) => {
      const data = seoService.getSiteStructuredData();
      return c.json(ok(data, 'Site structured data generated successfully'), 200);
    })
    .openapi(getRedirectRoute, async (c) => {
      const data = await seoService.getRedirect(c.req.valid('query'));
      return c.json(ok(data, 'Permanent redirect resolved'), 200);
    });
}

const checkSeoConflictsRoute = createRoute({
  method: 'get',
  path: '/conflicts',
  tags: ['Admin - SEO'],
  summary: 'Check SEO Focus Keyword & Meta Title Conflicts (Admin)',
  description:
    'Check whether a focusKeyword or metaTitle is already used by an active, indexable product, category, or published article so the CMS can warn editors about keyword cannibalization.',
  security: [{ BearerAuth: [] }],
  request: {
    query: SeoConflictsQuerySchema,
  },
  responses: {
    200: {
      description: 'SEO conflict check result',
      content: { 'application/json': { schema: SeoConflictsEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAdminSeoRoutes(
  seoService: SeoService,
  authGuard: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authGuard);
  router.use('*', requireAdmin);

  return router.openapi(checkSeoConflictsRoute, async (c) => {
    const actor = getRequiredUser(c);
    const data = await seoService.checkConflicts(actor, c.req.valid('query'));
    return c.json(ok(data, 'SEO conflict check completed'), 200);
  });
}
