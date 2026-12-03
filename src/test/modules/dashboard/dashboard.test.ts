import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import { createApp } from '@/app.ts';
import { signAccessToken } from '@/lib/auth/jwt.ts';
import type { ResponseCache } from '@/lib/cache/cache.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import {
  DashboardAlertsEnvelopeSchema,
  DashboardOverviewEnvelopeSchema,
  DashboardSalesEnvelopeSchema,
  DashboardTopProductsEnvelopeSchema,
} from '@/modules/dashboard/dashboard.schema.ts';
import {
  createDashboardService,
  generateWibBucketKeys,
  resolveDashboardWindow,
} from '@/modules/dashboard/dashboard.service.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import type { AuthUser } from '@/types/app.ts';
import type { DashboardRepository, PeriodMetricsRaw } from '@/types/dashboard.types.ts';

const adminActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000981',
  email: 'dashboard-admin@tsuzumi.test',
  role: 'admin',
};

const userActor: AuthUser = {
  id: '01936c8e-7f2a-7000-8000-000000000982',
  email: 'dashboard-customer@tsuzumi.test',
  role: 'user',
};

const FIXED_NOW = new Date('2026-12-03T06:30:00.000Z'); // 2026-12-03 13:30 WIB

function createStubDashboardRepo() {
  const calls = {
    periodMetrics: 0,
    actionQueue: 0,
    sales: 0,
    topProducts: 0,
    alerts: 0,
  };

  let currentMetrics: PeriodMetricsRaw = {
    grossRevenueIdr: 15_000_000,
    netProductRevenueIdr: 14_400_000,
    totalDiscountIdr: 300_000,
    totalShippingIdr: 600_000,
    paidOrdersCount: 3,
    newCustomersCount: 5,
    newInquiriesCount: 0,
  };

  let previousMetrics: PeriodMetricsRaw = {
    grossRevenueIdr: 10_000_000,
    netProductRevenueIdr: 9_600_000,
    totalDiscountIdr: 0,
    totalShippingIdr: 400_000,
    paidOrdersCount: 2,
    newCustomersCount: 5,
    newInquiriesCount: 0,
  };

  const repo: DashboardRepository = {
    async getPeriodMetrics(window) {
      calls.periodMetrics += 1;
      // Current window ends on FIXED_NOW's WIB day (2026-12-03); previous ends earlier.
      const isCurrent = window.to.getTime() >= new Date('2026-12-03T00:00:00.000Z').getTime();
      return isCurrent ? currentMetrics : previousMetrics;
    },

    async getActionQueueCounts({ lowStockThreshold }) {
      calls.actionQueue += 1;
      return {
        awaitingQuoteOrders: 2,
        readyToFulfillOrders: 4,
        pendingPaymentOrders: 1,
        newInquiries: 3,
        lowStockProducts: lowStockThreshold >= 5 ? 6 : 2,
        expiringWarranties: 1,
      };
    },

    async getSalesAnalytics() {
      calls.sales += 1;
      return {
        buckets: [
          {
            bucket: '2026-12-01',
            grossRevenueIdr: 8_000_000,
            netProductRevenueIdr: 7_700_000,
            ordersCount: 2,
            unitsSold: 3,
          },
          {
            bucket: '2026-12-03',
            grossRevenueIdr: 7_000_000,
            netProductRevenueIdr: 6_700_000,
            ordersCount: 1,
            unitsSold: 1,
          },
        ],
        byStatus: [
          { status: 'paid', ordersCount: 2, grossRevenueIdr: 10_000_000 },
          { status: 'completed', ordersCount: 1, grossRevenueIdr: 5_000_000 },
          { status: 'awaiting_quote', ordersCount: 2, grossRevenueIdr: 20_000_000 },
        ],
        byCheckoutMode: [
          { checkoutMode: 'instant', ordersCount: 2, grossRevenueIdr: 10_000_000 },
          { checkoutMode: 'quote', ordersCount: 1, grossRevenueIdr: 5_000_000 },
        ],
        byDeliveryMethod: [
          { deliveryMethod: 'truck_delivery', ordersCount: 2, grossRevenueIdr: 12_000_000 },
          { deliveryMethod: 'pickup', ordersCount: 1, grossRevenueIdr: 3_000_000 },
        ],
        vouchers: {
          redemptionsCount: 1,
          totalDiscountIdr: 300_000,
          freeShippingCount: 1,
        },
        totals: {
          grossRevenueIdr: 15_000_000,
          netProductRevenueIdr: 14_400_000,
          totalDiscountIdr: 300_000,
          totalShippingIdr: 600_000,
          paidOrdersCount: 3,
          unitsSold: 4,
        },
      };
    },

    async getTopProductsAndCategories({ limit, sortBy, productType }) {
      calls.topProducts += 1;
      const allProducts = [
        {
          productId: '01936c8e-7f2a-7000-8000-000000000401',
          name: 'Genset 30 kVA Silent',
          slug: 'genset-30-kva-silent',
          sku: 'TPG30',
          productType: 'equipment' as const,
          categoryName: 'Genset Silent',
          unitsSold: 2,
          ordersCount: 2,
          revenueIdr: 12_000_000,
          currentStock: 3,
          primaryImageUrl: null,
        },
        {
          productId: '01936c8e-7f2a-7000-8000-000000000402',
          name: 'Filter Oli Perkins',
          slug: 'filter-oli-perkins',
          sku: 'FLT-01',
          productType: 'sparepart' as const,
          categoryName: 'Sparepart Genset',
          unitsSold: 15,
          ordersCount: 4,
          revenueIdr: 3_000_000,
          currentStock: 25,
          primaryImageUrl: null,
        },
      ];
      const filtered =
        productType === undefined
          ? allProducts
          : allProducts.filter((p) => p.productType === productType);
      const sorted = [...filtered].sort((a, b) =>
        sortBy === 'units' ? b.unitsSold - a.unitsSold : b.revenueIdr - a.revenueIdr,
      );
      return {
        products: sorted.slice(0, limit),
        categories: [
          {
            categoryId: '01936c8e-7f2a-7000-8000-000000000101',
            categoryName: 'Genset Silent',
            categorySlug: 'genset-silent',
            unitsSold: 2,
            ordersCount: 2,
            revenueIdr: 12_000_000,
          },
        ],
      };
    },

    async getOperationalAlerts({ limit, lowStockThreshold }) {
      calls.alerts += 1;
      return {
        lowStockProducts: [
          {
            id: '01936c8e-7f2a-7000-8000-000000000401',
            name: 'Genset 30 kVA Silent',
            slug: 'genset-30-kva-silent',
            sku: 'TPG30',
            productType: 'equipment' as const,
            stock: Math.min(2, lowStockThreshold),
            priceIdr: 6_000_000,
            categoryName: 'Genset Silent',
          },
        ].slice(0, limit),
        awaitingQuoteOrders: [
          {
            id: '01936c8e-7f2a-7000-8000-000000000701',
            orderNumber: 'ORD-20261202-AA11B',
            deliveryMethod: 'truck_delivery' as const,
            subtotalIdr: 25_000_000,
            totalWeightKg: '650.00',
            shippingRecipient: 'PT Konstruksi Jaya',
            shippingPhone: '+6281234567890',
            createdAt: new Date('2026-12-02T04:00:00.000Z'),
          },
        ],
        newInquiries: [
          {
            id: '01936c8e-7f2a-7000-8000-000000000601',
            name: 'Budi',
            email: 'budi@example.com',
            phone: '+6281200001111',
            productId: '01936c8e-7f2a-7000-8000-000000000401',
            productName: 'Genset 30 kVA Silent',
            message: 'Minta penawaran 2 unit genset 30 kVA',
            createdAt: new Date('2026-12-03T02:00:00.000Z'),
          },
        ],
        recentOrders: [
          {
            id: '01936c8e-7f2a-7000-8000-000000000702',
            orderNumber: 'ORD-20261203-CC22D',
            status: 'paid' as const,
            checkoutMode: 'instant' as const,
            deliveryMethod: 'pickup' as const,
            totalIdr: 7_000_000,
            shippingRecipient: 'Pak Hendra',
            createdAt: new Date('2026-12-03T05:00:00.000Z'),
          },
        ],
      };
    },
  };

  return {
    repo,
    calls,
    setMetrics(nextCurrent: PeriodMetricsRaw, nextPrevious: PeriodMetricsRaw) {
      currentMetrics = nextCurrent;
      previousMetrics = nextPrevious;
    },
  };
}

