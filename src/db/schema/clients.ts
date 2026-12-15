import { sql } from 'drizzle-orm';
import { users } from '@/db/schema/users.ts';
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Showcase clients / partners (`public.clients`) displayed as banner/logo cards on the storefront.
 * Supports display ordering (`sort_order`), soft-delete (`is_active` / `deleted_at`),
 * and media reference tracking via `withMediaMutation(db, 'clients', ...)`.
 */
export const clients = pgTable(
  'clients',
  {
    id: uuid('id').primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    bannerImageUrl: text('banner_image_url').notNull(),
    websiteUrl: text('website_url'),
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
    index('clients_public_sort_idx')
      .on(table.sortOrder, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null and ${table.isActive} = true`),
    index('clients_admin_created_id_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null`),
  ],
).enableRLS();

export type ClientRow = typeof clients.$inferSelect;
export type NewClientRow = typeof clients.$inferInsert;
