import type {
  ProductCustomSpecRow,
  ProductMediaItemRow,
  ProductRow,
  ProductSpecsMap,
} from '@/db/schema/products.ts';
import type {
  ProductSort,
  ProductSpecFilter,
  ProductType,
} from '@/modules/products/products.schema.ts';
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

export type ProductSortCursor =
  | { readonly sort: 'newest'; readonly createdAt: Date; readonly id: string }
  | { readonly sort: 'price_asc'; readonly priceIdr: number; readonly id: string }
  | { readonly sort: 'price_desc'; readonly priceIdr: number; readonly id: string }
  | {
      readonly sort: 'rating_desc';
      readonly ratingAvg: string;
      readonly reviewCount: number;
      readonly id: string;
    }
  | { readonly sort: 'relevance'; readonly score: number; readonly id: string };

export interface ProductCardRow extends SoftDeletableEntity {
  readonly categoryId: string;
  readonly categoryName: string;
  readonly categorySlug: string;
  readonly brandId: string | null;
  readonly brandName: string | null;
  readonly brandLogoUrl: string | null;
  readonly brandSlug: string | null;
  readonly name: string;
  readonly slug: string;
  readonly sku: string | null;
  readonly productType: string;
  readonly priceIdr: number;
  readonly requiresQuote: boolean;
  readonly stock: number;
  readonly isFeatured: boolean;
  readonly primaryImageUrl: string | null;
  readonly brochureUrl: string | null;
  readonly ratingAvg: string;
  readonly reviewCount: number;
  /** Present only when `sort=relevance`; used as the continuation value of the cursor. */
  readonly relevanceScore?: number;
}

export interface ProductSparepartCardRow extends ProductCardRow {
  readonly note: string | null;
}

export interface ListPublicProductsFilter {
  readonly limit: number;
  readonly sort?: ProductSort;
  readonly cursor?: ProductSortCursor;
  readonly categorySlug?: string;
  readonly categoryId?: string;
  readonly categoryIds?: readonly string[];
  readonly brandId?: string;
  readonly brandSlugs?: readonly string[];
  readonly isFeatured?: boolean;
  readonly productType?: ProductType;
  readonly requiresQuote?: boolean;
  readonly inStock?: boolean;
  readonly minRating?: number;
  readonly minPrice?: number;
  readonly maxPrice?: number;
  readonly specFilters?: readonly ProductSpecFilter[];
  readonly query?: string;
}

export interface ListAdminProductsFilter extends AdminDateListFilter {
  readonly categoryId?: string;
  readonly brandId?: string;
  readonly brandSlugs?: readonly string[];
  readonly productType?: ProductType;
  readonly isFeatured?: boolean;
  readonly requiresQuote?: boolean;
  readonly inStock?: boolean;
}

export interface CreateProductRecord extends SeoMetadataRecord {
  readonly id: string;
  readonly categoryId: string;
  readonly brandId: string | null;
  readonly brandSlug: string | null;
  readonly name: string;
  readonly slug: string;
  readonly sku: string | null;
  readonly productType: ProductType;
  readonly descriptionMd: string | null;
  readonly priceIdr: number;
  readonly requiresQuote: boolean;
  readonly stock: number;
  readonly isFeatured: boolean;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly primaryImageUrl: string | null;
  readonly brochureUrl: string | null;
  readonly media: ProductMediaItemRow[];
  readonly specs: ProductSpecsMap;
  readonly customSpecs: ProductCustomSpecRow[];
  readonly lengthCm: string | null;
  readonly widthCm: string | null;
  readonly heightCm: string | null;
  readonly weightKg: string | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateProductRecord extends SeoMetadataPatch, SoftDeletePatch {
  readonly categoryId?: string;
  readonly brandId?: string | null;
  readonly brandSlug?: string | null;
  readonly name?: string;
  readonly slug?: string;
  readonly sku?: string | null;
  readonly productType?: ProductType;
  readonly descriptionMd?: string | null;
  readonly priceIdr?: number;
  readonly requiresQuote?: boolean;
  readonly stock?: number;
  readonly isFeatured?: boolean;
  readonly primaryImageUrl?: string | null;
  readonly brochureUrl?: string | null;
  readonly media?: ProductMediaItemRow[];
  readonly specs?: ProductSpecsMap;
  readonly customSpecs?: ProductCustomSpecRow[];
  readonly lengthCm?: string | null;
  readonly widthCm?: string | null;
  readonly heightCm?: string | null;
  readonly weightKg?: string | null;
}

export interface ProductsRepository {
  listPublicCursor(filter: ListPublicProductsFilter): Promise<readonly ProductCardRow[]>;
  listPublicOffset(
    filter: Omit<ListPublicProductsFilter, 'cursor'> & { readonly offset: number },
  ): Promise<OffsetListResult<ProductCardRow>>;
  listAdminCursor(
    params: ListAdminProductsFilter & CursorListParams,
  ): Promise<readonly ProductCardRow[]>;
  listAdminOffset(
    params: ListAdminProductsFilter & OffsetListParams,
  ): Promise<OffsetListResult<ProductCardRow>>;
  findActiveBySlug(slug: string): Promise<ProductRow | null>;
  findById(id: string): Promise<ProductRow | null>;
  findActiveByIds(ids: readonly string[]): Promise<readonly ProductRow[]>;
  findActiveBySlugs(slugs: readonly string[]): Promise<readonly ProductRow[]>;
  findActiveCardsByIds(ids: readonly string[]): Promise<readonly ProductCardRow[]>;
  listRecommendations(params: {
    readonly categoryId?: string;
    readonly categoryIds?: readonly string[];
    readonly excludeProductId?: string;
    readonly limit: number;
  }): Promise<readonly ProductCardRow[]>;
  listSparepartsCursor(
    params: CursorListParams & {
      readonly parentProductId: string;
      readonly query?: string;
    },
  ): Promise<readonly ProductSparepartCardRow[]>;
  listSparepartsOffset(
    params: OffsetListParams & {
      readonly parentProductId: string;
      readonly query?: string;
    },
  ): Promise<OffsetListResult<ProductSparepartCardRow>>;
  replaceSpareparts(
    parentProductId: string,
    items: readonly { readonly sparepartProductId: string; readonly note?: string }[],
  ): Promise<readonly ProductSparepartCardRow[]>;
  create(input: CreateProductRecord): Promise<ProductRow>;
  updateById(id: string, patch: UpdateProductRecord): Promise<ProductRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
  findByIds(ids: readonly string[]): Promise<readonly ProductRow[]>;
  bulkUpdateByIds(
    ids: readonly string[],
    patch: Pick<
      UpdateProductRecord,
      | 'categoryId'
      | 'brandId'
      | 'brandSlug'
      | 'productType'
      | 'isFeatured'
      | 'requiresQuote'
      | 'brochureUrl'
      | 'isActive'
      | 'updatedBy'
    >,
    now: Date,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
  bulkUpdateBrochures(
    items: readonly { readonly id: string; readonly brochureUrl: string | null }[],
    now: Date,
    updatedBy?: string | null,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
  bulkSoftDeleteByIds(
    ids: readonly string[],
    now: Date,
    updatedBy?: string | null,
  ): Promise<readonly { readonly id: string; readonly slug: string }[]>;
}
