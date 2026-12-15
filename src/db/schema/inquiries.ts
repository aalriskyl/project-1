import { sql } from 'drizzle-orm';
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { type ProductCustomSpecRow, type ProductSpecsMap, products } from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';

/**
 * Authoritative product snapshot captured at inquiry submission time so later
 * catalog price or specification edits do not mutate historical RFQ records.
 */
export interface InquiryItemSnapshot {
  readonly productId: string;
  readonly name: string;
  readonly slug: string;
  readonly sku: string | null;
  readonly quantity: number;
  readonly unitPriceIdr: number;
  readonly lineTotalIdr: number;
  readonly requiresQuote: boolean;
  readonly specs: ProductSpecsMap;
  readonly customSpecs: readonly ProductCustomSpecRow[];
  readonly primaryImageUrl: string | null;
}

/**
 * Public pre-order / RFQ requests submitted from product pages.
 * PII is limited to the contact fields and is never written to logs.
 */
export const inquiries = pgTable(
  'inquiries',
  {
    id: uuid('id').primaryKey(),
    inquiryNumber: varchar('inquiry_number', { length: 40 }).notNull(),
    productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
    items: jsonb('items').$type<InquiryItemSnapshot[]>().notNull().default([]),
    name: varchar('name', { length: 120 }).notNull(),
    email: varchar('email', { length: 254 }).notNull(),
    phone: varchar('phone', { length: 40 }),
    location: varchar('location', { length: 32 }),
    salesName: varchar('sales_name', { length: 64 }),
    message: text('message').notNull(),
    status: varchar('status', { length: 16 }).notNull().default('new'),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
    requestFingerprint: varchar('request_fingerprint', { length: 64 }).notNull(),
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
    uniqueIndex('inquiries_inquiry_number_uidx').on(table.inquiryNumber),
    uniqueIndex('inquiries_idempotency_key_uidx').on(table.idempotencyKey),
    check('inquiries_status_chk', sql`${table.status} in ('new', 'contacted', 'closed')`),
    check(
      'inquiries_location_chk',
      sql`${table.location} is null or ${table.location} in ('tangerang', 'jakarta', 'makassar', 'surabaya', 'bekasi')`,
    ),
    index('inquiries_status_created_id_idx').on(
      table.status,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('inquiries_location_created_id_idx').on(
      table.location,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('inquiries_created_id_idx').on(table.createdAt.desc(), table.id.desc()),
    index('inquiries_product_id_idx').on(table.productId),
    index('inquiries_items_gin_idx').using('gin', sql`${table.items} jsonb_path_ops`),
  ],
).enableRLS();

export type InquiryRow = typeof inquiries.$inferSelect;
