import { describe, expect, test } from 'bun:test';
import { type Env, env, parseEnv } from '@/config/env.ts';
import { createPaymentProvider } from '@/lib/integrations/payment/index.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import {
  createPaperPaymentProvider,
  type PaperFetchFn,
  PAPER_PRODUCTION_BASE_URL,
  PAPER_STAGING_BASE_URL,
} from '@/lib/integrations/payment/paper-payment-provider.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import type { CreateInvoiceInput } from '@/types/payment.types.ts';

const TOKEN = 'test-webhook-token-123';
const WEBHOOK_TOKEN_HEADER = 'x-payment-webhook-token';
const PAPER_WEBHOOK_SECRET = 'paper-live-webhook-secret-987654321';

const invoice: CreateInvoiceInput = {
  orderId: '01a00000000000000000000001',
  orderNumber: 'ORD-20261201-0001',
  amountIdr: 1_250_000,
  customerId: '01a00000000000000000000099',
  customerName: 'Test Buyer',
  customerEmail: 'buyer@example.test',
  customerPhone: '+6281234567890',
  description: 'Test order',
  shippingIdr: 50_000,
  discountIdr: 10_000,
  items: [
    {
      name: 'Genset TPG30',
      sku: 'TPG-30',
      quantity: 2,
      unitPriceIdr: 605_000,
    },
  ],
  idempotencyReference: '01a00000000000000000000001',
  expiresAt: new Date('2026-12-02T10:00:00.000Z'),
};

function webhookHeaders(token: string | undefined): Headers {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (token !== undefined) headers.set(WEBHOOK_TOKEN_HEADER, token);
  return headers;
}

describe('MockPaymentProvider', () => {
  const provider = createMockPaymentProvider({
    webhookToken: TOKEN,
    now: () => new Date('2026-12-01T12:00:00.000Z'),
  });

  test('creates a deterministic invoice without network I/O', async () => {
    const result = await provider.createInvoice(invoice);
    expect(result.externalInvoiceId).toBe(`mock_${invoice.orderNumber}`);
    expect(result.checkoutUrl).toContain(result.externalInvoiceId);
    expect(result.idempotencyReference).toBe(invoice.idempotencyReference);
    expect(result.expiresAt).toEqual(invoice.expiresAt);
  });

  test('rejects invalid webhook tokens, malformed JSON, and bad payloads', async () => {
    const body = JSON.stringify({
      eventId: 'evt-1',
      type: 'paid',
      externalInvoiceId: 'mock_ORD-1',
      idempotencyReference: invoice.idempotencyReference,
    });
    expect(await provider.verifyWebhook(webhookHeaders(undefined), body)).toBeNull();
    expect(await provider.verifyWebhook(webhookHeaders('wrong-token'), body)).toBeNull();
    expect(await provider.verifyWebhook(webhookHeaders(TOKEN), '{bad json')).toBeNull();
    expect(await provider.verifyWebhook(webhookHeaders(TOKEN), '{}')).toBeNull();
  });

  test('accepts a valid paid webhook and maps statuses', async () => {
    const body = JSON.stringify({
      eventId: 'evt-1',
      type: 'paid',
      externalInvoiceId: 'mock_ORD-1',
      idempotencyReference: invoice.idempotencyReference,
    });
    const event = await provider.verifyWebhook(webhookHeaders(TOKEN), body);
    expect(event?.type).toBe('paid');
    if (event?.type !== 'paid') throw new Error('Expected a paid webhook event');
    expect(event.paidAt).toEqual(new Date('2026-12-01T12:00:00.000Z'));
    expect(provider.mapStatus('success')).toBe('pending');
    expect(provider.mapStatus('paid')).toBe('paid');
    expect(provider.mapStatus('expired')).toBe('expired');
    expect(provider.mapStatus('failed')).toBe('failed');
  });
});

