import { and, eq, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { articles } from '@/db/schema/articles.ts';
import { categories } from '@/db/schema/categories.ts';
import { products } from '@/db/schema/products.ts';
import type { SeoConflictItem, StructuredDataType } from '@/modules/seo/seo.schema.ts';

export interface FindSeoConflictsParams {
  readonly focusKeyword?: string;
  readonly metaTitle?: string;
  readonly excludeType?: StructuredDataType;
  readonly excludeId?: string;
}

export interface SeoRepository {
  findConflicts(params: FindSeoConflictsParams): Promise<readonly SeoConflictItem[]>;
}

const MAX_CONFLICTS_PER_ENTITY = 20;

export function normalizeSeoMatchValue(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizedColumnEquals(column: unknown, normalizedValue: string): SQL {
  return sql`lower(regexp_replace(btrim(${column}), '\\s+', ' ', 'g')) = ${normalizedValue}`;
}

function collectRowConflicts(
  entityType: StructuredDataType,
  rows: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly focusKeyword: string | null;
    readonly metaTitle: string | null;
  }>,
  normalizedFocusKeyword: string | undefined,
  normalizedMetaTitle: string | undefined,
): SeoConflictItem[] {
  const results: SeoConflictItem[] = [];
  for (const row of rows) {
    if (
      normalizedFocusKeyword !== undefined &&
      row.focusKeyword !== null &&
      normalizeSeoMatchValue(row.focusKeyword) === normalizedFocusKeyword
    ) {
      results.push({
        field: 'focusKeyword',
        entityType,
        id: row.id,
        name: row.name,
        slug: row.slug,
      });
    }
    if (
      normalizedMetaTitle !== undefined &&
      row.metaTitle !== null &&
      normalizeSeoMatchValue(row.metaTitle) === normalizedMetaTitle
    ) {
      results.push({
        field: 'metaTitle',
        entityType,
        id: row.id,
        name: row.name,
        slug: row.slug,
      });
    }
  }
  return results;
}

export function createSeoRepository(db: Database): SeoRepository {
  return {
    async findConflicts(params: FindSeoConflictsParams): Promise<readonly SeoConflictItem[]> {
      const normalizedFk =
        params.focusKeyword !== undefined ? normalizeSeoMatchValue(params.focusKeyword) : undefined;
      const normalizedMt =
        params.metaTitle !== undefined ? normalizeSeoMatchValue(params.metaTitle) : undefined;

      if (normalizedFk === undefined && normalizedMt === undefined) {
        return [];
      }

      const buildMatchFilter = (fkCol: unknown, mtCol: unknown): SQL => {
        const parts: SQL[] = [];
        if (normalizedFk !== undefined) parts.push(normalizedColumnEquals(fkCol, normalizedFk));
        if (normalizedMt !== undefined) parts.push(normalizedColumnEquals(mtCol, normalizedMt));
        return parts.length === 1 && parts[0] !== undefined ? parts[0] : (or(...parts) as SQL);
      };

      const productConditions: SQL[] = [
        isNull(products.deletedAt),
        eq(products.isActive, true),
        eq(products.noIndex, false),
        buildMatchFilter(products.focusKeyword, products.metaTitle),
      ];
      if (params.excludeType === 'product' && params.excludeId !== undefined) {
        productConditions.push(ne(products.id, params.excludeId));
      }

      const categoryConditions: SQL[] = [
        isNull(categories.deletedAt),
        eq(categories.isActive, true),
        eq(categories.noIndex, false),
        buildMatchFilter(categories.focusKeyword, categories.metaTitle),
      ];
      if (params.excludeType === 'category' && params.excludeId !== undefined) {
        categoryConditions.push(ne(categories.id, params.excludeId));
      }

      const articleConditions: SQL[] = [
        isNull(articles.deletedAt),
        eq(articles.isActive, true),
        eq(articles.isPublished, true),
        eq(articles.noIndex, false),
        buildMatchFilter(articles.focusKeyword, articles.metaTitle),
      ];
      if (params.excludeType === 'article' && params.excludeId !== undefined) {
        articleConditions.push(ne(articles.id, params.excludeId));
      }

      const [matchedProducts, matchedCategories, matchedArticles] = await Promise.all([
        db
          .select({
            id: products.id,
            name: products.name,
            slug: products.slug,
            focusKeyword: products.focusKeyword,
            metaTitle: products.metaTitle,
          })
          .from(products)
          .where(and(...productConditions))
          .limit(MAX_CONFLICTS_PER_ENTITY),
        db
          .select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            focusKeyword: categories.focusKeyword,
            metaTitle: categories.metaTitle,
          })
          .from(categories)
          .where(and(...categoryConditions))
          .limit(MAX_CONFLICTS_PER_ENTITY),
        db
          .select({
            id: articles.id,
            name: articles.title,
            slug: articles.slug,
            focusKeyword: articles.focusKeyword,
            metaTitle: articles.metaTitle,
          })
          .from(articles)
          .where(and(...articleConditions))
          .limit(MAX_CONFLICTS_PER_ENTITY),
      ]);

      return [
        ...collectRowConflicts('product', matchedProducts, normalizedFk, normalizedMt),
        ...collectRowConflicts('category', matchedCategories, normalizedFk, normalizedMt),
        ...collectRowConflicts('article', matchedArticles, normalizedFk, normalizedMt),
      ];
    },
  };
}
