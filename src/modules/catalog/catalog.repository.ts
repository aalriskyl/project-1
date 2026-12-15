import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '@/db/client.ts';
import { articles } from '@/db/schema/articles.ts';
import { type CategoryRow, categories } from '@/db/schema/categories.ts';
import { products } from '@/db/schema/products.ts';
import {
  activeRecordConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import { buildFuzzyRelevanceScoreSql, buildFuzzySearchCondition } from '@/lib/api/search.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminCategoriesFilter,
  CatalogRepository,
  CategoryWithParentRow,
  CreateCategoryRecord,
  UpdateCategoryRecord,
} from '@/types/catalog.types.ts';

export function createCatalogRepository(db: Database): CatalogRepository {
  const parentCategory = alias(categories, 'parent_category');
  const categorySearchTarget = sql`(${categories.name} || ' ' || ${categories.slug} || ' ' || coalesce(${categories.description}, ''))`;

  const categoryWithParentColumns = {
    id: categories.id,
    parentId: categories.parentId,
    name: categories.name,
    slug: categories.slug,
    description: categories.description,
    metaTitle: categories.metaTitle,
    metaDescription: categories.metaDescription,
    focusKeyword: categories.focusKeyword,
    canonicalUrl: categories.canonicalUrl,
    noIndex: categories.noIndex,
    ogImageUrl: categories.ogImageUrl,
    imageUrl: categories.imageUrl,
    bannerImageUrl: categories.bannerImageUrl,
    specSchema: categories.specSchema,
    sortOrder: categories.sortOrder,
    isActive: categories.isActive,
    createdAt: categories.createdAt,
    updatedAt: categories.updatedAt,
    deletedAt: categories.deletedAt,
    createdBy: categories.createdBy,
    updatedBy: categories.updatedBy,
    parentName: parentCategory.name,
    parentSlug: parentCategory.slug,
    parentIsActive: parentCategory.isActive,
    parentDeletedAt: parentCategory.deletedAt,
    parentSpecSchema: parentCategory.specSchema,
  } satisfies Record<keyof CategoryWithParentRow, unknown>;

  function buildAdminFilterConditions(params: AdminCategoriesFilter): SQL[] {
    const conditions: SQL[] = buildStatusFilterConditions(categories, params.status);
    if (params.parentId !== undefined) {
      conditions.push(eq(categories.parentId, params.parentId));
    } else if (params.rootOnly === true) {
      conditions.push(isNull(categories.parentId));
    } else if (params.rootOnly === false) {
      conditions.push(isNotNull(categories.parentId));
    }
    if (params.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({ targetSql: categorySearchTarget, query: params.query }),
      );
    }
    return conditions;
  }

  const MAX_ACTIVE_CATEGORIES = 500;
  // Standard XML sitemaps cap each file at 50,000 URLs; bound DB reads & memory usage.
  const MAX_SITEMAP_ENTRIES = 50_000;

  return {
    async listActive(filter?: {
      readonly query?: string;
      readonly parentId?: string;
      readonly rootOnly?: boolean;
    }): Promise<readonly CategoryWithParentRow[]> {
      const conditions: SQL[] = [...activeRecordConditions(categories)];
      const parentActiveCond = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      if (parentActiveCond !== undefined) {
        conditions.push(parentActiveCond);
      }
      if (filter?.parentId !== undefined) {
        conditions.push(eq(categories.parentId, filter.parentId));
      } else if (filter?.rootOnly === true) {
        conditions.push(isNull(categories.parentId));
      } else if (filter?.rootOnly === false) {
        conditions.push(isNotNull(categories.parentId));
      }
      if (filter?.query !== undefined) {
        conditions.push(
          buildFuzzySearchCondition({ targetSql: categorySearchTarget, query: filter.query }),
        );
      }

      return db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(and(...conditions))
        .orderBy(
          ...(filter?.query !== undefined
            ? [desc(buildFuzzyRelevanceScoreSql(categorySearchTarget, filter.query))]
            : []),
          asc(categories.sortOrder),
          asc(categories.name),
          asc(categories.id),
        )
        .limit(MAX_ACTIVE_CATEGORIES);
    },

    async listAdminCursor({
      limit,
      cursor,
      query,
      status,
      parentId,
      rootOnly,
    }): Promise<readonly CategoryWithParentRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(rootOnly !== undefined ? { rootOnly } : {}),
      });
      const cursorCond = buildDescCursorCondition(categories.createdAt, categories.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(categories.createdAt), desc(categories.id))
        .limit(limit);
    },

    async listAdminOffset({ limit, offset, query, status, parentId, rootOnly }) {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(rootOnly !== undefined ? { rootOnly } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select(categoryWithParentColumns)
          .from(categories)
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(whereClause)
          .orderBy(desc(categories.createdAt), desc(categories.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(categories)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<CategoryWithParentRow | null> {
      const [row] = await db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(eq(categories.id, id))
        .limit(1);
      return row ?? null;
    },

    async findByIds(ids: readonly string[]): Promise<readonly CategoryWithParentRow[]> {
      if (ids.length === 0) {
        return [];
      }
      return db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(inArray(categories.id, [...ids]));
    },

    async findActiveBySlug(slug: string): Promise<CategoryWithParentRow | null> {
      const [row] = await db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(
          and(
            eq(categories.slug, slug),
            eq(categories.isActive, true),
            isNull(categories.deletedAt),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async listActiveChildren(parentId: string): Promise<readonly CategoryWithParentRow[]> {
      return db
        .select(categoryWithParentColumns)
        .from(categories)
        .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
        .where(
          and(
            eq(categories.parentId, parentId),
            eq(categories.isActive, true),
            isNull(categories.deletedAt),
          ),
        )
        .orderBy(asc(categories.sortOrder), asc(categories.name), asc(categories.id));
    },

    async hasNonDeletedChildren(parentId: string): Promise<boolean> {
      const [child] = await db
        .select({ id: categories.id })
        .from(categories)
        .where(
          and(
            eq(categories.parentId, parentId),
            eq(categories.isActive, true),
            isNull(categories.deletedAt),
          ),
        )
        .limit(1);
      return child !== undefined;
    },

    async hasAnyChildren(parentId: string): Promise<boolean> {
      const [child] = await db
        .select({ id: categories.id })
        .from(categories)
        .where(eq(categories.parentId, parentId))
        .limit(1);
      return child !== undefined;
    },

    async hasNonDeletedProducts(categoryId: string): Promise<boolean> {
      const [product] = await db
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.categoryId, categoryId),
            eq(products.isActive, true),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);
      return product !== undefined;
    },

    async create(input: CreateCategoryRecord): Promise<CategoryRow> {
      try {
        return await withMediaMutation(db, 'categories', input.id, async (tx) => {
          const [created] = await tx
            .insert(categories)
            .values({
              id: input.id,
              parentId: input.parentId,
              name: input.name,
              slug: input.slug,
              description: input.description,
              metaTitle: input.metaTitle,
              metaDescription: input.metaDescription,
              focusKeyword: input.focusKeyword,
              canonicalUrl: input.canonicalUrl,
              noIndex: input.noIndex,
              ogImageUrl: input.ogImageUrl,
              imageUrl: input.imageUrl,
              bannerImageUrl: input.bannerImageUrl,
              specSchema: input.specSchema,
              sortOrder: input.sortOrder,
              isActive: input.isActive,
              deletedAt: input.deletedAt ?? null,
              createdBy: input.createdBy ?? null,
              updatedBy: input.updatedBy ?? input.createdBy ?? null,
            })
            .returning();

          if (created === undefined) {
            throw new Error('Failed to insert category');
          }
          return created;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'A category with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateById(id: string, patch: UpdateCategoryRecord): Promise<CategoryRow | null> {
      try {
        return await withMediaMutation(db, 'categories', id, async (tx) => {
          if (patch.isActive === false) {
            const [child] = await tx
              .select({ id: categories.id })
              .from(categories)
              .where(
                and(
                  eq(categories.parentId, id),
                  eq(categories.isActive, true),
                  isNull(categories.deletedAt),
                ),
              )
              .limit(1);
            if (child !== undefined) {
              throw new ConflictError(
                'Cannot deactivate a category that still has active subcategories',
                'CATEGORY_HAS_CHILDREN',
              );
            }
            const [product] = await tx
              .select({ id: products.id })
              .from(products)
              .where(
                and(
                  eq(products.categoryId, id),
                  eq(products.isActive, true),
                  isNull(products.deletedAt),
                ),
              )
              .limit(1);
            if (product !== undefined) {
              throw new ConflictError(
                'Cannot deactivate a category that still has active assigned products',
                'CATEGORY_HAS_PRODUCTS',
              );
            }
          }
          const [updated] = await tx
            .update(categories)
            .set({
              ...patch,
              updatedAt: new Date(),
            })
            .where(eq(categories.id, id))
            .returning();
          return updated ?? null;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'A category with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'categories', id, async (tx) => {
        const [child] = await tx
          .select({ id: categories.id })
          .from(categories)
          .where(
            and(
              eq(categories.parentId, id),
              eq(categories.isActive, true),
              isNull(categories.deletedAt),
            ),
          )
          .limit(1);
        if (child !== undefined) {
          throw new ConflictError(
            'Cannot delete a category that still has subcategories',
            'CATEGORY_HAS_CHILDREN',
          );
        }
        const [product] = await tx
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              eq(products.categoryId, id),
              eq(products.isActive, true),
              isNull(products.deletedAt),
            ),
          )
          .limit(1);
        if (product !== undefined) {
          throw new ConflictError(
            'Cannot delete a category that still has assigned products',
            'CATEGORY_HAS_PRODUCTS',
          );
        }
        const [row] = await tx
          .update(categories)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(categories.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },

    async bulkUpdateByIds(ids, patch, now) {
      if (ids.length === 0) {
        return [];
      }
      try {
        return await db.transaction(async (tx) => {
          const idList = [...ids];
          const existing = await tx
            .select({ id: categories.id, parentId: categories.parentId })
            .from(categories)
            .where(inArray(categories.id, idList));
          if (existing.length !== idList.length) {
            throw new NotFoundError('One or more categories were not found', 'CATEGORY_NOT_FOUND');
          }

          if (patch.isActive === true) {
            const idSet = new Set(idList);
            const externalParentIds = [
              ...new Set(
                existing
                  .map((c) => c.parentId)
                  .filter((pid): pid is string => pid !== null && !idSet.has(pid)),
              ),
            ];
            if (externalParentIds.length > 0) {
              const parents = await tx
                .select({
                  id: categories.id,
                  isActive: categories.isActive,
                  deletedAt: categories.deletedAt,
                })
                .from(categories)
                .where(inArray(categories.id, externalParentIds));
              if (
                parents.length !== externalParentIds.length ||
                parents.some((p) => !p.isActive || p.deletedAt !== null)
              ) {
                throw new ConflictError(
                  'Cannot activate a subcategory whose parent category is inactive',
                  'PARENT_CATEGORY_NOT_FOUND',
                );
              }
            }
          }

          if (patch.isActive === false) {
            const [activeChild] = await tx
              .select({ id: categories.id })
              .from(categories)
              .where(
                and(
                  inArray(categories.parentId, idList),
                  notInArray(categories.id, idList),
                  eq(categories.isActive, true),
                  isNull(categories.deletedAt),
                ),
              )
              .limit(1);
            if (activeChild !== undefined) {
              throw new ConflictError(
                'Cannot deactivate a category that still has active subcategories outside this batch',
                'CATEGORY_HAS_CHILDREN',
              );
            }

            const [activeProduct] = await tx
              .select({ id: products.id })
              .from(products)
              .where(
                and(
                  inArray(products.categoryId, idList),
                  eq(products.isActive, true),
                  isNull(products.deletedAt),
                ),
              )
              .limit(1);
            if (activeProduct !== undefined) {
              throw new ConflictError(
                'Cannot deactivate a category that still has active assigned products',
                'CATEGORY_HAS_PRODUCTS',
              );
            }
          }

          return tx
            .update(categories)
            .set({
              ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
              ...(patch.isActive !== undefined
                ? {
                    isActive: patch.isActive,
                    deletedAt: patch.isActive
                      ? null
                      : sql`coalesce(${categories.deletedAt}, ${now})`,
                  }
                : {}),
              ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
              updatedAt: now,
            })
            .where(inArray(categories.id, idList))
            .returning({ id: categories.id, slug: categories.slug });
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An active category with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async bulkSoftDeleteByIds(ids, now, updatedBy) {
      return this.bulkUpdateByIds(
        ids,
        { isActive: false, ...(updatedBy !== undefined ? { updatedBy } : {}) },
        now,
      );
    },

    async listSitemapIndex() {
      const parentActiveCategoryCond = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      const [categoryRows, productRows, articleRows] = await Promise.all([
        db
          .select({
            slug: categories.slug,
            updatedAt: categories.updatedAt,
            imageUrl: sql<
              string | null
            >`coalesce(${categories.ogImageUrl}, ${categories.imageUrl}, ${categories.bannerImageUrl})`,
          })
          .from(categories)
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(
            and(
              isNull(categories.deletedAt),
              eq(categories.isActive, true),
              eq(categories.noIndex, false),
              parentActiveCategoryCond,
            ),
          )
          .orderBy(asc(categories.sortOrder), asc(categories.id))
          .limit(MAX_SITEMAP_ENTRIES),
        db
          .select({
            slug: products.slug,
            updatedAt: products.updatedAt,
            imageUrl: sql<
              string | null
            >`coalesce(${products.ogImageUrl}, ${products.primaryImageUrl})`,
          })
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
          .where(
            and(
              isNull(products.deletedAt),
              eq(products.isActive, true),
              eq(products.noIndex, false),
              isNull(categories.deletedAt),
              eq(categories.isActive, true),
              parentActiveCategoryCond,
            ),
          )
          .orderBy(desc(products.createdAt), desc(products.id))
          .limit(MAX_SITEMAP_ENTRIES),
        db
          .select({
            slug: articles.slug,
            updatedAt: articles.updatedAt,
            imageUrl: sql<
              string | null
            >`coalesce(${articles.ogImageUrl}, ${articles.coverImageUrl})`,
          })
          .from(articles)
          .where(
            and(
              isNull(articles.deletedAt),
              eq(articles.isActive, true),
              eq(articles.isPublished, true),
              eq(articles.noIndex, false),
            ),
          )
          .orderBy(desc(articles.publishedAt), desc(articles.id))
          .limit(MAX_SITEMAP_ENTRIES),
      ]);

      return {
        categories: categoryRows,
        products: productRows,
        articles: articleRows,
      };
    },

    async listSitemapPage(type, cursor, limit) {
      const parentActiveCategoryCond = or(
        isNull(categories.parentId),
        and(eq(parentCategory.isActive, true), isNull(parentCategory.deletedAt)),
      );
      const rows =
        type === 'category'
          ? await db
              .select({
                slug: categories.slug,
                updatedAt: categories.updatedAt,
                imageUrl: sql<
                  string | null
                >`coalesce(${categories.ogImageUrl}, ${categories.imageUrl}, ${categories.bannerImageUrl})`,
              })
              .from(categories)
              .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
              .where(
                and(
                  isNull(categories.deletedAt),
                  eq(categories.isActive, true),
                  eq(categories.noIndex, false),
                  parentActiveCategoryCond,
                  cursor === undefined ? undefined : gt(categories.slug, cursor),
                ),
              )
              .orderBy(asc(categories.slug))
              .limit(limit + 1)
          : type === 'product'
            ? await db
                .select({
                  slug: products.slug,
                  updatedAt: products.updatedAt,
                  imageUrl: sql<
                    string | null
                  >`coalesce(${products.ogImageUrl}, ${products.primaryImageUrl})`,
                })
                .from(products)
                .innerJoin(categories, eq(products.categoryId, categories.id))
                .leftJoin(parentCategory, eq(categories.parentId, parentCategory.id))
                .where(
                  and(
                    isNull(products.deletedAt),
                    eq(products.isActive, true),
                    eq(products.noIndex, false),
                    isNull(categories.deletedAt),
                    eq(categories.isActive, true),
                    parentActiveCategoryCond,
                    cursor === undefined ? undefined : gt(products.slug, cursor),
                  ),
                )
                .orderBy(asc(products.slug))
                .limit(limit + 1)
            : await db
                .select({
                  slug: articles.slug,
                  updatedAt: articles.updatedAt,
                  imageUrl: sql<
                    string | null
                  >`coalesce(${articles.ogImageUrl}, ${articles.coverImageUrl})`,
                })
                .from(articles)
                .where(
                  and(
                    isNull(articles.deletedAt),
                    eq(articles.isActive, true),
                    eq(articles.isPublished, true),
                    eq(articles.noIndex, false),
                    cursor === undefined ? undefined : gt(articles.slug, cursor),
                  ),
                )
                .orderBy(asc(articles.slug))
                .limit(limit + 1);

      const hasMore = rows.length > limit;
      const entries = hasMore ? rows.slice(0, limit) : rows;
      return { type, entries, nextCursor: hasMore ? (entries.at(-1)?.slug ?? null) : null };
    },
  };
}
