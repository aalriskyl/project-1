import { noopCache, type ResponseCache } from '@/lib/cache/cache.ts';
import { ValidationError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import {
  DASHBOARD_TIMEZONE,
  type DashboardAlerts,
  type DashboardAlertsQuery,
  type DashboardOverview,
  type DashboardOverviewQuery,
  DashboardOverviewSchema,
  type DashboardPreset,
  type DashboardSales,
  type DashboardSalesQuery,
  DashboardSalesSchema,
  type DashboardTopProducts,
  type DashboardTopProductsQuery,
  DashboardTopProductsSchema,
  type KpiMetric,
} from '@/modules/dashboard/dashboard.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import type {
  DashboardDateWindow,
  DashboardGranularity,
  DashboardRepository,
  SalesBucketRaw,
} from '@/types/dashboard.types.ts';

const WIB_OFFSET_MS = 7 * 60 * 60 * 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_RANGE_DAYS = 366;
const WARRANTY_EXPIRING_WINDOW_DAYS = 30;
const DASHBOARD_CACHE_TTL_SEC = 60;
const DASHBOARD_CACHE_TAGS = [
  'dashboard',
  'orders',
  'products',
  'inquiries',
  'users',
  'warranties',
] as const;

export interface DashboardServiceDependencies {
  readonly repo: DashboardRepository;
  readonly cache?: ResponseCache;
  readonly now?: () => Date;
}

export interface DashboardService {
  getOverview(actor: AuthUser, query: DashboardOverviewQuery): Promise<DashboardOverview>;
  getSales(actor: AuthUser, query: DashboardSalesQuery): Promise<DashboardSales>;
  getTopProducts(actor: AuthUser, query: DashboardTopProductsQuery): Promise<DashboardTopProducts>;
  getAlerts(actor: AuthUser, query: DashboardAlertsQuery): Promise<DashboardAlerts>;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toWibComponents(date: Date): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayOfWeek: number;
} {
  const shifted = new Date(date.getTime() + WIB_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

function startOfWibDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0) - WIB_OFFSET_MS);
}

function endOfWibDay(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999) - WIB_OFFSET_MS);
}

