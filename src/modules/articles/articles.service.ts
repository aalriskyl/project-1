import { z } from '@hono/zod-openapi';
import { type ResponseCache, noopCache } from '@/lib/cache/cache.ts';
import { publicView } from '@/lib/api/response.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { BulkDeleteBody, BulkDeleteResult, BulkUpdateResult } from '@/lib/api/bulk.ts';
import {
  assertCursorOrPage,
  assertValidDateBounds,
  buildCursorPage,
  buildOffsetPage,
  type CursorPage,
  decodeCursor,
  encodeCursor,
  paginateAdminList,
} from '@/lib/api/pagination.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { slugify } from '@/lib/shared/slug.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { noopRedirectRepository } from '@/modules/seo/redirects.repository.ts';
import type { RedirectRepository } from '@/types/redirects.types.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  ArticleDetailRow,
  ArticlesRepository,
  ArticleSummaryRow,
} from '@/types/articles.types.ts';
import { ArticleDetailSchema, ArticleSummarySchema } from '@/modules/articles/articles.schema.ts';
import type {
  ArticleDetail,
  ArticleSummary,
  BulkUpdateArticlesBody,
  CreateArticleBody,
  GetArticleQuery,
  ListAdminArticlesQuery,
  ListArticlesQuery,
  RelatedProductCard,
  UpdateArticleBody,
} from '@/modules/articles/articles.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';

const RELATED_ARTICLES_LIMIT = 4;
const ARTICLE_DETAIL_CACHE_TTL_SEC = 60;
const ARTICLE_LIST_CACHE_TTL_SEC = 60;

