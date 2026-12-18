import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from '@/db/schema/users.ts';

export interface PortfolioImageRow {
  readonly url: string;
  readonly sortOrder: number;
  readonly altText?: string;
}

/**
 * Completed project showcase (`public.portfolios`) displayed on the storefront.
 * - Stores an ordered list of verified images (`images` JSONB with per-image `sortOrder`),
 *   portfolio-level `sort_order`, `project_date` (`YYYY-MM-DD`), and `location`.
 * - Tracks referenced images via `withMediaMutation(db, 'portfolios', ...)`.
 * - RLS is enabled per Supabase security rules.
 */
export const portfolios = pgTable(
  'portfolios',
  {
    id: uuid('id').primaryKey(),
    title: varchar('title', { length: 160 }).notNull(),
    description: text('description').notNull(),
    images: jsonb('images').$type<PortfolioImageRow[]>().notNull().default([]),
    sortOrder: integer('sort_order').notNull().default(0),
    projectDate: date('project_date', { mode: 'string' }),
    location: varchar('location', { length: 160 }),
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
    check('portfolios_sort_order_non_negative_chk', sql`${table.sortOrder} >= 0`),
    index('portfolios_public_sort_idx')
      .on(table.sortOrder, table.projectDate.desc(), table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null and ${table.isActive} = true`),
    index('portfolios_admin_created_id_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null`),
  ],
).enableRLS();

export type PortfolioRow = typeof portfolios.$inferSelect;
export type NewPortfolioRow = typeof portfolios.$inferInsert;
