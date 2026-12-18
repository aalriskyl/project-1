import { and, asc, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { type PortfolioRow, portfolios } from '@/db/schema/portfolios.ts';
import { escapeLikePattern } from '@/lib/api/search.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
} from '@/lib/shared/db-helpers.ts';
import { withMediaMutation } from '@/modules/media/media-attachments.repository.ts';
import type {
  AdminPortfoliosFilter,
  CreatePortfolioRecord,
  PortfoliosRepository,
  UpdatePortfolioRecord,
} from '@/types/portfolios.types.ts';

export function createPortfoliosRepository(db: Database): PortfoliosRepository {
  function buildSearchCondition(query: string): SQL | undefined {
    const pattern = `%${escapeLikePattern(query)}%`;
    return or(ilike(portfolios.title, pattern), ilike(portfolios.location, pattern));
  }

  function buildAdminFilterConditions(params: AdminPortfoliosFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(portfolios, params.status),
      ...buildDateRangeConditions(portfolios.createdAt, params),
    ];
    if (params.query !== undefined) {
      const searchCond = buildSearchCondition(params.query);
      if (searchCond !== undefined) {
        conditions.push(searchCond);
      }
    }
    return conditions;
  }

  return {
    async listPublic({ limit, query }): Promise<readonly PortfolioRow[]> {
      const conditions: SQL[] = [...activeRecordConditions(portfolios)];
      if (query !== undefined) {
        const searchCond = buildSearchCondition(query);
        if (searchCond !== undefined) {
          conditions.push(searchCond);
        }
      }

      return db
        .select()
        .from(portfolios)
        .where(and(...conditions))
        .orderBy(
          asc(portfolios.sortOrder),
          sql`${portfolios.projectDate} DESC NULLS LAST`,
          desc(portfolios.createdAt),
          desc(portfolios.id),
        )
        .limit(limit);
    },

    async findActiveById(id: string): Promise<PortfolioRow | null> {
      const [row] = await db
        .select()
        .from(portfolios)
        .where(and(eq(portfolios.id, id), ...activeRecordConditions(portfolios)))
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
    }): Promise<readonly PortfolioRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(portfolios.createdAt, portfolios.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(portfolios)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(portfolios.createdAt), desc(portfolios.id))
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
          .from(portfolios)
          .where(whereClause)
          .orderBy(desc(portfolios.createdAt), desc(portfolios.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(portfolios)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<PortfolioRow | null> {
      const [row] = await db.select().from(portfolios).where(eq(portfolios.id, id)).limit(1);
      return row ?? null;
    },

    async create(input: CreatePortfolioRecord): Promise<PortfolioRow> {
      return withMediaMutation(db, 'portfolios', input.id, async (tx) => {
        const [created] = await tx
          .insert(portfolios)
          .values({
            id: input.id,
            title: input.title,
            description: input.description,
            images: [...input.images],
            sortOrder: input.sortOrder,
            projectDate: input.projectDate,
            location: input.location,
            isActive: input.isActive,
            deletedAt: input.deletedAt ?? null,
            createdBy: input.createdBy ?? null,
            updatedBy: input.updatedBy ?? input.createdBy ?? null,
          })
          .returning();

        if (created === undefined) {
          throw new Error('Failed to insert portfolio');
        }
        return created;
      });
    },

    async updateById(id: string, patch: UpdatePortfolioRecord): Promise<PortfolioRow | null> {
      return withMediaMutation(db, 'portfolios', id, async (tx) => {
        const { images, ...rest } = patch;
        const [updated] = await tx
          .update(portfolios)
          .set({
            ...rest,
            ...(images !== undefined ? { images: [...images] } : {}),
            updatedAt: new Date(),
          })
          .where(eq(portfolios.id, id))
          .returning();

        return updated ?? null;
      });
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const deleted = await withMediaMutation(db, 'portfolios', id, async (tx) => {
        const [row] = await tx
          .update(portfolios)
          .set({
            isActive: false,
            deletedAt,
            ...(updatedBy !== undefined ? { updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(portfolios.id, id))
          .returning();
        return row ?? null;
      });
      return deleted !== null;
    },
  };
}
