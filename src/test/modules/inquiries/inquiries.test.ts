import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { InquiryRow } from '@/db/schema/inquiries.ts';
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

  findByIdempotencyKey(key: string): Promise<InquiryRow | null> {
    return Promise.resolve(
      [...this.rows.values()].find((row) => row.idempotencyKey === key) ?? null,
    );
  }

  findById(id: string): Promise<InquiryRow | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  createWithDelivery(input: Parameters<InquiriesRepository['createWithDelivery']>[0]) {
    const now = new Date();
    const row: InquiryRow = {
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return Promise.resolve(row);
  }

  private matchesFilter(row: InquiryRow, filter?: InquiryListFilter): boolean {
    if (filter?.status !== undefined && row.status !== filter.status) return false;
    if (filter?.productId !== undefined && row.productId !== filter.productId) return false;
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

  updateStatus(id: string, status: InquiryRow['status'], now: Date) {
    const row = this.rows.get(id);
    if (row === undefined) return Promise.resolve(null);
    const updated = { ...row, status, updatedAt: now };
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
  const inquiryService = createInquiriesService({
    inquiriesRepo: repo,
    productsRepo: { findActiveByIds: () => Promise.resolve([]) },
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
    usersService: createUsersService(store.usersRepo),
    inquiryService,
    checkReadiness: () => Promise.resolve(true),
  });
  return { testApp, repo, token, userToken };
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
    const firstBody = (await first.json()) as { data: { id: string } };
    expect(firstBody.data.id).toBeDefined();

    const retry = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const retryBody = (await retry.json()) as { data: { id: string } };
    expect(retryBody.data.id).toBe(firstBody.data.id);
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

    const missingKey = await testApp.request('/v1/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(missingKey.status).toBe(422);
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
        productId: null,
        name: 'Buyer',
        email: 'buyer@example.com',
        phone: null,
        message: 'Inquiry message body',
        status: 'new',
        idempotencyKey: `key-${id}`,
        requestFingerprint: `fp-${id}`,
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
});