class RecordingCache implements ResponseCache {
  readonly values = new Map<string, unknown>();

  getJson<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
    const raw = this.values.get(key);
    if (raw === undefined) return Promise.resolve(null);
    const parsed = schema.safeParse(raw);
    return Promise.resolve(parsed.success ? parsed.data : null);
  }

  snapshotTags(): Promise<Record<string, string>> {
    return Promise.resolve({});
  }

  setJson(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  invalidateTags(): Promise<void> {
    return Promise.resolve();
  }
}

describe('Admin Dashboard API (/v1/admin/dashboard)', () => {
  async function setupApp() {
    const store = createInMemoryDatastore();
    store.seedUser({
      id: adminActor.id,
      email: adminActor.email,
      passwordHash: 'hash',
      displayName: 'Dashboard Admin',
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
    const stub = createStubDashboardRepo();
    const cache = new RecordingCache();

    const testApp = createApp({
      authService: createAuthService(store.authRepo),
      usersService: createUsersService(store.usersRepo),
      dashboardService: createDashboardService({
        repo: stub.repo,
        cache,
        now: () => FIXED_NOW,
      }),
      checkReadiness: () => Promise.resolve(true),
    });

    return { testApp, adminToken, userToken, stub };
  }

  test('resolves WIB presets and generates zero-filled day, week, and month buckets accurately', () => {
    const w7 = resolveDashboardWindow({ preset: '7d' }, FIXED_NOW);
    expect(w7.spanDays).toBe(7);
    expect(generateWibBucketKeys(w7.window, 'day')).toEqual([
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
    ]);

    const w12m = resolveDashboardWindow({ preset: '12m' }, FIXED_NOW);
    const months = generateWibBucketKeys(w12m.window, 'month');
    expect(months).toHaveLength(12);
    expect(months[0]).toBe('2026-01');
    expect(months[11]).toBe('2026-12');

    const weeks = generateWibBucketKeys(w7.window, 'week');
    // 2026-11-27 is Friday (ISO week starts Mon 2026-11-23); 2026-12-03 is Thursday (Mon 2026-11-30).
    expect(weeks).toEqual(['2026-11-23', '2026-11-30']);
  });

  test('enforces auth (401) and admin RBAC (403) across all 4 dashboard endpoints', async () => {
    const { testApp, userToken } = await setupApp();
    for (const path of [
      '/v1/admin/dashboard/overview',
      '/v1/admin/dashboard/sales',
      '/v1/admin/dashboard/top-products',
      '/v1/admin/dashboard/alerts',
    ]) {
      expect((await testApp.request(path)).status).toBe(401);
      expect(
        (
          await testApp.request(path, {
            headers: { Authorization: `Bearer ${userToken}` },
          })
        ).status,
      ).toBe(403);
    }
  });

  test('overview computes KPIs, deltas, actionQueue, and 60s cache with ?refresh=true bypass', async () => {
    const { testApp, adminToken, stub } = await setupApp();
    const headers = { Authorization: `Bearer ${adminToken}` };

    const res1 = await testApp.request('/v1/admin/dashboard/overview?preset=7d', { headers });
    expect(res1.status).toBe(200);
    const overview1 = DashboardOverviewEnvelopeSchema.parse(await res1.json()).data;

    expect(overview1.period.preset).toBe('7d');
    expect(overview1.period.timezone).toBe('Asia/Jakarta');
    expect(overview1.kpis.grossRevenueIdr).toEqual({
      current: 15_000_000,
      previous: 10_000_000,
      deltaPct: 50,
    });
    // previous = 0, current > 0 -> deltaPct is null
    expect(overview1.kpis.totalDiscountIdr).toEqual({
      current: 300_000,
      previous: 0,
      deltaPct: null,
    });
    // both 0 -> deltaPct is 0
    expect(overview1.kpis.newInquiriesCount).toEqual({
      current: 0,
      previous: 0,
      deltaPct: 0,
    });
    // AOV: 15M / 3 = 5M vs 10M / 2 = 5M -> 0%
    expect(overview1.kpis.averageOrderValueIdr).toEqual({
      current: 5_000_000,
      previous: 5_000_000,
      deltaPct: 0,
    });
    expect(overview1.actionQueue.awaitingQuoteOrders).toBe(2);
    expect(stub.calls.periodMetrics).toBe(2);

    // Second request hits cache (no extra repo calls)
    const res2 = await testApp.request('/v1/admin/dashboard/overview?preset=7d', { headers });
    expect(res2.status).toBe(200);
    expect(stub.calls.periodMetrics).toBe(2);

    // ?refresh=true bypasses cache
    const res3 = await testApp.request('/v1/admin/dashboard/overview?preset=7d&refresh=true', {
      headers,
    });
    expect(res3.status).toBe(200);
    expect(stub.calls.periodMetrics).toBe(4);
  });

  test('sales returns zero-filled WIB timeSeries, breakdowns, and validates date range errors (422)', async () => {
    const { testApp, adminToken } = await setupApp();
    const headers = { Authorization: `Bearer ${adminToken}` };

    const res = await testApp.request('/v1/admin/dashboard/sales?preset=7d', { headers });
    expect(res.status).toBe(200);
    const sales = DashboardSalesEnvelopeSchema.parse(await res.json()).data;

    expect(sales.granularity).toBe('day');
    expect(sales.timeSeries).toHaveLength(7);
    expect(sales.timeSeries.find((b) => b.bucket === '2026-12-01')?.grossRevenueIdr).toBe(
      8_000_000,
    );
    expect(sales.timeSeries.find((b) => b.bucket === '2026-12-02')?.grossRevenueIdr).toBe(0);
    expect(sales.byDeliveryMethod).toHaveLength(2);
    expect(sales.vouchers.freeShippingCount).toBe(1);

    // 12m auto-selects month granularity
    const res12m = await testApp.request('/v1/admin/dashboard/sales?preset=12m', { headers });
    expect(res12m.status).toBe(200);
    const sales12m = DashboardSalesEnvelopeSchema.parse(await res12m.json()).data;
    expect(sales12m.granularity).toBe('month');
    expect(sales12m.timeSeries).toHaveLength(12);

    // Validation errors -> 422
    expect(
      (await testApp.request('/v1/admin/dashboard/sales?preset=7d&from=2026-12-01', { headers }))
        .status,
    ).toBe(422);
    expect(
      (
        await testApp.request('/v1/admin/dashboard/sales?from=2026-12-03&to=2026-11-01', {
          headers,
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await testApp.request('/v1/admin/dashboard/sales?from=2024-01-01&to=2026-12-03', {
          headers,
        })
      ).status,
    ).toBe(422);
    expect(
      (await testApp.request('/v1/admin/dashboard/sales?from=2026-02-30', { headers })).status,
    ).toBe(422);
  });

  test('top-products ranks by revenue or units and filters by productType', async () => {
    const { testApp, adminToken } = await setupApp();
    const headers = { Authorization: `Bearer ${adminToken}` };

    const byRev = DashboardTopProductsEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/dashboard/top-products?sortBy=revenue', { headers })
      ).json(),
    ).data;
    expect(byRev.products[0]?.sku).toBe('TPG30');
    expect(byRev.categories[0]?.categorySlug).toBe('genset-silent');

    const byUnits = DashboardTopProductsEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/dashboard/top-products?sortBy=units', { headers })
      ).json(),
    ).data;
    expect(byUnits.products[0]?.sku).toBe('FLT-01');

    const sparepartsOnly = DashboardTopProductsEnvelopeSchema.parse(
      await (
        await testApp.request('/v1/admin/dashboard/top-products?productType=sparepart', { headers })
      ).json(),
    ).data;
    expect(sparepartsOnly.products).toHaveLength(1);
    expect(sparepartsOnly.products[0]?.productType).toBe('sparepart');
  });

  test('alerts endpoint is always live (uncached) and returns operational lists', async () => {
    const { testApp, adminToken, stub } = await setupApp();
    const headers = { Authorization: `Bearer ${adminToken}` };

    const res1 = await testApp.request('/v1/admin/dashboard/alerts?limit=5&lowStockThreshold=3', {
      headers,
    });
    expect(res1.status).toBe(200);
    const alerts = DashboardAlertsEnvelopeSchema.parse(await res1.json()).data;
    expect(alerts.lowStockThreshold).toBe(3);
    expect(alerts.lowStockProducts).toHaveLength(1);
    expect(alerts.awaitingQuoteOrders).toHaveLength(1);
    expect(alerts.newInquiries).toHaveLength(1);
    expect(alerts.recentOrders).toHaveLength(1);

    await testApp.request('/v1/admin/dashboard/alerts?limit=5&lowStockThreshold=3', { headers });
    expect(stub.calls.alerts).toBe(2);
  });
});
