import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletableEntity,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface ProductReviewWithAuthorRow extends SoftDeletableEntity {
  readonly productId: string;
  readonly productName: string;
  readonly productSlug: string;
  readonly userId: string;
  readonly authorName: string;
  readonly orderId: string | null;
  readonly rating: number;
  readonly comment: string | null;
  readonly imageUrls: readonly string[];
  readonly isPublished: boolean;
}

export interface CreateReviewRecord {
  readonly id: string;
  readonly productId: string;
  readonly userId: string;
  readonly orderId: string | null;
  readonly rating: number;
  readonly comment: string | null;
  readonly imageUrls?: readonly string[];
}

export interface AdminReviewsFilter extends AdminDateListFilter {
  readonly productId?: string;
  readonly userId?: string;
  readonly isPublished?: boolean;
  readonly rating?: number;
}

export interface UpdateReviewModerationPatch extends SoftDeletePatch {
  readonly isPublished?: boolean;
}

export interface ReviewsRepository {
  listPublishedByProductCursor(
    params: CursorListParams & {
      readonly productId: string;
      readonly rating?: number;
    },
  ): Promise<readonly ProductReviewWithAuthorRow[]>;
  listPublishedByProductOffset(
    params: OffsetListParams & {
      readonly productId: string;
      readonly rating?: number;
    },
  ): Promise<OffsetListResult<ProductReviewWithAuthorRow>>;
  listAdminCursor(
    params: AdminReviewsFilter & CursorListParams,
  ): Promise<readonly ProductReviewWithAuthorRow[]>;
  listAdminOffset(
    params: AdminReviewsFilter & OffsetListParams,
  ): Promise<OffsetListResult<ProductReviewWithAuthorRow>>;
  findById(reviewId: string): Promise<ProductReviewWithAuthorRow | null>;
  findPublishedByProductAndId(
    productId: string,
    reviewId: string,
  ): Promise<ProductReviewWithAuthorRow | null>;
  verifyCompletedOrderPurchase(params: {
    readonly orderId: string;
    readonly userId: string;
    readonly productId: string;
  }): Promise<'ok' | 'order_not_found' | 'order_not_completed' | 'product_not_in_order'>;
  createAndSyncProductRating(input: CreateReviewRecord): Promise<ProductReviewWithAuthorRow>;
  updateOwnReviewAndSyncRating(params: {
    readonly productId: string;
    readonly userId: string;
    readonly rating?: number;
    readonly comment?: string | null;
    readonly imageUrls?: readonly string[];
  }): Promise<ProductReviewWithAuthorRow | null>;
  softDeleteOwnReviewAndSyncRating(params: {
    readonly productId: string;
    readonly userId: string;
  }): Promise<boolean>;
  updatePublishStateAndSyncRating(
    reviewId: string,
    patchOrIsPublished: boolean | UpdateReviewModerationPatch,
  ): Promise<ProductReviewWithAuthorRow | null>;
  deleteAndSyncRating(
    reviewId: string,
    updatedBy?: string | null,
  ): Promise<{ readonly productId: string } | null>;
  bulkModerateAndSyncRatings(
    reviewIds: readonly string[],
    patch: Pick<UpdateReviewModerationPatch, 'isPublished' | 'isActive' | 'updatedBy'>,
    now: Date,
  ): Promise<{
    readonly ids: readonly string[];
    readonly productSlugs: readonly string[];
  }>;
  bulkDeleteAndSyncRatings(
    reviewIds: readonly string[],
    now: Date,
    updatedBy?: string | null,
  ): Promise<{
    readonly ids: readonly string[];
    readonly productSlugs: readonly string[];
  }>;
}
