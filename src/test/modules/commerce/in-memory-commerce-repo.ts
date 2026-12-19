import type {
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
  NewShippingZone,
  OrderItemRow,
  OrderRow,
  PaymentTransactionRow,
  ShippingZoneRow,
} from '@/db/schema/commerce.ts';
import type { VoucherRedemptionRow, VoucherRow } from '@/db/schema/vouchers.ts';
import { generateId } from '@/lib/auth/id.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import { evaluateVoucherBenefit } from '@/modules/vouchers/vouchers.eligibility.ts';
import type {
  AdminOrderCustomer,
  AdminOrdersFilter,
  AdminOrderWithItems,
  ApplyPaymentWebhookParams,
  ApproveQuoteParams,
  CartLine,
  CheckoutProduct,
  CommerceRepository,
  ListShippingZonesFilter,
  UpdateShippingZonePatch,
  VoucherRedemptionRequest,
} from '@/types/commerce.types.ts';

interface StoredCartLine {
  readonly userId: string;
  readonly productId: string;
  quantity: number;
}

export interface InMemoryCommerceState {
  readonly products: Map<string, CheckoutProduct>;
  readonly zones: Map<string, ShippingZoneRow>;
  readonly orders: Map<string, OrderRow>;
  readonly orderItems: Map<string, OrderItemRow[]>;
  readonly payments: Map<string, PaymentTransactionRow>;
  readonly carts: Map<string, Map<string, StoredCartLine>>;
  readonly customers: Map<string, AdminOrderCustomer>;
  readonly vouchers: Map<string, VoucherRow>;
  readonly voucherRedemptions: Map<string, VoucherRedemptionRow>;
}

export function createInMemoryCommerceState(): InMemoryCommerceState {
  return {
    products: new Map(),
    zones: new Map(),
    orders: new Map(),
    orderItems: new Map(),
    payments: new Map(),
    carts: new Map(),
    customers: new Map(),
    vouchers: new Map(),
    voucherRedemptions: new Map(),
  };
}

