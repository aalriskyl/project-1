import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { WarrantyRow } from '@/db/schema/warranties.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createAuthMiddleware } from '@/middlewares/auth/auth.ts';
import { createWarrantiesService } from '@/modules/warranties/warranties.service.ts';
import type { AuthUser } from '@/types/app.ts';
import type {
  ListWarrantiesFilter,
  NewWarranty,
  UpdateWarrantyFields,
  WarrantiesRepository,
  WarrantyRecord,
} from '@/types/warranties.types.ts';

const ADMIN_USER: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000001',
  email: 'admin@tsuzumi.test',
  role: 'admin',
};
const CUSTOMER_A: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000002',
  email: 'buyer-a@tsuzumi.test',
  role: 'user',
};
const CUSTOMER_B: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000003',
  email: 'buyer-b@tsuzumi.test',
  role: 'user',
};

const PRODUCT_ID = '01936c8e-7f2a-7000-8000-000000000101';
const ORDER_ID = '01936c8e-7f2a-7000-8000-000000000201';

function createInMemoryWarrantiesRepo(): WarrantiesRepository {
  const rows = new Map<string, WarrantyRow>();
  const users = new Set([ADMIN_USER.id, CUSTOMER_A.id, CUSTOMER_B.id]);
  const products = new Set([PRODUCT_ID]);
  const orders = new Set([ORDER_ID]);

  function hydrate(warranty: WarrantyRow): WarrantyRecord {
    return {
      warranty,
      product: {
        id: warranty.productId,
        name: 'Genset TPG30',
        slug: 'genset-tpg30',
        sku: 'TPG-30',
        primaryImageUrl: 'https://cdn.example.com/tpg30.webp',
      },
      orderNumber: warranty.orderId === ORDER_ID ? 'ORD-20261201-0001' : null,
    };
  }

  function filterAndSort(filter: ListWarrantiesFilter): WarrantyRow[] {
    let list = [...rows.values()];
    if (filter.userId !== undefined) list = list.filter((w) => w.userId === filter.userId);
    if (filter.productId !== undefined) list = list.filter((w) => w.productId === filter.productId);
    if (filter.orderId !== undefined) list = list.filter((w) => w.orderId === filter.orderId);
    if (filter.status === 'active') {
      list = list.filter((w) => w.status === 'active' && w.expiresAt > filter.now);
    } else if (filter.status === 'expired') {
      list = list.filter(
        (w) => w.status === 'expired' || (w.status === 'active' && w.expiresAt <= filter.now),
      );
    } else if (filter.status === 'voided') {
      list = list.filter((w) => w.status === 'voided');
    }
    if (filter.q !== undefined && filter.q.length > 0) {
      const needle = filter.q.toLowerCase();
      list = list.filter(
        (w) =>
          w.warrantyCode.toLowerCase().includes(needle) ||
          (w.serialNumber?.toLowerCase().includes(needle) ?? false),
      );
    }
    list.sort(
      (a, b) =>
        b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
    );
    return list;
  }

  return {
    async findById(id) {
      const row = rows.get(id);
      return row === undefined ? null : hydrate(row);
    },

    async list(filter: ListWarrantiesFilter) {
      let list = filterAndSort(filter);
      if (filter.cursor !== undefined) {
        const curTime = filter.cursor.createdAt.getTime();
        const curId = filter.cursor.id;
        list = list.filter(
          (w) =>
            w.createdAt.getTime() < curTime || (w.createdAt.getTime() === curTime && w.id < curId),
        );
      }
      return list.slice(0, filter.limit + 1).map(hydrate);
    },

    async listOffset(filter: ListWarrantiesFilter) {
      const list = filterAndSort(filter);
      const offset = filter.offset ?? 0;
      return {
        items: list.slice(offset, offset + filter.limit).map(hydrate),
        total: list.length,
      };
    },

    async create(record: NewWarranty) {
      const now = new Date();
      const row: WarrantyRow = {
        id: record.id,
        warrantyCode: record.warrantyCode,
        userId: record.userId,
        productId: record.productId,
        orderId: record.orderId ?? null,
        serialNumber: record.serialNumber ?? null,
        status: record.status ?? 'active',
        startsAt: record.startsAt,
        expiresAt: record.expiresAt,
        coverageNotes: record.coverageNotes ?? null,
        certificateUrl: record.certificateUrl ?? null,
        createdAt: record.createdAt ?? now,
        updatedAt: record.updatedAt ?? now,
        createdBy: record.createdBy ?? null,
        updatedBy: record.updatedBy ?? null,
      };
      rows.set(row.id, row);
      return hydrate(row);
    },

    async update(id: string, patch: UpdateWarrantyFields) {
      const existing = rows.get(id);
      if (existing === undefined) return null;
      const updated: WarrantyRow = {
        ...existing,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.serialNumber !== undefined ? { serialNumber: patch.serialNumber } : {}),
        ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
        ...(patch.coverageNotes !== undefined ? { coverageNotes: patch.coverageNotes } : {}),
        ...(patch.certificateUrl !== undefined ? { certificateUrl: patch.certificateUrl } : {}),
        updatedAt: new Date(),
      };
      rows.set(id, updated);
      return hydrate(updated);
    },

    async userExists(userId) {
      return users.has(userId);
    },
    async productExists(productId) {
      return products.has(productId);
    },
    async orderExists(orderId) {
      return orders.has(orderId);
    },
  };
}

