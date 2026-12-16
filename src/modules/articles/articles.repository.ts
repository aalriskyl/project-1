import { and, desc, eq, inArray, isNotNull, isNull, ne, type SQL, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { articles } from '@/db/schema/articles.ts';
import { users } from '@/db/schema/users.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  coalesceTimestamp,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import { buildFuzzySearchCondition } from '@/lib/api/search.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminArticlesFilter,
  ArticleDetailRow,
  ArticleSummaryRow,
  ArticlesRepository,
  CreateArticleRecord,
  UpdateArticleRecord,
} from '@/types/articles.types.ts';

export function createArticlesRepository(db: Database): ArticlesRepository {
  const articleSearchTarget = sql`(${articles.title} || ' ' || ${articles.slug} || ' ' || coalesce(${articles.excerpt}, ''))`;

  const summaryColumns = {
    id: articles.id,
    authorId: articles.authorId,
    authorName: users.displayName,
    title: articles.title,
    slug: articles.slug,
    excerpt: articles.excerpt,
    coverImageUrl: articles.coverImageUrl,
    metaTitle: articles.metaTitle,
    metaDescription: articles.metaDescription,
    focusKeyword: articles.focusKeyword,
    canonicalUrl: articles.canonicalUrl,
    noIndex: articles.noIndex,
    ogImageUrl: articles.ogImageUrl,
    tags: articles.tags,
    relatedProductIds: articles.relatedProductIds,
    isPublished: articles.isPublished,
    isActive: articles.isActive,
    publishedAt: articles.publishedAt,
    createdAt: articles.createdAt,
    updatedAt: articles.updatedAt,
    deletedAt: articles.deletedAt,
    createdBy: articles.createdBy,
    updatedBy: articles.updatedBy,
  };

  const detailColumns = {
    ...summaryColumns,
    contentMd: articles.contentMd,
  };

  function buildAdminFilterConditions(params: AdminArticlesFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(articles, params.status),
      ...buildDateRangeConditions(articles.createdAt, params),
      ...buildDateRangeConditions(articles.publishedAt, {
        ...(params.publishedFrom !== undefined ? { createdFrom: params.publishedFrom } : {}),
        ...(params.publishedTo !== undefined ? { createdTo: params.publishedTo } : {}),
      }),
    ];
    if (params.isPublished !== undefined) {
      conditions.push(eq(articles.isPublished, params.isPublished));
    }
    if (params.authorId !== undefined) {
      conditions.push(eq(articles.authorId, params.authorId));
    }
    if (params.tag !== undefined) {
      conditions.push(sql`${articles.tags} @> ARRAY[${params.tag}]::text[]`);
    }
    if (params.productId !== undefined) {
      conditions.push(sql`${articles.relatedProductIds} @> ARRAY[${params.productId}]::uuid[]`);
    }
    if (params.productIds !== undefined && params.productIds.length > 0) {
      const productIdLiterals = sql.join(
        params.productIds.map((pid) => sql`${pid}`),
        sql`, `,
      );
      conditions.push(sql`${articles.relatedProductIds} && ARRAY[${productIdLiterals}]::uuid[]`);
    }
    if (params.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({
          targetSql: articleSearchTarget,
          query: params.query,
        }),
      );
    }
    return conditions;
  }

  function buildPublishedFilterConditions(params: {
    readonly tag?: string;
    readonly productId?: string;
    readonly productIds?: readonly string[];
    readonly query?: string;
    readonly publishedFrom?: Date;
    readonly publishedTo?: Date;
  }): SQL[] {
    const conditions: SQL[] = [
      ...activeRecordConditions(articles),
      eq(articles.isPublished, true),
      isNotNull(articles.publishedAt),
      ...buildDateRangeConditions(articles.publishedAt, {
        ...(params.publishedFrom !== undefined ? { createdFrom: params.publishedFrom } : {}),
        ...(params.publishedTo !== undefined ? { createdTo: params.publishedTo } : {}),
      }),
    ];

    if (params.tag !== undefined) {
      conditions.push(sql`${articles.tags} @> ARRAY[${params.tag}]::text[]`);
    }
    if (params.productId !== undefined) {
      conditions.push(sql`${articles.relatedProductIds} @> ARRAY[${params.productId}]::uuid[]`);
    }
    if (params.productIds !== undefined && params.productIds.length > 0) {
      const productIdLiterals = sql.join(
        params.productIds.map((pid) => sql`${pid}`),
        sql`, `,
      );
      conditions.push(sql`${articles.relatedProductIds} && ARRAY[${productIdLiterals}]::uuid[]`);
    }
    if (params.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({
          targetSql: articleSearchTarget,
          query: params.query,
        }),
      );
    }
    return conditions;
  }

  return {
    async listPublishedCursor({
      limit,
      cursor,
      tag,
      productId,
      productIds,
      query,
      publishedFrom,
      publishedTo,
    }): Promise<readonly ArticleSummaryRow[]> {
      const conditions = buildPublishedFilterConditions({
        ...(tag !== undefined ? { tag } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(productIds !== undefined ? { productIds } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(publishedFrom !== undefined ? { publishedFrom } : {}),
        ...(publishedTo !== undefined ? { publishedTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(articles.publishedAt, articles.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(summaryColumns)
        .from(articles)
        .leftJoin(users, eq(articles.authorId, users.id))
        .where(and(...conditions))
        .orderBy(desc(articles.publishedAt), desc(articles.id))
        .limit(limit);
    },

    async listPublishedOffset({
      limit,
      offset,
      tag,
      productId,
      productIds,
      query,
      publishedFrom,
      publishedTo,
    }) {
      const conditions = buildPublishedFilterConditions({
        ...(tag !== undefined ? { tag } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(productIds !== undefined ? { productIds } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(publishedFrom !== undefined ? { publishedFrom } : {}),
        ...(publishedTo !== undefined ? { publishedTo } : {}),
      });
      const whereClause = and(...conditions);

      const [items, countRows] = await Promise.all([
        db
          .select(summaryColumns)
          .from(articles)
          .leftJoin(users, eq(articles.authorId, users.id))
          .where(whereClause)
          .orderBy(desc(articles.publishedAt), desc(articles.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(articles)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async listAdminCursor({
      limit,
      cursor,
      tag,
      isPublished,
      authorId,
      productId,
      productIds,
      query,
      status,
      createdFrom,
      createdTo,
      publishedFrom,
      publishedTo,
    }): Promise<readonly ArticleSummaryRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(tag !== undefined ? { tag } : {}),
        ...(isPublished !== undefined ? { isPublished } : {}),
        ...(authorId !== undefined ? { authorId } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(productIds !== undefined ? { productIds } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(publishedFrom !== undefined ? { publishedFrom } : {}),
        ...(publishedTo !== undefined ? { publishedTo } : {}),
      });

      const cursorCond = buildDescCursorCondition(articles.createdAt, articles.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(summaryColumns)
        .from(articles)
        .leftJoin(users, eq(articles.authorId, users.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(articles.createdAt), desc(articles.id))
        .limit(limit);
    },

    async listAdminOffset({
      limit,
      offset,
      tag,
      isPublished,
      authorId,
      productId,
      productIds,
      query,
      status,
      createdFrom,
      createdTo,
      publishedFrom,
      publishedTo,
    }) {
      const conditions = buildAdminFilterConditions({
        ...(tag !== undefined ? { tag } : {}),
        ...(isPublished !== undefined ? { isPublished } : {}),
        ...(authorId !== undefined ? { authorId } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(productIds !== undefined ? { productIds } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(publishedFrom !== undefined ? { publishedFrom } : {}),
        ...(publishedTo !== undefined ? { publishedTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select(summaryColumns)
          .from(articles)
          .leftJoin(users, eq(articles.authorId, users.id))
          .where(whereClause)
          .orderBy(desc(articles.createdAt), desc(articles.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(articles)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findPublishedBySlug(slug: string): Promise<ArticleDetailRow | null> {
      const [row] = await db
        .select(detailColumns)
        .from(articles)
        .leftJoin(users, eq(articles.authorId, users.id))
        .where(
          and(
            eq(articles.slug, slug),
            eq(articles.isPublished, true),
            eq(articles.isActive, true),
            isNull(articles.deletedAt),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async findById(id: string): Promise<ArticleDetailRow | null> {
      const [row] = await db
        .select(detailColumns)
        .from(articles)
        .leftJoin(users, eq(articles.authorId, users.id))
        .where(eq(articles.id, id))
        .limit(1);
      return row ?? null;
    },

    async findRelatedPublished({ excludeId, tags, limit }): Promise<readonly ArticleSummaryRow[]> {
      if (tags.length > 0) {
        const tagArrayLiteral = sql.join(
          tags.map((t) => sql`${t}`),
          sql`, `,
        );
        const byTag = await db
          .select(summaryColumns)
          .from(articles)
          .leftJoin(users, eq(articles.authorId, users.id))
          .where(
            and(
              ne(articles.id, excludeId),
              eq(articles.isPublished, true),
              eq(articles.isActive, true),
              isNull(articles.deletedAt),
              sql`${articles.tags} && ARRAY[${tagArrayLiteral}]::text[]`,
            ),
          )
          .orderBy(desc(articles.publishedAt), desc(articles.id))
          .limit(limit);

        if (byTag.length >= limit) {
          return byTag;
        }

        const seenIds = new Set([excludeId, ...byTag.map((r) => r.id)]);
        const recent = await db
          .select(summaryColumns)
          .from(articles)
          .leftJoin(users, eq(articles.authorId, users.id))
          .where(
            and(
              ne(articles.id, excludeId),
              eq(articles.isPublished, true),
              eq(articles.isActive, true),
              isNull(articles.deletedAt),
            ),
          )
          .orderBy(desc(articles.publishedAt), desc(articles.id))
          .limit(limit + byTag.length);

        const combined = [...byTag];
        for (const item of recent) {
          if (!seenIds.has(item.id) && combined.length < limit) {
            combined.push(item);
            seenIds.add(item.id);
          }
        }
        return combined;
      }

      return db
        .select(summaryColumns)
        .from(articles)
        .leftJoin(users, eq(articles.authorId, users.id))
        .where(
          and(
            ne(articles.id, excludeId),
            eq(articles.isPublished, true),
            eq(articles.isActive, true),
            isNull(articles.deletedAt),
          ),
        )
        .orderBy(desc(articles.publishedAt), desc(articles.id))
        .limit(limit);
    },

    async create(input: CreateArticleRecord): Promise<ArticleDetailRow> {
      try {
        return await withMediaMutation(db, 'articles', input.id, async (tx) => {
          const [created] = await tx
            .insert(articles)
            .values({
              id: input.id,
              authorId: input.authorId,
              title: input.title,
              slug: input.slug,
              excerpt: input.excerpt,
              contentMd: input.contentMd,
              coverImageUrl: input.coverImageUrl,
              metaTitle: input.metaTitle,
              metaDescription: input.metaDescription,
              focusKeyword: input.focusKeyword,
              canonicalUrl: input.canonicalUrl,
              noIndex: input.noIndex,
              ogImageUrl: input.ogImageUrl,
              tags: input.tags,
              relatedProductIds: input.relatedProductIds,
              isPublished: input.isPublished,
              isActive: input.isActive,
              deletedAt: input.deletedAt ?? null,
              publishedAt: input.publishedAt,
              createdBy: input.createdBy ?? null,
              updatedBy: input.updatedBy ?? input.createdBy ?? null,
            })
            .returning();

          if (created === undefined) {
            throw new Error('Failed to insert article');
          }
          const [authorRow] = await tx
            .select({ displayName: users.displayName })
            .from(users)
            .where(eq(users.id, input.authorId))
            .limit(1);
          return { ...created, authorName: authorRow?.displayName ?? null };
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An article with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateById(id: string, patch: UpdateArticleRecord): Promise<ArticleDetailRow | null> {
      try {
        return await withMediaMutation(db, 'articles', id, async (tx) => {
          const [updated] = await tx
            .update(articles)
            .set({
              ...patch,
              updatedAt: new Date(),
            })
            .where(eq(articles.id, id))
            .returning();
          if (updated === undefined) {
            return null;
          }
          const authorRow =
            updated.authorId !== null
              ? (
                  await tx
                    .select({ displayName: users.displayName })
                    .from(users)
                    .where(eq(users.id, updated.authorId))
                    .limit(1)
                )[0]
              : undefined;
          return { ...updated, authorName: authorRow?.displayName ?? null };
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An article with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'articles', id, async (tx) => {
        const [row] = await tx
          .update(articles)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(articles.id, id))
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
            .select({ id: articles.id })
            .from(articles)
            .where(inArray(articles.id, idList));
          if (existing.length !== idList.length) {
            throw new NotFoundError('One or more articles were not found', 'ARTICLE_NOT_FOUND');
          }

          return tx
            .update(articles)
            .set({
              ...(patch.noIndex !== undefined ? { noIndex: patch.noIndex } : {}),
              ...(patch.isPublished !== undefined
                ? {
                    isPublished: patch.isPublished,
                    ...(patch.isPublished
                      ? { publishedAt: coalesceTimestamp(articles.publishedAt, now) }
                      : {}),
                  }
                : {}),
              ...(patch.isActive !== undefined
                ? {
                    isActive: patch.isActive,
                    deletedAt: patch.isActive ? null : coalesceTimestamp(articles.deletedAt, now),
                  }
                : {}),
              ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
              updatedAt: now,
            })
            .where(inArray(articles.id, idList))
            .returning({ id: articles.id, slug: articles.slug });
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An active article with this slug already exists',
            'SLUG_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async bulkSoftDeleteByIds(ids, now, updatedBy) {
      if (ids.length === 0) {
        return [];
      }
      return db.transaction(async (tx) => {
        const idList = [...ids];
        const existing = await tx
          .select({ id: articles.id })
          .from(articles)
          .where(inArray(articles.id, idList));
        if (existing.length !== idList.length) {
          throw new NotFoundError('One or more articles were not found', 'ARTICLE_NOT_FOUND');
        }

        return tx
          .update(articles)
          .set({
            isActive: false,
            deletedAt: coalesceTimestamp(articles.deletedAt, now),
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: now,
          })
          .where(inArray(articles.id, idList))
          .returning({ id: articles.id, slug: articles.slug });
      });
    },
  };
}
