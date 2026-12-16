import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { orderItems, orders } from '@/db/schema/commerce.ts';
import { productReviews } from '@/db/schema/product-reviews.ts';
import { products } from '@/db/schema/products.ts';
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
import {
  lockMediaEntity,
  syncMediaReferences,
} from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminReviewsFilter,
  CreateReviewRecord,
  ProductReviewWithAuthorRow,
  ReviewsRepository,
  UpdateReviewModerationPatch,
} from '@/types/reviews.types.ts';

export function createReviewsRepository(db: Database): ReviewsRepository {
  const reviewSearchTarget = sql`(coalesce(${productReviews.comment}, '') || ' ' || ${users.displayName})`;

  const selectShape = {
    id: productReviews.id,
    productId: productReviews.productId,
    productName: products.name,
    productSlug: products.slug,
    userId: productReviews.userId,
    authorName: users.displayName,
    orderId: productReviews.orderId,
    rating: productReviews.rating,
    comment: productReviews.comment,
    imageUrls: productReviews.imageUrls,
    isPublished: productReviews.isPublished,
    isActive: productReviews.isActive,
    createdAt: productReviews.createdAt,
    updatedAt: productReviews.updatedAt,
    deletedAt: productReviews.deletedAt,
    createdBy: productReviews.createdBy,
    updatedBy: productReviews.updatedBy,
  } satisfies Record<keyof ProductReviewWithAuthorRow, unknown>;

  async function recomputeProductRatingTx(
    tx: Parameters<Parameters<Database['transaction']>[0]>[0],
    productId: string,
  ): Promise<void> {
    const [stats] = await tx
      .select({
        avgRating: sql<string>`coalesce(round(avg(${productReviews.rating})::numeric, 2), 0.00)::text`,
        totalCount: sql<number>`count(*)::int`,
      })
      .from(productReviews)
      .where(
        and(
          eq(productReviews.productId, productId),
          eq(productReviews.isPublished, true),
          ...activeRecordConditions(productReviews),
        ),
      );

    await tx
      .update(products)
      .set({
        ratingAvg: stats?.avgRating ?? '0.00',
        reviewCount: stats?.totalCount ?? 0,
        updatedAt: new Date(),
      })
      .where(eq(products.id, productId));
  }

  function buildAdminFilterConditions(filter: AdminReviewsFilter) {
    const conditions = [
      ...buildStatusFilterConditions(productReviews, filter.status),
      ...buildDateRangeConditions(productReviews.createdAt, filter),
    ];
    if (filter.productId !== undefined) {
      conditions.push(eq(productReviews.productId, filter.productId));
    }
    if (filter.userId !== undefined) {
      conditions.push(eq(productReviews.userId, filter.userId));
    }
    if (filter.isPublished !== undefined) {
      conditions.push(eq(productReviews.isPublished, filter.isPublished));
    }
    if (filter.rating !== undefined) {
      conditions.push(eq(productReviews.rating, filter.rating));
    }
    if (filter.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({
          targetSql: reviewSearchTarget,
          query: filter.query,
        }),
      );
    }
    return conditions;
  }

  return {
    async listPublishedByProductCursor({
      productId,
      limit,
      cursor,
      rating,
    }): Promise<readonly ProductReviewWithAuthorRow[]> {
      const conditions = [
        eq(productReviews.productId, productId),
        eq(productReviews.isPublished, true),
        ...activeRecordConditions(productReviews),
      ];

      if (rating !== undefined) {
        conditions.push(eq(productReviews.rating, rating));
      }

      const cursorCond = buildDescCursorCondition(
        productReviews.createdAt,
        productReviews.id,
        cursor,
      );
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(selectShape)
        .from(productReviews)
        .innerJoin(users, eq(productReviews.userId, users.id))
        .innerJoin(products, eq(productReviews.productId, products.id))
        .where(and(...conditions))
        .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
        .limit(limit);
    },

    async listPublishedByProductOffset({ productId, limit, offset, rating }) {
      const conditions = [
        eq(productReviews.productId, productId),
        eq(productReviews.isPublished, true),
        ...activeRecordConditions(productReviews),
      ];

      if (rating !== undefined) {
        conditions.push(eq(productReviews.rating, rating));
      }

      const whereClause = and(...conditions);

      const [items, countRows] = await Promise.all([
        db
          .select(selectShape)
          .from(productReviews)
          .innerJoin(users, eq(productReviews.userId, users.id))
          .innerJoin(products, eq(productReviews.productId, products.id))
          .where(whereClause)
          .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(productReviews)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async listAdminCursor({
      limit,
      cursor,
      productId,
      userId,
      isPublished,
      rating,
      query,
      status,
      createdFrom,
      createdTo,
    }): Promise<readonly ProductReviewWithAuthorRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(productId !== undefined ? { productId } : {}),
        ...(userId !== undefined ? { userId } : {}),
        ...(isPublished !== undefined ? { isPublished } : {}),
        ...(rating !== undefined ? { rating } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(
        productReviews.createdAt,
        productReviews.id,
        cursor,
      );
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select(selectShape)
        .from(productReviews)
        .innerJoin(users, eq(productReviews.userId, users.id))
        .innerJoin(products, eq(productReviews.productId, products.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
        .limit(limit);
    },

    async listAdminOffset({
      limit,
      offset,
      productId,
      userId,
      isPublished,
      rating,
      query,
      status,
      createdFrom,
      createdTo,
    }) {
      const conditions = buildAdminFilterConditions({
        ...(productId !== undefined ? { productId } : {}),
        ...(userId !== undefined ? { userId } : {}),
        ...(isPublished !== undefined ? { isPublished } : {}),
        ...(rating !== undefined ? { rating } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select(selectShape)
          .from(productReviews)
          .innerJoin(users, eq(productReviews.userId, users.id))
          .innerJoin(products, eq(productReviews.productId, products.id))
          .where(whereClause)
          .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
          .limit(limit)
          .offset(offset),
        (query !== undefined
          ? db
              .select({ total: sql<number>`count(*)::int` })
              .from(productReviews)
              .innerJoin(users, eq(productReviews.userId, users.id))
          : db.select({ total: sql<number>`count(*)::int` }).from(productReviews)
        ).where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(reviewId: string): Promise<ProductReviewWithAuthorRow | null> {
      const [row] = await db
        .select(selectShape)
        .from(productReviews)
        .innerJoin(users, eq(productReviews.userId, users.id))
        .innerJoin(products, eq(productReviews.productId, products.id))
        .where(eq(productReviews.id, reviewId))
        .limit(1);
      return row ?? null;
    },

    async findPublishedByProductAndId(
      productId: string,
      reviewId: string,
    ): Promise<ProductReviewWithAuthorRow | null> {
      const [row] = await db
        .select(selectShape)
        .from(productReviews)
        .innerJoin(users, eq(productReviews.userId, users.id))
        .innerJoin(products, eq(productReviews.productId, products.id))
        .where(
          and(
            eq(productReviews.id, reviewId),
            eq(productReviews.productId, productId),
            eq(productReviews.isPublished, true),
            ...activeRecordConditions(productReviews),
          ),
        )
        .limit(1);
      return row ?? null;
    },

    async verifyCompletedOrderPurchase({ orderId, userId, productId }) {
      const [order] = await db
        .select({ id: orders.id, status: orders.status })
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
        .limit(1);
      if (order === undefined) {
        return 'order_not_found';
      }
      if (order.status !== 'completed') {
        return 'order_not_completed';
      }
      const [item] = await db
        .select({ id: orderItems.id })
        .from(orderItems)
        .where(and(eq(orderItems.orderId, orderId), eq(orderItems.productId, productId)))
        .limit(1);
      return item !== undefined ? 'ok' : 'product_not_in_order';
    },

    async createAndSyncProductRating(
      input: CreateReviewRecord,
    ): Promise<ProductReviewWithAuthorRow> {
      try {
        return await db.transaction(async (tx) => {
          const [productRow] = await tx
            .select({
              id: products.id,
              isActive: products.isActive,
              deletedAt: products.deletedAt,
            })
            .from(products)
            .where(eq(products.id, input.productId))
            .for('update');
          if (productRow === undefined || !productRow.isActive || productRow.deletedAt !== null) {
            throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
          }

          const imageUrls = input.imageUrls ?? [];
          await tx.insert(productReviews).values({
            id: input.id,
            productId: input.productId,
            userId: input.userId,
            orderId: input.orderId,
            rating: input.rating,
            comment: input.comment,
            imageUrls: [...imageUrls],
            isPublished: true,
            isActive: true,
          });

          if (imageUrls.length > 0) {
            await lockMediaEntity(tx, 'reviews', input.id);
            await syncMediaReferences(
              tx,
              'reviews',
              { id: input.id, deletedAt: null, imageUrls } as {
                id: string;
                deletedAt: Date | null;
              },
              { uploadedBy: input.userId, requiredPathPrefix: 'reviews/' },
            );
          }

          await recomputeProductRatingTx(tx, input.productId);

          const [withAuthor] = await tx
            .select(selectShape)
            .from(productReviews)
            .innerJoin(users, eq(productReviews.userId, users.id))
            .innerJoin(products, eq(productReviews.productId, products.id))
            .where(eq(productReviews.id, input.id))
            .limit(1);

          if (withAuthor === undefined) {
            throw new Error('Failed to load created product review');
          }
          return withAuthor;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'You have already submitted a review for this product',
            'REVIEW_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateOwnReviewAndSyncRating({
      productId,
      userId,
      rating,
      comment,
      imageUrls,
    }): Promise<ProductReviewWithAuthorRow | null> {
      return db.transaction(async (tx) => {
        const [productRow] = await tx
          .select({
            id: products.id,
            isActive: products.isActive,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(eq(products.id, productId))
          .for('update');
        if (productRow === undefined || !productRow.isActive || productRow.deletedAt !== null) {
          throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
        }

        const [existingOwn] = await tx
          .select({ id: productReviews.id })
          .from(productReviews)
          .where(
            and(
              eq(productReviews.productId, productId),
              eq(productReviews.userId, userId),
              eq(productReviews.isActive, true),
              isNull(productReviews.deletedAt),
            ),
          )
          .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
          .limit(1);

        if (existingOwn === undefined) {
          return null;
        }

        const [updated] = await tx
          .update(productReviews)
          .set({
            ...(rating !== undefined ? { rating } : {}),
            ...(comment !== undefined ? { comment } : {}),
            ...(imageUrls !== undefined ? { imageUrls: [...imageUrls] } : {}),
            updatedAt: new Date(),
          })
          .where(eq(productReviews.id, existingOwn.id))
          .returning({ id: productReviews.id, imageUrls: productReviews.imageUrls });

        if (updated === undefined) {
          return null;
        }

        if (imageUrls !== undefined) {
          await lockMediaEntity(tx, 'reviews', updated.id);
          await syncMediaReferences(
            tx,
            'reviews',
            { id: updated.id, deletedAt: null, imageUrls: updated.imageUrls } as {
              id: string;
              deletedAt: Date | null;
            },
            { uploadedBy: userId, requiredPathPrefix: 'reviews/' },
          );
        }

        await recomputeProductRatingTx(tx, productId);

        const [withAuthor] = await tx
          .select(selectShape)
          .from(productReviews)
          .innerJoin(users, eq(productReviews.userId, users.id))
          .innerJoin(products, eq(productReviews.productId, products.id))
          .where(eq(productReviews.id, updated.id))
          .limit(1);

        return withAuthor ?? null;
      });
    },

    async softDeleteOwnReviewAndSyncRating({ productId, userId }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [productRow] = await tx
          .select({
            id: products.id,
            isActive: products.isActive,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(eq(products.id, productId))
          .for('update');
        if (productRow === undefined || !productRow.isActive || productRow.deletedAt !== null) {
          throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
        }

        const [existingOwn] = await tx
          .select({ id: productReviews.id })
          .from(productReviews)
          .where(
            and(
              eq(productReviews.productId, productId),
              eq(productReviews.userId, userId),
              eq(productReviews.isActive, true),
              isNull(productReviews.deletedAt),
            ),
          )
          .orderBy(desc(productReviews.createdAt), desc(productReviews.id))
          .limit(1);

        if (existingOwn === undefined) {
          return false;
        }

        const now = new Date();
        const [softDeleted] = await tx
          .update(productReviews)
          .set({
            isActive: false,
            isPublished: false,
            deletedAt: now,
            updatedAt: now,
            // The author withdrew their photos: forget them so a later restore has no dead links.
            imageUrls: [],
          })
          .where(eq(productReviews.id, existingOwn.id))
          .returning({ id: productReviews.id });

        if (softDeleted === undefined) {
          return false;
        }

        await lockMediaEntity(tx, 'reviews', softDeleted.id);
        await syncMediaReferences(tx, 'reviews', { id: softDeleted.id, deletedAt: now });
        await recomputeProductRatingTx(tx, productId);
        return true;
      });
    },

    async updatePublishStateAndSyncRating(
      reviewId: string,
      patchOrIsPublished: boolean | UpdateReviewModerationPatch,
    ): Promise<ProductReviewWithAuthorRow | null> {
      const patch: UpdateReviewModerationPatch =
        typeof patchOrIsPublished === 'boolean'
          ? { isPublished: patchOrIsPublished }
          : patchOrIsPublished;

      try {
        return await db.transaction(async (tx) => {
          const [initial] = await tx
            .select({ productId: productReviews.productId })
            .from(productReviews)
            .where(eq(productReviews.id, reviewId));
          if (initial === undefined) return null;
          await tx
            .select({ id: products.id })
            .from(products)
            .where(eq(products.id, initial.productId))
            .for('update');

          const [target] = await tx
            .select({
              productId: productReviews.productId,
              deletedAt: productReviews.deletedAt,
            })
            .from(productReviews)
            .where(eq(productReviews.id, reviewId));
          if (target === undefined) return null;

          const now = new Date();
          const setPayload: {
            isPublished?: boolean;
            isActive?: boolean;
            deletedAt?: Date | null;
            updatedBy?: string | null;
            updatedAt: Date;
          } = {
            updatedAt: now,
            ...(patch.isPublished !== undefined ? { isPublished: patch.isPublished } : {}),
            ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
            ...(patch.isActive !== undefined
              ? {
                  isActive: patch.isActive,
                  ...(patch.isActive === false && patch.isPublished === undefined
                    ? { isPublished: false }
                    : {}),
                  deletedAt:
                    patch.deletedAt !== undefined
                      ? patch.deletedAt
                      : patch.isActive
                        ? null
                        : (target.deletedAt ?? now),
                }
              : {}),
          };

          const [updated] = await tx
            .update(productReviews)
            .set(setPayload)
            .where(eq(productReviews.id, reviewId))
            .returning({ id: productReviews.id, productId: productReviews.productId });

          if (updated === undefined) {
            return null;
          }

          await recomputeProductRatingTx(tx, updated.productId);

          const [withAuthor] = await tx
            .select(selectShape)
            .from(productReviews)
            .innerJoin(users, eq(productReviews.userId, users.id))
            .innerJoin(products, eq(productReviews.productId, products.id))
            .where(eq(productReviews.id, reviewId))
            .limit(1);

          return withAuthor ?? null;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An active review by this user already exists for this product',
            'REVIEW_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async deleteAndSyncRating(
      reviewId: string,
      updatedBy?: string | null,
    ): Promise<{ readonly productId: string } | null> {
      return db.transaction(async (tx) => {
        const [initial] = await tx
          .select({ productId: productReviews.productId })
          .from(productReviews)
          .where(eq(productReviews.id, reviewId));
        if (initial === undefined) return null;
        await tx
          .select({ id: products.id })
          .from(products)
          .where(eq(products.id, initial.productId))
          .for('update');

        const [target] = await tx
          .select({ productId: productReviews.productId, deletedAt: productReviews.deletedAt })
          .from(productReviews)
          .where(eq(productReviews.id, reviewId));
        if (target === undefined) return null;

        const now = new Date();
        const [softDeleted] = await tx
          .update(productReviews)
          .set({
            isActive: false,
            isPublished: false,
            deletedAt: target.deletedAt ?? now,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: now,
          })
          .where(eq(productReviews.id, reviewId))
          .returning({ productId: productReviews.productId });

        if (softDeleted === undefined) {
          return null;
        }

        // Admins can restore this review, so keep its media references: without them the orphan
        // sweep would delete photos that a restored review still shows.
        await recomputeProductRatingTx(tx, softDeleted.productId);
        return softDeleted;
      });
    },

    async bulkModerateAndSyncRatings(reviewIds, patch, now) {
      if (reviewIds.length === 0) {
        return { ids: [], productSlugs: [] };
      }

      try {
        return await db.transaction(async (tx) => {
          const idList = [...reviewIds];
          const targets = await tx
            .select({ id: productReviews.id, productId: productReviews.productId })
            .from(productReviews)
            .where(inArray(productReviews.id, idList));
          if (targets.length !== idList.length) {
            throw new NotFoundError('One or more reviews were not found', 'REVIEW_NOT_FOUND');
          }

          const uniqueProductIds = [...new Set(targets.map((row) => row.productId))].sort();
          const lockedProducts = await tx
            .select({ id: products.id, slug: products.slug })
            .from(products)
            .where(inArray(products.id, uniqueProductIds))
            .orderBy(asc(products.id))
            .for('update');

          const updated = await tx
            .update(productReviews)
            .set({
              updatedAt: now,
              ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
              ...(patch.isPublished !== undefined ? { isPublished: patch.isPublished } : {}),
              ...(patch.isActive !== undefined
                ? {
                    isActive: patch.isActive,
                    ...(patch.isActive === false && patch.isPublished === undefined
                      ? { isPublished: false }
                      : {}),
                    deletedAt: patch.isActive
                      ? null
                      : coalesceTimestamp(productReviews.deletedAt, now),
                  }
                : {}),
            })
            .where(inArray(productReviews.id, idList))
            .returning({ id: productReviews.id });

          // Batched rating rollup across all affected products (avoids N+1 queries inside FOR UPDATE tx).
          const stats = await tx
            .select({
              productId: productReviews.productId,
              reviewCount: sql<number>`count(*)::int`,
              ratingAvg: sql<string>`coalesce(round(avg(${productReviews.rating})::numeric, 2), 0.00)::text`,
            })
            .from(productReviews)
            .where(
              and(
                inArray(productReviews.productId, uniqueProductIds),
                eq(productReviews.isPublished, true),
                eq(productReviews.isActive, true),
                isNull(productReviews.deletedAt),
              ),
            )
            .groupBy(productReviews.productId);

          const statsByProductId = new Map(stats.map((row) => [row.productId, row]));
          const valuesSql = sql.join(
            uniqueProductIds.map((pid) => {
              const stat = statsByProductId.get(pid);
              const avg = stat?.ratingAvg ?? '0.00';
              const count = stat?.reviewCount ?? 0;
              return sql`(${pid}::uuid, ${avg}::numeric(3,2), ${count}::int)`;
            }),
            sql`, `,
          );
          await tx.execute(
            sql`update ${products} as p set rating_avg = v.rating_avg, review_count = v.review_count, updated_at = ${now.toISOString()}::timestamptz from (values ${valuesSql}) as v(id, rating_avg, review_count) where p.id = v.id`,
          );

          return {
            ids: updated.map((row) => row.id),
            productSlugs: lockedProducts.map((row) => row.slug),
          };
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An active review by this user already exists for this product',
            'REVIEW_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async bulkDeleteAndSyncRatings(reviewIds, now, updatedBy) {
      return this.bulkModerateAndSyncRatings(
        reviewIds,
        {
          isActive: false,
          isPublished: false,
          ...(updatedBy !== undefined ? { updatedBy } : {}),
        },
        now,
      );
    },
  };
}
