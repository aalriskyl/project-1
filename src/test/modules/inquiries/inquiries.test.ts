import { describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { createApp } from '@/app.ts';
import type { InquiryRow } from '@/db/schema/inquiries.ts';
import type { ProductRow } from '@/db/schema/products.ts';
import { decryptOutboxMail } from '@/lib/integrations/mail-outbox-crypto.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import type { InquiriesRepository } from '@/types/inquiries.types.ts';
import { createInquiriesService } from '@/modules/inquiries/inquiries.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser, UserRole } from '@/types/app.ts';
import type { InquiryListFilter } from '@/types/inquiries.types.ts';

const admin: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000901',
  email: 'admin@tsuzumi.test',
  role: 'admin',
};

class FakeInquiriesRepository implements InquiriesRepository {
  readonly rows = new Map<string, InquiryRow>();
  readonly deliveries: NonNullable<Parameters<InquiriesRepository['createWithDelivery']>[1]>[] = [];

  findByIdempotencyKey(key: string): Promise<InquiryRow | null> {
    return Promise.resolve(
      [...this.rows.values()].find((row) => row.idempotencyKey === key) ?? null,
    );
  }

  findById(id: string): Promise<InquiryRow | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  createWithDelivery(
    input: Parameters<InquiriesRepository['createWithDelivery']>[0],
    delivery?: Parameters<InquiriesRepository['createWithDelivery']>[1],
  ) {
    const now = new Date();
    const row: InquiryRow = {
      ...input,
      createdBy: input.createdBy ?? null,
      updatedBy: input.updatedBy ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    if (delivery !== undefined) {
      this.deliveries.push(delivery);
    }
    return Promise.resolve(row);
  }

  private matchesFilter(row: InquiryRow, filter?: InquiryListFilter): boolean {
    if (filter?.status !== undefined && row.status !== filter.status) return false;
    if (filter?.location !== undefined && row.location !== filter.location) return false;
    if (
      filter?.salesName !== undefined &&
      (row.salesName === null ||
        !row.salesName.toLowerCase().includes(filter.salesName.toLowerCase()))
    ) {
      return false;
    }
    if (
      filter?.productId !== undefined &&
      row.productId !== filter.productId &&
      !row.items.some((item) => item.productId === filter.productId)
    ) {
      return false;
    }
    if (
      filter?.createdFrom !== undefined &&
      row.createdAt.getTime() < filter.createdFrom.getTime()
    ) {
      return false;
    }
    if (filter?.createdTo !== undefined && row.createdAt.getTime() > filter.createdTo.getTime()) {
      return false;
    }
    return true;
  }

  listCursor({ limit, filter }: { limit: number; filter?: InquiryListFilter | undefined }) {
    const rows = [...this.rows.values()]
      .filter((row) => this.matchesFilter(row, filter))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, limit);
    return Promise.resolve(rows);
  }

  listOffset({
    limit,
    offset,
    filter,
  }: {
    limit: number;
    offset: number;
    filter?: InquiryListFilter | undefined;
  }) {
    const rows = [...this.rows.values()]
      .filter((row) => this.matchesFilter(row, filter))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return Promise.resolve({ items: rows.slice(offset, offset + limit), total: rows.length });
  }

  updateById(id: string, patch: Parameters<InquiriesRepository['updateById']>[1], now: Date) {
    const row = this.rows.get(id);
    if (row === undefined) return Promise.resolve(null);
    const updated: InquiryRow = { ...row, ...patch, updatedAt: now };
    this.rows.set(id, updated);
    return Promise.resolve(updated);
  }

  bulkUpdateStatus(ids: readonly string[], status: InquiryRow['status'], now: Date) {
    for (const id of ids) {
      if (!this.rows.has(id)) {
        return Promise.reject(
          new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND'),
        );
      }
    }
    for (const id of ids) {
      const existing = this.rows.get(id);
      if (existing !== undefined) {
        this.rows.set(id, { ...existing, status, updatedAt: now });
      }
    }
    return Promise.resolve([...ids]);
  }

  bulkDeleteByIds(ids: readonly string[]) {
    for (const id of ids) {
      if (!this.rows.has(id)) {
        return Promise.reject(
          new NotFoundError('One or more inquiries were not found', 'RESOURCE_NOT_FOUND'),
        );
      }
    }
    for (const id of ids) {
      this.rows.delete(id);
    }
    return Promise.resolve([...ids]);
  }
}

