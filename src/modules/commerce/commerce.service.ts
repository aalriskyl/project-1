import type {
  NewOrder,
  NewOrderItem,
  OrderRow,
  PaymentTransactionRow,
  ShippingZoneRow,
} from '@/db/schema/commerce.ts';
import type { NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import {
  assertCursorOrPage,
  buildCursorPage,
  buildOffsetPage,
  type CursorPage,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  encodeCursor,
  paginateAdminList,
} from '@/lib/api/pagination.ts';
import { generateId } from '@/lib/auth/id.ts';
import { generateRandomCodeHex } from '@/lib/auth/crypto.ts';
import type { OrderLifecycleEventType } from '@/lib/integrations/email-templates.ts';
import { encryptOrderNotificationMail } from '@/lib/integrations/mail-outbox-crypto.ts';
import { logger } from '@/lib/logging/logger.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { isUniqueViolation } from '@/lib/shared/db-helpers.ts';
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
  type CheckoutResultDto,
  type CreateShippingZoneBody,
  type DeliveryMethod,
  type ListAdminOrdersQuery,
  type ListOrdersQuery,
  type ListShippingZonesQuery,
  ORDER_STATUSES,
  ORDER_TAB_STATUSES,
  type OrderStatus,
  type PublicOrder,
  type PublicShippingZone,
  type UpdateAdminOrderStatusBody,
  type UpdateShippingZoneBody,
} from '@/modules/commerce/commerce.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type {
  AdminOrderWithItems,
  CartLine,
  CommerceRepository,
  OrderWithItems,
  OverdueOrder,
} from '@/types/commerce.types.ts';
import type {
  PaymentProvider,
  PaymentSettlementEvent,
  PaymentStatus,
  PaymentWebhookEvent,
} from '@/types/payment.types.ts';

const DEFAULT_INVOICE_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_EXPIRY_BATCH_SIZE = 50;
/** Bounds simultaneous gateway lookups made by one expiry sweep. */
const EXPIRY_GATEWAY_CONCURRENCY = 5;
/** Must outlast the gateway timeout (10s) so a lease cannot lapse mid-request. */
const PAYMENT_ATTEMPT_LEASE_MS = 60_000;
const MOCK_PROVIDER_NAME = 'mock';
const DEFAULT_PICKUP_ADDRESS = 'Ambil di Tempat (Gudang Tsuzumi Japan)';
const MAX_CART_LINES = 50;
const DEFAULT_PICKUP_COURIER = 'Ambil di Tempat';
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

