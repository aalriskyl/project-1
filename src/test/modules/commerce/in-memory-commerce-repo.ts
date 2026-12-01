import type {
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
  OrderItemRow,
  OrderRow,
  PaymentTransactionRow,
  ShippingZoneRow,
} from '@/db/schema/commerce.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import type { CartLine, CheckoutProduct, CommerceRepository } from '@/types/commerce.types.ts';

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
}

export function createInMemoryCommerceState(): InMemoryCommerceState {
  return {
    products: new Map(),
    zones: new Map(),
    orders: new Map(),
    orderItems: new Map(),
    payments: new Map(),
    carts: new Map(),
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

  return {
    async getCart(userId) {
      return [...cartFor(userId).values()].map((line) =>
        cartLine(line.userId, line.productId, line.quantity),
      );
    },

    async upsertCartItem(userId, productId, quantity) {
      const cart = cartFor(userId);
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

    async findProductForCheckout(productId) {
      const product = state.products.get(productId);
      if (product === undefined || !product.isActive || product.deletedAt !== null) return null;
      return product;
    },

    async findOrderById(orderId) {
      return state.orders.get(orderId) ?? null;
    },

    async createOrder(order: NewOrder, items: readonly NewOrderItem[]) {
      const now = new Date();
      const row = {
        ...order,
        createdAt: order.createdAt ?? now,
        updatedAt: order.updatedAt ?? now,
      } as OrderRow;
      state.orders.set(order.id, row);
      state.orderItems.set(
        order.id,
        items.map((item) => ({ ...item, createdAt: now }) as OrderItemRow),
      );
      return row;
    },

    async createOrderWithStockReservation(order: NewOrder, items: readonly NewOrderItem[]) {
      assertStock(items);
      decrementStock(items);
      const now = new Date();
      const row = {
        ...order,
        createdAt: order.createdAt ?? now,
        updatedAt: order.updatedAt ?? now,
      } as OrderRow;
      state.orders.set(order.id, row);
      state.orderItems.set(
        order.id,
        items.map((item) => ({ ...item, createdAt: now }) as OrderItemRow),
      );
      return row;
    },

    async insertPaymentTransaction(record: NewPaymentTransaction) {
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

    async findPaymentByExternalInvoiceId(externalInvoiceId) {
      return (
        [...state.payments.values()].find((p) => p.externalInvoiceId === externalInvoiceId) ?? null
      );
    },

    async findPaymentByOrderId(orderId) {
      return [...state.payments.values()].reverse().find((p) => p.orderId === orderId) ?? null;
    },

    async updatePaymentStatus(id, status, paidAt, rawPayload) {
      const existing = state.payments.get(id);
      if (existing === undefined) return;
      state.payments.set(id, {
        ...existing,
        status,
        paidAt,
        rawWebhookPayload: rawPayload ?? null,
        updatedAt: new Date(),
      });
    },

    async findOrderItems(orderId) {
      return state.orderItems.get(orderId) ?? [];
    },

    async updateOrderStatus(orderId, status, adminQuoteNotes) {
      const existing = state.orders.get(orderId);
      if (existing === undefined) return null;
      const updated = {
        ...existing,
        status,
        ...(adminQuoteNotes !== undefined ? { adminQuoteNotes } : {}),
        updatedAt: new Date(),
      };
      state.orders.set(orderId, updated);
      return updated;
    },

    async updateOrderTotals(orderId, totals) {
      const existing = state.orders.get(orderId);
      if (existing === undefined) return null;
      const updated = { ...existing, ...totals, updatedAt: new Date() };
      state.orders.set(orderId, updated);
      return updated;
    },

    async reserveStockForOrder(orderId, items) {
      assertStock(items);
      decrementStock(items);
      const existing = state.orders.get(orderId);
      if (existing === undefined) throw new ConflictError('Order not found', 'INVALID_ORDER_STATE');
      const updated = { ...existing, stockReserved: true, updatedAt: new Date() };
      state.orders.set(orderId, updated);
      return updated;
    },

    async releaseStockForOrder(orderId) {
      const items = state.orderItems.get(orderId) ?? [];
      for (const item of items) {
        const product = state.products.get(item.productId);
        if (product !== undefined) {
          state.products.set(product.id, { ...product, stock: product.stock + item.quantity });
        }
      }
      const existing = state.orders.get(orderId);
      if (existing !== undefined) {
        state.orders.set(orderId, { ...existing, stockReserved: false, updatedAt: new Date() });
      }
    },

    async cancelOrder(orderId, releaseStock) {
      const existing = state.orders.get(orderId);
      if (existing === undefined) return null;
      if (releaseStock) {
        const items = state.orderItems.get(orderId) ?? [];
        for (const item of items) {
          const product = state.products.get(item.productId);
          if (product !== undefined) {
            state.products.set(product.id, { ...product, stock: product.stock + item.quantity });
          }
        }
      }
      for (const [payId, payment] of state.payments) {
        if (payment.orderId === orderId && payment.status === 'pending') {
          state.payments.set(payId, { ...payment, status: 'expired', updatedAt: new Date() });
        }
      }
      const updated = {
        ...existing,
        status: 'cancelled',
        stockReserved: false,
        updatedAt: new Date(),
      };
      state.orders.set(orderId, updated);
      return updated;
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
  };
}
