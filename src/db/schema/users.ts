import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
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
 * Users table (`public.users`).
 * - Supports Argon2id email/password accounts, Google OAuth (`google_sub`), and verified WhatsApp OTP phone accounts (`phone_verified_at`).
 * - `email` is nullable for phone-only accounts and unique when present.
 * - `phone` is unique among verified phone accounts (`phone_verified_at IS NOT NULL`).
 * - Soft-delete sets `is_active = false` and `deleted_at = now()` while preserving audit & review FKs.
 * - `token_version` increments on deactivation, role/email change, and password reset/change to invalidate live JWTs.
 * - RLS is enabled per Supabase security rules.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    email: varchar('email', { length: 255 }),
    passwordHash: text('password_hash'),
    googleSub: varchar('google_sub', { length: 128 }),
    phone: varchar('phone', { length: 24 }),
    address: text('address'),
    displayName: varchar('display_name', { length: 120 }).notNull(),
    role: varchar('role', { length: 32 }).notNull().default('user'),
    tokenVersion: integer('token_version').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    emailVerifiedAt: timestamp('email_verified_at', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }),
    phoneVerifiedAt: timestamp('phone_verified_at', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp('deleted_at', { withTimezone: true, precision: 3, mode: 'date' }),
    createdBy: uuid('created_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    index('users_created_at_id_idx').on(table.createdAt, table.id),
    index('users_search_trgm_gin_idx').using(
      'gin',
      sql`(${table.displayName} || ' ' || coalesce(${table.email}, '') || ' ' || coalesce(${table.phone}, '') || ' ' || coalesce(${table.address}, '')) extensions.gin_trgm_ops`,
    ),
    uniqueIndex('users_email_uidx')
      .on(table.email)
      .where(sql`${table.email} is not null`),
    uniqueIndex('users_phone_verified_uidx')
      .on(table.phone)
      .where(sql`${table.phone} is not null and ${table.phoneVerifiedAt} is not null`),
    uniqueIndex('users_google_sub_uidx')
      .on(table.googleSub)
      .where(sql`${table.googleSub} is not null`),
    check('users_role_chk', sql`${table.role} in ('user', 'admin')`),
    check(
      'users_credential_present_chk',
      sql`${table.passwordHash} is not null or ${table.googleSub} is not null or ${table.phoneVerifiedAt} is not null`,
    ),
  ],
).enableRLS();

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
