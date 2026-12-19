import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { logger } from '@/lib/logging/logger.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import {
  type CreateInvoiceInput,
  type CreateInvoiceResult,
  type PaymentProvider,
  type PaymentSettlementEvent,
  type PaymentStatus,
  type PaymentWebhookEvent,
  resolveAttemptInvoiceNumber,
} from '@/types/payment.types.ts';

export const PAPER_STAGING_BASE_URL = 'https://open-api.stag-v2.paper.id';
export const PAPER_PRODUCTION_BASE_URL = 'https://open-api.paper.id';

const DEFAULT_TIMEOUT_MS = 10_000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1_000;
const WEBHOOK_TOKEN_HEADER = 'x-paper-webhook-token';
const WEBHOOK_TOKEN_QUERY_PARAM = 'token';
const FALLBACK_CUSTOMER_PHONE = '628000000000';

export type PaperFetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PaperPaymentProviderConfig {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly webhookSecret?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly fetchFn?: PaperFetchFn;
}

const StoreInvoiceResponseSchema = z.object({
  status_code: z.number().optional(),
  data: z.object({
    id: z.string().min(1),
    number: z.string().min(1),
    payper_url: z.string().min(1),
    payper_payment_method_url: z.string().min(1).optional(),
  }),
});

const SalesInvoiceDetailResponseSchema = z.object({
  data: z.object({
    number: z.string().optional(),
    amount_due: z.number().optional(),
    total_amount: z.number().optional(),
    totals: z
      .object({
        grandTotalUnformatted: z.number().optional(),
        amountDueUnformatted: z.number().optional(),
        paid: z.number().optional(),
      })
      .optional(),
    status: z.object({
      payment_status: z.string().min(1),
    }),
  }),
});

const InvoicePaidWebhookSchema = z.object({
  message: z.string().optional(),
  data: z.object({
    invoice: z.object({
      id: z.string().min(1),
      number: z.string().optional(),
      status: z.string().min(1),
      amount_due: z.number().optional(),
      updated_at: z.string().optional(),
    }),
  }),
});

const PaymentMethodDetailSchema = z.object({
  status: z.string().optional(),
  payment_status: z.string().optional(),
  paid_at: z.string().optional(),
  transaction_time: z.string().optional(),
});

const PaymentInWebhookSchema = z.object({
  transaction_id: z.string().optional(),
  ref_id: z.string().optional(),
  external_id: z.string().optional(),
  transaction_status: z.string().optional(),
  payment_info: z
    .object({
      method: z.string().optional(),
      status: z.string().optional(),
      bank_transfer: PaymentMethodDetailSchema.optional(),
      qris: PaymentMethodDetailSchema.optional(),
      ewallet: PaymentMethodDetailSchema.optional(),
      mitra_pembayaran_digital: PaymentMethodDetailSchema.optional(),
      credit_card: PaymentMethodDetailSchema.optional(),
      paper_usaha: PaymentMethodDetailSchema.optional(),
    })
    .optional(),
  additional_info: z
    .object({
      invoices: z
        .array(
          z.object({
            uuid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
            number: z.string().optional(),
          }),
        )
        .min(1)
        .max(50),
    })
    .optional(),
});

function tokensMatch(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Formats a Date as DD-MM-YYYY in Asia/Jakarta (WIB, UTC+7) per Paper.id's invoice API contract. */
function formatPaperDate(date: Date): string {
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  const dd = String(wib.getUTCDate()).padStart(2, '0');
  const mm = String(wib.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = String(wib.getUTCFullYear());
  return `${dd}-${mm}-${yyyy}`;
}

/** Paper.id frequently omits the scheme on `payper_url` / `payper_payment_method_url`. */
function normalizePayperUrl(raw: string): string {
  const trimmed = raw.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Paper.id returned a non-HTTP checkout URL');
  }
  return parsed.toString();
}

/** Parses ISO 8601 or Go-formatted Paper.id timestamps (e.g. `2025-06-18 05:21:16.529804427 +0700 WIB`). */
function parsePaperTimestamp(raw: string | undefined, fallback: Date): Date {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const direct = new Date(raw);
  if (!Number.isNaN(direct.getTime())) return direct;

  // Normalize Go `time.Time.String()` format: strip trailing zone label and trim fractional seconds to ms.
  const normalized = raw
    .trim()
    .replace(/\s+[A-Z]{2,5}$/, '')
    .replace(
      /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3})\d*)?\s+([+-]\d{2})(\d{2})$/,
      '$1T$2.$3$4:$5',
    )
    .replace('T', 'T')
    .replace(/\.\+/, '+')
    .replace(/\.-/, '-');
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

