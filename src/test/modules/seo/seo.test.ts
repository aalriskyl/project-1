import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { CreateArticleBodySchema } from '@/modules/articles/articles.schema.ts';
import { createArticlesService } from '@/modules/articles/articles.service.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  CreateCategoryBodySchema,
  SitemapPageEnvelopeSchema,
} from '@/modules/catalog/catalog.schema.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import { CreateProductBodySchema } from '@/modules/products/products.schema.ts';
import { createProductsService } from '@/modules/products/products.service.ts';
import type { RedirectRepository } from '@/types/redirects.types.ts';
import { normalizeSeoMatchValue, type SeoRepository } from '@/modules/seo/seo.repository.ts';
import {
  type JsonLd,
  type SeoConflictItem,
  type StructuredDataType,
  RedirectEnvelopeSchema,
  SeoConflictsEnvelopeSchema,
  StructuredDataEnvelopeSchema,
} from '@/modules/seo/seo.schema.ts';
import { createSeoService } from '@/modules/seo/seo.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'seo-admin@tsuzumi.test',
  role: 'admin',
};

const SITE_URL = 'https://tsuzumi.test';

function createInMemoryRedirectRepository(): RedirectRepository {
  const rows = new Map<string, { newSlug: string; createdAt: Date }>();
  const key = (entityType: StructuredDataType, slug: string) => `${entityType}:${slug}`;
  return {
    async claimSlug(entityType, slug) {
      rows.delete(key(entityType, slug));
    },
    async recordSlugChange(entityType, oldSlug, newSlug) {
      if (oldSlug === newSlug) return;
      rows.delete(key(entityType, newSlug));
      for (const [storedKey, row] of rows) {
        if (storedKey.startsWith(`${entityType}:`) && row.newSlug === oldSlug) {
          row.newSlug = newSlug;
        }
      }
      rows.set(key(entityType, oldSlug), { newSlug, createdAt: new Date() });
    },
    async findByOldSlug(entityType, oldSlug) {
      const row = rows.get(key(entityType, oldSlug));
      return row === undefined
        ? null
        : {
            entityType,
            oldSlug,
            newSlug: row.newSlug,
            createdAt: row.createdAt.toISOString(),
          };
    },
  };
}

async function setup() {
  const store = createInMemoryDatastore();
  store.seedUser({
    id: adminActor.id,
    email: adminActor.email,
    passwordHash: 'hash',
    displayName: 'SEO Admin',
    role: 'admin',
  });

  const redirectsRepo = createInMemoryRedirectRepository();
  const catalogService = createCatalogService(
    store.catalogRepo,
    undefined,
    undefined,
    redirectsRepo,
  );
  const productsService = createProductsService(
    store.productsRepo,
    store.catalogRepo,
    undefined,
    redirectsRepo,
  );
  const articlesService = createArticlesService(store.articlesRepo, { redirectsRepo });
  const seoService = createSeoService({
    catalogService,
    productsService,
    articlesService,
    siteUrl: SITE_URL,
    siteName: 'Tsuzumi Japan',
    redirectsRepo,
  });
  const testApp = createApp({
    authService: createAuthService(store.authRepo),
    usersService: createUsersService(store.usersRepo),
    catalogService,
    productsService,
    articlesService,
    seoService,
    checkReadiness: () => Promise.resolve(true),
  });

  const category = await catalogService.createCategory(
    adminActor,
    CreateCategoryBodySchema.parse({
      name: 'Genset Silent',
      metaDescription: '**Genset** silent untuk industri.',
    }),
  );
  const product = await productsService.createProduct(
    adminActor,
    CreateProductBodySchema.parse({
      categoryId: category.id,
      name: 'Genset 30 kVA Silent Perkins',
      slug: 'genset-30-kva-silent-perkins',
      brandSlug: 'perkins',
      sku: 'TPG30-SILENT',
      metaDescription: '**Genset** silent untuk industri.',
      priceIdr: 177_500_000,
      stock: 2,
      requiresQuote: false,
      media: [
        { type: 'image', url: 'https://cdn.tsuzumi.test/genset.webp' },
        { type: 'video', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
      ],
    }),
  );
  const article = await articlesService.createArticle(
    adminActor,
    CreateArticleBodySchema.parse({
      title: 'Cara Memilih Genset Silent',
      contentMd: '## Panduan\n\nPilih daya sesuai kebutuhan.',
      excerpt: 'Panduan memilih genset silent untuk industri.',
      isPublished: true,
    }),
  );

  return { seoService, testApp, catalogService, redirectsRepo, category, product, article };
}

function graphNode(graph: readonly JsonLd[], index: number): Record<string, JsonLd> {
  const node = graph[index];
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw new Error(`Expected JSON-LD object at index ${index}`);
  }
  return node;
}

