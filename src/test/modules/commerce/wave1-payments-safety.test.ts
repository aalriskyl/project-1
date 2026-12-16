import { describe, expect, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ShippingZoneRow } from '@/db/schema/commerce.ts';
import { generateId } from '@/lib/auth/id.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { createPaperPaymentProvider } from '@/lib/integrations/payment/paper-payment-provider.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { errorHandler } from '@/middlewares/error/error-handler.ts';
import { createCommerceWebhookRoutes } from '@/modules/commerce/commerce.routes.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';
import type { AppEnv } from '@/types/app.ts';
import type { CheckoutProduct } from '@/types/commerce.types.ts';
import type { PaymentProvider } from '@/types/payment.types.ts';

const USER_ID = '01936c8e-7f2a-7000-8000-000000000010';
const PROD_A = '01936c8e-7f2a-7000-8000-0000000000a1';
const PROD_B = '01936c8e-7f2a-7000-8000-0000000000a2';
const WEBHOOK_SECRET = 'wave1-test-webhook-secret';

function makeProduct(overrides: Partial<CheckoutProduct> = {}): CheckoutProduct {
  return {
    id: generateId(),
    name: 'Genset 5kVA',
    slug: 'genset-5kva',
    sku: 'GEN-5',
    priceIdr: 5_000_000,
    stock: 5,
    weightKg: '10.00',
    requiresQuote: false,
    isActive: true,
    deletedAt: null,
    ...overrides,
  };
}

