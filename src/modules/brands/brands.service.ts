import { z } from '@hono/zod-openapi';
import type { BrandRow } from '@/db/schema/brands.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { noopCache, type ResponseCache } from '@/lib/cache/cache.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import { slugify } from '@/lib/shared/slug.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import {
  type Brand,
  BrandSchema,
  type BrandSelectOption,
  BrandSelectOptionSchema,
  type CreateBrandBody,
  type ListAdminBrandsQuery,
  type ListPublicBrandsQuery,
  type UpdateBrandBody,
} from '@/modules/brands/brands.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { BrandScope, BrandsRepository } from '@/types/brands.types.ts';

const BRANDS_CACHE_TTL_SEC = 300;
const CachedBrandListSchema = z.array(BrandSchema);
const CachedBrandSelectListSchema = z.array(BrandSelectOptionSchema);

export interface BrandsService {
  listPublicBrands(query: ListPublicBrandsQuery): Promise<Brand[]>;
  selectPublicBrands(query: ListPublicBrandsQuery): Promise<BrandSelectOption[]>;
  getPublicBrandBySlug(slug: string): Promise<Brand>;
  listAdminBrands(actor: AuthUser, query: ListAdminBrandsQuery): Promise<CursorPage<Brand>>;
  getAdminBrandById(actor: AuthUser, id: string): Promise<Brand>;
  createBrand(actor: AuthUser, input: CreateBrandBody): Promise<Brand>;
  updateBrand(actor: AuthUser, id: string, input: UpdateBrandBody): Promise<Brand>;
  deleteBrand(actor: AuthUser, id: string): Promise<void>;
}

function normalizeScope(raw: string): BrandScope {
  if (raw === 'equipment' || raw === 'sparepart' || raw === 'both') return raw;
  return 'both';
}

export function serializeBrand(row: BrandRow): Brand {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    scope: normalizeScope(row.scope),
    logoUrl: row.logoUrl,
    description: row.description,
    sortOrder: row.sortOrder,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createBrandsService(
  brandsRepo: BrandsRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
    readonly cache?: ResponseCache;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): BrandsService {
  const revalidator = options.revalidator ?? revalidateNotifier;
  const cache = options.cache ?? noopCache;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;

  return {
    async listPublicBrands(query: ListPublicBrandsQuery): Promise<Brand[]> {
      const cacheKey = query.q === undefined ? `brands:public:${query.scope ?? 'all'}` : null;
      if (cacheKey !== null) {
        const cached = await cache.getJson(cacheKey, CachedBrandListSchema);
        if (cached !== null) {
          return cached;
        }
      }
      const cacheTags = ['brands'] as const;
      const tagSnapshot = cacheKey !== null ? await cache.snapshotTags(cacheTags) : undefined;

      const rows = await brandsRepo.listPublic({
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      });
      const result = rows.map((row) => publicView(serializeBrand(row)));
      if (cacheKey !== null) {
        await cache.setJson(cacheKey, result, BRANDS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      }
      return result;
    },

    async selectPublicBrands(query: ListPublicBrandsQuery): Promise<BrandSelectOption[]> {
      const cacheKey = query.q === undefined ? `brands:select:${query.scope ?? 'all'}` : null;
      if (cacheKey !== null) {
        const cached = await cache.getJson(cacheKey, CachedBrandSelectListSchema);
        if (cached !== null) {
          return cached;
        }
      }
      const cacheTags = ['brands'] as const;
      const tagSnapshot = cacheKey !== null ? await cache.snapshotTags(cacheTags) : undefined;

      const rows = await brandsRepo.listPublic({
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      });
      const result = rows.map((row) => ({
        value: row.id,
        label: row.name,
        slug: row.slug,
        scope: normalizeScope(row.scope),
        logoUrl: row.logoUrl,
      }));
      if (cacheKey !== null) {
        await cache.setJson(cacheKey, result, BRANDS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      }
      return result;
    },

    async getPublicBrandBySlug(slug: string): Promise<Brand> {
      const cacheKey = `brand:detail:${slug}`;
      const cached = await cache.getJson(cacheKey, BrandSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = ['brands'] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const found = await brandsRepo.findActiveBySlug(slug);
      if (found === null) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }
      const result = publicView(serializeBrand(found));
      await cache.setJson(cacheKey, result, BRANDS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return result;
    },

    async listAdminBrands(
      actor: AuthUser,
      query: ListAdminBrandsQuery,
    ): Promise<CursorPage<Brand>> {
      assertAdminUser(actor);

      const filters = {
        ...(query.scope !== undefined ? { scope: query.scope } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          brandsRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          brandsRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeBrand,
      });
    },

    async getAdminBrandById(actor: AuthUser, id: string): Promise<Brand> {
      assertAdminUser(actor);

      const found = await brandsRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }
      return serializeBrand(found);
    },

    async createBrand(actor: AuthUser, input: CreateBrandBody): Promise<Brand> {
      assertAdminUser(actor);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const resolvedSlug = input.slug ?? slugify(input.name, 64);
      if (resolvedSlug === 'select') {
        throw new ValidationError('Brand slug is reserved', [
          { field: 'slug', message: 'Slug "select" is reserved; provide a custom slug' },
        ]);
      }

      const created = await brandsRepo.create({
        id: generateId(),
        name: input.name,
        slug: resolvedSlug,
        scope: input.scope,
        logoUrl: input.logoUrl ?? null,
        description: input.description ?? null,
        sortOrder: input.sortOrder,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await revalidator.notify(['brands', 'products']);
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'brands',
        resourceId: created.id,
        resourceLabel: created.name,
        metadata: { slug: created.slug, scope: created.scope },
      });
      return serializeBrand(created);
    },

    async updateBrand(actor: AuthUser, id: string, input: UpdateBrandBody): Promise<Brand> {
      assertAdminUser(actor);

      const existing = await brandsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }

      if (
        input.scope !== undefined &&
        input.scope !== 'both' &&
        input.scope !== existing.scope &&
        brandsRepo.hasLinkedProductWithDifferentType !== undefined
      ) {
        const hasIncompatible = await brandsRepo.hasLinkedProductWithDifferentType(id, input.scope);
        if (hasIncompatible) {
          throw new ConflictError(
            `Cannot narrow brand scope to "${input.scope}" while linked products of another type exist`,
            'BRAND_SCOPE_MISMATCH',
          );
        }
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const updated = await brandsRepo.updateById(id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }

      await revalidator.notify(['brands', 'products']);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'brands',
        resourceId: updated.id,
        resourceLabel: updated.name,
        changes: computeAuditDiff(existing, updated),
      });
      return serializeBrand(updated);
    },

    async deleteBrand(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await brandsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }

      await brandsRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['brands', 'products']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'brands',
        resourceId: existing.id,
        resourceLabel: existing.name,
        metadata: { slug: existing.slug },
      });
    },
  };
}
