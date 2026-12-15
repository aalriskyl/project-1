import type {
  CartItemRow,
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
  NewShippingZone,
  OrderItemRow,
  OrderRow,
  PaymentTransactionRow,
  ShippingZoneRow,
} from '@/db/schema/commerce.ts';
import type { DecodedCursor } from '@/lib/api/pagination.ts';
import type { CursorListParams, OffsetListParams, OffsetListResult } from '@/types/common.ts';

export interface CheckoutProduct {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly sku: string | null;
  readonly priceIdr: number;
  readonly stock: number;
  readonly requiresQuote: boolean;
  readonly weightKg: string | null;
  readonly isActive: boolean;
  readonly deletedAt: Date | null;
}

export interface CartLine {
  readonly productId: string;
  readonly slug: string;
  readonly name: string;
  readonly sku: string | null;
  readonly priceIdr: number;
  readonly quantity: number;
  readonly stock: number;
  readonly requiresQuote: boolean;
  /** `numeric` columns are returned as strings by postgres-js; the service parses this. */
  readonly weightKg: string | null;
}

export interface OrderWithItems {
  readonly order: OrderRow;
  readonly items: readonly OrderItemRow[];
  readonly payment: PaymentTransactionRow | null;
}

export interface AdminOrderCustomer {
  readonly id: string;
  readonly email: string | null;
  readonly name: string;
  readonly phone: string | null;
}

export interface AdminOrderWithItems extends OrderWithItems {
  readonly customer: AdminOrderCustomer | null;
}

export interface ListUserOrdersFilter {
  readonly statuses?: readonly string[];
  readonly limit: number;
  readonly cursor?: DecodedCursor;
}

export interface AdminOrdersFilter {
  readonly statuses?: readonly string[];
  readonly checkoutMode?: 'instant' | 'quote';
  readonly userId?: string;
  readonly query?: string;
  readonly createdFrom?: Date;
  readonly createdTo?: Date;
}

export interface UpdateOrderFulfillmentPatch {
  readonly status: string;
  readonly shippingCourier?: string | null;
  readonly trackingNumber?: string | null;
  readonly shippedAt?: Date | null;
  readonly completedAt?: Date | null;
  readonly adminQuoteNotes?: string | null;
  readonly updatedBy?: string | null;
}

export interface VoucherRedemptionRequest {
  readonly code: string;
  readonly now: Date;
}

export interface ApproveQuoteParams {
  readonly orderId: string;
  readonly shippingIdr: number;
  readonly discountIdr: number;
  readonly notes: string | null;
  readonly now: Date;
}

export interface ApplyPaymentWebhookParams {
  readonly externalInvoiceId: string;
  readonly targetStatus: 'paid' | 'expired' | 'failed';
  readonly paidAt: Date | null;
  readonly rawPayload: unknown;
  readonly now: Date;
}

export interface ListShippingZonesFilter {
  readonly isActive?: boolean;
  readonly query?: string;
}

export interface UpdateShippingZonePatch {
  readonly name?: string;
  readonly provinceCode?: string;
  readonly baseRateIdr?: number;
  readonly perKgRateIdr?: number;
  readonly maxInstantWeightKg?: string;
  readonly isActive?: boolean;
  readonly updatedBy?: string | null;
}

/** Data access only. All business rules live in the service layer. */
export interface CommerceRepository {
  getCart(userId: string): Promise<readonly CartLine[]>;
  upsertCartItem(userId: string, productId: string, quantity: number): Promise<CartLine>;
  updateExistingCartItem(
    userId: string,
    productId: string,
    quantity: number,
  ): Promise<CartLine | null>;
  deleteCartItem(userId: string, productId: string): Promise<boolean>;
  clearCart(userId: string): Promise<void>;

  findActiveShippingZone(provinceCode: string): Promise<ShippingZoneRow | null>;
  listShippingZones(filter?: ListShippingZonesFilter): Promise<readonly ShippingZoneRow[]>;
  findShippingZoneById(id: string): Promise<ShippingZoneRow | null>;
  createShippingZone(record: NewShippingZone): Promise<ShippingZoneRow>;
  updateShippingZone(id: string, patch: UpdateShippingZonePatch): Promise<ShippingZoneRow | null>;
  deleteShippingZone(id: string): Promise<boolean>;
  findProductForCheckout(productId: string): Promise<CheckoutProduct | null>;
  findUserEmailById(userId: string): Promise<string | null>;
  findOrderById(orderId: string): Promise<OrderRow | null>;
  findOrderByIdempotencyKey(userId: string, idempotencyKey: string): Promise<OrderWithItems | null>;

