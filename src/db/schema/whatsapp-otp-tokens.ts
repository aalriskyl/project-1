import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

/**
 * Single-use WhatsApp OTP challenges (`public.whatsapp_otp_tokens`).
 * Stores SHA-256 hex digests bound to `(id, phone, code)`; plaintext OTPs are never persisted.
 * Partial unique index guarantees at most one active (unused) OTP challenge per phone.
 * RLS is enabled per Supabase security rules.
 */
export const whatsappOtpTokens = pgTable(
  'whatsapp_otp_tokens',
  {
    id: uuid('id').primaryKey(),
    phone: varchar('phone', { length: 24 }).notNull(),
    codeHash: varchar('code_hash', { length: 64 }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: timestamp('expires_at', {
      withTimezone: true,
      precision: 3,
      mode: 'date',
    }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true, precision: 3, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('whatsapp_otp_tokens_phone_created_idx').on(table.phone, table.createdAt),
    index('whatsapp_otp_tokens_expires_idx').on(table.expiresAt),
    uniqueIndex('whatsapp_otp_tokens_active_phone_uidx')
      .on(table.phone)
      .where(sql`${table.usedAt} is null`),
  ],
).enableRLS();

export type WhatsappOtpTokenRow = typeof whatsappOtpTokens.$inferSelect;
export type NewWhatsappOtpTokenRow = typeof whatsappOtpTokens.$inferInsert;
