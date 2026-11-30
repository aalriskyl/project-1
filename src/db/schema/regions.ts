import { sql } from 'drizzle-orm';
import { type AnyPgColumn, check, index, integer, pgTable, varchar } from 'drizzle-orm/pg-core';

/** Administrative levels defined by Kepmendagri (the official coding stops at 4). */
export const REGION_LEVELS = {
  PROVINCE: 1,
  REGENCY: 2,
  DISTRICT: 3,
  VILLAGE: 4,
} as const;

export const regions = pgTable(
  'regions',
  {
    code: varchar('code', { length: 13 }).primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    level: integer('level').notNull(),
    parentCode: varchar('parent_code', { length: 13 }).references((): AnyPgColumn => regions.code),
  },
  (table) => [
    check('regions_level_range_chk', sql`${table.level} >= 1 and ${table.level} <= 4`),
    index('regions_parent_code_code_idx').on(table.parentCode, table.code),
    index('regions_level_code_idx').on(table.level, table.code),
    index('regions_name_trgm_gin_idx').using('gin', sql`${table.name} extensions.gin_trgm_ops`),
  ],
).enableRLS();

export type RegionRow = typeof regions.$inferSelect;
