import { and, eq, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '@/config/env.ts';
import type { Database } from '@/db/client.ts';
import { articles, type NewArticleRow } from '@/db/schema/articles.ts';
import { categories, type NewCategoryRow } from '@/db/schema/categories.ts';
import {
  type NewProductRow,
  type ProductMediaItemRow,
  products,
  productSpareparts,
} from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';
import { createConcurrencySemaphore } from '@/lib/auth/password.ts';
import { isAllowedAssetImageUrl, isAllowedAssetVideoUrl } from '@/lib/shared/asset-url.ts';
import { analyzeTables } from '@/lib/shared/db-helpers.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { slugify } from '@/lib/shared/slug.ts';

const API_V1_BASE = 'https://api-v1.tsuzumijapan.com/v1';
const API_ECOM_BASE = 'https://api-ecom.tsuzumijapan.com/api';
const FETCH_CONCURRENCY = 12;
const MAX_FETCH_QUEUE = 5_000;
const FETCH_QUEUE_TIMEOUT_MS = 60_000;
const BATCH_SIZE = 100;
const ARTICLE_PAGE_LIMIT = 500;
const MAX_PRODUCT_MEDIA = 20;

const RESERVED_PRODUCT_SLUGS = new Set(['compare', 'recommendations']);
const ENGINE_OR_OEM_BRANDS = [
  'perkins',
  'yanmar',
  'cummins',
  'montoya',
  'honda',
  'loncin',
  'isuzu',
  'fawde',
  'weichai',
  'mitsubishi',
  'volvo',
  'kubota',
  'yamaha',
  'firman',
  'krisbow',
  'dongfeng',
  'stamford',
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RawSubCategorySchema = z.object({
  id: z.string().min(1),
  category_id: z.string().min(1),
  name: z.string().min(1),
  desc: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
});

const RawCategorySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  desc: z.string().nullish(),
  url_image: z.string().nullish(),
  url_banner_image: z.string().nullish(),
  banner_title: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
  sub_categories: z.array(RawSubCategorySchema).optional(),
});

const RawImageSchema = z.object({
  id: z.string().nullish(),
  image: z.string().min(1),
  order: z.number().nullish(),
});

const RawVideoSchema = z.union([
  z.string(),
  z.object({
    url: z.string().optional(),
    link: z.string().optional(),
    title: z.string().optional(),
  }),
]);

const RawProductSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  desc: z.string().nullish(),
  price: z.number().nullish(),
  is_best_product: z.boolean().nullish(),
  stock: z.number().nullish(),
  height: z.number().nullish(),
  length: z.number().nullish(),
  weight: z.number().nullish(),
  width: z.number().nullish(),
  videos: z.array(RawVideoSchema).nullish(),
  sparepart_products: z.array(z.string()).nullish(),
  category_id: z.string().nullish(),
  sub_category_id: z.string().nullish(),
  category_name: z.string().nullish(),
  sub_category_name: z.string().nullish(),
  keywords: z.array(z.string()).nullish(),
  images: z.array(RawImageSchema).nullish(),
  productImages: z.array(RawImageSchema).nullish(),
  slug: z.string().nullish(),
  type: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  deleted_at: z.string().nullish(),
});

const RawArticleSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  slug: z.string().nullish(),
  photo: z.string().nullish(),
  content: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const CatalogSnapshotSchema = z.object({
  fetchedAt: z.string(),
  categories: z.array(RawCategorySchema),
  subCategories: z.array(RawSubCategorySchema),
  products: z.array(RawProductSchema),
  articles: z.array(RawArticleSchema),
});

export type RawSubCategory = z.infer<typeof RawSubCategorySchema>;
export type RawCategory = z.infer<typeof RawCategorySchema>;
export type RawProduct = z.infer<typeof RawProductSchema>;
export type RawArticle = z.infer<typeof RawArticleSchema>;
export type CatalogSnapshot = z.infer<typeof CatalogSnapshotSchema>;

export interface TransformedCatalog {
  readonly rootCategories: readonly NewCategoryRow[];
  readonly subCategories: readonly NewCategoryRow[];
  readonly products: readonly NewProductRow[];
  readonly sparepartLinks: ReadonlyArray<{
    readonly parentProductId: string;
    readonly sparepartProductId: string;
  }>;
  readonly articles: readonly NewArticleRow[];
}

export interface TsuzumiSeedSummary {
  readonly categoriesUpserted: number;
  readonly productsUpserted: number;
  readonly sparepartLinksInserted: number;
  readonly articlesUpserted: number;
}

const withFetchLimit = createConcurrencySemaphore(
  FETCH_CONCURRENCY,
  MAX_FETCH_QUEUE,
  FETCH_QUEUE_TIMEOUT_MS,
);