describe('Warranties (Garansi) HTTP & service invariants', () => {
  test('admin issues and updates warranties; customers have read-only IDOR-safe view with computed expiry', async () => {
    let clock = new Date('2026-12-01T10:00:00.000Z');
    const repo = createInMemoryWarrantiesRepo();
    const warrantiesService = createWarrantiesService(repo, () => clock);

    const knownUsers = new Map<string, AuthUser>([
      [ADMIN_USER.id, ADMIN_USER],
      [CUSTOMER_A.id, CUSTOMER_A],
      [CUSTOMER_B.id, CUSTOMER_B],
    ]);

    const app = createApp({
      warrantiesService,
      authMiddleware: createAuthMiddleware({
        resolveSessionUser: async (userId) => {
          const user = knownUsers.get(userId);
          return user === undefined
            ? null
            : { ...user, tokenVersion: 1, isActive: true, deletedAt: null };
        },
      }),
    });

    const adminToken = (await signAccessToken(ADMIN_USER)).token;
    const tokenA = (await signAccessToken(CUSTOMER_A)).token;
    const tokenB = (await signAccessToken(CUSTOMER_B)).token;

    // Unauthenticated customer request -> 401
    const unauth = await app.request('/v1/warranties');
    expect(unauth.status).toBe(401);

    // Non-admin trying to issue warranty -> 403
    const forbidden = await app.request('/v1/admin/warranties', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: CUSTOMER_A.id, productId: PRODUCT_ID }),
    });
    expect(forbidden.status).toBe(403);

    // Admin issues active warranty for Customer A (linked to order)
    const createRes = await app.request('/v1/admin/warranties', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        userId: CUSTOMER_A.id,
        productId: PRODUCT_ID,
        orderId: ORDER_ID,
        serialNumber: 'SN-TPG30-001',
        durationMonths: 12,
        coverageNotes: 'Garansi servis & sparepart resmi 12 bulan',
      }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = (await createRes.json()) as {
      data: { id: string; effectiveStatus: string; orderNumber: string | null };
    };
    const warrantyAId = createdJson.data.id;
    expect(createdJson.data.effectiveStatus).toBe('active');
    expect(createdJson.data.orderNumber).toBe('ORD-20261201-0001');

    // Admin issues an already-expired warranty for Customer A (offline purchase)
    const expiredRes = await app.request('/v1/admin/warranties', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        userId: CUSTOMER_A.id,
        productId: PRODUCT_ID,
        serialNumber: 'SN-TPG30-OLD',
        startsAt: '2024-01-01T00:00:00.000Z',
        expiresAt: '2025-01-01T00:00:00.000Z',
      }),
    });
    expect(expiredRes.status).toBe(201);
    const expiredJson = (await expiredRes.json()) as {
      data: { id: string; status: string; effectiveStatus: string };
    };
    expect(expiredJson.data.status).toBe('active');
    expect(expiredJson.data.effectiveStatus).toBe('expired');

    // Customer A lists active warranties only -> 1 result
    const activeList = await app.request('/v1/warranties?status=active', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(activeList.status).toBe(200);
    const activeData = (await activeList.json()) as { data: { id: string }[] };
    expect(activeData.data.map((w) => w.id)).toEqual([warrantyAId]);

    // Customer A lists expired warranties -> 1 result (computed expiry)
    const expiredList = await app.request('/v1/warranties?status=expired', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(expiredList.status).toBe(200);
    const expiredData = (await expiredList.json()) as { data: { id: string }[] };
    expect(expiredData.data.map((w) => w.id)).toEqual([expiredJson.data.id]);

    // IDOR check: Customer B sees 0 warranties and gets 404 on Customer A's warranty ID
    const listB = await app.request('/v1/warranties', {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(listB.status).toBe(200);
    expect(((await listB.json()) as { data: unknown[] }).data).toHaveLength(0);

    const idorRes = await app.request(`/v1/warranties/${warrantyAId}`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(idorRes.status).toBe(404);

    // Customer A cannot POST to /v1/warranties (read-only)
    const readOnlyRes = await app.request('/v1/warranties', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ productId: PRODUCT_ID }),
    });
    expect([404, 405]).toContain(readOnlyRes.status);

    // Admin voids Customer A's warranty and searches by serial number
    const voidRes = await app.request(`/v1/admin/warranties/${warrantyAId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'voided', coverageNotes: 'Segel rusak' }),
    });
    expect(voidRes.status).toBe(200);
    const voidJson = (await voidRes.json()) as { data: { effectiveStatus: string } };
    expect(voidJson.data.effectiveStatus).toBe('voided');

    const adminSearch = await app.request('/v1/admin/warranties?q=SN-TPG30-001', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminSearch.status).toBe(200);
    expect(((await adminSearch.json()) as { data: { id: string }[] }).data).toHaveLength(1);

    // Admin GET /:id and DELETE /:id (voids warranty)
    const adminDetailRes = await app.request(`/v1/admin/warranties/${warrantyAId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminDetailRes.status).toBe(200);
    expect(((await adminDetailRes.json()) as { data: { id: string } }).data.id).toBe(warrantyAId);

    const adminDeleteRes = await app.request(`/v1/admin/warranties/${expiredJson.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminDeleteRes.status).toBe(204);

    // Customer A lists warranties with numbered page pagination
    const page1Customer = await app.request('/v1/warranties?page=1&limit=1', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(page1Customer.status).toBe(200);
    const page1CustomerJson = (await page1Customer.json()) as {
      data: { id: string }[];
      meta: { mode: string; page: number; total: number; totalPages: number; hasMore: boolean };
    };
    expect(page1CustomerJson.data).toHaveLength(1);
    expect(page1CustomerJson.meta.mode).toBe('offset');
    expect(page1CustomerJson.meta.page).toBe(1);
    expect(page1CustomerJson.meta.total).toBe(2);
    expect(page1CustomerJson.meta.totalPages).toBe(2);
    expect(page1CustomerJson.meta.hasMore).toBe(true);

    const bothCustomer = await app.request('/v1/warranties?page=1&cursor=abc', {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(bothCustomer.status).toBe(422);

    // Admin lists warranties with numbered page pagination
    const page1Admin = await app.request('/v1/admin/warranties?page=1&limit=1', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(page1Admin.status).toBe(200);
    const page1AdminJson = (await page1Admin.json()) as {
      data: { id: string }[];
      meta: { mode: string; page: number; total: number; totalPages: number; hasMore: boolean };
    };
    expect(page1AdminJson.data).toHaveLength(1);
    expect(page1AdminJson.meta.mode).toBe('offset');
    expect(page1AdminJson.meta.page).toBe(1);
    expect(page1AdminJson.meta.total).toBe(2);
    expect(page1AdminJson.meta.totalPages).toBe(2);
    expect(page1AdminJson.meta.hasMore).toBe(true);

    const bothAdmin = await app.request('/v1/admin/warranties?page=1&cursor=abc', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(bothAdmin.status).toBe(422);

    // Unknown ID returns 404
    const missing = await app.request(`/v1/warranties/${generateId()}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    expect(missing.status).toBe(404);

    clock = new Date('2028-01-01T00:00:00.000Z');
  });
});