function normalizeCustomerPhone(phone: string | undefined): string {
  if (phone === undefined) return FALLBACK_CUSTOMER_PHONE;
  const cleaned = phone.trim();
  return cleaned.length >= 6 ? cleaned : FALLBACK_CUSTOMER_PHONE;
}

function mapPaperStatus(raw: string): PaymentStatus {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'paid' ||
    normalized === 'settled' ||
    normalized === 'settlement' ||
    normalized === 'success' ||
    normalized === 'completed'
  ) {
    return 'paid';
  }
  if (normalized === 'expired' || normalized === 'overdue') {
    return 'expired';
  }
  if (
    normalized === 'failed' ||
    normalized === 'failure' ||
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'void' ||
    normalized === 'rejected'
  ) {
    return 'failed';
  }
  return 'pending';
}

/**
 * Prefers the header because URLs are more likely to be recorded by intermediaries. The query
 * parameter exists because a Paper.id callback is registered as a plain URL.
 */
function extractWebhookToken(headers: Headers, requestUrl: string | undefined): string | undefined {
  const fromHeader = headers.get(WEBHOOK_TOKEN_HEADER);
  if (fromHeader !== null && fromHeader.length > 0) return fromHeader;
  if (requestUrl === undefined || !URL.canParse(requestUrl)) return undefined;
  const fromQuery = new URL(requestUrl).searchParams.get(WEBHOOK_TOKEN_QUERY_PARAM);
  return fromQuery !== null && fromQuery.length > 0 ? fromQuery : undefined;
}

interface ParsedPaperWebhook {
  readonly externalInvoiceId: string;
  readonly eventId: string;
  readonly claimedStatus: Exclude<PaymentStatus, 'pending'>;
  readonly paidAt?: Date;
}

type ParsedPaperWebhookResult =
  | { readonly kind: 'events'; readonly events: readonly ParsedPaperWebhook[] }
  | { readonly kind: 'ignored'; readonly reason: string };

function parsePaperWebhookPayload(parsed: unknown, fallbackNow: Date): ParsedPaperWebhookResult {
  const invoicePaid = InvoicePaidWebhookSchema.safeParse(parsed);
  if (invoicePaid.success) {
    const inv = invoicePaid.data.data.invoice;
    const mapped = mapPaperStatus(inv.status);
    if (mapped === 'pending') {
      return { kind: 'ignored', reason: 'non_terminal_invoice_status' };
    }
    if (mapped === 'paid' && inv.amount_due !== undefined && inv.amount_due > 0) {
      return { kind: 'ignored', reason: 'partial_payment_amount_due' };
    }
    return {
      kind: 'events',
      events: [
        {
          externalInvoiceId: inv.id,
          eventId: `paper_inv_${inv.id}_${inv.updated_at ?? mapped}`,
          claimedStatus: mapped,
          ...(mapped === 'paid'
            ? { paidAt: parsePaperTimestamp(inv.updated_at, fallbackNow) }
            : {}),
        },
      ],
    };
  }

  const paymentIn = PaymentInWebhookSchema.safeParse(parsed);
  if (paymentIn.success && paymentIn.data.additional_info !== undefined) {
    const invoices = paymentIn.data.additional_info.invoices;
    if (invoices.length === 0) {
      return { kind: 'ignored', reason: 'no_invoices_in_callback' };
    }

    const info = paymentIn.data.payment_info;
    const methodDetail =
      info?.bank_transfer ??
      info?.qris ??
      info?.ewallet ??
      info?.mitra_pembayaran_digital ??
      info?.credit_card ??
      info?.paper_usaha;

    const rawStatus =
      methodDetail?.status ??
      methodDetail?.payment_status ??
      info?.status ??
      paymentIn.data.transaction_status;

    if (rawStatus === undefined) {
      return { kind: 'ignored', reason: 'missing_payment_status' };
    }
    const mapped = mapPaperStatus(rawStatus);
    if (mapped === 'pending') {
      return { kind: 'ignored', reason: 'non_terminal_payment_status' };
    }

    const baseEventId =
      paymentIn.data.transaction_id ?? paymentIn.data.ref_id ?? paymentIn.data.external_id;
    const rawPaidAt = methodDetail?.paid_at ?? methodDetail?.transaction_time;
    const paidAt = mapped === 'paid' ? parsePaperTimestamp(rawPaidAt, fallbackNow) : undefined;

    return {
      kind: 'events',
      events: invoices.map((inv, idx) => ({
        externalInvoiceId: inv.uuid,
        eventId:
          baseEventId !== undefined
            ? invoices.length === 1
              ? baseEventId
              : `${baseEventId}:${idx}`
            : `paper_pay_${inv.uuid}_${mapped}`,
        claimedStatus: mapped,
        ...(paidAt !== undefined ? { paidAt } : {}),
      })),
    };
  }

  return { kind: 'ignored', reason: 'unhandled_callback_shape' };
}

