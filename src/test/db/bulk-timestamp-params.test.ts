import { beforeEach, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import type { Database } from '@/db/client.ts';
import * as schema from '@/db/schema/index.ts';
import { createArticlesRepository } from '@/modules/articles/articles.repository.ts';
import { createCatalogRepository } from '@/modules/catalog/catalog.repository.ts';
import { createProductsRepository } from '@/modules/products/products.repository.ts';
import { createReviewsRepository } from '@/modules/reviews/reviews.repository.ts';

const ID = '01890000-0000-7000-8000-000000000001';
const NOW = new Date('2026-12-16T03:04:05.678Z');

interface RecordedQuery {
  readonly query: string;
  readonly params: readonly unknown[];
}

/** One row for the query's `select` or `returning` list; nullable dates are null, the rest IDs. */
function buildRow(query: string): (string | null)[] {
  const returning = query.search(/ returning /i);
  const list =
    returning === -1
      ? query.slice('select'.length, query.search(/ from /i))
      : query.slice(returning + ' returning '.length);
  let depth = 0;
  const columns = [''];
  for (const char of list) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) columns.push('');
    else columns[columns.length - 1] += char;
  }
  return columns.map((column) => (column.includes('"deleted_at"') ? null : ID));
}

/**
 * Records the exact parameters Drizzle hands to postgres-js. The in-memory repositories cannot
 * catch driver-level encoding bugs, and postgres-js throws on a bare `Date` because Drizzle
 * replaces its timestamp serializers with pass-through functions.
 */
function createRecordingDatabase(recorded: RecordedQuery[]): Database {
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe(query: string, params: readonly unknown[] = []) {
      recorded.push({ query, params });
      // Locked/looked-up rows exist; `limit` queries are "is anything blocking this?" probes.
      const isRowLookup = /^select/i.test(query) && !/limit \$\d+\s*$/i.test(query);
      const returnsRow = isRowLookup || /^update .* returning /is.test(query);
      const rows = returnsRow ? [buildRow(query)] : [];
      return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) });
    },
    begin<T>(run: (tx: unknown) => Promise<T>): Promise<T> {
      return run(client);
    },
  };
  // Test double: only the members Drizzle's postgres-js session calls are implemented.
  return drizzle(client as unknown as Sql, { schema });
}

describe('bulk admin mutations bind driver-safe timestamp parameters', () => {
  const recorded: RecordedQuery[] = [];
  const db = createRecordingDatabase(recorded);

  beforeEach(() => {
    recorded.length = 0;
  });

  const cases: readonly (readonly [string, () => Promise<unknown>])[] = [
    [
      'products bulk delete',
      () => createProductsRepository(db).bulkSoftDeleteByIds([ID], NOW, null),
    ],
    [
      'products bulk deactivate',
      () => createProductsRepository(db).bulkUpdateByIds([ID], { isActive: false }, NOW),
    ],
    [
      'articles bulk delete',
      () => createArticlesRepository(db).bulkSoftDeleteByIds([ID], NOW, null),
    ],
    [
      'articles bulk deactivate',
      () => createArticlesRepository(db).bulkUpdateByIds([ID], { isActive: false }, NOW),
    ],
    [
      'articles bulk publish',
      () => createArticlesRepository(db).bulkUpdateByIds([ID], { isPublished: true }, NOW),
    ],
    [
      'categories bulk delete',
      () => createCatalogRepository(db).bulkSoftDeleteByIds([ID], NOW, null),
    ],
    [
      'reviews bulk delete',
      () => createReviewsRepository(db).bulkDeleteAndSyncRatings([ID], NOW, null),
    ],
    [
      'reviews bulk publish',
      () =>
        createReviewsRepository(db).bulkModerateAndSyncRatings([ID], { isPublished: true }, NOW),
    ],
  ];

  test.each(cases)('%s', async (_name, run) => {
    await run();

    const updates = recorded.filter(({ query }) => /^update/i.test(query));
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.some(({ params }) => params.includes(NOW.toISOString()))).toBe(true);
    for (const { query, params } of recorded) {
      expect({ query, dates: params.filter((param) => param instanceof Date) }).toEqual({
        query,
        dates: [],
      });
    }
  });
});

describe('review media references survive deletes that admins can undo', () => {
  const recorded: RecordedQuery[] = [];
  const repo = createReviewsRepository(createRecordingDatabase(recorded));

  test.each([
    ['admin delete', () => repo.deleteAndSyncRating(ID, null)],
    ['bulk deactivate', () => repo.bulkModerateAndSyncRatings([ID], { isActive: false }, NOW)],
  ] as const)('%s', async (_name, run) => {
    recorded.length = 0;
    await run();
    expect(recorded.some(({ query }) => /^update "product_reviews"/i.test(query))).toBe(true);
    expect(recorded.filter(({ query }) => /^delete from "media_references"/i.test(query))).toEqual(
      [],
    );
  });
});
