import type {
  NewOrder,
  NewOrderItem,
  OrderRow,
  PaymentTransactionRow,
} from '@/db/schema/commerce.ts';
import { generateId } from '@/lib/auth/id.ts';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { AuthUser } from '@/types/app.ts';
import type { CartLine, CommerceRepository } from '@/types/commerce.types.ts';
import type { PaymentProvider, PaymentWebhookEvent } from '@/types/payment.types.ts';

const DEFAULT_INVOICE_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_ORDER_LIMIT = 50;

export interface CheckoutInput {
  readonly provinceCode: string;
  readonly shippingRecipient: string;
  readonly shippingPhone: string;
  readonly shippingAddress: string;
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
  listOrders(userId: string, limit?: number): Promise<readonly OrderRow[]>;
  getOrder(userId: string, orderId: string): Promise<OrderRow>;
  approveQuote(
    actor: AuthUser,
    orderId: string,
    input: QuoteApprovalInput,
  ): Promise<CheckoutResult>;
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
      const { lines, subtotalIdr, totalWeightKg } = await this.getCart(userId);
      if (lines.length === 0) {
        throw new ValidationError('Cart is empty', [
          { field: 'cart', message: 'Add an item first' },
        ]);
      }
      const zone = await deps.repo.findActiveShippingZone(input.provinceCode);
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
        shippingRecipient: input.shippingRecipient,
        shippingPhone: input.shippingPhone,
        shippingAddress: input.shippingAddress,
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

    async listOrders(userId, limit = DEFAULT_ORDER_LIMIT) {
      return deps.repo.listOrdersForUser(userId, limit);
    },

    async getOrder(userId, orderId) {
      const found = await deps.repo.findOrderForUser(userId, orderId);
      if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      return found.order;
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
  };
}
