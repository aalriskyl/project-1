import { z } from 'zod';
import type { BrandRow } from '@/db/schema/brands.ts';
import type { CategoryRow } from '@/db/schema/categories.ts';
import type {
  ProductCustomSpecRow,
  ProductMediaItemRow,
  ProductRow,
  ProductSpecsMap,
} from '@/db/schema/products.ts';
import { type ResponseCache, noopCache } from '@/lib/cache/cache.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { NotFoundError, ValidationError, type ValidationIssueDetail } from '@/lib/shared/errors.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { BulkDeleteBody, BulkDeleteResult, BulkUpdateResult } from '@/lib/api/bulk.ts';
import { publicView } from '@/lib/api/response.ts';
import {
  assertCursorOrPage,
  buildCursorPage,
  buildOffsetPage,
  type CursorPage,
  decodeCursor,
  encodeCursor,
  paginateAdminList,
} from '@/lib/api/pagination.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { slugify } from '@/lib/shared/slug.ts';
import { normalizeSearchText } from '@/lib/api/search.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { noopRedirectRepository } from '@/modules/seo/redirects.repository.ts';
import type { RedirectRepository } from '@/types/redirects.types.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { RelatedProductCard } from '@/modules/articles/articles.schema.ts';
import type { BrandsRepository } from '@/types/brands.types.ts';
import type { CatalogRepository, CategoryWithParentRow } from '@/types/catalog.types.ts';
import type { SpecFieldDef } from '@/modules/catalog/catalog.schema.ts';
import { mergeEffectiveSpecSchema } from '@/modules/catalog/catalog.service.ts';
import type { ProductCardRow } from '@/types/products.types.ts';
import { ProductCardSchema, ProductDetailSchema } from '@/modules/products/products.schema.ts';
import type {
  BulkUpdateProductsBody,
  CompareProductsQuery,
  CreateProductBody,
  GetProductDetailQuery,
  ListAdminProductsQuery,
  ListProductSparepartsQuery,
  ListProductsQuery,
  ProductCard,
  ProductCustomSpecItem,
  ProductDetail,
  ProductMediaItemInput,
  ProductSelectOption,
  ProductSort,
  ProductSparepartLinkItem,
  ProductType,
  RecommendationsQuery,
  ReplaceSparepartsBody,
  SelectProductsQuery,
  UpdateProductBody,
} from '@/modules/products/products.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type {
  ProductSortCursor,
  ProductSparepartCardRow,
  ProductsRepository,
} from '@/types/products.types.ts';

const COMPARE_MIN_ITEMS = 2;
const COMPARE_MAX_ITEMS = 4;
const DEFAULT_RELATED_LIMIT = 6;
const MAX_PRODUCT_SELECT_ITEMS = 500;
const PRODUCT_DETAIL_CACHE_TTL_SEC = 60;
const PRODUCT_LIST_CACHE_TTL_SEC = 30;

const CachedProductListSchema = z.object({
  data: z.array(ProductCardSchema),
  meta: z.object({
    mode: z.enum(['cursor', 'offset']),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    limit: z.number().int(),
    page: z.number().int().min(1).optional(),
    total: z.number().int().nonnegative().optional(),
    totalPages: z.number().int().nonnegative().optional(),
  }),
});

type ProductSpecFilters = NonNullable<ListProductsQuery['specs']>;

/** Order-independent projection for repeatable spec-filter cache keys. */
function normalizeSpecFilters(filters: ProductSpecFilters) {
  return [...filters]
    .map((filter) => ({ key: filter.key, op: filter.op, value: filter.value }))
    .sort(
      (a, b) =>
        a.key.localeCompare(b.key) ||
        a.op.localeCompare(b.op) ||
        String(a.value).localeCompare(String(b.value)),
    );
}

const MAX_CACHED_PUBLIC_PRODUCT_PAGE = 5;

function hasDynamicProductFilters(query: ListProductsQuery): boolean {
  return (
    query.q !== undefined ||
    query.specs !== undefined ||
    query.minPrice !== undefined ||
    query.maxPrice !== undefined ||
    query.minRating !== undefined ||
    query.categorySlug !== undefined ||
    query.categoryId !== undefined ||
    query.brandId !== undefined ||
    query.brandSlug !== undefined
  );
}

function buildPublicProductsCacheKey(query: ListProductsQuery): string | null {
  // Cursor pages depend on the decoded cursor and would fragment the key space.
  if (query.cursor !== undefined) {
    return null;
  }
  // Deep pagination pages are rarely revisited and would expand Redis key cardinality.
  if (query.page !== undefined && query.page > MAX_CACHED_PUBLIC_PRODUCT_PAGE) {
    return null;
  }
  // Dynamic filters are only cached in bounded `page` mode (and only when non-empty
  // so arbitrary nonexistent slugs/UUIDs/terms cannot exhaust Redis memory).
  if (hasDynamicProductFilters(query) && query.page === undefined) {
    return null;
  }

  // Must match the effective sort used by the query itself, otherwise `?q=`
  // without an explicit sort would collide with the `newest` cache entry.
  const effectiveSort = query.sort ?? (query.q !== undefined ? 'relevance' : 'newest');
  // A canonical JSON object cannot be forged by embedding delimiters in `q` or a spec
  // value, which a colon-separated key could. Field order is fixed by construction.
  const canonical = {
    catSlug: query.categorySlug ?? '',
    catId: query.categoryId ?? '',
    brandId: query.brandId ?? '',
    brands: query.brandSlug !== undefined ? [...query.brandSlug].sort() : [],
    featured: query.isFeatured ?? null,
    type: query.type ?? '',
    quote: query.requiresQuote ?? null,
    stock: query.inStock ?? null,
    sort: effectiveSort,
    page: query.page ?? null,
    limit: query.limit,
    q: query.q === undefined ? '' : normalizeSearchText(query.q),
    specs: query.specs === undefined ? [] : normalizeSpecFilters(query.specs),
    minPrice: query.minPrice ?? null,
    maxPrice: query.maxPrice ?? null,
    minRating: query.minRating ?? null,
  };
  return `products:public:list:v2:${JSON.stringify(canonical)}`;
}

const UuidValidator = z.uuid();
const SlugValidator = z
  .string()
  .min(1)
  .max(280)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const MAX_POSTGRES_INT4 = 2_147_483_647;

