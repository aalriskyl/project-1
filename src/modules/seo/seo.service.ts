import type { ArticleDetail } from '@/modules/articles/articles.schema.ts';
import type { ArticlesService } from '@/modules/articles/articles.service.ts';
import type { CategoryDetail } from '@/modules/catalog/catalog.schema.ts';
import type { CatalogService } from '@/modules/catalog/catalog.service.ts';
import type { ProductDetail } from '@/modules/products/products.schema.ts';
import type { ProductsService } from '@/modules/products/products.service.ts';
import { NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { AuthUser } from '@/types/app.ts';
import type { RedirectRepository } from '@/types/redirects.types.ts';
import type { SeoRepository } from '@/modules/seo/seo.repository.ts';
import {
  type JsonLd,
  type Redirect,
  type SeoConflictsQuery,
  type SeoConflictsResult,
  type StructuredData,
  type StructuredDataQuery,
} from '@/modules/seo/seo.schema.ts';

export interface SeoServiceDependencies {
  readonly catalogService: CatalogService;
  readonly productsService: ProductsService;
  readonly articlesService: ArticlesService;
  readonly siteUrl: string;
  readonly siteName: string;
  readonly redirectsRepo: RedirectRepository;
  readonly seoRepo?: SeoRepository;
}

export interface SeoService {
  getStructuredData(query: StructuredDataQuery): Promise<StructuredData>;
  getSiteStructuredData(): StructuredData;
  getRedirect(query: StructuredDataQuery): Promise<Redirect>;
  checkConflicts(actor: AuthUser, query: SeoConflictsQuery): Promise<SeoConflictsResult>;
}

interface BreadcrumbItem {
  readonly name: string;
  readonly url: string;
}

function absoluteUrl(raw: string, siteUrl: string): string {
  if (URL.canParse(raw)) {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
  }
  const base = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`;
  return new URL(raw.replace(/^\/+/, ''), base).toString();
}

function pageUrl(canonicalUrl: string | null, siteUrl: string, path: string): string {
  return absoluteUrl(canonicalUrl ?? path, siteUrl);
}

function uniqueUrls(urls: readonly (string | null | undefined)[], siteUrl: string): string[] {
  const seen = new Set<string>();
  for (const raw of urls) {
    if (raw !== null && raw !== undefined && raw.trim().length > 0) {
      seen.add(absoluteUrl(raw, siteUrl));
    }
  }
  return [...seen];
}

function plainText(raw: string): string {
  return raw
    .slice(0, 2_000)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`><]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripScriptBreakoutChars<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(/[<>]/g, '') as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripScriptBreakoutChars(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = stripScriptBreakoutChars(v);
    }
    return out as T;
  }
  return value;
}

function truncate(raw: string, maxLength: number): string {
  return raw.length <= maxLength ? raw : `${raw.slice(0, maxLength - 1).trimEnd()}…`;
}

function assertIndexable(entity: { readonly noIndex: boolean }): void {
  if (entity.noIndex) {
    throw new NotFoundError(
      'No indexable entity exists for the given type and slug',
      'RESOURCE_NOT_FOUND',
    );
  }
}

