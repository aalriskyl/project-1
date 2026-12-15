import { and, asc, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { type BrandRow, brands } from '@/db/schema/brands.ts';
import { products } from '@/db/schema/products.ts';
import { escapeLikePattern } from '@/lib/api/search.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminBrandsFilter,
  BrandsRepository,
  CreateBrandRecord,
  UpdateBrandRecord,
} from '@/types/brands.types.ts';

export function createBrandsRepository(db: Database): BrandsRepository {
  function buildAdminFilterConditions(params: AdminBrandsFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(brands, params.status),
      ...buildDateRangeConditions(brands.createdAt, params),
    ];
    if (params.scope !== undefined) {
      conditions.push(eq(brands.scope, params.scope));
    }
    if (params.query !== undefined) {
      const pattern = `%${escapeLikePattern(params.query)}%`;
      const searchCond = or(ilike(brands.name, pattern), ilike(brands.slug, pattern));
      if (searchCond !== undefined) conditions.push(searchCond);
    }
    return conditions;
  }

  return {
    async listPublic({ scope, query, limit = 500 }): Promise<readonly BrandRow[]> {
      const conditions: SQL[] = [...activeRecordConditions(brands)];
      if (scope !== undefined) {
        conditions.push(inArray(brands.scope, [scope, 'both']));
      }
      if (query !== undefined) {
        const pattern = `%${escapeLikePattern(query)}%`;
        const searchCond = or(ilike(brands.name, pattern), ilike(brands.slug, pattern));
        if (searchCond !== undefined) conditions.push(searchCond);
      }

      return db
        .select()
        .from(brands)
        .where(and(...conditions))
        .orderBy(asc(brands.sortOrder), asc(brands.name), asc(brands.id))
        .limit(limit);
    },

    async listAdminCursor({
      limit,
      cursor,
      scope,
      query,
      status,
      createdFrom,
      createdTo,
    }): Promise<readonly BrandRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(scope !== undefined ? { scope } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(brands.createdAt, brands.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(brands)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(brands.createdAt), desc(brands.id))
        .limit(limit);
    },

    async listAdminOffset({ limit, offset, scope, query, status, createdFrom, createdTo }) {
      const conditions = buildAdminFilterConditions({
        ...(scope !== undefined ? { scope } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(brands)
          .where(whereClause)
          .orderBy(desc(brands.createdAt), desc(brands.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(brands)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<BrandRow | null> {
      const [row] = await db.select().from(brands).where(eq(brands.id, id)).limit(1);
      return row ?? null;
    },

    async findByIds(ids: readonly string[]): Promise<readonly BrandRow[]> {
      if (ids.length === 0) return [];
      return db
        .select()
        .from(brands)
        .where(inArray(brands.id, [...ids]));
    },

    async findActiveBySlug(slug: string): Promise<BrandRow | null> {
      const [row] = await db
        .select()
        .from(brands)
        .where(and(eq(brands.slug, slug), ...activeRecordConditions(brands)))
        .limit(1);
      return row ?? null;
    },

    async create(input: CreateBrandRecord): Promise<BrandRow> {
      try {
        return await withMediaMutation(db, 'brands', input.id, async (tx) => {
          const [created] = await tx
            .insert(brands)
            .values({
              id: input.id,
              name: input.name,
              slug: input.slug,
              scope: input.scope,
              logoUrl: input.logoUrl,
              description: input.description,
              sortOrder: input.sortOrder,
              isActive: input.isActive,
              deletedAt: input.deletedAt ?? null,
              createdBy: input.createdBy ?? null,
              updatedBy: input.updatedBy ?? input.createdBy ?? null,
            })
            .returning();

          if (created === undefined) {
            throw new Error('Failed to insert brand');
          }
          return created;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError('A brand with this slug already exists', 'SLUG_ALREADY_EXISTS');
        }
        throw err;
      }
    },

    async updateById(id: string, patch: UpdateBrandRecord): Promise<BrandRow | null> {
      try {
        return await withMediaMutation(db, 'brands', id, async (tx) => {
          const [updated] = await tx
            .update(brands)
            .set({
              ...patch,
              updatedAt: new Date(),
            })
            .where(eq(brands.id, id))
            .returning();

          if (updated === undefined) {
            return null;
          }
          // Keep denormalized products.brand_slug synchronized when a brand's slug changes.
          if (patch.slug !== undefined) {
            await tx
              .update(products)
              .set({ brandSlug: updated.slug, updatedAt: new Date() })
              .where(eq(products.brandId, id));
          }
          return updated;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError('A brand with this slug already exists', 'SLUG_ALREADY_EXISTS');
        }
        throw err;
      }
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'brands', id, async (tx) => {
        const [row] = await tx
          .update(brands)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(brands.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },

    async hasLinkedProductWithDifferentType(
      brandId: string,
      allowedType: 'equipment' | 'sparepart',
    ): Promise<boolean> {
      const [row] = await db
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.brandId, brandId),
            isNull(products.deletedAt),
            ne(products.productType, allowedType),
          ),
        )
        .limit(1);
      return row !== undefined;
    },
  };
}
