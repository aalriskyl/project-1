import { describe, expect, test } from 'bun:test';
import type { ShippingZoneRow } from '@/db/schema/commerce.ts';
import { generateId } from '@/lib/auth/id.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { createCommerceService, type CheckoutInput } from '@/modules/commerce/commerce.service.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';
import type { CheckoutProduct } from '@/types/commerce.types.ts';
import type { PaymentProvider, PaymentWebhookEvent } from '@/types/payment.types.ts';

const USER = '01a00000000000000000000001';
const OTHER_USER = '01a00000000000000000000002';
const ADMIN = { id: USER, email: 'admin@example.test', role: 'admin' as const };
const WEBHOOK_TOKEN = 'test-webhook-token-123';

function product(overrides: Partial<CheckoutProduct> = {}): CheckoutProduct {
  return {
    id: generateId(),
    name: 'Genset',
    slug: 'genset',
    sku: 'GENS-1',
    priceIdr: 50_000,
    stock: 10,
    requiresQuote: false,
    weightKg: '10.00',
    isActive: true,
    deletedAt: null,
    ...overrides,
  };
}

function zone(overrides: Partial<ShippingZoneRow> = {}): ShippingZoneRow {
  return {
    id: generateId(),
    name: 'DKI',
    provinceCode: '31',
    baseRateIdr: 10_000,
    perKgRateIdr: 2_000,
    maxInstantWeightKg: '100.00',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const checkoutInput: CheckoutInput = {
  provinceCode: '31',
  shippingRecipient: 'Buyer',
  shippingPhone: '+628100000000',
  shippingAddress: 'Jakarta',
  idempotencyKey: 'idem-1',
};

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label}`);
  return value;
}

function setup(overrides: { products?: CheckoutProduct[]; provider?: PaymentProvider } = {}) {
  const state = createInMemoryCommerceState();
  for (const item of overrides.products ?? [product()]) state.products.set(item.id, item);
  state.zones.set(zone().id, zone());
  const repo = createInMemoryCommerceRepository(state);
  const provider = overrides.provider ?? createMockPaymentProvider({ webhookToken: WEBHOOK_TOKEN });
  const service = createCommerceService({ repo, paymentProvider: provider });
  return { state, repo, provider, service };
}

function paidEvent(externalInvoiceId: string, idempotencyReference: string): PaymentWebhookEvent {
  return {
    type: 'paid',
    eventId: generateId(),
    externalInvoiceId,
    idempotencyReference,
    paidAt: new Date(),
    raw: { event: 'paid' },
  };
}

describe('CommerceService', () => {
  test('cart operations enforce stock and ownership boundaries', async () => {
    const { service, state } = setup();
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 2);
    const view = await service.getCart(USER);
    expect(view.lines).toHaveLength(1);
    expect(view.subtotalIdr).toBe(100_000);
    expect(view.totalWeightKg).toBe(20);
    await expect(service.addToCart(USER, item.id, 999)).rejects.toThrow(ConflictError);

    await service.updateCartItem(USER, item.id, 3);
    await service.removeFromCart(USER, item.id);
    expect((await service.getCart(USER)).lines).toHaveLength(0);
  });

  test('instant checkout reserves stock and creates a payment invoice', async () => {
    const { service, state } = setup();
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 2);
    const result = await service.createCheckout(USER, checkoutInput);

    expect(result.order.status).toBe('pending_payment');
    expect(result.order.subtotalIdr).toBe(100_000);
    expect(result.order.shippingIdr).toBe(50_000);
    expect(result.order.totalIdr).toBe(150_000);
    expect(result.order.stockReserved).toBe(true);
    expect(state.products.get(item.id)?.stock).toBe(8);
    expect(result.payment?.provider).toBe('mock');
    expect(result.payment?.checkoutUrl).toContain(result.order.orderNumber);
    expect(result.retryable).toBe(false);
  });

  test('requiresQuote items route to RFQ, then admin approval reserves stock and invoices', async () => {
    const item = product({ requiresQuote: true });
    const { service, state } = setup({ products: [item] });
    await service.addToCart(USER, item.id, 1);
    const quote = await service.createCheckout(USER, checkoutInput);

    expect(quote.order.status).toBe('awaiting_quote');
    expect(quote.payment).toBeNull();
    expect(state.products.get(item.id)?.stock).toBe(10);

    const approved = await service.approveQuote(ADMIN, quote.order.id, {
      shippingIdr: 25_000,
      discountIdr: 5_000,
    });
    expect(approved.order.status).toBe('pending_payment');
    expect(approved.order.totalIdr).toBe(70_000);
    expect(state.products.get(item.id)?.stock).toBe(9);
    expect(approved.payment).not.toBeNull();
  });

  test('webhook processing is idempotent and never regresses a paid payment', async () => {
    const { service, repo } = setup();
    const item: unknown[] = [];
    const first = product();
    // Replace state through the repo by seeding another product.
    await repo.findProductForCheckout(first.id);
    void item;
    const { service: s2 } = setup();
    void s2;
    // Use a fresh controlled setup below.
    const local = setup();
    const localProduct = requireDefined([...local.state.products.values()][0], 'seeded product');
    await local.service.addToCart(USER, localProduct.id, 1);
    const checkout = await local.service.createCheckout(USER, checkoutInput);
    const payment = requireDefined(checkout.payment, 'payment');

    await local.service.processWebhook(
      paidEvent(payment.externalInvoiceId, payment.idempotencyReference),
    );
    await local.service.processWebhook(
      paidEvent(payment.externalInvoiceId, payment.idempotencyReference),
    );
    const stored = await local.repo.findPaymentByExternalInvoiceId(payment.externalInvoiceId);
    expect(stored?.status).toBe('paid');
    expect((await local.repo.findOrderById(checkout.order.id))?.status).toBe('paid');

    await local.service.processWebhook({
      type: 'expired',
      eventId: generateId(),
      externalInvoiceId: payment.externalInvoiceId,
      idempotencyReference: payment.idempotencyReference,
      raw: {},
    });
    expect((await local.repo.findOrderById(checkout.order.id))?.status).toBe('paid');
    void service;
  });

  test('expired webhook releases reserved stock exactly once', async () => {
    const { service, repo, state } = setup();
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 2);
    const checkout = await service.createCheckout(USER, checkoutInput);
    const payment = requireDefined(checkout.payment, 'payment');
    const expired = (): PaymentWebhookEvent => ({
      type: 'expired',
      eventId: generateId(),
      externalInvoiceId: payment.externalInvoiceId,
      idempotencyReference: payment.idempotencyReference,
      raw: {},
    });

    await service.processWebhook(expired());
    await service.processWebhook(expired());
    expect(state.products.get(item.id)?.stock).toBe(10);
    expect((await repo.findOrderById(checkout.order.id))?.status).toBe('expired');
  });

  test('customers cannot read another user’s orders', async () => {
    const { service, state } = setup();
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 1);
    const checkout = await service.createCheckout(USER, checkoutInput);
    await expect(service.getOrder(OTHER_USER, checkout.order.id)).rejects.toThrow(NotFoundError);
  });

  test('provider failure is retryable and retryPayment creates the invoice', async () => {
    const mock = createMockPaymentProvider({ webhookToken: WEBHOOK_TOKEN });
    let failOnce = true;
    const flaky: PaymentProvider = {
      name: 'mock',
      createInvoice: async (input) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('provider unavailable');
        }
        return mock.createInvoice(input);
      },
      verifyWebhook: mock.verifyWebhook,
      mapStatus: mock.mapStatus,
    };
    const { service, state } = setup({ provider: flaky });
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 1);
    const first = await service.createCheckout(USER, checkoutInput);
    expect(first.payment).toBeNull();
    expect(first.retryable).toBe(true);

    const retried = await service.retryPayment(USER, first.order.id);
    expect(retried.payment).not.toBeNull();
    expect(retried.retryable).toBe(false);
  });

  test('an unconfigured gateway fails before stock is reserved', async () => {
    const unconfigured: PaymentProvider = {
      name: 'unconfigured',
      createInvoice: async () => {
        throw new Error('unreachable');
      },
      verifyWebhook: async () => null,
      mapStatus: () => 'pending',
    };
    const { service, state } = setup({ provider: unconfigured });
    const item = requireDefined([...state.products.values()][0], 'seeded product');
    await service.addToCart(USER, item.id, 1);
    await expect(service.createCheckout(USER, checkoutInput)).rejects.toThrow(
      ServiceUnavailableError,
    );
    expect(state.products.get(item.id)?.stock).toBe(10);
  });

  test('Daftar Transaksi filters by tab, paginates with cursor, hydrates items/payment, and supports cancel & complete', async () => {
    const { service, state, repo } = setup();
    const item = requireDefined([...state.products.values()][0], 'seeded product');

    // Order 1: pending_payment -> cancelled by customer (releases reserved stock)
    await service.addToCart(USER, item.id, 2);
    const o1 = await service.createCheckout(USER, { ...checkoutInput, idempotencyKey: 'idem-t1' });
    expect(state.products.get(item.id)?.stock).toBe(8);

    const cancelled = await service.cancelOrder(USER, o1.order.id);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stockReserved).toBe(false);
    expect(cancelled.items).toHaveLength(1);
    expect(cancelled.payment?.status).toBe('expired');
    expect(state.products.get(item.id)?.stock).toBe(10);

    // Order 2: shipped -> completed by customer
    await service.addToCart(USER, item.id, 1);
    const o2 = await service.createCheckout(USER, { ...checkoutInput, idempotencyKey: 'idem-t2' });
    await expect(service.completeOrder(USER, o2.order.id)).rejects.toThrow(ConflictError);
    await repo.updateOrderStatus(o2.order.id, 'shipped');
    const completed = await service.completeOrder(USER, o2.order.id);
    expect(completed.status).toBe('completed');
    expect(completed.items).toHaveLength(1);
    await expect(service.cancelOrder(USER, o2.order.id)).rejects.toThrow(ConflictError);

    // Order 3: ongoing (pending_payment)
    await service.addToCart(USER, item.id, 1);
    const o3 = await service.createCheckout(USER, { ...checkoutInput, idempotencyKey: 'idem-t3' });

    const ongoingPage = await service.listOrders(USER, { tab: 'ongoing' });
    expect(ongoingPage.data.map((o) => o.id)).toEqual([o3.order.id]);
    expect(ongoingPage.data[0]?.payment?.checkoutUrl).toContain(o3.order.orderNumber);

    const completedPage = await service.listOrders(USER, { tab: 'completed' });
    expect(completedPage.data.map((o) => o.id)).toEqual([o2.order.id]);

    const cancelledPage = await service.listOrders(USER, { tab: 'cancelled' });
    expect(cancelledPage.data.map((o) => o.id)).toEqual([o1.order.id]);

    // Cursor pagination across all 3 orders (page size 2 -> 2 then 1)
    const firstPage = await service.listOrders(USER, { tab: 'all', limit: 2 });
    expect(firstPage.data).toHaveLength(2);
    expect(firstPage.meta.hasMore).toBe(true);
    expect(firstPage.meta.nextCursor).not.toBeNull();

    const secondPage = await service.listOrders(USER, {
      tab: 'all',
      limit: 2,
      cursor: firstPage.meta.nextCursor ?? undefined,
    });
    expect(secondPage.data).toHaveLength(1);
    expect(secondPage.meta.hasMore).toBe(false);

    // IDOR: OTHER_USER cannot cancel or complete USER's orders
    await expect(service.cancelOrder(OTHER_USER, o3.order.id)).rejects.toThrow(NotFoundError);
    await expect(service.completeOrder(OTHER_USER, o2.order.id)).rejects.toThrow(NotFoundError);
  });
});