/**
 * Computes a deterministic RFC 4122 UUID (version 5 / variant 1 layout) from a namespace + key.
 * Used to map non-UUID external IDs (e.g. 24-hex Mongo article IDs) reproducibly across reruns.
 */
export function deterministicUuidFromKey(namespace: string, key: string): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(`${namespace}:${key}`);
  const bytes = new Uint8Array(hasher.digest().slice(0, 16));
  const byte6 = bytes[6] ?? 0;
  const byte8 = bytes[8] ?? 0;
  bytes[6] = (byte6 & 0x0f) | 0x50;
  bytes[8] = (byte8 & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replace(/&#(\d+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    });
}

function stripTagsInline(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Converts HTML fragments from the legacy Tsuzumi CMS into clean, sanitized Markdown.
 */
export function htmlToMarkdown(rawHtml: string | null | undefined): string {
  if (rawHtml === null || rawHtml === undefined || rawHtml.trim().length === 0) {
    return '';
  }

  let text = rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');

  text = text.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, level: string, inner: string) => {
      const clean = stripTagsInline(inner);
      return clean.length > 0 ? `\n\n${'#'.repeat(Number(level))} ${clean}\n\n` : '\n\n';
    },
  );

  text = text.replace(
    /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, dq: string | undefined, sq: string | undefined, inner: string) => {
      const href = (dq ?? sq ?? '').trim();
      const label = stripTagsInline(inner) || href;
      if (/^(https?:|mailto:)/i.test(href)) {
        return `[${label}](${href})`;
      }
      return label;
    },
  );

  text = text.replace(
    /<img\b[^>]*src\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi,
    (_m, dq: string | undefined, sq: string | undefined) => {
      const src = (dq ?? sq ?? '').trim();
      return /^https:\/\//i.test(src) ? `\n\n![](${src})\n\n` : '';
    },
  );

  text = text
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|blockquote|section|article)>/gi, '\n\n')
    .replace(/<(?:p|div|tr|blockquote|section|article)\b[^>]*>/gi, '\n')
    .replace(/<(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<\/(?:strong|b)>/gi, '**')
    .replace(/<(?:strong|b)\b[^>]*>/gi, '**')
    .replace(/<\/(?:em|i)>/gi, '_')
    .replace(/<(?:em|i)\b[^>]*>/gi, '_');

  text = text.replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text);

  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\*\*\s*\*\*/g, '')
    .replace(/__\s*__/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return sanitizeMarkdown(normalized);
}

/**
 * Extracts an SEO/summary plain-text excerpt from Markdown within `maxLen` characters.
 */
export function extractExcerpt(markdown: string, maxLen = 280): string | null {
  const plain = markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length === 0) return null;
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * Detects an equipment/engine brand slug from product & category names.
 */
export function deriveBrandSlug(name: string, categoryName?: string | null): string | null {
  const haystack = `${name} ${categoryName ?? ''}`;
  for (const brand of ENGINE_OR_OEM_BRANDS) {
    if (new RegExp(`\\b${brand}\\b`, 'i').test(haystack)) {
      return brand;
    }
  }
  if (/\btsuzumi\b/i.test(haystack)) {
    return 'tsuzumi';
  }
  return null;
}

/**
 * Normalizes a numeric weight/dimension into Postgres `numeric(10, 2)` text or `null`.
 */
export function normalizePositiveNumeric(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  if (value > 99_999_999.99) {
    return null;
  }
  return value.toFixed(2);
}

function truncateText(raw: string | null | undefined, maxLen: number): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).trimEnd();
}

function normalizeImageUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const normalized = new URL(trimmed).href;
    return isAllowedAssetImageUrl(normalized, {
      nodeEnv: 'production',
      ...(env.SUPABASE_URL !== undefined ? { supabaseUrl: env.SUPABASE_URL } : {}),
      bucket: env.SUPABASE_STORAGE_BUCKET,
    })
      ? normalized
      : null;
  } catch {
    return null;
  }
}

function normalizeVideoUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    const normalized = new URL(trimmed).href;
    return isAllowedAssetVideoUrl(normalized, {
      nodeEnv: 'production',
      ...(env.SUPABASE_URL !== undefined ? { supabaseUrl: env.SUPABASE_URL } : {}),
      bucket: env.SUPABASE_STORAGE_BUCKET,
    })
      ? normalized
      : null;
  } catch {
    return null;
  }
}

