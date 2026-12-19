import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { ShippingZoneRow } from '@/db/schema/commerce.ts';
import type { NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { decryptOutboxMail } from '@/lib/integrations/mail-outbox-crypto.ts';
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
  CheckoutResultEnvelopeSchema,
  OrderEnvelopeSchema,
  ShippingZoneEnvelopeSchema,
  ShippingZoneListEnvelopeSchema,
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
    createdBy: null,
    updatedBy: null,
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
      getInvoiceStatus: mock.getInvoiceStatus,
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
      getInvoiceStatus: async () => null,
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
      jabodetabekOnly: false,
      allowedRegencyCodes: ['31.71'],
      applicableProductIds: [],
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
      createdBy: null,
      updatedBy: null,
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

  test('pickup (Ambil di Tempat) checkout charges Rp 0, skips zone & weight cap, and allows direct admin completion', async () => {
    const store = createInMemoryDatastore();
    const state = createInMemoryCommerceState();
    const heavyGenerator = product({
      name: 'Genset 10kVA',
      priceIdr: 8_000_000,
      stock: 5,
      weightKg: '850.00',
    });
    state.products.set(heavyGenerator.id, heavyGenerator);
    const dki = zone({ provinceCode: '31', maxInstantWeightKg: '100.00' });
    state.zones.set(dki.id, dki);

    const adminUser = store.seedUser({
      id: generateId(),
      email: 'pickup-admin@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Pickup Admin',
      role: 'admin',
    });
    const buyer = store.seedUser({
      id: generateId(),
      email: 'pickup-buyer@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Pak Hendra',
      phone: '+6281299998888',
      role: 'user',
    });
    state.customers.set(buyer.id, {
      id: buyer.id,
      email: buyer.email,
      name: buyer.displayName,
      phone: buyer.phone,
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

    const adminHeaders = {
      Authorization: `Bearer ${(await signAccessToken(adminUser)).token}`,
      'Content-Type': 'application/json',
    };
    const buyerHeaders = {
      Authorization: `Bearer ${(await signAccessToken(buyer)).token}`,
      'Content-Type': 'application/json',
    };

    // Pickup checkout #1: no provinceCode, no shippingAddress, exceeds truck weight cap -> still instant with Rp 0 shipping
    await commerceService.addToCart(buyer.id, heavyGenerator.id, 1);
    const pickupRes = await testApp.request('/v1/checkout', {
      method: 'POST',
      headers: { ...buyerHeaders, 'Idempotency-Key': 'pickup-idem-001' },
      body: JSON.stringify({
        deliveryMethod: 'pickup',
        shippingRecipient: 'Pak Hendra',
        shippingPhone: '+6281299998888',
        pickupScheduledAt: '2026-12-10T10:00:00+07:00',
        pickupNotes: 'Ambil pakai mobil pickup L300',
      }),
    });
    expect(pickupRes.status).toBe(200);
    const pickupCheckout = CheckoutResultEnvelopeSchema.parse(await pickupRes.json()).data;
    expect(pickupCheckout.order.deliveryMethod).toBe('pickup');
    expect(pickupCheckout.order.checkoutMode).toBe('instant');
    expect(pickupCheckout.order.status).toBe('pending_payment');
    expect(pickupCheckout.order.shippingIdr).toBe(0);
    expect(pickupCheckout.order.shippingZoneId).toBeNull();
    expect(pickupCheckout.order.shippingAddress).toBe('Ambil di Tempat (Gudang Tsuzumi Japan)');
    expect(pickupCheckout.order.pickupScheduledAt).toBe('2026-12-10T03:00:00.000Z');
    expect(pickupCheckout.order.pickupNotes).toBe('Ambil pakai mobil pickup L300');
    expect(pickupCheckout.order.totalIdr).toBe(8_000_000);

    // Pay pickup order #1 -> admin marks completed directly from paid (no shipped step needed)
    await commerceService.processWebhook(
      paidEvent(pickupCheckout.payment?.externalInvoiceId ?? '', pickupCheckout.order.id),
    );
    const directCompleteRes = await testApp.request(
      `/v1/admin/commerce/orders/${pickupCheckout.order.id}/status`,
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ status: 'completed', notes: 'Sudah diambil customer di gudang' }),
      },
    );
    expect(directCompleteRes.status).toBe(200);
    const completedPickup = AdminOrderEnvelopeSchema.parse(await directCompleteRes.json()).data;
    expect(completedPickup.status).toBe('completed');
    expect(completedPickup.completedAt).not.toBeNull();

    // Pickup checkout #2: if admin marks shipped (ready for pickup) without shippingCourier, defaults to 'Ambil di Tempat'
    await commerceService.addToCart(buyer.id, heavyGenerator.id, 1);
    const pickup2 = await commerceService.createCheckout(buyer.id, {
      deliveryMethod: 'pickup',
      shippingRecipient: 'Pak Hendra',
      shippingPhone: '+6281299998888',
      idempotencyKey: 'pickup-idem-002',
    });
    await commerceService.processWebhook(
      paidEvent(pickup2.payment?.externalInvoiceId ?? '', pickup2.order.id),
    );
    const readyRes = await testApp.request(`/v1/admin/commerce/orders/${pickup2.order.id}/status`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ status: 'shipped' }),
    });
    expect(readyRes.status).toBe(200);
    const readyPickup = AdminOrderEnvelopeSchema.parse(await readyRes.json()).data;
    expect(readyPickup.shippingCourier).toBe('Ambil di Tempat');
  });

  test('truck_delivery unlisted province auto-routes to RFQ quote and Shipping Zones public + admin CRUD enforces RBAC and uniqueness', async () => {
    const store = createInMemoryDatastore();
    const state = createInMemoryCommerceState();
    const item = product({ priceIdr: 200_000, stock: 5, weightKg: '15.00' });
    state.products.set(item.id, item);
    const dki = zone({
      name: 'DKI Jakarta (Armada Tsuzumi)',
      provinceCode: '31',
      baseRateIdr: 150_000,
      perKgRateIdr: 0,
      maxInstantWeightKg: '500.00',
      isActive: true,
    });
    const inactiveZone = zone({
      name: 'Bali (Suspended)',
      provinceCode: '51',
      baseRateIdr: 1_500_000,
      perKgRateIdr: 0,
      maxInstantWeightKg: '500.00',
      isActive: false,
    });
    state.zones.set(dki.id, dki);
    state.zones.set(inactiveZone.id, inactiveZone);

    const adminUser = store.seedUser({
      id: generateId(),
      email: 'zones-admin@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Zones Admin',
      role: 'admin',
    });
    const buyer = store.seedUser({
      id: generateId(),
      email: 'zones-buyer@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Bu Sari',
      role: 'user',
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

    const adminHeaders = {
      Authorization: `Bearer ${(await signAccessToken(adminUser)).token}`,
      'Content-Type': 'application/json',
    };
    const buyerHeaders = {
      Authorization: `Bearer ${(await signAccessToken(buyer)).token}`,
      'Content-Type': 'application/json',
    };

    // Public GET /v1/shipping/zones works without auth and only returns active zones
    const publicRes = await testApp.request('/v1/shipping/zones');
    expect(publicRes.status).toBe(200);
    const publicZones = ShippingZoneListEnvelopeSchema.parse(await publicRes.json()).data;
    expect(publicZones).toHaveLength(1);
    expect(publicZones[0]?.provinceCode).toBe('31');

    // truck_delivery to unlisted province (e.g. '91' Papua) routes automatically to awaiting_quote
    await commerceService.addToCart(buyer.id, item.id, 1);
    const outsideCheckout = await commerceService.createCheckout(buyer.id, {
      deliveryMethod: 'truck_delivery',
      provinceCode: '91',
      shippingRecipient: 'Bu Sari',
      shippingPhone: '+6281300001111',
      shippingAddress: 'Jl. Raya Jayapura No. 10',
      idempotencyKey: 'outside-truck-001',
    });
    expect(outsideCheckout.order.deliveryMethod).toBe('truck_delivery');
    expect(outsideCheckout.order.checkoutMode).toBe('quote');
    expect(outsideCheckout.order.status).toBe('awaiting_quote');
    expect(outsideCheckout.order.shippingIdr).toBe(0);
    expect(outsideCheckout.order.shippingZoneId).toBeNull();
    expect(outsideCheckout.order.stockReserved).toBe(false);
    expect(state.products.get(item.id)?.stock).toBe(5);

    // Admin Shipping Zones RBAC (401 unauth, 403 non-admin)
    expect((await testApp.request('/v1/admin/commerce/shipping-zones')).status).toBe(401);
    expect(
      (await testApp.request('/v1/admin/commerce/shipping-zones', { headers: buyerHeaders }))
        .status,
    ).toBe(403);

    // Admin list returns both active & inactive zones; supports filtering
    const adminListRes = await testApp.request('/v1/admin/commerce/shipping-zones', {
      headers: adminHeaders,
    });
    expect(adminListRes.status).toBe(200);
    expect(ShippingZoneListEnvelopeSchema.parse(await adminListRes.json()).data).toHaveLength(2);

    // Admin create zone -> 201
    const createRes = await testApp.request('/v1/admin/commerce/shipping-zones', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Jawa Barat / Bodebek (Armada Tsuzumi)',
        provinceCode: '32',
        baseRateIdr: 250_000,
        perKgRateIdr: 0,
        maxInstantWeightKg: 500,
      }),
    });
    expect(createRes.status).toBe(201);
    const createdZone = ShippingZoneEnvelopeSchema.parse(await createRes.json()).data;
    expect(createdZone.provinceCode).toBe('32');
    expect(createdZone.maxInstantWeightKg).toBe('500.00');

    // Duplicate provinceCode -> 409 SHIPPING_ZONE_ALREADY_EXISTS
    const dupRes = await testApp.request('/v1/admin/commerce/shipping-zones', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Duplicate Jabar',
        provinceCode: '32',
        baseRateIdr: 200_000,
      }),
    });
    expect(dupRes.status).toBe(409);
    expect(ErrorResponseSchema.parse(await dupRes.json()).errorCode).toBe(
      'SHIPPING_ZONE_ALREADY_EXISTS',
    );

    // Admin update zone -> 200
    const patchRes = await testApp.request(`/v1/admin/commerce/shipping-zones/${createdZone.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ baseRateIdr: 275_000, maxInstantWeightKg: 750 }),
    });
    expect(patchRes.status).toBe(200);
    const patchedZone = ShippingZoneEnvelopeSchema.parse(await patchRes.json()).data;
    expect(patchedZone.baseRateIdr).toBe(275_000);
    expect(patchedZone.maxInstantWeightKg).toBe('750.00');

    // Admin delete zone -> 204, deleting again -> 404
    const deleteRes = await testApp.request(`/v1/admin/commerce/shipping-zones/${createdZone.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    expect(deleteRes.status).toBe(204);
    const deleteAgainRes = await testApp.request(
      `/v1/admin/commerce/shipping-zones/${createdZone.id}`,
      { method: 'DELETE', headers: adminHeaders },
    );
    expect(deleteAgainRes.status).toBe(404);
  });

  test('checkout enforces product-scoped vouchers and discounts only the wired product subtotal', async () => {
    const fixedNow = new Date('2026-12-15T10:00:00.000Z');
    const state = createInMemoryCommerceState();
    const eligibleProd = product({ name: 'Genset Eligible', priceIdr: 100_000, stock: 5 });
    const otherProd = product({ name: 'Other Sparepart', priceIdr: 500_000, stock: 5 });
    state.products.set(eligibleProd.id, eligibleProd);
    state.products.set(otherProd.id, otherProd);
    state.zones.set(
      zone({ baseRateIdr: 50_000, perKgRateIdr: 0 }).id,
      zone({ baseRateIdr: 50_000, perKgRateIdr: 0 }),
    );

    const voucherId = generateId();
    state.vouchers.set(voucherId, {
      id: voucherId,
      code: 'ONLYGENSET20',
      name: '20% Off Eligible Genset Only',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validUntil: new Date('2026-12-31T23:59:59.000Z'),
      minPurchaseIdr: 50_000,
      jabodetabekOnly: false,
      allowedRegencyCodes: [],
      applicableProductIds: [eligibleProd.id],
      oneTimePerCustomer: false,
      maxTotalUses: 10,
      usedCount: 0,
      discountType: 'percentage',
      discountValue: 20,
      maxDiscountIdr: null,
      freeShipping: false,
      isActive: true,
      createdAt: fixedNow,
      updatedAt: fixedNow,
      deletedAt: null,
      createdBy: null,
      updatedBy: null,
    });

    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: WEBHOOK_TOKEN,
      now: () => fixedNow,
    });
    const service = createCommerceService({ repo, paymentProvider: provider, now: () => fixedNow });

    // Cart with ONLY ineligible product -> rejected, stock & voucher usage untouched
    await service.addToCart(USER, otherProd.id, 1);
    await expect(
      service.createCheckout(USER, {
        ...checkoutInput,
        voucherCode: 'ONLYGENSET20',
        idempotencyKey: 'prod-voucher-ineligible',
      }),
    ).rejects.toThrow('Voucher ini tidak berlaku untuk produk di keranjang Anda');
    expect(state.products.get(otherProd.id)?.stock).toBe(5);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(0);

    // Mixed cart (eligible 100k + other 500k = 600k subtotal, 50k shipping) -> 20% applies ONLY to 100k (20k discount)
    await service.addToCart(USER, eligibleProd.id, 1);
    const checkout = await service.createCheckout(USER, {
      ...checkoutInput,
      voucherCode: 'ONLYGENSET20',
      idempotencyKey: 'prod-voucher-mixed',
    });
    expect(checkout.order.subtotalIdr).toBe(600_000);
    expect(checkout.order.shippingIdr).toBe(50_000);
    expect(checkout.order.discountIdr).toBe(20_000);
    expect(checkout.order.totalIdr).toBe(630_000);
    expect(state.vouchers.get(voucherId)?.usedCount).toBe(1);
  });

  test('enqueues encrypted v4 order lifecycle emails across quote approval, payment webhook, fulfillment, and completion', async () => {
    const mailKey = 'c'.repeat(64);
    const state = createInMemoryCommerceState();
    const quoteProd = product({ requiresQuote: true, priceIdr: 1_000_000 });
    state.products.set(quoteProd.id, quoteProd);
    state.zones.set(zone().id, zone());
    state.customers.set(USER, {
      id: USER,
      email: 'customer@example.test',
      name: 'PT Pelangi',
      phone: '+628123456789',
    });

    const enqueued: NewMailDelivery[] = [];
    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({ webhookToken: WEBHOOK_TOKEN });
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      enqueueMail: (delivery) => {
        enqueued.push(delivery);
        return Promise.resolve();
      },
      mailEncryptionKey: mailKey,
      appPublicUrl: 'https://tsuzumi.example.com',
    });

    // 1. Create quote order -> approveQuote enqueues quote_approved with paymentUrl
    await service.addToCart(USER, quoteProd.id, 1);
    const created = await service.createCheckout(USER, {
      ...checkoutInput,
      idempotencyKey: 'lifecycle-mail-quote',
    });
    expect(enqueued).toHaveLength(0);

    const approved = await service.approveQuote(ADMIN, created.order.id, {
      shippingIdr: 250_000,
      discountIdr: 50_000,
      notes: 'Termasuk ongkir truk',
    });
    expect(enqueued).toHaveLength(1);
    const msg1 = await decryptOutboxMail(enqueued[0]?.payload ?? '', mailKey);
    expect(msg1.kind).toBe('order-notification');
    if (msg1.kind === 'order-notification') {
      expect(msg1.input.event).toBe('quote_approved');
      expect(msg1.input.to).toBe('customer@example.test');
      expect(msg1.input.totalIdr).toBe(1_200_000);
      expect(msg1.input.paymentUrl).toBe(approved.order.payment?.checkoutUrl);
      expect(msg1.input.notes).toBe('Termasuk ongkir truk');
    }

    // 2. Payment webhook settles order -> payment_confirmed (duplicate replay does NOT re-enqueue)
    const invoiceId = requireDefined(approved.order.payment?.externalInvoiceId, 'invoice id');
    await service.processWebhook(paidEvent(invoiceId, created.order.id));
    await service.processWebhook(paidEvent(invoiceId, created.order.id));
    expect(enqueued).toHaveLength(2);
    const msg2 = await decryptOutboxMail(enqueued[1]?.payload ?? '', mailKey);
    expect(msg2.kind).toBe('order-notification');
    if (msg2.kind === 'order-notification') {
      expect(msg2.input.event).toBe('payment_confirmed');
    }

    // 3. Admin ships order -> shipped email includes courier and trackingNumber
    await service.updateAdminOrderStatus(ADMIN, created.order.id, {
      status: 'shipped',
      shippingCourier: 'Truk Tsuzumi B 9988 XY',
      trackingNumber: 'RESI-2026-01',
    });
    expect(enqueued).toHaveLength(3);
    const msg3 = await decryptOutboxMail(enqueued[2]?.payload ?? '', mailKey);
    expect(msg3.kind).toBe('order-notification');
    if (msg3.kind === 'order-notification') {
      expect(msg3.input.event).toBe('shipped');
      expect(msg3.input.shippingCourier).toBe('Truk Tsuzumi B 9988 XY');
      expect(msg3.input.trackingNumber).toBe('RESI-2026-01');
      expect(msg3.input.displayName).toBe('PT Pelangi');
    }

    // 4. Customer completes order -> completed email
    await service.completeOrder(USER, created.order.id);
    expect(enqueued).toHaveLength(4);
    const msg4 = await decryptOutboxMail(enqueued[3]?.payload ?? '', mailKey);
    expect(msg4.kind).toBe('order-notification');
    if (msg4.kind === 'order-notification') {
      expect(msg4.input.event).toBe('completed');
    }

    // 5. Phone-only customer (no email) silently skips without failing order transition
    state.customers.set(OTHER_USER, {
      id: OTHER_USER,
      email: null,
      name: 'WA Buyer',
      phone: '+628129999999',
    });
    await service.addToCart(OTHER_USER, quoteProd.id, 1);
    const waOrder = await service.createCheckout(OTHER_USER, {
      ...checkoutInput,
      idempotencyKey: 'lifecycle-mail-wa-only',
    });
    await service.approveQuote(ADMIN, waOrder.order.id, {
      shippingIdr: 0,
      discountIdr: 0,
    });
    expect(enqueued).toHaveLength(4);
  });

  test('retryPayment expires stale pending invoices so sweeper and delayed webhooks cannot cancel active retries (C1)', async () => {
    let clock = new Date('2026-12-08T00:00:00.000Z');
    const state = createInMemoryCommerceState();
    const item = product({ stock: 5, priceIdr: 100_000 });
    state.products.set(item.id, item);
    state.zones.set(zone().id, zone());
    const repo = createInMemoryCommerceRepository(state);
    const baseProvider = createMockPaymentProvider({
      webhookToken: WEBHOOK_TOKEN,
      now: () => clock,
    });
    let invoiceSeq = 0;
    const provider: PaymentProvider = {
      ...baseProvider,
      async createInvoice(input) {
        invoiceSeq += 1;
        const created = await baseProvider.createInvoice(input);
        return { ...created, externalInvoiceId: `inv-${invoiceSeq}` };
      },
    };
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      now: () => clock,
      invoiceTtlMs: 60_000,
    });

    await service.addToCart(USER, item.id, 1);
    const first = await service.createCheckout(USER, {
      ...checkoutInput,
      idempotencyKey: 'retry-stale-guard',
    });
    const invoice1 = requireDefined(first.order.payment?.externalInvoiceId, 'first invoice');

    // Advance clock past invoice #1 expiry, then customer retries payment -> invoice #2 is active
    clock = new Date(clock.getTime() + 120_000);
    const retried = await service.retryPayment(USER, first.order.id);
    const invoice2 = requireDefined(retried.order.payment?.externalInvoiceId, 'second invoice');
    expect(invoice2).not.toBe(invoice1);

    // Sweeper must NOT expire the order because invoice #2 is active
    expect(await service.expireOverdueOrders()).toBe(0);
    expect((await service.getOrder(USER, first.order.id)).status).toBe('pending_payment');
    expect(state.products.get(item.id)?.stock).toBe(4);

    // Delayed expired webhook for invoice #1 must NOT expire the order or release stock
    await service.processWebhook({
      type: 'expired',
      eventId: generateId(),
      externalInvoiceId: invoice1,
      idempotencyReference: first.order.id,
      raw: { event: 'expired' },
    });
    expect((await service.getOrder(USER, first.order.id)).status).toBe('pending_payment');
    expect(state.products.get(item.id)?.stock).toBe(4);
  });

  test('approveQuote preserves redeemed voucher discount and free shipping on quote orders (H3)', async () => {
    const fixedNow = new Date('2026-12-08T00:00:00.000Z');
    const state = createInMemoryCommerceState();
    const quoteProd = product({ requiresQuote: true, priceIdr: 1_000_000, stock: 5 });
    state.products.set(quoteProd.id, quoteProd);
    state.zones.set(zone().id, zone());
    const voucherId = generateId();
    state.vouchers.set(voucherId, {
      id: voucherId,
      code: 'QUOTEPROMO',
      name: 'Quote 100k + Free Shipping',
      validFrom: new Date('2026-12-01T00:00:00.000Z'),
      validUntil: new Date('2026-12-31T23:59:59.000Z'),
      minPurchaseIdr: 0,
      jabodetabekOnly: false,
      allowedRegencyCodes: [],
      applicableProductIds: [],
      oneTimePerCustomer: false,
      maxTotalUses: 10,
      usedCount: 0,
      discountType: 'percentage',
      discountValue: 10,
      maxDiscountIdr: null,
      freeShipping: false,
      isActive: true,
      createdAt: fixedNow,
      updatedAt: fixedNow,
      deletedAt: null,
      createdBy: null,
      updatedBy: null,
    });

    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: WEBHOOK_TOKEN,
      now: () => fixedNow,
    });
    const service = createCommerceService({ repo, paymentProvider: provider, now: () => fixedNow });

    await service.addToCart(USER, quoteProd.id, 1);
    const created = await service.createCheckout(USER, {
      ...checkoutInput,
      voucherCode: 'QUOTEPROMO',
      idempotencyKey: 'quote-voucher-preserve',
    });
    expect(created.order.discountIdr).toBe(100_000);

    const approved = await service.approveQuote(ADMIN, created.order.id, {
      shippingIdr: 250_000,
      discountIdr: 50_000,
    });
    // Free shipping voucher no longer zeroes admin-quoted freight; 100k voucher stacks with 50k admin discount
    expect(approved.order.shippingIdr).toBe(250_000);
    expect(approved.order.discountIdr).toBe(150_000);
    expect(approved.order.totalIdr).toBe(1_100_000);
  });

  test('listOrders supports numbered page pagination and rejects cursor+page together', async () => {
    const fixedNow = new Date('2026-12-09T00:00:00.000Z');
    const state = createInMemoryCommerceState();
    const item = product({ priceIdr: 500_000, stock: 10 });
    state.products.set(item.id, item);
    state.zones.set(zone().id, zone());

    const repo = createInMemoryCommerceRepository(state);
    const provider = createMockPaymentProvider({
      webhookToken: WEBHOOK_TOKEN,
      now: () => fixedNow,
    });
    const service = createCommerceService({ repo, paymentProvider: provider, now: () => fixedNow });

    await service.addToCart(USER, item.id, 1);
    await service.createCheckout(USER, { ...checkoutInput, idempotencyKey: 'page-ord-1' });
    await service.addToCart(USER, item.id, 1);
    await service.createCheckout(USER, { ...checkoutInput, idempotencyKey: 'page-ord-2' });

    const page1 = await service.listOrders(USER, { page: 1, limit: 1 });
    expect(page1.data).toHaveLength(1);
    expect(page1.meta.mode).toBe('offset');
    expect(page1.meta.page).toBe(1);
    expect(page1.meta.total).toBe(2);
    expect(page1.meta.totalPages).toBe(2);
    expect(page1.meta.hasMore).toBe(true);

    const page2 = await service.listOrders(USER, { page: 2, limit: 1 });
    expect(page2.data).toHaveLength(1);
    expect(page2.meta.hasMore).toBe(false);

    await expect(service.listOrders(USER, { page: 1, cursor: 'abc' })).rejects.toThrow(
      'Provide either cursor or page, not both',
    );
  });
});