const CachedArticleListSchema = z.object({
  data: z.array(ArticleSummarySchema),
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

function buildPublicArticlesCacheKey(query: ListArticlesQuery): string | null {
  if (
    query.cursor !== undefined ||
    query.q !== undefined ||
    query.productId !== undefined ||
    query.productIds !== undefined ||
    query.publishedFrom !== undefined ||
    query.publishedTo !== undefined
  ) {
    return null;
  }
  const pagePart = query.page !== undefined ? String(query.page) : 'first';
  const tagPart = query.tag !== undefined ? encodeURIComponent(query.tag) : '';
  return `articles:public:list:tag=${tagPart}:page=${pagePart}:limit=${query.limit}`;
}

export type RelatedProductsResolver = (
  productIds: readonly string[],
) => Promise<readonly RelatedProductCard[]>;

const emptyRelatedProductsResolver: RelatedProductsResolver = () => Promise.resolve([]);

export interface ArticlesService {
  listPublishedArticles(query: ListArticlesQuery): Promise<CursorPage<ArticleSummary>>;
  getPublishedArticleBySlug(slug: string, query: GetArticleQuery): Promise<ArticleDetail>;
  listAdminArticles(
    actor: AuthUser,
    query: ListAdminArticlesQuery,
  ): Promise<CursorPage<ArticleSummary>>;
  getAdminArticleById(actor: AuthUser, id: string): Promise<ArticleDetail>;
  createArticle(actor: AuthUser, input: CreateArticleBody): Promise<ArticleDetail>;
  updateArticle(actor: AuthUser, id: string, input: UpdateArticleBody): Promise<ArticleDetail>;
  deleteArticle(actor: AuthUser, id: string): Promise<void>;
  bulkUpdateArticles(actor: AuthUser, input: BulkUpdateArticlesBody): Promise<BulkUpdateResult>;
  bulkDeleteArticles(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult>;
}

export function serializeArticleSummary(
  row: ArticleSummaryRow,
  options: {
    readonly relatedProductIds?: readonly string[];
    readonly relatedProducts?: readonly RelatedProductCard[];
  } = {},
): ArticleSummary {
  return {
    id: row.id,
    authorId: row.authorId,
    author:
      row.authorId !== null && row.authorName !== null
        ? { id: row.authorId, name: row.authorName }
        : null,
    title: row.title,
    slug: row.slug,
    excerpt: row.excerpt,
    coverImageUrl: row.coverImageUrl,
    metaTitle: row.metaTitle,
    metaDescription: row.metaDescription,
    focusKeyword: row.focusKeyword,
    canonicalUrl: row.canonicalUrl,
    noIndex: row.noIndex,
    ogImageUrl: row.ogImageUrl,
    tags: [...row.tags],
    relatedProductIds: [...(options.relatedProductIds ?? row.relatedProductIds)],
    relatedProducts: [...(options.relatedProducts ?? [])],
    isPublished: row.isPublished,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    publishedAt: row.publishedAt !== null ? row.publishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createArticlesService(
  articlesRepo: ArticlesRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
    readonly resolveRelatedProducts?: RelatedProductsResolver;
    readonly redirectsRepo?: RedirectRepository;
    readonly cache?: ResponseCache;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): ArticlesService {
  const revalidator = options.revalidator ?? revalidateNotifier;
  const redirectsRepo = options.redirectsRepo ?? noopRedirectRepository;
  const cache = options.cache ?? noopCache;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;
  const hasRelatedProductsResolver = options.resolveRelatedProducts !== undefined;
  const resolveRelatedProducts = options.resolveRelatedProducts ?? emptyRelatedProductsResolver;

  async function validateRelatedProductIds(productIds: readonly string[]): Promise<void> {
    if (!hasRelatedProductsResolver || productIds.length === 0) {
      return;
    }
    const uniqueIds = [...new Set(productIds)];
    const resolved = await resolveRelatedProducts(uniqueIds);
    if (resolved.length !== uniqueIds.length) {
      throw new NotFoundError(
        'One or more related products were not found or are inactive',
        'PRODUCT_NOT_FOUND',
      );
    }
  }

  async function hydrateArticleSummaries(
    rows: readonly ArticleSummaryRow[],
    hydrateOptions: {
      readonly filterPublicRelatedIds?: boolean;
      readonly stripPublicFields?: boolean;
    } = {},
  ): Promise<ArticleSummary[]> {
    const allIds = [...new Set(rows.flatMap((row) => row.relatedProductIds))];
    const resolvedCards =
      allIds.length > 0 && hasRelatedProductsResolver ? await resolveRelatedProducts(allIds) : [];
    const cardsById = new Map<string, RelatedProductCard>(
      resolvedCards.map((card) => [card.id, card]),
    );

    return rows.map((row) => {
      const relatedProducts = row.relatedProductIds
        .map((id) => cardsById.get(id))
        .filter((card): card is RelatedProductCard => card !== undefined);
      const relatedProductIds =
        hydrateOptions.filterPublicRelatedIds === true && hasRelatedProductsResolver
          ? relatedProducts.map((product) => product.id)
          : [...row.relatedProductIds];

      const summary = serializeArticleSummary(row, { relatedProductIds, relatedProducts });
      return hydrateOptions.stripPublicFields === true ? publicView(summary) : summary;
    });
  }

  async function serializeArticleDetail(
    row: ArticleDetailRow,
    detailOptions?: {
      readonly relatedArticles?: readonly ArticleSummaryRow[];
      readonly filterPublicRelatedIds?: boolean;
    },
  ): Promise<ArticleDetail> {
    const relatedProducts =
      row.relatedProductIds.length > 0 ? await resolveRelatedProducts(row.relatedProductIds) : [];
    const relatedProductIds =
      detailOptions?.filterPublicRelatedIds === true && hasRelatedProductsResolver
        ? relatedProducts.map((product) => product.id)
        : [...row.relatedProductIds];

    const relatedArticles =
      detailOptions?.relatedArticles !== undefined
        ? await hydrateArticleSummaries(detailOptions.relatedArticles, {
            filterPublicRelatedIds: true,
            stripPublicFields: true,
          })
        : undefined;

    return {
      ...serializeArticleSummary(row, { relatedProductIds, relatedProducts }),
      contentMd: row.contentMd,
      ...(relatedArticles !== undefined ? { relatedArticles } : {}),
    };
  }

  return {
    async listPublishedArticles(query: ListArticlesQuery): Promise<CursorPage<ArticleSummary>> {
      assertCursorOrPage(query);
      assertValidDateBounds(query.publishedFrom, query.publishedTo, 'publishedFrom', 'publishedTo');

      const cacheKey = buildPublicArticlesCacheKey(query);
      if (cacheKey !== null) {
        const cached = await cache.getJson(cacheKey, CachedArticleListSchema);
        if (cached !== null) {
          return cached;
        }
      }
      const cacheTags = ['articles', 'products', 'categories'] as const;
      const tagSnapshot = cacheKey !== null ? await cache.snapshotTags(cacheTags) : undefined;

      const filters = {
        ...(query.tag !== undefined ? { tag: query.tag } : {}),
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.productIds !== undefined ? { productIds: query.productIds } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.publishedFrom !== undefined ? { publishedFrom: query.publishedFrom } : {}),
        ...(query.publishedTo !== undefined ? { publishedTo: query.publishedTo } : {}),
      };

      if (query.page !== undefined) {
        const { items, total } = await articlesRepo.listPublishedOffset({
          limit: query.limit,
          offset: (query.page - 1) * query.limit,
          ...filters,
        });
        const hydrated = await hydrateArticleSummaries(items, {
          filterPublicRelatedIds: true,
          stripPublicFields: true,
        });
        const page = buildOffsetPage(hydrated, total, query.page, query.limit);
        if (cacheKey !== null) {
          await cache.setJson(cacheKey, page, ARTICLE_LIST_CACHE_TTL_SEC, cacheTags, tagSnapshot);
        }
        return page;
      }

      const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;
      const rows = await articlesRepo.listPublishedCursor({
        limit: query.limit + 1,
        ...(decodedCursor !== undefined ? { cursor: decodedCursor } : {}),
        ...filters,
      });

      const rawPage = buildCursorPage(
        rows,
        query.limit,
        (row) => row,
        (lastItem) =>
          encodeCursor({
            createdAt: lastItem.publishedAt ?? lastItem.createdAt,
            id: lastItem.id,
          }),
      );
      const hydrated = await hydrateArticleSummaries(rawPage.data, {
        filterPublicRelatedIds: true,
        stripPublicFields: true,
      });
      const result = { ...rawPage, data: hydrated };
      if (cacheKey !== null) {
        await cache.setJson(cacheKey, result, ARTICLE_LIST_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      }
      return result;
    },

    async getPublishedArticleBySlug(slug: string, query: GetArticleQuery): Promise<ArticleDetail> {
      const cacheKey = `article:detail:${slug}:${query.includeRelated === true ? 'related' : 'plain'}`;
      const cached = await cache.getJson(cacheKey, ArticleDetailSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = [
        `article:${slug}`,
        // Related articles and embedded product cards change when articles, products, or categories mutate.
        'articles',
        'products',
        'categories',
      ] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const article = await articlesRepo.findPublishedBySlug(slug);
      if (article === null) {
        throw new NotFoundError('Article not found', 'ARTICLE_NOT_FOUND');
      }

      const relatedArticles =
        query.includeRelated === true
          ? await articlesRepo.findRelatedPublished({
              excludeId: article.id,
              tags: article.tags,
              limit: RELATED_ARTICLES_LIMIT,
            })
          : undefined;

      const detail = publicView(
        await serializeArticleDetail(article, {
          ...(relatedArticles !== undefined ? { relatedArticles } : {}),
          filterPublicRelatedIds: true,
        }),
      );
      await cache.setJson(cacheKey, detail, ARTICLE_DETAIL_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return detail;
    },

    async listAdminArticles(
      actor: AuthUser,
      query: ListAdminArticlesQuery,
    ): Promise<CursorPage<ArticleSummary>> {
      assertAdminUser(actor);
      assertValidDateBounds(query.publishedFrom, query.publishedTo, 'publishedFrom', 'publishedTo');
      assertValidDateBounds(query.publishedFrom, query.publishedTo, 'publishedFrom', 'publishedTo');

      const filters = {
        ...(query.tag !== undefined ? { tag: query.tag } : {}),
        ...(query.isPublished !== undefined ? { isPublished: query.isPublished } : {}),
        ...(query.authorId !== undefined ? { authorId: query.authorId } : {}),
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.productIds !== undefined ? { productIds: query.productIds } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
        ...(query.publishedFrom !== undefined ? { publishedFrom: query.publishedFrom } : {}),
        ...(query.publishedTo !== undefined ? { publishedTo: query.publishedTo } : {}),
      };

      const rawPage = await paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          articlesRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          articlesRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: (row) => row,
      });
      const hydrated = await hydrateArticleSummaries(rawPage.data, {
        filterPublicRelatedIds: false,
      });
      return { ...rawPage, data: hydrated };
    },

    async getAdminArticleById(actor: AuthUser, id: string): Promise<ArticleDetail> {
      assertAdminUser(actor);

      const article = await articlesRepo.findById(id);
      if (article === null) {
        throw new NotFoundError('Article not found', 'ARTICLE_NOT_FOUND');
      }
      return serializeArticleDetail(article);
    },

    async createArticle(actor: AuthUser, input: CreateArticleBody): Promise<ArticleDetail> {
      assertAdminUser(actor);
      await validateRelatedProductIds(input.relatedProductIds);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const resolvedSlug = input.slug ?? slugify(input.title, 260);
      const publishedAt = input.isPublished ? new Date() : null;

      const created = await articlesRepo.create({
        id: generateId(),
        authorId: actor.id,
        title: input.title,
        slug: resolvedSlug,
        excerpt: input.excerpt ?? null,
        contentMd: sanitizeMarkdown(input.contentMd),
        coverImageUrl: input.coverImageUrl ?? null,
        metaTitle: input.metaTitle ?? null,
        metaDescription: input.metaDescription ?? null,
        focusKeyword: input.focusKeyword ?? null,
        canonicalUrl: input.canonicalUrl ?? null,
        noIndex: input.noIndex,
        ogImageUrl: input.ogImageUrl ?? null,
        tags: input.tags,
        relatedProductIds: input.relatedProductIds,
        isPublished: input.isPublished,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        publishedAt,
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await redirectsRepo.claimSlug('article', created.slug);
      if (created.isPublished && isRecordActive(created)) {
        await revalidator.notify(['articles', `article:${created.slug}`, 'sitemap']);
      }
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'articles',
        resourceId: created.id,
        resourceLabel: created.title,
        metadata: { slug: created.slug, isPublished: created.isPublished },
      });

      return serializeArticleDetail(created);
    },

    async updateArticle(
      actor: AuthUser,
      id: string,
      input: UpdateArticleBody,
    ): Promise<ArticleDetail> {
      assertAdminUser(actor);

      const existing = await articlesRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Article not found', 'ARTICLE_NOT_FOUND');
      }

      if (input.relatedProductIds !== undefined) {
        await validateRelatedProductIds(input.relatedProductIds);
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const nextPublished = input.isPublished ?? existing.isPublished;
      const nextPublishedAt =
        nextPublished && existing.publishedAt === null ? new Date() : existing.publishedAt;

      const updated = await articlesRepo.updateById(id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
        ...(input.contentMd !== undefined ? { contentMd: sanitizeMarkdown(input.contentMd) } : {}),
        ...(input.coverImageUrl !== undefined ? { coverImageUrl: input.coverImageUrl } : {}),
        ...(input.metaTitle !== undefined ? { metaTitle: input.metaTitle } : {}),
        ...(input.metaDescription !== undefined ? { metaDescription: input.metaDescription } : {}),
        ...(input.focusKeyword !== undefined ? { focusKeyword: input.focusKeyword } : {}),
        ...(input.canonicalUrl !== undefined ? { canonicalUrl: input.canonicalUrl } : {}),
        ...(input.noIndex !== undefined ? { noIndex: input.noIndex } : {}),
        ...(input.ogImageUrl !== undefined ? { ogImageUrl: input.ogImageUrl } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.relatedProductIds !== undefined
          ? { relatedProductIds: input.relatedProductIds }
          : {}),
        ...(input.isPublished !== undefined
          ? { isPublished: input.isPublished, publishedAt: nextPublishedAt }
          : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Article not found', 'ARTICLE_NOT_FOUND');
      }

      if (input.slug !== undefined && input.slug !== existing.slug) {
        await redirectsRepo.recordSlugChange('article', existing.slug, updated.slug);
      }
      await revalidator.notify([
        'articles',
        `article:${existing.slug}`,
        `article:${updated.slug}`,
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'articles',
        resourceId: updated.id,
        resourceLabel: updated.title,
        changes: computeAuditDiff(existing, updated),
      });

      return serializeArticleDetail(updated);
    },

    async deleteArticle(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await articlesRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Article not found', 'ARTICLE_NOT_FOUND');
      }

      await articlesRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['articles', `article:${existing.slug}`, 'sitemap']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'articles',
        resourceId: existing.id,
        resourceLabel: existing.title,
        metadata: { slug: existing.slug },
      });
    },

    async bulkUpdateArticles(
      actor: AuthUser,
      input: BulkUpdateArticlesBody,
    ): Promise<BulkUpdateResult> {
      assertAdminUser(actor);

      const nextActive = resolveActiveStateInput(input.data);
      const updated = await articlesRepo.bulkUpdateByIds(
        input.ids,
        {
          ...(input.data.isPublished !== undefined ? { isPublished: input.data.isPublished } : {}),
          ...(input.data.noIndex !== undefined ? { noIndex: input.data.noIndex } : {}),
          ...(nextActive !== undefined ? { isActive: nextActive } : {}),
          updatedBy: actor.id,
        },
        new Date(),
      );

      await revalidator.notify([
        'articles',
        ...updated.map((row) => `article:${row.slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_update',
        resource: 'articles',
        metadata: { count: updated.length, ids: updated.map((row) => row.id), patch: input.data },
      });

      return {
        updatedCount: updated.length,
        ids: updated.map((row) => row.id),
      };
    },

    async bulkDeleteArticles(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult> {
      assertAdminUser(actor);

      const deleted = await articlesRepo.bulkSoftDeleteByIds(input.ids, new Date(), actor.id);
      await revalidator.notify([
        'articles',
        ...deleted.map((row) => `article:${row.slug}`),
        'sitemap',
      ]);
      await auditRecorder.record({
        actor,
        action: 'bulk_delete',
        resource: 'articles',
        metadata: { count: deleted.length, ids: deleted.map((row) => row.id) },
      });

      return {
        deletedCount: deleted.length,
        ids: deleted.map((row) => row.id),
      };
    },
  };
}