async function setup() {
  const store = createInMemoryDatastore();
  store.seedUser({
    id: admin.id,
    email: admin.email,
    passwordHash: 'hash',
    displayName: 'Admin',
    role: 'admin' as UserRole,
  });
  const repo = new FakeInquiriesRepository();
  const usersService = createUsersService(store.usersRepo);
  const inquiryService = createInquiriesService({
    inquiriesRepo: repo,
    productsRepo: store.productsRepo,
    resolveAdminDisplayName: async (actor) =>
      (await usersService.getUserById(actor, actor.id)).displayName,
  });
  const token = (await signAccessToken(admin)).token;
  store.seedUser({
    id: '01936c8e-7f2a-7000-8000-000000000902',
    email: 'user@tsuzumi.test',
    passwordHash: 'hash',
    displayName: 'Regular User',
    role: 'user' as UserRole,
  });
  const userToken = (
    await signAccessToken({
      id: '01936c8e-7f2a-7000-8000-000000000902',
      email: 'user@tsuzumi.test',
      role: 'user',
    })
  ).token;
  const testApp = createApp({
    authService: createAuthService(store.authRepo),
    usersService,
    inquiryService,
    checkReadiness: () => Promise.resolve(true),
  });
  return { testApp, store, repo, token, userToken };
}

const body = {
  name: 'Andi Saputra',
  email: 'andi@example.com',
  phone: '+628123456789',
  message: 'Saya ingin penawaran harga genset 30 kVA untuk proyek industri.',
};

