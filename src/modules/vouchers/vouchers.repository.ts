import { and, desc, eq, gt, gte, ilike, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { type VoucherRow, voucherRedemptions, vouchers } from '@/db/schema/vouchers.ts';
import {
  activeRecordConditions,
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { escapeLikePattern } from '@/lib/api/search.ts';
import type {
  AdminVouchersFilter,
  CreateVoucherRecord,
  UpdateVoucherRecord,
  VouchersRepository,
} from '@/types/vouchers.types.ts';

export function createVouchersRepository(db: Database): VouchersRepository {
  function buildAdminFilterConditions(params: AdminVouchersFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(vouchers, params.status),
      ...buildDateRangeConditions(vouchers.createdAt, params),
    ];

    if (params.freeShipping !== undefined) {
      conditions.push(eq(vouchers.freeShipping, params.freeShipping));
    }

    if (params.productId !== undefined) {
      conditions.push(sql`${vouchers.applicableProductIds} @> array[${params.productId}]::uuid[]`);
    }

    if (params.applicableToProductId !== undefined) {
      conditions.push(
        sql`(cardinality(${vouchers.applicableProductIds}) = 0 or ${vouchers.applicableProductIds} @> array[${params.applicableToProductId}]::uuid[])`,
      );
    }

    if (params.excludeExhausted === true) {
      conditions.push(
        sql`(${vouchers.maxTotalUses} is null or ${vouchers.usedCount} < ${vouchers.maxTotalUses})`,
      );
    }

    if (params.validity !== undefined) {
      const now = params.now ?? new Date();
      if (params.validity === 'upcoming') {
        conditions.push(gt(vouchers.validFrom, now));
      } else if (params.validity === 'expired') {
        conditions.push(lt(vouchers.validUntil, now));
      } else {
        const activeWindow = and(lte(vouchers.validFrom, now), gte(vouchers.validUntil, now));
        if (activeWindow !== undefined) conditions.push(activeWindow);
      }
    }

    if (params.query !== undefined) {
      const pattern = `%${escapeLikePattern(params.query)}%`;
      const searchCond = or(ilike(vouchers.code, pattern), ilike(vouchers.name, pattern));
      if (searchCond !== undefined) conditions.push(searchCond);
    }

    return conditions;
  }

  return {
    async listAdminCursor({
      limit,
      cursor,
      query,
      status,
      validity,
      freeShipping,
      productId,
      applicableToProductId,
      excludeExhausted,
      createdFrom,
      createdTo,
      now,
    }): Promise<readonly VoucherRow[]> {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(validity !== undefined ? { validity } : {}),
        ...(freeShipping !== undefined ? { freeShipping } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(applicableToProductId !== undefined ? { applicableToProductId } : {}),
        ...(excludeExhausted !== undefined ? { excludeExhausted } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(now !== undefined ? { now } : {}),
      });
      const cursorCond = buildDescCursorCondition(vouchers.createdAt, vouchers.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      return db
        .select()
        .from(vouchers)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(vouchers.createdAt), desc(vouchers.id))
        .limit(limit);
    },

    async listAdminOffset({
      limit,
      offset,
      query,
      status,
      validity,
      freeShipping,
      productId,
      createdFrom,
      createdTo,
      now,
    }) {
      const conditions = buildAdminFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(validity !== undefined ? { validity } : {}),
        ...(freeShipping !== undefined ? { freeShipping } : {}),
        ...(productId !== undefined ? { productId } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(now !== undefined ? { now } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [items, countRows] = await Promise.all([
        db
          .select()
          .from(vouchers)
          .where(whereClause)
          .orderBy(desc(vouchers.createdAt), desc(vouchers.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(vouchers)
          .where(whereClause),
      ]);

      return { items, total: countRows[0]?.total ?? 0 };
    },

    async findById(id: string): Promise<VoucherRow | null> {
      const [row] = await db.select().from(vouchers).where(eq(vouchers.id, id)).limit(1);
      return row ?? null;
    },

    async findActiveByCode(code: string): Promise<VoucherRow | null> {
      const [row] = await db
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.code, code), ...activeRecordConditions(vouchers)))
        .limit(1);
      return row ?? null;
    },

    async countCustomerRedemptions(voucherId: string, userId: string): Promise<number> {
      const [row] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(voucherRedemptions)
        .where(
          and(eq(voucherRedemptions.voucherId, voucherId), eq(voucherRedemptions.userId, userId)),
        );
      return row?.total ?? 0;
    },

    async create(input: CreateVoucherRecord): Promise<VoucherRow> {
      try {
        const [created] = await db
          .insert(vouchers)
          .values({
            id: input.id,
            code: input.code,
            name: input.name,
            validFrom: input.validFrom,
            validUntil: input.validUntil,
            minPurchaseIdr: input.minPurchaseIdr,
            applicableProductIds: input.applicableProductIds,
            oneTimePerCustomer: input.oneTimePerCustomer,
            maxTotalUses: input.maxTotalUses,
            discountType: input.discountType,
            discountValue: input.discountValue,
            maxDiscountIdr: input.maxDiscountIdr,
            freeShipping: input.freeShipping,
            isActive: input.isActive,
            deletedAt: input.deletedAt ?? null,
            createdBy: input.createdBy ?? null,
            updatedBy: input.updatedBy ?? input.createdBy ?? null,
          })
          .returning();

        if (created === undefined) {
          throw new Error('Failed to insert voucher');
        }
        return created;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'A voucher with this code already exists',
            'VOUCHER_CODE_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateById(id: string, patch: UpdateVoucherRecord): Promise<VoucherRow | null> {
      try {
        const [updated] = await db
          .update(vouchers)
          .set({
            ...patch,
            updatedAt: new Date(),
          })
          .where(eq(vouchers.id, id))
          .returning();
        return updated ?? null;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'A voucher with this code already exists',
            'VOUCHER_CODE_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean> {
      const [row] = await db
        .update(vouchers)
        .set({
          isActive: false,
          deletedAt,
          ...(updatedBy !== undefined ? { updatedBy } : {}),
          updatedAt: new Date(),
        })
        .where(eq(vouchers.id, id))
        .returning({ id: vouchers.id });
      return row !== undefined;
    },
  };
}
