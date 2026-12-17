import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { ShippingZoneRow } from '@/db/schema/commerce.ts';
import type { RegionRow } from '@/db/schema/regions.ts';
import type { UserAddressRow } from '@/db/schema/user-addresses.ts';
import { generateId } from '@/lib/auth/id.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import { ErrorResponseSchema } from '@/lib/shared/errors.ts';
import {
  UserAddressEnvelopeSchema,
  UserAddressListEnvelopeSchema,
} from '@/modules/addresses/addresses.schema.ts';
import { createAddressesService } from '@/modules/addresses/addresses.service.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { OrderEnvelopeSchema } from '@/modules/commerce/commerce.schema.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import {
  createInMemoryCommerceRepository,
  createInMemoryCommerceState,
} from '@/test/modules/commerce/in-memory-commerce-repo.ts';
import type { AddressesRepository, UserAddressWithRegions } from '@/types/addresses.types.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';

const SAMPLE_REGIONS: readonly RegionRow[] = [
  { code: '31', name: 'DKI Jakarta', level: 1, parentCode: null },
  { code: '31.71', name: 'Kota Adm. Jakarta Pusat', level: 2, parentCode: '31' },
  { code: '31.71.01', name: 'Gambir', level: 3, parentCode: '31.71' },
  { code: '31.71.01.1001', name: 'Gambir', level: 4, parentCode: '31.71.01' },
  { code: '51', name: 'Bali', level: 1, parentCode: null },
  { code: '51.03', name: 'Badung', level: 2, parentCode: '51' },
  { code: '51.03.01', name: 'Kuta', level: 3, parentCode: '51.03' },
  { code: '51.03.01.1001', name: 'Kuta', level: 4, parentCode: '51.03.01' },
];

function createInMemoryAddressesRepo(
  regionsByCode: ReadonlyMap<string, RegionRow>,
): AddressesRepository {
  const rows = new Map<string, UserAddressRow>();

  function hydrate(row: UserAddressRow): UserAddressWithRegions {
    return {
      ...row,
      provinceName: regionsByCode.get(row.provinceCode)?.name ?? '',
      cityName: regionsByCode.get(row.cityCode)?.name ?? '',
      districtName: regionsByCode.get(row.districtCode)?.name ?? '',
      villageName:
        row.villageCode !== null ? (regionsByCode.get(row.villageCode)?.name ?? null) : null,
    };
  }

  return {
    listForUser(userId) {
      const list = [...rows.values()]
        .filter((r) => r.userId === userId)
        .sort(
          (a, b) =>
            Number(b.isDefault) - Number(a.isDefault) ||
            b.createdAt.getTime() - a.createdAt.getTime() ||
            b.id.localeCompare(a.id),
        )
        .map(hydrate);
      return Promise.resolve(list);
    },

    countForUser(userId) {
      let count = 0;
      for (const row of rows.values()) {
        if (row.userId === userId) count += 1;
      }
      return Promise.resolve(count);
    },

    findByIdForUser(userId, addressId) {
      const found = rows.get(addressId);
      if (found === undefined || found.userId !== userId) return Promise.resolve(null);
      return Promise.resolve(hydrate(found));
    },

    createForUser(input) {
      const now = new Date();
      if (input.isDefault === true) {
        for (const [id, existing] of rows) {
          if (existing.userId === input.userId && existing.isDefault) {
            rows.set(id, { ...existing, isDefault: false, updatedAt: now });
          }
        }
      }
      const created: UserAddressRow = {
        id: input.id,
        userId: input.userId,
        label: input.label,
        recipientName: input.recipientName,
        phone: input.phone,
        provinceCode: input.provinceCode,
        cityCode: input.cityCode,
        districtCode: input.districtCode,
        villageCode: input.villageCode ?? null,
        streetAddress: input.streetAddress,
        postalCode: input.postalCode ?? null,
        notes: input.notes ?? null,
        isDefault: input.isDefault ?? false,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };
      rows.set(created.id, created);
      return Promise.resolve(hydrate(created));
    },

    updateForUser(userId, addressId, patch) {
      const existing = rows.get(addressId);
      if (existing === undefined || existing.userId !== userId) return Promise.resolve(null);
      const now = new Date();
      if (patch.isDefault === true) {
        for (const [id, other] of rows) {
          if (other.userId === userId && other.isDefault && id !== addressId) {
            rows.set(id, { ...other, isDefault: false, updatedAt: now });
          }
        }
      }
      const updated: UserAddressRow = {
        ...existing,
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.recipientName !== undefined ? { recipientName: patch.recipientName } : {}),
        ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
        ...(patch.provinceCode !== undefined ? { provinceCode: patch.provinceCode } : {}),
        ...(patch.cityCode !== undefined ? { cityCode: patch.cityCode } : {}),
        ...(patch.districtCode !== undefined ? { districtCode: patch.districtCode } : {}),
        ...(patch.villageCode !== undefined ? { villageCode: patch.villageCode } : {}),
        ...(patch.streetAddress !== undefined ? { streetAddress: patch.streetAddress } : {}),
        ...(patch.postalCode !== undefined ? { postalCode: patch.postalCode } : {}),
        ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
        ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
        updatedAt: now,
      };
      rows.set(addressId, updated);
      return Promise.resolve(hydrate(updated));
    },

    deleteForUser(userId, addressId) {
      const existing = rows.get(addressId);
      if (existing === undefined || existing.userId !== userId) return Promise.resolve(false);
      rows.delete(addressId);
      if (existing.isDefault) {
        const remaining = [...rows.values()]
          .filter((r) => r.userId === userId)
          .sort(
            (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id),
          );
        const replacement = remaining[0];
        if (replacement !== undefined) {
          rows.set(replacement.id, { ...replacement, isDefault: true, updatedAt: new Date() });
        }
      }
      return Promise.resolve(true);
    },
  };
}

