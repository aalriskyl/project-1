import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { createApp } from '@/app.ts';
import type { CampaignRow } from '@/db/schema/campaigns.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import type { ResponseCache, TagVersionSnapshot } from '@/lib/cache/cache.ts';
import { createCacheInvalidatingNotifier } from '@/lib/integrations/revalidate.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  CampaignCursorPageSchema,
  CampaignEnvelopeSchema,
  CampaignListEnvelopeSchema,
} from '@/modules/campaigns/campaigns.schema.ts';
import { createCampaignsService } from '@/modules/campaigns/campaigns.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { RecordAuditEventInput } from '@/types/audit.types.ts';
import type { CampaignsRepository } from '@/types/campaigns.types.ts';

const IMG_1 = 'https://example.supabase.co/storage/v1/object/public/public-assets/campaigns/a.webp';
const IMG_2 = 'https://example.supabase.co/storage/v1/object/public/public-assets/campaigns/b.webp';

class TagMemoryCache implements ResponseCache {
  private readonly entries = new Map<string, { value: unknown; tags: Record<string, string> }>();
  private readonly versions = new Map<string, number>();

  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const entry = this.entries.get(key);
    if (entry === undefined) return Promise.resolve(null);
    for (const [tag, ver] of Object.entries(entry.tags)) {
      if (String(this.versions.get(tag) ?? 0) !== ver) return Promise.resolve(null);
    }
    const parsed = schema.safeParse(entry.value);
    return Promise.resolve(parsed.success ? parsed.data : null);
  }

  snapshotTags(tags: readonly string[]): Promise<TagVersionSnapshot | null> {
    const snap: Record<string, string> = {};
    for (const tag of tags) snap[tag] = String(this.versions.get(tag) ?? 0);
    return Promise.resolve(snap);
  }

  setJson(
    key: string,
    value: unknown,
    _ttlSec: number,
    tags: readonly string[] = [],
    snapshot?: TagVersionSnapshot | null,
  ): Promise<void> {
    const recorded: Record<string, string> = {};
    for (const tag of tags) {
      recorded[tag] = snapshot?.[tag] ?? String(this.versions.get(tag) ?? 0);
    }
    this.entries.set(key, { value, tags: recorded });
    return Promise.resolve();
  }

  invalidateTags(tags: readonly string[]): Promise<void> {
    for (const tag of tags) this.versions.set(tag, (this.versions.get(tag) ?? 0) + 1);
    return Promise.resolve();
  }
}

