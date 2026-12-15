import { and, desc, eq, ilike, or, type SQL, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { auditLogs } from '@/db/schema/audit-logs.ts';
import { users } from '@/db/schema/users.ts';
import { buildDateRangeConditions, buildDescCursorCondition } from '@/lib/shared/db-helpers.ts';
import type { AuditLogRow, AuditLogsFilter, AuditLogsRepository } from '@/types/audit.types.ts';

function buildFilterConditions(filter: AuditLogsFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.resource !== undefined) {
    conditions.push(eq(auditLogs.resource, filter.resource));
  }
  if (filter.resourceId !== undefined) {
    conditions.push(eq(auditLogs.resourceId, filter.resourceId));
  }
  if (filter.action !== undefined) {
    conditions.push(eq(auditLogs.action, filter.action));
  }
  if (filter.actorId !== undefined) {
    conditions.push(eq(auditLogs.actorId, filter.actorId));
  }
  conditions.push(...buildDateRangeConditions(auditLogs.createdAt, filter));
  if (filter.query !== undefined) {
    const pattern = `%${filter.query.replace(/[%_\\]/g, '\\$&')}%`;
    const searchCond = or(
      ilike(auditLogs.resourceLabel, pattern),
      ilike(auditLogs.actorEmail, pattern),
      ilike(auditLogs.actorName, pattern),
      ilike(auditLogs.requestId, pattern),
    );
    if (searchCond !== undefined) {
      conditions.push(searchCond);
    }
  }
  return conditions;
}

export function createAuditLogsRepository(db: Database): AuditLogsRepository {
  return {
    async insert(entry): Promise<AuditLogRow> {
      const [created] = await db.insert(auditLogs).values(entry).returning();
      if (created === undefined) {
        throw new Error('Failed to insert audit log entry');
      }
      return created;
    },

    async findById(id: string): Promise<AuditLogRow | null> {
      const [row] = await db.select().from(auditLogs).where(eq(auditLogs.id, id)).limit(1);
      return row ?? null;
    },

    async listCursor({ limit, cursor, ...filter }): Promise<readonly AuditLogRow[]> {
      const conditions = buildFilterConditions(filter);
      const cursorCond = buildDescCursorCondition(auditLogs.createdAt, auditLogs.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(auditLogs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(limit);
    },

    async listOffset({ limit, offset, ...filter }) {
      const conditions = buildFilterConditions(filter);
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(auditLogs)
          .where(whereClause)
          .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(auditLogs)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findActorDisplayName(actorId: string): Promise<string | null> {
      const [row] = await db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, actorId))
        .limit(1);
      return row?.displayName ?? null;
    },
  };
}
