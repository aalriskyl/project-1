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

export type PaymentSettlementEvent =
  | {
      readonly type: 'paid';
      readonly eventId: string;
      readonly externalInvoiceId: string;
      readonly idempotencyReference: string;
      readonly paidAt: Date;
      /** Authoritative invoice total/paid amount from the gateway when available. */
      readonly verifiedAmountIdr?: number;
      readonly raw: unknown;
      /** Additional verified invoice events from a multi-invoice gateway callback. */
      readonly additionalEvents?: readonly PaymentSettlementEvent[];
    }
  | {
      readonly type: 'expired' | 'failed';
      readonly eventId: string;
      readonly externalInvoiceId: string;
      readonly idempotencyReference: string;
      readonly raw: unknown;
      readonly additionalEvents?: readonly PaymentSettlementEvent[];
    };

export type PaymentWebhookEvent =
  | PaymentSettlementEvent
  | {
      readonly type: 'ignored';
      readonly reason: string;
      readonly raw: unknown;
    };

/**
 * Derives a provider-safe invoice number that stays unique across retry attempts.
 * First attempt (`idempotencyReference === orderId`) keeps `orderNumber` unchanged;
 * retries (`${orderId}:r1`, `:r2`, ...) append `-R1`, `-R2`, etc.
 */
export function resolveAttemptInvoiceNumber(
  orderNumber: string,
  idempotencyReference: string,
): string {
  const match = /:r(\d+)$/.exec(idempotencyReference);
  if (match === null || match[1] === undefined) {
    return orderNumber;
  }
  return `${orderNumber}-R${match[1]}`;
}

/**
 * Gateway boundary. The checkout service depends only on this interface, so
 * swapping the mock for paper.id (or another gateway) never touches commerce
 * business logic.
 */
export interface PaymentProvider {
  readonly name: string;
  createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult>;
  /**
   * Reads the authoritative invoice status from the gateway. Returns null when the gateway
   * confirms the invoice does not exist; throws `ServiceUnavailableError` when the status
   * cannot be determined, so callers never mistake an outage for an unpaid invoice.
   */
  getInvoiceStatus(externalInvoiceId: string): Promise<PaymentStatus | null>;
  /**
   * Returns null when the signature/token is invalid, unverified, or the payload is malformed.
   * Throws `ServiceUnavailableError` when the gateway is unreachable so the sender retries.
   */
  verifyWebhook(
    headers: Headers,
    rawBody: string,
    requestUrl?: string,
  ): Promise<PaymentWebhookEvent | null>;
  mapStatus(raw: string): PaymentStatus;
}
