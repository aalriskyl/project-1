import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { regions } from '@/db/schema/regions.ts';
import { users } from '@/db/schema/users.ts';

/**
 * Customer saved shipping addresses linked to the 4-level Indonesian region tree.
 * RLS is enabled as defense-in-depth; ownership is enforced in the service layer.
 */
export const userAddresses = pgTable(
  'user_addresses',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: varchar('label', { length: 60 }).notNull(),
    recipientName: varchar('recipient_name', { length: 160 }).notNull(),
    phone: varchar('phone', { length: 24 }).notNull(),
    provinceCode: varchar('province_code', { length: 13 })
      .notNull()
      .references(() => regions.code),
    cityCode: varchar('city_code', { length: 13 })
      .notNull()
      .references(() => regions.code),
    districtCode: varchar('district_code', { length: 13 })
      .notNull()
      .references(() => regions.code),
    villageCode: varchar('village_code', { length: 13 }).references(() => regions.code),
    streetAddress: text('street_address').notNull(),
    postalCode: varchar('postal_code', { length: 10 }),
    notes: varchar('notes', { length: 255 }),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('user_addresses_user_default_created_idx').on(
      table.userId,
      table.isDefault.desc(),
      table.createdAt.desc(),
      table.id.desc(),
    ),
    uniqueIndex('user_addresses_single_default_uidx')
      .on(table.userId)
      .where(sql`${table.isDefault} = true`),
  ],
).enableRLS();

export type UserAddressRow = typeof userAddresses.$inferSelect;
export type NewUserAddress = typeof userAddresses.$inferInsert;