const PICKUP_ADMIN_ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly string[]>> = {
  awaiting_quote: ['cancelled'],
  pending_payment: ['cancelled'],
  paid: ['processing', 'shipped', 'completed', 'cancelled'],
  processing: ['shipped', 'completed', 'cancelled'],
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

function asDeliveryMethod(raw: string): DeliveryMethod {
  return raw === 'pickup' ? 'pickup' : 'truck_delivery';
}

function asPaymentStatus(raw: string): PaymentStatus {
  if (raw === 'paid' || raw === 'expired' || raw === 'failed') return raw;
  return 'pending';
}

function serializeShippingZone(row: ShippingZoneRow): PublicShippingZone {
  return {
    id: row.id,
    name: row.name,
    provinceCode: row.provinceCode,
    baseRateIdr: row.baseRateIdr,
    perKgRateIdr: row.perKgRateIdr,
    maxInstantWeightKg: row.maxInstantWeightKg,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function serializeOrder(entry: OrderWithItems): PublicOrder {
  const { order, items, payment } = entry;
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    userId: order.userId,
    checkoutMode: asCheckoutMode(order.checkoutMode),
    deliveryMethod: asDeliveryMethod(order.deliveryMethod),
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
    pickupScheduledAt:
      order.pickupScheduledAt !== null ? order.pickupScheduledAt.toISOString() : null,
    pickupNotes: order.pickupNotes,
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
  readonly deliveryMethod?: DeliveryMethod;
  readonly addressId?: string;
  readonly provinceCode?: string;
  readonly regencyCode?: string;
  readonly shippingRecipient?: string;
  readonly shippingPhone?: string;
  readonly shippingAddress?: string;
  readonly pickupScheduledAt?: Date;
  readonly pickupNotes?: string;
  readonly taxNpwp?: string;
  readonly customerNotes?: string;
  readonly idempotencyKey: string;
  readonly customerEmail?: string;
  readonly customerName?: string;
  readonly voucherCode?: string;
}

export type CheckoutResult = CheckoutResultDto;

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
  readonly enqueueMail?: (delivery: NewMailDelivery) => Promise<void>;
  readonly mailEncryptionKey?: string;
  readonly appPublicUrl?: string;
  readonly now?: () => Date;
  readonly invoiceTtlMs?: number;
  readonly auditRecorder?: AuditLogRecorder;
}

export interface CommerceService {
  getCart(
    userId: string,
  ): Promise<{ lines: CartLine[]; subtotalIdr: number; totalWeightKg: number }>;
  addToCart(userId: string, productId: string, quantity: number): Promise<CartLine>;
  updateCartItem(userId: string, productId: string, quantity: number): Promise<CartLine>;
  removeFromCart(userId: string, productId: string): Promise<boolean>;
  clearCart(userId: string): Promise<void>;
  createCheckout(userId: string, input: CheckoutInput): Promise<CheckoutResult>;
  retryPayment(userId: string, orderId: string): Promise<CheckoutResult>;
  processWebhook(event: PaymentWebhookEvent): Promise<void>;
  /**
   * Expires overdue unpaid orders after confirming with the gateway that no money was collected.
   * Orders found paid are marked paid; orders the gateway cannot confirm wait for the next sweep.
   */
  expireOverdueOrders(batchLimit?: number): Promise<number>;
  listOrders(userId: string, query?: Partial<ListOrdersQuery>): Promise<CursorPage<PublicOrder>>;
  getOrder(userId: string, orderId: string): Promise<PublicOrder>;
  cancelOrder(userId: string, orderId: string): Promise<PublicOrder>;
  completeOrder(userId: string, orderId: string): Promise<PublicOrder>;
  listPublicShippingZones(): Promise<PublicShippingZone[]>;
  listAdminShippingZones(
    actor: AuthUser,
    query?: Partial<ListShippingZonesQuery>,
  ): Promise<PublicShippingZone[]>;
  getAdminShippingZoneById(actor: AuthUser, id: string): Promise<PublicShippingZone>;
  createShippingZone(actor: AuthUser, input: CreateShippingZoneBody): Promise<PublicShippingZone>;
  updateShippingZone(
    actor: AuthUser,
    id: string,
    input: UpdateShippingZoneBody,
  ): Promise<PublicShippingZone>;
  deleteShippingZone(actor: AuthUser, id: string): Promise<void>;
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

/** Parses a 2-decimal kg weight string into exact integer centigrams to avoid IEEE-754 drift. */
function parseWeightCentigrams(raw: string | null): number {
  if (raw === null) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ValidationError('Stored product weight is invalid', [
      { field: 'weightKg', message: 'Expected a non-negative numeric value' },
    ]);
  }
  return Math.round(parsed * 100);
}

export function createCommerceService(deps: CommerceServiceDependencies): CommerceService {
  const now = deps.now ?? (() => new Date());
  const invoiceTtlMs = deps.invoiceTtlMs ?? DEFAULT_INVOICE_TTL_MS;
  const auditRecorder = deps.auditRecorder ?? noopAuditRecorder;
  const ORDER_MAIL_TTL_MS = 24 * 60 * 60 * 1_000;
  const inflightRetries = new Map<string, Promise<CheckoutResult>>();

  async function notifyOrderLifecycle(params: {
    readonly order: OrderRow;
    readonly event: OrderLifecycleEventType;
    readonly customerEmail?: string | null;
    readonly displayName?: string | null;
    readonly paymentUrl?: string;
    readonly shippingCourier?: string | null;
    readonly trackingNumber?: string | null;
    readonly notes?: string | null;
  }): Promise<void> {
    if (deps.enqueueMail === undefined || deps.mailEncryptionKey === undefined) {
      return;
    }

    try {
      const email =
        params.customerEmail !== undefined
          ? params.customerEmail
          : await deps.repo.findUserEmailById(params.order.userId);
      if (email === null || email.trim().length === 0) {
        return;
      }

      const baseUrl = deps.appPublicUrl ?? 'http://localhost:3001';
      const orderUrl = new URL(`/orders/${params.order.id}`, baseUrl).toString();
      const displayName =
        params.displayName !== undefined &&
        params.displayName !== null &&
        params.displayName.trim().length > 0
          ? params.displayName.trim()
          : params.order.shippingRecipient;

      const payload = await encryptOrderNotificationMail(
        {
          to: email,
          event: params.event,
          displayName,
          orderNumber: params.order.orderNumber,
          totalIdr: params.order.totalIdr,
          orderUrl,
          ...(params.paymentUrl !== undefined ? { paymentUrl: params.paymentUrl } : {}),
          ...(params.shippingCourier !== undefined &&
          params.shippingCourier !== null &&
          params.shippingCourier.trim().length > 0
            ? { shippingCourier: params.shippingCourier.trim() }
            : {}),
          ...(params.trackingNumber !== undefined &&
          params.trackingNumber !== null &&
          params.trackingNumber.trim().length > 0
            ? { trackingNumber: params.trackingNumber.trim() }
            : {}),
          ...(params.notes !== undefined && params.notes !== null && params.notes.trim().length > 0
            ? { notes: params.notes.trim() }
            : {}),
        },
        deps.mailEncryptionKey,
      );

      await deps.enqueueMail({
        id: generateId(),
        payload,
        expiresAt: new Date(now().getTime() + ORDER_MAIL_TTL_MS),
      });
    } catch {
      // Never fail an order state transition or log recipient PII if mail queueing fails.
      logger.warn(
        { orderId: params.order.id, event: params.event },
        'failed to enqueue order lifecycle email',
      );
    }
  }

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
    return `ORD-${date}-${generateRandomCodeHex(5)}`;
  }

  function buildItems(lines: readonly CartLine[]): readonly NewOrderItem[] {
    return lines.map((line) => {
      const weightCg = parseWeightCentigrams(line.weightKg);
      return {
        id: generateId(),
        orderId: '',
        productId: line.productId,
        productNameSnapshot: line.name,
        skuSnapshot: line.sku,
        unitPriceIdr: line.priceIdr,
        weightKgSnapshot: String(weightCg / 100),
        quantity: line.quantity,
        lineTotalIdr: line.priceIdr * line.quantity,
      };
    });
  }

  function serializeCheckoutResult(entry: OrderWithItems, retryable: boolean): CheckoutResult {
    const serialized = serializeOrder(entry);
    return {
      order: serialized,
      payment: serialized.payment,
      retryable,
    };
  }

  async function resolveInvoiceEmail(userId: string, overrideEmail?: string): Promise<string> {
    if (overrideEmail !== undefined && overrideEmail.trim().length > 0) {
      return overrideEmail.trim().toLowerCase();
    }
    const storedEmail = await deps.repo.findUserEmailById(userId);
    if (storedEmail !== null && storedEmail.trim().length > 0) {
      return storedEmail;
    }
    // Stable, RFC-valid fallback for phone-only WhatsApp accounts (never `.local`).
    const stableKey = userId.replaceAll('-', '').slice(0, 12);
    return `customer-${stableKey}@no-email.tsuzumijapan.com`;
  }

  function paymentLeaseExpiry(): Date {
    return new Date(now().getTime() + PAYMENT_ATTEMPT_LEASE_MS);
  }

  /** Callers must hold the order's payment lease (`attemptExpiresAt`), taken in the DB. */
  async function createInvoiceForOrder(
    order: OrderRow,
    attemptExpiresAt: Date,
    input: Pick<CheckoutInput, 'customerEmail' | 'customerName'>,
    items: readonly Pick<
      NewOrderItem,
      'productNameSnapshot' | 'skuSnapshot' | 'quantity' | 'unitPriceIdr'
    >[] = [],
    idempotencyReference: string = order.id,
  ): Promise<PaymentTransactionRow | null> {
    if (order.totalIdr <= 0) {
      return null;
    }
    let createdExternalInvoiceId: string | null = null;
    try {
      const customerEmail = await resolveInvoiceEmail(order.userId, input.customerEmail);
      const invoice = await deps.paymentProvider.createInvoice({
        orderId: order.id,
        orderNumber: order.orderNumber,
        amountIdr: order.totalIdr,
        customerId: order.userId,
        customerName: input.customerName ?? order.shippingRecipient,
        customerEmail,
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
        idempotencyReference,
        expiresAt: new Date(now().getTime() + invoiceTtlMs),
      });
      createdExternalInvoiceId = invoice.externalInvoiceId;

      const completed = await deps.repo.completePaymentAttempt(
        {
          id: generateId(),
          orderId: order.id,
          provider: deps.paymentProvider.name,
          externalInvoiceId: invoice.externalInvoiceId,
          idempotencyReference: invoice.idempotencyReference,
          checkoutUrl: invoice.checkoutUrl,
          amountIdr: order.totalIdr,
          status: 'pending',
          expiresAt: invoice.expiresAt,
        },
        attemptExpiresAt,
        now(),
      );
      if (completed.orderClosed === true) {
        logger.warn(
          { orderId: order.id, externalInvoiceId: invoice.externalInvoiceId },
          'order closed before payment invoice could be attached; recorded as expired',
        );
        return null;
      }
      return completed.payment;
    } catch (err) {
      if (createdExternalInvoiceId !== null) {
        logger.error(
          { err, orderId: order.id, externalInvoiceId: createdExternalInvoiceId },
          'payment invoice created at gateway but failed to persist locally; manual reconciliation may be required',
        );
      } else {
        logger.warn({ err, orderId: order.id }, 'payment invoice creation failed (retryable)');
      }
      try {
        await deps.repo.releasePaymentAttempt(order.id, attemptExpiresAt);
      } catch (releaseErr) {
        // The lease lapses on its own, so the customer can still retry shortly.
        logger.warn({ err: releaseErr, orderId: order.id }, 'payment lease release failed');
      }
      return null;
    }
  }

  async function applySettlementEvent(event: PaymentSettlementEvent): Promise<void> {
    const result = await deps.repo.applyPaymentWebhook({
      externalInvoiceId: event.externalInvoiceId,
      targetStatus: event.type,
      paidAt: event.type === 'paid' ? event.paidAt : null,
      ...(event.type === 'paid' && event.verifiedAmountIdr !== undefined
        ? { verifiedAmountIdr: event.verifiedAmountIdr }
        : {}),
      rawPayload: event.raw,
      now: now(),
    });
    if (result.unknownInvoice === true) {
      logger.error(
        {
          externalInvoiceId: event.externalInvoiceId,
          eventId: event.eventId,
          paymentStatus: event.type,
        },
        'payment webhook references an unknown invoice; manual reconciliation required',
      );
    }
    if (result.amountMismatch !== undefined) {
      logger.error(
        {
          orderId: result.amountMismatch.orderId,
          externalInvoiceId: event.externalInvoiceId,
          expectedAmountIdr: result.amountMismatch.expectedAmountIdr,
          verifiedAmountIdr: result.amountMismatch.verifiedAmountIdr,
        },
        'payment webhook verified amount is less than order invoice amount; refusing settlement',
      );
    }
    if (result.paidOrder !== undefined) {
      await notifyOrderLifecycle({
        order: result.paidOrder,
        event: 'payment_confirmed',
      });
    }
    if (result.latePaymentOnClosedOrder !== undefined) {
      logger.error(
        {
          orderId: result.latePaymentOnClosedOrder.orderId,
          orderStatus: result.latePaymentOnClosedOrder.orderStatus,
          externalInvoiceId: event.externalInvoiceId,
        },
        'received paid webhook for already closed order; manual refund review required',
      );
    }
  }

  async function applyPaymentEvent(event: PaymentWebhookEvent): Promise<void> {
    if (event.type === 'ignored') {
      return;
    }
    await applySettlementEvent(event);
    if (event.additionalEvents !== undefined) {
      for (const extra of event.additionalEvents) {
        await applySettlementEvent(extra);
      }
    }
  }

  /** Returns true only when the gateway confirms that none of the order's invoices were paid. */
  async function confirmOrderUnpaid(order: OverdueOrder): Promise<boolean> {
    for (const invoice of order.invoices) {
      if (invoice.provider === MOCK_PROVIDER_NAME) continue;
      if (invoice.provider !== deps.paymentProvider.name) {
        throw new ServiceUnavailableError(
          `Invoice belongs to payment provider "${invoice.provider}", which is not active`,
          'PAYMENT_PROVIDER_NOT_CONFIGURED',
        );
      }
      const status = await deps.paymentProvider.getInvoiceStatus(invoice.externalInvoiceId);
      if (status === 'paid') {
        logger.warn(
          { orderId: order.orderId, externalInvoiceId: invoice.externalInvoiceId },
          'overdue order was already paid at the gateway; applying missed payment',
        );
        await applyPaymentEvent({
          type: 'paid',
          eventId: `expiry_reconciliation_${invoice.externalInvoiceId}`,
          externalInvoiceId: invoice.externalInvoiceId,
          idempotencyReference: invoice.externalInvoiceId,
          paidAt: now(),
          raw: { source: 'expiry_reconciliation' },
        });
        return false;
      }
    }
    return true;
  }

  return {
    async getCart(userId) {
      const lines = [...(await deps.repo.getCart(userId))];
      const totalWeightCg = lines.reduce(
        (sum, line) => sum + parseWeightCentigrams(line.weightKg) * line.quantity,
        0,
      );
      return {
        lines,
        subtotalIdr: lines.reduce((sum, line) => sum + line.priceIdr * line.quantity, 0),
        totalWeightKg: totalWeightCg / 100,
      };
    },

    async addToCart(userId, productId, quantity) {
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
        throw new ValidationError('Invalid quantity', [
          { field: 'quantity', message: 'Must be an integer between 1 and 10000' },
        ]);
      }
      const product = await deps.repo.findProductForCheckout(productId);
      if (product === null) {
        throw new NotFoundError('Product not found or unavailable', 'PRODUCT_UNAVAILABLE');
      }
      if (product.stock < quantity) {
        throw new ConflictError('Insufficient stock', 'INSUFFICIENT_STOCK');
      }
      const existingCart = await deps.repo.getCart(userId);
      const alreadyInCart = existingCart.some((line) => line.productId === productId);
      if (!alreadyInCart && existingCart.length >= MAX_CART_LINES) {
        throw new ConflictError(
          `Cart cannot contain more than ${MAX_CART_LINES} distinct items`,
          'CONFLICT',
        );
      }
      return deps.repo.upsertCartItem(userId, productId, quantity);
    },

    async updateCartItem(userId, productId, quantity) {
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
        throw new ValidationError('Invalid quantity', [
          { field: 'quantity', message: 'Must be an integer between 1 and 10000' },
        ]);
      }
      const product = await deps.repo.findProductForCheckout(productId);
      if (product === null) {
        throw new NotFoundError('Product not found or unavailable', 'PRODUCT_UNAVAILABLE');
      }
      if (product.stock < quantity) {
        throw new ConflictError('Insufficient stock', 'INSUFFICIENT_STOCK');
      }
      const updated = await deps.repo.updateExistingCartItem(userId, productId, quantity);
      if (updated === null) {
        throw new NotFoundError('Cart item not found', 'RESOURCE_NOT_FOUND');
      }
      return updated;
    },

    async removeFromCart(userId, productId) {
      return deps.repo.deleteCartItem(userId, productId);
    },

    async clearCart(userId) {
      await deps.repo.clearCart(userId);
    },

    async createCheckout(userId, input) {
      const existingOrder = await deps.repo.findOrderByIdempotencyKey(userId, input.idempotencyKey);
      if (existingOrder !== null) {
        const needsPayment =
          existingOrder.order.status === 'pending_payment' && existingOrder.payment === null;
        return serializeCheckoutResult(existingOrder, needsPayment);
      }

      const deliveryMethod: DeliveryMethod = input.deliveryMethod ?? 'truck_delivery';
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
        // Saved address province & street are authoritative so a client cannot pair a
        // distant saved address with a cheaper provinceCode to bypass shipping/RFQ rules.
        provinceCode = saved.provinceCode;
        shippingAddress = saved.shippingAddress;
        shippingRecipient = shippingRecipient ?? saved.shippingRecipient;
        shippingPhone = shippingPhone ?? saved.shippingPhone;
      }

      if (deliveryMethod === 'pickup') {
        if (shippingRecipient === undefined || shippingPhone === undefined) {
          throw new ValidationError('Pickup contact details are required', [
            {
              field: 'shippingRecipient',
              message: 'Provide addressId or both shippingRecipient and shippingPhone for pickup',
            },
          ]);
        }
        shippingAddress = shippingAddress ?? DEFAULT_PICKUP_ADDRESS;
      } else if (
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

      const { lines, subtotalIdr } = await this.getCart(userId);
      if (lines.length === 0) {
        throw new ValidationError('Cart is empty', [
          { field: 'cart', message: 'Add an item first' },
        ]);
      }

      const totalWeightCg = lines.reduce(
        (sum, line) => sum + parseWeightCentigrams(line.weightKg) * line.quantity,
        0,
      );

      let isQuote: boolean;
      let shippingZoneId: string | null = null;
      let shippingIdr = 0;

      if (deliveryMethod === 'pickup') {
        isQuote = lines.some((line) => line.requiresQuote);
      } else {
        const zone = await deps.repo.findActiveShippingZone(provinceCode ?? '');
        if (zone === null) {
          // Province outside instant internal-truck coverage routes automatically to admin RFQ quote.
          isQuote = true;
        } else {
          isQuote =
            lines.some((line) => line.requiresQuote) ||
            totalWeightCg > parseWeightCentigrams(zone.maxInstantWeightKg);
          shippingZoneId = zone.id;
          shippingIdr = isQuote
            ? 0
            : zone.baseRateIdr + zone.perKgRateIdr * Math.ceil(totalWeightCg / 100);
        }
      }

      const totalIdr = subtotalIdr + shippingIdr;

      if (!isQuote && totalIdr > 0) assertGatewayReady();

      const items = buildItems(lines);
      const id = generateId();
      const attemptExpiresAt = paymentLeaseExpiry();
      const order: NewOrder = {
        id,
        orderNumber: orderNumber(),
        userId,
        checkoutMode: isQuote ? 'quote' : 'instant',
        deliveryMethod,
        status: isQuote ? 'awaiting_quote' : 'pending_payment',
        subtotalIdr,
        shippingIdr,
        discountIdr: 0,
        totalIdr,
        totalWeightKg: (totalWeightCg / 100).toFixed(2),
        shippingZoneId,
        shippingRecipient,
        shippingPhone,
        shippingAddress,
        pickupScheduledAt: deliveryMethod === 'pickup' ? (input.pickupScheduledAt ?? null) : null,
        pickupNotes: deliveryMethod === 'pickup' ? (input.pickupNotes ?? null) : null,
        taxNpwp: input.taxNpwp ?? null,
        customerNotes: input.customerNotes ?? null,
        adminQuoteNotes: null,
        stockReserved: !isQuote,
        idempotencyKey: input.idempotencyKey,
        paymentAttemptExpiresAt: isQuote ? null : attemptExpiresAt,
      };
      const voucherReq =
        input.voucherCode !== undefined
          ? {
              code: input.voucherCode,
              now: now(),
            }
          : undefined;

      let created: OrderWithItems;
      try {
        created = isQuote
          ? await deps.repo.createOrder(
              order,
              items.map((item) => ({ ...item, orderId: id })),
              voucherReq,
            )
          : await deps.repo.createOrderWithStockReservation(
              order,
              items.map((item) => ({ ...item, orderId: id })),
              voucherReq,
            );
      } catch (err) {
        if (isUniqueViolation(err)) {
          const replay = await deps.repo.findOrderByIdempotencyKey(userId, input.idempotencyKey);
          if (replay !== null) {
            return serializeCheckoutResult(
              replay,
              replay.order.status === 'pending_payment' && replay.payment === null,
            );
          }
        }
        throw err;
      }

      if (isQuote || created.order.status === 'paid') {
        return serializeCheckoutResult(created, false);
      }

      const payment = await createInvoiceForOrder(
        created.order,
        attemptExpiresAt,
        input,
        created.items,
      );
      return serializeCheckoutResult({ ...created, payment }, payment === null);
    },

    async retryPayment(userId, orderId) {
      const flightKey = `${userId}:${orderId}`;
      const existingFlight = inflightRetries.get(flightKey);
      if (existingFlight !== undefined) {
        return existingFlight;
      }

      const task = (async (): Promise<CheckoutResult> => {
        const found = await deps.repo.findOrderForUser(userId, orderId);
        if (found === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        if (found.order.status !== 'pending_payment') {
          throw new ConflictError('Order is not awaiting payment', 'INVALID_ORDER_STATE');
        }
        assertGatewayReady();

        const attemptExpiresAt = paymentLeaseExpiry();
        const { activePending, priorCount } = await deps.repo.preparePaymentRetry(
          orderId,
          now(),
          attemptExpiresAt,
        );
        if (activePending !== null) {
          return serializeCheckoutResult({ ...found, payment: activePending }, false);
        }

        const attemptRef = priorCount === 0 ? found.order.id : `${found.order.id}:r${priorCount}`;
        const payment = await createInvoiceForOrder(
          found.order,
          attemptExpiresAt,
          {
            customerName: found.order.shippingRecipient,
          },
          found.items,
          attemptRef,
        );
        return serializeCheckoutResult({ ...found, payment }, payment === null);
      })().finally(() => {
        inflightRetries.delete(flightKey);
      });

      inflightRetries.set(flightKey, task);
      return task;
    },

    async processWebhook(event) {
      await applyPaymentEvent(event);
    },

    async expireOverdueOrders(batchLimit = DEFAULT_EXPIRY_BATCH_SIZE): Promise<number> {
      const overdue = await deps.repo.listOverdueOrders(now(), invoiceTtlMs, batchLimit);
      const unpaidOrderIds: string[] = [];
      const deferredOrderIds: string[] = [];
      let lastError: unknown;

      // Gateway calls stay outside the expiry transaction so no row locks are held meanwhile.
      for (let i = 0; i < overdue.length; i += EXPIRY_GATEWAY_CONCURRENCY) {
        const chunk = overdue.slice(i, i + EXPIRY_GATEWAY_CONCURRENCY);
        await Promise.all(
          chunk.map(async (order) => {
            try {
              if (await confirmOrderUnpaid(order)) unpaidOrderIds.push(order.orderId);
            } catch (err) {
              lastError = err;
              deferredOrderIds.push(order.orderId);
            }
          }),
        );
      }

      if (deferredOrderIds.length > 0) {
        logger.error(
          { err: lastError, orderIds: deferredOrderIds },
          'order expiry deferred: payment status could not be confirmed with the gateway',
        );
      }
      return deps.repo.expireOverdueOrders(now(), invoiceTtlMs, unpaidOrderIds);
    },

    async listOrders(userId, query = {}) {
      assertCursorOrPage(query);
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      const tab = query.tab ?? 'all';
      const statuses = query.status !== undefined ? [query.status] : ORDER_TAB_STATUSES[tab];

      if (query.page !== undefined) {
        const offset = (query.page - 1) * limit;
        const { items, total } = await deps.repo.listOrdersForUserOffset(userId, {
          ...(statuses !== undefined ? { statuses } : {}),
          limit,
          offset,
        });
        return buildOffsetPage(items.map(serializeOrder), total, query.page, limit);
      }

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
      const updated = await deps.repo.cancelOrder(
        orderId,
        [...CANCELLABLE_STATUSES],
        undefined,
        now(),
      );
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
      const updated = await deps.repo.updateOrderFulfillment(orderId, ['shipped'], {
        status: 'completed',
        completedAt: found.order.completedAt ?? now(),
      });
      if (updated === null) {
        throw new ConflictError(
          'Only shipped orders can be marked completed',
          'INVALID_ORDER_STATE',
        );
      }
      await notifyOrderLifecycle({
        order: updated,
        event: 'completed',
      });
      return serializeOrder({ order: updated, items: found.items, payment: found.payment });
    },

    async listPublicShippingZones() {
      const zones = await deps.repo.listShippingZones({ isActive: true });
      return zones.map(serializeShippingZone);
    },

    async listAdminShippingZones(actor, query = {}) {
      assertAdminUser(actor);
      const zones = await deps.repo.listShippingZones({
        ...(query.isActive !== undefined ? { isActive: query.isActive } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
      });
      return zones.map(serializeShippingZone);
    },

    async getAdminShippingZoneById(actor, id) {
      assertAdminUser(actor);
      const found = await deps.repo.findShippingZoneById(id);
      if (found === null) {
        throw new NotFoundError('Shipping zone not found', 'SHIPPING_ZONE_NOT_FOUND');
      }
      return serializeShippingZone(found);
    },

    async createShippingZone(actor, input) {
      assertAdminUser(actor);
      const timestamp = now();
      const created = await deps.repo.createShippingZone({
        id: generateId(),
        name: input.name,
        provinceCode: input.provinceCode,
        baseRateIdr: input.baseRateIdr,
        perKgRateIdr: input.perKgRateIdr,
        maxInstantWeightKg: input.maxInstantWeightKg.toFixed(2),
        isActive: input.isActive,
        createdAt: timestamp,
        updatedAt: timestamp,
        createdBy: actor.id,
        updatedBy: actor.id,
      });
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'shipping_zones',
        resourceId: created.id,
        resourceLabel: `${created.name} (${created.provinceCode})`,
      });
      return serializeShippingZone(created);
    },

    async updateShippingZone(actor, id, input) {
      assertAdminUser(actor);
      const before = await deps.repo.findShippingZoneById(id);
      const updated = await deps.repo.updateShippingZone(id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.provinceCode !== undefined ? { provinceCode: input.provinceCode } : {}),
        ...(input.baseRateIdr !== undefined ? { baseRateIdr: input.baseRateIdr } : {}),
        ...(input.perKgRateIdr !== undefined ? { perKgRateIdr: input.perKgRateIdr } : {}),
        ...(input.maxInstantWeightKg !== undefined
          ? { maxInstantWeightKg: input.maxInstantWeightKg.toFixed(2) }
          : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        updatedBy: actor.id,
      });
      if (updated === null) {
        throw new NotFoundError('Shipping zone not found', 'SHIPPING_ZONE_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'shipping_zones',
        resourceId: updated.id,
        resourceLabel: `${updated.name} (${updated.provinceCode})`,
        changes: before !== null ? computeAuditDiff(before, updated) : null,
      });
      return serializeShippingZone(updated);
    },

    async deleteShippingZone(actor, id) {
      assertAdminUser(actor);
      const before = await deps.repo.findShippingZoneById(id);
      const deleted = await deps.repo.deleteShippingZone(id);
      if (!deleted) {
        throw new NotFoundError('Shipping zone not found', 'SHIPPING_ZONE_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'shipping_zones',
        resourceId: id,
        resourceLabel: before !== null ? `${before.name} (${before.provinceCode})` : null,
      });
    },

    async approveQuote(actor, orderId, input) {
      assertAdminUser(actor);
      if (input.shippingIdr < 0 || input.discountIdr < 0) {
        throw new ValidationError('Invalid quote amounts', [
          { field: 'shippingIdr', message: 'Must be non-negative' },
        ]);
      }
      const existing = await deps.repo.findOrderById(orderId);
      if (existing === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      if (existing.status !== 'awaiting_quote') {
        throw new ConflictError('Order is not awaiting a quote', 'INVALID_ORDER_STATE');
      }
      const projectedTotal =
        existing.subtotalIdr + input.shippingIdr - existing.discountIdr - input.discountIdr;
      if (projectedTotal < 0) {
        throw new ValidationError('Discount cannot exceed subtotal plus shipping', [
          { field: 'discountIdr', message: 'Discount exceeds subtotal plus shipping' },
        ]);
      }
      if (projectedTotal > 0) assertGatewayReady();

      const attemptExpiresAt = paymentLeaseExpiry();
      const approved = await deps.repo.approveQuoteOrder({
        orderId,
        shippingIdr: input.shippingIdr,
        discountIdr: input.discountIdr,
        notes: input.notes ?? null,
        now: now(),
        paymentAttemptExpiresAt: attemptExpiresAt,
      });

      await auditRecorder.record({
        actor,
        action: 'approve_quote',
        resource: 'orders',
        resourceId: approved.order.id,
        resourceLabel: approved.order.orderNumber,
        changes: computeAuditDiff(existing, approved.order),
      });

      if (approved.order.status === 'paid') {
        await notifyOrderLifecycle({
          order: approved.order,
          event: 'payment_confirmed',
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        });
        return serializeCheckoutResult(approved, false);
      }

      const payment = await createInvoiceForOrder(
        approved.order,
        attemptExpiresAt,
        {
          customerName: approved.order.shippingRecipient,
        },
        approved.items,
      );
      await notifyOrderLifecycle({
        order: approved.order,
        event: 'quote_approved',
        ...(payment !== null ? { paymentUrl: payment.checkoutUrl } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      });
      return serializeCheckoutResult({ ...approved, payment }, payment === null);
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
      const deliveryMethod = asDeliveryMethod(found.order.deliveryMethod);
      const allowedNext =
        deliveryMethod === 'pickup'
          ? PICKUP_ADMIN_ALLOWED_TRANSITIONS[currentStatus]
          : ADMIN_ALLOWED_TRANSITIONS[currentStatus];
      if (!allowedNext.includes(input.status)) {
        throw new ConflictError(
          `Cannot transition order from "${currentStatus}" to "${input.status}"`,
          'INVALID_ORDER_STATE',
        );
      }

      let effectiveShippingCourier = input.shippingCourier;
      if (input.status === 'shipped') {
        const resolvedCourier = input.shippingCourier ?? found.order.shippingCourier;
        if (resolvedCourier === null || resolvedCourier.trim().length === 0) {
          if (deliveryMethod === 'pickup') {
            effectiveShippingCourier = DEFAULT_PICKUP_COURIER;
          } else {
            throw new ValidationError(
              'Shipping courier is required when marking a truck delivery order shipped',
              [
                {
                  field: 'shippingCourier',
                  message:
                    'Provide shippingCourier (e.g. truck plate / driver) when status is shipped',
                },
              ],
            );
          }
        }
      }

      if (input.status === 'cancelled') {
        const cancelled = await deps.repo.cancelOrder(
          orderId,
          [currentStatus],
          input.notes !== undefined ? input.notes : undefined,
          now(),
        );
        if (cancelled === null) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
        await notifyOrderLifecycle({
          order: cancelled,
          event: 'cancelled',
          ...(found.customer !== null ? { customerEmail: found.customer.email } : {}),
          ...(found.customer !== null ? { displayName: found.customer.name } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        });
        const reloaded = await deps.repo.findAdminOrderById(orderId);
        await auditRecorder.record({
          actor,
          action: 'cancel',
          resource: 'orders',
          resourceId: cancelled.id,
          resourceLabel: cancelled.orderNumber,
          changes: computeAuditDiff(found.order, cancelled),
        });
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
      const updated = await deps.repo.updateOrderFulfillment(orderId, [currentStatus], {
        status: input.status,
        ...(effectiveShippingCourier !== undefined
          ? { shippingCourier: effectiveShippingCourier }
          : {}),
        ...(input.trackingNumber !== undefined ? { trackingNumber: input.trackingNumber } : {}),
        ...(input.notes !== undefined ? { adminQuoteNotes: input.notes } : {}),
        ...(input.status === 'shipped' ? { shippedAt: found.order.shippedAt ?? timestamp } : {}),
        ...(input.status === 'completed'
          ? { completedAt: found.order.completedAt ?? timestamp }
          : {}),
        updatedBy: actor.id,
      });
      if (updated === null) {
        throw new ConflictError(
          'Order status changed concurrently; please refresh and retry',
          'INVALID_ORDER_STATE',
        );
      }

      await auditRecorder.record({
        actor,
        action: 'update_status',
        resource: 'orders',
        resourceId: updated.id,
        resourceLabel: updated.orderNumber,
        changes: computeAuditDiff(found.order, updated),
      });

      if (
        input.status === 'processing' ||
        input.status === 'shipped' ||
        input.status === 'completed' ||
        input.status === 'refunded'
      ) {
        await notifyOrderLifecycle({
          order: updated,
          event: input.status,
          ...(found.customer !== null ? { customerEmail: found.customer.email } : {}),
          ...(found.customer !== null ? { displayName: found.customer.name } : {}),
          shippingCourier: updated.shippingCourier,
          trackingNumber: updated.trackingNumber,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        });
      }

      return serializeAdminOrder({
        order: updated,
        items: found.items,
        payment: found.payment,
        customer: found.customer,
      });
    },
  };
}