function brandName(slug: string): string {
  return slug
    .split('-')
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function buildBreadcrumb(items: readonly BreadcrumbItem[], id: string): JsonLd {
  return {
    '@type': 'BreadcrumbList',
    '@id': id,
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

function toYoutubeEmbedUrl(rawUrl: string): string | undefined {
  if (!URL.canParse(rawUrl)) return undefined;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (host === 'youtu.be') {
    const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    return id !== undefined && YOUTUBE_VIDEO_ID_PATTERN.test(id)
      ? `https://www.youtube.com/embed/${id}`
      : undefined;
  }
  if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') {
    if (parsed.pathname.startsWith('/embed/')) {
      const id = parsed.pathname.slice('/embed/'.length).split('/')[0];
      return id !== undefined && YOUTUBE_VIDEO_ID_PATTERN.test(id)
        ? `https://www.youtube.com/embed/${id}`
        : undefined;
    }
    const v = parsed.searchParams.get('v');
    if (v !== null && YOUTUBE_VIDEO_ID_PATTERN.test(v)) {
      return `https://www.youtube.com/embed/${v}`;
    }
  }
  return undefined;
}

function buildProductProperties(product: ProductDetail): JsonLd[] {
  const properties: JsonLd[] = [];
  const schemaByKey = new Map(product.effectiveSpecSchema.map((def) => [def.key, def]));

  for (const [key, value] of Object.entries(product.specs)) {
    if (value === null || value === undefined || value === '') continue;
    const def = schemaByKey.get(key);
    properties.push({
      '@type': 'PropertyValue',
      name: def?.label ?? key,
      value: typeof value === 'boolean' ? (value ? 'Yes' : 'No') : value,
      ...(def?.unit !== undefined && def.unit.length > 0 ? { unitText: def.unit } : {}),
    });
  }

  for (const custom of product.customSpecs) {
    properties.push({
      '@type': 'PropertyValue',
      name: custom.label,
      value: custom.value,
      ...(custom.unit !== undefined && custom.unit.length > 0 ? { unitText: custom.unit } : {}),
    });
  }

  return properties;
}

function buildProductGraph(product: ProductDetail, deps: SeoServiceDependencies): StructuredData {
  const url = pageUrl(product.canonicalUrl, deps.siteUrl, `/products/${product.slug}`);
  const breadcrumbId = `${url}#breadcrumb`;
  const images = uniqueUrls(
    [
      product.ogImageUrl,
      product.primaryImageUrl,
      ...product.media.filter((item) => item.type === 'image').map((item) => item.url),
    ],
    deps.siteUrl,
  );
  const description = truncate(
    plainText(product.metaDescription ?? product.descriptionMd ?? ''),
    320,
  );
  const additionalProperty = buildProductProperties(product);
  const breadcrumb: BreadcrumbItem[] = [
    { name: 'Home', url: absoluteUrl('/', deps.siteUrl) },
    {
      name: product.category.name,
      url: absoluteUrl(`/categories/${product.category.slug}`, deps.siteUrl),
    },
    { name: product.name, url },
  ];

  const productNode: JsonLd = {
    '@type': 'Product',
    '@id': `${url}#product`,
    name: product.name,
    url,
    ...(description.length > 0 ? { description } : {}),
    ...(product.sku !== null ? { sku: product.sku } : {}),
    ...(images.length > 0 ? { image: images } : {}),
    ...(product.brand !== null
      ? { brand: { '@type': 'Brand', name: product.brand.name } }
      : product.brandSlug !== null
        ? { brand: { '@type': 'Brand', name: brandName(product.brandSlug) } }
        : {}),
    category: product.category.name,
    ...(product.dimensions.weightKg !== null && product.dimensions.weightKg > 0
      ? {
          weight: {
            '@type': 'QuantitativeValue',
            value: product.dimensions.weightKg,
            unitCode: 'KGM',
          },
        }
      : {}),
    ...(additionalProperty.length > 0 ? { additionalProperty } : {}),
    ...(product.requiresQuote
      ? {}
      : {
          offers: {
            '@type': 'Offer',
            priceCurrency: 'IDR',
            price: product.priceIdr,
            itemCondition: 'https://schema.org/NewCondition',
            availability:
              product.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
            seller: {
              '@type': 'Organization',
              name: deps.siteName,
              url: deps.siteUrl,
            },
            url,
          },
        }),
    // Google requires a real, on-page review count before emitting AggregateRating.
    ...(product.reviewCount > 0 && product.ratingAvg > 0
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: product.ratingAvg,
            reviewCount: product.reviewCount,
            bestRating: 5,
            worstRating: 1,
          },
        }
      : {}),
    breadcrumb: { '@id': breadcrumbId },
  };

  const videoNodes: JsonLd[] = product.media
    .filter((item) => item.type === 'video')
    .map((video, idx) => {
      const embedUrl = toYoutubeEmbedUrl(video.url);
      const videoName =
        video.altText !== undefined && video.altText !== null && video.altText.length > 0
          ? video.altText
          : product.name;
      return {
        '@type': 'VideoObject',
        '@id': `${url}#video-${idx + 1}`,
        name: videoName,
        ...(description.length > 0 ? { description } : {}),
        ...(images[0] !== undefined ? { thumbnailUrl: [images[0]] } : {}),
        uploadDate: product.createdAt,
        contentUrl: video.url,
        ...(embedUrl !== undefined ? { embedUrl } : {}),
      };
    });

  return {
    '@context': 'https://schema.org',
    '@graph': [productNode, buildBreadcrumb(breadcrumb, breadcrumbId), ...videoNodes],
  };
}

