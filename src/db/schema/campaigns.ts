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
 * Marketing / promotional campaigns (`public.campaigns`) displayed on the storefront.
 * Stores a single image URL (`image_url`), display ordering (`sort_order`), soft-delete
 * lifecycle (`is_active` / `deleted_at`), and media reference tracking via
 * `withMediaMutation(db, 'campaigns', ...)`.
 */
export const campaigns = pgTable(
  'campaigns',
  {
    id: uuid('id').primaryKey(),
    name: varchar('name', { length: 160 }).notNull(),
    imageUrl: text('image_url').notNull(),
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
    index('campaigns_public_sort_idx')
      .on(table.sortOrder, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null and ${table.isActive} = true`),
    index('campaigns_admin_created_id_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null`),
  ],
).enableRLS();

export type CampaignRow = typeof campaigns.$inferSelect;
export type NewCampaignRow = typeof campaigns.$inferInsert;
