import { sql } from 'drizzle-orm';
import {
  bigint,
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
import { orders } from '@/db/schema/commerce.ts';
import { users } from '@/db/schema/users.ts';

/**
 * Promotional vouchers (`public.vouchers`) supporting fixed IDR / percentage discounts,
 * free shipping ("Free Ongkir"), validity windows, minimum purchase thresholds,
 * Jabodetabek / regency-level geographic scoping, and per-customer usage limits.
 */
export const vouchers = pgTable(
  'vouchers',
  {
    id: uuid('id').primaryKey(),
    code: varchar('code', { length: 64 }).notNull(),
    name: varchar('name', { length: 160 }).notNull(),
    validFrom: timestamp('valid_from', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }).notNull(),
    validUntil: timestamp('valid_until', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }).notNull(),
    minPurchaseIdr: bigint('min_purchase_idr', { mode: 'number' }).notNull().default(0),
    jabodetabekOnly: boolean('jabodetabek_only').notNull().default(false),
    allowedRegencyCodes: text('allowed_regency_codes')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    applicableProductIds: uuid('applicable_product_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    oneTimePerCustomer: boolean('one_time_per_customer').notNull().default(false),
    maxTotalUses: integer('max_total_uses'),
    usedCount: integer('used_count').notNull().default(0),
    discountType: varchar('discount_type', { length: 16 }).notNull().default('fixed'),
    discountValue: bigint('discount_value', { mode: 'number' }).notNull().default(0),
    maxDiscountIdr: bigint('max_discount_idr', { mode: 'number' }),
    freeShipping: boolean('free_shipping').notNull().default(false),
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
    check('vouchers_valid_window_chk', sql`${table.validUntil} >= ${table.validFrom}`),
    check(
      'vouchers_discount_type_chk',
      sql`${table.discountType} in ('fixed', 'percentage', 'none')`,
    ),
    check(
      'vouchers_amounts_chk',
      sql`${table.minPurchaseIdr} >= 0 and ${table.discountValue} >= 0 and (${table.maxDiscountIdr} is null or ${table.maxDiscountIdr} >= 0) and ${table.usedCount} >= 0 and (${table.maxTotalUses} is null or (${table.maxTotalUses} > 0 and ${table.usedCount} <= ${table.maxTotalUses}))`,
    ),
    check(
      'vouchers_benefit_chk',
      sql`${table.freeShipping} = true or (${table.discountType} <> 'none' and ${table.discountValue} > 0)`,
    ),
    check(
      'vouchers_percentage_cap_chk',
      sql`${table.discountType} <> 'percentage' or (${table.discountValue} >= 1 and ${table.discountValue} <= 100)`,
    ),
    uniqueIndex('vouchers_code_active_uidx')
      .on(table.code)
      .where(sql`${table.deletedAt} is null`),
    index('vouchers_admin_created_id_idx')
      .on(table.createdAt.desc(), table.id.desc())
      .where(sql`${table.deletedAt} is null`),
    index('vouchers_validity_idx')
      .on(table.validFrom, table.validUntil)
      .where(sql`${table.deletedAt} is null and ${table.isActive} = true`),
    index('vouchers_applicable_product_ids_gin_idx').using('gin', table.applicableProductIds),
  ],
).enableRLS();

export type VoucherRow = typeof vouchers.$inferSelect;
export type NewVoucherRow = typeof vouchers.$inferInsert;

/**
 * Tracks individual customer voucher redemptions (`public.voucher_redemptions`)
 * to enforce `one_time_per_customer` and provide auditability per order.
 */
export const voucherRedemptions = pgTable(
  'voucher_redemptions',
  {
    id: uuid('id').primaryKey(),
    voucherId: uuid('voucher_id')
      .notNull()
      .references(() => vouchers.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    orderId: uuid('order_id').references(() => orders.id, { onDelete: 'set null' }),
    discountIdr: bigint('discount_idr', { mode: 'number' }).notNull().default(0),
    freeShippingApplied: boolean('free_shipping_applied').notNull().default(false),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    check('voucher_redemptions_discount_chk', sql`${table.discountIdr} >= 0`),
    index('voucher_redemptions_voucher_user_idx').on(table.voucherId, table.userId),
    index('voucher_redemptions_user_id_idx').on(table.userId),
    index('voucher_redemptions_order_id_idx').on(table.orderId),
    uniqueIndex('voucher_redemptions_voucher_order_uidx')
      .on(table.voucherId, table.orderId)
      .where(sql`${table.orderId} is not null`),
  ],
).enableRLS();

export type VoucherRedemptionRow = typeof voucherRedemptions.$inferSelect;
export type NewVoucherRedemptionRow = typeof voucherRedemptions.$inferInsert;