  /**
   * Single transaction: locks products ordered by ID, checks stock/active state,
   * optionally validates & redeems a voucher, decrements stock, inserts order + items,
   * and clears the user's cart.
   */
  createOrderWithStockReservation(
    order: NewOrder,
    items: readonly NewOrderItem[],
    voucher?: VoucherRedemptionRequest,
  ): Promise<OrderWithItems>;
  /**
   * Single transaction: verifies active products, optionally validates & redeems a voucher,
   * inserts quote order + items, and clears the user's cart.
   */
  createOrder(
    order: NewOrder,
    items: readonly NewOrderItem[],
    voucher?: VoucherRedemptionRequest,
  ): Promise<OrderWithItems>;

  insertPaymentTransaction(record: NewPaymentTransaction): Promise<PaymentTransactionRow>;
  findPaymentByExternalInvoiceId(externalInvoiceId: string): Promise<PaymentTransactionRow | null>;
  findPaymentByOrderId(orderId: string): Promise<PaymentTransactionRow | null>;
  /**
   * Locks the order row (`FOR UPDATE`), verifies it is still `pending_payment`, returns any
   * unexpired `pending` payment transaction if present, or expires stale `pending` rows and
   * returns the prior payment count for deterministic retry references.
   */
  preparePaymentRetry(
    orderId: string,
    now: Date,
  ): Promise<{
    readonly activePending: PaymentTransactionRow | null;
    readonly priorCount: number;
  }>;
  /**
   * Atomically locks payment + order rows, applies webhook transition without
   * regressing terminal/fulfilled orders, and releases stock & voucher on expiry/failure.
   */
  applyPaymentWebhook(params: ApplyPaymentWebhookParams): Promise<{
    readonly paidOrder?: OrderRow;
    readonly latePaymentOnClosedOrder?: { readonly orderId: string; readonly orderStatus: string };
  }>;

  findOrderItems(orderId: string): Promise<readonly OrderItemRow[]>;
  /**
   * Atomically locks the order (`awaiting_quote`), validates totals >= 0, locks & decrements
   * product stock, updates totals/status, and marks `stockReserved = true`.
   */
  approveQuoteOrder(params: ApproveQuoteParams): Promise<OrderWithItems>;
  /**
   * Atomically locks the order, verifies status in `allowedStatuses`, releases reserved stock
   * only when `stock_reserved = true`, releases voucher redemptions, expires pending payments,
   * and marks the order `cancelled`.
   */
  cancelOrder(
    orderId: string,
    allowedStatuses: readonly string[],
    adminQuoteNotes?: string | null,
  ): Promise<OrderRow | null>;
  updateOrderFulfillment(
    orderId: string,
    expectedStatuses: readonly string[],
    patch: UpdateOrderFulfillmentPatch,
  ): Promise<OrderRow | null>;
  /**
   * Expires overdue `pending_payment` orders (expired payment or orphaned retryable order)
   * using `FOR UPDATE SKIP LOCKED`, releasing reserved stock and voucher redemptions.
   */
  expireOverdueOrders(now: Date, orphanOrderTtlMs: number, batchLimit?: number): Promise<number>;

  findOrderForUser(userId: string, orderId: string): Promise<OrderWithItems | null>;
  listOrdersForUser(
    userId: string,
    filter: ListUserOrdersFilter,
  ): Promise<readonly OrderWithItems[]>;
  listOrdersForUserOffset(
    userId: string,
    filter: Omit<ListUserOrdersFilter, 'cursor'> & { readonly offset: number },
  ): Promise<OffsetListResult<OrderWithItems>>;

  findAdminOrderById(orderId: string): Promise<AdminOrderWithItems | null>;
  listAdminOrdersCursor(
    params: AdminOrdersFilter & CursorListParams,
  ): Promise<readonly AdminOrderWithItems[]>;
  listAdminOrdersOffset(
    params: AdminOrdersFilter & OffsetListParams,
  ): Promise<OffsetListResult<AdminOrderWithItems>>;
}

export type {
  CartItemRow,
  NewShippingZone,
  OrderItemRow,
  OrderRow,
  PaymentTransactionRow,
  ShippingZoneRow,
};
