import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { alias } from 'drizzle-orm/pg-core';
import { brands } from '@/db/schema/brands.ts';
import { categories } from '@/db/schema/categories.ts';
import { type ProductRow, productSpareparts, products } from '@/db/schema/products.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  coalesceTimestamp,
  extractPostgresError,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import {
  buildFuzzySearchCondition,
  escapeLikePattern,
  expandSearchText,
} from '@/lib/api/search.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type { ProductSpecFilter } from '@/modules/products/products.schema.ts';

import type {
  CreateProductRecord,
  ListAdminProductsFilter,
  ListPublicProductsFilter,
  ProductCardRow,
  ProductSparepartCardRow,
  ProductsRepository,
  UpdateProductRecord,
} from '@/types/products.types.ts';

function mapUniqueViolation(err: unknown): never {
  const pgErr = extractPostgresError(err);
  if (pgErr !== null && pgErr.code === '23505') {
    if (pgErr.constraint_name?.includes('sku')) {
      throw new ConflictError('A product with this SKU already exists', 'SKU_ALREADY_EXISTS');
    }
    throw new ConflictError('A product with this slug already exists', 'SLUG_ALREADY_EXISTS');
  }
  throw err;
}

export function createProductsRepository(db: Database): ProductsRepository {
  const productSearchTarget = sql`(${products.name} || ' ' || coalesce(${products.sku}, '') || ' ' || coalesce(${products.brandSlug}, ''))`;

  const buildRelevanceScoreSql = (query: string): SQL<number> => {
    const expanded = expandSearchText(query);
    return sql<number>`round((ts_rank_cd(${products.searchVector}, websearch_to_tsquery('simple', ${expanded})) + extensions.word_similarity(${expanded}, ${productSearchTarget}))::numeric, 6)::double precision`;
  };

  const cardColumns = {
    id: products.id,
    categoryId: products.categoryId,
    categoryName: categories.name,
    categorySlug: categories.slug,
    brandId: products.brandId,
    brandName: brands.name,
    brandLogoUrl: brands.logoUrl,
    brandSlug: products.brandSlug,
    name: products.name,
    slug: products.slug,
    sku: products.sku,
    productType: products.productType,
    priceIdr: products.priceIdr,
    requiresQuote: products.requiresQuote,
    stock: products.stock,
    isFeatured: products.isFeatured,
    isActive: products.isActive,
    deletedAt: products.deletedAt,
    createdBy: products.createdBy,
    updatedBy: products.updatedBy,
    primaryImageUrl: products.primaryImageUrl,
    brochureUrl: products.brochureUrl,
    ratingAvg: products.ratingAvg,
    reviewCount: products.reviewCount,
    createdAt: products.createdAt,
    updatedAt: products.updatedAt,
  } satisfies Record<keyof Omit<ProductCardRow, 'relevanceScore'>, unknown>;

  function buildSpecFilterCondition(specFilter: ProductSpecFilter): SQL {
    const { key } = specFilter;
    if (specFilter.op === 'gt') {
      return sql`(CASE WHEN jsonb_typeof(${products.specs} -> ${key}) = 'number' THEN (${products.specs} ->> ${key})::double precision END) > ${specFilter.value}`;
    }
    if (specFilter.op === 'gte') {
      return sql`(CASE WHEN jsonb_typeof(${products.specs} -> ${key}) = 'number' THEN (${products.specs} ->> ${key})::double precision END) >= ${specFilter.value}`;
    }
    if (specFilter.op === 'lt') {
      return sql`(CASE WHEN jsonb_typeof(${products.specs} -> ${key}) = 'number' THEN (${products.specs} ->> ${key})::double precision END) < ${specFilter.value}`;
    }
    if (specFilter.op === 'lte') {
      return sql`(CASE WHEN jsonb_typeof(${products.specs} -> ${key}) = 'number' THEN (${products.specs} ->> ${key})::double precision END) <= ${specFilter.value}`;
    }
    if (specFilter.op === 'contains') {
      const likeVal = `%${escapeLikePattern(specFilter.value)}%`;
      return sql`(jsonb_typeof(${products.specs} -> ${key}) = 'string' AND (${products.specs} ->> ${key}) ILIKE ${likeVal})`;
    }
    if (typeof specFilter.value === 'boolean') {
      // Containment `@>` preserves JSON boolean typing and hits `products_specs_gin_idx` (`jsonb_path_ops`).
      const containsJson = JSON.stringify({ [key]: specFilter.value });
      return sql`${products.specs} @> ${containsJson}::jsonb`;
    }
    if (typeof specFilter.value === 'number') {
      const rawLower = String(specFilter.value).toLowerCase();
      return sql`((CASE WHEN jsonb_typeof(${products.specs} -> ${key}) = 'number' THEN (${products.specs} ->> ${key})::double precision END) = ${specFilter.value} OR (jsonb_typeof(${products.specs} -> ${key}) = 'string' AND lower(${products.specs} ->> ${key}) = ${rawLower}))`;
    }
    const rawLower = specFilter.value.toLowerCase();
    return sql`(jsonb_typeof(${products.specs} -> ${key}) = 'string' AND lower(${products.specs} ->> ${key}) = ${rawLower})`;
  }

  function buildAdminFilterConditions(params: ListAdminProductsFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(products, params.status),
      ...buildDateRangeConditions(products.createdAt, params),
    ];
    if (params.categoryId !== undefined) {
      conditions.push(eq(products.categoryId, params.categoryId));
    }
    if (params.brandId !== undefined) {
      conditions.push(eq(products.brandId, params.brandId));
    }
    if (params.brandSlugs !== undefined && params.brandSlugs.length > 0) {
      if (params.brandSlugs.length === 1 && params.brandSlugs[0] !== undefined) {
        conditions.push(eq(products.brandSlug, params.brandSlugs[0]));
      } else {
        conditions.push(inArray(products.brandSlug, [...params.brandSlugs]));
      }
    }
    if (params.productType !== undefined) {
      conditions.push(eq(products.productType, params.productType));
    }
    if (params.isFeatured !== undefined) {
      conditions.push(eq(products.isFeatured, params.isFeatured));
    }
    if (params.requiresQuote !== undefined) {
      conditions.push(eq(products.requiresQuote, params.requiresQuote));
    }
    if (params.inStock === true) {
      conditions.push(gt(products.stock, 0));
    } else if (params.inStock === false) {
      conditions.push(eq(products.stock, 0));
    }
    if (params.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({
          targetSql: productSearchTarget,
          query: params.query,
          searchVector: sql`${products.searchVector}`,
        }),
      );
    }
    return conditions;
  }

  function buildPublicListPlan(filter: Omit<ListPublicProductsFilter, 'limit'>) {
    const parentCategory = alias(categories, 'parent_category');
    const conditions: SQL[] = [
      ...activeRecordConditions(products),
      ...activeRecordConditions(categories),
    ];
    const parentActiveCond = or(
      isNull(categories.parentId),
      and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
    );
    if (parentActiveCond !== undefined) {
      conditions.push(parentActiveCond);
    }

    const sort = filter.sort ?? 'newest';
    const relevanceScoreSql =
      sort === 'relevance' ? buildRelevanceScoreSql(filter.query ?? '') : undefined;

    if (filter.categorySlug !== undefined) {
      const catSlugCond = or(
        eq(categories.slug, filter.categorySlug),
        eq(parentCategory.slug, filter.categorySlug),
      );
      if (catSlugCond !== undefined) {
        conditions.push(catSlugCond);
      }
    } else if (filter.categoryId !== undefined) {
      const catIdCond = or(
        eq(categories.id, filter.categoryId),
        eq(categories.parentId, filter.categoryId),
      );
      if (catIdCond !== undefined) {
        conditions.push(catIdCond);
      }
    } else if (filter.categoryIds !== undefined) {
      if (filter.categoryIds.length === 0) {
        return null;
      }
      conditions.push(inArray(products.categoryId, [...filter.categoryIds]));
    }
    if (filter.brandId !== undefined) {
      conditions.push(eq(products.brandId, filter.brandId));
    }
    if (filter.brandSlugs !== undefined && filter.brandSlugs.length > 0) {
      if (filter.brandSlugs.length === 1 && filter.brandSlugs[0] !== undefined) {
        conditions.push(eq(products.brandSlug, filter.brandSlugs[0]));
      } else {
        conditions.push(inArray(products.brandSlug, [...filter.brandSlugs]));
      }
    }
    if (filter.isFeatured !== undefined) {
      conditions.push(eq(products.isFeatured, filter.isFeatured));
    }
    if (filter.productType !== undefined) {
      conditions.push(eq(products.productType, filter.productType));
    }
    if (filter.requiresQuote !== undefined) {
      conditions.push(eq(products.requiresQuote, filter.requiresQuote));
    }
    if (filter.inStock === true) {
      conditions.push(gt(products.stock, 0));
    } else if (filter.inStock === false) {
      conditions.push(eq(products.stock, 0));
    }
    if (filter.minRating !== undefined) {
      conditions.push(gte(products.ratingAvg, filter.minRating.toFixed(2)));
    }
    if (filter.minPrice !== undefined) {
      conditions.push(gte(products.priceIdr, filter.minPrice));
    }
    if (filter.maxPrice !== undefined) {
      conditions.push(lte(products.priceIdr, filter.maxPrice));
    }
    if (filter.specFilters !== undefined) {
      for (const specFilter of filter.specFilters) {
        conditions.push(buildSpecFilterCondition(specFilter));
      }
    }
    if (filter.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({
          targetSql: productSearchTarget,
          query: filter.query,
          searchVector: sql`${products.searchVector}`,
        }),
      );
    }

    const orderByClauses =
      sort === 'price_asc'
        ? [asc(products.priceIdr), asc(products.id)]
        : sort === 'price_desc'
          ? [desc(products.priceIdr), desc(products.id)]
          : sort === 'rating_desc'
            ? [desc(products.ratingAvg), desc(products.reviewCount), desc(products.id)]
            : sort === 'relevance' && relevanceScoreSql !== undefined
              ? [desc(relevanceScoreSql), desc(products.id)]
              : [desc(products.createdAt), desc(products.id)];

    return { parentCategory, conditions, relevanceScoreSql, orderByClauses };
  }

  return {
    async listPublicCursor(filter: ListPublicProductsFilter): Promise<readonly ProductCardRow[]> {
      const plan = buildPublicListPlan(filter);
      if (plan === null) {
        return [];
      }
      const { parentCategory, conditions, relevanceScoreSql, orderByClauses } = plan;

      if (filter.cursor !== undefined) {
        let cursorCond: SQL | undefined;
        if (filter.cursor.sort === 'newest') {
          cursorCond = buildDescCursorCondition(products.createdAt, products.id, filter.cursor);
        } else if (filter.cursor.sort === 'price_asc') {
          cursorCond = or(
            gt(products.priceIdr, filter.cursor.priceIdr),
            and(eq(products.priceIdr, filter.cursor.priceIdr), gt(products.id, filter.cursor.id)),
          );
        } else if (filter.cursor.sort === 'price_desc') {
          cursorCond = or(
            lt(products.priceIdr, filter.cursor.priceIdr),
            and(eq(products.priceIdr, filter.cursor.priceIdr), lt(products.id, filter.cursor.id)),
          );
        } else if (filter.cursor.sort === 'relevance' && relevanceScoreSql !== undefined) {
          cursorCond = or(
            lt(relevanceScoreSql, filter.cursor.score),
            and(eq(relevanceScoreSql, filter.cursor.score), lt(products.id, filter.cursor.id)),
          );
        } else if (filter.cursor.sort === 'rating_desc') {
          cursorCond = or(
            lt(products.ratingAvg, filter.cursor.ratingAvg),
            and(
              eq(products.ratingAvg, filter.cursor.ratingAvg),
              lt(products.reviewCount, filter.cursor.reviewCount),
            ),
            and(
              eq(products.ratingAvg, filter.cursor.ratingAvg),
              eq(products.reviewCount, filter.cursor.reviewCount),
              lt(products.id, filter.cursor.id),
            ),
          );
        }
        if (cursorCond !== undefined) {
          conditions.push(cursorCond);
        }
      }

      return db
        .select(
          relevanceScoreSql !== undefined
            ? { ...cardColumns, relevanceScore: relevanceScoreSql }
            : cardColumns,
        )
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(
          brands,
          and(eq(products.brandId, brands.id), eq(brands.isActive, true), isNull(brands.deletedAt)),
        )
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(and(...conditions))
        .orderBy(...orderByClauses)
        .limit(filter.limit);
    },

    async listPublicOffset(filter) {
      const plan = buildPublicListPlan(filter);
      if (plan === null) {
        return { items: [], total: 0 };
      }
      const { parentCategory, conditions, relevanceScoreSql, orderByClauses } = plan;
      const whereClause = and(...conditions);

      const [items, countRows] = await Promise.all([
        db
          .select(
            relevanceScoreSql !== undefined
              ? { ...cardColumns, relevanceScore: relevanceScoreSql }
              : cardColumns,
          )
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(
            brands,
            and(
              eq(products.brandId, brands.id),
              eq(brands.isActive, true),
              isNull(brands.deletedAt),
            ),
          )
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(whereClause)
          .orderBy(...orderByClauses)
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async listAdminCursor({
      limit,
      cursor,
      query,
      status,
      categoryId,
      brandId,
      brandSlugs,
      productType,
      isFeatured,
      requiresQuote,
      inStock,
      createdFrom,
      createdTo,
    }): Promise<readonly ProductCardRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(brandId !== undefined ? { brandId } : {}),
        ...(brandSlugs !== undefined ? { brandSlugs } : {}),
        ...(productType !== undefined ? { productType } : {}),
        ...(isFeatured !== undefined ? { isFeatured } : {}),
        ...(requiresQuote !== undefined ? { requiresQuote } : {}),
        ...(inStock !== undefined ? { inStock } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(products.createdAt, products.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(cardColumns)
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(brands, eq(products.brandId, brands.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(products.createdAt), desc(products.id))
        .limit(limit);
    },

    async listAdminOffset({
      limit,
      offset,
      query,
      status,
      categoryId,
      brandId,
      brandSlugs,
      productType,
      isFeatured,
      requiresQuote,
      inStock,
      createdFrom,
      createdTo,
    }) {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(brandId !== undefined ? { brandId } : {}),
        ...(brandSlugs !== undefined ? { brandSlugs } : {}),
        ...(productType !== undefined ? { productType } : {}),
        ...(isFeatured !== undefined ? { isFeatured } : {}),
        ...(requiresQuote !== undefined ? { requiresQuote } : {}),
        ...(inStock !== undefined ? { inStock } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select(cardColumns)
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(brands, eq(products.brandId, brands.id))
          .where(whereClause)
          .orderBy(desc(products.createdAt), desc(products.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(products)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findActiveBySlug(slug: string): Promise<ProductRow | null> {
      const parentCategory = alias(categories, 'parent_category');
      const [row] = await db
        .select({ product: products })
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(
          and(
            eq(products.slug, slug),
            ...activeRecordConditions(products),
            ...activeRecordConditions(categories),
            or(
              isNull(categories.parentId),
              and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
            ),
          ),
        )
        .limit(1);
      return row?.product ?? null;
    },

    async findById(id: string): Promise<ProductRow | null> {
      const [row] = await db.select().from(products).where(eq(products.id, id)).limit(1);
      return row ?? null;
    },

    async findActiveByIds(ids: readonly string[]): Promise<readonly ProductRow[]> {
      if (ids.length === 0) return [];
      const parentCategory = alias(categories, 'parent_category');
      const rows = await db
        .select({ product: products })
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(
          and(
            inArray(products.id, [...ids]),
            ...activeRecordConditions(products),
            ...activeRecordConditions(categories),
            or(
              isNull(categories.parentId),
              and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
            ),
          ),
        );
      return rows.map((r) => r.product);
    },

    async findActiveBySlugs(slugs: readonly string[]): Promise<readonly ProductRow[]> {
      if (slugs.length === 0) return [];
      const parentCategory = alias(categories, 'parent_category');
      const rows = await db
        .select({ product: products })
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(
          and(
            inArray(products.slug, [...slugs]),
            ...activeRecordConditions(products),
            ...activeRecordConditions(categories),
            or(
              isNull(categories.parentId),
              and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
            ),
          ),
        );
      return rows.map((r) => r.product);
    },

    async findActiveCardsByIds(ids: readonly string[]): Promise<readonly ProductCardRow[]> {
      if (ids.length === 0) return [];
      const parentCategory = alias(categories, 'parent_category');
      const rows = await db
        .select(cardColumns)
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .leftJoin(
          brands,
          and(eq(products.brandId, brands.id), eq(brands.isActive, true), isNull(brands.deletedAt)),
        )
        .where(
          and(
            inArray(products.id, [...ids]),
            ...activeRecordConditions(products),
            ...activeRecordConditions(categories),
            or(
              isNull(categories.parentId),
              and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
            ),
          ),
        );
      const byId = new Map(rows.map((r) => [r.id, r]));
      return ids.flatMap((id) => {
        const match = byId.get(id);
        return match !== undefined ? [match] : [];
      });
    },

    async listRecommendations({
      categoryId,
      categoryIds,
      excludeProductId,
      limit,
    }): Promise<readonly ProductCardRow[]> {
      const parentCategory = alias(categories, 'parent_category');
      const baseConditions: SQL[] = [
        ...activeRecordConditions(products),
        ...activeRecordConditions(categories),
      ];
      const parentActive = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      if (parentActive !== undefined) baseConditions.push(parentActive);
      if (excludeProductId !== undefined) {
        baseConditions.push(ne(products.id, excludeProductId));
      }
      if (categoryIds !== undefined) {
        if (categoryIds.length === 0) {
          return [];
        }
        baseConditions.push(inArray(products.categoryId, [...categoryIds]));
      } else if (categoryId !== undefined) {
        baseConditions.push(eq(products.categoryId, categoryId));
      }

      return db
        .select(cardColumns)
        .from(products)
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .leftJoin(
          brands,
          and(eq(products.brandId, brands.id), eq(brands.isActive, true), isNull(brands.deletedAt)),
        )
        .where(and(...baseConditions))
        .orderBy(desc(products.isFeatured), desc(products.createdAt), desc(products.id))
        .limit(limit);
    },

    async listSparepartsCursor({
      parentProductId,
      limit,
      cursor,
      query,
    }): Promise<readonly ProductSparepartCardRow[]> {
      const parentCategory = alias(categories, 'parent_category');
      const conditions: SQL[] = [
        eq(productSpareparts.parentProductId, parentProductId),
        ...activeRecordConditions(products),
        ...activeRecordConditions(categories),
      ];
      const parentActive = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      if (parentActive !== undefined) conditions.push(parentActive);

      if (query !== undefined) {
        conditions.push(
          buildFuzzySearchCondition({
            targetSql: productSearchTarget,
            query,
            searchVector: sql`${products.searchVector}`,
          }),
        );
      }

      const cursorCond = buildDescCursorCondition(products.createdAt, products.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select({
          ...cardColumns,
          note: productSpareparts.note,
        })
        .from(productSpareparts)
        .innerJoin(products, eq(productSpareparts.sparepartProductId, products.id))
        .innerJoin(categories, eq(products.categoryId, categories.id))
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .leftJoin(
          brands,
          and(eq(products.brandId, brands.id), eq(brands.isActive, true), isNull(brands.deletedAt)),
        )
        .where(and(...conditions))
        .orderBy(desc(products.createdAt), desc(products.id))
        .limit(limit);
    },

    async listSparepartsOffset({ parentProductId, limit, offset, query }) {
      const parentCategory = alias(categories, 'parent_category');
      const conditions: SQL[] = [
        eq(productSpareparts.parentProductId, parentProductId),
        ...activeRecordConditions(products),
        ...activeRecordConditions(categories),
      ];
      const parentActive = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      if (parentActive !== undefined) conditions.push(parentActive);

      if (query !== undefined) {
        conditions.push(
          buildFuzzySearchCondition({
            targetSql: productSearchTarget,
            query,
            searchVector: sql`${products.searchVector}`,
          }),
        );
      }

      const whereClause = and(...conditions);

      const [items, countRows] = await Promise.all([
        db
          .select({
            ...cardColumns,
            note: productSpareparts.note,
          })
          .from(productSpareparts)
          .innerJoin(products, eq(productSpareparts.sparepartProductId, products.id))
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .leftJoin(
            brands,
            and(
              eq(products.brandId, brands.id),
              eq(brands.isActive, true),
              isNull(brands.deletedAt),
            ),
          )
          .where(whereClause)
          .orderBy(desc(products.createdAt), desc(products.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(productSpareparts)
          .innerJoin(products, eq(productSpareparts.sparepartProductId, products.id))
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async replaceSpareparts(parentProductId, items): Promise<readonly ProductSparepartCardRow[]> {
      await db.transaction(async (tx) => {
        // Serialize concurrent replacements for the same parent: without a row lock,
        // two admins on a product with no links both DELETE nothing and race the INSERT.
        await tx
          .select({ id: products.id })
          .from(products)
          .where(eq(products.id, parentProductId))
          .for('update')
          .limit(1);
        await tx
          .delete(productSpareparts)
          .where(eq(productSpareparts.parentProductId, parentProductId));

        if (items.length > 0) {
          await tx.insert(productSpareparts).values(
            items.map((item) => ({
              parentProductId,
              sparepartProductId: item.sparepartProductId,
              note: item.note ?? null,
            })),
          );
        }
      });

      return this.listSparepartsCursor({ parentProductId, limit: 50 });
    },

    async create(input: CreateProductRecord): Promise<ProductRow> {
      try {
        return await withMediaMutation(db, 'products', input.id, async (tx) => {
          const [created] = await tx
            .insert(products)
            .values({
              id: input.id,
              categoryId: input.categoryId,
              brandId: input.brandId,
              brandSlug: input.brandSlug,
              name: input.name,
              slug: input.slug,
              sku: input.sku,
              productType: input.productType,
              descriptionMd: input.descriptionMd,
              metaTitle: input.metaTitle,
              metaDescription: input.metaDescription,
              focusKeyword: input.focusKeyword,
              canonicalUrl: input.canonicalUrl,
              noIndex: input.noIndex,
              ogImageUrl: input.ogImageUrl,
              priceIdr: input.priceIdr,
              requiresQuote: input.requiresQuote,
              stock: input.stock,
              isFeatured: input.isFeatured,
              isActive: input.isActive,
              deletedAt: input.deletedAt ?? null,
              primaryImageUrl: input.primaryImageUrl,
              brochureUrl: input.brochureUrl,
              media: input.media,
              specs: input.specs,
              customSpecs: input.customSpecs,
              lengthCm: input.lengthCm,
              widthCm: input.widthCm,
              heightCm: input.heightCm,
              weightKg: input.weightKg,
              createdBy: input.createdBy ?? null,
              updatedBy: input.updatedBy ?? input.createdBy ?? null,
            })
            .returning();

          if (created === undefined) {
            throw new Error('Failed to insert product');
          }
          return created;
        });
      } catch (err) {
        return mapUniqueViolation(err);
      }
    },

    async updateById(id: string, patch: UpdateProductRecord): Promise<ProductRow | null> {
      try {
        return await withMediaMutation(db, 'products', id, async (tx) => {
          const [updated] = await tx
            .update(products)
            .set({
              ...patch,
              updatedAt: new Date(),
            })
            .where(eq(products.id, id))
            .returning();
          return updated ?? null;
        });
      } catch (err) {
        return mapUniqueViolation(err);
      }
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'products', id, async (tx) => {
        const [row] = await tx
          .update(products)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(products.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },

    async findByIds(ids: readonly string[]): Promise<readonly ProductRow[]> {
      if (ids.length === 0) {
        return [];
      }
      return db
        .select()
        .from(products)
        .where(inArray(products.id, [...ids]));
    },

    async bulkUpdateByIds(ids, patch, now) {
      if (ids.length === 0) {
        return [];
      }
      try {
        return await db.transaction(async (tx) => {
          const existing = await tx
            .select({ id: products.id })
            .from(products)
            .where(inArray(products.id, [...ids]));
          if (existing.length !== ids.length) {
            throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
          }

          return tx
            .update(products)
            .set({
              ...(patch.categoryId !== undefined ? { categoryId: patch.categoryId } : {}),
              ...(patch.brandId !== undefined ? { brandId: patch.brandId } : {}),
              ...(patch.brandSlug !== undefined ? { brandSlug: patch.brandSlug } : {}),
              ...(patch.productType !== undefined ? { productType: patch.productType } : {}),
              ...(patch.isFeatured !== undefined ? { isFeatured: patch.isFeatured } : {}),
              ...(patch.requiresQuote !== undefined ? { requiresQuote: patch.requiresQuote } : {}),
              ...(patch.brochureUrl !== undefined ? { brochureUrl: patch.brochureUrl } : {}),
              ...(patch.isActive !== undefined
                ? {
                    isActive: patch.isActive,
                    deletedAt: patch.isActive ? null : coalesceTimestamp(products.deletedAt, now),
                  }
                : {}),
              ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
              updatedAt: now,
            })
            .where(inArray(products.id, [...ids]))
            .returning({ id: products.id, slug: products.slug });
        });
      } catch (err) {
        mapUniqueViolation(err);
      }
    },

    async bulkUpdateBrochures(items, now, updatedBy) {
      if (items.length === 0) {
        return [];
      }
      const ids = items.map((item) => item.id);
      return db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: products.id })
          .from(products)
          .where(inArray(products.id, ids));
        if (existing.length !== ids.length) {
          throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
        }

        const cases = items.map(
          (item) => sql`WHEN ${products.id} = ${item.id} THEN ${item.brochureUrl}`,
        );
        const brochureCaseSql = sql<string | null>`CASE ${sql.join(cases, sql` `)} END`;

        return tx
          .update(products)
          .set({
            brochureUrl: brochureCaseSql,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: now,
          })
          .where(inArray(products.id, ids))
          .returning({ id: products.id, slug: products.slug });
      });
    },

    async bulkSoftDeleteByIds(ids, now, updatedBy) {
      if (ids.length === 0) {
        return [];
      }
      return db.transaction(async (tx) => {
        const existing = await tx
          .select({ id: products.id })
          .from(products)
          .where(inArray(products.id, [...ids]));
        if (existing.length !== ids.length) {
          throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
        }

        return tx
          .update(products)
          .set({
            isActive: false,
            deletedAt: coalesceTimestamp(products.deletedAt, now),
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: now,
          })
          .where(inArray(products.id, [...ids]))
          .returning({ id: products.id, slug: products.slug });
      });
    },
  };
}
