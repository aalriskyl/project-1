import { and, asc, eq, gt, ilike, inArray, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { regions } from '@/db/schema/regions.ts';
import { escapeLikePattern, tokenizeSearchQuery } from '@/lib/api/search.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';

function nameCondition(q: string | undefined): SQL | undefined {
  if (q === undefined) return undefined;
  const terms = tokenizeSearchQuery(q);
  if (terms.length === 0) return undefined;
  const predicates = terms.map((term) => ilike(regions.name, `%${escapeLikePattern(term)}%`));
  return predicates.length === 1 ? predicates[0] : and(...predicates);
}

export function createRegionsRepository(db: Database): RegionsRepository {
  return {
    async list({ level, parentCode, q, cursor, limit }) {
      const conditions: SQL[] = [];
      if (level !== undefined) conditions.push(eq(regions.level, level));
      if (parentCode !== undefined) conditions.push(eq(regions.parentCode, parentCode));
      const name = nameCondition(q);
      if (name !== undefined) conditions.push(name);
      if (cursor !== undefined) conditions.push(gt(regions.code, cursor));
      return db
        .select()
        .from(regions)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(asc(regions.code))
        .limit(limit);
    },

    async findByCode(code) {
      const [row] = await db.select().from(regions).where(eq(regions.code, code)).limit(1);
      return row ?? null;
    },

    async findByCodes(codes) {
      if (codes.length === 0) return [];
      return db
        .select()
        .from(regions)
        .where(inArray(regions.code, [...codes]));
    },

    async search({ q, limit }) {
      const name = nameCondition(q);
      return db
        .select()
        .from(regions)
        .where(name)
        .orderBy(asc(regions.level), asc(regions.code))
        .limit(limit);
    },
  };
}
