import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { mailOutbox } from '@/db/schema/mail-outbox.ts';
import { inquiries } from '@/db/schema/inquiries.ts';
import {
  buildDateRangeConditions,
  buildDescCursorCondition,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import type { InquiriesRepository, InquiryListFilter } from '@/types/inquiries.types.ts';

export function createInquiriesRepository(db: Database): InquiriesRepository {
  function conditions(filter?: InquiryListFilter) {
    const clauses = buildDateRangeConditions(inquiries.createdAt, {
      ...(filter?.createdFrom !== undefined ? { createdFrom: filter.createdFrom } : {}),
      ...(filter?.createdTo !== undefined ? { createdTo: filter.createdTo } : {}),
    });
    if (filter?.status !== undefined) clauses.push(eq(inquiries.status, filter.status));
    if (filter?.location !== undefined) clauses.push(eq(inquiries.location, filter.location));
    if (filter?.salesName !== undefined) {
      const escaped = filter.salesName.replace(/[%_\\]/g, '\\$&');
      clauses.push(ilike(inquiries.salesName, `%${escaped}%`));
    }
    if (filter?.productId !== undefined) {
      const productFilter = or(
        eq(inquiries.productId, filter.productId),
        sql`${inquiries.items} @> ${JSON.stringify([{ productId: filter.productId }])}::jsonb`,
      );
      if (productFilter !== undefined) clauses.push(productFilter);
    }
    return clauses.length > 0 ? and(...clauses) : undefined;
  }

  return {
    async findByIdempotencyKey(key) {
      const [row] = await db
        .select()
        .from(inquiries)
        .where(eq(inquiries.idempotencyKey, key))
        .limit(1);
      return row ?? null;
    },

    async findById(id) {
      const [row] = await db.select().from(inquiries).where(eq(inquiries.id, id)).limit(1);
      return row ?? null;
    },

    async createWithDelivery(input, delivery) {
      try {
        return await db.transaction(async (tx) => {
          const [created] = await tx.insert(inquiries).values(input).returning();
          if (created === undefined) throw new Error('Failed to insert inquiry');
          if (delivery !== undefined) await tx.insert(mailOutbox).values(delivery);
          return created;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          const existing = await this.findByIdempotencyKey(input.idempotencyKey);
          if (existing !== null) return existing;
        }
        throw err;
      }
    },

    async listCursor({ limit, cursor, filter }) {
      const cursorCondition = buildDescCursorCondition(inquiries.createdAt, inquiries.id, cursor);
      const where = and(conditions(filter), cursorCondition);
      return db
        .select()
        .from(inquiries)
        .where(where)
        .orderBy(desc(inquiries.createdAt), desc(inquiries.id))
        .limit(limit);
    },

    async listOffset({ limit, offset, filter }) {
      const where = conditions(filter);
      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(inquiries)
          .where(where)
          .orderBy(desc(inquiries.createdAt), desc(inquiries.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(inquiries)
          .where(where),
      ]);
      return { items, total: countRows[0]?.total ?? 0 };
    },

    async updateById(id, patch, now) {
      const [updated] = await db
        .update(inquiries)
        .set({ ...patch, updatedAt: now })
        .where(eq(inquiries.id, id))
        .returning();
      return updated ?? null;
    },

    async bulkUpdateStatus(ids, status, now, updatedBy) {
      if (ids.length === 0) {
        return [];
      }
      return db.transaction(async (tx) => {
        const idList = [...ids];
        const existing = await tx
          .select({ id: inquiries.id })
          .from(inquiries)
          .where(inArray(inquiries.id, idList));
        if (existing.length !== idList.length) {
          throw new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND');
        }
        const updated = await tx
          .update(inquiries)
          .set({ status, ...(updatedBy !== undefined ? { updatedBy } : {}), updatedAt: now })
          .where(inArray(inquiries.id, idList))
          .returning({ id: inquiries.id });
        return updated.map((row) => row.id);
      });
    },

    async bulkDeleteByIds(ids) {
      if (ids.length === 0) {
        return [];
      }
      return db.transaction(async (tx) => {
        const idList = [...ids];
        const existing = await tx
          .select({ id: inquiries.id })
          .from(inquiries)
          .where(inArray(inquiries.id, idList));
        if (existing.length !== idList.length) {
          throw new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND');
        }
        const deleted = await tx
          .delete(inquiries)
          .where(inArray(inquiries.id, idList))
          .returning({ id: inquiries.id });
        return deleted.map((row) => row.id);
      });
    },
  };
}
