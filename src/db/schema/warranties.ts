import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { orders } from '@/db/schema/commerce.ts';
import { products } from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';

export const WARRANTY_STATUSES = ['active', 'expired', 'voided'] as const;
export type WarrantyStatus = (typeof WARRANTY_STATUSES)[number];

/**
 * Equipment warranty cards (`public.warranties`), issued by admins or orders.
 * Customers have read-only access scoped strictly to their own `user_id`.
 * RLS is enabled per Supabase security rules.
 */
export const warranties = pgTable(
  'warranties',
  {
    id: uuid('id').primaryKey(),
    warrantyCode: varchar('warranty_code', { length: 40 }).notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    serialNumber: varchar('serial_number', { length: 120 }),
    status: varchar('status', { length: 24 }).notNull().default('active'),
    startsAt: timestamp('starts_at', { withTimezone: true, precision: 3, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }).notNull(),
    coverageNotes: text('coverage_notes'),
    certificateUrl: text('certificate_url'),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    check('warranties_status_chk', sql`${table.status} in ('active', 'expired', 'voided')`),
    check('warranties_period_chk', sql`${table.expiresAt} > ${table.startsAt}`),
    uniqueIndex('warranties_warranty_code_uidx').on(table.warrantyCode),
    index('warranties_created_at_id_idx').on(table.createdAt.desc(), table.id.desc()),
    index('warranties_user_created_id_idx').on(
      table.userId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('warranties_status_expires_idx').on(table.status, table.expiresAt),
    index('warranties_order_id_idx').on(table.orderId),
    index('warranties_product_id_idx').on(table.productId),
  ],
).enableRLS();

export type WarrantyRow = typeof warranties.$inferSelect;
export type NewWarranty = typeof warranties.$inferInsert;
