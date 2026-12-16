import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import type { ResponseCache, TagVersionSnapshot } from '@/lib/cache/cache.ts';
import { createCacheInvalidatingNotifier } from '@/lib/integrations/revalidate.ts';
import { CreateArticleBodySchema } from '@/modules/articles/articles.schema.ts';
import { createArticlesService } from '@/modules/articles/articles.service.ts';
import { CreateBrandBodySchema } from '@/modules/brands/brands.schema.ts';
import { createBrandsService } from '@/modules/brands/brands.service.ts';
import { CreateClientBodySchema } from '@/modules/clients/clients.schema.ts';
import { createClientsService } from '@/modules/clients/clients.service.ts';
import { createRegionsService } from '@/modules/regions/regions.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { ClientRow } from '@/db/schema/clients.ts';
import type { RegionRow } from '@/db/schema/regions.ts';
import type { ClientsRepository } from '@/types/clients.types.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'cache-admin@tsuzumi.test',
  role: 'admin',
};

class TagAwareMemoryCache implements ResponseCache {
  private readonly entries = new Map<string, { value: unknown; tags: Record<string, string> }>();
  private readonly tagVersions = new Map<string, number>();

  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const entry = this.entries.get(key);
    if (entry === undefined) return Promise.resolve(null);
    for (const [tag, version] of Object.entries(entry.tags)) {
      if (String(this.tagVersions.get(tag) ?? 0) !== version) {
        return Promise.resolve(null);
      }
    }
    const parsed = schema.safeParse(entry.value);
    return Promise.resolve(parsed.success ? parsed.data : null);
  }

  snapshotTags(tags: readonly string[]): Promise<TagVersionSnapshot | null> {
    const snapshot: Record<string, string> = {};
    for (const tag of tags) {
      snapshot[tag] = String(this.tagVersions.get(tag) ?? 0);
    }
    return Promise.resolve(snapshot);
  }

  setJson(
    key: string,
    value: unknown,
    _ttlSec: number,
    tags: readonly string[] = [],
    tagSnapshot?: TagVersionSnapshot | null,
  ): Promise<void> {
    const recordedTags: Record<string, string> = {};
    for (const tag of tags) {
      recordedTags[tag] = tagSnapshot?.[tag] ?? String(this.tagVersions.get(tag) ?? 0);
    }
    this.entries.set(key, { value, tags: recordedTags });
    return Promise.resolve();
  }

  invalidateTags(tags: readonly string[]): Promise<void> {
    for (const tag of tags) {
      this.tagVersions.set(tag, (this.tagVersions.get(tag) ?? 0) + 1);
    }
    return Promise.resolve();
  }
}

