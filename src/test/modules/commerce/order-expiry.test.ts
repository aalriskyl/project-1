import { describe, expect, test } from 'bun:test';
import type { NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import { generateId } from '@/lib/auth/id.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';
import type { PaymentProvider, PaymentStatus } from '@/types/payment.types.ts';

const USER = '01a00000000000000000000001';
const INVOICE_TTL_MS = 60_000;
const INITIAL_STOCK = 10;

type GatewayAnswer = PaymentStatus | null | 'outage';

async function setup(providerName = 'paper') {
  let clockMs = new Date('2026-12-16T00:00:00.000Z').getTime();
  const now = () => new Date(clockMs);
  const state = createInMemoryCommerceState();
  const productId = generateId();
  state.products.set(productId, {
    id: productId,
    name: 'Genset',
    slug: 'genset',
    sku: 'GENS-1',
    priceIdr: 50_000,
    stock: INITIAL_STOCK,
    requiresQuote: false,
    weightKg: '10.00',
    isActive: true,
    deletedAt: null,
  });

  const answers = new Map<string, GatewayAnswer>();
  const lookups: string[] = [];
  let invoiceSeq = 0;
  const base = createMockPaymentProvider({ webhookToken: 'unused-in-this-suite', now });
  const paymentProvider: PaymentProvider = {
    ...base,
    name: providerName,
    async createInvoice(input) {
      invoiceSeq += 1;
      return { ...(await base.createInvoice(input)), externalInvoiceId: `inv-${invoiceSeq}` };
    },
    async getInvoiceStatus(externalInvoiceId) {
      lookups.push(externalInvoiceId);
      const answer = answers.get(externalInvoiceId);
      if (answer === 'outage') throw new ServiceUnavailableError('gateway down');
      return answer ?? 'pending';
    },
  };

  const mails: NewMailDelivery[] = [];
  const service = createCommerceService({
    repo: createInMemoryCommerceRepository(state),
    paymentProvider,
    now,
    invoiceTtlMs: INVOICE_TTL_MS,
    enqueueMail: (mail) => {
      mails.push(mail);
      return Promise.resolve();
    },
  });

  return {
    state,
    service,
    answers,
    lookups,
    stock: () => state.products.get(productId)?.stock,
    status: (orderId: string) => state.orders.get(orderId)?.status,
    advance: (ms: number) => {
      clockMs += ms;
    },
    async placeOrder(key: string): Promise<string> {
      await service.addToCart(USER, productId, 1);
      const { order } = await service.createCheckout(USER, {
        deliveryMethod: 'pickup',
        shippingRecipient: 'Buyer',
        shippingPhone: '+628100000000',
        idempotencyKey: key,
      });
      return order.id;
    },
  };
}

describe('order expiry confirms payment status with the gateway first', () => {
  test('expires the order and releases stock when the gateway confirms it is unpaid', async () => {
    const env = await setup();
    const orderId = await env.placeOrder('unpaid');
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(1);
    expect(env.lookups).toEqual(['inv-1']);
    expect(env.status(orderId)).toBe('expired');
    expect(env.stock()).toBe(INITIAL_STOCK);
  });

  test('marks an overdue order paid when its webhook was missed', async () => {
    const env = await setup();
    const orderId = await env.placeOrder('missed-webhook');
    env.answers.set('inv-1', 'paid');
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(0);
    expect(env.status(orderId)).toBe('paid');
    expect(env.stock()).toBe(INITIAL_STOCK - 1);
  });

  test('defers only the orders whose status is unknown, then expires them after recovery', async () => {
    const env = await setup();
    const unknownId = await env.placeOrder('outage');
    const unpaidId = await env.placeOrder('reachable');
    env.answers.set('inv-1', 'outage');
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(1);
    expect(env.status(unknownId)).toBe('pending_payment');
    expect(env.status(unpaidId)).toBe('expired');
    expect(env.stock()).toBe(INITIAL_STOCK - 1);

    env.answers.set('inv-1', 'pending');
    expect(await env.service.expireOverdueOrders()).toBe(1);
    expect(env.status(unknownId)).toBe('expired');
    expect(env.stock()).toBe(INITIAL_STOCK);
  });

  test('detects payment on an older invoice that a retry superseded', async () => {
    const env = await setup();
    const orderId = await env.placeOrder('retried');
    env.advance(INVOICE_TTL_MS * 2);
    await env.service.retryPayment(USER, orderId);
    env.answers.set('inv-1', 'paid');
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(0);
    expect(env.status(orderId)).toBe('paid');
  });

  test('expires an order whose invoice does not exist at the gateway', async () => {
    const env = await setup();
    const orderId = await env.placeOrder('missing-invoice');
    env.answers.set('inv-1', null);
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(1);
    expect(env.status(orderId)).toBe('expired');
  });

  test('defers invoices issued by a provider that is no longer active', async () => {
    const env = await setup();
    const orderId = await env.placeOrder('other-provider');
    for (const [id, payment] of env.state.payments) {
      env.state.payments.set(id, { ...payment, provider: 'previous-gateway' });
    }
    env.advance(INVOICE_TTL_MS * 2);

    expect(await env.service.expireOverdueOrders()).toBe(0);
    expect(env.lookups).toEqual([]);
    expect(env.status(orderId)).toBe('pending_payment');
  });
});

test('a paid webhook for an unknown invoice is reported by the repository and acknowledged', async () => {
  const state = createInMemoryCommerceState();
  const repo = createInMemoryCommerceRepository(state);
  const now = new Date();
  expect(
    await repo.applyPaymentWebhook({
      externalInvoiceId: 'never-stored',
      targetStatus: 'paid',
      paidAt: now,
      rawPayload: null,
      now,
    }),
  ).toEqual({ unknownInvoice: true });
});
