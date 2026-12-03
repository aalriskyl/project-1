import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import {
  DashboardAlertsEnvelopeSchema,
  DashboardAlertsQuerySchema,
  DashboardOverviewEnvelopeSchema,
  DashboardOverviewQuerySchema,
  DashboardSalesEnvelopeSchema,
  DashboardSalesQuerySchema,
  DashboardTopProductsEnvelopeSchema,
  DashboardTopProductsQuerySchema,
} from '@/modules/dashboard/dashboard.schema.ts';
import type { DashboardService } from '@/modules/dashboard/dashboard.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('dashboard');

const overviewRoute = createRoute({
  method: 'get',
  path: '/overview',
  tags: ['Admin - Dashboard'],
  summary: 'Admin: Dashboard Overview KPIs & Action Queue',
  description:
    'Returns period-over-period KPI metrics (`grossRevenueIdr`, `netProductRevenueIdr`, `totalDiscountIdr`, `totalShippingIdr`, `paidOrdersCount`, `averageOrderValueIdr`, `newCustomersCount`, `newInquiriesCount`) with `%` deltas plus live operational action-queue counts. Supports `preset` (`7d|30d|90d|12m`, default `30d`) or custom WIB `from`/`to` (max 366 days). Cached 60s in Redis (bypass via `?refresh=true`).',
  security: [{ BearerAuth: [] }],
  request: {
    query: DashboardOverviewQuerySchema,
  },
  responses: {
    200: {
      description: 'Dashboard overview KPIs and action queue',
      content: { 'application/json': { schema: DashboardOverviewEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid date range or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const salesRoute = createRoute({
  method: 'get',
  path: '/sales',
  tags: ['Admin - Dashboard'],
  summary: 'Admin: Dashboard Sales Time-Series & Breakdowns',
  description:
    'Returns zero-filled WIB (`Asia/Jakarta`) sales time-series (`day`, `week`, or `month` granularity), recognized sales totals, order status distribution, checkout mode breakdown (`instant` vs `quote`), delivery method breakdown (`pickup` vs `truck_delivery`), and voucher usage summary. Cached 60s in Redis (bypass via `?refresh=true`).',
  security: [{ BearerAuth: [] }],
  request: {
    query: DashboardSalesQuerySchema,
  },
  responses: {
    200: {
      description: 'Sales time-series and breakdowns',
      content: { 'application/json': { schema: DashboardSalesEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid date range or granularity',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const topProductsRoute = createRoute({
  method: 'get',
  path: '/top-products',
  tags: ['Admin - Dashboard'],
  summary: 'Admin: Dashboard Top Products & Categories',
  description:
    'Returns top-performing products and categories for recognized sales (`paid`, `processing`, `shipped`, `completed`), ranked by `revenue` or `units`, optionally filtered by `productType` (`equipment` or `sparepart`). Cached 60s in Redis (bypass via `?refresh=true`).',
  security: [{ BearerAuth: [] }],
  request: {
    query: DashboardTopProductsQuerySchema,
  },
  responses: {
    200: {
      description: 'Top products and categories',
      content: { 'application/json': { schema: DashboardTopProductsEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid filter parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const alertsRoute = createRoute({
  method: 'get',
  path: '/alerts',
  tags: ['Admin - Dashboard'],
  summary: 'Admin: Dashboard Operational Alerts & Recent Orders (Live)',
  description:
    'Always-live (uncached) operational feed returning low-stock products (`stock <= lowStockThreshold`), oldest awaiting-quote RFQ orders, newest uncontacted inquiries, and recent orders.',
  security: [{ BearerAuth: [] }],
  request: {
    query: DashboardAlertsQuerySchema,
  },
  responses: {
    200: {
      description: 'Operational alerts and recent orders',
      content: { 'application/json': { schema: DashboardAlertsEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAdminDashboardRoutes(
  dashboardService: DashboardService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(overviewRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const data = await dashboardService.getOverview(actor, query);
      return c.json(ok(data, 'Dashboard overview retrieved successfully'), 200);
    })
    .openapi(salesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const data = await dashboardService.getSales(actor, query);
      return c.json(ok(data, 'Dashboard sales analytics retrieved successfully'), 200);
    })
    .openapi(topProductsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const data = await dashboardService.getTopProducts(actor, query);
      return c.json(ok(data, 'Dashboard top products retrieved successfully'), 200);
    })
    .openapi(alertsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const data = await dashboardService.getAlerts(actor, query);
      return c.json(ok(data, 'Dashboard operational alerts retrieved successfully'), 200);
    });
}