describe('public list response caching & tag invalidation', () => {
  test('brands service caches public list, select, and detail and invalidates on admin create', async () => {
    const store = createInMemoryDatastore();
    const cache = new TagAwareMemoryCache();
    const revalidator = createCacheInvalidatingNotifier(cache);

    let listPublicCalls = 0;
    let findActiveBySlugCalls = 0;
    const trackedRepo = {
      ...store.brandsRepo,
      listPublic: async (...args: Parameters<typeof store.brandsRepo.listPublic>) => {
        listPublicCalls += 1;
        return store.brandsRepo.listPublic(...args);
      },
      findActiveBySlug: async (...args: Parameters<typeof store.brandsRepo.findActiveBySlug>) => {
        findActiveBySlugCalls += 1;
        return store.brandsRepo.findActiveBySlug(...args);
      },
    };

    const service = createBrandsService(trackedRepo, { cache, revalidator });
    const created = await service.createBrand(
      adminActor,
      CreateBrandBodySchema.parse({ name: 'Perkins', scope: 'both' }),
    );

    const first = await service.listPublicBrands({});
    const second = await service.listPublicBrands({});
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(listPublicCalls).toBe(1);

    // Search queries bypass cache
    await service.listPublicBrands({ q: 'Perkins' });
    expect(listPublicCalls).toBe(2);

    // Select & detail endpoints cache too
    await service.selectPublicBrands({});
    await service.selectPublicBrands({});
    expect(listPublicCalls).toBe(3);

    await service.getPublicBrandBySlug(created.slug);
    await service.getPublicBrandBySlug(created.slug);
    expect(findActiveBySlugCalls).toBe(1);

    // Admin write invalidates the brands tag
    await service.createBrand(
      adminActor,
      CreateBrandBodySchema.parse({ name: 'Cummins', scope: 'equipment' }),
    );
    const afterCreate = await service.listPublicBrands({});
    expect(afterCreate).toHaveLength(2);
    expect(listPublicCalls).toBe(4);
  });

  test('clients service caches public list and invalidates on admin create', async () => {
    const cache = new TagAwareMemoryCache();
    const revalidator = createCacheInvalidatingNotifier(cache);

    const rows: ClientRow[] = [];
    let listPublicCalls = 0;
    const trackedRepo: ClientsRepository = {
      listPublic: async (limit) => {
        listPublicCalls += 1;
        return rows.filter((row) => row.isActive && row.deletedAt === null).slice(0, limit);
      },
      listAdminCursor: async () => rows,
      listAdminOffset: async () => ({ items: rows, total: rows.length }),
      findById: async (id) => rows.find((row) => row.id === id) ?? null,
      create: async (input) => {
        const now = new Date();
        const row: ClientRow = {
          id: input.id,
          name: input.name,
          bannerImageUrl: input.bannerImageUrl,
          websiteUrl: input.websiteUrl,
          sortOrder: input.sortOrder,
          isActive: input.isActive,
          deletedAt: input.deletedAt ?? null,
          createdBy: input.createdBy ?? null,
          updatedBy: input.updatedBy ?? null,
          createdAt: now,
          updatedAt: now,
        };
        rows.push(row);
        return row;
      },
      updateById: async () => null,
      softDeleteById: async () => false,
    };

    const service = createClientsService(trackedRepo, { cache, revalidator });
    await service.createClient(
      adminActor,
      CreateClientBodySchema.parse({
        name: 'PT Wijaya Karya',
        bannerImageUrl:
          'https://example.supabase.co/storage/v1/object/public/public-assets/clients/wika.webp',
      }),
    );

    const first = await service.listPublicClients({ limit: 20 });
    const second = await service.listPublicClients({ limit: 20 });
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(listPublicCalls).toBe(1);

    await service.createClient(
      adminActor,
      CreateClientBodySchema.parse({
        name: 'PT Adhi Karya',
        bannerImageUrl:
          'https://example.supabase.co/storage/v1/object/public/public-assets/clients/adhi.webp',
      }),
    );
    const afterCreate = await service.listPublicClients({ limit: 20 });
    expect(afterCreate).toHaveLength(2);
    expect(listPublicCalls).toBe(2);
  });

  test('articles service caches published list pages and invalidates on admin create', async () => {
    const store = createInMemoryDatastore();
    const cache = new TagAwareMemoryCache();
    const revalidator = createCacheInvalidatingNotifier(cache);

    let offsetCalls = 0;
    let cursorCalls = 0;
    const trackedRepo = {
      ...store.articlesRepo,
      listPublishedOffset: async (
        ...args: Parameters<typeof store.articlesRepo.listPublishedOffset>
      ) => {
        offsetCalls += 1;
        return store.articlesRepo.listPublishedOffset(...args);
      },
      listPublishedCursor: async (
        ...args: Parameters<typeof store.articlesRepo.listPublishedCursor>
      ) => {
        cursorCalls += 1;
        return store.articlesRepo.listPublishedCursor(...args);
      },
    };

    const service = createArticlesService(trackedRepo, { cache, revalidator });
    await service.createArticle(
      adminActor,
      CreateArticleBodySchema.parse({
        title: 'Panduan Genset 30 kVA',
        contentMd: 'Body text',
        isPublished: true,
      }),
    );

    const pageFirst = await service.listPublishedArticles({ limit: 10, page: 1 });
    const pageSecond = await service.listPublishedArticles({ limit: 10, page: 1 });
    expect(pageFirst.data).toHaveLength(1);
    expect(pageSecond.data).toHaveLength(1);
    expect(offsetCalls).toBe(1);

    // Search query bypasses cache
    await service.listPublishedArticles({ limit: 10, page: 1, q: 'Genset' });
    expect(offsetCalls).toBe(2);

    // Default first cursor page caches too
    await service.listPublishedArticles({ limit: 10 });
    await service.listPublishedArticles({ limit: 10 });
    expect(cursorCalls).toBe(1);

    // Admin write invalidates articles tag
    await service.createArticle(
      adminActor,
      CreateArticleBodySchema.parse({
        title: 'Perawatan Berkala Genset',
        contentMd: 'Body text 2',
        isPublished: true,
      }),
    );
    const afterCreate = await service.listPublishedArticles({ limit: 10, page: 1 });
    expect(afterCreate.data).toHaveLength(2);
    expect(offsetCalls).toBe(3);
  });

  test('regions service caches provinces, children, and detail lookups', async () => {
    const cache = new TagAwareMemoryCache();
    const rows: RegionRow[] = [
      { code: '31', name: 'DKI JAKARTA', level: 1, parentCode: null },
      { code: '31.71', name: 'KOTA ADM. JAKARTA PUSAT', level: 2, parentCode: '31' },
    ];

    let listCalls = 0;
    let findByCodeCalls = 0;
    const repo: RegionsRepository = {
      list: async (filter) => {
        listCalls += 1;
        return rows.filter(
          (r) =>
            r.level === filter.level &&
            (filter.parentCode === undefined || r.parentCode === filter.parentCode),
        );
      },
      findByCode: async (code) => {
        findByCodeCalls += 1;
        return rows.find((r) => r.code === code) ?? null;
      },
      findByCodes: async (codes) => rows.filter((r) => codes.includes(r.code)),
      search: async () => rows,
    };

    const service = createRegionsService(repo, cache);

    const p1 = await service.listAllProvinces();
    const p2 = await service.listAllProvinces();
    expect(p1).toHaveLength(1);
    expect(p2).toHaveLength(1);
    expect(listCalls).toBe(1);

    // Search query bypasses cache
    await service.listAllProvinces({ q: 'JAKARTA' });
    expect(listCalls).toBe(2);

    const c1 = await service.listAllChildren('31');
    const c2 = await service.listAllChildren('31');
    expect(c1).toHaveLength(1);
    expect(c2).toHaveLength(1);
    expect(listCalls).toBe(3);
    expect(findByCodeCalls).toBe(1);

    const d1 = await service.getRegion('31.71');
    const d2 = await service.getRegion('31.71');
    expect(d1.ancestors).toHaveLength(1);
    expect(d2.ancestors).toHaveLength(1);
    expect(findByCodeCalls).toBe(2);
  });
});
