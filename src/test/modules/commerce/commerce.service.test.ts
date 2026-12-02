import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { ShippingZoneRow } from '@/db/schema/commerce.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import {
  ConflictError,
  ErrorResponseSchema,
  NotFoundError,
  ServiceUnavailableError,
} from '@/lib/shared/errors.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  AdminOrderCursorPageSchema,
  AdminOrderEnvelopeSchema,
  OrderEnvelopeSchema,
} from '@/modules/commerce/commerce.schema.ts';
import { createCommerceService, type CheckoutInput } from '@/modules/commerce/commerce.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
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

    await local.service.processWebhook(paidEvent(payment.externalInvoiceId, checkout.order.id));
    await local.service.processWebhook(paidEvent(payment.externalInvoiceId, checkout.order.id));
    const stored = await local.repo.findPaymentByExternalInvoiceId(payment.externalInvoiceId);
    expect(stored?.status).toBe('paid');
    expect((await local.repo.findOrderById(checkout.order.id))?.status).toBe('paid');

    await local.service.processWebhook({
      type: 'expired',
      eventId: generateId(),
      externalInvoiceId: payment.externalInvoiceId,
      idempotencyReference: checkout.order.id,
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
      idempotencyReference: checkout.order.id,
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
    await repo.updateOrderFulfillment(o2.order.id, ['pending_payment'], { status: 'shipped' });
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

  test('Admin Order Management HTTP routes: list/filter/page, detail, status lifecycle + tracking, RBAC, and stock release on cancel', async () => {
    const store = createInMemoryDatastore();
    const state = createInMemoryCommerceState();
    const prod = product({ stock: 10, priceIdr: 1_500_000 });
    const dki = zone();
    state.products.set(prod.id, prod);
    state.zones.set(dki.id, dki);

    const adminUser = store.seedUser({
      id: generateId(),
      email: 'ops-admin@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Ops Admin',
      role: 'admin',
    });
    const customerUser = store.seedUser({
      id: generateId(),
      email: 'buyer@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Budi Buyer',
      phone: '+6281234567890',
      role: 'user',
    });
    state.customers.set(customerUser.id, {
      id: customerUser.id,
      email: customerUser.email,
      name: customerUser.displayName,
      phone: customerUser.phone,
    });

    const repo = createInMemoryCommerceRepository(state);
    const paymentProvider = createMockPaymentProvider({ webhookToken: WEBHOOK_TOKEN });
    const commerceService = createCommerceService({ repo, paymentProvider });

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      commerceService,
      checkReadiness: () => Promise.resolve(true),
      globalRateLimitMax: 1000,
    });

    const adminToken = (await signAccessToken(adminUser)).token;
    const customerToken = (await signAccessToken(customerUser)).token;
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };
    const customerHeaders = {
      Authorization: `Bearer ${customerToken}`,
      'Content-Type': 'application/json',
    };

    // Auth & RBAC checks (401 unauth, 403 customer)
    expect((await testApp.request('/v1/admin/commerce/orders')).status).toBe(401);
    expect(
      (await testApp.request('/v1/admin/commerce/orders', { headers: customerHeaders })).status,
    ).toBe(403);

    // Create 2 customer orders
    await commerceService.addToCart(customerUser.id, prod.id, 2);
    const order1 = await commerceService.createCheckout(customerUser.id, {
      ...checkoutInput,
      idempotencyKey: 'admin-mgmt-001',
    });
    await commerceService.addToCart(customerUser.id, prod.id, 1);
    const order2 = await commerceService.createCheckout(customerUser.id, {
      ...checkoutInput,
      idempotencyKey: 'admin-mgmt-002',
    });
    expect(state.products.get(prod.id)?.stock).toBe(7);

    // Simulate payment webhook for order1 -> paid
    await commerceService.processWebhook({
      type: 'paid',
      eventId: 'evt-admin-mgmt-001',
      externalInvoiceId: order1.payment?.externalInvoiceId ?? '',
      idempotencyReference: order1.order.id,
      paidAt: new Date(),
      raw: {},
    });

    // Admin list with numbered page + search + status filter
    const listPage = AdminOrderCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/commerce/orders?page=1&limit=1', { headers: adminHeaders })
      ).json(),
    );
    expect(listPage.meta.mode).toBe('offset');
    expect(listPage.meta.total).toBe(2);
    expect(listPage.meta.totalPages).toBe(2);
    expect(listPage.data[0]?.customer?.email).toBe('buyer@tsuzumi.test');

    const paidOnly = AdminOrderCursorPageSchema.parse(
      await (
        await testApp.request(
          `/v1/admin/commerce/orders?status=paid&q=${encodeURIComponent(order1.order.orderNumber)}`,
          { headers: adminHeaders },
        )
      ).json(),
    );
    expect(paidOnly.data.map((o) => o.id)).toEqual([order1.order.id]);

    // Admin detail by ID + 404 unknown
    expect(
      (
        await testApp.request(`/v1/admin/commerce/orders/${generateId()}`, {
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404);
    const detail = AdminOrderEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/admin/commerce/orders/${order1.order.id}`, {
          headers: adminHeaders,
        })
      ).json(),
    ).data;
    expect(detail.customer?.name).toBe('Budi Buyer');
    expect(detail.items).toHaveLength(1);

    // Invalid transition: paid -> completed directly -> 409
    const badTransition = await testApp.request(
      `/v1/admin/commerce/orders/${order1.order.id}/status`,
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'completed' }),
      },
    );
    expect(badTransition.status).toBe(409);
    expect(ErrorResponseSchema.parse(await badTransition.json()).errorCode).toBe(
      'INVALID_ORDER_STATE',
    );

    // paid -> processing -> 200
    const processingRes = await testApp.request(
      `/v1/admin/commerce/orders/${order1.order.id}/status`,
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'processing', notes: 'Unit sedang QC' }),
      },
    );
    expect(processingRes.status).toBe(200);
    expect(AdminOrderEnvelopeSchema.parse(await processingRes.json()).data.status).toBe(
      'processing',
    );

    // processing -> shipped without shippingCourier -> 422
    const missingCourier = await testApp.request(
      `/v1/admin/commerce/orders/${order1.order.id}/status`,
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'shipped' }),
      },
    );
    expect(missingCourier.status).toBe(422);

    // processing -> shipped with courier + tracking -> 200 and sets shippedAt
    const shippedRes = await testApp.request(
      `/v1/admin/commerce/orders/${order1.order.id}/status`,
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({
          status: 'shipped',
          shippingCourier: 'JNE Cargo',
          trackingNumber: 'JNE-CGK-998877',
        }),
      },
    );
    expect(shippedRes.status).toBe(200);
    const shippedOrder = AdminOrderEnvelopeSchema.parse(await shippedRes.json()).data;
    expect(shippedOrder.status).toBe('shipped');
    expect(shippedOrder.shippingCourier).toBe('JNE Cargo');
    expect(shippedOrder.trackingNumber).toBe('JNE-CGK-998877');
    expect(shippedOrder.shippedAt).not.toBeNull();

    // Customer now sees tracking info on GET /v1/orders/:id and can complete it!
    const customerView = OrderEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/orders/${order1.order.id}`, { headers: customerHeaders })
      ).json(),
    ).data;
    expect(customerView.shippingCourier).toBe('JNE Cargo');
    expect(customerView.trackingNumber).toBe('JNE-CGK-998877');

    const completedRes = await testApp.request(`/v1/orders/${order1.order.id}/complete`, {
      method: 'POST',
      headers: customerHeaders,
    });
    expect(completedRes.status).toBe(200);
    const completedOrder = OrderEnvelopeSchema.parse(await completedRes.json()).data;
    expect(completedOrder.status).toBe('completed');
    expect(completedOrder.completedAt).not.toBeNull();

    // Terminal state: completed -> cancelled rejected with 409
    expect(
      (
        await testApp.request(`/v1/admin/commerce/orders/${order1.order.id}/status`, {
          method: 'PATCH',
          headers: adminHeaders,
          body: JSON.stringify({ status: 'cancelled' }),
        })
      ).status,
    ).toBe(409);

    // Admin cancels unpaid order2 -> releases reserved stock (+1 -> 8) and expires pending payment
    const cancelRes = await testApp.request(`/v1/admin/commerce/orders/${order2.order.id}/status`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'cancelled', notes: 'Customer requested cancellation' }),
    });
    expect(cancelRes.status).toBe(200);
    const cancelledOrder = AdminOrderEnvelopeSchema.parse(await cancelRes.json()).data;
    expect(cancelledOrder.status).toBe('cancelled');
    expect(cancelledOrder.stockReserved).toBe(false);
    expect(cancelledOrder.adminQuoteNotes).toBe('Customer requested cancellation');
    expect(cancelledOrder.payment?.status).toBe('expired');
    expect(state.products.get(prod.id)?.stock).toBe(8);
  });

  test('audit regressions: idempotent checkout, cart clearing, voucher redemption & release, expiry sweeper, and webhook/cancel safety', async () => {
    let clockMs = new Date('2026-12-01T10:00:00.000Z').getTime();
    const state = createInMemoryCommerceState();
    const item = product({ priceIdr: 100_000, stock: 10, weightKg: '5.00' });
    state.products.set(item.id, item);
    state.zones.set(zone().id, zone());
    const voucherId = generateId();
    state.vouchers.set(voucherId, {
      id: voucherId,
      code: 'HEMAT20',
      name: 'Hemat 20k + Free Ongkir',
      validFrom: new Date('2026-11-01T00:00:00.000Z'),
      validUntil: new Date('2026-12-31T23:59:59.000Z'),
      minPurchaseIdr: 50_000,
      jabodetabekOnly: true,
      allowedRegencyCodes: [],
      oneTimePerCustomer: true,
      maxTotalUses: 10,
      usedCount: 0,
      discountType: 'fixed',
      discountValue: 20_000,
      maxDiscountIdr: null,
      freeShipping: true,
      isActive: true,
      createdAt: new Date(clockMs),
      updatedAt: new Date(clockMs),
      deletedAt: null,
    });
    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: WEBHOOK_TOKEN,
      now: () => new Date(clockMs),
    });
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      now: () => new Date(clockMs),
      invoiceTtlMs: 60_000,
    });

    // H7: updateCartItem rejects items not in cart and over-stock
    await expect(service.updateCartItem(USER, item.id, 1)).rejects.toThrow(NotFoundError);
    await service.addToCart(USER, item.id, 2);
    await expect(service.updateCartItem(USER, item.id, 99)).rejects.toThrow(ConflictError);

    // C5 + H5: checkout with voucher applies discount + free shipping, clears cart, and replays on same Idempotency-Key
    const first = await service.createCheckout(USER, {
      ...checkoutInput,
      regencyCode: '31.71',
      voucherCode: 'hemat20',
      idempotencyKey: 'idem-voucher-1',
    });
    expect(first.order.discountIdr).toBe(20_000);
    expect(first.order.shippingIdr).toBe(0);
    expect(first.order.totalIdr).toBe(180_000);
    expect((await service.getCart(USER)).lines).toHaveLength(0);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(1);

    const replay = await service.createCheckout(USER, {
      ...checkoutInput,
      regencyCode: '31.71',
      voucherCode: 'HEMAT20',
      idempotencyKey: 'idem-voucher-1',
    });
    expect(replay.order.id).toBe(first.order.id);
    expect(state.products.get(item.id)?.stock).toBe(8);

    // C4: cancelOrder releases stock & voucher redemption once; late paid webhook cannot flip cancelled -> paid
    await service.cancelOrder(USER, first.order.id);
    expect(state.products.get(item.id)?.stock).toBe(10);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(0);
    await expect(service.cancelOrder(USER, first.order.id)).rejects.toThrow(ConflictError);
    expect(state.products.get(item.id)?.stock).toBe(10);

    const payment = requireDefined(first.payment, 'payment');
    await service.processWebhook(paidEvent(payment.externalInvoiceId, first.order.id));
    expect((await repo.findOrderById(first.order.id))?.status).toBe('cancelled');

    // C6: overdue pending_payment order is expired by sweeper, releasing stock & voucher
    await service.addToCart(USER, item.id, 3);
    const second = await service.createCheckout(USER, {
      ...checkoutInput,
      regencyCode: '31.71',
      voucherCode: 'HEMAT20',
      idempotencyKey: 'idem-expire-1',
    });
    expect(state.products.get(item.id)?.stock).toBe(7);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(1);

    clockMs += 120_000;
    const expiredCount = await service.expireOverdueOrders(50);
    expect(expiredCount).toBe(1);
    expect((await repo.findOrderById(second.order.id))?.status).toBe('expired');
    expect(state.products.get(item.id)?.stock).toBe(10);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(0);
  });
});