async function setupFixture() {
  const store = createInMemoryDatastore();
  const regionsByCode = new Map(SAMPLE_REGIONS.map((r) => [r.code, r]));
  const regionsRepo: Pick<RegionsRepository, 'findByCodes'> = {
    findByCodes(codes) {
      return Promise.resolve(
        codes.flatMap((code) => {
          const found = regionsByCode.get(code);
          return found !== undefined ? [found] : [];
        }),
      );
    },
  };
  const addressesRepo = createInMemoryAddressesRepo(regionsByCode);
  const addressesService = createAddressesService(addressesRepo, regionsRepo);

  const commerceState = createInMemoryCommerceState();
  const productId = generateId();
  commerceState.products.set(productId, {
    id: productId,
    name: 'Filter Oli Tsuzumi',
    slug: 'filter-oli-tsuzumi',
    sku: 'FLT-01',
    priceIdr: 250_000,
    stock: 10,
    requiresQuote: false,
    weightKg: '2.00',
    isActive: true,
    deletedAt: null,
  });
  const dkiZone: ShippingZoneRow = {
    id: generateId(),
    name: 'DKI Jakarta',
    provinceCode: '31',
    baseRateIdr: 20_000,
    perKgRateIdr: 5_000,
    maxInstantWeightKg: '100.00',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    createdBy: null,
    updatedBy: null,
  };
  commerceState.zones.set(dkiZone.id, dkiZone);

  const commerceService = createCommerceService({
    repo: createInMemoryCommerceRepository(commerceState),
    paymentProvider: createMockPaymentProvider({ webhookToken: 'test-webhook-token' }),
    resolveAddress: (userId, addressId) =>
      addressesService.resolveAddressForCheckout(userId, addressId),
  });

  const user1 = store.seedUser({
    id: generateId(),
    email: 'buyer1@tsuzumi.test',
    passwordHash: 'hash',
    displayName: 'Buyer One',
    role: 'user',
  });
  const user2 = store.seedUser({
    id: generateId(),
    email: 'buyer2@tsuzumi.test',
    passwordHash: 'hash',
    displayName: 'Buyer Two',
    role: 'user',
  });

  const user1Token = (await signAccessToken(user1)).token;
  const user2Token = (await signAccessToken(user2)).token;

  const testApp = createApp({
    authService: createAuthService(store.authRepo),
    usersService: createUsersService(store.usersRepo),
    addressesService,
    commerceService,
    checkReadiness: () => Promise.resolve(true),
    globalRateLimitMax: 1000,
  });

  return {
    testApp,
    productId,
    user1,
    user2,
    user1Headers: { Authorization: `Bearer ${user1Token}`, 'Content-Type': 'application/json' },
    user2Headers: { Authorization: `Bearer ${user2Token}`, 'Content-Type': 'application/json' },
  };
}

