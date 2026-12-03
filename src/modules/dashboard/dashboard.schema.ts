import { z } from '@hono/zod-openapi';
import { QueryBooleanSchema } from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { DELIVERY_METHODS, ORDER_STATUSES } from '@/modules/commerce/commerce.schema.ts';
import { ProductTypeSchema } from '@/modules/products/products.schema.ts';

export const DASHBOARD_TIMEZONE = 'Asia/Jakarta' as const;
export const DASHBOARD_PRESETS = ['7d', '30d', '90d', '12m'] as const;
export type DashboardPreset = (typeof DASHBOARD_PRESETS)[number];

export const DASHBOARD_GRANULARITIES = ['day', 'week', 'month'] as const;
export const DASHBOARD_TOP_PRODUCTS_SORTS = ['revenue', 'units'] as const;

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const IsoDatetimeValidator = z.iso.datetime({ offset: true });

function parseWibDateBound(raw: string, bound: 'start' | 'end'): Date | null {
  if (ISO_DATE_ONLY_RE.test(raw)) {
    const iso = bound === 'start' ? `${raw}T00:00:00.000+07:00` : `${raw}T23:59:59.999+07:00`;
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }
    // Verify calendar date did not roll over (e.g. 2026-02-30 -> 2026-03-02).
    const shifted = new Date(parsed.getTime() + 7 * 60 * 60 * 1_000);
    if (!shifted.toISOString().startsWith(raw)) {
      return null;
    }
    return parsed;
  }
  if (!IsoDatetimeValidator.safeParse(raw).success) {
    return null;
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function createDashboardDateQuerySchema(name: 'from' | 'to', bound: 'start' | 'end') {
  return z
    .string()
    .trim()
    .superRefine((raw, ctx) => {
      if (parseWibDateBound(raw, bound) === null) {
        ctx.addIssue({
          code: 'custom',
          message: `${name} must be a valid ISO 8601 date (YYYY-MM-DD in WIB) or datetime with timezone`,
        });
      }
    })
    .transform((raw): Date => parseWibDateBound(raw, bound) ?? new Date(0))
    .optional()
    .openapi({
      param: { name, in: 'query' },
      description:
        bound === 'start'
          ? 'Custom start date (YYYY-MM-DD in Asia/Jakarta or ISO datetime with offset; max range 366 days)'
          : 'Custom end date (YYYY-MM-DD in Asia/Jakarta or ISO datetime with offset; max range 366 days)',
      example: bound === 'start' ? '2026-11-01' : '2026-12-03',
    });
}

const BaseDashboardPeriodQuerySchema = z.object({
  preset: z
    .enum(DASHBOARD_PRESETS)
    .optional()
    .openapi({
      param: { name: 'preset', in: 'query' },
      description:
        'Date preset (`7d`, `30d`, `90d`, `12m`). Defaults to `30d` when `from`/`to` are omitted.',
      example: '30d',
    }),
  from: createDashboardDateQuerySchema('from', 'start'),
  to: createDashboardDateQuerySchema('to', 'end'),
  refresh: QueryBooleanSchema.optional().openapi({
    param: { name: 'refresh', in: 'query' },
    description: 'Set to `true` to bypass the 60s Redis cache and query live data.',
    example: 'false',
  }),
});

export const DashboardOverviewQuerySchema = BaseDashboardPeriodQuerySchema.extend({
  lowStockThreshold: z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000)
    .default(5)
    .openapi({
      param: { name: 'lowStockThreshold', in: 'query' },
      description: 'Stock count threshold for low-stock product alert count (default 5)',
      example: 5,
    }),
});

export type DashboardOverviewQuery = z.infer<typeof DashboardOverviewQuerySchema>;

export const DashboardSalesQuerySchema = BaseDashboardPeriodQuerySchema.extend({
  granularity: z
    .enum(DASHBOARD_GRANULARITIES)
    .optional()
    .openapi({
      param: { name: 'granularity', in: 'query' },
      description:
        'Time-series bucket granularity (`day`, `week`, `month`). Defaults to `day` for ranges <= 90 days and `month` for longer ranges.',
      example: 'day',
    }),
});

export type DashboardSalesQuery = z.infer<typeof DashboardSalesQuerySchema>;

