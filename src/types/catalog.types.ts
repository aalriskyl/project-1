import type { CategoryRow, SpecFieldDefRow } from '@/db/schema/categories.ts';
import type {
  AdminListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SeoMetadataPatch,
  SeoMetadataRecord,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface CreateCategoryRecord extends SeoMetadataRecord {
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly imageUrl: string | null;
  readonly bannerImageUrl: string | null;
  readonly specSchema: SpecFieldDefRow[];
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateCategoryRecord extends SeoMetadataPatch, SoftDeletePatch {
  readonly parentId?: string | null;
  readonly name?: string;
  readonly slug?: string;
  readonly description?: string | null;
  readonly imageUrl?: string | null;
  readonly bannerImageUrl?: string | null;
  readonly specSchema?: SpecFieldDefRow[];
  readonly sortOrder?: number;
}

export interface AdminCategoriesFilter extends AdminListFilter {
  readonly parentId?: string;
  readonly rootOnly?: boolean;
}

export const SITEMAP_TYPES = ['category', 'product', 'article'] as const;
export type SitemapType = (typeof SITEMAP_TYPES)[number];

export interface SitemapRow {
  readonly slug: string;
  readonly updatedAt: Date;
  readonly imageUrl?: string | null;
}

export interface SitemapPage {
  readonly type: SitemapType;
  readonly entries: readonly SitemapRow[];
  readonly nextCursor: string | null;
}

export interface CategoryWithParentRow extends CategoryRow {
  readonly parentName: string | null;
  readonly parentSlug: string | null;
  readonly parentIsActive: boolean | null;
  readonly parentDeletedAt: Date | null;
  readonly parentSpecSchema: SpecFieldDefRow[] | null;
}

export interface CatalogRepository {
  listActive(filter?: {
    readonly query?: string;
    readonly parentId?: string;
    readonly rootOnly?: boolean;
  }): Promise<readonly CategoryWithParentRow[]>;
  listAdminCursor(
    params: AdminCategoriesFilter & CursorListParams,
  ): Promise<readonly CategoryWithParentRow[]>;
  listAdminOffset(
    params: AdminCategoriesFilter & OffsetListParams,
  ): Promise<OffsetListResult<CategoryWithParentRow>>;
  findById(id: string): Promise<CategoryWithParentRow | null>;
  findByIds(ids: readonly string[]): Promise<readonly CategoryWithParentRow[]>;
  findActiveBySlug(slug: string): Promise<CategoryWithParentRow | null>;
  listActiveChildren(parentId: string): Promise<readonly CategoryWithParentRow[]>;
  hasNonDeletedChildren(parentId: string): Promise<boolean>;
  hasAnyChildren(parentId: string): Promise<boolean>;
  hasNonDeletedProducts(categoryId: string): Promise<boolean>;
  create(input: CreateCategoryRecord): Promise<CategoryRow>;
  updateById(id: string, patch: UpdateCategoryRecord): Promise<CategoryRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
  bulkUpdateByIds(
    ids: readonly string[],
    patch: Pick<UpdateCategoryRecord, 'sortOrder' | 'isActive' | 'updatedBy'>,
    now: Date,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
  bulkSoftDeleteByIds(
    ids: readonly string[],
    now: Date,
    updatedBy?: string | null,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
  listSitemapIndex(): Promise<{
    readonly categories: readonly SitemapRow[];
    readonly products: readonly SitemapRow[];
    readonly articles: readonly SitemapRow[];
  }>;
  listSitemapPage(
    type: SitemapType,
    cursor: string | undefined,
    limit: number,
  ): Promise<SitemapPage>;
}