describe('Customer Saved Shipping Addresses (/v1/users/me/addresses) & Checkout addressId', () => {
  test('CRUD lifecycle, undotted region normalization, hierarchy validation, single-default promotion, IDOR protection, and checkout by addressId', async () => {
    const { testApp, productId, user1Headers, user2Headers } = await setupFixture();

    // Unauthenticated -> 401
    expect((await testApp.request('/v1/users/me/addresses')).status).toBe(401);

    // Mismatched hierarchy (DKI province 31 with Bali city 51.03) -> 422
    const badHierarchyRes = await testApp.request('/v1/users/me/addresses', {
      method: 'POST',
      headers: user1Headers,
      body: JSON.stringify({
        label: 'Invalid',
        recipientName: 'Budi',
        phone: '+6281234567890',
        provinceCode: '31',
        cityCode: '5103',
        districtCode: '510301',
        streetAddress: 'Jl. Merdeka No. 1',
      }),
    });
    expect(badHierarchyRes.status).toBe(422);

    // Create first address using undotted codes -> normalized to dotted + auto-default
    const create1Res = await testApp.request('/v1/users/me/addresses', {
      method: 'POST',
      headers: user1Headers,
      body: JSON.stringify({
        label: 'Kantor Jakarta',
        recipientName: 'Budi Santoso',
        phone: '+6281234567890',
        provinceCode: '31',
        cityCode: '3171',
        districtCode: '317101',
        villageCode: '3171011001',
        streetAddress: 'Jl. Pangeran Jayakarta No. 129',
        postalCode: '10110',
        notes: 'Dekat pos satpam',
      }),
    });
    expect(create1Res.status).toBe(201);
    const addr1 = UserAddressEnvelopeSchema.parse(await create1Res.json()).data;
    expect(addr1.isDefault).toBe(true);
    expect(addr1.cityCode).toBe('31.71');
    expect(addr1.districtCode).toBe('31.71.01');
    expect(addr1.villageCode).toBe('31.71.01.1001');
    expect(addr1.provinceName).toBe('DKI Jakarta');
    expect(addr1.formattedAddress).toContain('Jl. Pangeran Jayakarta No. 129');
    expect(addr1.formattedAddress).toContain('10110');

    // Create second address as new default -> demotes addr1 atomically
    const create2Res = await testApp.request('/v1/users/me/addresses', {
      method: 'POST',
      headers: user1Headers,
      body: JSON.stringify({
        label: 'Gudang Bali',
        recipientName: 'Budi Bali',
        phone: '+6281299998888',
        provinceCode: '51',
        cityCode: '51.03',
        districtCode: '51.03.01',
        streetAddress: 'Jl. Raya Kuta No. 88',
        isDefault: true,
      }),
    });
    expect(create2Res.status).toBe(201);
    const addr2 = UserAddressEnvelopeSchema.parse(await create2Res.json()).data;
    expect(addr2.isDefault).toBe(true);
    expect(addr2.villageCode).toBeNull();

    // List returns default first (addr2, then addr1)
    const list1 = UserAddressListEnvelopeSchema.parse(
      await (await testApp.request('/v1/users/me/addresses', { headers: user1Headers })).json(),
    ).data;
    expect(list1.map((a) => [a.id, a.isDefault])).toEqual([
      [addr2.id, true],
      [addr1.id, false],
    ]);

    // IDOR: user2 cannot read, update, delete, or checkout with user1's address
    expect(
      (await testApp.request(`/v1/users/me/addresses/${addr1.id}`, { headers: user2Headers }))
        .status,
    ).toBe(404);
    expect(
      (
        await testApp.request(`/v1/users/me/addresses/${addr1.id}`, {
          method: 'PATCH',
          headers: user2Headers,
          body: JSON.stringify({ label: 'Hijacked' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await testApp.request(`/v1/users/me/addresses/${addr1.id}`, {
          method: 'DELETE',
          headers: user2Headers,
        })
      ).status,
    ).toBe(404);

    // Checkout using saved addressId works cleanly without repeating raw shipping fields!
    expect(
      (
        await testApp.request('/v1/cart/items', {
          method: 'POST',
          headers: user1Headers,
          body: JSON.stringify({ productId, quantity: 1 }),
        })
      ).status,
    ).toBe(200);

    // User2 trying to checkout with user1's addressId -> 404 ADDRESS_NOT_FOUND
    const idorCheckout = await testApp.request('/v1/checkout', {
      method: 'POST',
      headers: { ...user2Headers, 'Idempotency-Key': 'idem-addr-idor-001' },
      body: JSON.stringify({ addressId: addr1.id }),
    });
    expect(idorCheckout.status).toBe(404);
    expect(ErrorResponseSchema.parse(await idorCheckout.json()).errorCode).toBe(
      'ADDRESS_NOT_FOUND',
    );

    // User1 checkout with addr1 -> succeeds and hydrates shipping details from addr1
    const checkoutRes = await testApp.request('/v1/checkout', {
      method: 'POST',
      headers: { ...user1Headers, 'Idempotency-Key': 'idem-addr-ok-001' },
      body: JSON.stringify({ addressId: addr1.id }),
    });
    expect(checkoutRes.status).toBe(200);
    const checkoutJson = (await checkoutRes.json()) as { data: { order: { id: string } } };

    const orderDetail = OrderEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/orders/${checkoutJson.data.order.id}`, { headers: user1Headers })
      ).json(),
    ).data;
    expect(orderDetail.shippingRecipient).toBe('Budi Santoso');
    expect(orderDetail.shippingPhone).toBe('+6281234567890');
    expect(orderDetail.shippingAddress).toBe(addr1.formattedAddress);

    // Deleting current default (addr2) promotes addr1 back to default automatically
    const delRes = await testApp.request(`/v1/users/me/addresses/${addr2.id}`, {
      method: 'DELETE',
      headers: user1Headers,
    });
    expect(delRes.status).toBe(204);

    const listAfterDelete = UserAddressListEnvelopeSchema.parse(
      await (await testApp.request('/v1/users/me/addresses', { headers: user1Headers })).json(),
    ).data;
    expect(listAfterDelete).toHaveLength(1);
    expect(listAfterDelete[0]?.id).toBe(addr1.id);
    expect(listAfterDelete[0]?.isDefault).toBe(true);
  });

  test('normalizes local/spaced phones to E.164 on address create/update and raw checkout, and rejects invalid phones', async () => {
    const { testApp, productId, user1Headers } = await setupFixture();

    // Invalid phone on address create -> 422
    const badAddrRes = await testApp.request('/v1/users/me/addresses', {
      method: 'POST',
      headers: user1Headers,
      body: JSON.stringify({
        label: 'Invalid Phone',
        recipientName: 'Budi',
        phone: '---',
        provinceCode: '31',
        cityCode: '31.71',
        districtCode: '31.71.01',
        streetAddress: 'Jl. Merdeka No. 1',
      }),
    });
    expect(badAddrRes.status).toBe(422);

    // Local Indonesian format normalizes to E.164 on create
    const createdRes = await testApp.request('/v1/users/me/addresses', {
      method: 'POST',
      headers: user1Headers,
      body: JSON.stringify({
        label: 'Rumah',
        recipientName: 'Budi Santoso',
        phone: '0812-3456-7890',
        provinceCode: '31',
        cityCode: '31.71',
        districtCode: '31.71.01',
        streetAddress: 'Jl. Merdeka No. 1',
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = UserAddressEnvelopeSchema.parse(await createdRes.json()).data;
    expect(created.phone).toBe('+6281234567890');

    // Update normalizes bare country code
    const updatedRes = await testApp.request(`/v1/users/me/addresses/${created.id}`, {
      method: 'PATCH',
      headers: user1Headers,
      body: JSON.stringify({ phone: '62 813 2222 3333' }),
    });
    expect(updatedRes.status).toBe(200);
    expect(UserAddressEnvelopeSchema.parse(await updatedRes.json()).data.phone).toBe(
      '+6281322223333',
    );

    // Raw checkout shippingPhone: rejects garbage with 422 and normalizes valid local phone
    expect(
      (
        await testApp.request('/v1/cart/items', {
          method: 'POST',
          headers: user1Headers,
          body: JSON.stringify({ productId, quantity: 1 }),
        })
      ).status,
    ).toBe(200);

    const badCheckout = await testApp.request('/v1/checkout', {
      method: 'POST',
      headers: { ...user1Headers, 'Idempotency-Key': 'idem-bad-phone-001' },
      body: JSON.stringify({
        shippingRecipient: 'Budi Santoso',
        shippingPhone: '---',
        provinceCode: '31',
        shippingAddress: 'Jl. Merdeka No. 1',
      }),
    });
    expect(badCheckout.status).toBe(422);

    const okCheckout = await testApp.request('/v1/checkout', {
      method: 'POST',
      headers: { ...user1Headers, 'Idempotency-Key': 'idem-norm-phone-001' },
      body: JSON.stringify({
        shippingRecipient: 'Budi Santoso',
        shippingPhone: '0812-9876-5432',
        provinceCode: '31',
        shippingAddress: 'Jl. Merdeka No. 1',
      }),
    });
    expect(okCheckout.status).toBe(200);
    const okJson = (await okCheckout.json()) as { data: { order: { id: string } } };
    const order = OrderEnvelopeSchema.parse(
      await (
        await testApp.request(`/v1/orders/${okJson.data.order.id}`, { headers: user1Headers })
      ).json(),
    ).data;
    expect(order.shippingPhone).toBe('+6281298765432');
  });
});
