import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { InquiryRow } from '@/db/schema/inquiries.ts';
import { BulkDeleteEnvelopeSchema, BulkUpdateEnvelopeSchema } from '@/lib/api/bulk.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { ErrorResponseSchema, NotFoundError } from '@/lib/shared/errors.ts';
import { ArticleDetailEnvelopeSchema } from '@/modules/articles/articles.schema.ts';
import { createArticlesService } from '@/modules/articles/articles.service.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { CategoryEnvelopeSchema } from '@/modules/catalog/catalog.schema.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import {
  InquiryCursorPageSchema,
  InquiryEnvelopeSchema,
} from '@/modules/inquiries/inquiries.schema.ts';
import { createInquiriesService } from '@/modules/inquiries/inquiries.service.ts';
import { ProductDetailEnvelopeSchema } from '@/modules/products/products.schema.ts';
import { createProductsService } from '@/modules/products/products.service.ts';
import { ProductReviewEnvelopeSchema } from '@/modules/reviews/reviews.schema.ts';
import { createReviewsService } from '@/modules/reviews/reviews.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { InquiriesRepository } from '@/types/inquiries.types.ts';

class InMemoryInquiriesRepo implements InquiriesRepository {
  readonly rows = new Map<string, InquiryRow>();

  findByIdempotencyKey(key: string): Promise<InquiryRow | null> {
    return Promise.resolve([...this.rows.values()].find((r) => r.idempotencyKey === key) ?? null);
  }

  findById(id: string): Promise<InquiryRow | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  createWithDelivery(input: Parameters<InquiriesRepository['createWithDelivery']>[0]) {
    const now = new Date();
    const row: InquiryRow = {
      ...input,
      createdBy: input.createdBy ?? null,
      updatedBy: input.updatedBy ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return Promise.resolve(row);
  }

  listCursor({ limit }: { readonly limit: number }) {
    return Promise.resolve(
      [...this.rows.values()]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit),
    );
  }

  listOffset({ limit, offset }: { readonly limit: number; readonly offset: number }) {
    const rows = [...this.rows.values()];
    return Promise.resolve({ items: rows.slice(offset, offset + limit), total: rows.length });
  }

  updateById(id: string, patch: Parameters<InquiriesRepository['updateById']>[1], now: Date) {
    const existing = this.rows.get(id);
    if (existing === undefined) return Promise.resolve(null);
    const updated: InquiryRow = { ...existing, ...patch, updatedAt: now };
    this.rows.set(id, updated);
    return Promise.resolve(updated);
  }

  bulkUpdateStatus(ids: readonly string[], status: InquiryRow['status'], now: Date) {
    for (const id of ids) {
      if (!this.rows.has(id)) {
        return Promise.reject(
          new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND'),
        );
      }
    }
    for (const id of ids) {
      const existing = this.rows.get(id);
      if (existing !== undefined) {
        this.rows.set(id, { ...existing, status, updatedAt: now });
      }
    }
    return Promise.resolve([...ids]);
  }

  bulkDeleteByIds(ids: readonly string[]) {
    for (const id of ids) {
      if (!this.rows.has(id)) {
        return Promise.reject(
          new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND'),
        );
      }
    }
    for (const id of ids) {
      this.rows.delete(id);
    }
    return Promise.resolve([...ids]);
  }
}

async function setupBulkFixture() {
  const store = createInMemoryDatastore();
  const inquiriesRepo = new InMemoryInquiriesRepo();

  const adminActor: AuthUser = {
    id: generateId(),
    email: 'admin@tsuzumi.test',
    role: 'admin',
  };
  const userActor: AuthUser = {
    id: generateId(),
    email: 'customer@tsuzumi.test',
    role: 'user',
  };
  const user2Actor: AuthUser = {
    id: generateId(),
    email: 'customer2@tsuzumi.test',
    role: 'user',
  };

  store.seedUser({
    id: adminActor.id,
    email: adminActor.email,
    passwordHash: 'hash',
    displayName: 'Admin',
    role: 'admin',
  });
  store.seedUser({
    id: userActor.id,
    email: userActor.email,
    passwordHash: 'hash',
    displayName: 'Customer One',
    role: 'user',
  });
  store.seedUser({
    id: user2Actor.id,
    email: user2Actor.email,
    passwordHash: 'hash',
    displayName: 'Customer Two',
    role: 'user',
  });

  const adminToken = (await signAccessToken(adminActor)).token;
  const userToken = (await signAccessToken(userActor)).token;
  const user2Token = (await signAccessToken(user2Actor)).token;

  const catalogService = createCatalogService(store.catalogRepo);
  const productsService = createProductsService(store.productsRepo, store.catalogRepo);
  const articlesService = createArticlesService(store.articlesRepo, {
    resolveRelatedProducts: (ids) => productsService.resolveRelatedProductCards(ids),
  });
  const reviewsService = createReviewsService(store.reviewsRepo, store.productsRepo);
  const inquiryService = createInquiriesService({
    inquiriesRepo,
    productsRepo: store.productsRepo,
  });

  const testApp = createApp({
    authService: createAuthService(store.authRepo),
    usersService: createUsersService(store.usersRepo),
    catalogService,
    productsService,
    articlesService,
    reviewsService,
    inquiryService,
    checkReadiness: () => Promise.resolve(true),
    globalRateLimitMax: 1000,
  });

  return {
    testApp,
    adminToken,
    userToken,
    user2Token,
    adminHeaders: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    userHeaders: {
      Authorization: `Bearer ${userToken}`,
      'Content-Type': 'application/json',
    },
  };
}