export const DashboardTopProductsQuerySchema = BaseDashboardPeriodQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: 'Maximum number of top products and categories to return (1..50, default 10)',
      example: 10,
    }),
  sortBy: z
    .enum(DASHBOARD_TOP_PRODUCTS_SORTS)
    .default('revenue')
    .openapi({
      param: { name: 'sortBy', in: 'query' },
      description: 'Rank products and categories by `revenue` (IDR) or `units` sold',
      example: 'revenue',
    }),
  productType: ProductTypeSchema.optional().openapi({
    param: { name: 'productType', in: 'query' },
    description: 'Optional product type filter (`equipment` or `sparepart`)',
  }),
});

export type DashboardTopProductsQuery = z.infer<typeof DashboardTopProductsQuerySchema>;

export const DashboardAlertsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: 'Max rows per operational alert list (1..50, default 10)',
      example: 10,
    }),
  lowStockThreshold: z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000)
    .default(5)
    .openapi({
      param: { name: 'lowStockThreshold', in: 'query' },
      description: 'Products with stock <= threshold appear in lowStockProducts (default 5)',
      example: 5,
    }),
});

export type DashboardAlertsQuery = z.infer<typeof DashboardAlertsQuerySchema>;

export const DashboardPeriodSchema = z
  .object({
    preset: z.enum(DASHBOARD_PRESETS).nullable(),
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    timezone: z.literal(DASHBOARD_TIMEZONE),
  })
  .openapi('DashboardPeriod');

export const DashboardOverviewPeriodSchema = DashboardPeriodSchema.extend({
  previousFrom: z.iso.datetime(),
  previousTo: z.iso.datetime(),
}).openapi('DashboardOverviewPeriod');

export const KpiMetricSchema = z
  .object({
    current: z.number().int().nonnegative(),
    previous: z.number().int().nonnegative(),
    deltaPct: z.number().nullable().openapi({
      description:
        'Percentage change vs previous period rounded to 2 decimals; `null` when previous is 0 and current > 0.',
      example: 14.25,
    }),
  })
  .openapi('DashboardKpiMetric');

export type KpiMetric = z.infer<typeof KpiMetricSchema>;

export const DashboardOverviewSchema = z
  .object({
    period: DashboardOverviewPeriodSchema,
    kpis: z.object({
      grossRevenueIdr: KpiMetricSchema,
      netProductRevenueIdr: KpiMetricSchema,
      totalDiscountIdr: KpiMetricSchema,
      totalShippingIdr: KpiMetricSchema,
      paidOrdersCount: KpiMetricSchema,
      averageOrderValueIdr: KpiMetricSchema,
      newCustomersCount: KpiMetricSchema,
      newInquiriesCount: KpiMetricSchema,
    }),
    actionQueue: z.object({
      awaitingQuoteOrders: z.number().int().nonnegative(),
      readyToFulfillOrders: z.number().int().nonnegative(),
      pendingPaymentOrders: z.number().int().nonnegative(),
      newInquiries: z.number().int().nonnegative(),
      lowStockProducts: z.number().int().nonnegative(),
      expiringWarranties: z.number().int().nonnegative(),
    }),
  })
  .openapi('DashboardOverview');

export type DashboardOverview = z.infer<typeof DashboardOverviewSchema>;

export const DashboardOverviewEnvelopeSchema = createSuccessEnvelopeSchema(
  DashboardOverviewSchema,
  'DashboardOverviewEnvelope',
);

export const SalesBucketSchema = z
  .object({
    bucket: z.string().openapi({ example: '2026-12-03' }),
    grossRevenueIdr: z.number().int().nonnegative(),
    netProductRevenueIdr: z.number().int().nonnegative(),
    ordersCount: z.number().int().nonnegative(),
    unitsSold: z.number().int().nonnegative(),
  })
  .openapi('DashboardSalesBucket');

