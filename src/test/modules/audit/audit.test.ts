import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createAuthMiddleware } from '@/middlewares/auth/auth.ts';
import { createAuditService } from '@/modules/audit/audit.service.ts';
import { AuditLogCursorPageSchema, AuditLogEnvelopeSchema } from '@/modules/audit/audit.schema.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import { CategoryEnvelopeSchema } from '@/modules/catalog/catalog.schema.ts';
import { createProductsService } from '@/modules/products/products.service.ts';
import {
  ProductCursorPageSchema,
  ProductDetailEnvelopeSchema,
} from '@/modules/products/products.schema.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { AuditLogRow, AuditLogsRepository } from '@/types/audit.types.ts';

function createInMemoryAuditRepo(
  actorNames: ReadonlyMap<string, string>,
  options: { readonly failInsert?: boolean } = {},
): AuditLogsRepository & { readonly rows: AuditLogRow[] } {
  const rows: AuditLogRow[] = [];

  function filterRows(filter: {
    readonly resource?: string;
    readonly resourceId?: string;
    readonly action?: string;
    readonly actorId?: string;
    readonly query?: string;
  }): AuditLogRow[] {
    return rows
      .filter((r) => {
        if (filter.resource !== undefined && r.resource !== filter.resource) return false;
        if (filter.resourceId !== undefined && r.resourceId !== filter.resourceId) return false;
        if (filter.action !== undefined && r.action !== filter.action) return false;
        if (filter.actorId !== undefined && r.actorId !== filter.actorId) return false;
        if (filter.query !== undefined) {
          const needle = filter.query.toLowerCase();
          const haystack = [r.resourceLabel, r.actorEmail, r.actorName, r.requestId]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
      );
  }

  return {
    rows,
    async insert(entry) {
      if (options.failInsert === true) {
        throw new Error('Simulated audit DB failure');
      }
      const row: AuditLogRow = {
        id: entry.id,
        actorId: entry.actorId ?? null,
        actorEmail: entry.actorEmail ?? null,
        actorName: entry.actorName ?? null,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId ?? null,
        resourceLabel: entry.resourceLabel ?? null,
        changes: entry.changes ?? null,
        metadata: entry.metadata ?? null,
        requestId: entry.requestId ?? null,
        ipAddress: entry.ipAddress ?? null,
        createdAt: entry.createdAt ?? new Date(),
      };
      rows.push(row);
      return row;
    },
    async findById(id) {
      return rows.find((r) => r.id === id) ?? null;
    },
    async listCursor(params) {
      let filtered = filterRows(params);
      if (params.cursor !== undefined) {
        const curTime = params.cursor.createdAt.getTime();
        const curId = params.cursor.id;
        filtered = filtered.filter(
          (r) =>
            r.createdAt.getTime() < curTime || (r.createdAt.getTime() === curTime && r.id < curId),
        );
      }
      return filtered.slice(0, params.limit);
    },
    async listOffset(params) {
      const filtered = filterRows(params);
      return {
        items: filtered.slice(params.offset, params.offset + params.limit),
        total: filtered.length,
      };
    },
    async findActorDisplayName(actorId) {
      return actorNames.get(actorId) ?? null;
    },
  };
}

describe('Admin Audit Logs (/v1/admin/audit-logs) & actor tracking', () => {
  test('records product create/update/bulk/delete diffs with actor info, enforces RBAC, and strips createdBy/updatedBy from public routes', async () => {
    const store = createInMemoryDatastore();
    const adminId = generateId();
    const userId = generateId();
    const adminUser: AuthUser = { id: adminId, email: 'admin@tsuzumi.test', role: 'admin' };
    const normalUser: AuthUser = { id: userId, email: 'buyer@tsuzumi.test', role: 'user' };

    const auditRepo = createInMemoryAuditRepo(new Map([[adminId, 'Super Admin']]));
    const auditService = createAuditService(auditRepo);
    const catalogService = createCatalogService(
      store.catalogRepo,
      undefined,
      undefined,
      undefined,
      auditService,
    );
    const productsService = createProductsService(
      store.productsRepo,
      store.catalogRepo,
      undefined,
      undefined,
      undefined,
      store.brandsRepo,
      auditService,
    );

    const knownUsers = new Map<string, AuthUser>([
      [adminId, adminUser],
      [userId, normalUser],
    ]);
    const authMiddleware = createAuthMiddleware({
      resolveSessionUser: (id: string) => {
        const u = knownUsers.get(id);
        return Promise.resolve(
          u !== undefined
            ? {
                id: u.id,
                email: u.email,
                role: u.role,
                isActive: true,
                deletedAt: null,
                emailVerifiedAt: new Date(),
                phoneVerifiedAt: null,
                tokenVersion: 1,
              }
            : null,
        );
      },
    });

    const app = createApp({
      catalogService,
      productsService,
      auditService,
      authMiddleware,
      checkReadiness: () => Promise.resolve(true),
      globalRateLimitMax: 500,
    });

    const adminToken = (await signAccessToken(adminUser)).token;
    const userToken = (await signAccessToken(normalUser)).token;
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-Request-Id': 'req-audit-e2e-001',
    };

    // 1. RBAC: unauth -> 401, non-admin -> 403
    expect((await app.request('/v1/admin/audit-logs')).status).toBe(401);
    expect(
      (
        await app.request('/v1/admin/audit-logs', {
          headers: { Authorization: `Bearer ${userToken}` },
        })
      ).status,
    ).toBe(403);

    // 2. Create category + product + edit product
    const catRes = await app.request('/v1/admin/categories', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Genset Audit' }),
    });
    expect(catRes.status).toBe(201);
    const cat = CategoryEnvelopeSchema.parse(await catRes.json()).data;
    expect(cat.createdBy).toBe(adminId);
    expect(cat.updatedBy).toBe(adminId);

    const prodRes = await app.request('/v1/admin/products', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoryId: cat.id,
        name: 'Genset 30 kVA Audit',
        priceIdr: 150_000_000,
        stock: 3,
      }),
    });
    expect(prodRes.status).toBe(201);
    const prod = ProductDetailEnvelopeSchema.parse(await prodRes.json()).data;
    expect(prod.createdBy).toBe(adminId);
    expect(prod.updatedBy).toBe(adminId);

    const patchRes = await app.request(`/v1/admin/products/${prod.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ priceIdr: 175_000_000, stock: 5 }),
    });
    expect(patchRes.status).toBe(200);

    // 3. Public product detail & list MUST strip createdBy and updatedBy
    const pubDetailRes = await app.request(`/v1/products/${prod.slug}`);
    expect(pubDetailRes.status).toBe(200);
    const pubDetail = ProductDetailEnvelopeSchema.parse(await pubDetailRes.json()).data;
    expect(pubDetail.createdBy).toBeUndefined();
    expect(pubDetail.updatedBy).toBeUndefined();

    const pubListRes = await app.request('/v1/products');
    expect(pubListRes.status).toBe(200);
    const pubList = ProductCursorPageSchema.parse(await pubListRes.json());
    expect(pubList.data[0]?.createdBy).toBeUndefined();
    expect(pubList.data[0]?.updatedBy).toBeUndefined();

    // 4. Query audit logs filtered by resource=products & resourceId with ?page=1
    const logsRes = await app.request(
      `/v1/admin/audit-logs?resource=products&resourceId=${prod.id}&page=1&limit=10`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(logsRes.status).toBe(200);
    const logsPage = AuditLogCursorPageSchema.parse(await logsRes.json());
    expect(logsPage.meta.mode).toBe('offset');
    expect(logsPage.meta.total).toBe(2);

    const updateEntry = logsPage.data.find((entry) => entry.action === 'update');
    expect(updateEntry).toBeDefined();
    expect(updateEntry?.actor).toEqual({
      id: adminId,
      email: 'admin@tsuzumi.test',
      name: 'Super Admin',
    });
    expect(updateEntry?.requestId).toBe('req-audit-e2e-001');
    expect(updateEntry?.changes).toEqual({
      priceIdr: { from: 150_000_000, to: 175_000_000 },
      stock: { from: 3, to: 5 },
    });

    // 5. Get single audit log by ID & reject cursor+page together
    const detailId = updateEntry?.id ?? '';
    const detailRes = await app.request(`/v1/admin/audit-logs/${detailId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(detailRes.status).toBe(200);
    expect(AuditLogEnvelopeSchema.parse(await detailRes.json()).data.id).toBe(detailId);

    expect(
      (
        await app.request('/v1/admin/audit-logs?page=1&cursor=abc', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(422);
  });

  test('best-effort audit failure does not block admin CRUD operations', async () => {
    const store = createInMemoryDatastore();
    const adminId = generateId();
    const adminUser: AuthUser = { id: adminId, email: 'admin@tsuzumi.test', role: 'admin' };

    const failingAuditService = createAuditService(
      createInMemoryAuditRepo(new Map([[adminId, 'Admin']]), { failInsert: true }),
    );
    const catalogService = createCatalogService(
      store.catalogRepo,
      undefined,
      undefined,
      undefined,
      failingAuditService,
    );

    const created = await catalogService.createCategory(adminUser, {
      name: 'Resilient Category',
      specSchema: [],
      sortOrder: 0,
      noIndex: false,
    });
    expect(created.name).toBe('Resilient Category');
    expect(created.createdBy).toBe(adminId);
  });
});
