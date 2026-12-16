import { and, asc, desc, eq, ilike, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { type CampaignRow, campaigns } from '@/db/schema/campaigns.ts';
import { escapeLikePattern } from '@/lib/api/search.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
} from '@/lib/shared/db-helpers.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminCampaignsFilter,
  CampaignsRepository,
  CreateCampaignRecord,
  UpdateCampaignRecord,
} from '@/types/campaigns.types.ts';

export function createCampaignsRepository(db: Database): CampaignsRepository {
  function buildAdminFilterConditions(params: AdminCampaignsFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(campaigns, params.status),
      ...buildDateRangeConditions(campaigns.createdAt, params),
    ];
    if (params.query !== undefined) {
      conditions.push(ilike(campaigns.name, `%${escapeLikePattern(params.query)}%`));
    }
    return conditions;
  }

  return {
    async listPublic(limit: number): Promise<readonly CampaignRow[]> {
      return db
        .select()
        .from(campaigns)
        .where(and(...activeRecordConditions(campaigns)))
        .orderBy(asc(campaigns.sortOrder), desc(campaigns.createdAt), desc(campaigns.id))
        .limit(limit);
    },

    async findActiveById(id: string): Promise<CampaignRow | null> {
      const [row] = await db
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.id, id), ...activeRecordConditions(campaigns)))
        .limit(1);
      return row ?? null;
    },

    async listAdminCursor({
      limit,
      cursor,
      query,
      status,
      createdFrom,
      createdTo,
    }): Promise<readonly CampaignRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(campaigns.createdAt, campaigns.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(campaigns)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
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
          .from(campaigns)
          .where(whereClause)
          .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(campaigns)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<CampaignRow | null> {
      const [row] = await db.select().from(campaigns).where(eq(campaigns.id, id)).limit(1);
      return row ?? null;
    },

    async create(input: CreateCampaignRecord): Promise<CampaignRow> {
      return withMediaMutation(db, 'campaigns', input.id, async (tx) => {
        const [created] = await tx
          .insert(campaigns)
          .values({
            id: input.id,
            name: input.name,
            imageUrl: input.imageUrl,
            sortOrder: input.sortOrder,
            isActive: input.isActive,
            deletedAt: input.deletedAt ?? null,
            createdBy: input.createdBy ?? null,
            updatedBy: input.updatedBy ?? input.createdBy ?? null,
          })
          .returning();

        if (created === undefined) {
          throw new Error('Failed to insert campaign');
        }
        return created;
      });
    },

    async updateById(id: string, patch: UpdateCampaignRecord): Promise<CampaignRow | null> {
      return withMediaMutation(db, 'campaigns', id, async (tx) => {
        const [updated] = await tx
          .update(campaigns)
          .set({
            ...patch,
            updatedAt: new Date(),
          })
          .where(eq(campaigns.id, id))
          .returning();

        return updated ?? null;
      });
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'campaigns', id, async (tx) => {
        const [row] = await tx
          .update(campaigns)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(campaigns.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },
  };
}
