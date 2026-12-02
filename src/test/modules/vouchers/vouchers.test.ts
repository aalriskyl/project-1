import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { VoucherRow } from '@/db/schema/vouchers.ts';
import { isRecordActive } from '@/lib/api/status.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { ConflictError, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import {
  VoucherCursorPageSchema,
  VoucherEnvelopeSchema,
  VoucherValidationEnvelopeSchema,
} from '@/modules/vouchers/vouchers.schema.ts';
import { createVouchersService } from '@/modules/vouchers/vouchers.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { VouchersRepository } from '@/types/vouchers.types.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000971',
  email: 'voucher-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000972',
  email: 'voucher-customer@tsuzumi.test',
  role: 'user',
};

function createInMemoryVouchersRepo() {
  const rows = new Map<string, VoucherRow>();
  const redemptions = new Map<string, number>();

  function filterAdmin(params: {
    readonly query?: string;
    readonly status?: 'active' | 'inactive';
    readonly validity?: 'active' | 'upcoming' | 'expired';
    readonly freeShipping?: boolean;
    readonly createdFrom?: Date;
    readonly createdTo?: Date;
    readonly now?: Date;
  }): VoucherRow[] {
    const now = params.now ?? new Date();
    return [...rows.values()]
      .filter((row) => {
        if (params.status === 'active' && !isRecordActive(row)) return false;
        if (params.status === 'inactive' && isRecordActive(row)) return false;
        if (params.freeShipping !== undefined && row.freeShipping !== params.freeShipping) {
          return false;
        }
        if (params.validity === 'upcoming' && !(row.validFrom.getTime() > now.getTime())) {
          return false;
        }
        if (params.validity === 'expired' && !(row.validUntil.getTime() < now.getTime())) {
          return false;
        }
        if (
          params.validity === 'active' &&
          !(row.validFrom.getTime() <= now.getTime() && row.validUntil.getTime() >= now.getTime())
        ) {
          return false;
        }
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
        if (params.query !== undefined) {
          const needle = params.query.toLowerCase();
          if (
            !row.code.toLowerCase().includes(needle) &&
            !row.name.toLowerCase().includes(needle)
          ) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        const diff = b.createdAt.getTime() - a.createdAt.getTime();
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
  }

  const repo: VouchersRepository = {
    listAdminCursor({
      limit,
      cursor,
      query,
      status,
      validity,
      freeShipping,
      createdFrom,
      createdTo,
      now,
    }) {
      const matched = filterAdmin({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(validity !== undefined ? { validity } : {}),
        ...(freeShipping !== undefined ? { freeShipping } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(now !== undefined ? { now } : {}),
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

    listAdminOffset({
      limit,
      offset,
      query,
      status,
      validity,
      freeShipping,
      createdFrom,
      createdTo,
      now,
    }) {
      const matched = filterAdmin({
        ...(query !== undefined ? { query } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(validity !== undefined ? { validity } : {}),
        ...(freeShipping !== undefined ? { freeShipping } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
        ...(now !== undefined ? { now } : {}),
      });
      return Promise.resolve({
        items: matched.slice(offset, offset + limit),
        total: matched.length,
      });
    },

    findById(id) {
      return Promise.resolve(rows.get(id) ?? null);
    },

    findActiveByCode(code) {
      for (const row of rows.values()) {
        if (row.code === code && isRecordActive(row)) return Promise.resolve(row);
      }
      return Promise.resolve(null);
    },

    countCustomerRedemptions(voucherId, userId) {
      return Promise.resolve(redemptions.get(`${voucherId}:${userId}`) ?? 0);
    },

    create(input) {
      for (const existing of rows.values()) {
        if (existing.code === input.code && existing.deletedAt === null) {
          return Promise.reject(
            new ConflictError(
              'A voucher with this code already exists',
              'VOUCHER_CODE_ALREADY_EXISTS',
            ),
          );
        }
      }
      const now = new Date();
      const row: VoucherRow = {
        id: input.id,
        code: input.code,
        name: input.name,
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        minPurchaseIdr: input.minPurchaseIdr,
        jabodetabekOnly: input.jabodetabekOnly,
        allowedRegencyCodes: [...input.allowedRegencyCodes],
        oneTimePerCustomer: input.oneTimePerCustomer,
        maxTotalUses: input.maxTotalUses,
        usedCount: 0,
        discountType: input.discountType,
        discountValue: input.discountValue,
        maxDiscountIdr: input.maxDiscountIdr,
        freeShipping: input.freeShipping,
        isActive: input.isActive,
        createdAt: now,
        updatedAt: now,
        deletedAt: input.deletedAt ?? null,
      };
      rows.set(row.id, row);
      return Promise.resolve(row);
    },

    updateById(id, patch) {
      const existing = rows.get(id);
      if (existing === undefined) return Promise.resolve(null);
      const nextCode = patch.code ?? existing.code;
      const nextDeletedAt = patch.deletedAt !== undefined ? patch.deletedAt : existing.deletedAt;
      if (nextDeletedAt === null) {
        for (const other of rows.values()) {
          if (other.id !== id && other.code === nextCode && other.deletedAt === null) {
            return Promise.reject(
              new ConflictError(
                'A voucher with this code already exists',
                'VOUCHER_CODE_ALREADY_EXISTS',
              ),
            );
          }
        }
      }
      const updated: VoucherRow = {
        ...existing,
        ...(patch.code !== undefined ? { code: patch.code } : {}),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.validFrom !== undefined ? { validFrom: patch.validFrom } : {}),
        ...(patch.validUntil !== undefined ? { validUntil: patch.validUntil } : {}),
        ...(patch.minPurchaseIdr !== undefined ? { minPurchaseIdr: patch.minPurchaseIdr } : {}),
        ...(patch.jabodetabekOnly !== undefined ? { jabodetabekOnly: patch.jabodetabekOnly } : {}),
        ...(patch.allowedRegencyCodes !== undefined
          ? { allowedRegencyCodes: [...patch.allowedRegencyCodes] }
          : {}),
        ...(patch.oneTimePerCustomer !== undefined
          ? { oneTimePerCustomer: patch.oneTimePerCustomer }
          : {}),
        ...(patch.maxTotalUses !== undefined ? { maxTotalUses: patch.maxTotalUses } : {}),
        ...(patch.discountType !== undefined ? { discountType: patch.discountType } : {}),
        ...(patch.discountValue !== undefined ? { discountValue: patch.discountValue } : {}),
        ...(patch.maxDiscountIdr !== undefined ? { maxDiscountIdr: patch.maxDiscountIdr } : {}),
        ...(patch.freeShipping !== undefined ? { freeShipping: patch.freeShipping } : {}),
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

  return {
    repo,
    recordRedemption(voucherId: string, userId: string) {
      const key = `${voucherId}:${userId}`;
      redemptions.set(key, (redemptions.get(key) ?? 0) + 1);
    },
  };
}

describe('Vouchers CRUD & Eligibility Validation (/v1/admin/vouchers & /v1/vouchers/validate)', () => {
  async function setupApp(fixedNow = new Date('2026-12-15T10:00:00.000Z')) {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'Voucher Admin',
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
    const vouchersStore = createInMemoryVouchersRepo();

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      vouchersService: createVouchersService(vouchersStore.repo, { now: () => fixedNow }),
      checkReadiness: () => Promise.resolve(true),
    });

    return { testApp, adminToken, userToken, vouchersStore };
  }

  test('enforces auth (401) and admin RBAC (403) on admin voucher endpoints', async () => {
    const { testApp, userToken } = await setupApp();

    expect((await testApp.request('/v1/admin/vouchers')).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/admin/vouchers', {
          headers: { Authorization: `Bearer ${userToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await testApp.request('/v1/vouchers/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'TSUZUMI50K', subtotalIdr: 1_000_000 }),
        })
      ).status,
    ).toBe(401);
  });

  test('full admin CRUD lifecycle, duplicate code 409, date/benefit validation 422, and customer eligibility checks', async () => {
    const { testApp, adminToken, userToken, vouchersStore } = await setupApp();

    // 1. Invalid inputs rejected with 422 (no benefit, reversed dates, percentage > 100)
    expect(
      (
        await testApp.request('/v1/admin/vouchers', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: 'NOBENEFIT',
            name: 'No Benefit',
            validFrom: '2026-12-01',
            validUntil: '2026-12-31',
            discountType: 'none',
            discountValue: 0,
            freeShipping: false,
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await testApp.request('/v1/admin/vouchers', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: 'BADDATES',
            name: 'Reversed Dates',
            validFrom: '2026-12-31',
            validUntil: '2026-12-01',
            discountType: 'fixed',
            discountValue: 50_000,
          }),
        })
      ).status,
    ).toBe(422);

    // 2. Create Jabodetabek + Free Ongkir + Fixed IDR + 1x per customer voucher (matching Add Voucher UI)
    const createRes = await testApp.request('/v1/admin/vouchers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'tsuzumi50k',
        name: 'Promo Jabodetabek Akhir Tahun',
        validFrom: '2026-12-01',
        validUntil: '2026-12-31',
        minPurchaseIdr: 500_000,
        jabodetabekOnly: true,
        allowedRegencyCodes: ['3171', '32.75'],
        oneTimePerCustomer: true,
        discountType: 'fixed',
        discountValue: 50_000,
        freeShipping: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = VoucherEnvelopeSchema.parse(await createRes.json()).data;
    expect(created.code).toBe('TSUZUMI50K');
    expect(created.allowedRegencyCodes).toEqual(['31.71', '32.75']);
    expect(created.validityStatus).toBe('active');
    expect(created.freeShipping).toBe(true);

    // Duplicate code returns 409 VOUCHER_CODE_ALREADY_EXISTS
    const dupRes = await testApp.request('/v1/admin/vouchers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'TSUZUMI50K',
        name: 'Duplicate',
        validFrom: '2026-12-01',
        validUntil: '2026-12-31',
        discountType: 'fixed',
        discountValue: 10_000,
      }),
    });
    expect(dupRes.status).toBe(409);
    expect(ErrorResponseSchema.parse(await dupRes.json()).errorCode).toBe(
      'VOUCHER_CODE_ALREADY_EXISTS',
    );

    // 3. Create percentage voucher with maxDiscountIdr (upcoming)
    const pctRes = await testApp.request('/v1/admin/vouchers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'NEWYEAR10',
        name: 'Diskon 10% Tahun Baru',
        validFrom: '2027-01-01',
        validUntil: '2027-01-31',
        discountType: 'percentage',
        discountValue: 10,
        maxDiscountIdr: 200_000,
        freeShipping: false,
      }),
    });
    expect(pctRes.status).toBe(201);
    expect(VoucherEnvelopeSchema.parse(await pctRes.json()).data.validityStatus).toBe('upcoming');

    // 4. Admin list filters (validity, freeShipping, q, offset page)
    const activeFreeShip = VoucherCursorPageSchema.parse(
      await (
        await testApp.request('/v1/admin/vouchers?validity=active&freeShipping=true&page=1', {
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).json(),
    );
    expect(activeFreeShip.meta.total).toBe(1);
    expect(activeFreeShip.data[0]?.id).toBe(created.id);

    // 5. Customer validation checks: below minPurchase -> 422, outside Jabodetabek -> 422, valid -> 200
    const tooSmallRes = await testApp.request('/v1/vouchers/validate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'tsuzumi50k',
        subtotalIdr: 200_000,
        shippingIdr: 40_000,
        regencyCode: '31.71',
      }),
    });
    expect(tooSmallRes.status).toBe(422);
    expect(ErrorResponseSchema.parse(await tooSmallRes.json()).errorCode).toBe(
      'VOUCHER_INELIGIBLE',
    );

    const outsideJabodetabekRes = await testApp.request('/v1/vouchers/validate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'TSUZUMI50K',
        subtotalIdr: 1_000_000,
        shippingIdr: 40_000,
        regencyCode: '35.78', // Surabaya
      }),
    });
    expect(outsideJabodetabekRes.status).toBe(422);

    const eligibleRes = await testApp.request('/v1/vouchers/validate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'TSUZUMI50K',
        subtotalIdr: 1_000_000,
        shippingIdr: 40_000,
        regencyCode: '3171', // undotted Jakarta Pusat -> normalized to 31.71
      }),
    });
    expect(eligibleRes.status).toBe(200);
    const eligible = VoucherValidationEnvelopeSchema.parse(await eligibleRes.json()).data;
    expect(eligible.discountIdr).toBe(50_000);
    expect(eligible.shippingDiscountIdr).toBe(40_000);
    expect(eligible.freeShipping).toBe(true);
    expect(eligible.finalTotalIdr).toBe(950_000);

    // After customer uses it once, oneTimePerCustomer blocks second use
    vouchersStore.recordRedemption(created.id, userActor.id);
    const secondUseRes = await testApp.request('/v1/vouchers/validate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'TSUZUMI50K',
        subtotalIdr: 1_000_000,
        shippingIdr: 40_000,
        regencyCode: '31.71',
      }),
    });
    expect(secondUseRes.status).toBe(422);
    expect(ErrorResponseSchema.parse(await secondUseRes.json()).errorCode).toBe(
      'VOUCHER_INELIGIBLE',
    );

    // 6. Admin PATCH update & soft-delete + restore
    const patchRes = await testApp.request(`/v1/admin/vouchers/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ discountValue: 75_000 }),
    });
    expect(patchRes.status).toBe(200);
    expect(VoucherEnvelopeSchema.parse(await patchRes.json()).data.discountValue).toBe(75_000);

    expect(
      (
        await testApp.request(`/v1/admin/vouchers/${created.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(204);

    // Deleted voucher is no longer valid for customers -> 404
    expect(
      (
        await testApp.request('/v1/vouchers/validate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: 'TSUZUMI50K',
            subtotalIdr: 1_000_000,
            regencyCode: '31.71',
          }),
        })
      ).status,
    ).toBe(404);

    // Restore via PATCH status: 'active'
    const restoreRes = await testApp.request(`/v1/admin/vouchers/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(restoreRes.status).toBe(200);
    expect(VoucherEnvelopeSchema.parse(await restoreRes.json()).data.status).toBe('active');
  });
});