describe('PaperPaymentProvider', () => {
  test('throws a typed error when credentials are missing', async () => {
    const provider = createPaperPaymentProvider({});
    try {
      await provider.createInvoice(invoice);
      throw new Error('Expected provider to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceUnavailableError);
      expect((err as ServiceUnavailableError).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    }
  });

  test('creates a sales invoice with DD-MM-YYYY WIB dates, line items, and normalized PayPer URL', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: PaperFetchFn = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          status_code: 201,
          data: {
            id: '3fef1947-36e1-454a-a020-0d35c5186ebb',
            number: invoice.orderNumber,
            payper_url: 'stg-v2.paper.id/frTCP8B',
            payper_payment_method_url: 'stg-v2.paper.id/Pm7Xyz1',
            pdf_url: 'https://storage.googleapis.com/ppr-stg/test.pdf',
            pdf_url_short: 'stg-v2.paper.id/HX5w7Z8',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const provider = createPaperPaymentProvider({
      clientId: 'paper-client-id-123',
      clientSecret: 'paper-client-secret-456',
      baseUrl: PAPER_STAGING_BASE_URL,
      now: () => new Date('2026-12-01T18:00:00.000Z'), // 2026-12-02 01:00 WIB
      fetchFn: mockFetch,
    });

    const result = await provider.createInvoice(invoice);
    expect(capturedUrl).toBe(`${PAPER_STAGING_BASE_URL}/api/v1/store-invoice`);
    expect(capturedHeaders['client_id']).toBe('paper-client-id-123');
    expect(capturedHeaders['client_secret']).toBe('paper-client-secret-456');
    expect(capturedBody['invoice_date']).toBe('02-12-2026');
    expect(capturedBody['due_date']).toBe('02-12-2026');
    expect(capturedBody['number']).toBe(invoice.orderNumber);
    expect(capturedBody['generate_payment_link']).toBe(true);
    expect(capturedBody['send']).toEqual({ email: false, whatsapp: false, sms: false });
    expect(capturedBody['additional_fee']).toEqual({ delivery_fee: 50_000 });
    expect(capturedBody['additional_discount']).toBe(10_000);
    expect(capturedBody['additional_discount_type']).toBe('amount');
    expect(result.externalInvoiceId).toBe('3fef1947-36e1-454a-a020-0d35c5186ebb');
    expect(result.checkoutUrl).toBe('https://stg-v2.paper.id/Pm7Xyz1');
    expect(result.idempotencyReference).toBe(invoice.idempotencyReference);
  });

  test('verifies Invoice Paid callback via shared token and server-side Paper.id GET check', async () => {
    let fetchedUrl = '';
    const mockFetch: PaperFetchFn = async (input) => {
      fetchedUrl = String(input);
      return new Response(
        JSON.stringify({
          data: {
            number: invoice.orderNumber,
            status: { payment_status: 'paid', acceptance_status: 'accepted' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const provider = createPaperPaymentProvider({
      clientId: 'paper-client-id-123',
      clientSecret: 'paper-client-secret-456',
      webhookSecret: PAPER_WEBHOOK_SECRET,
      baseUrl: PAPER_PRODUCTION_BASE_URL,
      fetchFn: mockFetch,
    });

    const body = JSON.stringify({
      message: 'Invoice has been paid',
      data: {
        invoice: {
          id: 'afef0ea1-caa6-4123-9735-749df749642c',
          number: invoice.orderNumber,
          status: 'paid',
          amount_due: 0,
          total_amount: 1250000,
          updated_at: '2026-12-01 05:21:16.529804427 +0700 WIB',
        },
      },
    });

    // A wrong or missing callback token is rejected before any outbound Paper.id call.
    const callbackUrl = 'https://api.example.com/v1/webhooks/payments';
    const noHeaders = new Headers({ 'Content-Type': 'application/json' });
    expect(await provider.verifyWebhook(noHeaders, body, callbackUrl)).toBeNull();
    expect(await provider.verifyWebhook(noHeaders, body, `${callbackUrl}?token=`)).toBeNull();
    expect(await provider.verifyWebhook(noHeaders, body, `${callbackUrl}?token=wrong`)).toBeNull();
    // An explicit header always wins, so a bad header is not rescued by the URL.
    expect(
      await provider.verifyWebhook(
        new Headers({ 'x-paper-webhook-token': 'wrong' }),
        body,
        `${callbackUrl}?token=${PAPER_WEBHOOK_SECRET}`,
      ),
    ).toBeNull();

    // Missing webhookSecret must fail closed without making outbound Paper.id GET calls.
    const unconfiguredSecretProvider = createPaperPaymentProvider({
      clientId: 'paper-client-id-123',
      clientSecret: 'paper-client-secret-456',
      baseUrl: PAPER_PRODUCTION_BASE_URL,
      fetchFn: mockFetch,
    });
    expect(
      await unconfiguredSecretProvider.verifyWebhook(
        new Headers({ 'Content-Type': 'application/json' }),
        body,
      ),
    ).toBeNull();
    expect(fetchedUrl).toBe('');

    const event = await provider.verifyWebhook(
      new Headers({
        'Content-Type': 'application/json',
        'x-paper-webhook-token': PAPER_WEBHOOK_SECRET,
      }),
      body,
    );

    expect(fetchedUrl).toBe(
      `${PAPER_PRODUCTION_BASE_URL}/api/v1/sales-invoices/afef0ea1-caa6-4123-9735-749df749642c`,
    );
    expect(event?.type).toBe('paid');
    if (event?.type !== 'paid') throw new Error('Expected paid event');
    expect(event.externalInvoiceId).toBe('afef0ea1-caa6-4123-9735-749df749642c');
    expect(event.paidAt.toISOString()).toBe('2026-11-30T22:21:16.529Z');

    // Paper.id callbacks are registered as a plain URL, so the documented ?token= form must work.
    const fromQuery = await provider.verifyWebhook(
      noHeaders,
      body,
      `${callbackUrl}?token=${PAPER_WEBHOOK_SECRET}`,
    );
    expect(fromQuery).toEqual(event);
  });

  test('reports an inconclusive Paper.id lookup as retryable instead of an invalid webhook', async () => {
    let respond: () => Promise<Response> = () => Promise.reject(new Error('connection reset'));
    const provider = createPaperPaymentProvider({
      clientId: 'paper-client-id-123',
      clientSecret: 'paper-client-secret-456',
      webhookSecret: PAPER_WEBHOOK_SECRET,
      fetchFn: () => respond(),
    });
    const body = JSON.stringify({
      data: { invoice: { id: 'inv-1', status: 'paid', amount_due: 0 } },
    });
    const verify = () =>
      provider.verifyWebhook(new Headers({ 'x-paper-webhook-token': PAPER_WEBHOOK_SECRET }), body);

    const inconclusive: readonly (() => Promise<Response>)[] = [
      () => Promise.reject(new Error('connection reset')),
      () => Promise.resolve(new Response('', { status: 503 })),
      () => Promise.resolve(new Response('', { status: 429 })),
      () => Promise.resolve(new Response('<html>', { status: 200 })),
      () => Promise.resolve(Response.json({ data: {} })),
    ];
    for (const response of inconclusive) {
      respond = response;
      await expect(verify()).rejects.toThrow(ServiceUnavailableError);
      await expect(provider.getInvoiceStatus('inv-1')).rejects.toThrow(ServiceUnavailableError);
    }

    // A definitive "no such invoice" is a rejection, not an outage.
    respond = () => Promise.resolve(new Response('', { status: 404 }));
    expect(await verify()).toBeNull();
    expect(await provider.getInvoiceStatus('inv-1')).toBeNull();

    // An invoice that still has an outstanding balance is not paid.
    respond = () =>
      Promise.resolve(
        Response.json({ data: { amount_due: 10, status: { payment_status: 'paid' } } }),
      );
    expect(await provider.getInvoiceStatus('inv-1')).toBe('pending');
  });

  test('verifies Payment In callback (bank transfer / QRIS) and rejects forged callbacks when live status is unpaid', async () => {
    let liveStatus = 'paid';
    const mockFetch: PaperFetchFn = async () =>
      new Response(
        JSON.stringify({
          data: { status: { payment_status: liveStatus } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const provider = createPaperPaymentProvider({
      clientId: 'paper-client-id-123',
      clientSecret: 'paper-client-secret-456',
      webhookSecret: PAPER_WEBHOOK_SECRET,
      fetchFn: mockFetch,
    });

    const paymentInBody = JSON.stringify({
      transaction_id: '1763523712486K2',
      ref_id: 'PAY-REF/2026/12/IN/123',
      payment_info: {
        method: 'bank_transfer',
        channel: 'bca_manual',
        bank_transfer: {
          amount: 1250000,
          paid_at: '2026-12-01T05:16:59.511Z',
          status: 'PAID',
        },
      },
      additional_info: {
        invoices: [{ uuid: '580efeb6-5887-4973-ab13-099e22598adf', number: invoice.orderNumber }],
      },
      message: 'transaction succeed',
    });

    // Valid token via header + live invoice paid -> accepted
    const valid = await provider.verifyWebhook(
      new Headers({ 'x-paper-webhook-token': PAPER_WEBHOOK_SECRET }),
      paymentInBody,
    );
    expect(valid?.type).toBe('paid');
    if (valid?.type !== 'paid') throw new Error('Expected paid event');
    expect(valid.eventId).toBe('1763523712486K2');

    // Wrong webhook token -> rejected
    const badToken = await provider.verifyWebhook(
      new Headers({ 'x-paper-webhook-token': 'wrong-secret' }),
      paymentInBody,
    );
    expect(badToken).toBeNull();

    // When Paper.id live API still says unpaid/pending on an authenticated callback
    // (read-after-write lag or forged payload), refuse settlement with 503 so genuine
    // lag is retried without ever marking an unpaid order paid.
    liveStatus = 'unpaid';
    await expect(
      provider.verifyWebhook(
        new Headers({ 'x-paper-webhook-token': PAPER_WEBHOOK_SECRET }),
        paymentInBody,
      ),
    ).rejects.toThrow(ServiceUnavailableError);

    // Contradictory terminal live status (e.g. expired when callback claims paid) -> rejected (null / 401)
    liveStatus = 'expired';
    const contradictory = await provider.verifyWebhook(
      new Headers({ 'x-paper-webhook-token': PAPER_WEBHOOK_SECRET }),
      paymentInBody,
    );
    expect(contradictory).toBeNull();
  });

  test('derives attempt-unique invoice numbers on payment retries (C1)', async () => {
    const sentNumbers: string[] = [];
    const mockFetch: PaperFetchFn = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { number: string; document_reference: string };
      sentNumbers.push(body.number);
      expect(body.document_reference).toBe(invoice.orderNumber.slice(0, 25));
      return Response.json({
        data: {
          id: `paper-inv-${sentNumbers.length}`,
          number: body.number,
          payper_url: `https://pay.paper.id/${sentNumbers.length}`,
        },
      });
    };

    const paper = createPaperPaymentProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      webhookSecret: PAPER_WEBHOOK_SECRET,
      fetchFn: mockFetch,
    });
    await paper.createInvoice({ ...invoice, idempotencyReference: invoice.orderId });
    await paper.createInvoice({ ...invoice, idempotencyReference: `${invoice.orderId}:r1` });
    await paper.createInvoice({ ...invoice, idempotencyReference: `${invoice.orderId}:r2` });
    expect(sentNumbers).toEqual([
      invoice.orderNumber,
      `${invoice.orderNumber}-R1`,
      `${invoice.orderNumber}-R2`,
    ]);

    const mock = createMockPaymentProvider({ webhookToken: 'secret' });
    const first = await mock.createInvoice({ ...invoice, idempotencyReference: invoice.orderId });
    const retry1 = await mock.createInvoice({
      ...invoice,
      idempotencyReference: `${invoice.orderId}:r1`,
    });
    expect(first.externalInvoiceId).toBe(`mock_${invoice.orderNumber}`);
    expect(retry1.externalInvoiceId).toBe(`mock_${invoice.orderNumber}-R1`);
  });

  test('acknowledges non-terminal/partial webhooks as ignored and verifies multi-invoice Payment In + amounts (H5)', async () => {
    const requestedIds: string[] = [];
    const mockFetch: PaperFetchFn = async (url) => {
      const id = String(url).split('/').pop() ?? '';
      requestedIds.push(id);
      return Response.json({
        data: {
          amount_due: 0,
          total_amount: id === 'inv-a' ? 500_000 : 750_000,
          status: { payment_status: 'paid' },
        },
      });
    };

    const provider = createPaperPaymentProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      webhookSecret: PAPER_WEBHOOK_SECRET,
      fetchFn: mockFetch,
    });
    const headers = new Headers({ 'x-paper-webhook-token': PAPER_WEBHOOK_SECRET });

    // Non-terminal & partial callbacks return { type: 'ignored' } (HTTP 200), not null (HTTP 401)
    const pendingRes = await provider.verifyWebhook(
      headers,
      JSON.stringify({ data: { invoice: { id: 'inv-p', status: 'unpaid', amount_due: 100 } } }),
    );
    expect(pendingRes?.type).toBe('ignored');

    const partialRes = await provider.verifyWebhook(
      headers,
      JSON.stringify({ data: { invoice: { id: 'inv-p', status: 'paid', amount_due: 50 } } }),
    );
    expect(partialRes?.type).toBe('ignored');

    const unknownRes = await provider.verifyWebhook(headers, JSON.stringify({ ping: true }));
    expect(unknownRes?.type).toBe('ignored');
    expect(requestedIds).toHaveLength(0);

    // Multi-invoice Payment In verifies ALL invoices and carries verifiedAmountIdr
    const multiRes = await provider.verifyWebhook(
      headers,
      JSON.stringify({
        transaction_id: 'txn-multi-1',
        payment_info: { method: 'qris', qris: { status: 'PAID' } },
        additional_info: {
          invoices: [
            { uuid: 'inv-a', number: 'ORD-A' },
            { uuid: 'inv-b', number: 'ORD-B' },
          ],
        },
      }),
    );
    expect(requestedIds).toEqual(['inv-a', 'inv-b']);
    expect(multiRes?.type).toBe('paid');
    if (multiRes?.type !== 'paid') throw new Error('Expected paid event');
    expect(multiRes.externalInvoiceId).toBe('inv-a');
    expect(multiRes.verifiedAmountIdr).toBe(500_000);
    expect(multiRes.additionalEvents).toHaveLength(1);
    const second = multiRes.additionalEvents?.[0];
    expect(second?.type).toBe('paid');
    if (second?.type !== 'paid') throw new Error('Expected second paid event');
    expect(second.externalInvoiceId).toBe('inv-b');
    expect(second.verifiedAmountIdr).toBe(750_000);
  });

  test('maps Paper.id invoice and payment statuses accurately', () => {
    const provider = createPaperPaymentProvider({});
    expect(provider.mapStatus('PAID')).toBe('paid');
    expect(provider.mapStatus('settled')).toBe('paid');
    expect(provider.mapStatus('overdue')).toBe('expired');
    expect(provider.mapStatus('expired')).toBe('expired');
    expect(provider.mapStatus('cancelled')).toBe('failed');
    expect(provider.mapStatus('failed')).toBe('failed');
    expect(provider.mapStatus('unpaid')).toBe('pending');
    expect(provider.mapStatus('partially_paid')).toBe('pending');
  });
});

describe('createPaymentProvider', () => {
  test('selects the mock provider for tests and an explicit mock setting', () => {
    expect(createPaymentProvider(env).name).toBe('mock');
    expect(createPaymentProvider({ ...env, PAYMENT_PROVIDER: 'mock' }).name).toBe('mock');
  });

  test('selects the paper adapter when client credentials are present', () => {
    const provider = createPaymentProvider({
      ...env,
      NODE_ENV: 'development',
      PAYMENT_PROVIDER: 'paper',
      PAPER_CLIENT_ID: 'paper-client-id-123',
      PAPER_CLIENT_SECRET: 'paper-client-secret-456',
    });
    expect(provider.name).toBe('paper');
  });

  test('falls back to a provider that fails only when used', async () => {
    const provider = createPaymentProvider({
      ...env,
      NODE_ENV: 'development',
      PAYMENT_PROVIDER: 'paper',
      PAPER_CLIENT_ID: undefined,
      PAPER_CLIENT_SECRET: undefined,
    });
    expect(provider.name).toBe('unconfigured');
    try {
      await provider.createInvoice(invoice);
      throw new Error('Expected provider to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceUnavailableError);
      expect((err as ServiceUnavailableError).code).toBe('PAYMENT_PROVIDER_NOT_CONFIGURED');
    }
  });

  test('refuses the mock in production without an explicit opt-in and webhook secret', () => {
    const production: Env = {
      ...env,
      NODE_ENV: 'production',
      PAYMENT_PROVIDER: 'mock',
      PAYMENT_ALLOW_MOCK: 'false',
    };
    expect(() => createPaymentProvider(production)).toThrow(ServiceUnavailableError);
    // Regression H2: production mock must also require a non-default webhook secret
    expect(() => createPaymentProvider({ ...production, PAYMENT_ALLOW_MOCK: 'true' })).toThrow(
      ServiceUnavailableError,
    );
    expect(
      createPaymentProvider({
        ...production,
        PAYMENT_ALLOW_MOCK: 'true',
        PAYMENT_MOCK_WEBHOOK_SECRET: 'prod-mock-webhook-secret-99887766',
      }).name,
    ).toBe('mock');
  });

  test('requires PAPER_CLIENT_ID and PAPER_CLIENT_SECRET to be set together', () => {
    expect(() =>
      parseEnv({
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
        JWT_ACCESS_SECRET: '0123456789abcdef0123456789abcdef',
        PAPER_CLIENT_ID: 'paper-client-only',
      }),
    ).toThrow(/PAPER_CLIENT_ID/);
  });
});
