import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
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
import { voucherRedemptions, vouchers } from '@/db/schema/vouchers.ts';
import { buildFuzzySearchCondition } from '@/lib/api/search.ts';
import { generateId } from '@/lib/auth/id.ts';
import {
  buildDateRangeConditions,
  buildDescCursorCondition,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import { evaluateVoucherBenefit } from '@/modules/vouchers/vouchers.eligibility.ts';
import type {
  AdminOrderCustomer,
  AdminOrdersFilter,
  AdminOrderWithItems,
  ApplyPaymentWebhookParams,
  ApproveQuoteParams,
  CartLine,
  CommerceRepository,
  ListShippingZonesFilter,
  OrderWithItems,
  UpdateShippingZonePatch,
  VoucherRedemptionRequest,
} from '@/types/commerce.types.ts';
import type {
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
  NewShippingZone,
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
      .where(
        and(eq(cartItems.userId, userId), eq(products.isActive, true), isNull(products.deletedAt)),
      )
      .orderBy(asc(cartItems.createdAt), asc(cartItems.id));
  }

  async function findCartLine(userId: string, productId: string): Promise<CartLine | null> {
    const [line] = await db
      .select(cartSelection)
      .from(cartItems)
      .innerJoin(products, eq(cartItems.productId, products.id))
      .where(
        and(
          eq(cartItems.userId, userId),
          eq(cartItems.productId, productId),
          eq(products.isActive, true),
          isNull(products.deletedAt),
        ),
      )
      .limit(1);
    return line ?? null;
  }

  type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

  async function redeemVoucherInTx(
    tx: Tx,
    order: NewOrder,
    items: readonly NewOrderItem[],
    voucherReq: VoucherRedemptionRequest,
  ): Promise<{
    readonly voucherId: string;
    readonly discountIdr: number;
    readonly effectiveShippingIdr: number;
    readonly totalIdr: number;
    readonly freeShippingApplied: boolean;
  }> {
    const [voucher] = await tx
      .select()
      .from(vouchers)
      .where(
        and(
          eq(vouchers.code, voucherReq.code.trim().toUpperCase()),
          eq(vouchers.isActive, true),
          isNull(vouchers.deletedAt),
        ),
      )
      .limit(1)
      .for('update');

    if (voucher === undefined) {
      throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
    }

    const [usage] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(voucherRedemptions)
      .where(
        and(
          eq(voucherRedemptions.voucherId, voucher.id),
          eq(voucherRedemptions.userId, order.userId),
        ),
      );

    const baseShippingIdr = order.shippingIdr ?? 0;
    const benefit = evaluateVoucherBenefit({
      voucher,
      now: voucherReq.now,
      subtotalIdr: order.subtotalIdr,
      shippingIdr: baseShippingIdr,
      items: items.map((item) => ({ productId: item.productId, lineTotalIdr: item.lineTotalIdr })),
      previousCustomerUses: usage?.count ?? 0,
    });

    if (order.checkoutMode === 'quote' && benefit.freeShipping) {
      throw new ConflictError(
        'Free shipping vouchers cannot be applied to quote orders',
        'VOUCHER_INELIGIBLE',
      );
    }

    await tx
      .update(vouchers)
      .set({
        usedCount: sql`${vouchers.usedCount} + 1`,
        updatedAt: voucherReq.now,
      })
      .where(eq(vouchers.id, voucher.id));

    return {
      voucherId: voucher.id,
      discountIdr: benefit.discountIdr,
      effectiveShippingIdr: baseShippingIdr - benefit.shippingDiscountIdr,
      totalIdr: benefit.finalTotalIdr,
      freeShippingApplied: benefit.freeShipping,
    };
  }

  async function releaseVoucherRedemptionsInTx(tx: Tx, orderId: string, now: Date): Promise<void> {
    const removed = await tx
      .delete(voucherRedemptions)
      .where(eq(voucherRedemptions.orderId, orderId))
      .returning({ voucherId: voucherRedemptions.voucherId });

    for (const row of removed) {
      await tx
        .update(vouchers)
        .set({
          usedCount: sql`greatest(0, ${vouchers.usedCount} - 1)`,
          updatedAt: now,
        })
        .where(eq(vouchers.id, row.voucherId));
    }
  }

  const MAX_PAYMENT_RETRIES = 3;
  const MAX_ORDER_PAYMENT_WINDOW_MS = 48 * 60 * 60 * 1_000;
  const MAX_QUOTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1_000;

  function buildOverdueOrderCondition(now: Date, orphanOrderTtlMs: number): SQL | undefined {
    const nowIso = now.toISOString();
    const orphanCutoff = new Date(now.getTime() - orphanOrderTtlMs);
    const quoteExpiryCutoff = new Date(now.getTime() - MAX_QUOTE_LIFETIME_MS);
    return or(
      and(
        eq(orders.status, 'pending_payment'),
        // An invoice is being created right now, so the customer is about to be able to pay.
        or(isNull(orders.paymentAttemptExpiresAt), lte(orders.paymentAttemptExpiresAt, now)),
        // Never expire an order that still has an unexpired pending invoice (e.g. after retryPayment).
        sql`not exists (
          select 1 from ${paymentTransactions} pt
          where pt.order_id = ${orders.id}
            and pt.status = 'pending'
            and pt.expires_at > ${nowIso}::timestamptz
        )`,
        or(
          sql`exists (
            select 1 from ${paymentTransactions} pt
            where pt.order_id = ${orders.id}
              and pt.status = 'pending'
              and pt.expires_at <= ${nowIso}::timestamptz
          )`,
          lte(orders.updatedAt, orphanCutoff),
        ),
      ),
      // Expire abandoned quote requests so any attached voucher quota is released.
      and(eq(orders.status, 'awaiting_quote'), lte(orders.createdAt, quoteExpiryCutoff)),
    );
  }

  async function releaseOrderStockInTx(tx: Tx, orderId: string, now: Date): Promise<void> {
    const itemsForOrder = await tx
      .select({ productId: orderItems.productId, quantity: orderItems.quantity })
      .from(orderItems)
      .where(eq(orderItems.orderId, orderId))
      .orderBy(asc(orderItems.productId));

    for (const item of itemsForOrder) {
      await tx
        .update(products)
        .set({ stock: sql`${products.stock} + ${item.quantity}`, updatedAt: now })
        .where(eq(products.id, item.productId));
    }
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
      const line = await findCartLine(userId, productId);
      if (line === undefined || line === null) {
        throw new Error('Cart upsert did not return the expected line');
      }
      return line;
    },

    async updateExistingCartItem(userId, productId, quantity) {
      const updated = await db
        .update(cartItems)
        .set({ quantity, updatedAt: new Date() })
        .where(and(eq(cartItems.userId, userId), eq(cartItems.productId, productId)))
        .returning({ id: cartItems.id });
      if (updated.length === 0) return null;
      return findCartLine(userId, productId);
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

    async listShippingZones(filter?: ListShippingZonesFilter) {
      const conditions: SQL[] = [];
      if (filter?.isActive !== undefined) {
        conditions.push(eq(shippingZones.isActive, filter.isActive));
      }
      if (filter?.query !== undefined) {
        conditions.push(
          buildFuzzySearchCondition({
            targetSql: sql`concat_ws(' ', ${shippingZones.name}, ${shippingZones.provinceCode})`,
            query: filter.query,
          }),
        );
      }
      const query = db.select().from(shippingZones);
      return (conditions.length > 0 ? query.where(and(...conditions)) : query).orderBy(
        asc(shippingZones.provinceCode),
        asc(shippingZones.name),
      );
    },

    async findShippingZoneById(id) {
      const [row] = await db.select().from(shippingZones).where(eq(shippingZones.id, id)).limit(1);
      return row ?? null;
    },

    async createShippingZone(record: NewShippingZone) {
      try {
        const [created] = await db.insert(shippingZones).values(record).returning();
        if (created === undefined) throw new Error('Failed to insert shipping zone');
        return created;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'Shipping zone for this province already exists',
            'SHIPPING_ZONE_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateShippingZone(id, patch: UpdateShippingZonePatch) {
      try {
        const [updated] = await db
          .update(shippingZones)
          .set({
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.provinceCode !== undefined ? { provinceCode: patch.provinceCode } : {}),
            ...(patch.baseRateIdr !== undefined ? { baseRateIdr: patch.baseRateIdr } : {}),
            ...(patch.perKgRateIdr !== undefined ? { perKgRateIdr: patch.perKgRateIdr } : {}),
            ...(patch.maxInstantWeightKg !== undefined
              ? { maxInstantWeightKg: patch.maxInstantWeightKg }
              : {}),
            ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
            ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
            updatedAt: new Date(),
          })
          .where(eq(shippingZones.id, id))
          .returning();
        return updated ?? null;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'Shipping zone for this province already exists',
            'SHIPPING_ZONE_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async deleteShippingZone(id) {
      const deleted = await db
        .delete(shippingZones)
        .where(eq(shippingZones.id, id))
        .returning({ id: shippingZones.id });
      return deleted.length > 0;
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

    async findUserEmailById(userId) {
      const [row] = await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row?.email ?? null;
    },

    async findOrderById(orderId) {
      const [row] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
      return row ?? null;
    },

    async findOrderByIdempotencyKey(userId, idempotencyKey): Promise<OrderWithItems | null> {
      const [order] = await db
        .select()
        .from(orders)
        .where(and(eq(orders.userId, userId), eq(orders.idempotencyKey, idempotencyKey)))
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

    async createOrder(
      order: NewOrder,
      items: readonly NewOrderItem[],
      voucher?: VoucherRedemptionRequest,
    ): Promise<OrderWithItems> {
      if (items.length === 0) throw new ConflictError('Order must contain at least one item');
      const productIds = [...new Set(items.map((item) => item.productId))].sort();

      return db.transaction(async (tx) => {
        const activeProducts = await tx
          .select({
            id: products.id,
            priceIdr: products.priceIdr,
            isActive: products.isActive,
            deletedAt: products.deletedAt,
          })
          .from(products)
          .where(inArray(products.id, productIds));
        if (
          activeProducts.length !== productIds.length ||
          activeProducts.some((p) => !p.isActive || p.deletedAt !== null)
        ) {
          throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
        }
        const productById = new Map(activeProducts.map((p) => [p.id, p]));
        for (const item of items) {
          const current = productById.get(item.productId);
          if (current === undefined || current.priceIdr !== item.unitPriceIdr) {
            throw new ConflictError(
              'Product pricing or availability changed; please refresh your cart',
              'CONFLICT',
            );
          }
        }

        let orderToInsert: NewOrder = order;
        let redemption: {
          readonly voucherId: string;
          readonly discountIdr: number;
          readonly freeShippingApplied: boolean;
        } | null = null;
        if (voucher !== undefined) {
          const applied = await redeemVoucherInTx(tx, order, items, voucher);
          orderToInsert = {
            ...order,
            shippingIdr: applied.effectiveShippingIdr,
            discountIdr: applied.discountIdr,
            totalIdr: applied.totalIdr,
          };
          redemption = {
            voucherId: applied.voucherId,
            discountIdr: applied.discountIdr,
            freeShippingApplied: applied.freeShippingApplied,
          };
        }

        const [created] = await tx.insert(orders).values(orderToInsert).returning();
        if (created === undefined) throw new Error('Failed to insert order');
        const createdItems = await tx
          .insert(orderItems)
          .values([...items])
          .returning();

        if (redemption !== null) {
          await tx.insert(voucherRedemptions).values({
            id: generateId(),
            voucherId: redemption.voucherId,
            userId: created.userId,
            orderId: created.id,
            discountIdr: redemption.discountIdr,
            freeShippingApplied: redemption.freeShippingApplied,
            redeemedAt: voucher?.now ?? new Date(),
          });
        }

        await tx
          .delete(cartItems)
          .where(
            and(eq(cartItems.userId, created.userId), inArray(cartItems.productId, productIds)),
          );
        return { order: created, items: createdItems, payment: null };
      });
    },

    async createOrderWithStockReservation(
      order: NewOrder,
      items: readonly NewOrderItem[],
      voucher?: VoucherRedemptionRequest,
    ): Promise<OrderWithItems> {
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
            priceIdr: products.priceIdr,
            requiresQuote: products.requiresQuote,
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
        const lockedById = new Map(locked.map((p) => [p.id, p]));
        for (const product of locked) {
          if (!product.isActive || product.deletedAt !== null) {
            throw new ConflictError('One or more products are unavailable', 'PRODUCT_UNAVAILABLE');
          }
          if (product.requiresQuote) {
            throw new ConflictError(
              'Product pricing or availability changed; please refresh your cart',
              'CONFLICT',
            );
          }
          const quantity = requested.get(product.id) ?? 0;
          if (quantity <= 0 || product.stock < quantity) {
            throw new ConflictError(
              'Insufficient stock for one or more products',
              'INSUFFICIENT_STOCK',
            );
          }
        }
        for (const item of items) {
          const current = lockedById.get(item.productId);
          if (current === undefined || current.priceIdr !== item.unitPriceIdr) {
            throw new ConflictError(
              'Product pricing or availability changed; please refresh your cart',
              'CONFLICT',
            );
          }
        }

        let orderToInsert: NewOrder = order;
        let redemption: {
          readonly voucherId: string;
          readonly discountIdr: number;
          readonly freeShippingApplied: boolean;
        } | null = null;
        if (voucher !== undefined) {
          const applied = await redeemVoucherInTx(tx, order, items, voucher);
          orderToInsert = {
            ...order,
            shippingIdr: applied.effectiveShippingIdr,
            discountIdr: applied.discountIdr,
            totalIdr: applied.totalIdr,
            status: applied.totalIdr === 0 ? 'paid' : order.status,
          };
          redemption = {
            voucherId: applied.voucherId,
            discountIdr: applied.discountIdr,
            freeShippingApplied: applied.freeShippingApplied,
          };
        } else if (order.totalIdr === 0) {
          orderToInsert = { ...order, status: 'paid' };
        }

        for (const product of locked) {
          const quantity = requested.get(product.id) ?? 0;
          await tx
            .update(products)
            .set({ stock: sql`${products.stock} - ${quantity}`, updatedAt: new Date() })
            .where(eq(products.id, product.id));
        }

        const [created] = await tx.insert(orders).values(orderToInsert).returning();
        if (created === undefined) throw new Error('Failed to insert order');
        const createdItems = await tx
          .insert(orderItems)
          .values([...items])
          .returning();

        if (redemption !== null) {
          await tx.insert(voucherRedemptions).values({
            id: generateId(),
            voucherId: redemption.voucherId,
            userId: created.userId,
            orderId: created.id,
            discountIdr: redemption.discountIdr,
            freeShippingApplied: redemption.freeShippingApplied,
            redeemedAt: voucher?.now ?? new Date(),
          });
        }

        await tx
          .delete(cartItems)
          .where(
            and(eq(cartItems.userId, created.userId), inArray(cartItems.productId, productIds)),
          );
        return { order: created, items: createdItems, payment: null };
      });
    },

    async insertPaymentTransaction(record: NewPaymentTransaction) {
      const [created] = await db.insert(paymentTransactions).values(record).returning();
      if (created === undefined) throw new Error('Failed to insert payment transaction');
      return created;
    },

    async completePaymentAttempt(record, attemptExpiresAt, now) {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .select({
            id: orders.id,
            status: orders.status,
            paymentAttemptExpiresAt: orders.paymentAttemptExpiresAt,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(eq(orders.id, record.orderId))
          .limit(1)
          .for('update');

        if (order === undefined || order.status !== 'pending_payment') {
          if (order !== undefined) {
            await tx.insert(paymentTransactions).values({
              ...record,
              status: 'expired',
              updatedAt: now,
            });
            if (
              order.paymentAttemptExpiresAt !== null &&
              order.paymentAttemptExpiresAt.getTime() === attemptExpiresAt.getTime()
            ) {
              await tx
                .update(orders)
                .set({ paymentAttemptExpiresAt: null })
                .where(eq(orders.id, order.id));
            }
          }
          return { payment: null, orderClosed: true };
        }

        const [created] = await tx.insert(paymentTransactions).values(record).returning();
        if (created === undefined) throw new Error('Failed to insert payment transaction');

        await tx
          .update(orders)
          .set({ paymentAttemptExpiresAt: null })
          .where(
            and(eq(orders.id, order.id), eq(orders.paymentAttemptExpiresAt, attemptExpiresAt)),
          );

        return { payment: created };
      });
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

    async preparePaymentRetry(orderId, now, attemptExpiresAt) {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .select({
            id: orders.id,
            status: orders.status,
            paymentAttemptExpiresAt: orders.paymentAttemptExpiresAt,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(eq(orders.id, orderId))
          .limit(1)
          .for('update');
        if (order === undefined) {
          throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        }
        if (order.status !== 'pending_payment') {
          throw new ConflictError('Order is not awaiting payment', 'INVALID_ORDER_STATE');
        }

        const existingPayments = await tx
          .select()
          .from(paymentTransactions)
          .where(eq(paymentTransactions.orderId, orderId))
          .orderBy(desc(paymentTransactions.createdAt), desc(paymentTransactions.id))
          .for('update');

        const activePending =
          existingPayments.find(
            (p) => p.status === 'pending' && p.expiresAt.getTime() > now.getTime(),
          ) ?? null;
        if (activePending !== null) {
          return { activePending, priorCount: existingPayments.length };
        }
        if (order.createdAt.getTime() + MAX_ORDER_PAYMENT_WINDOW_MS <= now.getTime()) {
          throw new ConflictError(
            'Payment window for this order has expired; please place a new order',
            'INVALID_ORDER_STATE',
          );
        }
        if (existingPayments.length >= MAX_PAYMENT_RETRIES) {
          throw new ConflictError(
            'Maximum payment retry attempts reached for this order',
            'INVALID_ORDER_STATE',
          );
        }
        if (
          order.paymentAttemptExpiresAt !== null &&
          order.paymentAttemptExpiresAt.getTime() > now.getTime()
        ) {
          throw new ConflictError(
            'A payment is already being prepared for this order; please try again shortly',
            'PAYMENT_ATTEMPT_IN_PROGRESS',
          );
        }
        await tx
          .update(orders)
          .set({ paymentAttemptExpiresAt: attemptExpiresAt })
          .where(eq(orders.id, orderId));

        await tx
          .update(paymentTransactions)
          .set({ status: 'expired', updatedAt: now })
          .where(
            and(
              eq(paymentTransactions.orderId, orderId),
              eq(paymentTransactions.status, 'pending'),
            ),
          );

        return { activePending: null, priorCount: existingPayments.length };
      });
    },

    async releasePaymentAttempt(orderId, attemptExpiresAt) {
      await db
        .update(orders)
        .set({ paymentAttemptExpiresAt: null })
        .where(and(eq(orders.id, orderId), eq(orders.paymentAttemptExpiresAt, attemptExpiresAt)));
    },

    async applyPaymentWebhook(params: ApplyPaymentWebhookParams) {
      return db.transaction(async (tx) => {
        // Look up orderId without locking first so all transactions acquire locks in
        // canonical order (`orders` -> `payment_transactions`), preventing 40P01 deadlocks.
        const [lookup] = await tx
          .select({ id: paymentTransactions.id, orderId: paymentTransactions.orderId })
          .from(paymentTransactions)
          .where(eq(paymentTransactions.externalInvoiceId, params.externalInvoiceId))
          .limit(1);
        if (lookup === undefined) return { unknownInvoice: true };

        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, lookup.orderId))
          .limit(1)
          .for('update');

        const [payment] = await tx
          .select()
          .from(paymentTransactions)
          .where(eq(paymentTransactions.id, lookup.id))
          .limit(1)
          .for('update');
        if (payment === undefined) return {};
        if (payment.status === 'paid' || payment.status === params.targetStatus) return {};

        if (
          params.targetStatus === 'paid' &&
          params.verifiedAmountIdr !== undefined &&
          params.verifiedAmountIdr !== null &&
          params.verifiedAmountIdr < payment.amountIdr
        ) {
          return {
            amountMismatch: {
              orderId: payment.orderId,
              expectedAmountIdr: payment.amountIdr,
              verifiedAmountIdr: params.verifiedAmountIdr,
            },
          };
        }

        await tx
          .update(paymentTransactions)
          .set({
            status: params.targetStatus,
            paidAt: params.targetStatus === 'paid' ? params.paidAt : payment.paidAt,
            rawWebhookPayload: params.rawPayload ?? null,
            updatedAt: params.now,
          })
          .where(eq(paymentTransactions.id, payment.id));

        if (order === undefined) return {};

        if (params.targetStatus === 'paid') {
          if (order.status === 'pending_payment') {
            const [updatedOrder] = await tx
              .update(orders)
              .set({ status: 'paid', paymentAttemptExpiresAt: null, updatedAt: params.now })
              .where(eq(orders.id, order.id))
              .returning();
            return updatedOrder !== undefined ? { paidOrder: updatedOrder } : {};
          }
          if (order.status === 'cancelled' || order.status === 'expired') {
            return {
              latePaymentOnClosedOrder: { orderId: order.id, orderStatus: order.status },
            };
          }
          return {};
        }

        if (order.status === 'pending_payment') {
          // Do not expire/cancel the order while a replacement invoice attempt holds an active lease.
          if (
            order.paymentAttemptExpiresAt !== null &&
            order.paymentAttemptExpiresAt.getTime() > params.now.getTime()
          ) {
            return {};
          }

          // Do not expire/cancel the order if a newer active or paid invoice exists (e.g. after retryPayment).
          const [otherActive] = await tx
            .select({ id: paymentTransactions.id })
            .from(paymentTransactions)
            .where(
              and(
                eq(paymentTransactions.orderId, order.id),
                ne(paymentTransactions.id, payment.id),
                or(
                  eq(paymentTransactions.status, 'paid'),
                  and(
                    eq(paymentTransactions.status, 'pending'),
                    gt(paymentTransactions.expiresAt, params.now),
                  ),
                ),
              ),
            )
            .limit(1);
          if (otherActive !== undefined) {
            return {};
          }

          if (order.stockReserved) {
            await releaseOrderStockInTx(tx, order.id, params.now);
          }
          await releaseVoucherRedemptionsInTx(tx, order.id, params.now);
          await tx
            .update(orders)
            .set({
              status: params.targetStatus === 'expired' ? 'expired' : 'cancelled',
              stockReserved: false,
              updatedAt: params.now,
            })
            .where(eq(orders.id, order.id));
        }

        return {};
      });
    },

    async findOrderItems(orderId) {
      return db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    },

    async approveQuoteOrder(params: ApproveQuoteParams): Promise<OrderWithItems> {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, params.orderId))
          .limit(1)
          .for('update');

        if (order === undefined) {
          throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        }
        if (order.status !== 'awaiting_quote' || order.stockReserved) {
          throw new ConflictError('Order is not awaiting a quote', 'INVALID_ORDER_STATE');
        }

        const [existingRedemption] = await tx
          .select({
            discountIdr: voucherRedemptions.discountIdr,
            freeShippingApplied: voucherRedemptions.freeShippingApplied,
          })
          .from(voucherRedemptions)
          .where(eq(voucherRedemptions.orderId, order.id))
          .limit(1);

        // Never silently zero an admin's quoted freight charge.
        const effectiveShippingIdr = params.shippingIdr;
        const effectiveDiscountIdr = (existingRedemption?.discountIdr ?? 0) + params.discountIdr;
        const totalIdr = order.subtotalIdr + effectiveShippingIdr - effectiveDiscountIdr;
        if (totalIdr < 0) {
          throw new ConflictError(
            'Discount cannot exceed subtotal plus shipping',
            'INVALID_ORDER_STATE',
          );
        }

        const items = await tx
          .select()
          .from(orderItems)
          .where(eq(orderItems.orderId, order.id))
          .orderBy(asc(orderItems.createdAt), asc(orderItems.id));
        if (items.length === 0) {
          throw new ConflictError('Order must contain at least one item', 'INVALID_ORDER_STATE');
        }

        const productIds = [...new Set(items.map((item) => item.productId))].sort();
        const requested = new Map<string, number>();
        for (const item of items) {
          requested.set(item.productId, (requested.get(item.productId) ?? 0) + item.quantity);
        }

        const locked = await tx
          .select({
            id: products.id,
            priceIdr: products.priceIdr,
            requiresQuote: products.requiresQuote,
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
        const lockedById = new Map(locked.map((p) => [p.id, p]));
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
        for (const item of items) {
          const current = lockedById.get(item.productId);
          if (current === undefined || current.priceIdr !== item.unitPriceIdr) {
            throw new ConflictError(
              'Product pricing or availability changed; please refresh your cart',
              'CONFLICT',
            );
          }
        }

        for (const product of locked) {
          const quantity = requested.get(product.id) ?? 0;
          await tx
            .update(products)
            .set({ stock: sql`${products.stock} - ${quantity}`, updatedAt: params.now })
            .where(eq(products.id, product.id));
        }

        const [updated] = await tx
          .update(orders)
          .set({
            shippingIdr: effectiveShippingIdr,
            discountIdr: effectiveDiscountIdr,
            totalIdr,
            status: totalIdr === 0 ? 'paid' : 'pending_payment',
            stockReserved: true,
            adminQuoteNotes: params.notes,
            paymentAttemptExpiresAt: params.paymentAttemptExpiresAt,
            updatedAt: params.now,
          })
          .where(eq(orders.id, order.id))
          .returning();

        if (updated === undefined) {
          throw new ConflictError('Order not found', 'INVALID_ORDER_STATE');
        }
        return { order: updated, items, payment: null };
      });
    },

    async cancelOrder(orderId, allowedStatuses, adminQuoteNotes, now = new Date()) {
      return db.transaction(async (tx) => {
        const [order] = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, orderId))
          .limit(1)
          .for('update');
        if (order === undefined) return null;
        if (!allowedStatuses.includes(order.status)) {
          throw new ConflictError(
            `Order cannot be cancelled from status "${order.status}"`,
            'INVALID_ORDER_STATE',
          );
        }
        if (
          order.status === 'pending_payment' &&
          order.paymentAttemptExpiresAt !== null &&
          order.paymentAttemptExpiresAt.getTime() > now.getTime()
        ) {
          throw new ConflictError(
            'A payment is currently being prepared for this order; please try again shortly',
            'PAYMENT_ATTEMPT_IN_PROGRESS',
          );
        }

        if (order.stockReserved) {
          await releaseOrderStockInTx(tx, orderId, now);
        }
        await releaseVoucherRedemptionsInTx(tx, orderId, now);
        await tx
          .update(paymentTransactions)
          .set({ status: 'expired', updatedAt: now })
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
            paymentAttemptExpiresAt: null,
            ...(adminQuoteNotes !== undefined ? { adminQuoteNotes } : {}),
            updatedAt: now,
          })
          .where(eq(orders.id, orderId))
          .returning();
        return updated ?? null;
      });
    },

    async updateOrderFulfillment(orderId, expectedStatuses, patch) {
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
          ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(orders.id, orderId), inArray(orders.status, [...expectedStatuses])))
        .returning();
      return updated ?? null;
    },

    async listOverdueOrders(now, orphanOrderTtlMs, batchLimit) {
      const overdue = await db
        .select({ id: orders.id })
        .from(orders)
        .where(buildOverdueOrderCondition(now, orphanOrderTtlMs))
        .orderBy(asc(orders.updatedAt), asc(orders.id))
        .limit(batchLimit);
      if (overdue.length === 0) return [];

      // Invoices superseded by retryPayment stay payable at the gateway, so include them too.
      const invoices = await db
        .select({
          orderId: paymentTransactions.orderId,
          provider: paymentTransactions.provider,
          externalInvoiceId: paymentTransactions.externalInvoiceId,
        })
        .from(paymentTransactions)
        .where(
          and(
            inArray(
              paymentTransactions.orderId,
              overdue.map((row) => row.id),
            ),
            ne(paymentTransactions.status, 'paid'),
          ),
        );

      return overdue.map(({ id }) => ({
        orderId: id,
        invoices: invoices
          .filter((invoice) => invoice.orderId === id)
          .map(({ provider, externalInvoiceId }) => ({ provider, externalInvoiceId })),
      }));
    },

    async expireOverdueOrders(now, orphanOrderTtlMs, orderIds): Promise<number> {
      if (orderIds.length === 0) return 0;
      return db.transaction(async (tx) => {
        const candidateRows = await tx
          .select({ id: orders.id, stockReserved: orders.stockReserved })
          .from(orders)
          .where(
            and(
              inArray(orders.id, [...orderIds]),
              buildOverdueOrderCondition(now, orphanOrderTtlMs),
            ),
          )
          .orderBy(asc(orders.updatedAt), asc(orders.id))
          .for('update', { skipLocked: true });

        for (const candidate of candidateRows) {
          if (candidate.stockReserved) {
            await releaseOrderStockInTx(tx, candidate.id, now);
          }
          await releaseVoucherRedemptionsInTx(tx, candidate.id, now);
          await tx
            .update(paymentTransactions)
            .set({ status: 'expired', updatedAt: now })
            .where(
              and(
                eq(paymentTransactions.orderId, candidate.id),
                eq(paymentTransactions.status, 'pending'),
              ),
            );
          await tx
            .update(orders)
            .set({ status: 'expired', stockReserved: false, updatedAt: now })
            .where(eq(orders.id, candidate.id));
        }

        return candidateRows.length;
      });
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

    async listOrdersForUserOffset(userId, filter) {
      const conditions = [eq(orders.userId, userId)];
      if (filter.statuses !== undefined && filter.statuses.length > 0) {
        conditions.push(inArray(orders.status, [...filter.statuses]));
      }
      const whereClause = and(...conditions);

      const [orderRows, countRows] = await Promise.all([
        db
          .select()
          .from(orders)
          .where(whereClause)
          .orderBy(desc(orders.createdAt), desc(orders.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(orders)
          .where(whereClause),
      ]);

      const total = countRows[0]?.total ?? 0;
      if (orderRows.length === 0) return { items: [], total };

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

      return {
        items: orderRows.map((order) => ({
          order,
          items: itemsByOrder.get(order.id) ?? [],
          payment: latestPaymentByOrder.get(order.id) ?? null,
        })),
        total,
      };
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
        row.customerId !== null && row.customerName !== null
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
          row.customerId !== null && row.customerName !== null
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
          row.customerId !== null && row.customerName !== null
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