function formatWibDayKey(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function formatWibMonthKey(year: number, month: number): string {
  return `${year}-${pad2(month)}`;
}

export function resolveDashboardWindow(
  input: {
    readonly preset?: DashboardPreset | undefined;
    readonly from?: Date | undefined;
    readonly to?: Date | undefined;
  },
  now: Date,
): {
  readonly preset: DashboardPreset | null;
  readonly window: DashboardDateWindow;
  readonly previousWindow: DashboardDateWindow;
  readonly spanDays: number;
} {
  const hasCustom = input.from !== undefined || input.to !== undefined;
  if (input.preset !== undefined && hasCustom) {
    throw new ValidationError('Provide either preset or custom from/to dates, not both', [
      { field: 'preset', message: 'Cannot combine preset with from or to' },
    ]);
  }

  const todayWib = toWibComponents(now);
  let from: Date;
  let to: Date;
  let resolvedPreset: DashboardPreset | null = null;

  if (hasCustom) {
    to = input.to ?? endOfWibDay(todayWib.year, todayWib.month, todayWib.day);
    if (input.from !== undefined) {
      from = input.from;
    } else {
      const toWib = toWibComponents(to);
      from = new Date(startOfWibDay(toWib.year, toWib.month, toWib.day).getTime() - 29 * DAY_MS);
    }
  } else {
    resolvedPreset = input.preset ?? '30d';
    to = endOfWibDay(todayWib.year, todayWib.month, todayWib.day);
    if (resolvedPreset === '7d') {
      from = new Date(
        startOfWibDay(todayWib.year, todayWib.month, todayWib.day).getTime() - 6 * DAY_MS,
      );
    } else if (resolvedPreset === '30d') {
      from = new Date(
        startOfWibDay(todayWib.year, todayWib.month, todayWib.day).getTime() - 29 * DAY_MS,
      );
    } else if (resolvedPreset === '90d') {
      from = new Date(
        startOfWibDay(todayWib.year, todayWib.month, todayWib.day).getTime() - 89 * DAY_MS,
      );
    } else {
      // 12m: first day of the month 11 months prior through end of today in WIB.
      const totalMonths = todayWib.year * 12 + (todayWib.month - 1) - 11;
      const startYear = Math.floor(totalMonths / 12);
      const startMonth = (totalMonths % 12) + 1;
      from = startOfWibDay(startYear, startMonth, 1);
    }
  }

  if (from.getTime() > to.getTime()) {
    throw new ValidationError('Invalid date range', [
      { field: 'from', message: 'from must be less than or equal to to' },
    ]);
  }

  const durationMs = to.getTime() - from.getTime() + 1;
  const spanDays = Math.ceil(durationMs / DAY_MS);
  if (spanDays > MAX_RANGE_DAYS) {
    throw new ValidationError('Date range exceeds maximum allowed window', [
      { field: 'from', message: `Date range cannot exceed ${MAX_RANGE_DAYS} days` },
    ]);
  }

  const previousTo = new Date(from.getTime() - 1);
  const previousFrom = new Date(from.getTime() - durationMs);

  return {
    preset: resolvedPreset,
    window: { from, to },
    previousWindow: { from: previousFrom, to: previousTo },
    spanDays,
  };
}

export function generateWibBucketKeys(
  window: DashboardDateWindow,
  granularity: DashboardGranularity,
): string[] {
  const keys: string[] = [];
  const startWib = toWibComponents(window.from);
  const endWib = toWibComponents(window.to);

  if (granularity === 'month') {
    let year = startWib.year;
    let month = startWib.month;
    while (year < endWib.year || (year === endWib.year && month <= endWib.month)) {
      keys.push(formatWibMonthKey(year, month));
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
    }
    return keys;
  }

  if (granularity === 'week') {
    // Align cursor to ISO Monday of the start week (matches PostgreSQL date_trunc('week', ...)).
    const offsetFromMonday = (startWib.dayOfWeek + 6) % 7;
    let cursorMs =
      startOfWibDay(startWib.year, startWib.month, startWib.day).getTime() -
      offsetFromMonday * DAY_MS;
    const endStartMs = startOfWibDay(endWib.year, endWib.month, endWib.day).getTime();
    while (cursorMs <= endStartMs) {
      const c = toWibComponents(new Date(cursorMs));
      keys.push(formatWibDayKey(c.year, c.month, c.day));
      cursorMs += 7 * DAY_MS;
    }
    return keys;
  }

  let cursorMs = startOfWibDay(startWib.year, startWib.month, startWib.day).getTime();
  const endStartMs = startOfWibDay(endWib.year, endWib.month, endWib.day).getTime();
  while (cursorMs <= endStartMs) {
    const c = toWibComponents(new Date(cursorMs));
    keys.push(formatWibDayKey(c.year, c.month, c.day));
    cursorMs += DAY_MS;
  }
  return keys;
}

function buildKpi(current: number, previous: number): KpiMetric {
  let deltaPct: number | null;
  if (previous === 0) {
    deltaPct = current === 0 ? 0 : null;
  } else {
    deltaPct = Number((((current - previous) / previous) * 100).toFixed(2));
  }
  return { current, previous, deltaPct };
}

function computeAov(grossRevenueIdr: number, paidOrdersCount: number): number {
  if (paidOrdersCount <= 0) return 0;
  return Math.round(grossRevenueIdr / paidOrdersCount);
}

export function createDashboardService(deps: DashboardServiceDependencies): DashboardService {
  const cache = deps.cache ?? noopCache;
  const getNow = deps.now ?? (() => new Date());

  return {
    async getOverview(actor, query): Promise<DashboardOverview> {
      assertAdminUser(actor);
      const now = getNow();
      const resolved = resolveDashboardWindow(query, now);
      const cacheKey = `dashboard:overview:v1:${resolved.preset ?? 'custom'}:${resolved.window.from.toISOString()}:${resolved.window.to.toISOString()}:${query.lowStockThreshold}`;

      if (query.refresh !== true) {
        const cached = await cache.getJson(cacheKey, DashboardOverviewSchema);
        if (cached !== null) {
          return cached;
        }
      }

      const tagSnapshot = await cache.snapshotTags(DASHBOARD_CACHE_TAGS);
      const warrantyExpiringBefore = new Date(
        now.getTime() + WARRANTY_EXPIRING_WINDOW_DAYS * DAY_MS,
      );

      const [current, previous, actionQueue] = await Promise.all([
        deps.repo.getPeriodMetrics(resolved.window),
        deps.repo.getPeriodMetrics(resolved.previousWindow),
        deps.repo.getActionQueueCounts({
          lowStockThreshold: query.lowStockThreshold,
          warrantyExpiringBefore,
          now,
        }),
      ]);

      const payload: DashboardOverview = {
        period: {
          preset: resolved.preset,
          from: resolved.window.from.toISOString(),
          to: resolved.window.to.toISOString(),
          previousFrom: resolved.previousWindow.from.toISOString(),
          previousTo: resolved.previousWindow.to.toISOString(),
          timezone: DASHBOARD_TIMEZONE,
        },
        kpis: {
          grossRevenueIdr: buildKpi(current.grossRevenueIdr, previous.grossRevenueIdr),
          netProductRevenueIdr: buildKpi(
            current.netProductRevenueIdr,
            previous.netProductRevenueIdr,
          ),
          totalDiscountIdr: buildKpi(current.totalDiscountIdr, previous.totalDiscountIdr),
          totalShippingIdr: buildKpi(current.totalShippingIdr, previous.totalShippingIdr),
          paidOrdersCount: buildKpi(current.paidOrdersCount, previous.paidOrdersCount),
          averageOrderValueIdr: buildKpi(
            computeAov(current.grossRevenueIdr, current.paidOrdersCount),
            computeAov(previous.grossRevenueIdr, previous.paidOrdersCount),
          ),
          newCustomersCount: buildKpi(current.newCustomersCount, previous.newCustomersCount),
          newInquiriesCount: buildKpi(current.newInquiriesCount, previous.newInquiriesCount),
        },
        actionQueue,
      };

      await cache.setJson(
        cacheKey,
        payload,
        DASHBOARD_CACHE_TTL_SEC,
        DASHBOARD_CACHE_TAGS,
        tagSnapshot,
      );
      return payload;
    },

    async getSales(actor, query): Promise<DashboardSales> {
      assertAdminUser(actor);
      const now = getNow();
      const resolved = resolveDashboardWindow(query, now);
      const granularity: DashboardGranularity =
        query.granularity ?? (resolved.spanDays > 90 ? 'month' : 'day');
      const cacheKey = `dashboard:sales:v1:${resolved.preset ?? 'custom'}:${resolved.window.from.toISOString()}:${resolved.window.to.toISOString()}:${granularity}`;

      if (query.refresh !== true) {
        const cached = await cache.getJson(cacheKey, DashboardSalesSchema);
        if (cached !== null) {
          return cached;
        }
      }

      const tagSnapshot = await cache.snapshotTags(DASHBOARD_CACHE_TAGS);
      const raw = await deps.repo.getSalesAnalytics({
        window: resolved.window,
        granularity,
      });

      const byBucket = new Map<string, SalesBucketRaw>(raw.buckets.map((b) => [b.bucket, b]));
      const expectedKeys = generateWibBucketKeys(resolved.window, granularity);
      const timeSeries = expectedKeys.map((bucket) => {
        const existing = byBucket.get(bucket);
        return {
          bucket,
          grossRevenueIdr: existing?.grossRevenueIdr ?? 0,
          netProductRevenueIdr: existing?.netProductRevenueIdr ?? 0,
          ordersCount: existing?.ordersCount ?? 0,
          unitsSold: existing?.unitsSold ?? 0,
        };
      });

      const payload: DashboardSales = {
        period: {
          preset: resolved.preset,
          from: resolved.window.from.toISOString(),
          to: resolved.window.to.toISOString(),
          timezone: DASHBOARD_TIMEZONE,
        },
        granularity,
        totals: raw.totals,
        timeSeries,
        byStatus: [...raw.byStatus],
        byCheckoutMode: [...raw.byCheckoutMode],
        byDeliveryMethod: [...raw.byDeliveryMethod],
        vouchers: raw.vouchers,
      };

      await cache.setJson(
        cacheKey,
        payload,
        DASHBOARD_CACHE_TTL_SEC,
        DASHBOARD_CACHE_TAGS,
        tagSnapshot,
      );
      return payload;
    },

    async getTopProducts(actor, query): Promise<DashboardTopProducts> {
      assertAdminUser(actor);
      const now = getNow();
      const resolved = resolveDashboardWindow(query, now);
      const cacheKey = `dashboard:top-products:v1:${resolved.preset ?? 'custom'}:${resolved.window.from.toISOString()}:${resolved.window.to.toISOString()}:${query.limit}:${query.sortBy}:${query.productType ?? 'all'}`;

      if (query.refresh !== true) {
        const cached = await cache.getJson(cacheKey, DashboardTopProductsSchema);
        if (cached !== null) {
          return cached;
        }
      }

      const tagSnapshot = await cache.snapshotTags(DASHBOARD_CACHE_TAGS);
      const raw = await deps.repo.getTopProductsAndCategories({
        window: resolved.window,
        limit: query.limit,
        sortBy: query.sortBy,
        ...(query.productType !== undefined ? { productType: query.productType } : {}),
      });

      const payload: DashboardTopProducts = {
        period: {
          preset: resolved.preset,
          from: resolved.window.from.toISOString(),
          to: resolved.window.to.toISOString(),
          timezone: DASHBOARD_TIMEZONE,
        },
        sortBy: query.sortBy,
        products: [...raw.products],
        categories: [...raw.categories],
      };

      await cache.setJson(
        cacheKey,
        payload,
        DASHBOARD_CACHE_TTL_SEC,
        DASHBOARD_CACHE_TAGS,
        tagSnapshot,
      );
      return payload;
    },

    async getAlerts(actor, query): Promise<DashboardAlerts> {
      assertAdminUser(actor);
      const now = getNow();
      const raw = await deps.repo.getOperationalAlerts({
        limit: query.limit,
        lowStockThreshold: query.lowStockThreshold,
      });

      return {
        generatedAt: now.toISOString(),
        lowStockThreshold: query.lowStockThreshold,
        lowStockProducts: [...raw.lowStockProducts],
        awaitingQuoteOrders: raw.awaitingQuoteOrders.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        newInquiries: raw.newInquiries.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        recentOrders: raw.recentOrders.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
      };
    },
  };
}