describe('SeoService structured data (unit)', () => {
  test('builds a Product node with an Offer, Brand and 3-level breadcrumb', async () => {
    const { seoService, product } = await setup();
    const data = await seoService.getStructuredData({ type: 'product', slug: product.slug });

    expect(data['@context']).toBe('https://schema.org');
    const productNode = graphNode(data['@graph'], 0);
    expect(productNode['@type']).toBe('Product');
    expect(productNode['@id']).toBe(`${SITE_URL}/products/${product.slug}#product`);
    expect(productNode['name']).toBe(product.name);
    expect(productNode['sku']).toBe('TPG30-SILENT');
    expect(productNode['description']).toBe('Genset silent untuk industri.');
    // Schema.org Product.image must include images only, never YouTube video URLs
    expect(productNode['image']).toEqual(['https://cdn.tsuzumi.test/genset.webp']);

    const offers = productNode['offers'];
    if (offers === null || typeof offers !== 'object' || Array.isArray(offers)) {
      throw new Error('Expected an Offer node');
    }
    expect(offers['price']).toBe(177_500_000);
    expect(offers['priceCurrency']).toBe('IDR');
    expect(offers['availability']).toBe('https://schema.org/InStock');
    expect(productNode['aggregateRating']).toBeUndefined();

    const breadcrumb = graphNode(data['@graph'], 1);
    expect(breadcrumb['@type']).toBe('BreadcrumbList');
    expect(breadcrumb['itemListElement']).toHaveLength(3);
  });

  test('builds CollectionPage and Article graphs with absolute URLs', async () => {
    const { seoService, category, article } = await setup();

    const categoryData = await seoService.getStructuredData({
      type: 'category',
      slug: category.slug,
    });
    const collectionNode = graphNode(categoryData['@graph'], 0);
    expect(collectionNode['@type']).toBe('CollectionPage');
    expect(collectionNode['url']).toBe(`${SITE_URL}/categories/${category.slug}`);
    expect(collectionNode['description']).toBe('Genset silent untuk industri.');

    const articleData = await seoService.getStructuredData({
      type: 'article',
      slug: article.slug,
    });
    const articleNode = graphNode(articleData['@graph'], 0);
    expect(articleNode['@type']).toBe('Article');
    expect(articleNode['headline']).toBe(article.title);
    expect(articleNode['datePublished']).toBe(article.publishedAt ?? article.createdAt);
    expect(articleNode['publisher']).toMatchObject({
      '@type': 'Organization',
      name: 'Tsuzumi Japan',
      url: SITE_URL,
    });
  });
});

