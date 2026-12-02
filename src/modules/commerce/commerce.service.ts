import type {
  NewOrder,
  NewOrderItem,
  OrderRow,
  PaymentTransactionRow,
} from '@/db/schema/commerce.ts';
import {
  buildCursorPage,
  type CursorPage,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  encodeCursor,
  paginateAdminList,
} from '@/lib/api/pagination.ts';
import { generateId } from '@/lib/auth/id.ts';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { ResolvedCheckoutAddress } from '@/modules/addresses/addresses.service.ts';
import {
  type AdminOrder,
  type ListAdminOrdersQuery,
  type ListOrdersQuery,
  ORDER_STATUSES,
  ORDER_TAB_STATUSES,
  type OrderStatus,
  type PublicOrder,
  type UpdateAdminOrderStatusBody,
} from '@/modules/commerce/commerce.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import type {
  AdminOrderWithItems,
  CartLine,
  CommerceRepository,
  OrderWithItems,
} from '@/types/commerce.types.ts';
import type { PaymentProvider, PaymentStatus, PaymentWebhookEvent } from '@/types/payment.types.ts';

const DEFAULT_INVOICE_TTL_MS = 24 * 60 * 60 * 1_000;
const CANCELLABLE_STATUSES: ReadonlySet<string> = new Set(['awaiting_quote', 'pending_payment']);

const ADMIN_ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly string[]>> = {
  awaiting_quote: ['cancelled'],
  pending_payment: ['cancelled'],
  paid: ['processing', 'shipped', 'cancelled'],
  processing: ['shipped', 'cancelled'],
  shipped: ['shipped', 'completed'],
  completed: [],
  cancelled: [],
  expired: [],
};

function asOrderStatus(raw: string): OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(raw)
    ? (raw as OrderStatus)
    : 'pending_payment';
}

function asCheckoutMode(raw: string): 'instant' | 'quote' {
  return raw === 'quote' ? 'quote' : 'instant';
}

function asPaymentStatus(raw: string): PaymentStatus {
  if (raw === 'paid' || raw === 'expired' || raw === 'failed') return raw;
  return 'pending';
}

function serializeOrder(entry: OrderWithItems): PublicOrder {
  const { order, items, payment } = entry;
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    userId: order.userId,
    checkoutMode: asCheckoutMode(order.checkoutMode),
    status: asOrderStatus(order.status),
    subtotalIdr: order.subtotalIdr,
    shippingIdr: order.shippingIdr,
    discountIdr: order.discountIdr,
    totalIdr: order.totalIdr,
    totalWeightKg: order.totalWeightKg,
    shippingZoneId: order.shippingZoneId,
    shippingRecipient: order.shippingRecipient,
    shippingPhone: order.shippingPhone,
    shippingAddress: order.shippingAddress,
    shippingCourier: order.shippingCourier,
    trackingNumber: order.trackingNumber,
    shippedAt: order.shippedAt !== null ? order.shippedAt.toISOString() : null,
    completedAt: order.completedAt !== null ? order.completedAt.toISOString() : null,
    taxNpwp: order.taxNpwp,
    customerNotes: order.customerNotes,
    adminQuoteNotes: order.adminQuoteNotes,
    stockReserved: order.stockReserved,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    items: items.map((item) => ({
      id: item.id,
      productId: item.productId,
      productNameSnapshot: item.productNameSnapshot,
      skuSnapshot: item.skuSnapshot,
      unitPriceIdr: item.unitPriceIdr,
      weightKgSnapshot: item.weightKgSnapshot,
      quantity: item.quantity,
      lineTotalIdr: item.lineTotalIdr,
    })),
    payment:
      payment === null
        ? null
        : {
            id: payment.id,
            provider: payment.provider,
            externalInvoiceId: payment.externalInvoiceId,
            checkoutUrl: payment.checkoutUrl,
            amountIdr: payment.amountIdr,
            status: asPaymentStatus(payment.status),
            paidAt:
              payment.paidAt === null || payment.paidAt === undefined
                ? null
                : payment.paidAt.toISOString(),
            expiresAt: payment.expiresAt.toISOString(),
          },
  };
}