export function createInMemoryCommerceRepository(state: InMemoryCommerceState): CommerceRepository {
  function cartLine(userId: string, productId: string, quantity: number): CartLine {
    const product = state.products.get(productId);
    if (product === undefined) throw new ConflictError('Product not found', 'PRODUCT_UNAVAILABLE');
    return {
      productId,
      slug: product.slug,
      name: product.name,
      sku: product.sku,
      priceIdr: product.priceIdr,
      stock: product.stock,
      requiresQuote: product.requiresQuote,
      weightKg: product.weightKg,
      quantity,
    };
  }

  function cartFor(userId: string): Map<string, StoredCartLine> {
    let cart = state.carts.get(userId);
    if (cart === undefined) {
      cart = new Map();
      state.carts.set(userId, cart);
    }
    return cart;
  }

  function assertStock(lines: readonly { productId: string; quantity: number }[]): void {
    const totals = new Map<string, number>();
    for (const line of lines) {
      totals.set(line.productId, (totals.get(line.productId) ?? 0) + line.quantity);
    }
    for (const [productId, quantity] of totals) {
      const product = state.products.get(productId);
      if (product === undefined || !product.isActive || product.deletedAt !== null) {
        throw new ConflictError('Product unavailable', 'PRODUCT_UNAVAILABLE');
      }
      if (quantity < 1 || product.stock < quantity) {
        throw new ConflictError('Insufficient stock', 'INSUFFICIENT_STOCK');
      }
    }
  }

  function decrementStock(lines: readonly { productId: string; quantity: number }[]): void {
    const totals = new Map<string, number>();
    for (const line of lines) {
      totals.set(line.productId, (totals.get(line.productId) ?? 0) + line.quantity);
    }
    for (const [productId, quantity] of totals) {
      const product = state.products.get(productId);
      if (product === undefined) continue;
      state.products.set(productId, { ...product, stock: product.stock - quantity });
    }
  }

  function hasActiveAttempt(order: OrderRow, now: Date): boolean {
    return (
      order.paymentAttemptExpiresAt !== null &&
      order.paymentAttemptExpiresAt.getTime() > now.getTime()
    );
  }

  function isOverdue(order: OrderRow, now: Date, orphanOrderTtlMs: number): boolean {
    if (order.status !== 'pending_payment') return false;
    if (hasActiveAttempt(order, now)) return false;
    const pending = [...state.payments.values()].filter(
      (p) => p.orderId === order.id && p.status === 'pending',
    );
    if (pending.some((p) => p.expiresAt.getTime() > now.getTime())) return false;
    return pending.length > 0 || order.updatedAt.getTime() <= now.getTime() - orphanOrderTtlMs;
  }

  function releaseStock(orderId: string): void {
    const items = state.orderItems.get(orderId) ?? [];
    for (const item of items) {
      const product = state.products.get(item.productId);
      if (product !== undefined) {
        state.products.set(product.id, { ...product, stock: product.stock + item.quantity });
      }
    }
  }

  function releaseVouchers(orderId: string, now: Date): void {
    for (const [id, redemption] of state.voucherRedemptions.entries()) {
      if (redemption.orderId === orderId) {
        state.voucherRedemptions.delete(id);
        const voucher = state.vouchers.get(redemption.voucherId);
        if (voucher !== undefined) {
          state.vouchers.set(voucher.id, {
            ...voucher,
            usedCount: Math.max(0, voucher.usedCount - 1),
            updatedAt: now,
          });
        }
      }
    }
  }

  function applyVoucher(
    order: NewOrder,
    items: readonly NewOrderItem[],
    voucherReq: VoucherRedemptionRequest,
  ): {
    readonly voucherId: string;
    readonly discountIdr: number;
    readonly effectiveShippingIdr: number;
    readonly totalIdr: number;
    readonly freeShippingApplied: boolean;
  } {
    const normalized = voucherReq.code.trim().toUpperCase();
    const voucher = [...state.vouchers.values()].find(
      (v) => v.code === normalized && v.isActive && v.deletedAt === null,
    );
    if (voucher === undefined) {
      throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
    }
    const previousCustomerUses = [...state.voucherRedemptions.values()].filter(
      (r) => r.voucherId === voucher.id && r.userId === order.userId,
    ).length;
    const baseShippingIdr = order.shippingIdr ?? 0;
    const benefit = evaluateVoucherBenefit({
      voucher,
      now: voucherReq.now,
      subtotalIdr: order.subtotalIdr,
      shippingIdr: baseShippingIdr,
      items: items.map((item) => ({ productId: item.productId, lineTotalIdr: item.lineTotalIdr })),
      previousCustomerUses,
    });
    if (order.checkoutMode === 'quote' && benefit.freeShipping) {
      throw new ConflictError(
        'Free shipping vouchers cannot be applied to quote orders',
        'VOUCHER_INELIGIBLE',
      );
    }
    state.vouchers.set(voucher.id, {
      ...voucher,
      usedCount: voucher.usedCount + 1,
      updatedAt: voucherReq.now,
    });
    return {
      voucherId: voucher.id,
      discountIdr: benefit.discountIdr,
      effectiveShippingIdr: baseShippingIdr - benefit.shippingDiscountIdr,
      totalIdr: benefit.finalTotalIdr,
      freeShippingApplied: benefit.freeShipping,
    };
  }

  return {
    async getCart(userId) {
      return [...cartFor(userId).values()]
        .filter((line) => {
          const p = state.products.get(line.productId);
          return p !== undefined && p.isActive && p.deletedAt === null;
        })
        .map((line) => cartLine(line.userId, line.productId, line.quantity));
    },

    async upsertCartItem(userId, productId, quantity) {
      const cart = cartFor(userId);
      cart.set(productId, { userId, productId, quantity });
      return cartLine(userId, productId, quantity);
    },

    async updateExistingCartItem(userId, productId, quantity) {
      const cart = cartFor(userId);
      if (!cart.has(productId)) return null;
      cart.set(productId, { userId, productId, quantity });
      return cartLine(userId, productId, quantity);
    },

    async deleteCartItem(userId, productId) {
      return cartFor(userId).delete(productId);
    },

    async clearCart(userId) {
      state.carts.set(userId, new Map());
    },

    async findActiveShippingZone(provinceCode) {
      return (
        [...state.zones.values()].find(
          (zone) => zone.provinceCode === provinceCode && zone.isActive,
        ) ?? null
      );
    },

    async listShippingZones(filter?: ListShippingZonesFilter) {
      const qLower = filter?.query?.trim().toLowerCase();
      return [...state.zones.values()]
        .filter((zone) => {
          if (filter?.isActive !== undefined && zone.isActive !== filter.isActive) return false;
          if (qLower !== undefined && qLower.length > 0) {
            const haystack = `${zone.name} ${zone.provinceCode}`.toLowerCase();
            if (!haystack.includes(qLower)) return false;
          }
          return true;
        })
        .sort(
          (a, b) => a.provinceCode.localeCompare(b.provinceCode) || a.name.localeCompare(b.name),
        );
    },

    async findShippingZoneById(id) {
      return state.zones.get(id) ?? null;
    },

    async createShippingZone(record: NewShippingZone) {
      const duplicate = [...state.zones.values()].find(
        (z) => z.provinceCode === record.provinceCode,
      );
      if (duplicate !== undefined) {
        throw new ConflictError(
          'Shipping zone for this province already exists',
          'SHIPPING_ZONE_ALREADY_EXISTS',
        );
      }
      const now = new Date();
      const row: ShippingZoneRow = {
        id: record.id,
        name: record.name,
        provinceCode: record.provinceCode,
        baseRateIdr: record.baseRateIdr,
        perKgRateIdr: record.perKgRateIdr ?? 0,
        maxInstantWeightKg: record.maxInstantWeightKg ?? '500.00',
        isActive: record.isActive ?? true,
        createdAt: record.createdAt ?? now,
        updatedAt: record.updatedAt ?? now,
        createdBy: record.createdBy ?? null,
        updatedBy: record.updatedBy ?? null,
      };
      state.zones.set(row.id, row);
      return row;
    },

    async updateShippingZone(id, patch: UpdateShippingZonePatch) {
      const existing = state.zones.get(id);
      if (existing === undefined) return null;
      if (patch.provinceCode !== undefined && patch.provinceCode !== existing.provinceCode) {
        const duplicate = [...state.zones.values()].find(
          (z) => z.id !== id && z.provinceCode === patch.provinceCode,
        );
        if (duplicate !== undefined) {
          throw new ConflictError(
            'Shipping zone for this province already exists',
            'SHIPPING_ZONE_ALREADY_EXISTS',
          );
        }
      }
      const updated: ShippingZoneRow = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.provinceCode !== undefined ? { provinceCode: patch.provinceCode } : {}),
        ...(patch.baseRateIdr !== undefined ? { baseRateIdr: patch.baseRateIdr } : {}),
        ...(patch.perKgRateIdr !== undefined ? { perKgRateIdr: patch.perKgRateIdr } : {}),
        ...(patch.maxInstantWeightKg !== undefined
          ? { maxInstantWeightKg: patch.maxInstantWeightKg }
          : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
        updatedAt: new Date(),
      };
      state.zones.set(id, updated);
      return updated;
    },

    async deleteShippingZone(id) {
      return state.zones.delete(id);
    },

    async findProductForCheckout(productId) {
      const product = state.products.get(productId);
      if (product === undefined || !product.isActive || product.deletedAt !== null) return null;
      return product;
    },

    async findUserEmailById(userId) {
      return state.customers.get(userId)?.email ?? null;
    },

    async findOrderById(orderId) {
      return state.orders.get(orderId) ?? null;
    },

    async findOrderByIdempotencyKey(userId, idempotencyKey) {
      const order = [...state.orders.values()].find(
        (o) => o.userId === userId && o.idempotencyKey === idempotencyKey,
      );
      if (order === undefined) return null;
      const payment =
        [...state.payments.values()].reverse().find((p) => p.orderId === order.id) ?? null;
      return { order, items: state.orderItems.get(order.id) ?? [], payment };
    },

    async createOrder(order: NewOrder, items: readonly NewOrderItem[], voucher) {
      for (const item of items) {
        const product = state.products.get(item.productId);
        if (product === undefined || !product.isActive || product.deletedAt !== null) {
          throw new ConflictError('Product unavailable', 'PRODUCT_UNAVAILABLE');
        }
      }
      let nextOrder = order;
      let redemption: {
        voucherId: string;
        discountIdr: number;
        freeShippingApplied: boolean;
      } | null = null;
      if (voucher !== undefined) {
        const applied = applyVoucher(order, items, voucher);
        nextOrder = {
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
      const now = new Date();
      const row = {
        deliveryMethod: 'truck_delivery',
        shippingCourier: null,
        trackingNumber: null,
        pickupScheduledAt: null,
        pickupNotes: null,
        shippedAt: null,
        completedAt: null,
        paymentAttemptExpiresAt: null,
        ...nextOrder,
        createdAt: nextOrder.createdAt ?? now,
        updatedAt: nextOrder.updatedAt ?? now,
      } as OrderRow;
      state.orders.set(row.id, row);
      const itemRows = items.map((item) => ({ ...item, createdAt: now }) as OrderItemRow);
      state.orderItems.set(row.id, itemRows);
      if (redemption !== null) {
        const rId = generateId();
        state.voucherRedemptions.set(rId, {
          id: rId,
          voucherId: redemption.voucherId,
          userId: row.userId,
          orderId: row.id,
          discountIdr: redemption.discountIdr,
          freeShippingApplied: redemption.freeShippingApplied,
          redeemedAt: voucher?.now ?? now,
        });
      }
      const userCart = cartFor(row.userId);
      for (const item of items) {
        userCart.delete(item.productId);
      }
      return { order: row, items: itemRows, payment: null };
    },

    async createOrderWithStockReservation(
      order: NewOrder,
      items: readonly NewOrderItem[],
      voucher,
    ) {
      assertStock(items);
      let nextOrder = order;
      let redemption: {
        voucherId: string;
        discountIdr: number;
        freeShippingApplied: boolean;
      } | null = null;
      if (voucher !== undefined) {
        const applied = applyVoucher(order, items, voucher);
        nextOrder = {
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
        nextOrder = { ...order, status: 'paid' };
      }
      decrementStock(items);
      const now = new Date();
      const row = {
        deliveryMethod: 'truck_delivery',
        shippingCourier: null,
        trackingNumber: null,
        pickupScheduledAt: null,
        pickupNotes: null,
        shippedAt: null,
        completedAt: null,
        paymentAttemptExpiresAt: null,
        ...nextOrder,
        createdAt: nextOrder.createdAt ?? now,
        updatedAt: nextOrder.updatedAt ?? now,
      } as OrderRow;
      state.orders.set(row.id, row);
      const itemRows = items.map((item) => ({ ...item, createdAt: now }) as OrderItemRow);
      state.orderItems.set(row.id, itemRows);
      if (redemption !== null) {
        const rId = generateId();
        state.voucherRedemptions.set(rId, {
          id: rId,
          voucherId: redemption.voucherId,
          userId: row.userId,
          orderId: row.id,
          discountIdr: redemption.discountIdr,
          freeShippingApplied: redemption.freeShippingApplied,
          redeemedAt: voucher?.now ?? now,
        });
      }
      const userCart = cartFor(row.userId);
      for (const item of items) {
        userCart.delete(item.productId);
      }
      return { order: row, items: itemRows, payment: null };
    },

    async insertPaymentTransaction(record: NewPaymentTransaction) {
      const duplicate = [...state.payments.values()].some(
        (p) => p.externalInvoiceId === record.externalInvoiceId,
      );
      if (duplicate) {
        const err = new Error('duplicate key value violates unique constraint') as Error & {
          code: string;
        };
        err.code = '23505';
        throw err;
      }
      const now = new Date();
      const row = {
        ...record,
        paidAt: record.paidAt ?? null,
        rawWebhookPayload: record.rawWebhookPayload ?? null,
        createdAt: record.createdAt ?? now,
        updatedAt: record.updatedAt ?? now,
      } as PaymentTransactionRow;
      state.payments.set(row.id, row);
      return row;
    },

    async completePaymentAttempt(record, attemptExpiresAt, now) {
      const duplicate = [...state.payments.values()].some(
        (p) => p.externalInvoiceId === record.externalInvoiceId,
      );
      if (duplicate) {
        const err = new Error('duplicate key value violates unique constraint') as Error & {
          code: string;
        };
        err.code = '23505';
        throw err;
      }
      const order = state.orders.get(record.orderId);
      if (order === undefined || order.status !== 'pending_payment') {
        if (order !== undefined) {
          const expiredRow = {
            ...record,
            status: 'expired',
            paidAt: record.paidAt ?? null,
            rawWebhookPayload: record.rawWebhookPayload ?? null,
            createdAt: record.createdAt ?? now,
            updatedAt: now,
          } as PaymentTransactionRow;
          state.payments.set(expiredRow.id, expiredRow);
          if (order.paymentAttemptExpiresAt?.getTime() === attemptExpiresAt.getTime()) {
            state.orders.set(order.id, { ...order, paymentAttemptExpiresAt: null });
          }
        }
        return { payment: null, orderClosed: true };
      }

      const row = {
        ...record,
        paidAt: record.paidAt ?? null,
        rawWebhookPayload: record.rawWebhookPayload ?? null,
        createdAt: record.createdAt ?? now,
        updatedAt: record.updatedAt ?? now,
      } as PaymentTransactionRow;
      state.payments.set(row.id, row);
      if (order.paymentAttemptExpiresAt?.getTime() === attemptExpiresAt.getTime()) {
        state.orders.set(order.id, { ...order, paymentAttemptExpiresAt: null });
      }
      return { payment: row };
    },

    async findPaymentByExternalInvoiceId(externalInvoiceId) {
      return (
        [...state.payments.values()].find((p) => p.externalInvoiceId === externalInvoiceId) ?? null
      );
    },

    async findPaymentByOrderId(orderId) {
      return [...state.payments.values()].reverse().find((p) => p.orderId === orderId) ?? null;
    },

    async preparePaymentRetry(orderId, now, attemptExpiresAt) {
      const order = state.orders.get(orderId);
      if (order === undefined) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (order.status !== 'pending_payment') {
        throw new ConflictError('Order is not awaiting payment', 'INVALID_ORDER_STATE');
      }
      const existingPayments = [...state.payments.values()]
        .filter((p) => p.orderId === orderId)
        .reverse();
      const activePending =
        existingPayments.find(
          (p) => p.status === 'pending' && p.expiresAt.getTime() > now.getTime(),
        ) ?? null;
      if (activePending !== null) {
        return { activePending, priorCount: existingPayments.length };
      }
      if (order.createdAt.getTime() + 48 * 60 * 60 * 1_000 <= now.getTime()) {
        throw new ConflictError(
          'Payment window for this order has expired; please place a new order',
          'INVALID_ORDER_STATE',
        );
      }
      if (existingPayments.length >= 3) {
        throw new ConflictError(
          'Maximum payment retry attempts reached for this order',
          'INVALID_ORDER_STATE',
        );
      }
      if (hasActiveAttempt(order, now)) {
        throw new ConflictError('Payment in progress', 'PAYMENT_ATTEMPT_IN_PROGRESS');
      }
      state.orders.set(orderId, { ...order, paymentAttemptExpiresAt: attemptExpiresAt });
      for (const p of existingPayments) {
        if (p.status === 'pending') {
          state.payments.set(p.id, { ...p, status: 'expired', updatedAt: now });
        }
      }
      return { activePending: null, priorCount: existingPayments.length };
    },

    async releasePaymentAttempt(orderId, attemptExpiresAt) {
      const order = state.orders.get(orderId);
      if (order?.paymentAttemptExpiresAt?.getTime() === attemptExpiresAt.getTime()) {
        state.orders.set(orderId, { ...order, paymentAttemptExpiresAt: null });
      }
    },

    async applyPaymentWebhook(params: ApplyPaymentWebhookParams) {
      const payment = [...state.payments.values()].find(
        (p) => p.externalInvoiceId === params.externalInvoiceId,
      );
      if (payment === undefined) return { unknownInvoice: true };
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

      state.payments.set(payment.id, {
        ...payment,
        status: params.targetStatus,
        paidAt: params.targetStatus === 'paid' ? params.paidAt : payment.paidAt,
        rawWebhookPayload: params.rawPayload ?? null,
        updatedAt: params.now,
      });

      const order = state.orders.get(payment.orderId);
      if (order === undefined) return {};

      if (params.targetStatus === 'paid') {
        if (order.status === 'pending_payment') {
          const updated = {
            ...order,
            status: 'paid',
            paymentAttemptExpiresAt: null,
            updatedAt: params.now,
          };
          state.orders.set(order.id, updated);
          return { paidOrder: updated };
        }
        if (order.status === 'cancelled' || order.status === 'expired') {
          return {
            latePaymentOnClosedOrder: { orderId: order.id, orderStatus: order.status },
          };
        }
        return {};
      }

      if (order.status === 'pending_payment') {
        if (hasActiveAttempt(order, params.now)) return {};

        const hasOtherActive = [...state.payments.values()].some(
          (p) =>
            p.orderId === order.id &&
            p.id !== payment.id &&
            (p.status === 'paid' ||
              (p.status === 'pending' && p.expiresAt.getTime() > params.now.getTime())),
        );
        if (hasOtherActive) return {};

        if (order.stockReserved) releaseStock(order.id);
        releaseVouchers(order.id, params.now);
        state.orders.set(order.id, {
          ...order,
          status: params.targetStatus === 'expired' ? 'expired' : 'cancelled',
          stockReserved: false,
          updatedAt: params.now,
        });
      }
      return {};
    },

    async findOrderItems(orderId) {
      return state.orderItems.get(orderId) ?? [];
    },

    async approveQuoteOrder(params: ApproveQuoteParams) {
      const existing = state.orders.get(params.orderId);
      if (existing === undefined) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (existing.status !== 'awaiting_quote' || existing.stockReserved) {
        throw new ConflictError('Order is not awaiting a quote', 'INVALID_ORDER_STATE');
      }
      const existingRedemption = [...state.voucherRedemptions.values()].find(
        (r) => r.orderId === existing.id,
      );
      const effectiveShippingIdr = params.shippingIdr;
      const effectiveDiscountIdr = (existingRedemption?.discountIdr ?? 0) + params.discountIdr;
      const totalIdr = existing.subtotalIdr + effectiveShippingIdr - effectiveDiscountIdr;
      if (totalIdr < 0) {
        throw new ConflictError(
          'Discount cannot exceed subtotal plus shipping',
          'INVALID_ORDER_STATE',
        );
      }
      const items = state.orderItems.get(existing.id) ?? [];
      assertStock(items);
      decrementStock(items);
      const updated: OrderRow = {
        ...existing,
        shippingIdr: effectiveShippingIdr,
        discountIdr: effectiveDiscountIdr,
        totalIdr,
        status: totalIdr === 0 ? 'paid' : 'pending_payment',
        stockReserved: true,
        adminQuoteNotes: params.notes,
        paymentAttemptExpiresAt: params.paymentAttemptExpiresAt,
        updatedAt: params.now,
      };
      state.orders.set(existing.id, updated);
      return { order: updated, items, payment: null };
    },

    async cancelOrder(orderId, allowedStatuses, adminQuoteNotes, now = new Date()) {
      const existing = state.orders.get(orderId);
      if (existing === undefined) return null;
      if (!allowedStatuses.includes(existing.status)) {
        throw new ConflictError(
          `Order cannot be cancelled from status "${existing.status}"`,
          'INVALID_ORDER_STATE',
        );
      }
      if (existing.status === 'pending_payment' && hasActiveAttempt(existing, now)) {
        throw new ConflictError(
          'A payment is currently being prepared for this order; please try again shortly',
          'PAYMENT_ATTEMPT_IN_PROGRESS',
        );
      }
      if (existing.stockReserved) {
        releaseStock(orderId);
      }
      releaseVouchers(orderId, now);
      for (const [payId, payment] of state.payments) {
        if (payment.orderId === orderId && payment.status === 'pending') {
          state.payments.set(payId, { ...payment, status: 'expired', updatedAt: now });
        }
      }
      const updated = {
        ...existing,
        status: 'cancelled',
        stockReserved: false,
        paymentAttemptExpiresAt: null,
        ...(adminQuoteNotes !== undefined ? { adminQuoteNotes } : {}),
        updatedAt: now,
      };
      state.orders.set(orderId, updated);
      return updated;
    },

    async updateOrderFulfillment(orderId, expectedStatuses, patch) {
      const existing = state.orders.get(orderId);
      if (existing === undefined) return null;
      if (!expectedStatuses.includes(existing.status)) return null;
      const updated: OrderRow = {
        ...existing,
        status: patch.status,
        ...(patch.shippingCourier !== undefined ? { shippingCourier: patch.shippingCourier } : {}),
        ...(patch.trackingNumber !== undefined ? { trackingNumber: patch.trackingNumber } : {}),
        ...(patch.shippedAt !== undefined ? { shippedAt: patch.shippedAt } : {}),
        ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
        ...(patch.adminQuoteNotes !== undefined ? { adminQuoteNotes: patch.adminQuoteNotes } : {}),
        updatedAt: new Date(),
      };
      state.orders.set(orderId, updated);
      return updated;
    },

    async listOverdueOrders(now, orphanOrderTtlMs, batchLimit) {
      return [...state.orders.values()]
        .filter((order) => isOverdue(order, now, orphanOrderTtlMs))
        .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime() || (a.id > b.id ? 1 : -1))
        .slice(0, batchLimit)
        .map((order) => ({
          orderId: order.id,
          invoices: [...state.payments.values()]
            .filter((p) => p.orderId === order.id && p.status !== 'paid')
            .map(({ provider, externalInvoiceId }) => ({ provider, externalInvoiceId })),
        }));
    },

    async expireOverdueOrders(now, orphanOrderTtlMs, orderIds) {
      let expiredCount = 0;
      for (const order of state.orders.values()) {
        if (!orderIds.includes(order.id) || !isOverdue(order, now, orphanOrderTtlMs)) continue;
        const orderPayments = [...state.payments.values()].filter((p) => p.orderId === order.id);

        if (order.stockReserved) releaseStock(order.id);
        releaseVouchers(order.id, now);
        for (const p of orderPayments) {
          if (p.status === 'pending') {
            state.payments.set(p.id, { ...p, status: 'expired', updatedAt: now });
          }
        }
        state.orders.set(order.id, {
          ...order,
          status: 'expired',
          stockReserved: false,
          updatedAt: now,
        });
        expiredCount += 1;
      }
      return expiredCount;
    },

    async findOrderForUser(userId, orderId) {
      const order = state.orders.get(orderId);
      if (order === undefined || order.userId !== userId) return null;
      const payment =
        [...state.payments.values()].reverse().find((p) => p.orderId === orderId) ?? null;
      return { order, items: state.orderItems.get(orderId) ?? [], payment };
    },

    async listOrdersForUser(userId, filter) {
      let rows = [...state.orders.values()].filter((order) => order.userId === userId);
      if (filter.statuses !== undefined && filter.statuses.length > 0) {
        const allowed = new Set(filter.statuses);
        rows = rows.filter((order) => allowed.has(order.status));
      }
      rows.sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
      );
      if (filter.cursor !== undefined) {
        const curTime = filter.cursor.createdAt.getTime();
        const curId = filter.cursor.id;
        rows = rows.filter(
          (order) =>
            order.createdAt.getTime() < curTime ||
            (order.createdAt.getTime() === curTime && order.id < curId),
        );
      }
      return rows.slice(0, filter.limit + 1).map((order) => ({
        order,
        items: state.orderItems.get(order.id) ?? [],
        payment: [...state.payments.values()].reverse().find((p) => p.orderId === order.id) ?? null,
      }));
    },

    async listOrdersForUserOffset(userId, filter) {
      let rows = [...state.orders.values()].filter((order) => order.userId === userId);
      if (filter.statuses !== undefined && filter.statuses.length > 0) {
        const allowed = new Set(filter.statuses);
        rows = rows.filter((order) => allowed.has(order.status));
      }
      rows.sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
      );
      const items = rows.slice(filter.offset, filter.offset + filter.limit).map((order) => ({
        order,
        items: state.orderItems.get(order.id) ?? [],
        payment: [...state.payments.values()].reverse().find((p) => p.orderId === order.id) ?? null,
      }));
      return { items, total: rows.length };
    },

    async findAdminOrderById(orderId) {
      const order = state.orders.get(orderId);
      if (order === undefined) return null;
      const payment =
        [...state.payments.values()].reverse().find((p) => p.orderId === orderId) ?? null;
      return {
        order,
        items: state.orderItems.get(orderId) ?? [],
        payment,
        customer: state.customers.get(order.userId) ?? null,
      };
    },

    async listAdminOrdersCursor(params) {
      const filtered = filterAdminOrders(state, params);
      const afterCursor =
        params.cursor !== undefined
          ? filtered.filter((order) => {
              const curTime = params.cursor?.createdAt.getTime() ?? 0;
              const curId = params.cursor?.id ?? '';
              return (
                order.createdAt.getTime() < curTime ||
                (order.createdAt.getTime() === curTime && order.id < curId)
              );
            })
          : filtered;

      return afterCursor.slice(0, params.limit).map((order): AdminOrderWithItems => ({
        order,
        items: state.orderItems.get(order.id) ?? [],
        payment: [...state.payments.values()].reverse().find((p) => p.orderId === order.id) ?? null,
        customer: state.customers.get(order.userId) ?? null,
      }));
    },

    async listAdminOrdersOffset(params) {
      const filtered = filterAdminOrders(state, params);
      const items = filtered
        .slice(params.offset, params.offset + params.limit)
        .map((order): AdminOrderWithItems => ({
          order,
          items: state.orderItems.get(order.id) ?? [],
          payment:
            [...state.payments.values()].reverse().find((p) => p.orderId === order.id) ?? null,
          customer: state.customers.get(order.userId) ?? null,
        }));
      return { items, total: filtered.length };
    },
  };
}

function filterAdminOrders(state: InMemoryCommerceState, params: AdminOrdersFilter): OrderRow[] {
  const qLower = params.query?.trim().toLowerCase();
  return [...state.orders.values()]
    .filter((order) => {
      if (params.statuses !== undefined && params.statuses.length > 0) {
        if (!params.statuses.includes(order.status)) return false;
      }
      if (params.checkoutMode !== undefined && order.checkoutMode !== params.checkoutMode) {
        return false;
      }
      if (params.userId !== undefined && order.userId !== params.userId) return false;
      if (params.createdFrom !== undefined && order.createdAt < params.createdFrom) return false;
      if (params.createdTo !== undefined && order.createdAt > params.createdTo) return false;
      if (qLower !== undefined && qLower.length > 0) {
        const customer = state.customers.get(order.userId);
        const haystack = [
          order.orderNumber,
          order.shippingRecipient,
          order.shippingPhone,
          order.trackingNumber ?? '',
          customer?.email ?? '',
          customer?.name ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(qLower)) return false;
      }
      return true;
    })
    .sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
    );
}