const ProductSortCursorPayloadSchema = z.discriminatedUnion('sort', [
  z.object({
    sort: z.literal('price_asc'),
    priceIdr: z.number().int().nonnegative(),
    id: z.uuid(),
  }),
  z.object({
    sort: z.literal('price_desc'),
    priceIdr: z.number().int().nonnegative(),
    id: z.uuid(),
  }),
  z.object({
    sort: z.literal('rating_desc'),
    ratingAvg: z
      .string()
      .regex(/^\d+(?:\.\d{1,2})?$/)
      .refine((value) => {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 && parsed <= 5;
      }, 'ratingAvg must be between 0 and 5'),
    reviewCount: z.number().int().min(0).max(MAX_POSTGRES_INT4),
    id: z.uuid(),
  }),
  z.object({
    sort: z.literal('relevance'),
    score: z.number().finite().nonnegative(),
    id: z.uuid(),
  }),
]);

function encodeProductSortCursor(sort: ProductSort, row: ProductCardRow): string {
  if (sort === 'newest') {
    return encodeCursor(row);
  }
  const payload =
    sort === 'relevance'
      ? { sort, score: row.relevanceScore ?? 0, id: row.id }
      : sort === 'rating_desc'
        ? { sort, ratingAvg: row.ratingAvg, reviewCount: row.reviewCount, id: row.id }
        : { sort, priceIdr: row.priceIdr, id: row.id };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeProductSortCursor(rawCursor: string, sort: ProductSort): ProductSortCursor {
  if (sort === 'newest') {
    const decoded = decodeCursor(rawCursor);
    return { sort: 'newest', createdAt: decoded.createdAt, id: decoded.id };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
  } catch {
    throw new ValidationError('Invalid pagination cursor', [
      { field: 'cursor', message: 'Malformed pagination cursor' },
    ]);
  }

  const validated = ProductSortCursorPayloadSchema.safeParse(parsedJson);
  if (!validated.success || validated.data.sort !== sort) {
    throw new ValidationError('Invalid pagination cursor for requested sort order', [
      { field: 'cursor', message: `Cursor does not match sort="${sort}"` },
    ]);
  }

  return validated.data;
}

export interface ProductsService {
  listPublicProducts(query: ListProductsQuery): Promise<CursorPage<ProductCard>>;
  selectPublicProducts(query: SelectProductsQuery): Promise<readonly ProductSelectOption[]>;
  getPublicProductBySlug(slug: string, query: GetProductDetailQuery): Promise<ProductDetail>;
  getPublicProductById(id: string): Promise<ProductDetail>;
  compareProducts(query: CompareProductsQuery): Promise<{
    readonly specSchema: readonly SpecFieldDef[];
    readonly products: readonly ProductDetail[];
  }>;
  listRecommendations(query: RecommendationsQuery): Promise<readonly ProductCard[]>;
  listProductSpareparts(
    productId: string,
    query: ListProductSparepartsQuery,
  ): Promise<CursorPage<ProductSparepartLinkItem>>;
  resolveRelatedProductCards(productIds: readonly string[]): Promise<readonly RelatedProductCard[]>;
  listAdminProducts(
    actor: AuthUser,
    query: ListAdminProductsQuery,
  ): Promise<CursorPage<ProductCard>>;
  getAdminProductById(actor: AuthUser, id: string): Promise<ProductDetail>;
  createProduct(actor: AuthUser, input: CreateProductBody): Promise<ProductDetail>;
  updateProduct(actor: AuthUser, id: string, input: UpdateProductBody): Promise<ProductDetail>;
  deleteProduct(actor: AuthUser, id: string): Promise<void>;
  bulkUpdateProducts(actor: AuthUser, input: BulkUpdateProductsBody): Promise<BulkUpdateResult>;
  bulkDeleteProducts(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult>;
  replaceProductSpareparts(
    actor: AuthUser,
    productId: string,
    body: ReplaceSparepartsBody,
  ): Promise<readonly ProductSparepartLinkItem[]>;
}

function normalizeProductType(raw: string): ProductType {
  return raw === 'sparepart' ? 'sparepart' : 'equipment';
}

function parseNumericNullable(raw: string | null): number | null {
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatNumericInput(value: number | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  return value.toFixed(2);
}

export function serializeProductCard(row: ProductCardRow): ProductCard {
  return {
    id: row.id,
    categoryId: row.categoryId,
    category: {
      id: row.categoryId,
      name: row.categoryName,
      slug: row.categorySlug,
    },
    brandId: row.brandId,
    brand:
      row.brandId !== null && row.brandName !== null && row.brandSlug !== null
        ? {
            id: row.brandId,
            name: row.brandName,
            slug: row.brandSlug,
            logoUrl: row.brandLogoUrl,
          }
        : null,
    brandSlug: row.brandSlug,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    productType: normalizeProductType(row.productType),
    priceIdr: row.priceIdr,
    requiresQuote: row.requiresQuote,
    stock: row.stock,
    isFeatured: row.isFeatured,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    primaryImageUrl: row.primaryImageUrl,
    brochureUrl: row.brochureUrl,
    ratingAvg: Number(row.ratingAvg),
    reviewCount: row.reviewCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeSparepartItem(row: ProductSparepartCardRow): ProductSparepartLinkItem {
  return {
    ...serializeProductCard(row),
    note: row.note,
  };
}

function normalizeMediaItems(items: readonly ProductMediaItemInput[]): {
  readonly media: ProductMediaItemRow[];
  readonly primaryImageUrl: string | null;
} {
  const normalized: ProductMediaItemRow[] = items.map((item) => ({
    id: item.id ?? generateId(),
    type: item.type,
    url: item.url,
    ...(item.altText !== undefined && item.altText.length > 0 ? { altText: item.altText } : {}),
  }));

  const firstImage = normalized.find((m) => m.type === 'image');
  return {
    media: normalized,
    primaryImageUrl: firstImage?.url ?? null,
  };
}

function normalizeCustomSpecs(items: readonly ProductCustomSpecItem[]): ProductCustomSpecRow[] {
  return items.map((item) => ({
    label: item.label,
    value: item.value,
    ...(item.unit !== undefined && item.unit.length > 0 ? { unit: item.unit } : {}),
  }));
}

function validateSpecsAgainstSchema(
  specs: ProductSpecsMap,
  effectiveSchema: readonly SpecFieldDef[],
): void {
  const entries = Object.entries(specs);
  if (entries.length === 0) {
    return;
  }

  const schemaByKey = new Map(effectiveSchema.map((field) => [field.key, field]));
  const issues: ValidationIssueDetail[] = [];

  for (const [key, value] of entries) {
    const def = schemaByKey.get(key);
    if (def === undefined) {
      if (effectiveSchema.length > 0) {
        issues.push({
          field: `specs.${key}`,
          message: `Unknown specification key "${key}" for the selected category`,
        });
      }
      continue;
    }

    if (def.type === 'number' && typeof value !== 'number') {
      issues.push({
        field: `specs.${key}`,
        message: `"${def.label}" must be a number`,
      });
    } else if (def.type === 'boolean' && typeof value !== 'boolean') {
      issues.push({
        field: `specs.${key}`,
        message: `"${def.label}" must be a boolean`,
      });
    } else if (def.type === 'text' && typeof value !== 'string') {
      issues.push({
        field: `specs.${key}`,
        message: `"${def.label}" must be a string`,
      });
    }
  }

  if (issues.length > 0) {
    throw new ValidationError('Product specs failed category schema validation', issues);
  }
}

export function createProductsService(
  productsRepo: ProductsRepository,
  catalogRepo: CatalogRepository,
  revalidator: RevalidateNotifier = revalidateNotifier,
  redirectsRepo: RedirectRepository = noopRedirectRepository,
  cache: ResponseCache = noopCache,
  brandsRepo?: BrandsRepository,
  auditRecorder: AuditLogRecorder = noopAuditRecorder,
): ProductsService {
  async function resolveBrandForProduct(params: {
    readonly brandId?: string | null;
    readonly brandSlug?: string | null;
    readonly productType: ProductType;
  }): Promise<{
    readonly brandId: string | null;
    readonly brandSlug: string | null;
    readonly brand: BrandRow | null;
  }> {
    if (params.brandId !== undefined) {
      if (params.brandId === null) {
        return { brandId: null, brandSlug: params.brandSlug ?? null, brand: null };
      }
      if (brandsRepo === undefined) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }
      const brand = await brandsRepo.findById(params.brandId);
      if (brand === null || !isRecordActive(brand)) {
        throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
      }
      if (brand.scope !== 'both' && brand.scope !== params.productType) {
        throw new ValidationError(
          `Brand "${brand.name}" is restricted to "${brand.scope}" products`,
          [
            {
              field: 'brandId',
              message: `Brand scope "${brand.scope}" does not match productType "${params.productType}"`,
            },
          ],
          'BRAND_SCOPE_MISMATCH',
        );
      }
      return { brandId: brand.id, brandSlug: brand.slug, brand };
    }

    if (params.brandSlug !== undefined && params.brandSlug !== null && brandsRepo !== undefined) {
      const matched = await brandsRepo.findActiveBySlug(params.brandSlug);
      if (matched !== null && (matched.scope === 'both' || matched.scope === params.productType)) {
        return { brandId: matched.id, brandSlug: matched.slug, brand: matched };
      }
    }

    return { brandId: null, brandSlug: params.brandSlug ?? null, brand: null };
  }

  async function loadBrandById(
    brandId: string | null,
    options: { readonly activeOnly?: boolean } = {},
  ): Promise<BrandRow | null> {
    if (brandId === null || brandsRepo === undefined) return null;
    const found = await brandsRepo.findById(brandId);
    if (found === null) return null;
    if (options.activeOnly === true && !isRecordActive(found)) return null;
    return found;
  }

  async function resolveCategoryWithSchema(categoryId: string): Promise<{
    readonly category: CategoryWithParentRow;
    readonly isHierarchyActive: boolean;
    readonly effectiveSpecSchema: SpecFieldDef[];
  }> {
    const category = await catalogRepo.findById(categoryId);
    if (category === null) {
      throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
    }

    const isHierarchyActive =
      isRecordActive(category) &&
      (category.parentId === null ||
        (category.parentIsActive === true && category.parentDeletedAt === null));

    return {
      category,
      isHierarchyActive,
      effectiveSpecSchema: mergeEffectiveSpecSchema(
        category.parentSpecSchema ?? [],
        category.specSchema,
      ),
    };
  }

  function serializeProductDetail(
    row: ProductRow,
    category: CategoryRow,
    effectiveSpecSchema: readonly SpecFieldDef[],
    extras?: {
      readonly brand?: BrandRow | null;
      readonly spareparts?: readonly ProductSparepartLinkItem[];
      readonly related?: readonly ProductCard[];
      readonly publicView?: boolean;
    },
  ): ProductDetail {
    const detail = {
      ...serializeProductCard({
        ...row,
        categoryName: category.name,
        categorySlug: category.slug,
        brandName: extras?.brand?.name ?? null,
        brandLogoUrl: extras?.brand?.logoUrl ?? null,
      }),
      descriptionMd: row.descriptionMd,
      metaTitle: row.metaTitle,
      metaDescription: row.metaDescription,
      focusKeyword: row.focusKeyword,
      canonicalUrl: row.canonicalUrl,
      noIndex: row.noIndex,
      ogImageUrl: row.ogImageUrl,
      media: row.media.map((m) => ({
        id: m.id,
        type: m.type,
        url: m.url,
        ...(m.altText !== undefined ? { altText: m.altText } : {}),
      })),
      specs: { ...row.specs },
      customSpecs: row.customSpecs.map((item) => ({
        label: item.label,
        value: item.value,
        ...(item.unit !== undefined ? { unit: item.unit } : {}),
      })),
      effectiveSpecSchema: [...effectiveSpecSchema],
      dimensions: {
        lengthCm: parseNumericNullable(row.lengthCm),
        widthCm: parseNumericNullable(row.widthCm),
        heightCm: parseNumericNullable(row.heightCm),
        weightKg: parseNumericNullable(row.weightKg),
      },
      ...(extras?.spareparts !== undefined
        ? {
            spareparts: extras.spareparts.map((item) =>
              extras.publicView === true ? publicView(item) : item,
            ),
          }
        : {}),
      ...(extras?.related !== undefined
        ? {
            related: extras.related.map((item) =>
              extras.publicView === true ? publicView(item) : item,
            ),
          }
        : {}),
    };
    return extras?.publicView === true ? publicView(detail) : detail;
  }

  return {
    async listPublicProducts(query: ListProductsQuery): Promise<CursorPage<ProductCard>> {
      assertCursorOrPage(query);
      if (
        query.minPrice !== undefined &&
        query.maxPrice !== undefined &&
        query.minPrice > query.maxPrice
      ) {
        throw new ValidationError('Invalid price range', [
          { field: 'minPrice', message: 'minPrice must be less than or equal to maxPrice' },
        ]);
      }

      const cacheKey = buildPublicProductsCacheKey(query);
      if (cacheKey !== null) {
        const cached = await cache.getJson(cacheKey, CachedProductListSchema);
        if (cached !== null) {
          return cached;
        }
      }
      const cacheTags = ['products', 'categories', 'brands'] as const;
      const tagSnapshot = cacheKey !== null ? await cache.snapshotTags(cacheTags) : undefined;

      const sort = query.sort ?? (query.q !== undefined ? 'relevance' : 'newest');
      const sharedFilter = {
        sort,
        ...(query.categorySlug !== undefined ? { categorySlug: query.categorySlug } : {}),
        ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
        ...(query.brandId !== undefined ? { brandId: query.brandId } : {}),
        ...(query.brandSlug !== undefined ? { brandSlugs: query.brandSlug } : {}),
        ...(query.isFeatured !== undefined ? { isFeatured: query.isFeatured } : {}),
        ...(query.type !== undefined ? { productType: query.type } : {}),
        ...(query.requiresQuote !== undefined ? { requiresQuote: query.requiresQuote } : {}),
        ...(query.inStock !== undefined ? { inStock: query.inStock } : {}),
        ...(query.minRating !== undefined ? { minRating: query.minRating } : {}),
        ...(query.minPrice !== undefined ? { minPrice: query.minPrice } : {}),
        ...(query.maxPrice !== undefined ? { maxPrice: query.maxPrice } : {}),
        ...(query.specs !== undefined ? { specFilters: query.specs } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      };

      const pageNumber = query.page;
      const page =
        pageNumber !== undefined
          ? await (async () => {
              const { items, total } = await productsRepo.listPublicOffset({
                ...sharedFilter,
                limit: query.limit,
                offset: (pageNumber - 1) * query.limit,
              });
              return buildOffsetPage(
                items.map((row) => publicView(serializeProductCard(row))),
                total,
                pageNumber,
                query.limit,
              );
            })()
          : await (async () => {
              const decodedCursor =
                query.cursor !== undefined
                  ? decodeProductSortCursor(query.cursor, sort)
                  : undefined;
              const rows = await productsRepo.listPublicCursor({
                ...sharedFilter,
                limit: query.limit + 1,
                ...(decodedCursor !== undefined ? { cursor: decodedCursor } : {}),
              });
              return buildCursorPage(
                rows,
                query.limit,
                (row) => publicView(serializeProductCard(row)),
                (lastItem) => encodeProductSortCursor(sort, lastItem),
              );
            })();

      if (cacheKey !== null && (!hasDynamicProductFilters(query) || page.data.length > 0)) {
        await cache.setJson(cacheKey, page, PRODUCT_LIST_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      }
      return page;
    },

    async selectPublicProducts(
      query: SelectProductsQuery,
    ): Promise<readonly ProductSelectOption[]> {
      const sort = query.q !== undefined ? 'relevance' : 'newest';
      const rows = await productsRepo.listPublicCursor({
        limit: MAX_PRODUCT_SELECT_ITEMS,
        sort,
        ...(query.type !== undefined ? { productType: query.type } : {}),
        ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      });

      const options: ProductSelectOption[] = rows.map((row) => ({
        id: row.id,
        name: row.name,
      }));

      if (query.q === undefined) {
        options.sort((a, b) => a.name.localeCompare(b.name));
      }

      return options;
    },

    async getPublicProductBySlug(
      slug: string,
      query: GetProductDetailQuery,
    ): Promise<ProductDetail> {
      const includeKey = [...(query.include ?? [])].sort().join(',');
      const cacheKey = `product:detail:v2:${slug}:${includeKey}`;
      const cached = await cache.getJson(cacheKey, ProductDetailSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = [
        `product:${slug}`,
        // Embedded related/sparepart cards can change when any product changes.
        'products',
        'categories',
        'brands',
      ] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const product = await productsRepo.findActiveBySlug(slug);
      if (product === null) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      const includeSet = new Set(query.include ?? []);
      const [schemaInfo, brand, sparepartRows, relatedRows] = await Promise.all([
        resolveCategoryWithSchema(product.categoryId),
        loadBrandById(product.brandId, { activeOnly: true }),
        productsRepo.listSparepartsCursor({ parentProductId: product.id, limit: 24 }),
        includeSet.has('related')
          ? productsRepo.listRecommendations({
              categoryId: product.categoryId,
              excludeProductId: product.id,
              limit: DEFAULT_RELATED_LIMIT,
            })
          : Promise.resolve(undefined),
      ]);
      if (!schemaInfo.isHierarchyActive) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      const detail = serializeProductDetail(
        product,
        schemaInfo.category,
        schemaInfo.effectiveSpecSchema,
        {
          brand,
          spareparts: sparepartRows.map(serializeSparepartItem),
          ...(relatedRows !== undefined ? { related: relatedRows.map(serializeProductCard) } : {}),
          publicView: true,
        },
      );
      await cache.setJson(cacheKey, detail, PRODUCT_DETAIL_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return detail;
    },

    async getPublicProductById(id) {
      const [product] = await productsRepo.findActiveByIds([id]);
      if (product === undefined) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }
      const [schemaInfo, brand, sparepartRows] = await Promise.all([
        resolveCategoryWithSchema(product.categoryId),
        loadBrandById(product.brandId, { activeOnly: true }),
        productsRepo.listSparepartsCursor({ parentProductId: product.id, limit: 24 }),
      ]);
      if (!schemaInfo.isHierarchyActive) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }
      return serializeProductDetail(product, schemaInfo.category, schemaInfo.effectiveSpecSchema, {
        brand,
        spareparts: sparepartRows.map(serializeSparepartItem),
        publicView: true,
      });
    },

    async compareProducts(query: CompareProductsQuery) {
      let orderedRows: ProductRow[];

      if (query.ids !== undefined) {
        const rawIds = [
          ...new Set(
            query.ids
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
          ),
        ];
        if (rawIds.length < COMPARE_MIN_ITEMS || rawIds.length > COMPARE_MAX_ITEMS) {
          throw new ValidationError(
            `Compare requires between ${COMPARE_MIN_ITEMS} and ${COMPARE_MAX_ITEMS} unique products`,
            [{ field: 'ids', message: 'Must specify 2 to 4 unique UUIDs' }],
          );
        }
        for (const id of rawIds) {
          if (!UuidValidator.safeParse(id).success) {
            throw new ValidationError('Invalid UUID in compare ids', [
              { field: 'ids', message: `Invalid UUID "${id}"` },
            ]);
          }
        }
        const fetched = await productsRepo.findActiveByIds(rawIds);
        const byId = new Map(fetched.map((r) => [r.id, r]));
        orderedRows = rawIds.flatMap((id) => {
          const found = byId.get(id);
          return found !== undefined ? [found] : [];
        });
      } else {
        const rawSlugs = [
          ...new Set(
            (query.slugs ?? '')
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
          ),
        ];
        if (rawSlugs.length < COMPARE_MIN_ITEMS || rawSlugs.length > COMPARE_MAX_ITEMS) {
          throw new ValidationError(
            `Compare requires between ${COMPARE_MIN_ITEMS} and ${COMPARE_MAX_ITEMS} unique products`,
            [{ field: 'slugs', message: 'Must specify 2 to 4 unique slugs' }],
          );
        }
        for (const slug of rawSlugs) {
          if (!SlugValidator.safeParse(slug).success) {
            throw new ValidationError('Invalid slug in compare slugs', [
              { field: 'slugs', message: `Invalid slug "${slug}"` },
            ]);
          }
        }
        const fetched = await productsRepo.findActiveBySlugs(rawSlugs);
        const bySlug = new Map(fetched.map((r) => [r.slug, r]));
        orderedRows = rawSlugs.flatMap((slug) => {
          const found = bySlug.get(slug);
          return found !== undefined ? [found] : [];
        });
      }

      if (orderedRows.length < COMPARE_MIN_ITEMS) {
        throw new ValidationError(
          'At least 2 active products are required for comparison',
          [
            {
              field: query.slugs !== undefined ? 'slugs' : 'ids',
              message: `Provide at least ${COMPARE_MIN_ITEMS} matching active products`,
            },
          ],
          'COMPARE_PRODUCTS_NOT_FOUND',
        );
      }

      const uniqueCatIds = [...new Set(orderedRows.map((r) => r.categoryId))];
      const fetchedCats = await catalogRepo.findByIds(uniqueCatIds);
      const catById = new Map(fetchedCats.map((c) => [c.id, c]));
      const missingParentIds = [
        ...new Set(
          fetchedCats
            .map((c) => c.parentId)
            .filter((pid): pid is string => pid !== null && !catById.has(pid)),
        ),
      ];
      if (missingParentIds.length > 0) {
        const fetchedParents = await catalogRepo.findByIds(missingParentIds);
        for (const parent of fetchedParents) {
          catById.set(parent.id, parent);
        }
      }

      const schemaByCatId = new Map<string, SpecFieldDef[]>();
      for (const catId of uniqueCatIds) {
        const category = catById.get(catId);
        if (category === undefined) {
          throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
        }
        const parent = category.parentId !== null ? (catById.get(category.parentId) ?? null) : null;
        schemaByCatId.set(
          catId,
          mergeEffectiveSpecSchema(parent?.specSchema ?? [], category.specSchema),
        );
      }

      // Build deterministic union of specSchema definitions across compared products
      const mergedDefsMap = new Map<string, SpecFieldDef>();
      for (const row of orderedRows) {
        const defs = schemaByCatId.get(row.categoryId) ?? [];
        for (const def of defs) {
          if (!mergedDefsMap.has(def.key)) {
            mergedDefsMap.set(def.key, def);
          }
        }
      }
      const unionSchema = [...mergedDefsMap.values()].sort(
        (a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key),
      );

      const uniqueBrandIds = [
        ...new Set(orderedRows.map((r) => r.brandId).filter((id): id is string => id !== null)),
      ];
      const fetchedBrands =
        uniqueBrandIds.length > 0 && brandsRepo !== undefined
          ? await brandsRepo.findByIds(uniqueBrandIds)
          : [];
      const brandById = new Map(fetchedBrands.filter(isRecordActive).map((b) => [b.id, b]));

      return {
        specSchema: unionSchema,
        products: orderedRows.map((row) => {
          const category = catById.get(row.categoryId);
          if (category === undefined) {
            throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
          }
          return serializeProductDetail(row, category, schemaByCatId.get(row.categoryId) ?? [], {
            brand: row.brandId !== null ? (brandById.get(row.brandId) ?? null) : null,
            publicView: true,
          });
        }),
      };
    },

    async listRecommendations(query: RecommendationsQuery): Promise<readonly ProductCard[]> {
      let categoryIds: string[] | undefined;
      if (query.categoryId !== undefined) {
        const matchedCat = await catalogRepo.findById(query.categoryId);
        if (matchedCat === null || !isRecordActive(matchedCat)) {
          return [];
        }
        if (matchedCat.parentId === null) {
          const children = await catalogRepo.listActiveChildren(matchedCat.id);
          categoryIds = [matchedCat.id, ...children.map((child) => child.id)];
        } else {
          categoryIds = [matchedCat.id];
        }
      }

      const rows = await productsRepo.listRecommendations({
        ...(categoryIds !== undefined ? { categoryIds } : {}),
        ...(query.excludeProductId !== undefined
          ? { excludeProductId: query.excludeProductId }
          : {}),
        limit: query.limit,
      });
      return rows.map((row) => publicView(serializeProductCard(row)));
    },

    async listProductSpareparts(
      productId: string,
      query: ListProductSparepartsQuery,
    ): Promise<CursorPage<ProductSparepartLinkItem>> {
      assertCursorOrPage(query);
      const existing = await productsRepo.findById(productId);
      if (existing === null || !isRecordActive(existing)) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }
      const schemaInfo = await resolveCategoryWithSchema(existing.categoryId);
      if (!schemaInfo.isHierarchyActive) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      if (query.page !== undefined) {
        const offset = (query.page - 1) * query.limit;
        const { items, total } = await productsRepo.listSparepartsOffset({
          parentProductId: productId,
          limit: query.limit,
          offset,
          ...(query.q !== undefined ? { query: query.q } : {}),
        });
        return buildOffsetPage(
          items.map((row) => publicView(serializeSparepartItem(row))),
          total,
          query.page,
          query.limit,
        );
      }

      const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;
      const rows = await productsRepo.listSparepartsCursor({
        parentProductId: productId,
        limit: query.limit + 1,
        ...(decodedCursor !== undefined ? { cursor: decodedCursor } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      });

      return buildCursorPage(rows, query.limit, (row) => publicView(serializeSparepartItem(row)));
    },

    async resolveRelatedProductCards(
      productIds: readonly string[],
    ): Promise<readonly RelatedProductCard[]> {
      const cards = await productsRepo.findActiveCardsByIds(productIds);
      return cards.map((card) => ({
        id: card.id,
        name: card.name,
        slug: card.slug,
        category: {
          id: card.categoryId,
          name: card.categoryName,
          slug: card.categorySlug,
        },
        priceIdr: card.priceIdr,
        requiresQuote: card.requiresQuote,
        primaryImageUrl: card.primaryImageUrl,
        stock: card.stock,
      }));
    },

    async listAdminProducts(
      actor: AuthUser,
      query: ListAdminProductsQuery,
    ): Promise<CursorPage<ProductCard>> {
      assertAdminUser(actor);

      const filters = {
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.categoryId !== undefined ? { categoryId: query.categoryId } : {}),
        ...(query.brandId !== undefined ? { brandId: query.brandId } : {}),
        ...(query.brandSlug !== undefined ? { brandSlugs: query.brandSlug } : {}),
        ...(query.type !== undefined ? { productType: query.type } : {}),
        ...(query.isFeatured !== undefined ? { isFeatured: query.isFeatured } : {}),
        ...(query.requiresQuote !== undefined ? { requiresQuote: query.requiresQuote } : {}),
        ...(query.inStock !== undefined ? { inStock: query.inStock } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          productsRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          productsRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeProductCard,
      });
    },

    async getAdminProductById(actor: AuthUser, id: string): Promise<ProductDetail> {
      assertAdminUser(actor);
      const product = await productsRepo.findById(id);
      if (product === null) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }
      const [schemaInfo, brand, spareparts] = await Promise.all([
        resolveCategoryWithSchema(product.categoryId),
        loadBrandById(product.brandId),
        productsRepo.listSparepartsCursor({
          parentProductId: product.id,
          limit: 50,
        }),
      ]);
      return serializeProductDetail(product, schemaInfo.category, schemaInfo.effectiveSpecSchema, {
        brand,
        spareparts: spareparts.map(serializeSparepartItem),
      });
    },

    async createProduct(actor: AuthUser, input: CreateProductBody): Promise<ProductDetail> {
      assertAdminUser(actor);

      const schemaInfo = await resolveCategoryWithSchema(input.categoryId);
      const resolvedActive = resolveActiveStateInput(input) ?? true;
      if (resolvedActive && !schemaInfo.isHierarchyActive) {
        throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
      }
      validateSpecsAgainstSchema(input.specs, schemaInfo.effectiveSpecSchema);
      const resolvedBrand = await resolveBrandForProduct({
        ...(input.brandId !== undefined ? { brandId: input.brandId } : {}),
        ...(input.brandSlug !== undefined ? { brandSlug: input.brandSlug } : {}),
        productType: input.productType,
      });

      const resolvedSlug = input.slug ?? slugify(input.name, 260);
      if (
        resolvedSlug === 'select' ||
        resolvedSlug === 'compare' ||
        resolvedSlug === 'recommendations'
      ) {
        throw new ValidationError('Product slug is reserved', [
          {
            field: 'slug',
            message: `Slug "${resolvedSlug}" is reserved; provide an explicit custom slug`,
          },
        ]);
      }
      const { media, primaryImageUrl } = normalizeMediaItems(input.media);

      const created = await productsRepo.create({
        id: generateId(),
        categoryId: input.categoryId,
        brandId: resolvedBrand.brandId,
        brandSlug: resolvedBrand.brandSlug,
        name: input.name,
        slug: resolvedSlug,
        sku: input.sku ?? null,
        productType: input.productType,
        descriptionMd:
          input.descriptionMd !== undefined && input.descriptionMd !== null
            ? sanitizeMarkdown(input.descriptionMd)
            : null,
        metaTitle: input.metaTitle ?? null,
        metaDescription: input.metaDescription ?? null,
        focusKeyword: input.focusKeyword ?? null,
        canonicalUrl: input.canonicalUrl ?? null,
        noIndex: input.noIndex,
        ogImageUrl: input.ogImageUrl ?? null,
        priceIdr: input.priceIdr,
        requiresQuote: input.requiresQuote,
        stock: input.stock,
        isFeatured: input.isFeatured,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        primaryImageUrl,
        brochureUrl: input.brochureUrl ?? null,
        media,
        specs: input.specs,
        customSpecs: normalizeCustomSpecs(input.customSpecs),
        lengthCm: formatNumericInput(input.lengthCm),
        widthCm: formatNumericInput(input.widthCm),
        heightCm: formatNumericInput(input.heightCm),
        weightKg: formatNumericInput(input.weightKg),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await redirectsRepo.claimSlug('product', created.slug);
      await revalidator.notify(['products', `product:${created.slug}`, 'sitemap']);
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'products',
        resourceId: created.id,
        resourceLabel: created.name,
        metadata: { slug: created.slug, sku: created.sku, productType: created.productType },
      });
      return serializeProductDetail(created, schemaInfo.category, schemaInfo.effectiveSpecSchema, {
        brand: resolvedBrand.brand,
      });
    },

    async updateProduct(
      actor: AuthUser,
      id: string,
      input: UpdateProductBody,
    ): Promise<ProductDetail> {
      assertAdminUser(actor);

      const existing = await productsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      const nextCategoryId = input.categoryId ?? existing.categoryId;
      const nextProductType = input.productType ?? normalizeProductType(existing.productType);
      const schemaInfo = await resolveCategoryWithSchema(nextCategoryId);
      const nextActive = resolveActiveStateInput(input);
      const willBeActive = nextActive ?? isRecordActive(existing);
      if (
        (willBeActive ||
          (input.categoryId !== undefined && input.categoryId !== existing.categoryId)) &&
        !schemaInfo.isHierarchyActive
      ) {
        throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
      }
      const nextSpecs = input.specs ?? existing.specs;
      validateSpecsAgainstSchema(nextSpecs, schemaInfo.effectiveSpecSchema);

      let brandPatch: { readonly brandId?: string | null; readonly brandSlug?: string | null } = {};
      let resolvedBrandRow: BrandRow | null = null;
      if (input.brandId !== undefined) {
        const resolved = await resolveBrandForProduct({
          brandId: input.brandId,
          ...(input.brandSlug !== undefined ? { brandSlug: input.brandSlug } : {}),
          productType: nextProductType,
        });
        brandPatch = { brandId: resolved.brandId, brandSlug: resolved.brandSlug };
        resolvedBrandRow = resolved.brand;
      } else if (input.brandSlug !== undefined) {
        const resolved = await resolveBrandForProduct({
          brandSlug: input.brandSlug,
          productType: nextProductType,
        });
        brandPatch = { brandId: resolved.brandId, brandSlug: resolved.brandSlug };
        resolvedBrandRow = resolved.brand;
      } else if (existing.brandId !== null) {
        if (input.productType !== undefined && input.productType !== existing.productType) {
          const resolved = await resolveBrandForProduct({
            brandId: existing.brandId,
            productType: nextProductType,
          });
          resolvedBrandRow = resolved.brand;
        } else {
          resolvedBrandRow = await loadBrandById(existing.brandId);
        }
      }

      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const normalizedMedia =
        input.media !== undefined ? normalizeMediaItems(input.media) : undefined;

      const updated = await productsRepo.updateById(id, {
        ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
        ...brandPatch,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.sku !== undefined ? { sku: input.sku } : {}),
        ...(input.productType !== undefined ? { productType: input.productType } : {}),
        ...(input.descriptionMd !== undefined
          ? {
              descriptionMd:
                input.descriptionMd !== null ? sanitizeMarkdown(input.descriptionMd) : null,
            }
          : {}),
        ...(input.metaTitle !== undefined ? { metaTitle: input.metaTitle } : {}),
        ...(input.metaDescription !== undefined ? { metaDescription: input.metaDescription } : {}),
        ...(input.focusKeyword !== undefined ? { focusKeyword: input.focusKeyword } : {}),
        ...(input.canonicalUrl !== undefined ? { canonicalUrl: input.canonicalUrl } : {}),
        ...(input.noIndex !== undefined ? { noIndex: input.noIndex } : {}),
        ...(input.ogImageUrl !== undefined ? { ogImageUrl: input.ogImageUrl } : {}),
        ...(input.priceIdr !== undefined ? { priceIdr: input.priceIdr } : {}),
        ...(input.requiresQuote !== undefined ? { requiresQuote: input.requiresQuote } : {}),
        ...(input.stock !== undefined ? { stock: input.stock } : {}),
        ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
        ...activePatch,
        ...(normalizedMedia !== undefined
          ? {
              media: normalizedMedia.media,
              primaryImageUrl: normalizedMedia.primaryImageUrl,
            }
          : {}),
        ...(input.brochureUrl !== undefined ? { brochureUrl: input.brochureUrl } : {}),
        ...(input.specs !== undefined ? { specs: input.specs } : {}),
        ...(input.customSpecs !== undefined
          ? { customSpecs: normalizeCustomSpecs(input.customSpecs) }
          : {}),
        ...(input.lengthCm !== undefined ? { lengthCm: formatNumericInput(input.lengthCm) } : {}),
        ...(input.widthCm !== undefined ? { widthCm: formatNumericInput(input.widthCm) } : {}),
        ...(input.heightCm !== undefined ? { heightCm: formatNumericInput(input.heightCm) } : {}),
        ...(input.weightKg !== undefined ? { weightKg: formatNumericInput(input.weightKg) } : {}),
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      if (input.slug !== undefined && input.slug !== existing.slug) {
        await redirectsRepo.recordSlugChange('product', existing.slug, updated.slug);
      }
      await revalidator.notify([
        'products',
        'articles',
        `product:${existing.slug}`,
        `product:${updated.slug}`,
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'products',
        resourceId: updated.id,
        resourceLabel: updated.name,
        changes: computeAuditDiff(existing, updated),
      });

      return serializeProductDetail(updated, schemaInfo.category, schemaInfo.effectiveSpecSchema, {
        brand: resolvedBrandRow,
      });
    },

    async deleteProduct(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await productsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }

      await productsRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['products', 'articles', `product:${existing.slug}`, 'sitemap']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'products',
        resourceId: existing.id,
        resourceLabel: existing.name,
        metadata: { slug: existing.slug },
      });
    },

    async bulkUpdateProducts(
      actor: AuthUser,
      input: BulkUpdateProductsBody,
    ): Promise<BulkUpdateResult> {
      assertAdminUser(actor);

      if ('items' in input) {
        const updated = await productsRepo.bulkUpdateBrochures(input.items, new Date(), actor.id);
        await revalidator.notify([
          'products',
          'articles',
          ...updated.map((u) => `product:${u.slug}`),
          'sitemap',
        ]);
        await auditRecorder.record({
          actor,
          action: 'bulk_update',
          resource: 'products',
          metadata: {
            mode: 'brochures',
            count: updated.length,
            ids: updated.map((u) => u.id),
            items: input.items,
          },
        });
        return { updatedCount: updated.length, ids: updated.map((u) => u.id) };
      }

      const nextActive = resolveActiveStateInput(input.data);
      let bulkBrandPatch: { readonly brandId?: string | null; readonly brandSlug?: string | null } =
        {};
      if (input.data.brandId !== undefined) {
        if (input.data.brandId === null) {
          bulkBrandPatch = {
            brandId: null,
            ...(input.data.brandSlug !== undefined
              ? { brandSlug: input.data.brandSlug }
              : { brandSlug: null }),
          };
        } else {
          if (brandsRepo === undefined) {
            throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
          }
          const targetBrand = await brandsRepo.findById(input.data.brandId);
          if (targetBrand === null || !isRecordActive(targetBrand)) {
            throw new NotFoundError('Brand not found', 'BRAND_NOT_FOUND');
          }
          if (targetBrand.scope !== 'both') {
            const targets = await productsRepo.findByIds(input.ids);
            if (targets.length !== input.ids.length) {
              throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
            }
            for (const product of targets) {
              const effectiveType =
                input.data.productType ?? normalizeProductType(product.productType);
              if (targetBrand.scope !== effectiveType) {
                throw new ValidationError(
                  `Brand "${targetBrand.name}" is restricted to "${targetBrand.scope}" products`,
                  [
                    {
                      field: 'data.brandId',
                      message: `Brand scope "${targetBrand.scope}" does not match productType "${effectiveType}"`,
                    },
                  ],
                  'BRAND_SCOPE_MISMATCH',
                );
              }
            }
          }
          bulkBrandPatch = { brandId: targetBrand.id, brandSlug: targetBrand.slug };
        }
      } else if (input.data.brandSlug !== undefined) {
        if (input.data.brandSlug === null) {
          bulkBrandPatch = { brandId: null, brandSlug: null };
        } else if (brandsRepo !== undefined) {
          const matchedBrand = await brandsRepo.findActiveBySlug(input.data.brandSlug);
          if (matchedBrand !== null && matchedBrand.scope !== 'both') {
            if (input.data.productType !== undefined) {
              if (matchedBrand.scope !== input.data.productType) {
                throw new ValidationError(
                  `Brand "${matchedBrand.name}" is restricted to "${matchedBrand.scope}" products`,
                  [
                    {
                      field: 'data.brandSlug',
                      message: `Brand scope "${matchedBrand.scope}" does not match productType "${input.data.productType}"`,
                    },
                  ],
                  'BRAND_SCOPE_MISMATCH',
                );
              }
            } else {
              const scopeTargets = await productsRepo.findByIds(input.ids);
              if (scopeTargets.length !== input.ids.length) {
                throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
              }
              for (const target of scopeTargets) {
                if (target.productType !== matchedBrand.scope) {
                  throw new ValidationError(
                    `Brand "${matchedBrand.name}" is restricted to "${matchedBrand.scope}" products`,
                    [
                      {
                        field: 'data.brandSlug',
                        message: `Product "${target.name}" has type "${target.productType}", incompatible with brand scope "${matchedBrand.scope}"`,
                      },
                    ],
                    'BRAND_SCOPE_MISMATCH',
                  );
                }
              }
            }
          }
          bulkBrandPatch =
            matchedBrand !== null
              ? { brandId: matchedBrand.id, brandSlug: matchedBrand.slug }
              : { brandId: null, brandSlug: input.data.brandSlug };
        } else {
          bulkBrandPatch = { brandId: null, brandSlug: input.data.brandSlug };
        }
      }

      const needsTargetInspection =
        input.data.categoryId !== undefined ||
        nextActive === true ||
        (input.data.productType !== undefined && input.data.brandId === undefined);

      const targets = needsTargetInspection ? await productsRepo.findByIds(input.ids) : [];
      if (needsTargetInspection && targets.length !== input.ids.length) {
        throw new NotFoundError('One or more products were not found', 'PRODUCT_NOT_FOUND');
      }

      if (input.data.categoryId !== undefined) {
        const schemaInfo = await resolveCategoryWithSchema(input.data.categoryId);
        if (!schemaInfo.isHierarchyActive) {
          throw new ValidationError('Target category is inactive', [
            { field: 'data.categoryId', message: 'Cannot move products into an inactive category' },
          ]);
        }
        for (const product of targets) {
          validateSpecsAgainstSchema(product.specs, schemaInfo.effectiveSpecSchema);
        }
      } else if (nextActive === true) {
        const uniqueCategoryIds = [...new Set(targets.map((p) => p.categoryId))];
        const fetchedCats =
          uniqueCategoryIds.length > 0 ? await catalogRepo.findByIds(uniqueCategoryIds) : [];
        const catById = new Map(fetchedCats.map((c) => [c.id, c]));
        for (const categoryId of uniqueCategoryIds) {
          const cat = catById.get(categoryId);
          if (cat === undefined) {
            throw new NotFoundError('Category not found', 'CATEGORY_NOT_FOUND');
          }
          const hierarchyActive =
            isRecordActive(cat) &&
            (cat.parentId === null ||
              (cat.parentIsActive === true && cat.parentDeletedAt === null));
          if (!hierarchyActive) {
            throw new ValidationError('Target category is inactive', [
              {
                field: 'data.status',
                message: 'Cannot activate products whose category or parent category is inactive',
              },
            ]);
          }
        }
      }

      if (
        input.data.productType !== undefined &&
        input.data.brandId === undefined &&
        bulkBrandPatch.brandId !== null &&
        brandsRepo !== undefined
      ) {
        const uniqueBrandIds = [
          ...new Set(
            targets
              .map((p) => bulkBrandPatch.brandId ?? p.brandId)
              .filter((id): id is string => id !== null && id !== undefined),
          ),
        ];
        const fetchedBrands =
          uniqueBrandIds.length > 0 ? await brandsRepo.findByIds(uniqueBrandIds) : [];
        for (const brand of fetchedBrands) {
          if (brand.scope !== 'both' && brand.scope !== input.data.productType) {
            throw new ValidationError(
              `Brand "${brand.name}" is restricted to "${brand.scope}" products`,
              [
                {
                  field: 'data.productType',
                  message: `Brand scope "${brand.scope}" does not match productType "${input.data.productType}"`,
                },
              ],
              'BRAND_SCOPE_MISMATCH',
            );
          }
        }
      }

      const updated = await productsRepo.bulkUpdateByIds(
        input.ids,
        {
          ...(input.data.categoryId !== undefined ? { categoryId: input.data.categoryId } : {}),
          ...bulkBrandPatch,
          ...(input.data.productType !== undefined ? { productType: input.data.productType } : {}),
          ...(input.data.isFeatured !== undefined ? { isFeatured: input.data.isFeatured } : {}),
          ...(input.data.requiresQuote !== undefined
            ? { requiresQuote: input.data.requiresQuote }
            : {}),
          ...(input.data.brochureUrl !== undefined ? { brochureUrl: input.data.brochureUrl } : {}),
          ...(nextActive !== undefined ? { isActive: nextActive } : {}),
          updatedBy: actor.id,
        },
        new Date(),
      );

      await revalidator.notify([
        'products',
        'articles',
        ...updated.map((row) => `product:${row.slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_update',
        resource: 'products',
        metadata: {
          count: updated.length,
          ids: updated.map((row) => row.id),
          patch: input.data,
        },
      });

      return {
        updatedCount: updated.length,
        ids: updated.map((row) => row.id),
      };
    },

    async bulkDeleteProducts(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult> {
      assertAdminUser(actor);

      const deleted = await productsRepo.bulkSoftDeleteByIds(input.ids, new Date(), actor.id);
      await revalidator.notify([
        'products',
        'articles',
        ...deleted.map((row) => `product:${row.slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_delete',
        resource: 'products',
        metadata: {
          count: deleted.length,
          ids: deleted.map((row) => row.id),
        },
      });

      return {
        deletedCount: deleted.length,
        ids: deleted.map((row) => row.id),
      };
    },

    async replaceProductSpareparts(
      actor: AuthUser,
      productId: string,
      body: ReplaceSparepartsBody,
    ): Promise<readonly ProductSparepartLinkItem[]> {
      assertAdminUser(actor);

      const parent = await productsRepo.findById(productId);
      if (parent === null || !isRecordActive(parent)) {
        throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      }
      if (parent.productType !== 'equipment') {
        throw new ValidationError('Only equipment products can have linked spare parts', [
          { field: 'id', message: 'Parent product must have productType="equipment"' },
        ]);
      }

      for (const item of body.items) {
        if (item.sparepartProductId === productId) {
          throw new ValidationError('A product cannot link to itself as a spare part', [
            {
              field: 'items',
              message: 'sparepartProductId must not equal parent product id',
            },
          ]);
        }
      }

      if (body.items.length > 0) {
        const targetIds = body.items.map((item) => item.sparepartProductId);
        const foundTargets = await productsRepo.findActiveByIds(targetIds);
        const byId = new Map(foundTargets.map((row) => [row.id, row]));
        for (const targetId of targetIds) {
          const target = byId.get(targetId);
          if (target === undefined) {
            throw new NotFoundError(
              `Spare part product "${targetId}" not found`,
              'SPAREPART_PRODUCT_NOT_FOUND',
            );
          }
          if (target.productType !== 'sparepart') {
            throw new ValidationError('Linked product must be a spare part', [
              {
                field: 'items',
                message: `Product "${targetId}" must have productType="sparepart"`,
              },
            ]);
          }
        }
      }

      const linked = await productsRepo.replaceSpareparts(productId, body.items);
      await revalidator.notify(['products', `product:${parent.slug}`]);
      await auditRecorder.record({
        actor,
        action: 'replace_spareparts',
        resource: 'products',
        resourceId: parent.id,
        resourceLabel: parent.name,
        metadata: {
          sparepartCount: body.items.length,
          sparepartProductIds: body.items.map((item) => item.sparepartProductId),
        },
      });
      return linked.map(serializeSparepartItem);
    },
  };
}
