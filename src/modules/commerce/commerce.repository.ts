import { and, asc, desc, eq, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import {
  cartItems,
  orderItems,
  orders,
  paymentTransactions,
  shippingZones,
} from '@/db/schema/commerce.ts';
import { products } from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';
import { buildFuzzySearchCondition } from '@/lib/api/search.ts';
import { generateId } from '@/lib/auth/id.ts';
import { buildDateRangeConditions, buildDescCursorCondition } from '@/lib/shared/db-helpers.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import type {
  AdminOrderCustomer,
  AdminOrdersFilter,
  AdminOrderWithItems,
  CartLine,
  CommerceRepository,
  OrderWithItems,
} from '@/types/commerce.types.ts';
import type {
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
  OrderRow,
} from '@/db/schema/commerce.ts';

export function createCommerceRepository(db: Database): CommerceRepository {
  function buildAdminOrderFilterConditions(
    params: AdminOrdersFilter,
    orderSearchTarget: SQL,
  ): SQL[] {
    const conditions: SQL[] = buildDateRangeConditions(orders.createdAt, {
      ...(params.createdFrom !== undefined ? { createdFrom: params.createdFrom } : {}),
      ...(params.createdTo !== undefined ? { createdTo: params.createdTo } : {}),
    });
    if (params.statuses !== undefined && params.statuses.length > 0) {
      conditions.push(inArray(orders.status, [...params.statuses]));
    }
    if (params.checkoutMode !== undefined) {
      conditions.push(eq(orders.checkoutMode, params.checkoutMode));
    }
    if (params.userId !== undefined) {
      conditions.push(eq(orders.userId, params.userId));
    }
    if (params.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({ targetSql: orderSearchTarget, query: params.query }),
      );
    }
    return conditions;
  }

  const cartSelection = {
    productId: cartItems.productId,
    slug: products.slug,
    name: products.name,
    sku: products.sku,
    priceIdr: products.priceIdr,
    stock: products.stock,
    requiresQuote: products.requiresQuote,
    weightKg: products.weightKg,
    quantity: cartItems.quantity,
  };

  async function getCart(userId: string): Promise<readonly CartLine[]> {
    return db
      .select(cartSelection)
      .from(cartItems)
      .innerJoin(products, eq(cartItems.productId, products.id))
      .where(eq(cartItems.userId, userId))
      .orderBy(asc(cartItems.createdAt), asc(cartItems.id));
  }

  return {
    getCart,

    async upsertCartItem(userId, productId, quantity) {
      await db
        .insert(cartItems)
        .values({ id: generateId(), userId, productId, quantity })
        .onConflictDoUpdate({
          target: [cartItems.userId, cartItems.productId],
          set: { quantity, updatedAt: new Date() },
        });
      const line = (await getCart(userId)).find((item) => item.productId === productId);
      if (line === undefined) throw new Error('Cart upsert did not return the expected line');
      return line;
    },

    async deleteCartItem(userId, productId) {
      const deleted = await db
        .delete(cartItems)
        .where(and(eq(cartItems.userId, userId), eq(cartItems.productId, productId)))
        .returning({ id: cartItems.id });
      return deleted.length > 0;
    },

    async clearCart(userId) {
      await db.delete(cartItems).where(eq(cartItems.userId, userId));
    },

    async findActiveShippingZone(provinceCode) {
      const [row] = await db
        .select()
        .from(shippingZones)
        .where(and(eq(shippingZones.provinceCode, provinceCode), eq(shippingZones.isActive, true)))
        .limit(1);
      return row ?? null;
    },

    async findProductForCheckout(productId) {
      const [row] = await db
        .select({
          id: products.id,
          name: products.name,
          slug: products.slug,
          sku: products.sku,
          priceIdr: products.priceIdr,
          stock: products.stock,
          requiresQuote: products.requiresQuote,
          weightKg: products.weightKg,
          isActive: products.isActive,
          deletedAt: products.deletedAt,
        })
        .from(products)
        .where(
          and(eq(products.id, productId), eq(products.isActive, true), isNull(products.deletedAt)),
        )
        .limit(1);
      return row ?? null;
    },

    async findOrderById(orderId) {
      const [row] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
      return row ?? null;
    },

    async createOrder(order: NewOrder, items: readonly NewOrderItem[]): Promise<OrderRow> {
      if (items.length === 0) throw new ConflictError('Order must contain at least one item');
      const [created] = await db.insert(orders).values(order).returning();
      if (created === undefined) throw new Error('Failed to insert order');
      await db.insert(orderItems).values([...items]);
      return created;
    },

    async createOrderWithStockReservation(
      order: NewOrder,
      items: readonly NewOrderItem[],
    ): Promise<OrderRow> {
      if (items.length === 0) throw new ConflictError('Order must contain at least one item');

      const productIds = [...new Set(items.map((item) => item.productId))].sort();
      const requested = new Map<string, number>();
      for (const item of items) {
        requested.set(item.productId, (requested.get(item.productId) ?? 0) + item.quantity);
      }

      return db.transaction(async (tx) => {
        // Lock in ID order so concurrent checkouts cannot deadlock.
        const locked = await tx
          .select({
            id: products.id,
            stock: products.stock,
            isActive: products.isActive,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(inArray(products.id, productIds))
          .orderBy(asc(products.id))
          .for('update');

        if (locked.length !== productIds.length) {
          throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
        }
        for (const product of locked) {
          if (!product.isActive || product.deletedAt !== null) {
            throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
          }
          const quantity = requested.get(product.id) ?? 0;
          if (quantity <= 0 || product.stock < quantity) {
            throw new ConflictError(
              'Insufficient stock for one or more products',
              'INSUFFICIENT_STOCK',
            );
          }
        }

        for (const product of locked) {
          const quantity = requested.get(product.id) ?? 0;
          await tx
            .update(products)
            .set({ stock: sql`${products.stock} - ${quantity}`, updatedAt: new Date() })
            .where(eq(products.id, product.id));
        }

        const [created] = await tx.insert(orders).values(order).returning();
        if (created === undefined) throw new Error('Failed to insert order');
        await tx.insert(orderItems).values([...items]);
        return created;
      });
    },

    async insertPaymentTransaction(record: NewPaymentTransaction) {
      const [created] = await db.insert(paymentTransactions).values(record).returning();
      if (created === undefined) throw new Error('Failed to insert payment transaction');
      return created;
    },

    async findPaymentByExternalInvoiceId(externalInvoiceId) {
      const [row] = await db
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.externalInvoiceId, externalInvoiceId))
        .limit(1);
      return row ?? null;
    },

    async findPaymentByOrderId(orderId) {
      const [row] = await db
        .select()
        .from(paymentTransactions)
        .where(eq(paymentTransactions.orderId, orderId))
        .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
        .limit(1);
      return row ?? null;
    },

    async updatePaymentStatus(id, status, paidAt, rawPayload) {
      await db
        .update(paymentTransactions)
        .set({
          status,
          paidAt,
          rawWebhookPayload: rawPayload ?? null,
          updatedAt: new Date(),
        })
        .where(eq(paymentTransactions.id, id));
    },

    async findOrderItems(orderId) {
      return db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    },

    async updateOrderStatus(orderId, status, adminQuoteNotes) {
      const [updated] = await db
        .update(orders)
        .set({
          status,
          ...(adminQuoteNotes !== undefined ? { adminQuoteNotes } : {}),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderId))
        .returning();
      return updated ?? null;
    },

    async updateOrderTotals(orderId, totals) {
      const [updated] = await db
        .update(orders)
        .set({ ...totals, updatedAt: new Date() })
        .where(eq(orders.id, orderId))
        .returning();
      return updated ?? null;
    },

    async reserveStockForOrder(orderId, items) {
      if (items.length === 0) throw new ConflictError('Order must contain at least one item');
      const productIds = [...new Set(items.map((item) => item.productId))].sort();
      const requested = new Map<string, number>();
      for (const item of items) {
        requested.set(item.productId, (requested.get(item.productId) ?? 0) + item.quantity);
      }

      return db.transaction(async (tx) => {
        const locked = await tx
          .select({
            id: products.id,
            stock: products.stock,
            isActive: products.isActive,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(inArray(products.id, productIds))
          .orderBy(asc(products.id))
          .for('update');
        if (locked.length !== productIds.length) {
          throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
        }
        for (const product of locked) {
          if (!product.isActive || product.deletedAt !== null) {
            throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
          }
          const quantity = requested.get(product.id) ?? 0;
          if (quantity <= 0 || product.stock < quantity) {
            throw new ConflictError(
              'Insufficient stock for one or more products',
              'INSUFFICIENT_STOCK',
            );
          }
        }
        for (const product of locked) {
          await tx
            .update(products)
            .set({
              stock: sql`${products.stock} - ${requested.get(product.id) ?? 0}`,
              updatedAt: new Date(),
            })
            .where(eq(products.id, product.id));
        }
        const [updated] = await tx
          .update(orders)
          .set({ stockReserved: true, updatedAt: new Date() })
          .where(eq(orders.id, orderId))
          .returning();
        if (updated === undefined)
          throw new ConflictError('Order not found', 'INVALID_ORDER_STATE');
        return updated;
      });
    },

    async releaseStockForOrder(orderId) {
      await db.transaction(async (tx) => {
        const itemsForOrder = await tx
          .select({ productId: orderItems.productId, quantity: orderItems.quantity })
          .from(orderItems)
          .where(eq(orderItems.orderId, orderId));
        for (const item of itemsForOrder) {
          await tx
            .update(products)
            .set({ stock: sql`${products.stock} + ${item.quantity}`, updatedAt: new Date() })
            .where(eq(products.id, item.productId));
        }
        await tx
          .update(orders)
          .set({ stockReserved: false, updatedAt: new Date() })
          .where(eq(orders.id, orderId));
      });
    },

    async cancelOrder(orderId, releaseStock, adminQuoteNotes) {
      return db.transaction(async (tx) => {
        if (releaseStock) {
          const itemsForOrder = await tx
            .select({ productId: orderItems.productId, quantity: orderItems.quantity })
            .from(orderItems)
            .where(eq(orderItems.orderId, orderId));
          for (const item of itemsForOrder) {
            await tx
              .update(products)
              .set({ stock: sql`${products.stock} + ${item.quantity}`, updatedAt: new Date() })
              .where(eq(products.id, item.productId));
          }
        }
        await tx
          .update(paymentTransactions)
          .set({ status: 'expired', updatedAt: new Date() })
          .where(
            and(
              eq(paymentTransactions.orderId, orderId),
              eq(paymentTransactions.status, 'pending'),
            ),
          );
        const [updated] = await tx
          .update(orders)
          .set({
            status: 'cancelled',
            stockReserved: false,
            ...(adminQuoteNotes !== undefined ? { adminQuoteNotes } : {}),
            updatedAt: new Date(),
          })
          .where(eq(orders.id, orderId))
          .returning();
        return updated ?? null;
      });
    },

    async updateOrderFulfillment(orderId, patch) {
      const [updated] = await db
        .update(orders)
        .set({
          status: patch.status,
          ...(patch.shippingCourier !== undefined
            ? { shippingCourier: patch.shippingCourier }
            : {}),
          ...(patch.trackingNumber !== undefined ? { trackingNumber: patch.trackingNumber } : {}),
          ...(patch.shippedAt !== undefined ? { shippedAt: patch.shippedAt } : {}),
          ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
          ...(patch.adminQuoteNotes !== undefined
            ? { adminQuoteNotes: patch.adminQuoteNotes }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, orderId))
        .returning();
      return updated ?? null;
    },

    async findOrderForUser(userId, orderId): Promise<OrderWithItems | null> {
      const [order] = await db
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
        .limit(1);
      if (order === undefined) return null;
      const [items, latestPayments] = await Promise.all([
        db
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, order.id))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db
          .select()
          .from(paymentTransactions)
          .where(eq(paymentTransactions.orderId, order.id))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
          .limit(1),
      ]);
      return { order, items, payment: latestPayments[0] ?? null };
    },

    async listOrdersForUser(userId, filter) {
      const conditions = [eq(orders.userId, userId)];
      if (filter.statuses !== undefined && filter.statuses.length > 0) {
        conditions.push(inArray(orders.status, [...filter.statuses]));
      }
      if (filter.cursor !== undefined) {
        const cursorCond = or(
          lt(orders.createdAt, filter.cursor.createdAt),
          and(eq(orders.createdAt, filter.cursor.createdAt), lt(orders.id, filter.cursor.id)),
        );
        if (cursorCond !== undefined) {
          conditions.push(cursorCond);
        }
      }

      const orderRows = await db
        .select()
        .from(orders)
        .where(and(...conditions))
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(filter.limit + 1);

      if (orderRows.length === 0) return [];

      const orderIds = orderRows.map((row) => row.id);
      const [allItems, allPayments] = await Promise.all([
        db
          .select()
          .from(orderItems)
          .where(inArray(orderItems.orderId, orderIds))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db
          .select()
          .from(paymentTransactions)
          .where(inArray(paymentTransactions.orderId, orderIds))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id)),
      ]);

      const itemsByOrder = new Map<string, (typeof allItems)[number][]>();
      for (const item of allItems) {
        const list = itemsByOrder.get(item.orderId) ?? [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }

      const latestPaymentByOrder = new Map<string, (typeof allPayments)[number]>();
      for (const payment of allPayments) {
        if (!latestPaymentByOrder.has(payment.orderId)) {
          latestPaymentByOrder.set(payment.orderId, payment);
        }
      }

      return orderRows.map((order) => ({
        order,
        items: itemsByOrder.get(order.id) ?? [],
        payment: latestPaymentByOrder.get(order.id) ?? null,
      }));
    },

    async findAdminOrderById(orderId): Promise<AdminOrderWithItems | null> {
      const [row] = await db
        .select({
          order: orders,
          customerId: users.id,
          customerEmail: users.email,
          customerName: users.displayName,
          customerPhone: users.phone,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .where(eq(orders.id, orderId))
        .limit(1);
      if (row === undefined) return null;

      const [items, latestPayments] = await Promise.all([
        db
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, row.order.id))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db
          .select()
          .from(paymentTransactions)
          .where(eq(paymentTransactions.orderId, row.order.id))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
          .limit(1),
      ]);

      const customer: AdminOrderCustomer | null =
        row.customerId !== null && row.customerEmail !== null && row.customerName !== null
          ? {
              id: row.customerId,
              email: row.customerEmail,
              name: row.customerName,
              phone: row.customerPhone,
            }
          : null;

      return {
        order: row.order,
        items,
        payment: latestPayments[0] ?? null,
        customer,
      };
    },

    async listAdminOrdersCursor(params) {
      const orderSearchTarget = sql`(${orders.orderNumber} || ' ' || ${orders.shippingRecipient} || ' ' || ${orders.shippingPhone} || ' ' || coalesce(${orders.trackingNumber}, '') || ' ' || coalesce(${users.email}, '') || ' ' || coalesce(${users.displayName}, ''))`;
      const conditions = buildAdminOrderFilterConditions(params, orderSearchTarget);
      const cursorCond = buildDescCursorCondition(orders.createdAt, orders.id, params.cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      const rows = await db
        .select({
          order: orders,
          customerId: users.id,
          customerEmail: users.email,
          customerName: users.displayName,
          customerPhone: users.phone,
        })
        .from(orders)
        .leftJoin(users, eq(orders.userId, users.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(params.limit);

      if (rows.length === 0) return [];

      const orderIds = rows.map((row) => row.order.id);
      const [allItems, allPayments] = await Promise.all([
        db
          .select()
          .from(orderItems)
          .where(inArray(orderItems.orderId, orderIds))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db
          .select()
          .from(paymentTransactions)
          .where(inArray(paymentTransactions.orderId, orderIds))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id)),
      ]);

      const itemsByOrder = new Map<string, (typeof allItems)[number][]>();
      for (const item of allItems) {
        const list = itemsByOrder.get(item.orderId) ?? [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }
      const latestPaymentByOrder = new Map<string, (typeof allPayments)[number]>();
      for (const payment of allPayments) {
        if (!latestPaymentByOrder.has(payment.orderId)) {
          latestPaymentByOrder.set(payment.orderId, payment);
        }
      }

      return rows.map((row) => ({
        order: row.order,
        items: itemsByOrder.get(row.order.id) ?? [],
        payment: latestPaymentByOrder.get(row.order.id) ?? null,
        customer:
          row.customerId !== null && row.customerEmail !== null && row.customerName !== null
            ? {
                id: row.customerId,
                email: row.customerEmail,
                name: row.customerName,
                phone: row.customerPhone,
              }
            : null,
      }));
    },

    async listAdminOrdersOffset(params) {
      const orderSearchTarget = sql`(${orders.orderNumber} || ' ' || ${orders.shippingRecipient} || ' ' || ${orders.shippingPhone} || ' ' || coalesce(${orders.trackingNumber}, '') || ' ' || coalesce(${users.email}, '') || ' ' || coalesce(${users.displayName}, ''))`;
      const conditions = buildAdminOrderFilterConditions(params, orderSearchTarget);
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [rows, countRows] = await Promise.all([
        db
          .select({
            order: orders,
            customerId: users.id,
            customerEmail: users.email,
            customerName: users.displayName,
            customerPhone: users.phone,
          })
          .from(orders)
          .leftJoin(users, eq(orders.userId, users.id))
          .where(whereClause)
          .orderBy(desc(orders.createdAt), desc(orders.id))
          .limit(params.limit)
          .offset(params.offset),
        (params.query !== undefined
          ? db
              .select({ total: sql<number>`count(*)::int` })
              .from(orders)
              .leftJoin(users, eq(orders.userId, users.id))
          : db.select({ total: sql<number>`count(*)::int` }).from(orders)
        ).where(whereClause),
      ]);

      const total = countRows[0]?.total ?? 0;
      if (rows.length === 0) return { items: [], total };

      const orderIds = rows.map((row) => row.order.id);
      const [allItems, allPayments] = await Promise.all([
        db
          .select()
          .from(orderItems)
          .where(inArray(orderItems.orderId, orderIds))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id)),
        db
          .select()
          .from(paymentTransactions)
          .where(inArray(paymentTransactions.orderId, orderIds))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id)),
      ]);

      const itemsByOrder = new Map<string, (typeof allItems)[number][]>();
      for (const item of allItems) {
        const list = itemsByOrder.get(item.orderId) ?? [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }
      const latestPaymentByOrder = new Map<string, (typeof allPayments)[number]>();
      for (const payment of allPayments) {
        if (!latestPaymentByOrder.has(payment.orderId)) {
          latestPaymentByOrder.set(payment.orderId, payment);
        }
      }

      const items: AdminOrderWithItems[] = rows.map((row) => ({
        order: row.order,
        items: itemsByOrder.get(row.order.id) ?? [],
        payment: latestPaymentByOrder.get(row.order.id) ?? null,
        customer:
          row.customerId !== null && row.customerEmail !== null && row.customerName !== null
            ? {
                id: row.customerId,
                email: row.customerEmail,
                name: row.customerName,
                phone: row.customerPhone,
              }
            : null,
      }));

      return { items, total };
    },
  };
}
