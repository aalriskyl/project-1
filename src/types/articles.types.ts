import type { ArticleRow } from '@/db/schema/articles.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SeoMetadataPatch,
  SeoMetadataRecord,
  SoftDeletableEntity,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface ArticleSummaryRow extends SoftDeletableEntity, SeoMetadataRecord {
  readonly authorId: string | null;
  readonly authorName: string | null;
  readonly title: string;
  readonly slug: string;
  readonly excerpt: string | null;
  readonly coverImageUrl: string | null;
  readonly tags: string[];
  readonly relatedProductIds: string[];
  readonly isPublished: boolean;
  readonly publishedAt: Date | null;
}

export interface ArticleDetailRow extends ArticleRow {
  readonly authorName: string | null;
}

export interface CreateArticleRecord extends SeoMetadataRecord {
  readonly id: string;
  readonly authorId: string;
  readonly title: string;
  readonly slug: string;
  readonly excerpt: string | null;
  readonly contentMd: string;
  readonly coverImageUrl: string | null;
  readonly tags: string[];
  readonly relatedProductIds: string[];
  readonly isPublished: boolean;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly publishedAt: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateArticleRecord extends SeoMetadataPatch, SoftDeletePatch {
  readonly title?: string;
  readonly slug?: string;
  readonly excerpt?: string | null;
  readonly contentMd?: string;
  readonly coverImageUrl?: string | null;
  readonly tags?: string[];
  readonly relatedProductIds?: string[];
  readonly isPublished?: boolean;
  readonly publishedAt?: Date | null;
}

export interface AdminArticlesFilter extends AdminDateListFilter {
  readonly tag?: string;
  readonly isPublished?: boolean;
  readonly authorId?: string;
  readonly productId?: string;
  readonly productIds?: readonly string[];
  readonly publishedFrom?: Date;
  readonly publishedTo?: Date;
}

export interface PublishedArticlesFilter {
  readonly tag?: string;
  readonly productId?: string;
  readonly productIds?: readonly string[];
  readonly query?: string;
  readonly publishedFrom?: Date;
  readonly publishedTo?: Date;
}

export interface ArticlesRepository {
  listPublishedCursor(
    params: CursorListParams & PublishedArticlesFilter,
  ): Promise<readonly ArticleSummaryRow[]>;
  listPublishedOffset(
    params: OffsetListParams & PublishedArticlesFilter,
  ): Promise<OffsetListResult<ArticleSummaryRow>>;
  listAdminCursor(
    params: AdminArticlesFilter & CursorListParams,
  ): Promise<readonly ArticleSummaryRow[]>;
  listAdminOffset(
    params: AdminArticlesFilter & OffsetListParams,
  ): Promise<OffsetListResult<ArticleSummaryRow>>;
  findPublishedBySlug(slug: string): Promise<ArticleDetailRow | null>;
  findById(id: string): Promise<ArticleDetailRow | null>;
  findRelatedPublished(params: {
    readonly excludeId: string;
    readonly tags: readonly string[];
    readonly limit: number;
  }): Promise<readonly ArticleSummaryRow[]>;
  create(input: CreateArticleRecord): Promise<ArticleDetailRow>;
  updateById(id: string, patch: UpdateArticleRecord): Promise<ArticleDetailRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
  bulkUpdateByIds(
    ids: readonly string[],
    patch: Pick<UpdateArticleRecord, 'isPublished' | 'noIndex' | 'isActive' | 'updatedBy'>,
    now: Date,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
  bulkSoftDeleteByIds(
    ids: readonly string[],
    now: Date,
    updatedBy?: string | null,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
}