function parseIsoDateOrDefault(raw: string | null | undefined, fallback: Date): Date {
  if (raw === null || raw === undefined) return fallback;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function safeSlug(raw: string, fallbackPrefix: string, id: string, maxLen: number): string {
  try {
    return slugify(raw, maxLen);
  } catch {
    return `${fallbackPrefix}-${id.slice(0, 8)}`.slice(0, maxLen);
  }
}

function allocateUniqueSlug(
  base: string,
  maxLen: number,
  usedSlugs: Set<string>,
  disallowed?: ReadonlySet<string>,
): string {
  let candidate = base.slice(0, maxLen);
  let suffixNum = 2;
  while (usedSlugs.has(candidate) || disallowed?.has(candidate) === true) {
    const suffix = `-${suffixNum}`;
    candidate = `${base.slice(0, maxLen - suffix.length)}${suffix}`;
    suffixNum += 1;
  }
  usedSlugs.add(candidate);
  return candidate;
}

function isValidUuid(id: string): boolean {
  return UUID_RE.test(id);
}

/**
 * Pure transformation mapping raw tsuzumijapan.com API payloads into Drizzle insert/upsert rows.
 */
export function transformCatalogSnapshot(snapshot: CatalogSnapshot): TransformedCatalog {
  const now = new Date(snapshot.fetchedAt);
  const safeNow = Number.isNaN(now.getTime()) ? new Date() : now;

  // 1. Categories (active roots, then active subcategories under active roots)
  const usedCategorySlugs = new Set<string>();
  const activeRootIds = new Set<string>();
  const rootCategories: NewCategoryRow[] = [];

  for (const [index, raw] of snapshot.categories.entries()) {
    if (raw.deleted_at !== null && raw.deleted_at !== undefined) continue;
    if (!isValidUuid(raw.id)) continue;
    activeRootIds.add(raw.id);
    const name = truncateText(raw.name, 120) ?? `Category ${index + 1}`;
    const baseSlug = safeSlug(name, 'cat', raw.id, 130);
    const slug = allocateUniqueSlug(baseSlug, 140, usedCategorySlugs);
    const imageUrl = normalizeImageUrl(raw.url_image);
    const bannerImageUrl = normalizeImageUrl(raw.url_banner_image);
    const descriptionText = htmlToMarkdown(raw.desc) || null;
    const createdAt = parseIsoDateOrDefault(raw.created_at, safeNow);
    const updatedAt = parseIsoDateOrDefault(raw.updated_at, createdAt);

    rootCategories.push({
      id: raw.id,
      parentId: null,
      name,
      slug,
      description: descriptionText,
      metaTitle: truncateText(raw.banner_title ?? name, 160),
      metaDescription: descriptionText !== null ? extractExcerpt(descriptionText, 320) : null,
      focusKeyword: truncateText(name.toLowerCase(), 120),
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: imageUrl ?? bannerImageUrl,
      imageUrl,
      bannerImageUrl,
      specSchema: [],
      sortOrder: index + 1,
      isActive: true,
      createdAt,
      updatedAt,
      deletedAt: null,
    });
  }

  // Merge top-level subCategories and nested sub_categories, deduplicated by id
  const subById = new Map<string, RawSubCategory>();
  for (const cat of snapshot.categories) {
    for (const sub of cat.sub_categories ?? []) {
      subById.set(sub.id, sub);
    }
  }
  for (const sub of snapshot.subCategories) {
    subById.set(sub.id, sub);
  }

  const activeCategoryIds = new Set<string>(activeRootIds);
  const subCategories: NewCategoryRow[] = [];
  let subOrder = 1;
  for (const raw of subById.values()) {
    if (raw.deleted_at !== null && raw.deleted_at !== undefined) continue;
    if (!isValidUuid(raw.id) || !activeRootIds.has(raw.category_id)) continue;
    activeCategoryIds.add(raw.id);
    const name = truncateText(raw.name, 120) ?? `Subcategory ${subOrder}`;
    const baseSlug = safeSlug(name, 'sub', raw.id, 130);
    const slug = allocateUniqueSlug(baseSlug, 140, usedCategorySlugs);
    const descriptionText = htmlToMarkdown(raw.desc) || null;
    const createdAt = parseIsoDateOrDefault(raw.created_at, safeNow);
    const updatedAt = parseIsoDateOrDefault(raw.updated_at, createdAt);

    subCategories.push({
      id: raw.id,
      parentId: raw.category_id,
      name,
      slug,
      description: descriptionText,
      metaTitle: truncateText(name, 160),
      metaDescription: descriptionText !== null ? extractExcerpt(descriptionText, 320) : null,
      focusKeyword: truncateText(name.toLowerCase(), 120),
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: null,
      imageUrl: null,
      bannerImageUrl: null,
      specSchema: [],
      sortOrder: subOrder,
      isActive: true,
      createdAt,
      updatedAt,
      deletedAt: null,
    });
    subOrder += 1;
  }

  // 2. Products
  const usedProductSlugs = new Set<string>();
  const seenProductIds = new Set<string>();
  const productRows: NewProductRow[] = [];
  const productTypeById = new Map<string, 'equipment' | 'sparepart'>();

  for (const raw of snapshot.products) {
    if (raw.deleted_at !== null && raw.deleted_at !== undefined) continue;
    if (!isValidUuid(raw.id) || seenProductIds.has(raw.id)) continue;
    seenProductIds.add(raw.id);

    const categoryId =
      raw.sub_category_id !== null &&
      raw.sub_category_id !== undefined &&
      activeCategoryIds.has(raw.sub_category_id)
        ? raw.sub_category_id
        : raw.category_id !== null &&
            raw.category_id !== undefined &&
            activeCategoryIds.has(raw.category_id)
          ? raw.category_id
          : null;
    if (categoryId === null) continue;

    const productType: 'equipment' | 'sparepart' =
      raw.type === 'sparepart' ? 'sparepart' : 'equipment';
    const name = truncateText(raw.name, 255) ?? `Product ${raw.id.slice(0, 8)}`;
    const baseSlug = safeSlug(raw.slug?.trim() || name, 'product', raw.id, 265);
    const slug = allocateUniqueSlug(baseSlug, 280, usedProductSlugs, RESERVED_PRODUCT_SLUGS);

    const rawImages = [...(raw.productImages ?? raw.images ?? [])].sort(
      (a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER),
    );
    const media: ProductMediaItemRow[] = [];
    const seenMediaUrls = new Set<string>();

    for (const [idx, img] of rawImages.entries()) {
      if (media.length >= MAX_PRODUCT_MEDIA) break;
      const imageUrl = normalizeImageUrl(img.image);
      if (imageUrl === null || seenMediaUrls.has(imageUrl)) continue;
      seenMediaUrls.add(imageUrl);
      const mediaId =
        img.id !== null && img.id !== undefined && isValidUuid(img.id)
          ? img.id
          : deterministicUuidFromKey('tsuzumi-media', `${raw.id}:img:${idx}:${imageUrl}`);
      media.push({
        id: mediaId,
        type: 'image',
        url: imageUrl,
        altText: name,
      });
    }

    for (const [idx, vid] of (raw.videos ?? []).entries()) {
      if (media.length >= MAX_PRODUCT_MEDIA) break;
      const rawVidUrl = typeof vid === 'string' ? vid : (vid.url ?? vid.link ?? '');
      const videoUrl = normalizeVideoUrl(rawVidUrl);
      if (videoUrl === null || seenMediaUrls.has(videoUrl)) continue;
      seenMediaUrls.add(videoUrl);
      media.push({
        id: deterministicUuidFromKey('tsuzumi-media', `${raw.id}:vid:${idx}:${videoUrl}`),
        type: 'video',
        url: videoUrl,
        ...(typeof vid !== 'string' && vid.title
          ? { altText: truncateText(vid.title, 255) ?? name }
          : {}),
      });
    }

    const firstImage = media.find((m) => m.type === 'image')?.url ?? null;
    const rawPrice = typeof raw.price === 'number' && Number.isFinite(raw.price) ? raw.price : 0;
    const priceIdr = Math.max(0, Math.round(rawPrice));
    const rawStock = typeof raw.stock === 'number' && Number.isFinite(raw.stock) ? raw.stock : 0;
    const stock = Math.min(1_000_000, Math.max(0, Math.round(rawStock)));
    const descriptionMd = htmlToMarkdown(raw.desc);
    const metaDesc = descriptionMd.length > 0 ? extractExcerpt(descriptionMd, 320) : null;
    const createdAt = parseIsoDateOrDefault(raw.created_at, safeNow);
    const updatedAt = parseIsoDateOrDefault(raw.updated_at, createdAt);
    const keywords = (raw.keywords ?? [])
      .map((k) => k.trim())
      .filter((k) => k.length > 0)
      .slice(0, 6);

    productTypeById.set(raw.id, productType);
    productRows.push({
      id: raw.id,
      categoryId,
      brandSlug: deriveBrandSlug(name, raw.category_name),
      name,
      slug,
      sku: null,
      productType,
      descriptionMd: descriptionMd.length > 0 ? descriptionMd : null,
      metaTitle: truncateText(name, 160),
      metaDescription: metaDesc,
      focusKeyword: truncateText(keywords.join(', ') || name.toLowerCase(), 120),
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: firstImage,
      priceIdr,
      requiresQuote: priceIdr === 0,
      stock,
      isFeatured: raw.is_best_product === true,
      isActive: true,
      primaryImageUrl: firstImage,
      media,
      specs: {},
      customSpecs: [],
      lengthCm: normalizePositiveNumeric(raw.length),
      widthCm: normalizePositiveNumeric(raw.width),
      heightCm: normalizePositiveNumeric(raw.height),
      weightKg: normalizePositiveNumeric(raw.weight),
      createdAt,
      updatedAt,
      deletedAt: null,
    });
  }

  // 3. Sparepart compatibility links (resolve parent equipment <-> sparepart cleanly)
  const seenLinkKeys = new Set<string>();
  const sparepartLinks: Array<{ parentProductId: string; sparepartProductId: string }> = [];
  for (const raw of snapshot.products) {
    const sourceType = productTypeById.get(raw.id);
    if (sourceType === undefined) continue;
    for (const linkedId of raw.sparepart_products ?? []) {
      if (linkedId === raw.id) continue;
      const targetType = productTypeById.get(linkedId);
      if (targetType === undefined) continue;

      let pair: { parentProductId: string; sparepartProductId: string } | null = null;
      if (sourceType === 'sparepart' && targetType === 'equipment') {
        pair = { parentProductId: linkedId, sparepartProductId: raw.id };
      } else if (sourceType === 'equipment' && targetType === 'sparepart') {
        pair = { parentProductId: raw.id, sparepartProductId: linkedId };
      }

      if (pair !== null) {
        const key = `${pair.parentProductId}:${pair.sparepartProductId}`;
        if (!seenLinkKeys.has(key)) {
          seenLinkKeys.add(key);
          sparepartLinks.push(pair);
        }
      }
    }
  }

  // 4. Articles
  const usedArticleSlugs = new Set<string>();
  const seenArticleIds = new Set<string>();
  const articleRows: NewArticleRow[] = [];
  for (const raw of snapshot.articles) {
    const id = isValidUuid(raw.id) ? raw.id : deterministicUuidFromKey('tsuzumi-article', raw.id);
    if (seenArticleIds.has(id)) continue;
    seenArticleIds.add(id);
    const title = truncateText(raw.title, 255) ?? `Article ${id.slice(0, 8)}`;
    const baseSlug = safeSlug(raw.slug?.trim() || title, 'article', id, 265);
    const slug = allocateUniqueSlug(baseSlug, 280, usedArticleSlugs);
    const converted = htmlToMarkdown(raw.content);
    const contentMd = converted.length > 0 ? converted : title;
    const coverImageUrl = normalizeImageUrl(raw.photo);
    const createdAt = parseIsoDateOrDefault(raw.created_at, safeNow);
    const updatedAt = parseIsoDateOrDefault(raw.updated_at, createdAt);

    articleRows.push({
      id,
      authorId: null,
      title,
      slug,
      excerpt: extractExcerpt(contentMd, 320),
      contentMd,
      coverImageUrl,
      metaTitle: truncateText(title, 160),
      metaDescription: extractExcerpt(contentMd, 320),
      focusKeyword: truncateText(title.toLowerCase(), 120),
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: coverImageUrl,
      tags: [],
      relatedProductIds: [],
      isPublished: true,
      isActive: true,
      publishedAt: createdAt,
      createdAt,
      updatedAt,
      deletedAt: null,
    });
  }

  return {
    rootCategories,
    subCategories,
    products: productRows,
    sparepartLinks,
    articles: articleRows,
  };
}

async function fetchJsonWithRetry<T>(url: string, schema: z.ZodType<T>, attempt = 0): Promise<T> {
  try {
    const response = await withFetchLimit(async () => {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'TsuzumiCatalogSeeder/1.0', Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status} for ${url}`);
      }
      return res;
    });
    const json: unknown = await response.json();
    return schema.parse(json);
  } catch (error) {
    if (attempt >= 2) throw error;
    await Bun.sleep(500 * (attempt + 1));
    return fetchJsonWithRetry(url, schema, attempt + 1);
  }
}

async function fetchProductDetailSafe(id: string): Promise<RawProduct | null> {
  try {
    const wrapped = await fetchJsonWithRetry(
      `${API_ECOM_BASE}/product.find-by-id?id=${encodeURIComponent(id)}`,
      z.object({ ok: z.boolean().optional(), data: RawProductSchema.nullable() }),
    );
    return wrapped.data;
  } catch {
    return null;
  }
}

/**
 * Pulls all categories, subcategories, products, and articles from tsuzumijapan.com public APIs.
 */
async function fetchRemoteCatalog(): Promise<CatalogSnapshot> {
  const catRes = await fetchJsonWithRetry(
    `${API_V1_BASE}/products/categories?with_sub_categories=true`,
    z.object({ data: z.array(RawCategorySchema) }),
  );
  const subRes = await fetchJsonWithRetry(
    `${API_V1_BASE}/products/sub-categories`,
    z.object({ data: z.array(RawSubCategorySchema) }),
  );
  console.log(
    `Fetched ${catRes.data.length} root categories and ${subRes.data.length} subcategories`,
  );

  // Collect unique product summaries across all category feeds
  const fallbackById = new Map<string, RawProduct>();
  const ProductListResponseSchema = z.union([
    z.array(RawProductSchema),
    z.object({ data: z.array(RawProductSchema) }),
  ]);

  await Promise.all(
    catRes.data.map(async (cat) => {
      const listPayload = await fetchJsonWithRetry(
        `${API_V1_BASE}/products/categories/list?category=${encodeURIComponent(cat.name)}`,
        ProductListResponseSchema,
      );
      const items = Array.isArray(listPayload) ? listPayload : listPayload.data;
      for (const item of items) {
        fallbackById.set(item.id, item);
      }
    }),
  );

  console.log(`Discovered ${fallbackById.size} unique product IDs; fetching details...`);
  const productIds = [...fallbackById.keys()];
  let fallbackCount = 0;
  const productsOut: RawProduct[] = [];

  await Promise.all(
    productIds.map(async (id) => {
      const detail = await fetchProductDetailSafe(id);
      if (detail !== null) {
        productsOut.push(detail);
      } else {
        const summary = fallbackById.get(id);
        if (summary !== undefined) {
          productsOut.push(summary);
          fallbackCount += 1;
        }
      }
    }),
  );
  console.log(
    `Fetched ${productsOut.length} products (${fallbackCount} fell back to category list summary)`,
  );

  // Fetch articles paginated list, then detail pages for full HTML bodies
  const articleListSummaries: RawArticle[] = [];
  for (let page = 1; ; page += 1) {
    const pageItems = await fetchJsonWithRetry(
      `${API_V1_BASE}/articles?limit=${ARTICLE_PAGE_LIMIT}&page=${page}`,
      z.array(RawArticleSchema),
    );
    articleListSummaries.push(...pageItems);
    if (pageItems.length < ARTICLE_PAGE_LIMIT) break;
  }

  console.log(`Discovered ${articleListSummaries.length} articles; fetching full content...`);
  const ArticleDetailResponseSchema = z.union([
    RawArticleSchema,
    z.object({ data: RawArticleSchema }),
  ]);
  const articlesOut: RawArticle[] = await Promise.all(
    articleListSummaries.map(async (summary) => {
      try {
        const detail = await fetchJsonWithRetry(
          `${API_V1_BASE}/articles/${encodeURIComponent(summary.id)}`,
          ArticleDetailResponseSchema,
        );
        return 'data' in detail ? detail.data : detail;
      } catch {
        return summary;
      }
    }),
  );

  return {
    fetchedAt: new Date().toISOString(),
    categories: catRes.data,
    subCategories: subRes.data,
    products: productsOut,
    articles: articlesOut,
  };
}

function resolveSlugCollisions<T extends { readonly id: string; readonly slug: string }>(
  rows: readonly T[],
  existingOwners: Map<string, string>,
  maxLen: number,
  reserved?: ReadonlySet<string>,
): T[] {
  const claimed = new Set<string>();
  return rows.map((row) => {
    let candidate = row.slug;
    const owner = existingOwners.get(candidate);
    if ((owner !== undefined && owner !== row.id) || claimed.has(candidate)) {
      const suffixBase = `-${row.id.slice(0, 8)}`;
      const trimmedBase = candidate.slice(0, maxLen - suffixBase.length);
      candidate = `${trimmedBase}${suffixBase}`;
      let counter = 2;
      while (
        claimed.has(candidate) ||
        reserved?.has(candidate) === true ||
        (existingOwners.get(candidate) !== undefined && existingOwners.get(candidate) !== row.id)
      ) {
        const altSuffix = `-${row.id.slice(0, 6)}-${counter}`;
        candidate = `${row.slug.slice(0, maxLen - altSuffix.length)}${altSuffix}`;
        counter += 1;
      }
    }
    claimed.add(candidate);
    return candidate === row.slug ? row : { ...row, slug: candidate };
  });
}

/**
 * Idempotently upserts transformed categories, products, sparepart links, and articles.
 * When `options.replace` is true, non-snapshot catalog/article rows are removed first while
 * keeping `users`, `regions`, and `inquiries` intact.
 */
export async function seedTsuzumiCatalog(
  database: Database,
  transformed: TransformedCatalog,
  options: { readonly replace?: boolean } = {},
): Promise<TsuzumiSeedSummary> {
  if (env.NODE_ENV === 'production' && process.env['SEED_ALLOW_PRODUCTION'] !== 'true') {
    throw new Error(
      'Refusing to run catalog seeder in production without SEED_ALLOW_PRODUCTION=true',
    );
  }
  if (
    options.replace === true &&
    env.NODE_ENV === 'production' &&
    process.env['DB_REFRESH_CONFIRM'] !== 'true'
  ) {
    throw new Error(
      'Refusing destructive catalog replace in production without DB_REFRESH_CONFIRM=true',
    );
  }

  if (options.replace === true) {
    const snapshotCategoryIds = [
      ...transformed.rootCategories.map((c) => c.id),
      ...transformed.subCategories.map((c) => c.id),
    ];
    const snapshotProductIds = transformed.products.map((p) => p.id);
    const snapshotArticleIds = transformed.articles.map((a) => a.id);

    await database
      .delete(articles)
      .where(
        snapshotArticleIds.length > 0 ? notInArray(articles.id, snapshotArticleIds) : undefined,
      );

    await database
      .delete(productSpareparts)
      .where(
        snapshotProductIds.length > 0
          ? or(
              notInArray(productSpareparts.parentProductId, snapshotProductIds),
              notInArray(productSpareparts.sparepartProductId, snapshotProductIds),
            )
          : undefined,
      );

    await database
      .delete(products)
      .where(
        snapshotProductIds.length > 0 ? notInArray(products.id, snapshotProductIds) : undefined,
      );

    // Delete non-snapshot subcategories first due to self-referencing `parent_id` FK (`ON DELETE RESTRICT`).
    await database
      .delete(categories)
      .where(
        snapshotCategoryIds.length > 0
          ? and(isNotNull(categories.parentId), notInArray(categories.id, snapshotCategoryIds))
          : isNotNull(categories.parentId),
      );
    await database
      .delete(categories)
      .where(
        snapshotCategoryIds.length > 0
          ? and(isNull(categories.parentId), notInArray(categories.id, snapshotCategoryIds))
          : isNull(categories.parentId),
      );
  }

  const [adminRow] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, 'admin'), isNull(users.deletedAt)))
    .limit(1);
  const authorId = adminRow?.id ?? null;

  // Avoid `*_slug_active_uidx` collisions against pre-existing seed rows with different IDs.
  const [existingCatRows, existingProdRows, existingArtRows] = await Promise.all([
    database
      .select({ id: categories.id, slug: categories.slug })
      .from(categories)
      .where(isNull(categories.deletedAt)),
    database
      .select({ id: products.id, slug: products.slug })
      .from(products)
      .where(isNull(products.deletedAt)),
    database
      .select({ id: articles.id, slug: articles.slug })
      .from(articles)
      .where(isNull(articles.deletedAt)),
  ]);

  const catSlugOwners = new Map(existingCatRows.map((r) => [r.slug, r.id]));
  const allCatRows = resolveSlugCollisions(
    [...transformed.rootCategories, ...transformed.subCategories],
    catSlugOwners,
    140,
  );
  const rootRows = allCatRows.filter((c) => c.parentId === null);
  const subRows = allCatRows.filter((c) => c.parentId !== null);

  for (const categoryBatch of [rootRows, subRows]) {
    for (let i = 0; i < categoryBatch.length; i += BATCH_SIZE) {
      const batch = categoryBatch.slice(i, i + BATCH_SIZE);
      await database
        .insert(categories)
        .values(batch)
        .onConflictDoUpdate({
          target: categories.id,
          set: {
            parentId: sql`excluded.parent_id`,
            name: sql`excluded.name`,
            slug: sql`excluded.slug`,
            description: sql`excluded.description`,
            metaTitle: sql`excluded.meta_title`,
            metaDescription: sql`excluded.meta_description`,
            focusKeyword: sql`excluded.focus_keyword`,
            ogImageUrl: sql`excluded.og_image_url`,
            imageUrl: sql`excluded.image_url`,
            bannerImageUrl: sql`excluded.banner_image_url`,
            sortOrder: sql`excluded.sort_order`,
            isActive: sql`excluded.is_active`,
            updatedAt: sql`excluded.updated_at`,
            deletedAt: null,
          },
        });
    }
  }

  const prodSlugOwners = new Map(existingProdRows.map((r) => [r.slug, r.id]));
  const productRows = resolveSlugCollisions(
    transformed.products,
    prodSlugOwners,
    280,
    RESERVED_PRODUCT_SLUGS,
  );

  for (let i = 0; i < productRows.length; i += BATCH_SIZE) {
    const batch = productRows.slice(i, i + BATCH_SIZE);
    await database
      .insert(products)
      .values(batch)
      .onConflictDoUpdate({
        target: products.id,
        set: {
          categoryId: sql`excluded.category_id`,
          brandSlug: sql`excluded.brand_slug`,
          name: sql`excluded.name`,
          slug: sql`excluded.slug`,
          productType: sql`excluded.product_type`,
          descriptionMd: sql`excluded.description_md`,
          metaTitle: sql`excluded.meta_title`,
          metaDescription: sql`excluded.meta_description`,
          focusKeyword: sql`excluded.focus_keyword`,
          ogImageUrl: sql`excluded.og_image_url`,
          priceIdr: sql`excluded.price_idr`,
          requiresQuote: sql`excluded.requires_quote`,
          stock: sql`excluded.stock`,
          isFeatured: sql`excluded.is_featured`,
          isActive: sql`excluded.is_active`,
          primaryImageUrl: sql`excluded.primary_image_url`,
          media: sql`excluded.media`,
          lengthCm: sql`excluded.length_cm`,
          widthCm: sql`excluded.width_cm`,
          heightCm: sql`excluded.height_cm`,
          weightKg: sql`excluded.weight_kg`,
          updatedAt: sql`excluded.updated_at`,
          deletedAt: null,
        },
      });
  }

  let sparepartLinksInserted = 0;
  for (let i = 0; i < transformed.sparepartLinks.length; i += BATCH_SIZE) {
    const batch = transformed.sparepartLinks.slice(i, i + BATCH_SIZE);
    const inserted = await database
      .insert(productSpareparts)
      .values(batch)
      .onConflictDoNothing()
      .returning({ parentProductId: productSpareparts.parentProductId });
    sparepartLinksInserted += inserted.length;
  }

  const artSlugOwners = new Map(existingArtRows.map((r) => [r.slug, r.id]));
  const articleRows = resolveSlugCollisions(transformed.articles, artSlugOwners, 280).map(
    (row) => ({
      ...row,
      authorId,
    }),
  );

  for (let i = 0; i < articleRows.length; i += BATCH_SIZE) {
    const batch = articleRows.slice(i, i + BATCH_SIZE);
    await database
      .insert(articles)
      .values(batch)
      .onConflictDoUpdate({
        target: articles.id,
        set: {
          authorId: sql`excluded.author_id`,
          title: sql`excluded.title`,
          slug: sql`excluded.slug`,
          excerpt: sql`excluded.excerpt`,
          contentMd: sql`excluded.content_md`,
          coverImageUrl: sql`excluded.cover_image_url`,
          metaTitle: sql`excluded.meta_title`,
          metaDescription: sql`excluded.meta_description`,
          focusKeyword: sql`excluded.focus_keyword`,
          ogImageUrl: sql`excluded.og_image_url`,
          isPublished: sql`excluded.is_published`,
          isActive: sql`excluded.is_active`,
          publishedAt: sql`excluded.published_at`,
          updatedAt: sql`excluded.updated_at`,
          deletedAt: null,
        },
      });
  }

  return {
    categoriesUpserted: rootRows.length + subRows.length,
    productsUpserted: productRows.length,
    sparepartLinksInserted,
    articlesUpserted: articleRows.length,
  };
}

if (import.meta.main) {
  const remote = process.argv.includes('--remote');
  const refresh = process.argv.includes('--refresh');
  const replace = process.argv.includes('--replace');
  const snapshotUrl = new URL('./data/tsuzumi-catalog.json', import.meta.url);

  const snapshot = remote
    ? await fetchRemoteCatalog()
    : CatalogSnapshotSchema.parse(await Bun.file(snapshotUrl).json());

  if (refresh) {
    await Bun.write(snapshotUrl, JSON.stringify(snapshot, null, 2) + '\n');
    console.log(
      `Saved snapshot to src/db/data/tsuzumi-catalog.json (${snapshot.categories.length} categories, ${snapshot.products.length} products, ${snapshot.articles.length} articles)`,
    );
    if (!process.argv.includes('--seed') && !replace) {
      process.exit(0);
    }
  }

  const transformed = transformCatalogSnapshot(snapshot);
  console.log(
    `Transformed: ${transformed.rootCategories.length} root categories, ${transformed.subCategories.length} subcategories, ${transformed.products.length} products, ${transformed.sparepartLinks.length} sparepart links, ${transformed.articles.length} articles`,
  );

  const { closeDb, db } = await import('@/db/client.ts');
  try {
    const summary = await seedTsuzumiCatalog(db, transformed, { replace });
    console.log('Tsuzumi catalog seed completed:', JSON.stringify(summary));
    const analyzed = await analyzeTables(db, [categories, products, productSpareparts, articles]);
    if (!analyzed) {
      console.warn('ANALYZE after seeding failed; run ANALYZE manually for planner statistics');
    }
  } finally {
    await closeDb();
  }
}
