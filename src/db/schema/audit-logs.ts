import { index, jsonb, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { users } from '@/db/schema/users.ts';
import type { AuditChangesMap } from '@/lib/shared/audit-diff.ts';

/**
 * Append-only admin CRUD activity log (`public.audit_logs`).
 * - Captures actor snapshot (`actor_id`, `actor_email`, `actor_name`), action, resource,
 *   field-level diffs (`changes`), bulk/extra context (`metadata`), `request_id`, and `ip_address`.
 * - RLS is enabled per Supabase security rules.
 */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorEmail: varchar('actor_email', { length: 255 }),
    actorName: varchar('actor_name', { length: 120 }),
    action: varchar('action', { length: 48 }).notNull(),
    resource: varchar('resource', { length: 48 }).notNull(),
    resourceId: uuid('resource_id'),
    resourceLabel: varchar('resource_label', { length: 255 }),
    changes: jsonb('changes').$type<AuditChangesMap | null>(),
    metadata: jsonb('metadata').$type<Record<string, unknown> | null>(),
    requestId: varchar('request_id', { length: 128 }),
    ipAddress: varchar('ip_address', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3, mode: 'date' })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('audit_logs_created_at_id_idx').on(table.createdAt.desc(), table.id.desc()),
    index('audit_logs_resource_id_created_idx').on(
      table.resource,
      table.resourceId,
      table.createdAt.desc(),
    ),
    index('audit_logs_actor_created_idx').on(table.actorId, table.createdAt.desc()),
    index('audit_logs_action_created_idx').on(table.action, table.createdAt.desc()),
  ],
).enableRLS();

export type AuditLogRow = typeof auditLogs.$inferSelect;
export type NewAuditLogRow = typeof auditLogs.$inferInsert;
