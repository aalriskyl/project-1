import type { DeliveryMethod, OrderStatus } from '@/modules/commerce/commerce.schema.ts';
import type { ProductType } from '@/modules/products/products.schema.ts';

export const RECOGNIZED_SALES_STATUSES = ['paid', 'processing', 'shipped', 'completed'] as const;
export type RecognizedSalesStatus = (typeof RECOGNIZED_SALES_STATUSES)[number];

export type DashboardGranularity = 'day' | 'week' | 'month';
export type DashboardTopProductsSort = 'revenue' | 'units';

export interface DashboardDateWindow {
  readonly from: Date;
  readonly to: Date;
}

export interface PeriodMetricsRaw {
  readonly grossRevenueIdr: number;
  readonly netProductRevenueIdr: number;
  readonly totalDiscountIdr: number;
  readonly totalShippingIdr: number;
  readonly paidOrdersCount: number;
  readonly newCustomersCount: number;
  readonly newInquiriesCount: number;
}

export interface ActionQueueCountsRaw {
  readonly awaitingQuoteOrders: number;
  readonly readyToFulfillOrders: number;
  readonly pendingPaymentOrders: number;
  readonly newInquiries: number;
  readonly lowStockProducts: number;
  readonly expiringWarranties: number;
}

export interface SalesBucketRaw {
  readonly bucket: string;
  readonly grossRevenueIdr: number;
  readonly netProductRevenueIdr: number;
  readonly ordersCount: number;
  readonly unitsSold: number;
}

export interface StatusBreakdownRaw {
  readonly status: OrderStatus;
  readonly ordersCount: number;
  readonly grossRevenueIdr: number;
}

export interface CheckoutModeBreakdownRaw {
  readonly checkoutMode: 'instant' | 'quote';
  readonly ordersCount: number;
  readonly grossRevenueIdr: number;
}

export interface DeliveryMethodBreakdownRaw {
  readonly deliveryMethod: DeliveryMethod;
  readonly ordersCount: number;
  readonly grossRevenueIdr: number;
}

export interface VoucherUsageSummaryRaw {
  readonly redemptionsCount: number;
  readonly totalDiscountIdr: number;
  readonly freeShippingCount: number;
}

export interface SalesAnalyticsRaw {
  readonly buckets: readonly SalesBucketRaw[];
  readonly byStatus: readonly StatusBreakdownRaw[];
  readonly byCheckoutMode: readonly CheckoutModeBreakdownRaw[];
  readonly byDeliveryMethod: readonly DeliveryMethodBreakdownRaw[];
  readonly vouchers: VoucherUsageSummaryRaw;
  readonly totals: {
    readonly grossRevenueIdr: number;
    readonly netProductRevenueIdr: number;
    readonly totalDiscountIdr: number;
    readonly totalShippingIdr: number;
    readonly paidOrdersCount: number;
    readonly unitsSold: number;
  };
}

export interface TopProductRaw {
  readonly productId: string;
  readonly name: string;
  readonly slug: string | null;
  readonly sku: string | null;
  readonly productType: ProductType;
  readonly categoryName: string | null;
  readonly unitsSold: number;
  readonly ordersCount: number;
  readonly revenueIdr: number;
  readonly currentStock: number;
  readonly primaryImageUrl: string | null;
}

export interface TopCategoryRaw {
  readonly categoryId: string;
  readonly categoryName: string;
  readonly categorySlug: string;
  readonly unitsSold: number;
  readonly ordersCount: number;
  readonly revenueIdr: number;
}

export interface LowStockProductAlertRow {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly sku: string | null;
  readonly productType: ProductType;
  readonly stock: number;
  readonly priceIdr: number;
  readonly categoryName: string;
}

export interface AwaitingQuoteOrderAlertRow {
  readonly id: string;
  readonly orderNumber: string;
  readonly deliveryMethod: DeliveryMethod;
  readonly subtotalIdr: number;
  readonly totalWeightKg: string;
  readonly shippingRecipient: string;
  readonly shippingPhone: string;
  readonly createdAt: Date;
}

export interface NewInquiryAlertRow {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string | null;
  readonly productId: string | null;
  readonly productName: string | null;
  readonly message: string;
  readonly createdAt: Date;
}

export interface RecentOrderAlertRow {
  readonly id: string;
  readonly orderNumber: string;
  readonly status: OrderStatus;
  readonly checkoutMode: 'instant' | 'quote';
  readonly deliveryMethod: DeliveryMethod;
  readonly totalIdr: number;
  readonly shippingRecipient: string;
  readonly createdAt: Date;
}

export interface DashboardAlertsRaw {
  readonly lowStockProducts: readonly LowStockProductAlertRow[];
  readonly awaitingQuoteOrders: readonly AwaitingQuoteOrderAlertRow[];
  readonly newInquiries: readonly NewInquiryAlertRow[];
  readonly recentOrders: readonly RecentOrderAlertRow[];
}

export interface DashboardRepository {
  getPeriodMetrics(window: DashboardDateWindow): Promise<PeriodMetricsRaw>;
  getActionQueueCounts(params: {
    readonly lowStockThreshold: number;
    readonly warrantyExpiringBefore: Date;
    readonly now: Date;
  }): Promise<ActionQueueCountsRaw>;
  getSalesAnalytics(params: {
    readonly window: DashboardDateWindow;
    readonly granularity: DashboardGranularity;
  }): Promise<SalesAnalyticsRaw>;
  getTopProductsAndCategories(params: {
    readonly window: DashboardDateWindow;
    readonly limit: number;
    readonly sortBy: DashboardTopProductsSort;
    readonly productType?: ProductType;
  }): Promise<{
    readonly products: readonly TopProductRaw[];
    readonly categories: readonly TopCategoryRaw[];
  }>;
  getOperationalAlerts(params: {
    readonly limit: number;
    readonly lowStockThreshold: number;
  }): Promise<DashboardAlertsRaw>;
}