function buildCategoryGraph(
  category: CategoryDetail,
  deps: SeoServiceDependencies,
): StructuredData {
  const url = pageUrl(category.canonicalUrl, deps.siteUrl, `/categories/${category.slug}`);
  const breadcrumbId = `${url}#breadcrumb`;
  const images = uniqueUrls(
    [category.ogImageUrl, category.imageUrl, category.bannerImageUrl],
    deps.siteUrl,
  );
  const description = plainText(category.metaDescription ?? category.description ?? '');
  const breadcrumb: BreadcrumbItem[] = [
    { name: 'Home', url: absoluteUrl('/', deps.siteUrl) },
    ...(category.parent !== null
      ? [
          {
            name: category.parent.name,
            url: absoluteUrl(`/categories/${category.parent.slug}`, deps.siteUrl),
          },
        ]
      : []),
    { name: category.name, url },
  ];

  const collectionNode: JsonLd = {
    '@type': 'CollectionPage',
    '@id': url,
    name: category.metaTitle ?? category.name,
    url,
    ...(description.length > 0 ? { description } : {}),
    ...(images.length > 0 ? { image: images } : {}),
    breadcrumb: { '@id': breadcrumbId },
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [collectionNode, buildBreadcrumb(breadcrumb, breadcrumbId)],
  };
}

function buildArticleGraph(article: ArticleDetail, deps: SeoServiceDependencies): StructuredData {
  const url = pageUrl(article.canonicalUrl, deps.siteUrl, `/articles/${article.slug}`);
  const breadcrumbId = `${url}#breadcrumb`;
  const images = uniqueUrls([article.ogImageUrl, article.coverImageUrl], deps.siteUrl);
  const description = plainText(article.metaDescription ?? article.excerpt ?? '');
  const breadcrumb: BreadcrumbItem[] = [
    { name: 'Home', url: absoluteUrl('/', deps.siteUrl) },
    { name: 'Articles', url: absoluteUrl('/articles', deps.siteUrl) },
    { name: article.title, url },
  ];

  const keywordSet = new Set<string>();
  if (article.focusKeyword !== null && article.focusKeyword.trim().length > 0) {
    keywordSet.add(article.focusKeyword.trim());
  }
  for (const tag of article.tags) {
    if (tag.trim().length > 0) keywordSet.add(tag.trim());
  }
  const keywords = [...keywordSet];

  const articleNode: JsonLd = {
    '@type': 'Article',
    '@id': `${url}#article`,
    headline: truncate(article.metaTitle ?? article.title, 110),
    url,
    inLanguage: 'id-ID',
    datePublished: article.publishedAt ?? article.createdAt,
    dateModified: article.updatedAt,
    ...(description.length > 0 ? { description } : {}),
    ...(images.length > 0 ? { image: images } : {}),
    ...(keywords.length > 0 ? { keywords } : {}),
    ...(article.author !== null
      ? { author: { '@type': 'Person', name: article.author.name } }
      : {}),
    publisher: { '@type': 'Organization', name: deps.siteName, url: deps.siteUrl },
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    breadcrumb: { '@id': breadcrumbId },
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [articleNode, buildBreadcrumb(breadcrumb, breadcrumbId)],
  };
}

