import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { ClientRow } from '@/db/schema/clients.ts';
import { isRecordActive } from '@/lib/api/status.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  ClientCursorPageSchema,
  ClientEnvelopeSchema,
  ClientListEnvelopeSchema,
} from '@/modules/clients/clients.schema.ts';
import { createClientsService } from '@/modules/clients/clients.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { ClientsRepository } from '@/types/clients.types.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000881',
  email: 'clients-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000882',
  email: 'clients-user@tsuzumi.test',
  role: 'user',
};

function createInMemoryClientsRepo(): ClientsRepository {
  const rows = new Map<string, ClientRow>();

  function filterAdmin(params: {
    readonly query?: string;
    readonly status?: 'active' | 'inactive';
    readonly createdFrom?: Date;
    readonly createdTo?: Date;
  }): ClientRow[] {
    return [...rows.values()]
      .filter((row) => {
        if (params.status === 'active' && !isRecordActive(row)) return false;
        if (params.status === 'inactive' && isRecordActive(row)) return false;
        if (
          params.createdFrom !== undefined &&
          row.createdAt.getTime() < params.createdFrom.getTime()
        ) {
          return false;
        }
        if (
          params.createdTo !== undefined &&
          row.createdAt.getTime() > params.createdTo.getTime()
        ) {
          return false;
        }
        if (
          params.query !== undefined &&
          !row.name.toLowerCase().includes(params.query.toLowerCase())
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const diff = b.createdAt.getTime() - a.createdAt.getTime();
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
  }

  return {
    listPublic(limit) {
      return Promise.resolve(
        [...rows.values()]
          .filter((row) => isRecordActive(row))
          .sort((a, b) => {
            if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
            const diff = b.createdAt.getTime() - a.createdAt.getTime();
            return diff !== 0 ? diff : b.id.localeCompare(a.id);
          })
          .slice(0, limit),
      );
    },

    listAdminCursor({ limit, cursor, query, status, createdFrom, createdTo }) {
      const matched = filterAdmin({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const afterCursor =
        cursor === undefined
          ? matched
          : matched.filter((row) => {
              const t = row.createdAt.getTime();
              const ct = cursor.createdAt.getTime();
              return t < ct || (t === ct && row.id.localeCompare(cursor.id) < 0);
            });
      return Promise.resolve(afterCursor.slice(0, limit));
    },

    listAdminOffset({ limit, offset, query, status, createdFrom, createdTo }) {
      const matched = filterAdmin({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      return Promise.resolve({
        items: matched.slice(offset, offset + limit),
        total: matched.length,
      });
    },

    findById(id) {
      return Promise.resolve(rows.get(id) ?? null);
    },

    create(input) {
      const now = new Date();
      const row: ClientRow = {
        id: input.id,
        name: input.name,
        bannerImageUrl: input.bannerImageUrl,
        websiteUrl: input.websiteUrl,
        sortOrder: input.sortOrder,
        isActive: input.isActive,
        createdAt: now,
        updatedAt: now,
        deletedAt: input.deletedAt ?? null,
        createdBy: input.createdBy ?? null,
        updatedBy: input.updatedBy ?? null,
      };
      rows.set(row.id, row);
      return Promise.resolve(row);
    },

    updateById(id, patch) {
      const existing = rows.get(id);
      if (existing === undefined) return Promise.resolve(null);
      const updated: ClientRow = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.bannerImageUrl !== undefined ? { bannerImageUrl: patch.bannerImageUrl } : {}),
        ...(patch.websiteUrl !== undefined ? { websiteUrl: patch.websiteUrl } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
        ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
        updatedAt: new Date(),
      };
      rows.set(id, updated);
      return Promise.resolve(updated);
    },

    softDeleteById(id, deletedAt) {
      const existing = rows.get(id);
      if (existing === undefined) return Promise.resolve(false);
      rows.set(id, { ...existing, isActive: false, deletedAt, updatedAt: new Date() });
      return Promise.resolve(true);
    },
  };
}

describe('Clients banner CRUD (/v1/clients & /v1/admin/clients)', () => {
  async function setupApp() {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'Clients Admin',
      role: 'admin',
    });
    store.seedUser({
      id: userActor.id,
      email: userActor.email,
      passwordHash: 'hash',
      displayName: 'Customer',
      role: 'user',
    });
    const adminToken = (await signAccessToken(adminActor)).token;
    const userToken = (await signAccessToken(userActor)).token;
    const revalidated: string[][] = [];

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      clientsService: createClientsService(createInMemoryClientsRepo(), {
        revalidator: {
          async notify(tags) {
            revalidated.push([...tags]);
          },
        },
      }),
      checkReadiness: () => Promise.resolve(true),
    });

    return { testApp, adminToken, userToken, revalidated };
  }

  test('enforces auth (401) and admin RBAC (403) on admin client endpoints', async () => {
    const { testApp, userToken } = await setupApp();

    expect((await testApp.request('/v1/admin/clients')).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/admin/clients', {
          headers: { Authorization: `Bearer ${userToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await testApp.request('/v1/admin/clients', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${userToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Unauthorized Client',
            bannerImageUrl: 'https://placehold.co/600x200.webp',
          }),
        })
      ).status,
    ).toBe(403);
  });

  test('full lifecycle: create, public sortOrder listing, admin search/pagination, update, soft-delete, restore, and validation/404 paths', async () => {
    const { testApp, adminToken, revalidated } = await setupApp();

    // Create two active clients with explicit sortOrder (second has lower sortOrder so it appears first publicly)
    const c1Res = await testApp.request('/v1/admin/clients', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'PT Adhi Karya (Persero) Tbk',
        bannerImageUrl: 'https://placehold.co/600x200.webp',
        websiteUrl: 'https://www.adhi.co.id',
        sortOrder: 20,
      }),
    });
    expect(c1Res.status).toBe(201);
    const c1 = ClientEnvelopeSchema.parse(await c1Res.json()).data;
    expect(c1.status).toBe('active');
    expect(c1.sortOrder).toBe(20);
    expect(revalidated.some((tags) => tags.includes('clients'))).toBe(true);

    const c2Res = await testApp.request('/v1/admin/clients', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'PT Wijaya Karya (Persero) Tbk',
        bannerImageUrl: 'https://placehold.co/600x200.png',
        sortOrder: 5,
      }),
    });
    expect(c2Res.status).toBe(201);
    const c2 = ClientEnvelopeSchema.parse(await c2Res.json()).data;

    // Public list returns active clients ordered by sortOrder ASC (WIKA before Adhi Karya)
    const publicRes = await testApp.request('/v1/clients');
    expect(publicRes.status).toBe(200);
    const publicList = ClientListEnvelopeSchema.parse(await publicRes.json());
    expect(publicList.data.map((item) => item.id)).toEqual([c2.id, c1.id]);

    // Admin get by ID + 404 unknown ID
    const getRes = await testApp.request(`/v1/admin/clients/${c1.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(getRes.status).toBe(200);
    expect(ClientEnvelopeSchema.parse(await getRes.json()).data.name).toBe(c1.name);

    const missingRes = await testApp.request(
      '/v1/admin/clients/01936c8e-7f2a-7000-8000-000000000999',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(missingRes.status).toBe(404);
    expect(ErrorResponseSchema.parse(await missingRes.json()).errorCode).toBe('CLIENT_NOT_FOUND');

    // Admin search & offset pagination
    const searchRes = await testApp.request('/v1/admin/clients?q=wijaya&page=1&limit=10', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(searchRes.status).toBe(200);
    const searchPage = ClientCursorPageSchema.parse(await searchRes.json());
    expect(searchPage.meta.mode).toBe('offset');
    expect(searchPage.meta.total).toBe(1);
    expect(searchPage.data[0]?.id).toBe(c2.id);

    // Update banner & sortOrder + empty PATCH rejected with 422
    expect(
      (
        await testApp.request(`/v1/admin/clients/${c1.id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(422);

    const updateRes = await testApp.request(`/v1/admin/clients/${c1.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bannerImageUrl: 'https://placehold.co/800x250.webp',
        sortOrder: 1,
      }),
    });
    expect(updateRes.status).toBe(200);
    expect(ClientEnvelopeSchema.parse(await updateRes.json()).data.sortOrder).toBe(1);

    // Public list now puts c1 first because sortOrder=1 < 5
    const reorderedPublic = ClientListEnvelopeSchema.parse(
      await (await testApp.request('/v1/clients')).json(),
    );
    expect(reorderedPublic.data.map((item) => item.id)).toEqual([c1.id, c2.id]);

    // Soft-delete hides client from public list, visible in admin ?status=inactive, restorable via PATCH
    const delRes = await testApp.request(`/v1/admin/clients/${c1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(204);

    const afterDelPublic = ClientListEnvelopeSchema.parse(
      await (await testApp.request('/v1/clients')).json(),
    );
    expect(afterDelPublic.data.map((item) => item.id)).toEqual([c2.id]);

    const inactivePage = ClientCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/clients?status=inactive', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(inactivePage.data).toHaveLength(1);
    expect(inactivePage.data[0]?.id).toBe(c1.id);

    const restoreRes = await testApp.request(`/v1/admin/clients/${c1.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(restoreRes.status).toBe(200);
    expect(ClientEnvelopeSchema.parse(await restoreRes.json()).data.status).toBe('active');

    const restoredPublic = ClientListEnvelopeSchema.parse(
      await (await testApp.request('/v1/clients')).json(),
    );
    expect(restoredPublic.data).toHaveLength(2);
  });
});
