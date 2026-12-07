import { z } from '@hono/zod-openapi';
import { and, or, type SQL, sql } from 'drizzle-orm';

// Must match `pg_trgm.word_similarity_threshold` set by docs/supabase-role-hardening.sql;
// a drift test asserts the two values stay equal.
export const DEFAULT_FUZZY_SIMILARITY = 0.45;
const MAX_SEARCH_TERMS = 6;
// PostgreSQL text parameters reject NUL and most C0 controls with 22P05, which
// would otherwise turn a malformed query string into a 500. Newlines/tabs are
// collapsed to spaces by the transform below before this check runs.
export function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0 || (code >= 1 && code <= 31) || code === 127) return true;
  }
  return false;
}

export const RequiredSearchQueryParamSchema = z
  .string()
  .trim()
  .transform(normalizeSearchText)
  .pipe(
    z
      .string()
      .min(1)
      .max(120)
      .refine((value) => !hasControlChar(value), 'Search query contains control characters'),
  )
  .openapi({
    param: { name: 'q', in: 'query' },
    description: 'Search query text',
    example: 'jakarta',
  });

/**
 * Shared Zod query parameter for `?q=` fuzzy text search across all list endpoints.
 */
export const SearchQueryParamSchema = RequiredSearchQueryParamSchema.optional().openapi({
  param: { name: 'q', in: 'query' },
  description: 'Fuzzy text search query (supports typos and partial substring matches)',
  example: 'genset perkins',
});

/**
 * Escapes `%`, `_`, and `\` for safe parameterized `ILIKE` queries.
 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Collapses surrounding and repeated whitespace so predicates, scores and cache keys agree. */
export function normalizeSearchText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

/**
 * Splits glued letter↔digit boundaries inside a single token (e.g. `genset30kva` -> `['genset', '30', 'kva']`,
 * `30kva` -> `['30', 'kva']`).
 */
export function splitAlphanumericToken(token: string): string[] {
  return token
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2')
    .split(' ')
    .filter((part) => part.length > 0);
}

/**
 * Normalizes whitespace and inserts spaces at letter↔digit boundaries so FTS (`websearch_to_tsquery`)
 * and relevance scoring treat `genset30kva` like `genset 30 kva`.
 */
export function expandSearchText(raw: string): string {
  return normalizeSearchText(raw)
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2');
}

/**
 * Normalizes a raw user search query into bounded tokens (max 6 terms).
 */
export function tokenizeSearchQuery(rawQuery: string): string[] {
  return normalizeSearchText(rawQuery)
    .split(' ')
    .filter((token) => token.length > 0)
    .slice(0, MAX_SEARCH_TERMS);
}

/**
 * Tokens containing digits (SKUs, model codes, kVA ratings like `TPG30` vs `TPG50`)
 * or shorter than 3 characters use exact substring matching so model numbers never cross-match.
 */
function isFuzzyEligibleTerm(term: string): boolean {
  return term.length >= 3 && !/\d/.test(term);
}

function buildAtomicTermPredicate(targetSql: SQL, term: string): SQL {
  if (!isFuzzyEligibleTerm(term)) {
    const likeTerm = `%${escapeLikePattern(term)}%`;
    return sql`(${targetSql}) ILIKE ${likeTerm}`;
  }
  return sql`(${term} OPERATOR(extensions.<%) (${targetSql}))`;
}

/**
 * Builds a parameterized PostgreSQL fuzzy search predicate combining:
 * - Case-insensitive substring matching (`ILIKE`) for short codes / numeric fragments
 * - Alphanumeric boundary splitting (`genset30kva` -> `ILIKE '%genset30kva%' OR (genset AND 30 AND kva)`)
 *   so glued queries match spaced catalog names while preserving exact SKU/model matches
 * - Indexable trigram word similarity (`OPERATOR(extensions.<%)`, threshold controlled by
 *   Postgres `pg_trgm.word_similarity_threshold`) so `gin_trgm_ops` and `BitmapOr` indexes stay active
 * - Optional `tsvector` full-text search (`websearch_to_tsquery('simple', ...)`)
 *
 * Multi-word queries require every token (up to 6) to match via `ILIKE` or `<%`,
 * or the full query to match `searchVector`.
 */