export const DashboardSalesSchema = z
  .object({
    period: DashboardPeriodSchema,
    granularity: z.enum(DASHBOARD_GRANULARITIES),
    totals: z.object({
      grossRevenueIdr: z.number().int().nonnegative(),
      netProductRevenueIdr: z.number().int().nonnegative(),
      totalDiscountIdr: z.number().int().nonnegative(),
      totalShippingIdr: z.number().int().nonnegative(),
      paidOrdersCount: z.number().int().nonnegative(),
      unitsSold: z.number().int().nonnegative(),
    }),
    timeSeries: z.array(SalesBucketSchema),
    byStatus: z.array(
      z.object({
        status: z.enum(ORDER_STATUSES),
        ordersCount: z.number().int().nonnegative(),
        grossRevenueIdr: z.number().int().nonnegative(),
      }),
    ),
    byCheckoutMode: z.array(
      z.object({
        checkoutMode: z.enum(['instant', 'quote']),
        ordersCount: z.number().int().nonnegative(),
        grossRevenueIdr: z.number().int().nonnegative(),
      }),
    ),
    byDeliveryMethod: z.array(
      z.object({
        deliveryMethod: z.enum(DELIVERY_METHODS),
        ordersCount: z.number().int().nonnegative(),
        grossRevenueIdr: z.number().int().nonnegative(),
      }),
    ),
    vouchers: z.object({
      redemptionsCount: z.number().int().nonnegative(),
      totalDiscountIdr: z.number().int().nonnegative(),
      freeShippingCount: z.number().int().nonnegative(),
    }),
  })
  .openapi('DashboardSales');

export type DashboardSales = z.infer<typeof DashboardSalesSchema>;

export const DashboardSalesEnvelopeSchema = createSuccessEnvelopeSchema(
  DashboardSalesSchema,
  'DashboardSalesEnvelope',
);

export const TopProductItemSchema = z
  .object({
    productId: z.uuid(),
    name: z.string(),
    slug: z.string().nullable(),
    sku: z.string().nullable(),
    productType: ProductTypeSchema,
    categoryName: z.string().nullable(),
    unitsSold: z.number().int().nonnegative(),
    ordersCount: z.number().int().nonnegative(),
    revenueIdr: z.number().int().nonnegative(),
    currentStock: z.number().int().nonnegative(),
    primaryImageUrl: z.string().nullable(),
  })
  .openapi('DashboardTopProductItem');

export const TopCategoryItemSchema = z
  .object({
    categoryId: z.uuid(),
    categoryName: z.string(),
    categorySlug: z.string(),
    unitsSold: z.number().int().nonnegative(),
    ordersCount: z.number().int().nonnegative(),
    revenueIdr: z.number().int().nonnegative(),
  })
  .openapi('DashboardTopCategoryItem');

export const DashboardTopProductsSchema = z
  .object({
    period: DashboardPeriodSchema,
    sortBy: z.enum(DASHBOARD_TOP_PRODUCTS_SORTS),
    products: z.array(TopProductItemSchema),
    categories: z.array(TopCategoryItemSchema),
  })
  .openapi('DashboardTopProducts');

export type DashboardTopProducts = z.infer<typeof DashboardTopProductsSchema>;

export const DashboardTopProductsEnvelopeSchema = createSuccessEnvelopeSchema(
  DashboardTopProductsSchema,
  'DashboardTopProductsEnvelope',
);

export const DashboardAlertsSchema = z
  .object({
    generatedAt: z.iso.datetime(),
    lowStockThreshold: z.number().int().nonnegative(),
    lowStockProducts: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        slug: z.string(),
        sku: z.string().nullable(),
        productType: ProductTypeSchema,
        stock: z.number().int().nonnegative(),
        priceIdr: z.number().int().nonnegative(),
        categoryName: z.string(),
      }),
    ),
    awaitingQuoteOrders: z.array(
      z.object({
        id: z.uuid(),
        orderNumber: z.string(),
        deliveryMethod: z.enum(DELIVERY_METHODS),
        subtotalIdr: z.number().int().nonnegative(),
        totalWeightKg: z.string(),
        shippingRecipient: z.string(),
        shippingPhone: z.string(),
        createdAt: z.iso.datetime(),
      }),
    ),
    newInquiries: z.array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        email: z.string(),
        phone: z.string().nullable(),
        productId: z.uuid().nullable(),
        productName: z.string().nullable(),
        message: z.string(),
        createdAt: z.iso.datetime(),
      }),
    ),
    recentOrders: z.array(
      z.object({
        id: z.uuid(),
        orderNumber: z.string(),
        status: z.enum(ORDER_STATUSES),
        checkoutMode: z.enum(['instant', 'quote']),
        deliveryMethod: z.enum(DELIVERY_METHODS),
        totalIdr: z.number().int().nonnegative(),
        shippingRecipient: z.string(),
        createdAt: z.iso.datetime(),
      }),
    ),
  })
  .openapi('DashboardAlerts');

export type DashboardAlerts = z.infer<typeof DashboardAlertsSchema>;

export const DashboardAlertsEnvelopeSchema = createSuccessEnvelopeSchema(
  DashboardAlertsSchema,
  'DashboardAlertsEnvelope',
);
