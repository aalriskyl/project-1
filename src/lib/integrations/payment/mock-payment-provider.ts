import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  type CreateInvoiceInput,
  type CreateInvoiceResult,
  type PaymentProvider,
  type PaymentStatus,
  type PaymentWebhookEvent,
  resolveAttemptInvoiceNumber,
} from '@/types/payment.types.ts';

export interface MockPaymentProviderConfig {
  readonly webhookToken: string;
  readonly baseUrl?: string;
  readonly now?: () => Date;
}

const WEBHOOK_TOKEN_HEADER = 'x-payment-webhook-token';

const WebhookBodySchema = z.object({
  eventId: z.string().min(1),
  type: z.enum(['paid', 'expired', 'failed']),
  externalInvoiceId: z.string().min(1),
  idempotencyReference: z.string().min(1),
  paidAt: z.iso.datetime().optional(),
});

function tokensMatch(actual: string | undefined, expected: string): boolean {
  if (actual === undefined) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Deterministic in-process gateway for tests and local development. It never
 * performs network I/O; the factory refuses to select it in production unless
 * PAYMENT_ALLOW_MOCK=true is set explicitly.
 */
export function createMockPaymentProvider(config: MockPaymentProviderConfig): PaymentProvider {
  const baseUrl = config.baseUrl ?? 'https://pay.mock.local';
  const now = config.now ?? (() => new Date());

  return {
    name: 'mock',

    async createInvoice(input: CreateInvoiceInput): Promise<CreateInvoiceResult> {
      const invoiceNumber = resolveAttemptInvoiceNumber(
        input.orderNumber,
        input.idempotencyReference,
      );
      const externalInvoiceId = `mock_${invoiceNumber}`;
      return {
        checkoutUrl: `${baseUrl}/invoice/${encodeURIComponent(externalInvoiceId)}`,
        externalInvoiceId,
        idempotencyReference: input.idempotencyReference,
        expiresAt: input.expiresAt,
      };
    },

    async getInvoiceStatus(): Promise<PaymentStatus | null> {
      // Mock invoices are only ever settled by an explicit mock webhook.
      return 'pending';
    },

    async verifyWebhook(headers: Headers, rawBody: string): Promise<PaymentWebhookEvent | null> {
      if (!tokensMatch(headers.get(WEBHOOK_TOKEN_HEADER) ?? undefined, config.webhookToken)) {
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return null;
      }
      const body = WebhookBodySchema.safeParse(parsed);
      if (!body.success) return null;

      const common = {
        eventId: body.data.eventId,
        externalInvoiceId: body.data.externalInvoiceId,
        idempotencyReference: body.data.idempotencyReference,
        raw: parsed,
      } as const;

      if (body.data.type === 'paid') {
        return {
          ...common,
          type: 'paid',
          paidAt: body.data.paidAt === undefined ? now() : new Date(body.data.paidAt),
        };
      }
      return { ...common, type: body.data.type };
    },

    mapStatus(raw: string): PaymentStatus {
      return raw === 'paid' || raw === 'expired' || raw === 'failed' ? raw : 'pending';
    },
  };
}