describe('Admin bulk edit & bulk delete endpoints', () => {
  test('enforces auth (401), admin RBAC (403), and payload limits (422) across all 10 bulk routes', async () => {
    const { testApp, adminHeaders, userHeaders } = await setupBulkFixture();
    const dummyId = generateId();

    const routes = [
      ['PATCH', '/v1/admin/products/bulk', { ids: [dummyId], data: { isFeatured: true } }],
      ['POST', '/v1/admin/products/bulk-delete', { ids: [dummyId] }],
      ['PATCH', '/v1/admin/categories/bulk', { ids: [dummyId], data: { sortOrder: 5 } }],
      ['POST', '/v1/admin/categories/bulk-delete', { ids: [dummyId] }],
      ['PATCH', '/v1/admin/articles/bulk', { ids: [dummyId], data: { isPublished: true } }],
      ['POST', '/v1/admin/articles/bulk-delete', { ids: [dummyId] }],
      ['PATCH', '/v1/admin/reviews/bulk', { ids: [dummyId], data: { isPublished: false } }],
      ['POST', '/v1/admin/reviews/bulk-delete', { ids: [dummyId] }],
      ['PATCH', '/v1/admin/inquiries/bulk', { ids: [dummyId], data: { status: 'contacted' } }],
      ['POST', '/v1/admin/inquiries/bulk-delete', { ids: [dummyId] }],
    ] as const;

    for (const [method, path, body] of routes) {
      const unauthRes = await testApp.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(unauthRes.status).toBe(401);

      const nonAdminRes = await testApp.request(path, {
        method,
        headers: userHeaders,
        body: JSON.stringify(body),
      });
      expect(nonAdminRes.status).toBe(403);
    }

    // Empty ids -> 422, >100 ids -> 422, empty data -> 422
    expect(
      (
        await testApp.request('/v1/admin/products/bulk-delete', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ ids: [] }),
        })
      ).status,
    ).toBe(422);

    const tooManyIds = Array.from({ length: 101 }, () => generateId());
    expect(
      (
        await testApp.request('/v1/admin/products/bulk-delete', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ ids: tooManyIds }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request('/v1/admin/products/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ ids: [dummyId], data: {} }),
        })
      ).status,
    ).toBe(422);
  });

  test('Products: bulk edit (with specSchema validation), all-or-nothing 404, and bulk soft-delete/restore', async () => {
    const { testApp, adminHeaders } = await setupBulkFixture();

    const cat1 = CategoryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/categories', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            name: 'Bulk Cat A',
            specSchema: [{ key: 'power_kva', label: 'Power', type: 'number', sortOrder: 1 }],
          }),
        })
      ).json(),
    ).data;

    const cat2 = CategoryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/categories', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            name: 'Bulk Cat B',
            specSchema: [{ key: 'voltage', label: 'Voltage', type: 'text', sortOrder: 1 }],
          }),
        })
      ).json(),
    ).data;

    const prod1 = ProductDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/products', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            categoryId: cat1.id,
            name: 'Bulk Product 1',
            priceIdr: 10_000_000,
            specs: { power_kva: 30 },
          }),
        })
      ).json(),
    ).data;

    const prod2 = ProductDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/products', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            categoryId: cat1.id,
            name: 'Bulk Product 2',
            priceIdr: 20_000_000,
          }),
        })
      ).json(),
    ).data;

    // Moving prod1 (has power_kva) into cat2 (only allows voltage) fails with 422
    const badMove = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [prod1.id, prod2.id], data: { categoryId: cat2.id } }),
    });
    expect(badMove.status).toBe(422);

    // Missing ID aborts entire batch (404) without mutating prod1
    const missingBatch = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [prod1.id, generateId()], data: { isFeatured: true } }),
    });
    expect(missingBatch.status).toBe(404);
    expect(
      ProductDetailEnvelopeSchema.parse(
        await (
          await testApp.request(`/v1/admin/products/${prod1.id}`, { headers: adminHeaders })
        ).json(),
      ).data.isFeatured,
    ).toBe(false);

    // Valid bulk edit (deduplicates repeated IDs)
    const editRes = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        ids: [prod1.id, prod2.id, prod1.id],
        data: { isFeatured: true, requiresQuote: true, brandSlug: 'perkins' },
      }),
    });
    expect(editRes.status).toBe(200);
    const editData = BulkUpdateEnvelopeSchema.parse(await editRes.json()).data;
    expect(editData.updatedCount).toBe(2);
    expect(editData.ids).toEqual([prod1.id, prod2.id]);

    // Bulk soft-delete hides both from public catalog
    const delRes = await testApp.request('/v1/admin/products/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [prod1.id, prod2.id] }),
    });
    expect(delRes.status).toBe(200);
    expect(BulkDeleteEnvelopeSchema.parse(await delRes.json()).data.deletedCount).toBe(2);
    expect((await testApp.request(`/v1/products/${prod1.slug}`)).status).toBe(404);
    expect((await testApp.request(`/v1/products/${prod2.slug}`)).status).toBe(404);

    // Restore both via bulk PATCH { status: 'active' }
    const restoreRes = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [prod1.id, prod2.id], data: { status: 'active' } }),
    });
    expect(restoreRes.status).toBe(200);
    expect((await testApp.request(`/v1/products/${prod1.slug}`)).status).toBe(200);

    // Bulk edit shared brochureUrl via { ids, data: { brochureUrl } }
    const sharedBrochureRes = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        ids: [prod1.id, prod2.id],
        data: { brochureUrl: 'https://example.com/brochures/shared-series.pdf' },
      }),
    });
    expect(sharedBrochureRes.status).toBe(200);
    expect(
      ProductDetailEnvelopeSchema.parse(
        await (await testApp.request(`/v1/products/${prod1.slug}`)).json(),
      ).data.brochureUrl,
    ).toBe('https://example.com/brochures/shared-series.pdf');

    // Bulk edit per-product brochureUrl via { items: [{ id, brochureUrl }] } (and clear with null)
    const perItemRes = await testApp.request('/v1/admin/products/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        items: [
          { id: prod1.id, brochureUrl: 'https://example.com/brochures/prod1.pdf' },
          { id: prod2.id, brochureUrl: null },
        ],
      }),
    });
    expect(perItemRes.status).toBe(200);
    expect(BulkUpdateEnvelopeSchema.parse(await perItemRes.json()).data.updatedCount).toBe(2);
    expect(
      ProductDetailEnvelopeSchema.parse(
        await (await testApp.request(`/v1/products/${prod1.slug}`)).json(),
      ).data.brochureUrl,
    ).toBe('https://example.com/brochures/prod1.pdf');
    expect(
      ProductDetailEnvelopeSchema.parse(
        await (await testApp.request(`/v1/products/${prod2.slug}`)).json(),
      ).data.brochureUrl,
    ).toBeNull();

    // Per-product bulk brochures rejects duplicate IDs (422), invalid URLs (422), and missing IDs (404)
    expect(
      (
        await testApp.request('/v1/admin/products/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({
            items: [
              { id: prod1.id, brochureUrl: 'https://example.com/a.pdf' },
              { id: prod1.id, brochureUrl: 'https://example.com/b.pdf' },
            ],
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request('/v1/admin/products/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({
            items: [{ id: prod1.id, brochureUrl: 'javascript:alert(1)' }],
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request('/v1/admin/products/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({
            items: [
              { id: prod1.id, brochureUrl: 'https://example.com/new.pdf' },
              { id: generateId(), brochureUrl: 'https://example.com/missing.pdf' },
            ],
          }),
        })
      ).status,
    ).toBe(404);
  });

  test('Categories: bulk edit, guard enforcement (409), and deleting parent + child together', async () => {
    const { testApp, adminHeaders } = await setupBulkFixture();

    const root = CategoryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/categories', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ name: 'Root Bulk' }),
        })
      ).json(),
    ).data;

    const child = CategoryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/categories', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ parentId: root.id, name: 'Child Bulk' }),
        })
      ).json(),
    ).data;

    const prod = ProductDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/products', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ categoryId: child.id, name: 'Assigned Item', priceIdr: 500_000 }),
        })
      ).json(),
    ).data;

    // Bulk sortOrder update works
    const sortRes = await testApp.request('/v1/admin/categories/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [root.id, child.id], data: { sortOrder: 42 } }),
    });
    expect(sortRes.status).toBe(200);
    expect(BulkUpdateEnvelopeSchema.parse(await sortRes.json()).data.updatedCount).toBe(2);

    // Deleting root alone while active child is outside batch -> 409 CATEGORY_HAS_CHILDREN
    const rootOnlyDel = await testApp.request('/v1/admin/categories/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [root.id] }),
    });
    expect(rootOnlyDel.status).toBe(409);
    expect(ErrorResponseSchema.parse(await rootOnlyDel.json()).errorCode).toBe(
      'CATEGORY_HAS_CHILDREN',
    );

    // Deleting root + child while child still has active product -> 409 CATEGORY_HAS_PRODUCTS
    const withProdDel = await testApp.request('/v1/admin/categories/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [root.id, child.id] }),
    });
    expect(withProdDel.status).toBe(409);
    expect(ErrorResponseSchema.parse(await withProdDel.json()).errorCode).toBe(
      'CATEGORY_HAS_PRODUCTS',
    );

    // Soft-delete product first, then bulk-delete root + child together -> 200
    expect(
      (
        await testApp.request('/v1/admin/products/bulk-delete', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ ids: [prod.id] }),
        })
      ).status,
    ).toBe(200);

    const bothDel = await testApp.request('/v1/admin/categories/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [root.id, child.id] }),
    });
    expect(bothDel.status).toBe(200);
    expect(BulkDeleteEnvelopeSchema.parse(await bothDel.json()).data.deletedCount).toBe(2);
  });

  test('Articles: bulk publish (sets publishedAt on drafts), bulk noIndex, and bulk soft-delete', async () => {
    const { testApp, adminHeaders } = await setupBulkFixture();

    const art1 = ArticleDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/articles', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            title: 'Draft Article One',
            contentMd: 'Body one',
            isPublished: false,
          }),
        })
      ).json(),
    ).data;

    const art2 = ArticleDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/articles', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            title: 'Published Article Two',
            contentMd: 'Body two',
            isPublished: true,
          }),
        })
      ).json(),
    ).data;

    const originalPublishedAt = art2.publishedAt;
    expect(art1.publishedAt).toBeNull();
    expect(originalPublishedAt).not.toBeNull();

    const pubRes = await testApp.request('/v1/admin/articles/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        ids: [art1.id, art2.id],
        data: { isPublished: true, noIndex: true },
      }),
    });
    expect(pubRes.status).toBe(200);
    expect(BulkUpdateEnvelopeSchema.parse(await pubRes.json()).data.updatedCount).toBe(2);

    const art1After = ArticleDetailEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/admin/articles/${art1.id}`, { headers: adminHeaders })
      ).json(),
    ).data;
    const art2After = ArticleDetailEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/admin/articles/${art2.id}`, { headers: adminHeaders })
      ).json(),
    ).data;
    expect(art1After.isPublished).toBe(true);
    expect(art1After.publishedAt).not.toBeNull();
    expect(art1After.noIndex).toBe(true);
    expect(art2After.publishedAt).toBe(originalPublishedAt);

    const delRes = await testApp.request('/v1/admin/articles/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [art1.id, art2.id] }),
    });
    expect(delRes.status).toBe(200);
    expect(BulkDeleteEnvelopeSchema.parse(await delRes.json()).data.deletedCount).toBe(2);
    expect((await testApp.request(`/v1/articles/${art1.slug}`)).status).toBe(404);
  });

  test('Reviews: bulk moderate & bulk delete recalculate product rating rollups accurately', async () => {
    const { testApp, adminHeaders, userHeaders, user2Token } = await setupBulkFixture();

    const cat = CategoryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/categories', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ name: 'Review Cat' }),
        })
      ).json(),
    ).data;

    const prod = ProductDetailEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/products', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            categoryId: cat.id,
            name: 'Reviewed Genset',
            priceIdr: 5_000_000,
          }),
        })
      ).json(),
    ).data;

    const rev1 = ProductReviewEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/products/${prod.id}/reviews`, {
          method: 'POST',
          headers: userHeaders,
          body: JSON.stringify({ rating: 5, comment: 'Mantap' }),
        })
      ).json(),
    ).data;

    const rev2 = ProductReviewEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/products/${prod.id}/reviews`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${user2Token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ rating: 3, comment: 'Lumayan' }),
        })
      ).json(),
    ).data;

    // Initial rollup: avg = 4.0, count = 2
    const before = ProductDetailEnvelopeSchema.parse(
      await (await testApp.request(`/v1/products/${prod.slug}`)).json(),
    ).data;
    expect(before.ratingAvg).toBe(4);
    expect(before.reviewCount).toBe(2);

    // Bulk unpublish both -> avg = 0, count = 0
    const unpubRes = await testApp.request('/v1/admin/reviews/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [rev1.id, rev2.id], data: { isPublished: false } }),
    });
    expect(unpubRes.status).toBe(200);
    expect(BulkUpdateEnvelopeSchema.parse(await unpubRes.json()).data.updatedCount).toBe(2);

    const afterUnpub = ProductDetailEnvelopeSchema.parse(
      await (await testApp.request(`/v1/products/${prod.slug}`)).json(),
    ).data;
    expect(afterUnpub.ratingAvg).toBe(0);
    expect(afterUnpub.reviewCount).toBe(0);

    // Bulk publish rev1 only -> avg = 5, count = 1
    expect(
      (
        await testApp.request('/v1/admin/reviews/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ ids: [rev1.id], data: { isPublished: true } }),
        })
      ).status,
    ).toBe(200);
    const afterRepub = ProductDetailEnvelopeSchema.parse(
      await (await testApp.request(`/v1/products/${prod.slug}`)).json(),
    ).data;
    expect(afterRepub.ratingAvg).toBe(5);
    expect(afterRepub.reviewCount).toBe(1);

    // Bulk soft-delete both -> avg = 0, count = 0
    const delRes = await testApp.request('/v1/admin/reviews/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [rev1.id, rev2.id] }),
    });
    expect(delRes.status).toBe(200);
    expect(BulkDeleteEnvelopeSchema.parse(await delRes.json()).data.deletedCount).toBe(2);

    const afterDel = ProductDetailEnvelopeSchema.parse(
      await (await testApp.request(`/v1/products/${prod.slug}`)).json(),
    ).data;
    expect(afterDel.ratingAvg).toBe(0);
    expect(afterDel.reviewCount).toBe(0);
  });

  test('Inquiries: bulk status update, all-or-nothing 404, and bulk delete', async () => {
    const { testApp, adminHeaders } = await setupBulkFixture();

    const inq1 = InquiryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/inquiries', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'rfq-bulk-00000001',
          },
          body: JSON.stringify({
            name: 'Lead One',
            email: 'lead1@example.com',
            phone: '0812-3456-7890',
            message: 'Need a quote for 30 kVA genset please.',
          }),
        })
      ).json(),
    ).data;

    const inq2 = InquiryEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/inquiries', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'rfq-bulk-00000002',
          },
          body: JSON.stringify({
            name: 'Lead Two',
            email: 'lead2@example.com',
            phone: '6281234567891',
            message: 'Need a quote for 60 kVA genset please.',
          }),
        })
      ).json(),
    ).data;

    // Missing ID aborts entire batch (404)
    expect(
      (
        await testApp.request('/v1/admin/inquiries/bulk', {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ ids: [inq1.id, generateId()], data: { status: 'contacted' } }),
        })
      ).status,
    ).toBe(404);

    // Valid bulk status update
    const updRes = await testApp.request('/v1/admin/inquiries/bulk', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [inq1.id, inq2.id], data: { status: 'closed' } }),
    });
    expect(updRes.status).toBe(200);
    expect(BulkUpdateEnvelopeSchema.parse(await updRes.json()).data.updatedCount).toBe(2);

    const listed = InquiryCursorPageSchema.parse(
      await (await testApp.request('/v1/admin/inquiries', { headers: adminHeaders })).json(),
    );
    expect(listed.data.every((i) => i.status === 'closed')).toBe(true);

    // Bulk delete removes both
    const delRes = await testApp.request('/v1/admin/inquiries/bulk-delete', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ids: [inq1.id, inq2.id] }),
    });
    expect(delRes.status).toBe(200);
    expect(BulkDeleteEnvelopeSchema.parse(await delRes.json()).data.deletedCount).toBe(2);

    const afterDelete = InquiryCursorPageSchema.parse(
      await (await testApp.request('/v1/admin/inquiries', { headers: adminHeaders })).json(),
    );
    expect(afterDelete.data).toHaveLength(0);
  });
});