describe('Inquiries module', () => {
  test('submits with idempotency and rejects invalid input', async () => {
    const { testApp, repo } = await setup();
    const headers = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'rfq-01936c8e-7f2a-7000-8000-000000000401',
    };

    const first = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { data: { id: string; inquiryNumber: string } };
    expect(firstBody.data.id).toBeDefined();
    expect(firstBody.data.inquiryNumber).toMatch(/^PEN-\d{8}-\d{4}$/);

    const retry = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const retryBody = (await retry.json()) as { data: { id: string; inquiryNumber: string } };
    expect(retryBody.data.id).toBe(firstBody.data.id);
    expect(retryBody.data.inquiryNumber).toBe(firstBody.data.inquiryNumber);
    expect(repo.rows.size).toBe(1);

    const mismatched = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, message: `${body.message} Updated` }),
    });
    expect(mismatched.status).toBe(409);

    const invalid = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { ...headers, 'Idempotency-Key': 'rfq-other-key-123' },
      body: JSON.stringify({ ...body, message: 'short' }),
    });
    expect(invalid.status).toBe(422);

    const withoutKey = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(withoutKey.status).toBe(201);
  });

  test('rejects control characters in JSON bodies with 422', async () => {
    const { testApp } = await setup();
    const response = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `qa-control-${Date.now()}`,
      },
      body: JSON.stringify({
        name: 'A\u0000B',
        email: 'qa@example.com',
        message: 'valid message here',
      }),
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as { errorCode?: string };
    expect(body.errorCode).toBe('VALIDATION_ERROR');
  });

  test('rejects a concurrent idempotency-key race with a different body', async () => {
    const store = createInMemoryDatastore();
    const repo = new FakeInquiriesRepository();
    // Simulate the unique-index fallback returning the winner's row.
    repo.createWithDelivery = (input) => {
      const now = new Date();
      return Promise.resolve({
        ...input,
        requestFingerprint: 'a-different-request',
        createdBy: input.createdBy ?? null,
        updatedBy: input.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });
    };
    const service = createInquiriesService({
      inquiriesRepo: repo,
      productsRepo: store.productsRepo,
    });
    await expect(service.submit(body, 'rfq-race-key')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
  });

  test('enforces admin access and supports status updates', async () => {
    const { testApp, repo, token, userToken } = await setup();
    expect((await testApp.request('/v1/admin/inquiries')).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/admin/inquiries', {
          headers: { Authorization: `Bearer ${userToken}` },
        })
      ).status,
    ).toBe(403);

    const submitted = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'rfq-admin-flow-001',
      },
      body: JSON.stringify(body),
    });
    const id = ((await submitted.json()) as { data: { id: string } }).data.id;

    const list = await testApp.request('/v1/admin/inquiries', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(list.status).toBe(200);

    const updated = await testApp.request(`/v1/admin/inquiries/${id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'contacted' }),
    });
    expect(updated.status).toBe(200);
    expect(repo.rows.get(id)?.status).toBe('contacted');
  });

  test('filters admin inquiries by createdFrom/createdTo date range and rejects reversed dates with 422', async () => {
    const { testApp, repo, token } = await setup();
    const octDate = new Date('2026-10-15T10:00:00.000Z');
    const novDate = new Date('2026-11-15T10:00:00.000Z');
    const decDate = new Date('2026-12-02T10:00:00.000Z');

    const seed = (id: string, createdAt: Date) => {
      repo.rows.set(id, {
        id,
        inquiryNumber: `PEN-15112026-1001`,
        productId: null,
        items: [],
        name: 'Buyer',
        email: 'buyer@example.com',
        phone: null,
        location: null,
        salesName: null,
        message: 'Inquiry message body',
        status: 'new',
        idempotencyKey: `key-${id}`,
        requestFingerprint: `fp-${id}`,
        createdBy: null,
        updatedBy: null,
        createdAt,
        updatedAt: createdAt,
      });
    };

    const octId = '01936c8e-7f2a-7000-8000-000000000801';
    const novId = '01936c8e-7f2a-7000-8000-000000000802';
    const decId = '01936c8e-7f2a-7000-8000-000000000803';
    seed(octId, octDate);
    seed(novId, novDate);
    seed(decId, decDate);

    const headers = { Authorization: `Bearer ${token}` };

    const novOnly = (await (
      await testApp.request('/v1/admin/inquiries?createdFrom=2026-11-01&createdTo=2026-11-30', {
        headers,
      })
    ).json()) as { data: { id: string }[] };
    expect(novOnly.data.map((row) => row.id)).toEqual([novId]);

    const fromNovPage = (await (
      await testApp.request('/v1/admin/inquiries?createdFrom=2026-11-01&page=1&limit=10', {
        headers,
      })
    ).json()) as { data: { id: string }[]; meta: { total: number } };
    expect(fromNovPage.meta.total).toBe(2);
    expect(fromNovPage.data.map((row) => row.id)).toEqual([decId, novId]);

    const reversedRes = await testApp.request(
      '/v1/admin/inquiries?createdFrom=2026-12-01&createdTo=2026-11-01',
      { headers },
    );
    expect(reversedRes.status).toBe(422);
  });

  test('snapshots multi-product items with quantities, specs, and prices, supports legacy productId, and exposes GET /v1/admin/inquiries/:id', async () => {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: admin.id,
      email: admin.email,
      passwordHash: 'hash',
      displayName: 'Admin',
      role: 'admin' as UserRole,
    });
    const token = (await signAccessToken(admin)).token;
    const repo = new FakeInquiriesRepository();

    const p1Id = '01936c8e-7f2a-7000-8000-000000000201';
    const p2Id = '01936c8e-7f2a-7000-8000-000000000202';
    const missingId = '01936c8e-7f2a-7000-8000-000000000299';
    const now = new Date();

    const catalog = new Map<string, ProductRow>([
      [
        p1Id,
        {
          id: p1Id,
          categoryId: '01936c8e-7f2a-7000-8000-000000000101',
          brandId: null,
          brandSlug: 'tsuzumi',
          name: 'Tsuzumi TDG 10000S',
          slug: 'tsuzumi-tdg-10000s',
          sku: 'TSZ-TDG10000S',
          productType: 'equipment',
          descriptionMd: null,
          metaTitle: null,
          metaDescription: null,
          focusKeyword: null,
          canonicalUrl: null,
          noIndex: false,
          ogImageUrl: null,
          priceIdr: 25_000_000,
          requiresQuote: false,
          stock: 10,
          isFeatured: false,
          isActive: true,
          primaryImageUrl: 'https://cdn.example.com/tdg10000s.webp',
          brochureUrl: null,
          media: [],
          specs: { rated_power_kva: 10, silent_canopy: true },
          customSpecs: [{ label: 'Engine', value: 'Tsuzumi Diesel', unit: '4-stroke' }],
          lengthCm: null,
          widthCm: null,
          heightCm: null,
          weightKg: null,
          ratingAvg: '0.00',
          reviewCount: 0,
          searchVector: '',
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          createdBy: null,
          updatedBy: null,
        },
      ],
      [
        p2Id,
        {
          id: p2Id,
          categoryId: '01936c8e-7f2a-7000-8000-000000000101',
          brandId: null,
          brandSlug: 'perkins',
          name: 'Perkins 100 kVA Silent',
          slug: 'perkins-100-kva-silent',
          sku: 'PRK-100S',
          productType: 'equipment',
          descriptionMd: null,
          metaTitle: null,
          metaDescription: null,
          focusKeyword: null,
          canonicalUrl: null,
          noIndex: false,
          ogImageUrl: null,
          priceIdr: 180_000_000,
          requiresQuote: true,
          stock: 2,
          isFeatured: true,
          isActive: true,
          primaryImageUrl: null,
          brochureUrl: null,
          media: [],
          specs: { rated_power_kva: 100, voltage: '380V' },
          customSpecs: [],
          lengthCm: null,
          widthCm: null,
          heightCm: null,
          weightKg: null,
          ratingAvg: '0.00',
          reviewCount: 0,
          searchVector: '',
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          createdBy: null,
          updatedBy: null,
        },
      ],
    ]);

    const inquiryService = createInquiriesService({
      inquiriesRepo: repo,
      productsRepo: {
        findActiveByIds: (ids) =>
          Promise.resolve(
            ids
              .map((id) => catalog.get(id))
              .filter((row): row is NonNullable<typeof row> => row !== undefined),
          ),
      },
    });

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      inquiryService,
      checkReadiness: () => Promise.resolve(true),
    });

    // 1. Multi-product RFQ with quantities
    const multiRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'rfq-multi-products-001',
      },
      body: JSON.stringify({
        ...body,
        items: [
          { productId: p1Id, quantity: 2 },
          { productId: p2Id, quantity: 1 },
        ],
      }),
    });
    expect(multiRes.status).toBe(201);
    const multiJson = (await multiRes.json()) as {
      data: {
        id: string;
        productId: string | null;
        estimatedTotalIdr: number;
        items: {
          productId: string;
          name: string;
          sku: string | null;
          quantity: number;
          unitPriceIdr: number;
          lineTotalIdr: number;
          requiresQuote: boolean;
          specs: Record<string, string | number | boolean>;
          customSpecs: { label: string; value: string; unit?: string }[];
        }[];
      };
    };
    expect(multiJson.data.productId).toBe(p1Id);
    expect(multiJson.data.estimatedTotalIdr).toBe(230_000_000);
    expect(multiJson.data.items).toHaveLength(2);
    expect(multiJson.data.items[0]).toMatchObject({
      productId: p1Id,
      name: 'Tsuzumi TDG 10000S',
      sku: 'TSZ-TDG10000S',
      quantity: 2,
      unitPriceIdr: 25_000_000,
      lineTotalIdr: 50_000_000,
      requiresQuote: false,
      specs: { rated_power_kva: 10, silent_canopy: true },
      customSpecs: [{ label: 'Engine', value: 'Tsuzumi Diesel', unit: '4-stroke' }],
    });
    expect(multiJson.data.items[1]).toMatchObject({
      productId: p2Id,
      quantity: 1,
      unitPriceIdr: 180_000_000,
      lineTotalIdr: 180_000_000,
      requiresQuote: true,
      specs: { rated_power_kva: 100, voltage: '380V' },
    });

    // 2. Idempotency conflict if quantity changes under same Idempotency-Key
    const conflictRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'rfq-multi-products-001',
      },
      body: JSON.stringify({
        ...body,
        items: [
          { productId: p1Id, quantity: 3 },
          { productId: p2Id, quantity: 1 },
        ],
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 3. Mutate catalog price after submission — admin GET /:id still reflects original snapshot
    const p1 = catalog.get(p1Id);
    if (p1 !== undefined) p1.priceIdr = 99_000_000;

    const adminHeaders = { Authorization: `Bearer ${token}` };
    const detailRes = await testApp.request(`/v1/admin/inquiries/${multiJson.data.id}`, {
      headers: adminHeaders,
    });
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      data: { estimatedTotalIdr: number; items: { unitPriceIdr: number }[] };
    };
    expect(detailJson.data.items[0]?.unitPriceIdr).toBe(25_000_000);
    expect(detailJson.data.estimatedTotalIdr).toBe(230_000_000);

    // 4. Filter by second product ID matches inside items
    const filterRes = await testApp.request(`/v1/admin/inquiries?productId=${p2Id}`, {
      headers: adminHeaders,
    });
    expect(filterRes.status).toBe(200);
    const filterJson = (await filterRes.json()) as { data: { id: string }[] };
    expect(filterJson.data.map((r) => r.id)).toEqual([multiJson.data.id]);

    // 5. Legacy productId shortcut populates items with quantity: 1
    const legacyRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'rfq-legacy-single-001',
      },
      body: JSON.stringify({ ...body, productId: p2Id }),
    });
    expect(legacyRes.status).toBe(201);
    const legacyJson = (await legacyRes.json()) as {
      data: { items: { productId: string; quantity: number; unitPriceIdr: number }[] };
    };
    expect(legacyJson.data.items).toHaveLength(1);
    expect(legacyJson.data.items[0]).toMatchObject({
      productId: p2Id,
      quantity: 1,
      unitPriceIdr: 180_000_000,
    });

    // 6. Negative paths: 404 unknown product, 422 duplicate productId, 422 both productId + items, 404 unknown inquiry ID
    expect(
      (
        await testApp.request('/v1/inquiries', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'rfq-missing-prod-001',
          },
          body: JSON.stringify({ ...body, items: [{ productId: missingId, quantity: 1 }] }),
        })
      ).status,
    ).toBe(404);

    expect(
      (
        await testApp.request('/v1/inquiries', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'rfq-dup-prod-001',
          },
          body: JSON.stringify({
            ...body,
            items: [
              { productId: p1Id, quantity: 1 },
              { productId: p1Id, quantity: 2 },
            ],
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request('/v1/inquiries', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'rfq-both-fields-001',
          },
          body: JSON.stringify({
            ...body,
            productId: p1Id,
            items: [{ productId: p2Id, quantity: 1 }],
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request(`/v1/admin/inquiries/${missingId}`, {
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404);

    // Single DELETE /v1/admin/inquiries/:id removes inquiry (204) and returns 404 thereafter
    expect(
      (
        await testApp.request(`/v1/admin/inquiries/${multiJson.data.id}`, {
          method: 'DELETE',
          headers: adminHeaders,
        })
      ).status,
    ).toBe(204);
    expect(
      (
        await testApp.request(`/v1/admin/inquiries/${multiJson.data.id}`, {
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404);
  });

  test('POST /v1/inquiries supports PIC (salesName & location), optional message/idempotency, snapshots product details, and enqueues sales mail', async () => {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: admin.id,
      email: admin.email,
      passwordHash: 'hash',
      displayName: 'Admin',
      role: 'admin' as UserRole,
    });
    const token = (await signAccessToken(admin)).token;
    const repo = new FakeInquiriesRepository();
    const mailEncryptionKey = 'a'.repeat(64);

    const productId = '01936c8e-7f2a-7000-8000-000000000301';
    const inactiveProductId = '01936c8e-7f2a-7000-8000-000000000302';
    const now = new Date();

    const activeProduct: ProductRow = {
      id: productId,
      categoryId: '01936c8e-7f2a-7000-8000-000000000101',
      brandId: null,
      brandSlug: 'tsuzumi',
      name: 'Tsuzumi TDG 30000S Silent',
      slug: 'tsuzumi-tdg-30000s-silent',
      sku: 'TSZ-TDG30000S',
      productType: 'equipment',
      descriptionMd: null,
      metaTitle: null,
      metaDescription: null,
      focusKeyword: null,
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: null,
      priceIdr: 85_000_000,
      requiresQuote: false,
      stock: 4,
      isFeatured: true,
      isActive: true,
      primaryImageUrl: 'https://cdn.example.com/tdg30000s.webp',
      brochureUrl: null,
      media: [],
      specs: { rated_power_kva: 30, phase: '3-phase' },
      customSpecs: [{ label: 'Alternator', value: 'Stamford', unit: 'Brushless' }],
      lengthCm: null,
      widthCm: null,
      heightCm: null,
      weightKg: null,
      ratingAvg: '0.00',
      reviewCount: 0,
      searchVector: '',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      createdBy: null,
      updatedBy: null,
    };

    const inquiryService = createInquiriesService({
      inquiriesRepo: repo,
      productsRepo: {
        findActiveByIds: (ids) => Promise.resolve(ids.includes(productId) ? [activeProduct] : []),
      },
      notificationEmail: 'sales@tsuzumi.test',
      mailEncryptionKey,
    });

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      inquiryService,
      checkReadiness: () => Promise.resolve(true),
    });

    // 1. Invalid PIC location -> 422
    const invalidLocation = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId,
        name: 'Budi Santoso',
        email: 'budi@example.com',
        phone: '+6281234567890',
        pic: { salesName: 'Rina', location: 'bandung' },
      }),
    });
    expect(invalidLocation.status).toBe(422);

    // 2. Inactive / unknown product -> 404 PRODUCT_NOT_FOUND
    const unknownProductRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        productId: inactiveProductId,
        name: 'Budi Santoso',
        email: 'budi@example.com',
        phone: '+6281234567890',
        pic: { salesName: 'Rina', location: 'jakarta' },
      }),
    });
    expect(unknownProductRes.status).toBe(404);
    expect(((await unknownProductRes.json()) as { errorCode?: string }).errorCode).toBe(
      'PRODUCT_NOT_FOUND',
    );

    // 3. Valid submission WITHOUT Idempotency-Key and WITHOUT message -> 201 with product snapshot + PIC + sales email
    const createdRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ productId, quantity: 1 }],
        name: 'Budi Santoso',
        email: 'budi@example.com',
        phone: '+6281234567890',
        pic: { salesName: 'Rina', location: 'surabaya' },
      }),
    });
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as {
      data: {
        id: string;
        inquiryNumber: string;
        pic: { salesName: string | null; location: string | null };
        estimatedTotalIdr: number;
        status: string;
        createdAt: string;
        items: {
          productId: string;
          name: string;
          slug: string;
          sku: string | null;
          quantity: number;
          unitPriceIdr: number;
          lineTotalIdr: number;
          requiresQuote: boolean;
          specs: Record<string, string | number | boolean>;
          customSpecs: { label: string; value: string; unit?: string }[];
          primaryImageUrl: string | null;
        }[];
      };
    };
    expect(createdJson.data.status).toBe('new');
    expect(createdJson.data.inquiryNumber).toMatch(/^PEN-\d{8}-\d{4}$/);
    expect(createdJson.data.pic).toEqual({ salesName: 'Rina', location: 'surabaya' });
    expect(createdJson.data.estimatedTotalIdr).toBe(85_000_000);
    expect(createdJson.data.items[0]).toEqual({
      productId,
      name: 'Tsuzumi TDG 30000S Silent',
      slug: 'tsuzumi-tdg-30000s-silent',
      sku: 'TSZ-TDG30000S',
      quantity: 1,
      unitPriceIdr: 85_000_000,
      lineTotalIdr: 85_000_000,
      requiresQuote: false,
      specs: { rated_power_kva: 30, phase: '3-phase' },
      customSpecs: [{ label: 'Alternator', value: 'Stamford', unit: 'Brushless' }],
      primaryImageUrl: 'https://cdn.example.com/tdg30000s.webp',
    });

    // Verify admin can inspect full persisted record & filter by location and salesName
    const adminDetailRes = await testApp.request(`/v1/admin/inquiries/${createdJson.data.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(adminDetailRes.status).toBe(200);
    const adminDetail = (await adminDetailRes.json()) as {
      data: {
        inquiryNumber: string;
        name: string;
        email: string;
        phone: string | null;
        pic: { salesName: string | null; location: string | null };
        productId: string | null;
      };
    };
    expect(adminDetail.data).toMatchObject({
      inquiryNumber: createdJson.data.inquiryNumber,
      name: 'Budi Santoso',
      email: 'budi@example.com',
      phone: '+6281234567890',
      pic: { salesName: 'Rina', location: 'surabaya' },
      productId,
    });

    const surabayaList = (await (
      await testApp.request('/v1/admin/inquiries?location=surabaya&salesName=rin', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { data: { id: string }[] };
    expect(surabayaList.data.map((r) => r.id)).toEqual([createdJson.data.id]);

    const makassarList = (await (
      await testApp.request('/v1/admin/inquiries?location=makassar', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { data: { id: string }[] };
    expect(makassarList.data).toHaveLength(0);

    // Verify encrypted sales notification email payload
    expect(repo.deliveries).toHaveLength(1);
    const firstDelivery = repo.deliveries[0];
    if (firstDelivery === undefined) throw new Error('Expected sales inquiry delivery');
    const decrypted = await decryptOutboxMail(firstDelivery.payload, mailEncryptionKey);
    expect(decrypted.kind).toBe('inquiry');
    if (decrypted.kind !== 'inquiry') throw new Error('Expected inquiry mail');
    expect(decrypted.input.to).toBe('sales@tsuzumi.test');
    expect(decrypted.input.replyTo).toBe('budi@example.com');
    expect(decrypted.input.subject).toContain('[SURABAYA]');
    expect(decrypted.input.subject).toContain(createdJson.data.inquiryNumber);
    expect(decrypted.input.subject).toContain('Tsuzumi TDG 30000S Silent');
    expect(decrypted.input.text).toContain(`Inquiry Number: ${createdJson.data.inquiryNumber}`);
    expect(decrypted.input.text).toContain('PIC Sales: Rina');
    expect(decrypted.input.text).toContain('PIC Location: surabaya');
    expect(decrypted.input.text).toContain('Budi Santoso');
    expect(decrypted.input.text).toContain('+6281234567890');
    expect(decrypted.input.text).toContain('TSZ-TDG30000S');

    // 4. Optional Idempotency-Key supports replay and 409 conflict on payload/PIC mismatch
    const idempPayload = {
      items: [{ productId, quantity: 2 }],
      name: 'Siti Aminah',
      email: 'siti@example.com',
      phone: '+628551112223',
      pic: { salesName: 'Andi', location: 'bekasi' as const },
      message: 'Mohon kirim penawaran resmi untuk 2 unit genset 30 kVA.',
    };
    const idempHeaders = {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'sales-idemp-key-001',
    };

    const firstIdemp = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: idempHeaders,
      body: JSON.stringify(idempPayload),
    });
    expect(firstIdemp.status).toBe(201);
    const firstIdempJson = (await firstIdemp.json()) as {
      data: {
        id: string;
        inquiryNumber: string;
        estimatedTotalIdr: number;
        items: { quantity: number }[];
      };
    };
    expect(firstIdempJson.data.inquiryNumber).toMatch(/^PEN-\d{8}-\d{4}$/);
    expect(firstIdempJson.data.estimatedTotalIdr).toBe(170_000_000);
    expect(firstIdempJson.data.items[0]?.quantity).toBe(2);

    const replayIdemp = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: idempHeaders,
      body: JSON.stringify(idempPayload),
    });
    expect(replayIdemp.status).toBe(201);
    const replayIdempJson = (await replayIdemp.json()) as {
      data: { id: string; inquiryNumber: string };
    };
    expect(replayIdempJson.data.id).toBe(firstIdempJson.data.id);
    expect(replayIdempJson.data.inquiryNumber).toBe(firstIdempJson.data.inquiryNumber);

    const conflictIdemp = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: idempHeaders,
      body: JSON.stringify({ ...idempPayload, pic: { salesName: 'Andi', location: 'jakarta' } }),
    });
    expect(conflictIdemp.status).toBe(409);
  });

  test('POST /v1/admin/inquiries creates inquiry with PEN-[SALESNAME]-[DDMMYYYY]-[4NUMBER], supports fallback displayName, RBAC, and collision retry', async () => {
    const { testApp, store, repo, token, userToken } = await setup();

    // Seed an active category + product
    const catId = '01936c8e-7f2a-7000-8000-000000000105';
    const prodId = '01936c8e-7f2a-7000-8000-000000000305';
    const now = new Date();
    await store.catalogRepo.create({
      id: catId,
      parentId: null,
      name: 'Genset Admin Inquiry',
      slug: 'genset-admin-inquiry',
      description: null,
      imageUrl: null,
      bannerImageUrl: null,
      sortOrder: 0,
      isActive: true,
      metaTitle: null,
      metaDescription: null,
      focusKeyword: null,
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: null,
      specSchema: [],
      createdBy: null,
      updatedBy: null,
    });
    await store.productsRepo.create({
      id: prodId,
      categoryId: catId,
      brandId: null,
      brandSlug: null,
      name: 'Tsuzumi TDG 50000S',
      slug: 'tsuzumi-tdg-50000s',
      sku: 'TSZ-TDG50000S',
      productType: 'equipment',
      descriptionMd: null,
      metaTitle: null,
      metaDescription: null,
      focusKeyword: null,
      canonicalUrl: null,
      noIndex: false,
      ogImageUrl: null,
      priceIdr: 120_000_000,
      requiresQuote: true,
      stock: 3,
      isFeatured: false,
      isActive: true,
      primaryImageUrl: null,
      brochureUrl: null,
      media: [],
      specs: {},
      customSpecs: [],
      lengthCm: null,
      widthCm: null,
      heightCm: null,
      weightKg: null,
      createdBy: null,
      updatedBy: null,
    });

    const payload = {
      items: [{ productId: prodId, quantity: 2 }],
      name: 'PT Konstruksi Jaya',
      email: 'procurement@konstruksi.co.id',
      phone: '+628119988776',
      pic: { salesName: 'Andi', location: 'tangerang' as const },
      message: 'Penawaran resmi genset 50 kVA dibuat langsung oleh tim sales.',
    };

    // 1. Auth & RBAC enforcement
    expect(
      (
        await testApp.request('/v1/admin/inquiries', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await testApp.request('/v1/admin/inquiries', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${userToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        })
      ).status,
    ).toBe(403);

    // 2. Admin creates with explicit pic.salesName -> PEN-ANDI-DDMMYYYY-4DIGITS
    const createdRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'admin-pen-001',
      },
      body: JSON.stringify(payload),
    });
    expect(createdRes.status).toBe(201);
    const createdJson = (await createdRes.json()) as {
      data: {
        id: string;
        inquiryNumber: string;
        pic: { salesName: string | null; location: string | null };
        estimatedTotalIdr: number;
      };
    };
    expect(createdJson.data.pic).toEqual({ salesName: 'Andi', location: 'tangerang' });
    expect(createdJson.data.estimatedTotalIdr).toBe(240_000_000);
    expect(createdJson.data.inquiryNumber).toMatch(/^PEN-ANDI-\d{8}-\d{4}$/);

    // No internal email alert queued for admin-created inquiry
    expect(repo.deliveries).toHaveLength(0);

    // Replay returns identical inquiryNumber & id; payload change -> 409
    const replayRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'admin-pen-001',
      },
      body: JSON.stringify(payload),
    });
    expect(replayRes.status).toBe(201);
    expect(
      ((await replayRes.json()) as { data: { inquiryNumber: string } }).data.inquiryNumber,
    ).toBe(createdJson.data.inquiryNumber);

    const conflictRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'admin-pen-001',
      },
      body: JSON.stringify({ ...payload, pic: { salesName: 'Budi', location: 'tangerang' } }),
    });
    expect(conflictRes.status).toBe(409);

    // 3. Full PATCH /v1/admin/inquiries/:id updates status, PIC, contact, message, and items; rejects empty PATCH (422)
    const emptyPatch = await testApp.request(`/v1/admin/inquiries/${createdJson.data.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(emptyPatch.status).toBe(422);

    const fullPatch = await testApp.request(`/v1/admin/inquiries/${createdJson.data.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        status: 'contacted',
        pic: { salesName: 'Dewi', location: 'makassar' },
        name: 'PT Konstruksi Nusantara',
        items: [{ productId: prodId, quantity: 3 }],
      }),
    });
    expect(fullPatch.status).toBe(200);
    const patchedJson = (await fullPatch.json()) as {
      data: {
        status: string;
        name: string;
        pic: { salesName: string | null; location: string | null };
        estimatedTotalIdr: number;
      };
    };
    expect(patchedJson.data).toMatchObject({
      status: 'contacted',
      name: 'PT Konstruksi Nusantara',
      pic: { salesName: 'Dewi', location: 'makassar' },
      estimatedTotalIdr: 360_000_000,
    });

    // 4. Omitting salesName falls back to logged-in admin displayName ('Admin' -> ADMIN)
    const fallbackRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...payload,
        pic: { location: 'tangerang' },
      }),
    });
    expect(fallbackRes.status).toBe(201);
    const fallbackJson = (await fallbackRes.json()) as {
      data: { inquiryNumber: string; pic: { salesName: string | null; location: string | null } };
    };
    expect(fallbackJson.data.pic).toEqual({ salesName: 'Admin', location: 'tangerang' });
    expect(fallbackJson.data.inquiryNumber).toMatch(/^PEN-ADMIN-\d{8}-\d{4}$/);

    // 5. Retries cleanly if inquiry_number collides once on Postgres unique constraint (23505)
    let collideOnce = true;
    const origCreate = repo.createWithDelivery.bind(repo);
    repo.createWithDelivery = (input, delivery) => {
      if (collideOnce) {
        collideOnce = false;
        const pgErr = Object.assign(new postgres.PostgresError('duplicate key value'), {
          code: '23505',
          constraint_name: 'inquiries_inquiry_number_uidx',
        });
        return Promise.reject(pgErr);
      }
      return origCreate(input, delivery);
    };
    const retriedRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...payload, pic: { salesName: 'Budi Wijaya', location: 'jakarta' } }),
    });
    expect(retriedRes.status).toBe(201);
    const retriedJson = (await retriedRes.json()) as {
      data: { inquiryNumber: string; pic: { salesName: string | null; location: string | null } };
    };
    expect(retriedJson.data.pic).toEqual({ salesName: 'Budi Wijaya', location: 'jakarta' });
    expect(retriedJson.data.inquiryNumber).toMatch(/^PEN-BUDIWIJAYA-\d{8}-\d{4}$/);
    expect(now).toBeInstanceOf(Date);
  });

  test('requires valid phone on create and normalizes local/spaced phones to canonical E.164', async () => {
    const { testApp, token } = await setup();

    // Missing phone -> 422 on both public and admin create
    const missingPublic = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'No Phone',
        email: 'nophone@example.com',
        message: 'Inquiry without phone should fail validation.',
      }),
    });
    expect(missingPublic.status).toBe(422);

    const missingAdmin = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'No Phone Admin',
        email: 'nophone-admin@example.com',
        pic: { salesName: 'Andi', location: 'jakarta' },
        message: 'Admin inquiry without phone should fail validation.',
      }),
    });
    expect(missingAdmin.status).toBe(422);

    // Invalid phone strings -> 422
    for (const badPhone of ['---', '12345', '0812-abc-7890', '+08123456789']) {
      const badRes = await testApp.request('/v1/inquiries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, phone: badPhone }),
      });
      expect(badRes.status).toBe(422);
    }

    // Local Indonesian format with dashes normalizes to canonical E.164 (verified via admin detail)
    const localRes = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, phone: '0812-3456-7890' }),
    });
    expect(localRes.status).toBe(201);
    const localData = (await localRes.json()) as { data: { id: string } };
    const localDetailRes = await testApp.request(`/v1/admin/inquiries/${localData.data.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(localDetailRes.status).toBe(200);
    const localDetail = (await localDetailRes.json()) as { data: { phone: string | null } };
    expect(localDetail.data.phone).toBe('+6281234567890');

    // Bare country code with spaces normalizes on admin create
    const adminRes = await testApp.request('/v1/admin/inquiries', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'PT Normalisasi',
        email: 'norm@example.com',
        phone: '62 813 9988 7766',
        pic: { salesName: 'Andi', location: 'jakarta' },
        message: 'Admin inquiry phone normalization test.',
      }),
    });
    expect(adminRes.status).toBe(201);
    const adminData = (await adminRes.json()) as { data: { id: string; phone: string | null } };
    expect(adminData.data.phone).toBe('+6281399887766');

    // Admin PATCH normalizes updated phone and rejects invalid phone
    const badPatch = await testApp.request(`/v1/admin/inquiries/${adminData.data.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '---' }),
    });
    expect(badPatch.status).toBe(422);

    const goodPatch = await testApp.request(`/v1/admin/inquiries/${adminData.data.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(0812) 1111-2222' }),
    });
    expect(goodPatch.status).toBe(200);
    const patchedData = (await goodPatch.json()) as { data: { phone: string | null } };
    expect(patchedData.data.phone).toBe('+6281211112222');
  });
});