function serializeAdminOrder(entry: AdminOrderWithItems): AdminOrder {
  return {
    ...serializeOrder(entry),
    customer: entry.customer,
  };
}

export interface CheckoutInput {
  readonly addressId?: string;
  readonly provinceCode?: string;
  readonly shippingRecipient?: string;
  readonly shippingPhone?: string;
  readonly shippingAddress?: string;
  readonly taxNpwp?: string;
  readonly customerNotes?: string;
  readonly idempotencyKey: string;
  readonly customerEmail?: string;
  readonly customerName?: string;
}

export interface CheckoutResult {
  readonly order: OrderRow;
  readonly payment: PaymentTransactionRow | null;
  /** True when the order was reserved but no invoice could be created yet. */
  readonly retryable: boolean;
}

export interface QuoteApprovalInput {
  readonly shippingIdr: number;
  readonly discountIdr: number;
  readonly notes?: string;
}

export interface CommerceServiceDependencies {
  readonly repo: CommerceRepository;
  readonly paymentProvider: PaymentProvider;
  readonly resolveAddress?: (
    userId: string,
    addressId: string,
  ) => Promise<ResolvedCheckoutAddress | null>;
  readonly now?: () => Date;
  readonly invoiceTtlMs?: number;
}

export interface CommerceService {
  getCart(
    userId: string,
  ): Promise<{ lines: readonly CartLine[]; subtotalIdr: number; totalWeightKg: number }>;
  addToCart(userId: string, productId: string, quantity: number): Promise<CartLine>;
  updateCartItem(userId: string, productId: string, quantity: number): Promise<CartLine>;
  removeFromCart(userId: string, productId: string): Promise<boolean>;
  clearCart(userId: string): Promise<void>;
  createCheckout(userId: string, input: CheckoutInput): Promise<CheckoutResult>;
  retryPayment(userId: string, orderId: string): Promise<CheckoutResult>;
  processWebhook(event: PaymentWebhookEvent): Promise<void>;
  listOrders(userId: string, query?: Partial<ListOrdersQuery>): Promise<CursorPage<PublicOrder>>;
  getOrder(userId: string, orderId: string): Promise<PublicOrder>;
  cancelOrder(userId: string, orderId: string): Promise<PublicOrder>;
  completeOrder(userId: string, orderId: string): Promise<PublicOrder>;
  approveQuote(
    actor: AuthUser,
    orderId: string,
    input: QuoteApprovalInput,
  ): Promise<CheckoutResult>;
  listAdminOrders(actor: AuthUser, query: ListAdminOrdersQuery): Promise<CursorPage<AdminOrder>>;
  getAdminOrder(actor: AuthUser, orderId: string): Promise<AdminOrder>;
  updateAdminOrderStatus(
    actor: AuthUser,
    orderId: string,
    input: UpdateAdminOrderStatusBody,
  ): Promise<AdminOrder>;
}

function parseWeight(raw: string | null): number {
  if (raw === null) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ValidationError('Stored product weight is invalid', [
      { field: 'weightKg', message: 'Expected a non-negative numeric value' },
    ]);
  }
  return parsed;
}

