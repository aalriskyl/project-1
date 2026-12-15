import { and, desc, eq, gt, ilike, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { orderItems, orders } from '@/db/schema/commerce.ts';
import { products } from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';
import { warranties } from '@/db/schema/warranties.ts';
import { isUniqueViolation } from '@/lib/shared/db-helpers.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import type {
  ListWarrantiesFilter,
  NewWarranty,
  UpdateWarrantyFields,
  WarrantiesRepository,
  WarrantyRecord,
} from '@/types/warranties.types.ts';

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

export function createWarrantiesRepository(db: Database): WarrantiesRepository {
  const selection = {
    warranty: warranties,
    product: {
      id: products.id,
      name: products.name,
      slug: products.slug,
      sku: products.sku,
      primaryImageUrl: products.primaryImageUrl,
    },
    orderNumber: orders.orderNumber,
  };

  async function findById(id: string): Promise<WarrantyRecord | null> {
    const [row] = await db
      .select(selection)
      .from(warranties)
      .innerJoin(products, eq(warranties.productId, products.id))
      .leftJoin(orders, eq(warranties.orderId, orders.id))
      .where(eq(warranties.id, id))
      .limit(1);
    if (row === undefined) return null;
    return {
      warranty: row.warranty,
      product: row.product,
      orderNumber: row.orderNumber ?? null,
    };
  }

  function buildFilterConditions(filter: Omit<ListWarrantiesFilter, 'limit' | 'offset'>) {
    const conditions = [];
    if (filter.userId !== undefined) {
      conditions.push(eq(warranties.userId, filter.userId));
    }
    if (filter.productId !== undefined) {
      conditions.push(eq(warranties.productId, filter.productId));
    }
    if (filter.orderId !== undefined) {
      conditions.push(eq(warranties.orderId, filter.orderId));
    }
    if (filter.status === 'active') {
      conditions.push(and(eq(warranties.status, 'active'), gt(warranties.expiresAt, filter.now)));
    } else if (filter.status === 'expired') {
      conditions.push(
        or(
          eq(warranties.status, 'expired'),
          and(eq(warranties.status, 'active'), lte(warranties.expiresAt, filter.now)),
        ),
      );
    } else if (filter.status === 'voided') {
      conditions.push(eq(warranties.status, 'voided'));
    }
    if (filter.q !== undefined && filter.q.length > 0) {
      const pattern = `%${escapeLike(filter.q)}%`;
      conditions.push(
        or(ilike(warranties.warrantyCode, pattern), ilike(warranties.serialNumber, pattern)),
      );
    }
    if (filter.cursor !== undefined) {
      conditions.push(
        or(
          lt(warranties.createdAt, filter.cursor.createdAt),
          and(
            eq(warranties.createdAt, filter.cursor.createdAt),
            lt(warranties.id, filter.cursor.id),
          ),
        ),
      );
    }
    return conditions.length > 0 ? and(...conditions) : undefined;
  }

  return {
    findById,

    async list(filter: ListWarrantiesFilter): Promise<readonly WarrantyRecord[]> {
      const where = buildFilterConditions(filter);
      const rows = await db
        .select(selection)
        .from(warranties)
        .innerJoin(products, eq(warranties.productId, products.id))
        .leftJoin(orders, eq(warranties.orderId, orders.id))
        .where(where)
        .orderBy(desc(warranties.createdAt), desc(warranties.id))
        .limit(filter.limit + 1);

      return rows.map((row) => ({
        warranty: row.warranty,
        product: row.product,
        orderNumber: row.orderNumber ?? null,
      }));
    },

    async listOffset(
      filter: Omit<ListWarrantiesFilter, 'cursor'> & { readonly offset: number },
    ): Promise<{ readonly items: readonly WarrantyRecord[]; readonly total: number }> {
      const where = buildFilterConditions(filter);
      const [rows, countRows] = await Promise.all([
        db
          .select(selection)
          .from(warranties)
          .innerJoin(products, eq(warranties.productId, products.id))
          .leftJoin(orders, eq(warranties.orderId, orders.id))
          .where(where)
          .orderBy(desc(warranties.createdAt), desc(warranties.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(warranties)
          .innerJoin(products, eq(warranties.productId, products.id))
          .where(where),
      ]);
      return {
        items: rows.map((row) => ({
          warranty: row.warranty,
          product: row.product,
          orderNumber: row.orderNumber ?? null,
        })),
        total: countRows[0]?.total ?? 0,
      };
    },

    async create(record: NewWarranty): Promise<WarrantyRecord> {
      try {
        await db.insert(warranties).values(record);
      } catch (err: unknown) {
        if (isUniqueViolation(err)) {
          throw new ConflictError('Warranty code already exists', 'WARRANTY_CODE_ALREADY_EXISTS');
        }
        throw err;
      }
      const created = await findById(record.id);
      if (created === null) {
        throw new Error('Warranty insert did not return the created row');
      }
      return created;
    },

    async update(id: string, patch: UpdateWarrantyFields): Promise<WarrantyRecord | null> {
      const [updated] = await db
        .update(warranties)
        .set({
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.serialNumber !== undefined ? { serialNumber: patch.serialNumber } : {}),
          ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
          ...(patch.coverageNotes !== undefined ? { coverageNotes: patch.coverageNotes } : {}),
          ...(patch.certificateUrl !== undefined ? { certificateUrl: patch.certificateUrl } : {}),
          ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
          updatedAt: new Date(),
        })
        .where(eq(warranties.id, id))
        .returning({ id: warranties.id });
      if (updated === undefined) return null;
      return findById(updated.id);
    },

    async userExists(userId: string): Promise<boolean> {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, userId), eq(users.isActive, true), isNull(users.deletedAt)))
        .limit(1);
      return row !== undefined;
    },

    async productExists(productId: string): Promise<boolean> {
      const [row] = await db
        .select({ id: products.id })
        .from(products)
        .where(
          and(eq(products.id, productId), eq(products.isActive, true), isNull(products.deletedAt)),
        )
        .limit(1);
      return row !== undefined;
    },

    async orderExists(orderId: string, userId?: string, productId?: string): Promise<boolean> {
      const orderConditions = [
        eq(orders.id, orderId),
        notInArray(orders.status, ['cancelled', 'expired']),
        ...(userId !== undefined ? [eq(orders.userId, userId)] : []),
      ];
      if (productId !== undefined) {
        const [row] = await db
          .select({ id: orders.id })
          .from(orders)
          .innerJoin(orderItems, eq(orderItems.orderId, orders.id))
          .where(and(...orderConditions, eq(orderItems.productId, productId)))
          .limit(1);
        return row !== undefined;
      }
      const [row] = await db
        .select({ id: orders.id })
        .from(orders)
        .where(and(...orderConditions))
        .limit(1);
      return row !== undefined;
    },
  };
}
