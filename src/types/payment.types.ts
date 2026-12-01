export type PaymentStatus = 'pending' | 'paid' | 'expired' | 'failed';

export interface CreateInvoiceLineItem {
  readonly name: string;
  readonly description?: string;
  readonly sku?: string | null;
  readonly quantity: number;
  readonly unitPriceIdr: number;
}

export interface CreateInvoiceInput {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly amountIdr: number;
  readonly customerId?: string;
  readonly customerName: string;
  readonly customerEmail: string;
  readonly customerPhone?: string;
  readonly description: string;
  readonly shippingIdr?: number;
  readonly discountIdr?: number;
  readonly items?: readonly CreateInvoiceLineItem[];
  /** Stable provider-side idempotency key; the order ID. */
  readonly idempotencyReference: string;
  readonly expiresAt: Date;
}

export interface CreateInvoiceResult {
  readonly checkoutUrl: string;
  readonly externalInvoiceId: string;
  readonly idempotencyReference: string;
  readonly expiresAt: Date;
}

export type PaymentWebhookEvent =
  | {
      readonly type: 'paid';
      readonly eventId: string;
      readonly externalInvoiceId: string;
      readonly idempotencyReference: string;
      readonly paidAt: Date;
      readonly raw: unknown;
    }
  | {
      readonly type: 'expired' | 'failed';
      readonly eventId: string;
      readonly externalInvoiceId: string;
      readonly idempotencyReference: string;
      readonly raw: unknown;
    };

/**
 * Gateway boundary. The checkout service depends only on this interface, so
 * swapping the mock for paper.id (or another gateway) never touches commerce
 * business logic.
 */
export interface PaymentProvider {
  readonly name: string;
  createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult>;
  /** Returns null when the signature/token is invalid, unverified, or the payload is malformed. */
  verifyWebhook(
    headers: Headers,
    rawBody: string,
    requestUrl?: string,
  ): Promise<PaymentWebhookEvent | null>;
  mapStatus(raw: string): PaymentStatus;
}