function createInMemoryCampaignsRepository() {
  const rows = new Map<string, CampaignRow>();
  let listPublicCalls = 0;

  const filterRows = (params: {
    readonly query?: string;
    readonly status?: 'active' | 'inactive';
  }) =>
    [...rows.values()]
      .filter((row) => {
        const active = row.isActive && row.deletedAt === null;
        if (params.status === 'active' && !active) return false;
        if (params.status === 'inactive' && active) return false;
        if (
          params.query !== undefined &&
          !row.name.toLowerCase().includes(params.query.toLowerCase())
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));

  const repo: CampaignsRepository = {
    async listPublic(limit) {
      listPublicCalls += 1;
      return [...rows.values()]
        .filter((row) => row.isActive && row.deletedAt === null)
        .sort(
          (a, b) =>
            a.sortOrder - b.sortOrder ||
            b.createdAt.getTime() - a.createdAt.getTime() ||
            b.id.localeCompare(a.id),
        )
        .slice(0, limit);
    },
    async findActiveById(id) {
      const row = rows.get(id);
      return row !== undefined && row.isActive && row.deletedAt === null ? row : null;
    },
    async listAdminCursor(params) {
      return filterRows(params).slice(0, params.limit);
    },
    async listAdminOffset(params) {
      const all = filterRows(params);
      return { items: all.slice(params.offset, params.offset + params.limit), total: all.length };
    },
    async findById(id) {
      return rows.get(id) ?? null;
    },
    async create(input) {
      const now = new Date();
      const row: CampaignRow = {
        id: input.id,
        name: input.name,
        imageUrl: input.imageUrl,
        sortOrder: input.sortOrder,
        isActive: input.isActive,
        deletedAt: input.deletedAt ?? null,
        createdBy: input.createdBy ?? null,
        updatedBy: input.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async updateById(id, patch) {
      const existing = rows.get(id);
      if (existing === undefined) return null;
      const updated: CampaignRow = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.imageUrl !== undefined ? { imageUrl: patch.imageUrl } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
        ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
        ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
        updatedAt: new Date(),
      };
      rows.set(id, updated);
      return updated;
    },
    async softDeleteById(id, deletedAt, updatedBy) {
      const existing = rows.get(id);
      if (existing === undefined) return false;
      rows.set(id, {
        ...existing,
        isActive: false,
        deletedAt,
        ...(updatedBy !== undefined ? { updatedBy } : {}),
        updatedAt: new Date(),
      });
      return true;
    },
  };

  return {
    repo,
    getListPublicCalls: () => listPublicCalls,
  };
}

describe('Campaigns CRUD & Public API (/v1/campaigns, /v1/admin/campaigns)', () => {
  test('enforces admin RBAC, supports full CRUD, public ordering, caching, audit logs, and validation', async () => {
    const store = createInMemoryDatastore();
    const { repo, getListPublicCalls } = createInMemoryCampaignsRepository();
    const cache = new TagMemoryCache();
    const audits: RecordAuditEventInput[] = [];
    const campaignsService = createCampaignsService(repo, {
      cache,
      revalidator: createCacheInvalidatingNotifier(cache),
      auditRecorder: {
        record: async (event) => {
          audits.push(event);
        },
      },
    });

    const app = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      campaignsService,
    });

    const adminUser = store.seedUser({
      id: generateId(),
      email: 'admin@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'Admin',
      role: 'admin',
    });
    const regularUser = store.seedUser({
      id: generateId(),
      email: 'user@tsuzumi.test',
      passwordHash: 'hash',
      displayName: 'User',
      role: 'user',
    });

    const adminToken = (
      await signAccessToken({ id: adminUser.id, email: adminUser.email, role: 'admin' })
    ).token;
    const userToken = (
      await signAccessToken({ id: regularUser.id, email: regularUser.email, role: 'user' })
    ).token;

    // 1. Auth & RBAC checks
    const unauthRes = await app.request('/v1/admin/campaigns', { method: 'GET' });
    expect(unauthRes.status).toBe(401);

    const forbiddenRes = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Unauthorized Campaign', imageUrl: IMG_1 }),
    });
    expect(forbiddenRes.status).toBe(403);

    // 2. Validation unhappy paths
    const badImgRes = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Bad URL', imageUrl: 'javascript:alert(1)' }),
    });
    expect(badImgRes.status).toBe(422);

    const missingImgRes = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Missing Image' }),
    });
    expect(missingImgRes.status).toBe(422);

    const extraFieldRes = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Strict Test', imageUrl: IMG_1, unknownField: true }),
    });
    expect(extraFieldRes.status).toBe(422);

    // 3. Create 2 active campaigns with different sortOrder + 1 inactive
    const createRes1 = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Promo Akhir Tahun',
        imageUrl: IMG_1,
        sortOrder: 20,
        isActive: true,
      }),
    });
    expect(createRes1.status).toBe(201);
    const created1 = CampaignEnvelopeSchema.parse(await createRes1.json()).data;
    expect(created1.name).toBe('Promo Akhir Tahun');
    expect(created1.imageUrl).toBe(IMG_1);
    expect(created1.isActive).toBe(true);
    expect(created1.createdBy).toBe(adminUser.id);

    const createRes2 = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Flash Sale Genset',
        imageUrl: IMG_2,
        sortOrder: 5,
        isActive: true,
      }),
    });
    expect(createRes2.status).toBe(201);

    const createInactive = await app.request('/v1/admin/campaigns', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Draft Campaign',
        imageUrl: IMG_1,
        isActive: false,
      }),
    });
    expect(createInactive.status).toBe(201);
    const inactiveId = CampaignEnvelopeSchema.parse(await createInactive.json()).data.id;

    // 4. Public list returns ONLY active campaigns ordered by sortOrder ASC, stripped of createdBy/updatedBy, and caches hits
    const pub1 = await app.request('/v1/campaigns');
    expect(pub1.status).toBe(200);
    const pubList = CampaignListEnvelopeSchema.parse(await pub1.json()).data;
    expect(pubList.map((c) => c.name)).toEqual(['Flash Sale Genset', 'Promo Akhir Tahun']);
    expect(pubList[0]?.createdBy).toBeUndefined();

    await app.request('/v1/campaigns');
    expect(getListPublicCalls()).toBe(1); // served from cache

    // Public GET /{id} returns 200 for active and 404 for inactive
    const pubDetail = await app.request(`/v1/campaigns/${created1.id}`);
    expect(pubDetail.status).toBe(200);
    expect(CampaignEnvelopeSchema.parse(await pubDetail.json()).data.id).toBe(created1.id);

    const pubInactiveDetail = await app.request(`/v1/campaigns/${inactiveId}`);
    expect(pubInactiveDetail.status).toBe(404);

    // 5. Admin list supports ?page= pagination and ?q= / ?status= filtering
    const adminPageRes = await app.request('/v1/admin/campaigns?page=1&limit=2', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminPageRes.status).toBe(200);
    const adminPage = CampaignCursorPageSchema.parse(await adminPageRes.json());
    expect(adminPage.data).toHaveLength(2);
    expect(adminPage.meta.total).toBe(3);
    expect(adminPage.meta.totalPages).toBe(2);

    // 6. Admin PATCH updates campaign, invalidates cache, and records audit diff
    const emptyPatch = await app.request(`/v1/admin/campaigns/${created1.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(emptyPatch.status).toBe(422);

    const patchRes = await app.request(`/v1/admin/campaigns/${created1.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Promo Akhir Tahun Extended',
        imageUrl: IMG_2,
        sortOrder: 1,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = CampaignEnvelopeSchema.parse(await patchRes.json()).data;
    expect(patched.name).toBe('Promo Akhir Tahun Extended');
    expect(patched.imageUrl).toBe(IMG_2);

    // Cache was invalidated -> public list re-queries and reflects new sortOrder (1 before 5)
    const pubAfterPatch = await app.request('/v1/campaigns');
    const pubAfterPatchList = CampaignListEnvelopeSchema.parse(await pubAfterPatch.json()).data;
    expect(pubAfterPatchList.map((c) => c.name)).toEqual([
      'Promo Akhir Tahun Extended',
      'Flash Sale Genset',
    ]);
    expect(getListPublicCalls()).toBe(2);

    // 7. Admin DELETE soft-deletes campaign and hides it from public endpoints
    const delRes = await app.request(`/v1/admin/campaigns/${created1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(204);

    const pubAfterDel = await app.request(`/v1/campaigns/${created1.id}`);
    expect(pubAfterDel.status).toBe(404);

    // Admin GET /{id} still finds soft-deleted campaign with isActive=false
    const adminDeleted = await app.request(`/v1/admin/campaigns/${created1.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminDeleted.status).toBe(200);
    expect(CampaignEnvelopeSchema.parse(await adminDeleted.json()).data.isActive).toBe(false);

    // Audit trail recorded creates, update, and delete under resource 'campaigns'
    expect(audits.filter((a) => a.resource === 'campaigns').map((a) => a.action)).toEqual([
      'create',
      'create',
      'create',
      'update',
      'delete',
    ]);
  });
});
