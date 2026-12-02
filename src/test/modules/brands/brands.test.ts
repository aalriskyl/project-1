import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  BrandCursorPageSchema,
  BrandEnvelopeSchema,
  BrandListEnvelopeSchema,
  BrandSelectListEnvelopeSchema,
} from '@/modules/brands/brands.schema.ts';
import { createBrandsService } from '@/modules/brands/brands.service.ts';
import { CategoryEnvelopeSchema } from '@/modules/catalog/catalog.schema.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import {
  ProductCursorPageSchema,
  ProductDetailEnvelopeSchema,
} from '@/modules/products/products.schema.ts';
import { createProductsService } from '@/modules/products/products.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000951',
  email: 'brands-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000952',
  email: 'brands-customer@tsuzumi.test',
  role: 'user',
};

describe('Brands CRUD & Product/Sparepart Brand Linking (/v1/brands, /v1/admin/brands, /v1/products)', () => {
  async function setupApp() {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'Brands Admin',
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

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      catalogService: createCatalogService(store.catalogRepo),
      brandsService: createBrandsService(store.brandsRepo),
      productsService: createProductsService(
        store.productsRepo,
        store.catalogRepo,
        undefined,
        undefined,
        undefined,
        store.brandsRepo,
      ),
      checkReadiness: () => Promise.resolve(true),
    });

    return { testApp, adminToken, userToken };
  }

  test('enforces auth (401) and admin RBAC (403) on /v1/admin/brands', async () => {
    const { testApp, userToken } = await setupApp();

    expect((await testApp.request('/v1/admin/brands')).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/admin/brands', {
          headers: { Authorization: `Bearer ${userToken}` },
        })
      ).status,
    ).toBe(403);
  });

  test('supports equipment, sparepart, and both brand scopes, product linking, scope enforcement, slug sync, and filtering', async () => {
    const { testApp, adminToken } = await setupApp();

    // Create 3 brands: Perkins (both), Tsuzumi (equipment), Donaldson (sparepart)
    const perkinsRes = await testApp.request('/v1/admin/brands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Perkins', scope: 'both', sortOrder: 1 }),
    });
    expect(perkinsRes.status).toBe(201);
    const perkins = BrandEnvelopeSchema.parse(await perkinsRes.json()).data;
    expect(perkins.slug).toBe('perkins');

    const tsuzumiRes = await testApp.request('/v1/admin/brands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tsuzumi', scope: 'equipment', sortOrder: 2 }),
    });
    expect(tsuzumiRes.status).toBe(201);
    const tsuzumi = BrandEnvelopeSchema.parse(await tsuzumiRes.json()).data;

    const donaldsonRes = await testApp.request('/v1/admin/brands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Donaldson', scope: 'sparepart', sortOrder: 3 }),
    });
    expect(donaldsonRes.status).toBe(201);
    const donaldson = BrandEnvelopeSchema.parse(await donaldsonRes.json()).data;

    // Duplicate slug -> 409 SLUG_ALREADY_EXISTS
    expect(
      (
        await testApp.request('/v1/admin/brands', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Perkins Copy', slug: 'perkins', scope: 'both' }),
        })
      ).status,
    ).toBe(409);

    // Public ?scope=equipment returns Perkins (both) + Tsuzumi (equipment), NOT Donaldson (sparepart)
    const equipBrands = BrandListEnvelopeSchema.parse(
      await (await testApp.request('/v1/brands?scope=equipment')).json(),
    ).data;
    expect(equipBrands.map((b) => b.slug)).toEqual(['perkins', 'tsuzumi']);

    // Public /select?scope=sparepart returns Perkins (both) + Donaldson (sparepart), NOT Tsuzumi
    const spareBrands = BrandSelectListEnvelopeSchema.parse(
      await (await testApp.request('/v1/brands/select?scope=sparepart')).json(),
    ).data;
    expect(spareBrands.map((b) => b.slug)).toEqual(['perkins', 'donaldson']);

    // Get brand by slug
    const bySlugRes = await testApp.request('/v1/brands/donaldson');
    expect(bySlugRes.status).toBe(200);
    expect(BrandEnvelopeSchema.parse(await bySlugRes.json()).data.id).toBe(donaldson.id);

    // Create a category so we can test linking equipment & sparepart products to brands
    const catRes = await testApp.request('/v1/admin/categories', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Genset & Spareparts' }),
    });
    expect(catRes.status).toBe(201);
    const category = CategoryEnvelopeSchema.parse(await catRes.json()).data;

    // Assigning a sparepart-only brand (Donaldson) to an equipment product -> 422 BRAND_SCOPE_MISMATCH
    const mismatchRes = await testApp.request('/v1/admin/products', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        categoryId: category.id,
        brandId: donaldson.id,
        name: 'Genset 30 kVA',
        productType: 'equipment',
        priceIdr: 150_000_000,
      }),
    });
    expect(mismatchRes.status).toBe(422);
    expect(ErrorResponseSchema.parse(await mismatchRes.json()).errorCode).toBe(
      'BRAND_SCOPE_MISMATCH',
    );

    // Equipment product with Tsuzumi brandId succeeds, auto-syncs brandSlug, and hydrates brand ref
    const equipProdRes = await testApp.request('/v1/admin/products', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        categoryId: category.id,
        brandId: tsuzumi.id,
        name: 'Genset Silent 30 kVA',
        productType: 'equipment',
        priceIdr: 150_000_000,
        stock: 3,
      }),
    });
    expect(equipProdRes.status).toBe(201);
    const equipProd = ProductDetailEnvelopeSchema.parse(await equipProdRes.json()).data;
    expect(equipProd.brandId).toBe(tsuzumi.id);
    expect(equipProd.brandSlug).toBe('tsuzumi');
    expect(equipProd.brand).toEqual({
      id: tsuzumi.id,
      name: 'Tsuzumi',
      slug: 'tsuzumi',
      logoUrl: null,
    });

    // Sparepart product with Donaldson brandId succeeds
    const spareProdRes = await testApp.request('/v1/admin/products', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        categoryId: category.id,
        brandId: donaldson.id,
        name: 'Filter Oli Donaldson P550939',
        productType: 'sparepart',
        priceIdr: 250_000,
        stock: 20,
      }),
    });
    expect(spareProdRes.status).toBe(201);
    const spareProd = ProductDetailEnvelopeSchema.parse(await spareProdRes.json()).data;
    expect(spareProd.brandId).toBe(donaldson.id);
    expect(spareProd.brand?.name).toBe('Donaldson');

    // Filter public products by ?brandId=
    const filteredByBrand = ProductCursorPageSchema.parse(
      await (await testApp.request(`/v1/products?brandId=${donaldson.id}`)).json(),
    );
    expect(filteredByBrand.data).toHaveLength(1);
    expect(filteredByBrand.data[0]?.id).toBe(spareProd.id);
    expect(filteredByBrand.data[0]?.brand?.slug).toBe('donaldson');

    // Updating brand slug auto-syncs linked products' brandSlug
    const renameBrandRes = await testApp.request(`/v1/admin/brands/${tsuzumi.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'tsuzumi-japan' }),
    });
    expect(renameBrandRes.status).toBe(200);

    const syncedProd = ProductDetailEnvelopeSchema.parse(
      await (await testApp.request(`/v1/products/${equipProd.slug}`)).json(),
    ).data;
    expect(syncedProd.brandSlug).toBe('tsuzumi-japan');
    expect(syncedProd.brand?.slug).toBe('tsuzumi-japan');

    // Admin list & soft-delete + restore
    const adminBrandsPage = BrandCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/brands?scope=sparepart&page=1', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(adminBrandsPage.meta.total).toBe(1);
    expect(adminBrandsPage.data[0]?.id).toBe(donaldson.id);

    expect(
      (
        await testApp.request(`/v1/admin/brands/${perkins.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(204);
    expect((await testApp.request('/v1/brands/perkins')).status).toBe(404);

    const restoreRes = await testApp.request(`/v1/admin/brands/${perkins.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(restoreRes.status).toBe(200);
    expect((await testApp.request('/v1/brands/perkins')).status).toBe(200);
  });
});
