import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { generateId } from '@/lib/auth/id.ts';
import type { ResponseCache } from '@/lib/cache/cache.ts';
import { ListProductsQuerySchema } from '@/modules/products/products.schema.ts';
import { createProductsService } from '@/modules/products/products.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';

class RecordingCache implements ResponseCache {
  readonly values = new Map<string, unknown>();

  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const raw = this.values.get(key);
    if (raw === undefined) return Promise.resolve(null);
    const parsed = schema.safeParse(raw);
    return Promise.resolve(parsed.success ? parsed.data : null);
  }

  snapshotTags(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }

  setJson(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  invalidateTags(): Promise<void> {
    return Promise.resolve();
  }
}

async function setup() {
  const store = createInMemoryDatastore();
  const cache = new RecordingCache();
  const service = createProductsService(
    store.productsRepo,
    store.catalogRepo,
    undefined,
    undefined,
    cache,
  );
  const category = await store.catalogRepo.create({
    id: generateId(),
    parentId: null,
    name: 'Generators',
    slug: 'generators',
    description: null,
    metaTitle: null,
    metaDescription: null,
    focusKeyword: null,
    canonicalUrl: null,
    noIndex: false,
    ogImageUrl: null,
    imageUrl: null,
    bannerImageUrl: null,
    specSchema: [],
    isActive: true,
    sortOrder: 0,
    createdBy: null,
    updatedBy: null,
  });
  await store.productsRepo.create({
    id: generateId(),
    categoryId: category.id,
    brandId: null,
    brandSlug: null,
    name: 'Genset Perkins Cummins 50kVA',
    slug: 'genset-perkins-cummins-50kva',
    sku: 'GPC-50',
    productType: 'equipment',
    descriptionMd: null,
    metaTitle: null,
    metaDescription: null,
    focusKeyword: null,
    canonicalUrl: null,
    noIndex: false,
    ogImageUrl: null,
    priceIdr: 50_000_000,
    requiresQuote: false,
    stock: 5,
    isFeatured: false,
    isActive: true,
    primaryImageUrl: null,
    brochureUrl: null,
    media: [],
    specs: { kva: 50, power: 'diesel' },
    customSpecs: [],
    lengthCm: null,
    widthCm: null,
    heightCm: null,
    weightKg: null,
    createdBy: null,
    updatedBy: null,
  });
  return { cache, service };
}

function query(raw: Record<string, unknown>) {
  return ListProductsQuerySchema.parse(raw);
}

describe('public product list cache keys', () => {
  test('caches page-mode searches with normalized whitespace and spec ordering', async () => {
    const { cache, service } = await setup();
    const first = query({ page: 1, limit: 12, q: '  genset   perkins ' });
    const equivalent = query({ page: 1, limit: 12, q: 'genset perkins' });

    await service.listPublicProducts(first);
    await service.listPublicProducts(equivalent);
    expect(cache.values.size).toBe(1);

    await service.listPublicProducts(query({ page: 1, limit: 12, q: 'genset cummins' }));
    expect(cache.values.size).toBe(2);
  });

  test('treats reordered spec filters as the same query', async () => {
    const { cache, service } = await setup();
    const raw = {
      page: 1,
      limit: 12,
      specs: 'kva:gte:30,power:contains:diesel',
    };
    await service.listPublicProducts(query(raw));
    await service.listPublicProducts(query({ ...raw, specs: 'power:contains:diesel,kva:gte:30' }));
    expect(cache.values.size).toBe(1);
  });

  test('distinguishes relevance from an explicitly requested sort', async () => {
    const { cache, service } = await setup();
    await service.listPublicProducts(query({ page: 1, limit: 12, q: 'genset' }));
    await service.listPublicProducts(query({ page: 1, limit: 12, q: 'genset', sort: 'newest' }));
    expect(cache.values.size).toBe(2);
  });

  test('never caches cursor pages or non-page dynamic filters', async () => {
    const { cache, service } = await setup();
    await service.listPublicProducts(query({ limit: 12, q: 'genset' }));
    expect(cache.values.size).toBe(0);

    const cursor = Buffer.from(
      JSON.stringify({ createdAt: new Date().toISOString(), id: generateId() }),
      'utf8',
    ).toString('base64url');
    await service.listPublicProducts(query({ limit: 12, cursor }));
    expect(cache.values.size).toBe(0);
  });

  test('uses a canonical JSON key that delimiters in q cannot forge', async () => {
    const { cache, service } = await setup();
    const q = 'foo:specs=[]:minPrice=1';
    await service.listPublicProducts(query({ page: 1, limit: 12, q }));

    // Empty dynamic search must not populate Redis (prevents key-cardinality DoS).
    expect(cache.values.size).toBe(0);

    // Non-empty search with delimiter-like content uses canonical JSON key.
    const matchingQ = 'genset';
    await service.listPublicProducts(query({ page: 1, limit: 12, q: matchingQ }));
    const key = [...cache.values.keys()][0];
    expect(key).toBeDefined();
    if (key === undefined) return;
    const jsonStart = key.indexOf('{');
    expect(jsonStart).toBeGreaterThan(0);
    const canonical = JSON.parse(key.slice(jsonStart)) as { q: string };
    expect(canonical.q).toBe(matchingQ);

    // Deep pagination pages (> 5) must not populate Redis.
    await service.listPublicProducts(query({ page: 6, limit: 12 }));
    expect(cache.values.size).toBe(1);
  });
});
