import { and, asc, desc, eq, ilike, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { type ClientRow, clients } from '@/db/schema/clients.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
} from '@/lib/shared/db-helpers.ts';
import { escapeLikePattern } from '@/lib/api/search.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminClientsFilter,
  ClientsRepository,
  CreateClientRecord,
  UpdateClientRecord,
} from '@/types/clients.types.ts';

export function createClientsRepository(db: Database): ClientsRepository {
  function buildAdminFilterConditions(params: AdminClientsFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(clients, params.status),
      ...buildDateRangeConditions(clients.createdAt, params),
    ];
    if (params.query !== undefined) {
      conditions.push(ilike(clients.name, `%${escapeLikePattern(params.query)}%`));
    }
    return conditions;
  }

  return {
    async listPublic(limit: number): Promise<readonly ClientRow[]> {
      return db
        .select()
        .from(clients)
        .where(and(...activeRecordConditions(clients)))
        .orderBy(asc(clients.sortOrder), desc(clients.createdAt), desc(clients.id))
        .limit(limit);
    },

    async listAdminCursor({
      limit,
      cursor,
      query,
      status,
      createdFrom,
      createdTo,
    }): Promise<readonly ClientRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(clients.createdAt, clients.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(clients)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(clients.createdAt), desc(clients.id))
        .limit(limit);
    },

    async listAdminOffset({ limit, offset, query, status, createdFrom, createdTo }) {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(clients)
          .where(whereClause)
          .orderBy(desc(clients.createdAt), desc(clients.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(clients)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<ClientRow | null> {
      const [row] = await db.select().from(clients).where(eq(clients.id, id)).limit(1);
      return row ?? null;
    },

    async create(input: CreateClientRecord): Promise<ClientRow> {
      return withMediaMutation(db, 'clients', input.id, async (tx) => {
        const [created] = await tx
          .insert(clients)
          .values({
            id: input.id,
            name: input.name,
            bannerImageUrl: input.bannerImageUrl,
            websiteUrl: input.websiteUrl,
            sortOrder: input.sortOrder,
            isActive: input.isActive,
            deletedAt: input.deletedAt ?? null,
            createdBy: input.createdBy ?? null,
            updatedBy: input.updatedBy ?? input.createdBy ?? null,
          })
          .returning();

        if (created === undefined) {
          throw new Error('Failed to insert client');
        }
        return created;
      });
    },

    async updateById(id: string, patch: UpdateClientRecord): Promise<ClientRow | null> {
      return withMediaMutation(db, 'clients', id, async (tx) => {
        const [updated] = await tx
          .update(clients)
          .set({
            ...patch,
            updatedAt: new Date(),
          })
          .where(eq(clients.id, id))
          .returning();

        return updated ?? null;
      });
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'clients', id, async (tx) => {
        const [row] = await tx
          .update(clients)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(clients.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },
  };
}