describe('SEO structured-data HTTP route', () => {
  test('returns a JSON-LD graph and validates query params', async () => {
    const { testApp, product } = await setup();

    const res = await testApp.request(`/v1/seo/structured-data?type=product&slug=${product.slug}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('public');
    expect(res.headers.get('Cache-Control')).toContain('s-maxage=600');
    const body = StructuredDataEnvelopeSchema.parse(await res.json());
    expect(graphNode(body.data['@graph'], 0)['@type']).toBe('Product');

    const invalidRes = await testApp.request('/v1/seo/structured-data?type=product');
    expect(invalidRes.status).toBe(422);

    const missingRes = await testApp.request(
      '/v1/seo/structured-data?type=article&slug=does-not-exist',
    );
    expect(missingRes.status).toBe(404);
  });

  test('returns 404 for entities marked noIndex', async () => {
    const { testApp, catalogService } = await setup();
    const hidden = await catalogService.createCategory(
      adminActor,
      CreateCategoryBodySchema.parse({ name: 'Hidden SEO Category', noIndex: true }),
    );

    expect(
      (await testApp.request(`/v1/seo/structured-data?type=category&slug=${hidden.slug}`)).status,
    ).toBe(404);
  });
});

describe('SEO HTTP cache headers', () => {
  test('aligns sitemap and structured-data with the 600s Redis TTL', async () => {
    const { testApp, product } = await setup();

    const sitemap = await testApp.request('/v1/seo/sitemap');
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get('Cache-Control')).toContain('s-maxage=600');
    expect(sitemap.headers.get('Cache-Control')).toContain('stale-while-revalidate=600');

    const structured = await testApp.request(
      `/v1/seo/structured-data?type=product&slug=${product.slug}`,
    );
    expect(structured.status).toBe(200);
    expect(structured.headers.get('Cache-Control')).toContain('s-maxage=600');
  });
});

describe('SEO paginated sitemap HTTP route', () => {
  test('pages indexable slugs by cursor and validates the type', async () => {
    const { testApp, catalogService } = await setup();
    await catalogService.createCategory(
      adminActor,
      CreateCategoryBodySchema.parse({ name: 'Audit Extra Category' }),
    );

    const first = await testApp.request('/v1/seo/sitemap/page?type=category&limit=1');
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toContain('s-maxage=600');
    const firstBody = SitemapPageEnvelopeSchema.parse(await first.json());
    expect(firstBody.data.entries).toHaveLength(1);
    expect(firstBody.data.nextCursor).toBe(firstBody.data.entries[0]?.slug ?? null);

    const cursor = firstBody.data.nextCursor;
    expect(cursor).not.toBeNull();
    const second = await testApp.request(
      `/v1/seo/sitemap/page?type=category&limit=1&cursor=${encodeURIComponent(cursor ?? '')}`,
    );
    expect(second.status).toBe(200);
    const secondBody = SitemapPageEnvelopeSchema.parse(await second.json());
    expect(secondBody.data.entries).toHaveLength(1);
    expect(secondBody.data.entries[0]?.slug).not.toBe(firstBody.data.entries[0]?.slug);
    expect(secondBody.data.nextCursor).toBeNull();

    expect((await testApp.request('/v1/seo/sitemap/page?type=invalid')).status).toBe(422);
  });
});

describe('Permanent slug redirects', () => {
  test('records renames, collapses chains, and exposes a 301 target via the API', async () => {
    const { testApp, catalogService, redirectsRepo, category } = await setup();
    const originalSlug = category.slug;

    await catalogService.updateCategory(adminActor, category.id, {
      slug: 'genset-silent-industrial',
    });
    expect((await redirectsRepo.findByOldSlug('category', originalSlug))?.newSlug).toBe(
      'genset-silent-industrial',
    );

    await catalogService.updateCategory(adminActor, category.id, {
      slug: 'genset-silent-industrial-2026',
    });
    expect((await redirectsRepo.findByOldSlug('category', originalSlug))?.newSlug).toBe(
      'genset-silent-industrial-2026',
    );

    const res = await testApp.request(`/v1/seo/redirect?type=category&slug=${originalSlug}`);
    expect(res.status).toBe(200);
    // No tag invalidation for redirects, so the shared cache window stays short.
    expect(res.headers.get('Cache-Control')).toContain('s-maxage=60');
    const body = RedirectEnvelopeSchema.parse(await res.json());
    expect(body.data).toEqual({
      entityType: 'category',
      oldSlug: originalSlug,
      newSlug: 'genset-silent-industrial-2026',
      permanent: true,
    });

    const missingRes = await testApp.request('/v1/seo/redirect?type=product&slug=never-existed');
    expect(missingRes.status).toBe(404);
  });

  test('clears a redirect when a new entity claims the old slug', async () => {
    const { catalogService, redirectsRepo, category } = await setup();
    const originalSlug = category.slug;
    await catalogService.updateCategory(adminActor, category.id, { slug: 'renamed-category' });

    await catalogService.createCategory(
      adminActor,
      CreateCategoryBodySchema.parse({ name: 'Genset Silent', slug: originalSlug }),
    );

    expect(await redirectsRepo.findByOldSlug('category', originalSlug)).toBeNull();
  });
});

describe('Admin SEO conflict checker (/v1/admin/seo/conflicts)', () => {
  test('enforces admin RBAC (401/403), validates query params (422), and detects cross-entity conflicts with self-exclusion', async () => {
    const store = createInMemoryDatastore();
    const redirectsRepo = createInMemoryRedirectRepository();
    const catalogService = createCatalogService(
      store.catalogRepo,
      undefined,
      undefined,
      redirectsRepo,
    );
    const productsService = createProductsService(
      store.productsRepo,
      store.catalogRepo,
      undefined,
      redirectsRepo,
      undefined,
      store.brandsRepo,
    );
    const articlesService = createArticlesService(store.articlesRepo, { redirectsRepo });

    const seeded: Array<{
      readonly entityType: StructuredDataType;
      readonly id: string;
      readonly name: string;
      readonly slug: string;
      readonly focusKeyword: string | null;
      readonly metaTitle: string | null;
    }> = [
      {
        entityType: 'product',
        id: '01936c8e-7f2a-7000-8000-000000000101',
        name: 'Genset 30 kVA Silent Perkins',
        slug: 'genset-30-kva-silent-perkins',
        focusKeyword: 'Genset  30 kVA Silent',
        metaTitle: 'Genset 30 kVA Silent | Tsuzumi Japan',
      },
      {
        entityType: 'article',
        id: '01936c8e-7f2a-7000-8000-000000000202',
        name: 'Panduan Memilih Genset 30 kVA',
        slug: 'panduan-memilih-genset-30-kva',
        focusKeyword: 'genset 30 kva silent',
        metaTitle: 'Panduan Memilih Genset 30 kVA',
      },
    ];

    const seoRepo: SeoRepository = {
      async findConflicts(params) {
        const fk =
          params.focusKeyword !== undefined
            ? normalizeSeoMatchValue(params.focusKeyword)
            : undefined;
        const mt =
          params.metaTitle !== undefined ? normalizeSeoMatchValue(params.metaTitle) : undefined;
        const hits: SeoConflictItem[] = [];
        for (const row of seeded) {
          if (params.excludeType === row.entityType && params.excludeId === row.id) continue;
          if (
            fk !== undefined &&
            row.focusKeyword !== null &&
            normalizeSeoMatchValue(row.focusKeyword) === fk
          ) {
            hits.push({
              field: 'focusKeyword',
              entityType: row.entityType,
              id: row.id,
              name: row.name,
              slug: row.slug,
            });
          }
          if (
            mt !== undefined &&
            row.metaTitle !== null &&
            normalizeSeoMatchValue(row.metaTitle) === mt
          ) {
            hits.push({
              field: 'metaTitle',
              entityType: row.entityType,
              id: row.id,
              name: row.name,
              slug: row.slug,
            });
          }
        }
        return hits;
      },
    };

    const seoService = createSeoService({
      catalogService,
      productsService,
      articlesService,
      siteUrl: SITE_URL,
      siteName: 'Tsuzumi Japan',
      redirectsRepo,
      seoRepo,
    });
    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      catalogService,
      productsService,
      articlesService,
      seoService,
      redirectsRepo,
      authMiddleware: async (c, next) => {
        const header = c.req.header('Authorization');
        if (header === 'Bearer admin-tok') {
          c.set('user', adminActor);
          await next();
          return;
        }
        if (header === 'Bearer user-tok') {
          c.set('user', {
            id: '01936c8e-7f2a-7000-8000-000000000999',
            email: 'u@t.id',
            role: 'user',
          });
          await next();
          return;
        }
        return c.json(
          { success: false, message: 'Unauthorized', error: { code: 'UNAUTHORIZED' } },
          401,
        );
      },
    });

    // 401 unauthenticated & 403 non-admin
    expect((await testApp.request('/v1/admin/seo/conflicts?focusKeyword=genset')).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/admin/seo/conflicts?focusKeyword=genset', {
          headers: { Authorization: 'Bearer user-tok' },
        })
      ).status,
    ).toBe(403);

    // 422 when neither focusKeyword nor metaTitle is given, or excludeId without excludeType
    expect(
      (
        await testApp.request('/v1/admin/seo/conflicts', {
          headers: { Authorization: 'Bearer admin-tok' },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await testApp.request(
          '/v1/admin/seo/conflicts?focusKeyword=genset&excludeId=01936c8e-7f2a-7000-8000-000000000101',
          { headers: { Authorization: 'Bearer admin-tok' } },
        )
      ).status,
    ).toBe(422);

    // Detects case/whitespace-insensitive conflicts across products and articles
    const conflictRes = await testApp.request(
      '/v1/admin/seo/conflicts?focusKeyword=genset%2030%20kva%20silent',
      { headers: { Authorization: 'Bearer admin-tok' } },
    );
    expect(conflictRes.status).toBe(200);
    const conflictBody = SeoConflictsEnvelopeSchema.parse(await conflictRes.json());
    expect(conflictBody.data.hasConflicts).toBe(true);
    expect(conflictBody.data.conflicts).toHaveLength(2);

    // Self-exclusion omits the edited entity while still flagging other entities
    const excludedRes = await testApp.request(
      '/v1/admin/seo/conflicts?focusKeyword=genset%2030%20kva%20silent&excludeType=product&excludeId=01936c8e-7f2a-7000-8000-000000000101',
      { headers: { Authorization: 'Bearer admin-tok' } },
    );
    expect(excludedRes.status).toBe(200);
    const excludedBody = SeoConflictsEnvelopeSchema.parse(await excludedRes.json());
    expect(excludedBody.data.hasConflicts).toBe(true);
    expect(excludedBody.data.conflicts).toHaveLength(1);
    expect(excludedBody.data.conflicts[0]?.entityType).toBe('article');

    // Clean keyword returns hasConflicts: false
    const cleanRes = await testApp.request(
      '/v1/admin/seo/conflicts?focusKeyword=unique-keyword-2026',
      { headers: { Authorization: 'Bearer admin-tok' } },
    );
    expect(cleanRes.status).toBe(200);
    const cleanBody = SeoConflictsEnvelopeSchema.parse(await cleanRes.json());
    expect(cleanBody.data).toEqual({ hasConflicts: false, conflicts: [] });
  });

  test('serves homepage Organization + WebSite SearchAction JSON-LD and enriches Product/Article graphs', async () => {
    const store = createInMemoryDatastore();
    const redirectsRepo = createInMemoryRedirectRepository();
    const catalogService = createCatalogService(
      store.catalogRepo,
      undefined,
      undefined,
      redirectsRepo,
    );
    const productsService = createProductsService(
      store.productsRepo,
      store.catalogRepo,
      undefined,
      redirectsRepo,
      undefined,
      store.brandsRepo,
    );
    const articlesService = createArticlesService(store.articlesRepo, { redirectsRepo });
    const seoService = createSeoService({
      catalogService,
      productsService,
      articlesService,
      siteUrl: SITE_URL,
      siteName: 'Tsuzumi Japan',
      redirectsRepo,
    });
    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      catalogService,
      productsService,
      articlesService,
      seoService,
      redirectsRepo,
    });
    const category = await catalogService.createCategory(
      adminActor,
      CreateCategoryBodySchema.parse({ name: 'Genset Silent', slug: 'genset-silent-rich' }),
    );

    // 1. Homepage /v1/seo/site
    const siteRes = await testApp.request('/v1/seo/site');
    expect(siteRes.status).toBe(200);
    expect(siteRes.headers.get('Cache-Control')).toContain('s-maxage=600');
    const siteBody = StructuredDataEnvelopeSchema.parse(await siteRes.json());
    const siteNodes = siteBody.data['@graph'] as Array<Record<string, unknown>>;
    expect(siteNodes.some((n) => n['@type'] === 'Organization')).toBe(true);
    const websiteNode = siteNodes.find((n) => n['@type'] === 'WebSite');
    expect(websiteNode?.['inLanguage']).toBe('id-ID');
    expect(websiteNode?.['potentialAction']).toMatchObject({ '@type': 'SearchAction' });

    // 2. Product with descriptionMd fallback, specs, weight, Offer condition/seller, and YouTube video
    const richProduct = await productsService.createProduct(
      adminActor,
      CreateProductBodySchema.parse({
        categoryId: category.id,
        name: 'Genset 60 kVA Video',
        sku: 'TPG60-VID',
        priceIdr: 250_000_000,
        stock: 3,
        weightKg: 1150,
        descriptionMd: '**Heavy-duty** silent diesel genset for industrial sites.',
        customSpecs: [{ label: 'Alternator', value: 'Stamford', unit: 'Brushless' }],
        media: [
          {
            type: 'video',
            url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            altText: 'Demo Genset 60 kVA',
          },
        ],
      }),
    );
    const prodGraph = await seoService.getStructuredData({
      type: 'product',
      slug: richProduct.slug,
    });
    const prodNodes = prodGraph['@graph'] as Array<Record<string, unknown>>;
    const productNode = prodNodes.find((n) => n['@type'] === 'Product');
    expect(productNode?.['description']).toContain('Heavy-duty silent diesel genset');
    expect(productNode?.['weight']).toEqual({
      '@type': 'QuantitativeValue',
      value: 1150,
      unitCode: 'KGM',
    });
    expect(productNode?.['additionalProperty']).toEqual([
      { '@type': 'PropertyValue', name: 'Alternator', value: 'Stamford', unitText: 'Brushless' },
    ]);
    expect(productNode?.['offers']).toMatchObject({
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: 'Tsuzumi Japan' },
    });
    const videoNode = prodNodes.find((n) => n['@type'] === 'VideoObject');
    expect(videoNode?.['embedUrl']).toBe('https://www.youtube.com/embed/dQw4w9WgXcQ');

    // 3. Article with inLanguage and keywords
    const art = await articlesService.createArticle(
      adminActor,
      CreateArticleBodySchema.parse({
        title: 'Cara Merawat Genset Diesel',
        contentMd: 'Panduan perawatan berkala genset diesel industri.',
        focusKeyword: 'perawatan genset diesel',
        tags: ['genset', 'maintenance'],
        isPublished: true,
      }),
    );
    const artGraph = await seoService.getStructuredData({ type: 'article', slug: art.slug });
    const artNodes = artGraph['@graph'] as Array<Record<string, unknown>>;
    const articleNode = artNodes.find((n) => n['@type'] === 'Article');
    expect(articleNode?.['inLanguage']).toBe('id-ID');
    expect(articleNode?.['keywords']).toEqual(['perawatan genset diesel', 'genset', 'maintenance']);
  });
});
