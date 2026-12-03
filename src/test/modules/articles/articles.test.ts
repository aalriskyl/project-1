import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import {
  ArticleCursorPageSchema,
  ArticleDetailEnvelopeSchema,
} from '@/modules/articles/articles.schema.ts';
import { createArticlesService } from '@/modules/articles/articles.service.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { SitemapResponseSchema } from '@/modules/catalog/catalog.schema.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'seo-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000902',
  email: 'customer@tsuzumi.test',
  role: 'user',
};

describe('Articles HTTP routes (/v1/articles, /v1/admin/articles)', () => {
  async function setupApp() {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'SEO Admin',
      role: 'admin',
    });
    store.seedUser({
      id: userActor.id,
      email: userActor.email,
      passwordHash: 'hash',
      displayName: 'Customer',
      role: 'user',
    });
    const adminToken = (await signAccessToken(adminActor)).token;
    const userToken = (await signAccessToken(userActor)).token;
    const revalidated: string[][] = [];

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      catalogService: createCatalogService(store.catalogRepo),
      articlesService: createArticlesService(store.articlesRepo, {
        revalidator: {
          async notify(tags) {
            revalidated.push([...tags]);
          },
        },
      }),
      checkReadiness: () => Promise.resolve(true),
    });

    return { testApp, adminToken, userToken, revalidated, store };
  }

  test('manages draft -> publish lifecycle, tag filtering, cursor pagination, related articles, and sitemap inclusion', async () => {
    const { testApp, adminToken, userToken, revalidated } = await setupApp();

    // Non-admin cannot create articles
    const forbiddenRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Unauthorized Post',
        contentMd: 'Body',
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // 1. Create a draft article
    const draftRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Mesin Potong Aspal: Fungsi dan Spesifikasi',
        excerpt: 'Panduan memilih concrete cutter untuk proyek jalan.',
        contentMd: '## Fungsi Mesin Potong Aspal\n\nDigunakan pada konstruksi jalan...',
        metaTitle: 'Mesin Potong Aspal Terbaik | Tsuzumi Japan',
        focusKeyword: 'mesin potong aspal',
        canonicalUrl: 'https://tsuzumijapan.com/articles/mesin-potong-aspal-fungsi-dan-spesifikasi',
        ogImageUrl: 'https://placehold.co/1200x630.webp',
        tags: ['Konstruksi', 'Cutting', 'konstruksi'],
        relatedProductIds: ['01936c8e-7f2a-7000-8000-000000000555'],
        isPublished: false,
      }),
    });
    expect(draftRes.status).toBe(201);
    const draft = ArticleDetailEnvelopeSchema.parse(await draftRes.json());
    expect(draft.data.slug).toBe('mesin-potong-aspal-fungsi-dan-spesifikasi');
    expect(draft.data.tags).toEqual(['konstruksi', 'cutting']);
    expect(draft.data.publishedAt).toBeNull();
    expect(draft.data.author).toEqual({ id: adminActor.id, name: 'SEO Admin' });

    // Draft must NOT be visible publicly or in sitemap
    const publicDraftRes = await testApp.request(`/v1/articles/${draft.data.slug}`);
    expect(publicDraftRes.status).toBe(404);

    // Admin can still read the draft by ID
    const adminReadDraft = await testApp.request(`/v1/admin/articles/${draft.data.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminReadDraft.status).toBe(200);

    // 2. Publish the draft + create a second published article sharing 'konstruksi' tag
    const publishRes = await testApp.request(`/v1/admin/articles/${draft.data.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ isPublished: true }),
    });
    expect(publishRes.status).toBe(200);
    const published = ArticleDetailEnvelopeSchema.parse(await publishRes.json());
    expect(published.data.publishedAt).not.toBeNull();
    expect(revalidated.some((tags) => tags.includes('articles'))).toBe(true);

    const secondRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Cara Merawat Genset Silent 30 kVA',
        contentMd: '## Jadwal Ganti Oli\n\nSetiap 250 jam kerja...',
        tags: ['genset', 'konstruksi'],
        isPublished: true,
      }),
    });
    expect(secondRes.status).toBe(201);

    // Duplicate slug returns 409
    const dupSlugRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Duplicate Title',
        slug: draft.data.slug,
        contentMd: 'Content',
      }),
    });
    expect(dupSlugRes.status).toBe(409);

    // 3. Public tag filter, fuzzy text search ('aspall'), and cursor pagination
    const gensetTagRes = await testApp.request('/v1/articles?tag=genset');
    expect(gensetTagRes.status).toBe(200);
    const gensetPage = ArticleCursorPageSchema.parse(await gensetTagRes.json());
    expect(gensetPage.data).toHaveLength(1);
    expect(gensetPage.data[0]?.slug).toBe('cara-merawat-genset-silent-30-kva');

    const fuzzyArticleRes = await testApp.request('/v1/articles?q=aspall');
    expect(fuzzyArticleRes.status).toBe(200);
    const fuzzyArticlePage = ArticleCursorPageSchema.parse(await fuzzyArticleRes.json());
    expect(fuzzyArticlePage.data).toHaveLength(1);
    expect(fuzzyArticlePage.data[0]?.slug).toBe('mesin-potong-aspal-fungsi-dan-spesifikasi');

    // Public ?productId= filters published articles linked to that product
    const linkedProductId = draft.data.relatedProductIds[0] ?? '';
    const byProductRes = await testApp.request(`/v1/articles?productId=${linkedProductId}`);
    expect(byProductRes.status).toBe(200);
    const byProductPage = ArticleCursorPageSchema.parse(await byProductRes.json());
    expect(byProductPage.data).toHaveLength(1);
    expect(byProductPage.data[0]?.id).toBe(draft.data.id);

    // Admin ?isPublished=false returns only drafts, ?isPublished=true returns published
    const adminDraftOnly = ArticleCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/articles?isPublished=false', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(adminDraftOnly.data).toHaveLength(0);

    const adminPubByProduct = ArticleCursorPageSchema.parse(
      await (
        await testApp.request(`/v1/admin/articles?isPublished=true&productId=${linkedProductId}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(adminPubByProduct.data).toHaveLength(1);
    expect(adminPubByProduct.data[0]?.id).toBe(draft.data.id);

    expect(
      (
        await testApp.request('/v1/admin/articles?createdFrom=2030-05-01&createdTo=2030-01-01', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(422);

    const futureArticles = ArticleCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/articles?createdFrom=2099-01-01', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(futureArticles.data).toHaveLength(0);

    const page1Res = await testApp.request('/v1/articles?limit=1');
    const page1 = ArticleCursorPageSchema.parse(await page1Res.json());
    expect(page1.data).toHaveLength(1);
    expect(page1.meta.hasMore).toBe(true);

    const page2Res = await testApp.request(
      `/v1/articles?limit=1&cursor=${encodeURIComponent(page1.meta.nextCursor ?? '')}`,
    );
    const page2 = ArticleCursorPageSchema.parse(await page2Res.json());
    expect(page2.data).toHaveLength(1);
    expect(page2.meta.hasMore).toBe(false);

    // Numbered page offset pagination on public /v1/articles
    const offsetPage1 = ArticleCursorPageSchema.parse(
      await (await testApp.request('/v1/articles?limit=1&page=1')).json(),
    );
    expect(offsetPage1.meta.mode).toBe('offset');
    expect(offsetPage1.meta.page).toBe(1);
    expect(offsetPage1.meta.total).toBe(2);
    expect(offsetPage1.meta.totalPages).toBe(2);
    expect(offsetPage1.meta.hasMore).toBe(true);
    expect(offsetPage1.meta.nextCursor).toBeNull();

    const offsetPage2 = ArticleCursorPageSchema.parse(
      await (await testApp.request('/v1/articles?limit=1&page=2')).json(),
    );
    expect(offsetPage2.meta.mode).toBe('offset');
    expect(offsetPage2.meta.hasMore).toBe(false);
    expect(offsetPage2.data[0]?.id).not.toBe(offsetPage1.data[0]?.id);

    expect(
      (
        await testApp.request(
          `/v1/articles?limit=1&page=1&cursor=${encodeURIComponent(page1.meta.nextCursor ?? '')}`,
        )
      ).status,
    ).toBe(422);
    expect((await testApp.request('/v1/articles?page=201')).status).toBe(422);

    // 4. Public detail with ?includeRelated=true
    const detailRes = await testApp.request(`/v1/articles/${draft.data.slug}?includeRelated=true`);
    expect(detailRes.status).toBe(200);
    const detail = ArticleDetailEnvelopeSchema.parse(await detailRes.json());
    expect(detail.data.relatedProductIds).toHaveLength(1);
    expect(detail.data.relatedArticles).toHaveLength(1);
    expect(detail.data.relatedArticles?.[0]?.slug).toBe('cara-merawat-genset-silent-30-kva');

    // 5. Published article with noIndex=true is excluded from /v1/seo/sitemap; insecure http:// canonicalUrl is rejected
    const badCanonicalRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Bad Canonical Post',
        contentMd: 'Body',
        canonicalUrl: 'http://insecure.example.com/post',
      }),
    });
    expect(badCanonicalRes.status).toBe(422);

    const noIndexRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Hidden Promo Page',
        contentMd: 'NoIndex body',
        noIndex: true,
        isPublished: true,
      }),
    });
    expect(noIndexRes.status).toBe(201);

    const sitemapRes = await testApp.request('/v1/seo/sitemap');
    const sitemap = SitemapResponseSchema.parse(await sitemapRes.json());
    expect(sitemap.data.articles).toHaveLength(2);
    expect(sitemap.data.articles.some((a) => a.slug === 'hidden-promo-page')).toBe(false);

    // 6. Soft-delete marks article inactive (hidden from public, filterable in admin, restorable via PATCH)
    const delRes = await testApp.request(`/v1/admin/articles/${draft.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(204);

    const afterDelRes = await testApp.request(`/v1/articles/${draft.data.slug}`);
    expect(afterDelRes.status).toBe(404);

    const inactiveArticles = ArticleCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/articles?status=inactive', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(inactiveArticles.data).toHaveLength(1);
    expect(inactiveArticles.data[0]?.id).toBe(draft.data.id);
    expect(inactiveArticles.data[0]?.status).toBe('inactive');
    expect(inactiveArticles.data[0]?.deletedAt).not.toBeNull();

    const restoreArticleRes = await testApp.request(`/v1/admin/articles/${draft.data.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(restoreArticleRes.status).toBe(200);
    const restoredArticle = ArticleDetailEnvelopeSchema.parse(await restoreArticleRes.json()).data;
    expect(restoredArticle.status).toBe('active');
    expect(restoredArticle.deletedAt).toBeNull();
    expect((await testApp.request(`/v1/articles/${draft.data.slug}`)).status).toBe(200);
  });

  test('supports attaching multiple products, hydrating them in article list responses, and filtering with ?productIds=', async () => {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'SEO Admin',
      role: 'admin',
    });
    const adminToken = (await signAccessToken(adminActor)).token;

    const prodA = {
      id: '01936c8e-7f2a-7000-8000-000000000601',
      name: 'Tsuzumi Silent Genset 30 kVA',
      slug: 'tsuzumi-silent-genset-30-kva',
      category: { id: '01936c8e-7f2a-7000-8000-000000000701', name: 'Genset', slug: 'genset' },
      priceIdr: 85_000_000,
      requiresQuote: false,
      primaryImageUrl: null,
      stock: 4,
    };
    const prodB = {
      id: '01936c8e-7f2a-7000-8000-000000000602',
      name: 'Tsuzumi Concrete Cutter 16 Inch',
      slug: 'tsuzumi-concrete-cutter-16-inch',
      category: {
        id: '01936c8e-7f2a-7000-8000-000000000702',
        name: 'Konstruksi',
        slug: 'konstruksi',
      },
      priceIdr: 12_500_000,
      requiresQuote: false,
      primaryImageUrl: null,
      stock: 10,
    };
    const prodC = {
      id: '01936c8e-7f2a-7000-8000-000000000603',
      name: 'Tsuzumi Plate Compactor 90 kg',
      slug: 'tsuzumi-plate-compactor-90-kg',
      category: {
        id: '01936c8e-7f2a-7000-8000-000000000702',
        name: 'Konstruksi',
        slug: 'konstruksi',
      },
      priceIdr: 9_800_000,
      requiresQuote: false,
      primaryImageUrl: null,
      stock: 6,
    };
    const activeCatalog = new Map([
      [prodA.id, prodA],
      [prodB.id, prodB],
      [prodC.id, prodC],
    ]);

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      catalogService: createCatalogService(store.catalogRepo),
      articlesService: createArticlesService(store.articlesRepo, {
        resolveRelatedProducts: (ids) =>
          Promise.resolve(
            ids
              .map((id) => activeCatalog.get(id))
              .filter((item): item is typeof prodA => item !== undefined),
          ),
      }),
      checkReadiness: () => Promise.resolve(true),
    });

    // Article 1 linked to TWO products (prodA + prodB)
    const art1Res = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Panduan Peralatan Proyek Jalan',
        contentMd: 'Gunakan genset dan concrete cutter secara bersamaan.',
        relatedProductIds: [prodA.id, prodB.id, prodA.id],
        isPublished: true,
      }),
    });
    expect(art1Res.status).toBe(201);
    const art1 = ArticleDetailEnvelopeSchema.parse(await art1Res.json()).data;
    expect(art1.relatedProductIds).toEqual([prodA.id, prodB.id]);
    expect(art1.relatedProducts.map((p) => p.id)).toEqual([prodA.id, prodB.id]);

    // Article 2 linked to prodC
    const art2Res = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Tips Pemadatan Tanah Aspal',
        contentMd: 'Pilih plate compactor sesuai bobot proyek.',
        relatedProductIds: [prodC.id],
        isPublished: true,
      }),
    });
    expect(art2Res.status).toBe(201);
    const art2 = ArticleDetailEnvelopeSchema.parse(await art2Res.json()).data;

    // Public list returns relatedProductIds + hydrated relatedProducts for every article
    const publicListRes = await testApp.request('/v1/articles?limit=10');
    expect(publicListRes.status).toBe(200);
    const publicList = ArticleCursorPageSchema.parse(await publicListRes.json());
    const listedArt1 = publicList.data.find((item) => item.id === art1.id);
    expect(listedArt1?.relatedProductIds).toEqual([prodA.id, prodB.id]);
    expect(listedArt1?.relatedProducts.map((p) => p.name)).toEqual([prodA.name, prodB.name]);

    // Multi-product ?productIds= filter matches articles linked to ANY of the given products
    const multiPublicRes = await testApp.request(`/v1/articles?productIds=${prodB.id},${prodC.id}`);
    expect(multiPublicRes.status).toBe(200);
    const multiPublic = ArticleCursorPageSchema.parse(await multiPublicRes.json());
    expect(multiPublic.data.map((item) => item.id).sort()).toEqual([art1.id, art2.id].sort());

    const onlyArt1Res = await testApp.request(`/v1/articles?productIds=${prodA.id}`);
    expect(onlyArt1Res.status).toBe(200);
    const onlyArt1 = ArticleCursorPageSchema.parse(await onlyArt1Res.json());
    expect(onlyArt1.data.map((item) => item.id)).toEqual([art1.id]);

    // Admin list also hydrates products and filters by ?productIds=
    const adminMultiRes = await testApp.request(
      `/v1/admin/articles?productIds=${prodA.id},${prodC.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(adminMultiRes.status).toBe(200);
    const adminMulti = ArticleCursorPageSchema.parse(await adminMultiRes.json());
    expect(adminMulti.data).toHaveLength(2);
    expect(adminMulti.data.find((item) => item.id === art1.id)?.relatedProducts).toHaveLength(2);

    // Invalid UUID inside ?productIds= fails with 422
    const invalidFilterRes = await testApp.request(`/v1/articles?productIds=${prodA.id},not-uuid`);
    expect(invalidFilterRes.status).toBe(422);

    // Unknown product ID in create/update body fails with 404 PRODUCT_NOT_FOUND
    const unknownProdRes = await testApp.request('/v1/admin/articles', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Artikel Produk Tidak Ada',
        contentMd: 'Body',
        relatedProductIds: ['01936c8e-7f2a-7000-8000-000000000999'],
      }),
    });
    expect(unknownProdRes.status).toBe(404);
  });

  test('filters public and admin articles by publishedFrom/publishedTo date range and rejects reversed dates with 422', async () => {
    const { testApp, adminToken, store } = await setupApp();
    const authHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    const makeArticle = async (title: string) => {
      const res = await testApp.request('/v1/admin/articles', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title,
          contentMd: 'Konten panduan teknis genset.',
          isPublished: true,
        }),
      });
      expect(res.status).toBe(201);
      return ArticleDetailEnvelopeSchema.parse(await res.json()).data;
    };

    const octArticle = await makeArticle('Panduan Genset Oktober');
    const novArticle = await makeArticle('Panduan Genset November');
    const decArticle = await makeArticle('Panduan Genset Desember');

    // Adjust publishedAt dates deterministically on stored records
    await store.articlesRepo.updateById(octArticle.id, {
      publishedAt: new Date('2026-10-10T08:00:00.000Z'),
    });
    await store.articlesRepo.updateById(novArticle.id, {
      publishedAt: new Date('2026-11-15T08:00:00.000Z'),
    });
    await store.articlesRepo.updateById(decArticle.id, {
      publishedAt: new Date('2026-12-02T08:00:00.000Z'),
    });

    // Public cursor filter
    const publicNovRes = await testApp.request(
      '/v1/articles?publishedFrom=2026-11-01&publishedTo=2026-11-30',
    );
    expect(publicNovRes.status).toBe(200);
    const publicNov = ArticleCursorPageSchema.parse(await publicNovRes.json());
    expect(publicNov.data.map((a) => a.id)).toEqual([novArticle.id]);

    // Public offset page filter
    const publicFromNovRes = await testApp.request(
      '/v1/articles?publishedFrom=2026-11-01&page=1&limit=10',
    );
    expect(publicFromNovRes.status).toBe(200);
    const publicFromNov = ArticleCursorPageSchema.parse(await publicFromNovRes.json());
    expect(publicFromNov.meta.total).toBe(2);
    expect(publicFromNov.data.map((a) => a.id)).toEqual([decArticle.id, novArticle.id]);

    // Admin publishedFrom/publishedTo filter
    const adminOctRes = await testApp.request(
      '/v1/admin/articles?publishedFrom=2026-10-01&publishedTo=2026-10-31',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(adminOctRes.status).toBe(200);
    const adminOct = ArticleCursorPageSchema.parse(await adminOctRes.json());
    expect(adminOct.data.map((a) => a.id)).toEqual([octArticle.id]);

    // Reversed date bounds rejected with 422 on both public and admin routes
    expect(
      (await testApp.request('/v1/articles?publishedFrom=2026-12-01&publishedTo=2026-11-01'))
        .status,
    ).toBe(422);
    expect(
      (
        await testApp.request(
          '/v1/admin/articles?publishedFrom=2026-12-01&publishedTo=2026-11-01',
          { headers: { Authorization: `Bearer ${adminToken}` } },
        )
      ).status,
    ).toBe(422);
  });
});
