import type {
  CartItemRow,
  NewOrder,
  NewOrderItem,
  NewPaymentTransaction,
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
  readonly email: string;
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
}

/** Data access only. All business rules live in the service layer. */
export interface CommerceRepository {
  getCart(userId: string): Promise<readonly CartLine[]>;
  upsertCartItem(userId: string, productId: string, quantity: number): Promise<CartLine>;
  deleteCartItem(userId: string, productId: string): Promise<boolean>;
  clearCart(userId: string): Promise<void>;

  findActiveShippingZone(provinceCode: string): Promise<ShippingZoneRow | null>;
  findProductForCheckout(productId: string): Promise<CheckoutProduct | null>;
  findOrderById(orderId: string): Promise<OrderRow | null>;

  /**
   * Single transaction: locks products ordered by ID, checks stock/active state,
   * decrements stock, and inserts the order with its snapshot items.
   */
  createOrderWithStockReservation(
    order: NewOrder,
    items: readonly NewOrderItem[],
  ): Promise<OrderRow>;
  createOrder(order: NewOrder, items: readonly NewOrderItem[]): Promise<OrderRow>;

  insertPaymentTransaction(record: NewPaymentTransaction): Promise<PaymentTransactionRow>;
  findPaymentByExternalInvoiceId(externalInvoiceId: string): Promise<PaymentTransactionRow | null>;
  findPaymentByOrderId(orderId: string): Promise<PaymentTransactionRow | null>;
  updatePaymentStatus(
    id: string,
    status: PaymentTransactionRow['status'],
    paidAt: Date | null,
    rawPayload: unknown,
  ): Promise<void>;

  findOrderItems(orderId: string): Promise<readonly OrderItemRow[]>;
  updateOrderStatus(
    orderId: string,
    status: string,
    adminQuoteNotes?: string | null,
  ): Promise<OrderRow | null>;
  updateOrderTotals(
    orderId: string,
    totals: {
      readonly shippingIdr: number;
      readonly discountIdr: number;
      readonly totalIdr: number;
    },
  ): Promise<OrderRow | null>;
  reserveStockForOrder(
    orderId: string,
    items: readonly { readonly productId: string; readonly quantity: number }[],
  ): Promise<OrderRow>;
  releaseStockForOrder(orderId: string): Promise<void>;
  /** Atomically cancels an order, releases reserved stock when requested, and expires pending payments. */
  cancelOrder(
    orderId: string,
    releaseStock: boolean,
    adminQuoteNotes?: string | null,
  ): Promise<OrderRow | null>;
  updateOrderFulfillment(
    orderId: string,
    patch: UpdateOrderFulfillmentPatch,
  ): Promise<OrderRow | null>;

  findOrderForUser(userId: string, orderId: string): Promise<OrderWithItems | null>;
  listOrdersForUser(
    userId: string,
    filter: ListUserOrdersFilter,
  ): Promise<readonly OrderWithItems[]>;

  findAdminOrderById(orderId: string): Promise<AdminOrderWithItems | null>;
  listAdminOrdersCursor(
    params: AdminOrdersFilter & CursorListParams,
  ): Promise<readonly AdminOrderWithItems[]>;
  listAdminOrdersOffset(
    params: AdminOrdersFilter & OffsetListParams,
  ): Promise<OffsetListResult<AdminOrderWithItems>>;
}

export type { CartItemRow, OrderItemRow, OrderRow, PaymentTransactionRow, ShippingZoneRow };
