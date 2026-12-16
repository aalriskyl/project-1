import { describe, expect, test } from 'bun:test';
import { generateId } from '@/lib/auth/id.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';
import type { PaymentProvider } from '@/types/payment.types.ts';

const USER = '01a00000000000000000000001';
const INVOICE_TTL_MS = 10_000;
const LEASE_MS = 60_000;

/** Two service instances over one datastore stand in for two API replicas. */
function setup() {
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
    stock: 10,
    requiresQuote: false,
    weightKg: '10.00',
    isActive: true,
    deletedAt: null,
  });
  const base = createMockPaymentProvider({ webhookToken: 'unused-in-this-suite', now });
  const gateway = { calls: 0, gate: Promise.resolve() as Promise<unknown>, fail: false };
  const paymentProvider: PaymentProvider = {
    ...base,
    async createInvoice(input) {
      gateway.calls += 1;
      const id = `inv-${gateway.calls}`;
      await gateway.gate;
      if (gateway.fail) throw new Error('gateway down');
      return { ...(await base.createInvoice(input)), externalInvoiceId: id };
    },
  };
  const repo = createInMemoryCommerceRepository(state);
  const replica = () =>
    createCommerceService({ repo, paymentProvider, now, invoiceTtlMs: INVOICE_TTL_MS });
  const replicaA = replica();
  const replicaB = replica();
  return {
    state,
    gateway,
    replicaA,
    replicaB,
    advance: (ms: number) => {
      clockMs += ms;
    },
    checkout: async () => {
      await replicaA.addToCart(USER, productId, 1);
      return replicaA.createCheckout(USER, {
        deliveryMethod: 'pickup',
        shippingRecipient: 'Buyer',
        shippingPhone: '+628100000000',
        idempotencyKey: 'lease',
      });
    },
  };
}

describe('payment attempts are exclusive across replicas', () => {
  test('two replicas retrying the same order create one invoice', async () => {
    const env = setup();
    const { order } = await env.checkout();
    env.advance(LEASE_MS + INVOICE_TTL_MS);
    const gate = Promise.withResolvers<undefined>();
    env.gateway.gate = gate.promise;

    const first = env.replicaA.retryPayment(USER, order.id);
    await Bun.sleep(0);
    await expect(env.replicaB.retryPayment(USER, order.id)).rejects.toMatchObject({
      code: 'PAYMENT_ATTEMPT_IN_PROGRESS',
    });
    // The sweep must not expire the order while its new invoice is being created.
    expect(await env.replicaB.expireOverdueOrders()).toBe(0);
    gate.resolve(undefined);

    const created = await first;
    const repeated = await env.replicaB.retryPayment(USER, order.id);
    expect(repeated.payment?.externalInvoiceId).toBe(created.payment?.externalInvoiceId);
    expect(env.gateway.calls).toBe(2); // checkout + one retry
  });

  test('a retry cannot overtake the invoice that checkout is still creating', async () => {
    const env = setup();
    const gate = Promise.withResolvers<undefined>();
    env.gateway.gate = gate.promise;
    const checkout = env.checkout();
    while (env.gateway.calls === 0) await Bun.sleep(0);
    const orderId = [...env.state.orders.keys()][0] ?? '';

    await expect(env.replicaB.retryPayment(USER, orderId)).rejects.toMatchObject({
      code: 'PAYMENT_ATTEMPT_IN_PROGRESS',
    });
    gate.resolve(undefined);
    expect((await checkout).payment).not.toBeNull();
    expect(env.gateway.calls).toBe(1);
  });

  test('a failed attempt frees the lease, and an abandoned one lapses', async () => {
    const env = setup();
    env.gateway.fail = true;
    const { order, retryable } = await env.checkout();
    expect(retryable).toBe(true);
    env.gateway.fail = false;
    const stored = env.state.orders.get(order.id);
    if (stored === undefined) throw new Error('order missing');
    expect(stored.paymentAttemptExpiresAt).toBeNull();

    // Simulate a replica that crashed while holding the lease.
    const crashedLease = new Date(new Date('2026-12-16T00:00:00.000Z').getTime() + LEASE_MS);
    env.state.orders.set(order.id, { ...stored, paymentAttemptExpiresAt: crashedLease });
    await expect(env.replicaB.retryPayment(USER, order.id)).rejects.toMatchObject({
      code: 'PAYMENT_ATTEMPT_IN_PROGRESS',
    });
    env.advance(LEASE_MS);
    expect((await env.replicaB.retryPayment(USER, order.id)).payment).not.toBeNull();
  });
});