function makeZone(overrides: Partial<ShippingZoneRow> = {}): ShippingZoneRow {
  const now = new Date('2026-12-16T00:00:00.000Z');
  return {
    id: generateId(),
    provinceCode: '31',
    name: 'DKI Jakarta',
    baseRateIdr: 50_000,
    perKgRateIdr: 5_000,
    maxInstantWeightKg: '100.00',
    isActive: true,
    createdBy: null,
    updatedBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Wave 1 payments & money safety regressions', () => {
  test('C1: retryPayment creates a distinct externalInvoiceId after expiry and succeeds', async () => {
    let clock = new Date('2026-12-16T00:00:00.000Z');
    const state = createInMemoryCommerceState();
    const prod = makeProduct({ id: PROD_A });
    const z = makeZone();
    state.products.set(prod.id, prod);
    state.zones.set(z.id, z);
    const repo = createInMemoryCommerceRepository(state);

    const provider = createMockPaymentProvider({ webhookToken: WEBHOOK_SECRET, now: () => clock });
    const service = createCommerceService({
      repo,
      paymentProvider: provider,
      invoiceTtlMs: 60_000,
      now: () => clock,
    });

    await service.addToCart(USER_ID, PROD_A, 1);
    const initial = await service.createCheckout(USER_ID, {
      idempotencyKey: 'retry-c1-1',
      provinceCode: '31',
      shippingRecipient: 'Budi',
      shippingPhone: '+628123456789',
      shippingAddress: 'Jl. Merdeka 1',
    });
    expect(initial.payment).not.toBeNull();
    const firstInvoiceId = initial.payment?.externalInvoiceId;

    // Advance past invoice TTL so retry creates a replacement invoice
    clock = new Date(clock.getTime() + 120_000);
    const retried = await service.retryPayment(USER_ID, initial.order.id);
    expect(retried.retryable).toBe(false);
    expect(retried.payment).not.toBeNull();
    expect(retried.payment?.externalInvoiceId).toBe(`${firstInvoiceId}-R1`);

    // Second retry also produces a distinct ID
    clock = new Date(clock.getTime() + 120_000);
    const retried2 = await service.retryPayment(USER_ID, initial.order.id);
    expect(retried2.payment?.externalInvoiceId).toBe(`${firstInvoiceId}-R2`);
  });

  test('C2: payment lease blocks concurrent cancel and stale expired webhooks, and clears on completion', async () => {
    const clock = new Date('2026-12-16T00:00:00.000Z');
    const state = createInMemoryCommerceState();
    const prod = makeProduct({
      id: PROD_A,
      name: 'Pompa Air',
      slug: 'pompa-air',
      sku: 'PMP-1',
      priceIdr: 1_000_000,
      weightKg: '5.00',
    });
    const z = makeZone({ baseRateIdr: 20_000, perKgRateIdr: 2_000 });
    state.products.set(prod.id, prod);
    state.zones.set(z.id, z);
    const repo = createInMemoryCommerceRepository(state);

    let releaseGateway!: () => void;
    let gatewayStarted!: () => void;
    const gatewayGate = new Promise<void>((resolve) => {
      releaseGateway = resolve;
    });
    const gatewayStartedPromise = new Promise<void>((resolve) => {
      gatewayStarted = resolve;
    });

    const mockBase = createMockPaymentProvider({ webhookToken: WEBHOOK_SECRET, now: () => clock });
    let delayNext = true;
    const delayedProvider: PaymentProvider = {
      ...mockBase,
      async createInvoice(input) {
        if (delayNext) {
          delayNext = false;
          gatewayStarted();
          await gatewayGate;
        }
        return mockBase.createInvoice(input);
      },
    };

    const service = createCommerceService({
      repo,
      paymentProvider: delayedProvider,
      invoiceTtlMs: 60_000,
      now: () => clock,
    });

    await service.addToCart(USER_ID, PROD_A, 1);
    const checkoutPromise = service.createCheckout(USER_ID, {
      idempotencyKey: 'lease-c2-1',
      provinceCode: '31',
      shippingRecipient: 'Budi',
      shippingPhone: '+628123456789',
      shippingAddress: 'Jl. Merdeka 1',
    });

    // Wait until createInvoice is actively in flight (order holds lease)
    await gatewayStartedPromise;
    const [inFlightOrder] = [...state.orders.values()];
    expect(inFlightOrder).toBeDefined();
    if (inFlightOrder === undefined) throw new Error('Expected order');
    expect(inFlightOrder.paymentAttemptExpiresAt).not.toBeNull();

    // Cancelling while lease is active must be rejected with 409 PAYMENT_ATTEMPT_IN_PROGRESS
    await expect(service.cancelOrder(USER_ID, inFlightOrder.id)).rejects.toThrow(ConflictError);

    // Let gateway finish -> completePaymentAttempt clears the lease immediately
    releaseGateway();
    const completed = await checkoutPromise;
    expect(completed.payment).not.toBeNull();
    expect(state.orders.get(inFlightOrder.id)?.paymentAttemptExpiresAt).toBeNull();

    // An old expired webhook arriving while a new retry lease is active must NOT close the order
    const retryLease = new Date(clock.getTime() + 60_000);
    const currentOrder = state.orders.get(inFlightOrder.id);
    if (currentOrder === undefined) throw new Error('Expected order');
    state.orders.set(inFlightOrder.id, {
      ...currentOrder,
      paymentAttemptExpiresAt: retryLease,
    });
    const completedPayment = completed.payment;
    if (completedPayment === null) throw new Error('Expected payment');
    await service.processWebhook({
      type: 'expired',
      eventId: 'evt-old-expired',
      externalInvoiceId: completedPayment.externalInvoiceId,
      idempotencyReference: inFlightOrder.id,
      raw: {},
    });
    expect(state.orders.get(inFlightOrder.id)?.status).toBe('pending_payment');
    expect(state.orders.get(inFlightOrder.id)?.stockReserved).toBe(true);

    // Clear lease -> user can cancel cleanly now
    await repo.releasePaymentAttempt(inFlightOrder.id, retryLease);
    const cancelled = await service.cancelOrder(USER_ID, inFlightOrder.id);
    expect(cancelled.status).toBe('cancelled');

    // If a stale completePaymentAttempt arrives after order is already closed, it records
    // the invoice as 'expired' and returns { payment: null, orderClosed: true }
    const lateResult = await repo.completePaymentAttempt(
      {
        id: '01936c8e-7f2a-7000-8000-000000009999',
        orderId: inFlightOrder.id,
        provider: 'mock',
        externalInvoiceId: 'mock_late_orphan_inv',
        idempotencyReference: `${inFlightOrder.id}:r9`,
        checkoutUrl: 'https://pay.mock.local/late',
        amountIdr: inFlightOrder.totalIdr,
        status: 'pending',
        expiresAt: new Date(clock.getTime() + 60_000),
      },
      retryLease,
      clock,
    );
    expect(lateResult.orderClosed).toBe(true);
    expect(lateResult.payment).toBeNull();
    const recordedOrphan = await repo.findPaymentByExternalInvoiceId('mock_late_orphan_inv');
    expect(recordedOrphan?.status).toBe('expired');
  });

  test('H5: refuses underpaid webhook settlement and returns HTTP 200 on ignored Paper.id events', async () => {
    const state = createInMemoryCommerceState();
    const prod = makeProduct({
      id: PROD_A,
      name: 'Kompresor',
      slug: 'kompresor',
      sku: 'KMP-1',
      priceIdr: 2_000_000,
      weightKg: '5.00',
    });
    const z = makeZone({ baseRateIdr: 50_000, perKgRateIdr: 0 });
    state.products.set(prod.id, prod);
    state.zones.set(z.id, z);
    const repo = createInMemoryCommerceRepository(state);

    const mockProvider = createMockPaymentProvider({ webhookToken: WEBHOOK_SECRET });
    const service = createCommerceService({ repo, paymentProvider: mockProvider });
    await service.addToCart(USER_ID, PROD_A, 1);
    const checkout = await service.createCheckout(USER_ID, {
      idempotencyKey: 'underpay-h5-1',
      provinceCode: '31',
      shippingRecipient: 'Siti',
      shippingPhone: '+628123456789',
      shippingAddress: 'Jl. Sudirman 10',
    });

    const checkoutPayment = checkout.payment;
    if (checkoutPayment === null) throw new Error('Expected payment');

    // Underpayment (verifiedAmountIdr < order.totalIdr) must NOT settle order as paid
    await service.processWebhook({
      type: 'paid',
      eventId: 'evt-underpay',
      externalInvoiceId: checkoutPayment.externalInvoiceId,
      idempotencyReference: checkout.order.id,
      paidAt: new Date(),
      verifiedAmountIdr: 100_000,
      raw: {},
    });
    expect(state.orders.get(checkout.order.id)?.status).toBe('pending_payment');

    // Full verified amount settles order cleanly
    await service.processWebhook({
      type: 'paid',
      eventId: 'evt-fullpay',
      externalInvoiceId: checkoutPayment.externalInvoiceId,
      idempotencyReference: checkout.order.id,
      paidAt: new Date(),
      verifiedAmountIdr: checkout.order.totalIdr,
      raw: {},
    });
    expect(state.orders.get(checkout.order.id)?.status).toBe('paid');

    // HTTP route returns 200 { ignored: true } for authenticated non-terminal Paper.id callbacks
    const paper = createPaperPaymentProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      webhookSecret: WEBHOOK_SECRET,
      fetchFn: async () => Response.json({ data: { status: { payment_status: 'unpaid' } } }),
    });
    const app = new OpenAPIHono<AppEnv>();
    app.onError(errorHandler);
    app.route('/v1', createCommerceWebhookRoutes(service, paper));

    const ignoredRes = await app.request('/v1/webhooks/payments', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paper-webhook-token': WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        data: { invoice: { id: 'inv-1', status: 'unpaid', amount_due: 500 } },
      }),
    });
    expect(ignoredRes.status).toBe(200);
    const ignoredJson = (await ignoredRes.json()) as { data?: { ignored?: boolean } };
    expect(ignoredJson.data?.ignored).toBe(true);

    // Read-after-write lag returns 503 (retryable), never 401
    const lagRes = await app.request('/v1/webhooks/payments', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-paper-webhook-token': WEBHOOK_SECRET,
      },
      body: JSON.stringify({ data: { invoice: { id: 'inv-1', status: 'paid', amount_due: 0 } } }),
    });
    expect(lagRes.status).toBe(503);
  });

  test('H6: centigram integer weight math avoids IEEE-754 drift (1.1 + 1.1 + 0.8 = exact 3.00 kg)', async () => {
    const state = createInMemoryCommerceState();
    const prodA = makeProduct({
      id: PROD_A,
      name: 'Part A',
      slug: 'part-a',
      sku: 'PA-1',
      priceIdr: 100_000,
      stock: 10,
      weightKg: '1.10',
    });
    const prodB = makeProduct({
      id: PROD_B,
      name: 'Part B',
      slug: 'part-b',
      sku: 'PB-1',
      priceIdr: 50_000,
      stock: 10,
      weightKg: '0.80',
    });
    const z = makeZone({
      baseRateIdr: 20_000,
      perKgRateIdr: 10_000,
      maxInstantWeightKg: '3.00',
    });
    state.products.set(prodA.id, prodA);
    state.products.set(prodB.id, prodB);
    state.zones.set(z.id, z);
    const repo = createInMemoryCommerceRepository(state);

    const service = createCommerceService({
      repo,
      paymentProvider: createMockPaymentProvider({ webhookToken: WEBHOOK_SECRET }),
    });
    await service.addToCart(USER_ID, PROD_A, 2); // 2.20 kg
    await service.addToCart(USER_ID, PROD_B, 1); // 0.80 kg -> exact 3.00 kg

    const cart = await service.getCart(USER_ID);
    expect(cart.totalWeightKg).toBe(3);

    const checkout = await service.createCheckout(USER_ID, {
      idempotencyKey: 'weight-h6-1',
      provinceCode: '31',
      shippingRecipient: 'Andi',
      shippingPhone: '+628123456789',
      shippingAddress: 'Jl. Thamrin 1',
    });
    // Must stay instant (not forced into quote) and bill exactly 3 kg (20k + 3 * 10k = 50k), NOT 4 kg (60k)
    expect(checkout.order.checkoutMode).toBe('instant');
    expect(checkout.order.status).toBe('pending_payment');
    expect(checkout.order.totalWeightKg).toBe('3.00');
    expect(checkout.order.shippingIdr).toBe(50_000);
  });

  test('users.service: admin can update own displayName without role without triggering CANNOT_DEMOTE_SELF', async () => {
    const store = createInMemoryDatastore();
    const adminId = generateId();
    store.seedUser({
      id: adminId,
      email: 'self-admin@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Original Admin',
      role: 'admin',
    });
    const usersService = createUsersService(store.usersRepo);
    const actor = { id: adminId, email: 'self-admin@tsuzumi.test', role: 'admin' as const };

    const updated = await usersService.updateUserStatus(actor, adminId, {
      displayName: 'Updated Admin',
    });
    expect(updated.displayName).toBe('Updated Admin');
    expect(updated.role).toBe('admin');

    // Explicit demotion to 'user' must still be blocked
    await expect(usersService.updateUserStatus(actor, adminId, { role: 'user' })).rejects.toThrow(
      ConflictError,
    );
  });
});