/**
 * Paper.id Open API payment provider (`https://open-api-paper-id.readme.io/reference`).
 *
 * - Creates Sales Invoices via `POST /api/v1/store-invoice` using `client_id` & `client_secret` headers
 *   and returns the normalized PayPer checkout link (`payper_payment_method_url ?? payper_url`).
 * - Verifies incoming webhooks (both `Invoice Paid` and `Payment In` callback formats) using:
 *   1. Constant-time shared callback secret (`x-paper-webhook-token` header or `?token=` query param).
 *   2. Mandatory server-side status verification via `GET /api/v1/sales-invoices/{id}` because Paper.id
 *      does not sign webhook payloads with an HMAC header. When that lookup is inconclusive the
 *      webhook fails with 503 (not 401) so a genuine payment notification can be redelivered.
 */
export function createPaperPaymentProvider(config: PaperPaymentProviderConfig): PaymentProvider {
  const baseUrl = (config.baseUrl ?? PAPER_STAGING_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = config.now ?? (() => new Date());
  const fetchFn = config.fetchFn ?? fetch;

  function requireCredentials(): { readonly clientId: string; readonly clientSecret: string } {
    if (
      config.clientId === undefined ||
      config.clientId.length === 0 ||
      config.clientSecret === undefined ||
      config.clientSecret.length === 0
    ) {
      throw new ServiceUnavailableError(
        'paper.id payment provider is not configured',
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
      );
    }
    return { clientId: config.clientId, clientSecret: config.clientSecret };
  }

  async function fetchLiveInvoiceDetails(
    invoiceId: string,
    creds: { readonly clientId: string; readonly clientSecret: string },
  ): Promise<{ readonly status: PaymentStatus; readonly verifiedAmountIdr?: number } | null> {
    const unavailable = (details: Readonly<Record<string, unknown>>): ServiceUnavailableError => {
      logger.warn({ ...details, externalInvoiceId: invoiceId }, 'paper.id invoice lookup failed');
      return new ServiceUnavailableError('Payment status could not be confirmed; please retry');
    };

    if (!/^[A-Za-z0-9_-]{1,128}$/.test(invoiceId)) {
      logger.warn({ externalInvoiceId: invoiceId }, 'paper.id rejected malformed invoice id');
      return null;
    }

    let response: Response;
    let body: unknown;
    try {
      response = await fetchFn(
        `${baseUrl}/api/v1/sales-invoices/${encodeURIComponent(invoiceId)}`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      if (response.ok) {
        body = await response.json();
      } else {
        await response.body?.cancel();
      }
    } catch (err) {
      throw unavailable({ err });
    }

    if (response.status === 404) return null;
    if (!response.ok) throw unavailable({ status: response.status });

    const parsed = SalesInvoiceDetailResponseSchema.safeParse(body);
    if (!parsed.success) throw unavailable({ reason: 'unexpected_response_shape' });

    const data = parsed.data.data;
    const status = mapPaperStatus(data.status.payment_status);
    const amountDue = data.amount_due ?? data.totals?.amountDueUnformatted;
    if (status === 'paid' && amountDue !== undefined && amountDue > 0) {
      return { status: 'pending' };
    }
    const verifiedAmountIdr =
      data.totals?.paid ?? data.total_amount ?? data.totals?.grandTotalUnformatted;
    return {
      status,
      ...(verifiedAmountIdr !== undefined ? { verifiedAmountIdr } : {}),
    };
  }

  return {
    name: 'paper',

    async createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult> {
      const creds = requireCredentials();

      const lineItems =
        input.items !== undefined && input.items.length > 0
          ? input.items.map((item) => ({
              name: item.name,
              ...(item.sku !== undefined && item.sku !== null ? { code: item.sku } : {}),
              description: item.description ?? item.name,
              quantity: item.quantity,
              price: item.unitPriceIdr,
              discount: 0,
            }))
          : [
              {
                name: input.description,
                description: input.description,
                quantity: 1,
                price: input.amountIdr,
                discount: 0,
              },
            ];

      const invoiceNumber = resolveAttemptInvoiceNumber(
        input.orderNumber,
        input.idempotencyReference,
      );
      const payload: Record<string, unknown> = {
        invoice_date: formatPaperDate(now()),
        due_date: formatPaperDate(input.expiresAt),
        number: invoiceNumber,
        document_reference: input.orderNumber.slice(0, 25),
        customer: {
          id: input.customerId ?? input.orderId,
          name: input.customerName,
          email: input.customerEmail,
          phone: normalizeCustomerPhone(input.customerPhone),
          auto_create: true,
        },
        items: lineItems,
        generate_payment_link: true,
        send: {
          email: false,
          whatsapp: false,
          sms: false,
        },
        additional_info: {
          order_id: input.orderId,
          idempotency_reference: input.idempotencyReference,
        },
      };

      if (input.shippingIdr !== undefined && input.shippingIdr > 0) {
        payload['additional_fee'] = { delivery_fee: input.shippingIdr };
      }
      if (input.discountIdr !== undefined && input.discountIdr > 0) {
        payload['additional_discount'] = input.discountIdr;
        payload['additional_discount_type'] = 'amount';
      }

      const response = await fetchFn(`${baseUrl}/api/v1/store-invoice`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        await response.body?.cancel();
        throw new ServiceUnavailableError(
          `Paper.id create invoice failed with HTTP ${response.status}`,
          'SERVICE_UNAVAILABLE',
        );
      }

      const json: unknown = await response.json();
      const parsed = StoreInvoiceResponseSchema.safeParse(json);
      if (!parsed.success) {
        throw new Error('Paper.id create invoice returned an unexpected response shape');
      }

      const checkoutUrl = normalizePayperUrl(
        parsed.data.data.payper_payment_method_url ?? parsed.data.data.payper_url,
      );

      return {
        checkoutUrl,
        externalInvoiceId: parsed.data.data.id,
        idempotencyReference: input.idempotencyReference,
        expiresAt: input.expiresAt,
      };
    },

    async getInvoiceStatus(externalInvoiceId: string): Promise<PaymentStatus | null> {
      const live = await fetchLiveInvoiceDetails(externalInvoiceId, requireCredentials());
      return live === null ? null : live.status;
    },

    async verifyWebhook(
      headers: Headers,
      rawBody: string,
      requestUrl?: string,
    ): Promise<PaymentWebhookEvent | null> {
      if (
        config.clientId === undefined ||
        config.clientId.length === 0 ||
        config.clientSecret === undefined ||
        config.clientSecret.length === 0
      ) {
        return null;
      }

      // Fail closed if no webhook secret is configured so unauthenticated callers
      // cannot trigger outbound Paper.id invoice-status lookups.
      if (config.webhookSecret === undefined || config.webhookSecret.length === 0) {
        return null;
      }
      const providedToken = extractWebhookToken(headers, requestUrl);
      if (!tokensMatch(providedToken, config.webhookSecret)) {
        return null;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return null;
      }

      const parsedWebhook = parsePaperWebhookPayload(parsedJson, now());
      if (parsedWebhook.kind === 'ignored') {
        return { type: 'ignored', reason: parsedWebhook.reason, raw: parsedJson };
      }

      const creds = {
        clientId: config.clientId,
        clientSecret: config.clientSecret,
      };
      const verifiedEvents: PaymentSettlementEvent[] = [];

      for (const webhook of parsedWebhook.events) {
        const live = await fetchLiveInvoiceDetails(webhook.externalInvoiceId, creds);
        if (live === null) return null;

        if (live.status === 'pending') {
          // Authenticated callback arrived before Paper.id's GET endpoint reflected settlement
          // (read-after-write lag) or partial payment is still outstanding. Return 503 so
          // Paper.id retries without settling an unpaid order.
          throw new ServiceUnavailableError(
            'Payment status is not yet confirmed by the gateway; please retry',
          );
        }

        if (live.status !== webhook.claimedStatus) {
          return null;
        }

        if (webhook.claimedStatus === 'paid') {
          verifiedEvents.push({
            type: 'paid',
            eventId: webhook.eventId,
            externalInvoiceId: webhook.externalInvoiceId,
            idempotencyReference: webhook.externalInvoiceId,
            paidAt: webhook.paidAt ?? now(),
            ...(live.verifiedAmountIdr !== undefined
              ? { verifiedAmountIdr: live.verifiedAmountIdr }
              : {}),
            raw: parsedJson,
          });
        } else {
          verifiedEvents.push({
            type: webhook.claimedStatus,
            eventId: webhook.eventId,
            externalInvoiceId: webhook.externalInvoiceId,
            idempotencyReference: webhook.externalInvoiceId,
            raw: parsedJson,
          });
        }
      }

      const [primary, ...rest] = verifiedEvents;
      if (primary === undefined) {
        return { type: 'ignored', reason: 'no_verified_events', raw: parsedJson };
      }
      return rest.length > 0 ? { ...primary, additionalEvents: rest } : primary;
    },

    mapStatus: mapPaperStatus,
  };
}
