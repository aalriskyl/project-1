import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { publicView } from '@/lib/api/response.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { BulkDeleteBody, BulkDeleteResult, BulkUpdateResult } from '@/lib/api/bulk.ts';
import {
  assertCursorOrPage,
  buildCursorPage,
  buildOffsetPage,
  type CursorPage,
  decodeCursor,
  paginateAdminList,
} from '@/lib/api/pagination.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { ProductsRepository } from '@/types/products.types.ts';

import type {
  BulkModerateReviewsBody,
  CreateProductReviewBody,
  ListAdminReviewsQuery,
  ListProductReviewsQuery,
  ModerateReviewBody,
  PublicProductReview,
  UpdateOwnReviewBody,
} from '@/modules/reviews/reviews.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { ProductReviewWithAuthorRow, ReviewsRepository } from '@/types/reviews.types.ts';

export interface ReviewsService {
  listProductReviews(
    productId: string,
    query: ListProductReviewsQuery,
  ): Promise<CursorPage<PublicProductReview>>;
  getProductReviewById(productId: string, reviewId: string): Promise<PublicProductReview>;
  listAdminReviews(
    actor: AuthUser,
    query: ListAdminReviewsQuery,
  ): Promise<CursorPage<PublicProductReview>>;
  getAdminReviewById(actor: AuthUser, reviewId: string): Promise<PublicProductReview>;
  createProductReview(
    actor: AuthUser,
    productId: string,
    body: CreateProductReviewBody,
  ): Promise<PublicProductReview>;
  updateOwnProductReview(
    actor: AuthUser,
    productId: string,
    body: UpdateOwnReviewBody,
  ): Promise<PublicProductReview>;
  deleteOwnProductReview(actor: AuthUser, productId: string): Promise<void>;
  moderateReview(
    actor: AuthUser,
    reviewId: string,
    body: ModerateReviewBody,
  ): Promise<PublicProductReview>;
  deleteReview(actor: AuthUser, reviewId: string): Promise<void>;
  bulkModerateReviews(actor: AuthUser, input: BulkModerateReviewsBody): Promise<BulkUpdateResult>;
  bulkDeleteReviews(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult>;
}

function serializeReview(row: ProductReviewWithAuthorRow): PublicProductReview {
  return {
    id: row.id,
    productId: row.productId,
    product: {
      id: row.productId,
      name: row.productName,
      slug: row.productSlug,
    },
    userId: row.userId,
    authorName: row.authorName,
    author: {
      id: row.userId,
      name: row.authorName,
    },
    orderId: row.orderId,
    verifiedPurchase: row.orderId !== null,
    rating: row.rating,
    comment: row.comment,
    imageUrls: [...row.imageUrls],
    isPublished: row.isPublished,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createReviewsService(
  reviewsRepo: ReviewsRepository,
  productsRepo: ProductsRepository,
  revalidator: RevalidateNotifier = revalidateNotifier,
  auditRecorder: AuditLogRecorder = noopAuditRecorder,
): ReviewsService {
  async function requirePublicActiveProduct(productId: string) {
    const [product] = await productsRepo.findActiveByIds([productId]);
    if (product === undefined) {
      throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
    }
    return product;
  }

  return {
    async listProductReviews(
      productId: string,
      query: ListProductReviewsQuery,
    ): Promise<CursorPage<PublicProductReview>> {
      assertCursorOrPage(query);
      await requirePublicActiveProduct(productId);

      const serializePublicReview = (row: ProductReviewWithAuthorRow): PublicProductReview => ({
        ...publicView(serializeReview(row)),
        orderId: null,
      });

      if (query.page !== undefined) {
        const offset = (query.page - 1) * query.limit;
        const { items, total } = await reviewsRepo.listPublishedByProductOffset({
          productId,
          limit: query.limit,
          offset,
          ...(query.rating !== undefined ? { rating: query.rating } : {}),
        });
        return buildOffsetPage(items.map(serializePublicReview), total, query.page, query.limit);
      }

      const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;
      const rows = await reviewsRepo.listPublishedByProductCursor({
        productId,
        limit: query.limit + 1,
        ...(decodedCursor !== undefined ? { cursor: decodedCursor } : {}),
        ...(query.rating !== undefined ? { rating: query.rating } : {}),
      });

      return buildCursorPage(rows, query.limit, serializePublicReview);
    },

    async getProductReviewById(productId: string, reviewId: string): Promise<PublicProductReview> {
      await requirePublicActiveProduct(productId);

      const found = await reviewsRepo.findPublishedByProductAndId(productId, reviewId);
      if (found === null) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      return {
        ...publicView(serializeReview(found)),
        orderId: null,
      };
    },

    async listAdminReviews(
      actor: AuthUser,
      query: ListAdminReviewsQuery,
    ): Promise<CursorPage<PublicProductReview>> {
      assertAdminUser(actor);

      const filters = {
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.userId !== undefined ? { userId: query.userId } : {}),
        ...(query.isPublished !== undefined ? { isPublished: query.isPublished } : {}),
        ...(query.rating !== undefined ? { rating: query.rating } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          reviewsRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          reviewsRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeReview,
      });
    },

    async getAdminReviewById(actor: AuthUser, reviewId: string): Promise<PublicProductReview> {
      assertAdminUser(actor);

      const found = await reviewsRepo.findById(reviewId);
      if (found === null) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      return serializeReview(found);
    },

    async createProductReview(
      actor: AuthUser,
      productId: string,
      body: CreateProductReviewBody,
    ): Promise<PublicProductReview> {
      const product = await requirePublicActiveProduct(productId);

      if (body.orderId !== undefined && body.orderId !== null) {
        const verification = await reviewsRepo.verifyCompletedOrderPurchase({
          orderId: body.orderId,
          userId: actor.id,
          productId,
        });
        if (verification === 'order_not_found') {
          throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        }
        if (verification === 'order_not_completed') {
          throw new ConflictError(
            'Verified purchase reviews require a completed order',
            'ORDER_NOT_COMPLETED',
          );
        }
        if (verification === 'product_not_in_order') {
          throw new ValidationError('Product is not part of this order', [
            { field: 'orderId', message: 'The specified order does not contain this product' },
          ]);
        }
      }

      const created = await reviewsRepo.createAndSyncProductRating({
        id: generateId(),
        productId,
        userId: actor.id,
        orderId: body.orderId ?? null,
        rating: body.rating,
        comment:
          body.comment !== undefined && body.comment !== null
            ? sanitizeMarkdown(body.comment)
            : null,
        imageUrls: body.imageUrls ?? [],
      });

      await revalidator.notify(['products', `product:${product.slug}`, 'sitemap']);
      return publicView(serializeReview(created));
    },

    async updateOwnProductReview(
      actor: AuthUser,
      productId: string,
      body: UpdateOwnReviewBody,
    ): Promise<PublicProductReview> {
      const product = await requirePublicActiveProduct(productId);

      const updated = await reviewsRepo.updateOwnReviewAndSyncRating({
        productId,
        userId: actor.id,
        ...(body.rating !== undefined ? { rating: body.rating } : {}),
        ...(body.comment !== undefined
          ? {
              comment: body.comment !== null ? sanitizeMarkdown(body.comment) : null,
            }
          : {}),
        ...(body.imageUrls !== undefined ? { imageUrls: body.imageUrls } : {}),
      });
      if (updated === null) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      await revalidator.notify(['products', `product:${product.slug}`, 'sitemap']);
      return publicView(serializeReview(updated));
    },

    async deleteOwnProductReview(actor: AuthUser, productId: string): Promise<void> {
      const product = await requirePublicActiveProduct(productId);

      const deleted = await reviewsRepo.softDeleteOwnReviewAndSyncRating({
        productId,
        userId: actor.id,
      });
      if (!deleted) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      await revalidator.notify(['products', `product:${product.slug}`, 'sitemap']);
    },

    async moderateReview(
      actor: AuthUser,
      reviewId: string,
      body: ModerateReviewBody,
    ): Promise<PublicProductReview> {
      assertAdminUser(actor);

      const before = await reviewsRepo.findById(reviewId);
      const nextActive = resolveActiveStateInput(body);
      const updated = await reviewsRepo.updatePublishStateAndSyncRating(reviewId, {
        ...(body.isPublished !== undefined ? { isPublished: body.isPublished } : {}),
        ...(nextActive !== undefined ? { isActive: nextActive } : {}),
        updatedBy: actor.id,
      });
      if (updated === null) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      const product = await productsRepo.findById(updated.productId);
      if (product !== null) {
        await revalidator.notify(['products', `product:${product.slug}`, 'sitemap']);
      }
      await auditRecorder.record({
        actor,
        action: 'moderate',
        resource: 'reviews',
        resourceId: updated.id,
        resourceLabel: `${updated.productName} (${updated.rating}★)`,
        changes: before !== null ? computeAuditDiff(before, updated) : null,
      });

      return serializeReview(updated);
    },

    async deleteReview(actor: AuthUser, reviewId: string): Promise<void> {
      assertAdminUser(actor);

      const deleted = await reviewsRepo.deleteAndSyncRating(reviewId, actor.id);
      if (deleted === null) {
        throw new NotFoundError('Review not found', 'REVIEW_NOT_FOUND');
      }

      const product = await productsRepo.findById(deleted.productId);
      if (product !== null) {
        await revalidator.notify(['products', `product:${product.slug}`, 'sitemap']);
      }
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'reviews',
        resourceId: reviewId,
        resourceLabel: product?.name ?? null,
        metadata: { productId: deleted.productId },
      });
    },

    async bulkModerateReviews(
      actor: AuthUser,
      input: BulkModerateReviewsBody,
    ): Promise<BulkUpdateResult> {
      assertAdminUser(actor);

      const nextActive = resolveActiveStateInput(input.data);
      const result = await reviewsRepo.bulkModerateAndSyncRatings(
        input.ids,
        {
          ...(input.data.isPublished !== undefined ? { isPublished: input.data.isPublished } : {}),
          ...(nextActive !== undefined ? { isActive: nextActive } : {}),
          updatedBy: actor.id,
        },
        new Date(),
      );

      await revalidator.notify([
        'products',
        ...result.productSlugs.map((slug) => `product:${slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_update',
        resource: 'reviews',
        metadata: { count: result.ids.length, ids: [...result.ids], patch: input.data },
      });

      return {
        updatedCount: result.ids.length,
        ids: [...result.ids],
      };
    },

    async bulkDeleteReviews(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult> {
      assertAdminUser(actor);

      const result = await reviewsRepo.bulkDeleteAndSyncRatings(input.ids, new Date(), actor.id);
      await revalidator.notify([
        'products',
        ...result.productSlugs.map((slug) => `product:${slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_delete',
        resource: 'reviews',
        metadata: { count: result.ids.length, ids: [...result.ids] },
      });

      return {
        deletedCount: result.ids.length,
        ids: [...result.ids],
      };
    },
  };
}