export function createCommerceService(deps: CommerceServiceDependencies): CommerceService {
  const now = deps.now ?? (() => new Date());
  const invoiceTtlMs = deps.invoiceTtlMs ?? DEFAULT_INVOICE_TTL_MS;

  function assertGatewayReady(): void {
    if (deps.paymentProvider.name === 'unconfigured') {
      throw new ServiceUnavailableError(
        'No usable payment provider is configured',
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
      );
    }
  }

  function orderNumber(): string {
    const date = now().toISOString().slice(0, 10).replace(/-/g, '');
    return `ORD-${date}-${generateId().slice(0, 8).toUpperCase()}`;
  }

  function buildItems(lines: readonly CartLine[]): readonly NewOrderItem[] {
    return lines.map((line) => {
      const weight = parseWeight(line.weightKg);
      return {
        id: generateId(),
        orderId: '',
        productId: line.productId,
        productNameSnapshot: line.name,
        skuSnapshot: line.sku,
        unitPriceIdr: line.priceIdr,
        weightKgSnapshot: String(weight),
        quantity: line.quantity,
        lineTotalIdr: line.priceIdr * line.quantity,
      };
    });
  }

  async function createInvoiceForOrder(
    order: OrderRow,
    input: Pick<CheckoutInput, 'customerEmail' | 'customerName'>,
    items: readonly Pick<
      NewOrderItem,
      'productNameSnapshot' | 'skuSnapshot' | 'quantity' | 'unitPriceIdr'
    >[] = [],
  ): Promise<PaymentTransactionRow | null> {
    try {
      const invoice = await deps.paymentProvider.createInvoice({
        orderId: order.id,
        orderNumber: order.orderNumber,
        amountIdr: order.totalIdr,
        customerId: order.userId,
        customerName: input.customerName ?? order.shippingRecipient,
        customerEmail: input.customerEmail ?? `${order.id}@users.local`,
        customerPhone: order.shippingPhone,
        description: `Order ${order.orderNumber}`,
        shippingIdr: order.shippingIdr,
        discountIdr: order.discountIdr,
        ...(items.length > 0
          ? {
              items: items.map((item) => ({
                name: item.productNameSnapshot,
                sku: item.skuSnapshot ?? null,
                quantity: item.quantity,
                unitPriceIdr: item.unitPriceIdr,
              })),
            }
          : {}),
        idempotencyReference: order.id,
        expiresAt: new Date(now().getTime() + invoiceTtlMs),
      });
      return await deps.repo.insertPaymentTransaction({
        id: generateId(),
        orderId: order.id,
        provider: deps.paymentProvider.name,
        externalInvoiceId: invoice.externalInvoiceId,
        idempotencyReference: invoice.idempotencyReference,
        checkoutUrl: invoice.checkoutUrl,
        amountIdr: order.totalIdr,
        status: 'pending',
        expiresAt: invoice.expiresAt,
      });
    } catch {
      // Provider failures are retryable; the reserved stock stays held until
      // expiry. The caller returns `retryable: true` rather than a 500.
      return null;
    }
  }

  return {
    async getCart(userId) {
      const lines = await deps.repo.getCart(userId);
      return {
        lines,
        subtotalIdr: lines.reduce((sum, line) => sum + line.priceIdr * line.quantity, 0),
        totalWeightKg: lines.reduce(
          (sum, line) => sum + parseWeight(line.weightKg) * line.quantity,
          0,
        ),
      };
    },

    async addToCart(userId, productId, quantity) {
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new ValidationError('Invalid quantity', [
          { field: 'quantity', message: 'Must be a positive integer' },
        ]);
      }
      const product = await deps.repo.findProductForCheckout(productId);
      if (product === null) {
        throw new NotFoundError('Product not found or unavailable', 'PRODUCT_UNAVAILABLE');
      }
      if (product.stock < quantity) {
        throw new ConflictError('Insufficient stock', 'INSUFFICIENT_STOCK');
      }
      return deps.repo.upsertCartItem(userId, productId, quantity);
    },

    async updateCartItem(userId, productId, quantity) {
      if (!Number.isInteger(quantity) || quantity < 1) {
        throw new ValidationError('Invalid quantity', [
          { field: 'quantity', message: 'Must be a positive integer' },
        ]);
      }
      return deps.repo.upsertCartItem(userId, productId, quantity);
    },

    async removeFromCart(userId, productId) {
      return deps.repo.deleteCartItem(userId, productId);
    },

    async clearCart(userId) {
      await deps.repo.clearCart(userId);
    },

    async createCheckout(userId, input) {
      let provinceCode = input.provinceCode;
      let shippingRecipient = input.shippingRecipient;
      let shippingPhone = input.shippingPhone;
      let shippingAddress = input.shippingAddress;

      if (input.addressId !== undefined) {
        if (deps.resolveAddress === undefined) {
          throw new NotFoundError('Saved address not found', 'ADDRESS_NOT_FOUND');
        }
        const saved = await deps.resolveAddress(userId, input.addressId);
        if (saved === null) {
          throw new NotFoundError('Saved address not found', 'ADDRESS_NOT_FOUND');
        }
        provinceCode = provinceCode ?? saved.provinceCode;
        shippingRecipient = shippingRecipient ?? saved.shippingRecipient;
        shippingPhone = shippingPhone ?? saved.shippingPhone;
        shippingAddress = shippingAddress ?? saved.shippingAddress;
      }

      if (
        provinceCode === undefined ||
        shippingRecipient === undefined ||
        shippingPhone === undefined ||
        shippingAddress === undefined
      ) {
        throw new ValidationError('Shipping details are required', [
          {
            field: 'addressId',
            message:
              'Provide addressId or all of provinceCode, shippingRecipient, shippingPhone, shippingAddress',
          },
        ]);
      }

      const { lines, subtotalIdr, totalWeightKg } = await this.getCart(userId);
      if (lines.length === 0) {
        throw new ValidationError('Cart is empty', [
          { field: 'cart', message: 'Add an item first' },
        ]);
      }
      const zone = await deps.repo.findActiveShippingZone(provinceCode);
      if (zone === null) {
        throw new ValidationError('Shipping zone is unavailable', [
          { field: 'provinceCode', message: 'No active shipping zone for this province' },
        ]);
      }

      const isQuote =
        lines.some((line) => line.requiresQuote) || totalWeightKg > Number(zone.maxInstantWeightKg);
      const shippingIdr = isQuote
        ? 0
        : zone.baseRateIdr + zone.perKgRateIdr * Math.ceil(totalWeightKg);
      const totalIdr = subtotalIdr + shippingIdr;

      if (!isQuote) assertGatewayReady();

      const items = buildItems(lines);
      const id = generateId();
      const order: NewOrder = {
        id,
        orderNumber: orderNumber(),
        userId,
        checkoutMode: isQuote ? 'quote' : 'instant',
        status: isQuote ? 'awaiting_quote' : 'pending_payment',
        subtotalIdr,
        shippingIdr,
        discountIdr: 0,
        totalIdr,
        totalWeightKg: String(totalWeightKg),
        shippingZoneId: zone.id,
        shippingRecipient,
        shippingPhone,
        shippingAddress,
        taxNpwp: input.taxNpwp ?? null,
        customerNotes: input.customerNotes ?? null,
        adminQuoteNotes: null,
        stockReserved: !isQuote,
        idempotencyKey: input.idempotencyKey,
      };

      const created = isQuote
        ? await deps.repo.createOrder(
            order,
            items.map((item) => ({ ...item, orderId: id })),
          )
        : await deps.repo.createOrderWithStockReservation(
            order,
            items.map((item) => ({ ...item, orderId: id })),
          );
      if (isQuote) return { order: created, payment: null, retryable: false };

      const payment = await createInvoiceForOrder(created, input, items);
      return { order: created, payment, retryable: payment === null };
    },

    async retryPayment(userId, orderId) {
      const found = await deps.repo.findOrderForUser(userId, orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (found.order.status !== 'pending_payment') {
        throw new ConflictError('Order is not awaiting payment', 'INVALID_ORDER_STATE');
      }
      assertGatewayReady();
      const existing = await deps.repo.findPaymentByOrderId(orderId);
      if (existing !== null) return { order: found.order, payment: existing, retryable: false };

      const payment = await createInvoiceForOrder(
        found.order,
        {
          customerEmail: undefined,
          customerName: found.order.shippingRecipient,
        },
        found.items,
      );
      return { order: found.order, payment, retryable: payment === null };
    },

    async processWebhook(event) {
      const payment = await deps.repo.findPaymentByExternalInvoiceId(event.externalInvoiceId);
      if (payment === null) return;
      const target = event.type;
      if (payment.status === 'paid' || payment.status === target) return;

      await deps.repo.updatePaymentStatus(
        payment.id,
        target,
        event.type === 'paid' ? event.paidAt : null,
        event.raw,
      );
      const order = await deps.repo.findOrderById(payment.orderId);
      if (order === null) return;

      if (target === 'paid' && order.status !== 'paid') {
        await deps.repo.updateOrderStatus(order.id, 'paid');
        return;
      }
      if ((target === 'expired' || target === 'failed') && order.status === 'pending_payment') {
        await deps.repo.updateOrderStatus(order.id, target === 'expired' ? 'expired' : 'cancelled');
        if (order.stockReserved) await deps.repo.releaseStockForOrder(order.id);
      }
    },

    async listOrders(userId, query = {}) {
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      const tab = query.tab ?? 'all';
      const statuses = query.status !== undefined ? [query.status] : ORDER_TAB_STATUSES[tab];
      const cursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;

      const entries = await deps.repo.listOrdersForUser(userId, {
        ...(statuses !== undefined ? { statuses } : {}),
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });

      return buildCursorPage(
        entries.map((entry) => ({
          id: entry.order.id,
          createdAt: entry.order.createdAt,
          entry,
        })),
        limit,
        (row) => serializeOrder(row.entry),
        (row) => encodeCursor({ id: row.id, createdAt: row.createdAt }),
      );
    },

    async getOrder(userId, orderId) {
      const found = await deps.repo.findOrderForUser(userId, orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      return serializeOrder(found);
    },

    async cancelOrder(userId, orderId) {
      const found = await deps.repo.findOrderForUser(userId, orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (!CANCELLABLE_STATUSES.has(found.order.status)) {
        throw new ConflictError(
          'Only unpaid or awaiting-quote orders can be cancelled',
          'INVALID_ORDER_STATE',
        );
      }
      const updated = await deps.repo.cancelOrder(orderId, found.order.stockReserved);
      if (updated === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      const reloaded = await deps.repo.findOrderForUser(userId, orderId);
      return serializeOrder(reloaded ?? { order: updated, items: found.items, payment: null });
    },

    async completeOrder(userId, orderId) {
      const found = await deps.repo.findOrderForUser(userId, orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (found.order.status !== 'shipped') {
        throw new ConflictError(
          'Only shipped orders can be marked completed',
          'INVALID_ORDER_STATE',
        );
      }
      const updated = await deps.repo.updateOrderFulfillment(orderId, {
        status: 'completed',
        completedAt: found.order.completedAt ?? now(),
      });
      if (updated === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      return serializeOrder({ order: updated, items: found.items, payment: found.payment });
    },

    async approveQuote(actor, orderId, input) {
      assertAdminUser(actor);
      const order = await deps.repo.findOrderById(orderId);
      if (order === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (order.status !== 'awaiting_quote') {
        throw new ConflictError('Order is not awaiting a quote', 'INVALID_ORDER_STATE');
      }
      if (input.shippingIdr < 0 || input.discountIdr < 0) {
        throw new ValidationError('Invalid quote amounts', [
          { field: 'shippingIdr', message: 'Must be non-negative' },
        ]);
      }
      assertGatewayReady();

      const items = await deps.repo.findOrderItems(orderId);
      await deps.repo.reserveStockForOrder(
        orderId,
        items.map((item) => ({ productId: item.productId, quantity: item.quantity })),
      );
      const totalIdr = order.subtotalIdr + input.shippingIdr - input.discountIdr;
      await deps.repo.updateOrderTotals(orderId, {
        shippingIdr: input.shippingIdr,
        discountIdr: input.discountIdr,
        totalIdr,
      });
      const updated = await deps.repo.updateOrderStatus(
        orderId,
        'pending_payment',
        input.notes ?? null,
      );
      if (updated === null) throw new ConflictError('Order not found', 'INVALID_ORDER_STATE');

      const payment = await createInvoiceForOrder(
        updated,
        {
          customerName: updated.shippingRecipient,
        },
        items,
      );
      return { order: updated, payment, retryable: payment === null };
    },

    async listAdminOrders(actor, query) {
      assertAdminUser(actor);
      const statuses = query.status !== undefined ? [query.status] : ORDER_TAB_STATUSES[query.tab];
      const filters = {
        ...(statuses !== undefined ? { statuses } : {}),
        ...(query.checkoutMode !== undefined ? { checkoutMode: query.checkoutMode } : {}),
        ...(query.userId !== undefined ? { userId: query.userId } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: async ({ limit, offset }) => {
          const { items, total } = await deps.repo.listAdminOrdersOffset({
            limit,
            offset,
            ...filters,
          });
          return {
            total,
            items: items.map((entry) => ({
              id: entry.order.id,
              createdAt: entry.order.createdAt,
              entry,
            })),
          };
        },
        listCursor: async ({ limit, cursor }) => {
          const rows = await deps.repo.listAdminOrdersCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          });
          return rows.map((entry) => ({
            id: entry.order.id,
            createdAt: entry.order.createdAt,
            entry,
          }));
        },
        serialize: (row) => serializeAdminOrder(row.entry),
      });
    },

    async getAdminOrder(actor, orderId) {
      assertAdminUser(actor);
      const found = await deps.repo.findAdminOrderById(orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      return serializeAdminOrder(found);
    },

    async updateAdminOrderStatus(actor, orderId, input) {
      assertAdminUser(actor);
      const found = await deps.repo.findAdminOrderById(orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');

      const currentStatus = asOrderStatus(found.order.status);
      const allowedNext = ADMIN_ALLOWED_TRANSITIONS[currentStatus];
      if (!allowedNext.includes(input.status)) {
        throw new ConflictError(
          `Cannot transition order from "${currentStatus}" to "${input.status}"`,
          'INVALID_ORDER_STATE',
        );
      }

      if (input.status === 'shipped') {
        const resolvedCourier = input.shippingCourier ?? found.order.shippingCourier;
        if (resolvedCourier === null || resolvedCourier.trim().length === 0) {
          throw new ValidationError('Shipping courier is required when marking an order shipped', [
            { field: 'shippingCourier', message: 'Provide shippingCourier when status is shipped' },
          ]);
        }
      }

      if (input.status === 'cancelled') {
        const cancelled = await deps.repo.cancelOrder(
          orderId,
          found.order.stockReserved,
          input.notes !== undefined ? input.notes : undefined,
        );
        if (cancelled === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        const reloaded = await deps.repo.findAdminOrderById(orderId);
        return serializeAdminOrder(
          reloaded ?? {
            order: cancelled,
            items: found.items,
            payment: found.payment,
            customer: found.customer,
          },
        );
      }

      const timestamp = now();
      const updated = await deps.repo.updateOrderFulfillment(orderId, {
        status: input.status,
        ...(input.shippingCourier !== undefined ? { shippingCourier: input.shippingCourier } : {}),
        ...(input.trackingNumber !== undefined ? { trackingNumber: input.trackingNumber } : {}),
        ...(input.notes !== undefined ? { adminQuoteNotes: input.notes } : {}),
        ...(input.status === 'shipped' ? { shippedAt: found.order.shippedAt ?? timestamp } : {}),
        ...(input.status === 'completed'
          ? { completedAt: found.order.completedAt ?? timestamp }
          : {}),
      });
      if (updated === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');

      return serializeAdminOrder({
        order: updated,
        items: found.items,
        payment: found.payment,
        customer: found.customer,
      });
    },
  };
}