export function buildFuzzySearchCondition(options: {
  readonly targetSql: SQL;
  readonly query: string;
  readonly searchVector?: SQL;
}): SQL {
  const normalized = normalizeSearchText(options.query);
  const expanded = expandSearchText(normalized);
  const terms = tokenizeSearchQuery(normalized);

  const termPredicates: SQL[] = terms.map((term) => {
    const subParts = splitAlphanumericToken(term).slice(0, MAX_SEARCH_TERMS);
    if (subParts.length <= 1) {
      return buildAtomicTermPredicate(options.targetSql, term);
    }

    const exactLike = sql`(${options.targetSql}) ILIKE ${`%${escapeLikePattern(term)}%`}`;
    const partPredicates = subParts.map((part) =>
      buildAtomicTermPredicate(options.targetSql, part),
    );
    const [firstPart, ...restParts] = partPredicates;
    if (firstPart === undefined) {
      return exactLike;
    }
    const splitMatch =
      restParts.length === 0 ? firstPart : (and(firstPart, ...restParts) ?? firstPart);
    return or(exactLike, splitMatch) ?? splitMatch;
  });

  const [firstPredicate, ...restPredicates] = termPredicates;
  if (firstPredicate === undefined) {
    return sql`true`;
  }

  const combinedTerms =
    restPredicates.length === 0
      ? firstPredicate
      : (and(firstPredicate, ...restPredicates) ?? firstPredicate);

  if (options.searchVector !== undefined) {
    const ftsNormalized = sql`${options.searchVector} @@ websearch_to_tsquery('simple', ${normalized})`;
    const ftsCondition =
      expanded !== normalized
        ? (or(
            ftsNormalized,
            sql`${options.searchVector} @@ websearch_to_tsquery('simple', ${expanded})`,
          ) ?? ftsNormalized)
        : ftsNormalized;
    return or(ftsCondition, combinedTerms) ?? combinedTerms;
  }

  return combinedTerms;
}

/**
 * Builds a PostgreSQL `ORDER BY` expression ranking rows by trigram word similarity (descending).
 * Best used on bounded non-cursor lists (e.g., categories).
 */
export function buildFuzzyRelevanceScoreSql(targetSql: SQL, query: string): SQL {
  const expanded = expandSearchText(query);
  return sql`extensions.word_similarity(${expanded}, ${targetSql})`;
}

function buildTrigrams(input: string): Set<string> {
  const padded = `  ${input} `;
  const grams = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    grams.add(padded.slice(i, i + 3));
  }
  return grams;
}

function trigramDiceSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 3 || b.length < 3) return 0;
  const gramsA = buildTrigrams(a);
  const gramsB = buildTrigrams(b);
  let intersection = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) {
      intersection += 1;
    }
  }
  return (2 * intersection) / (gramsA.size + gramsB.size);
}

/**
 * In-memory approximation of the SQL `ts_rank_cd` + `word_similarity` score used by
 * `sort=relevance`. Exact SQL ranking cannot be reproduced without Postgres, but this
 * keeps ordering deterministic and monotonic for repository tests.
 */
export function computeRelevanceScore(
  query: string,
  fields: readonly (string | null | undefined)[],
): number {
  const expanded = expandSearchText(query).toLowerCase();
  const terms = tokenizeSearchQuery(expanded);
  if (terms.length === 0) return 0;

  const haystack = fields
    .filter((field): field is string => typeof field === 'string' && field.length > 0)
    .join(' ')
    .toLowerCase();
  if (haystack.length === 0) return 0;

  const words = haystack.split(/[^a-z0-9]+/).filter((word) => word.length > 0);
  const exactBonus = haystack.includes(expanded) ? 1 : 0;
  const bestPerTerm = terms.map((term) =>
    words.reduce((best, word) => Math.max(best, trigramDiceSimilarity(term, word)), 0),
  );
  const average = bestPerTerm.reduce((sum, value) => sum + value, 0) / bestPerTerm.length;
  return Number((exactBonus + average).toFixed(6));
}

function matchesAtomicTermInMemory(
  haystack: string,
  haystackWords: readonly string[],
  term: string,
  minSimilarity: number,
): boolean {
  if (haystack.includes(term)) {
    return true;
  }
  if (!isFuzzyEligibleTerm(term)) {
    return false;
  }
  return haystackWords.some((word) => trigramDiceSimilarity(term, word) >= minSimilarity);
}

/**
 * Lightweight in-memory fuzzy matcher mirroring PostgreSQL `ILIKE` + `word_similarity`
 * for deterministic unit/HTTP tests in `in-memory-repos.ts`.
 */
export function matchesFuzzyInMemory(
  fields: readonly (string | null | undefined)[],
  rawQuery: string,
  minSimilarity: number = DEFAULT_FUZZY_SIMILARITY,
): boolean {
  const terms = tokenizeSearchQuery(rawQuery.toLowerCase());
  if (terms.length === 0) {
    return true;
  }

  const haystack = fields
    .filter((f): f is string => typeof f === 'string' && f.length > 0)
    .join(' ')
    .toLowerCase();

  if (haystack.length === 0) {
    return false;
  }

  const haystackWords = haystack.split(/[^a-z0-9]+/).filter((w) => w.length > 0);

  return terms.every((term) => {
    if (matchesAtomicTermInMemory(haystack, haystackWords, term, minSimilarity)) {
      return true;
    }
    const subParts = splitAlphanumericToken(term).slice(0, MAX_SEARCH_TERMS);
    if (subParts.length <= 1) {
      return false;
    }
    return subParts.every((part) =>
      matchesAtomicTermInMemory(haystack, haystackWords, part, minSimilarity),
    );
  });
}