export function createSeoService(deps: SeoServiceDependencies): SeoService {
  return {
    async getStructuredData(query: StructuredDataQuery): Promise<StructuredData> {
      switch (query.type) {
        case 'product': {
          const product = await deps.productsService.getPublicProductBySlug(query.slug, {});
          assertIndexable(product);
          return stripScriptBreakoutChars(buildProductGraph(product, deps));
        }
        case 'category': {
          const category = await deps.catalogService.getPublicCategoryBySlug(query.slug);
          assertIndexable(category);
          return stripScriptBreakoutChars(buildCategoryGraph(category, deps));
        }
        case 'article': {
          const article = await deps.articlesService.getPublishedArticleBySlug(query.slug, {});
          assertIndexable(article);
          return stripScriptBreakoutChars(buildArticleGraph(article, deps));
        }
        default: {
          const exhaustive: never = query.type;
          return exhaustive;
        }
      }
    },

    getSiteStructuredData(): StructuredData {
      const homeUrl = absoluteUrl('/', deps.siteUrl);
      const orgId = `${homeUrl}#organization`;
      const websiteId = `${homeUrl}#website`;
      const searchUrlTemplate = `${absoluteUrl('/products', deps.siteUrl)}?q={search_term_string}`;
      return {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'Organization',
            '@id': orgId,
            name: deps.siteName,
            url: homeUrl,
          },
          {
            '@type': 'WebSite',
            '@id': websiteId,
            name: deps.siteName,
            url: homeUrl,
            inLanguage: 'id-ID',
            publisher: { '@id': orgId },
            potentialAction: {
              '@type': 'SearchAction',
              target: {
                '@type': 'EntryPoint',
                urlTemplate: searchUrlTemplate,
              },
              'query-input': 'required name=search_term_string',
            },
          },
        ],
      };
    },

    async getRedirect(query: StructuredDataQuery): Promise<Redirect> {
      const record = await deps.redirectsRepo.findByOldSlug(query.type, query.slug);
      if (record === null) {
        throw new NotFoundError('No permanent redirect exists for this slug', 'RESOURCE_NOT_FOUND');
      }
      // Verify the redirect target is still publicly reachable so we never emit a 301 to a 404.
      try {
        switch (record.entityType) {
          case 'product':
            await deps.productsService.getPublicProductBySlug(record.newSlug, {});
            break;
          case 'category':
            await deps.catalogService.getPublicCategoryBySlug(record.newSlug);
            break;
          case 'article':
            await deps.articlesService.getPublishedArticleBySlug(record.newSlug, {});
            break;
        }
      } catch (err) {
        if (err instanceof NotFoundError) {
          throw new NotFoundError(
            'No permanent redirect exists for this slug',
            'RESOURCE_NOT_FOUND',
          );
        }
        throw err;
      }
      return {
        entityType: record.entityType,
        oldSlug: record.oldSlug,
        newSlug: record.newSlug,
        permanent: true,
      };
    },

    async checkConflicts(actor: AuthUser, query: SeoConflictsQuery): Promise<SeoConflictsResult> {
      assertAdminUser(actor);
      if (query.focusKeyword === undefined && query.metaTitle === undefined) {
        throw new ValidationError('Provide at least one of focusKeyword or metaTitle', [
          { field: 'focusKeyword', message: 'Provide at least one of focusKeyword or metaTitle' },
        ]);
      }
      if ((query.excludeId === undefined) !== (query.excludeType === undefined)) {
        throw new ValidationError('excludeType and excludeId must be provided together', [
          { field: 'excludeId', message: 'excludeType and excludeId must be provided together' },
        ]);
      }
      if (deps.seoRepo === undefined) {
        return { hasConflicts: false, conflicts: [] };
      }
      const conflicts = await deps.seoRepo.findConflicts({
        ...(query.focusKeyword !== undefined ? { focusKeyword: query.focusKeyword } : {}),
        ...(query.metaTitle !== undefined ? { metaTitle: query.metaTitle } : {}),
        ...(query.excludeType !== undefined ? { excludeType: query.excludeType } : {}),
        ...(query.excludeId !== undefined ? { excludeId: query.excludeId } : {}),
      });
      return {
        hasConflicts: conflicts.length > 0,
        conflicts: [...conflicts],
      };
    },
  };
}
