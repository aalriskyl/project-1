import { sql } from 'drizzle-orm';
import { users } from '@/db/schema/users.ts';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Equipment & spare-part brands (`public.brands`).
 * `scope` distinguishes whether a brand applies to `equipment`, `sparepart`, or `both`,
 * preventing duplicate brand rows for OEMs (e.g. Perkins, Cummins, Tsuzumi) while
 * supporting dedicated spare-part-only brands (e.g. Donaldson, Fleetguard).
 */
export const brands = pgTable(
  'brands',
  {
    id: uuid('id').primaryKey(),
    name: varchar('name', { length: 120 }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull(),
    scope: varchar('scope', { length: 20 }).notNull().default('both'),
    logoUrl: text('logo_url'),
    description: text('description'),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, precision: 3, mode: 'date' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    check('brands_scope_chk', sql`${table.scope} in ('equipment', 'sparepart', 'both')`),
    uniqueIndex('brands_slug_active_uidx')
      .on(table.slug)
      .where(sql`${table.deletedAt} is null`),
    index('brands_public_scope_sort_idx')
      .on(table.scope, table.sortOrder, table.name)
      .where(sql`${table.deletedAt} is null and ${table.isActive} = true`),
    index('brands_admin_created_id_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null`),
  ],
).enableRLS();

export type BrandRow = typeof brands.$inferSelect;
export type NewBrandRow = typeof brands.$inferInsert;
