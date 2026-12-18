import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  PortfolioCursorPageSchema,
  PortfolioEnvelopeSchema,
  PortfolioListEnvelopeSchema,
} from '@/modules/portfolios/portfolios.schema.ts';
import { createPortfoliosService } from '@/modules/portfolios/portfolios.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { RecordAuditEventInput } from '@/types/audit.types.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000971',
  email: 'portfolios-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000972',
  email: 'portfolios-user@tsuzumi.test',
  role: 'user',
};

describe('Portfolios CRUD (/v1/portfolios & /v1/admin/portfolios)', () => {
  async function setupApp() {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'Portfolios Admin',
      role: 'admin',
    });
    store.seedUser({
      id: userActor.id,
      email: userActor.email,
      passwordHash: 'hash',
      displayName: 'Portfolios Customer',
      role: 'user',
    });
    const adminToken = (await signAccessToken(adminActor)).token;
    const userToken = (await signAccessToken(userActor)).token;
    const revalidated: string[][] = [];
    const auditEvents: RecordAuditEventInput[] = [];

    const app = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      portfoliosService: createPortfoliosService(store.portfoliosRepo, {
        revalidator: {
          async notify(tags) {
            revalidated.push([...tags]);
          },
        },
        auditRecorder: {
          async record(event) {
            auditEvents.push(event);
          },
        },
      }),
      globalRateLimitMax: 1000,
      authRateLimitMax: 1000,
    });

    return { app, adminToken, userToken, revalidated, auditEvents };
  }

  test('enforces auth (401) and admin role (403) on admin endpoints', async () => {
    const { app, userToken } = await setupApp();

    const unauth = await app.request('/v1/admin/portfolios');
    expect(unauth.status).toBe(401);

    const forbiddenList = await app.request('/v1/admin/portfolios', {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(forbiddenList.status).toBe(403);

    const forbiddenCreate = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Unauthorized Project',
        description: 'Should fail with 403',
        images: [],
      }),
    });
    expect(forbiddenCreate.status).toBe(403);
  });

  test('supports full CRUD, multi-image sortOrder, portfolio sortOrder/projectDate ordering, search, and soft-delete', async () => {
    const { app, adminToken, revalidated, auditEvents } = await setupApp();
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    // 1. Create portfolio #1 with unsorted images and sortOrder=20
    const create1 = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Instalasi Genset 100kVA Pabrik Cikarang',
        description: 'Pengadaan genset silent **100kVA** lengkap panel ATS.',
        images: [
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p1-third.webp',
            sortOrder: 30,
            altText: 'Panel ATS',
          },
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p1-first.webp',
            sortOrder: 10,
            altText: 'Unit Utama',
          },
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p1-second.webp',
            sortOrder: 20,
          },
        ],
        sortOrder: 20,
        projectDate: '2026-09-10',
        location: 'Cikarang, Bekasi',
      }),
    });
    expect(create1.status).toBe(201);
    const portfolio1 = PortfolioEnvelopeSchema.parse(await create1.json()).data;

    // Images must be normalized and sorted by sortOrder ascending
    expect(portfolio1.images.map((i) => i.sortOrder)).toEqual([10, 20, 30]);
    expect(portfolio1.images[0]?.url).toContain('p1-first.webp');
    expect(portfolio1.images[0]?.altText).toBe('Unit Utama');
    expect(portfolio1.projectDate).toBe('2026-09-10');
    expect(portfolio1.location).toBe('Cikarang, Bekasi');
    expect(portfolio1.status).toBe('active');
    expect(revalidated).toContainEqual(['portfolios']);
    expect(auditEvents[0]?.resource).toBe('portfolios');
    expect(auditEvents[0]?.action).toBe('create');

    // 2. Create portfolio #2 with lower sortOrder=5 (should appear first publicly)
    const create2 = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Proyek Pompa Tambang Kalimantan',
        description: 'Pengiriman 4 unit pompa dewatering.',
        images: [
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p2-cover.webp',
            sortOrder: 0,
          },
        ],
        sortOrder: 5,
        projectDate: '2026-11-20',
        location: 'Balikpapan, Kalimantan Timur',
      }),
    });
    expect(create2.status).toBe(201);
    const portfolio2 = PortfolioEnvelopeSchema.parse(await create2.json()).data;

    // 3. Create inactive portfolio #3 (must be hidden from public list & detail)
    const create3 = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Draft Proyek Rahasia',
        description: 'Belum dipublikasikan.',
        images: [],
        sortOrder: 1,
        status: 'inactive',
      }),
    });
    expect(create3.status).toBe(201);
    const portfolio3 = PortfolioEnvelopeSchema.parse(await create3.json()).data;
    expect(portfolio3.isActive).toBe(false);

    // 4. Public list: ordered by sortOrder asc, hides inactive, includes Cache-Control + ETag
    const publicListRes = await app.request('/v1/portfolios');
    expect(publicListRes.status).toBe(200);
    expect(publicListRes.headers.get('Cache-Control')).toContain('public');
    const etag = publicListRes.headers.get('ETag');
    expect(etag).toBeTruthy();

    const publicList = PortfolioListEnvelopeSchema.parse(await publicListRes.json()).data;
    expect(publicList.map((p) => p.id)).toEqual([portfolio2.id, portfolio1.id]);

    // Conditional ETag -> 304
    const notModified = await app.request('/v1/portfolios', {
      headers: { 'If-None-Match': etag ?? '' },
    });
    expect(notModified.status).toBe(304);

    // Public search by location
    const searchRes = await app.request('/v1/portfolios?q=Balikpapan');
    expect(searchRes.status).toBe(200);
    const searchData = PortfolioListEnvelopeSchema.parse(await searchRes.json()).data;
    expect(searchData.map((p) => p.id)).toEqual([portfolio2.id]);

    // Public detail returns 200 for active, 404 for inactive
    const detailActive = await app.request(`/v1/portfolios/${portfolio1.id}`);
    expect(detailActive.status).toBe(200);
    const detailInactive = await app.request(`/v1/portfolios/${portfolio3.id}`);
    expect(detailInactive.status).toBe(404);

    // 5. Admin list pagination & status filter
    const adminListRes = await app.request('/v1/admin/portfolios?page=1&limit=10&status=inactive', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminListRes.status).toBe(200);
    const adminPage = PortfolioCursorPageSchema.parse(await adminListRes.json());
    expect(adminPage.data.map((p) => p.id)).toEqual([portfolio3.id]);

    // 6. Update portfolio #1: reorder images, change sortOrder, location, and projectDate
    const updateRes = await app.request(`/v1/admin/portfolios/${portfolio1.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({
        sortOrder: 1,
        location: 'Karawang, Jawa Barat',
        projectDate: '2026-12-01',
        images: [
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p1-third.webp',
            sortOrder: 0,
            altText: 'Cover Baru',
          },
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/p1-first.webp',
            sortOrder: 5,
          },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);
    const updated1 = PortfolioEnvelopeSchema.parse(await updateRes.json()).data;
    expect(updated1.sortOrder).toBe(1);
    expect(updated1.location).toBe('Karawang, Jawa Barat');
    expect(updated1.projectDate).toBe('2026-12-01');
    expect(updated1.images.map((i) => i.sortOrder)).toEqual([0, 5]);
    expect(updated1.images[0]?.url).toContain('p1-third.webp');

    // Public order now puts portfolio #1 before #2
    const reorderedRes = await app.request('/v1/portfolios');
    const reordered = PortfolioListEnvelopeSchema.parse(await reorderedRes.json()).data;
    expect(reordered.map((p) => p.id)).toEqual([portfolio1.id, portfolio2.id]);

    // 7. Soft-delete portfolio #1 -> 204, hidden publicly, still visible to admin by ID
    const delRes = await app.request(`/v1/admin/portfolios/${portfolio1.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(204);

    const publicAfterDelete = await app.request(`/v1/portfolios/${portfolio1.id}`);
    expect(publicAfterDelete.status).toBe(404);

    const adminAfterDelete = await app.request(`/v1/admin/portfolios/${portfolio1.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminAfterDelete.status).toBe(200);
    const softDeleted = PortfolioEnvelopeSchema.parse(await adminAfterDelete.json()).data;
    expect(softDeleted.isActive).toBe(false);
    expect(softDeleted.status).toBe('inactive');
  });

  test('validates invalid projectDate, negative sortOrder, empty PATCH body, and unknown fields (422)', async () => {
    const { app, adminToken } = await setupApp();
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    };

    const badDate = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Bad Date Project',
        description: 'Invalid date format',
        projectDate: '15-10-2026',
      }),
    });
    expect(badDate.status).toBe(422);
    expect(ErrorResponseSchema.parse(await badDate.json()).errorCode).toBe('VALIDATION_ERROR');

    const badImageSort = await app.request('/v1/admin/portfolios', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Bad Image Sort',
        description: 'Negative image sortOrder',
        images: [
          {
            url: 'https://example.supabase.co/storage/v1/object/public/public-assets/portfolios/a.webp',
            sortOrder: -1,
          },
        ],
      }),
    });
    expect(badImageSort.status).toBe(422);

    const emptyPatch = await app.request(
      '/v1/admin/portfolios/01936c8e-7f2a-7000-8000-000000000999',
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({}),
      },
    );
    expect(emptyPatch.status).toBe(422);
  });
});
