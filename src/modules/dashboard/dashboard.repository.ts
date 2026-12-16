import { and, asc, desc, eq, gte, inArray, isNull, lte, sql, type SQL } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { categories } from '@/db/schema/categories.ts';
import { orderItems, orders } from '@/db/schema/commerce.ts';
import { inquiries } from '@/db/schema/inquiries.ts';
import { products } from '@/db/schema/products.ts';
import { users } from '@/db/schema/users.ts';
import { voucherRedemptions } from '@/db/schema/vouchers.ts';
import { warranties } from '@/db/schema/warranties.ts';
import { activeRecordConditions } from '@/lib/shared/db-helpers.ts';
import {
  type DeliveryMethod,
  ORDER_STATUSES,
  type OrderStatus,
} from '@/modules/commerce/commerce.schema.ts';
import type { ProductType } from '@/modules/products/products.schema.ts';
import {
  type DashboardAlertsRaw,
  type DashboardGranularity,
  type DashboardRepository,
  RECOGNIZED_SALES_STATUSES,
  type SalesAnalyticsRaw,
  type SalesBucketRaw,
} from '@/types/dashboard.types.ts';

const RECOGNIZED_STATUS_LIST: string[] = [...RECOGNIZED_SALES_STATUSES];

function asOrderStatus(raw: string): OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(raw)
    ? (raw as OrderStatus)
    : 'pending_payment';
}

function asDeliveryMethod(raw: string): DeliveryMethod {
  return raw === 'pickup' ? 'pickup' : 'truck_delivery';
}

function asCheckoutMode(raw: string): 'instant' | 'quote' {
  return raw === 'quote' ? 'quote' : 'instant';
}

function asProductType(raw: string): ProductType {
  return raw === 'sparepart' ? 'sparepart' : 'equipment';
}

function buildWibBucketExpr(granularity: DashboardGranularity): SQL<string> {
  if (granularity === 'month') {
    return sql<string>`to_char(date_trunc('month', timezone('Asia/Jakarta', ${orders.createdAt})), 'YYYY-MM')`;
  }
  if (granularity === 'week') {
    return sql<string>`to_char(date_trunc('week', timezone('Asia/Jakarta', ${orders.createdAt})), 'YYYY-MM-DD')`;
  }
  return sql<string>`to_char(date_trunc('day', timezone('Asia/Jakarta', ${orders.createdAt})), 'YYYY-MM-DD')`;
}

export function createDashboardRepository(db: Database): DashboardRepository {
  return {
    async getPeriodMetrics(window) {
      const [salesRows, customerRows, inquiryRows] = await Promise.all([
        db
          .select({
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
            netProductRevenueIdr: sql<string>`coalesce(sum(greatest(0, ${orders.subtotalIdr} - ${orders.discountIdr})), 0)`,
            totalDiscountIdr: sql<string>`coalesce(sum(${orders.discountIdr}), 0)`,
            totalShippingIdr: sql<string>`coalesce(sum(${orders.shippingIdr}), 0)`,
            paidOrdersCount: sql<number>`count(*)::int`,
          })
          .from(orders)
          .where(
            and(
              gte(orders.createdAt, window.from),
              lte(orders.createdAt, window.to),
              inArray(orders.status, RECOGNIZED_STATUS_LIST),
            ),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(users)
          .where(
            and(
              eq(users.role, 'user'),
              isNull(users.deletedAt),
              gte(users.createdAt, window.from),
              lte(users.createdAt, window.to),
            ),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(inquiries)
          .where(and(gte(inquiries.createdAt, window.from), lte(inquiries.createdAt, window.to))),
      ]);

      const sales = salesRows[0];
      return {
        grossRevenueIdr: Number(sales?.grossRevenueIdr ?? 0),
        netProductRevenueIdr: Number(sales?.netProductRevenueIdr ?? 0),
        totalDiscountIdr: Number(sales?.totalDiscountIdr ?? 0),
        totalShippingIdr: Number(sales?.totalShippingIdr ?? 0),
        paidOrdersCount: Number(sales?.paidOrdersCount ?? 0),
        newCustomersCount: Number(customerRows[0]?.count ?? 0),
        newInquiriesCount: Number(inquiryRows[0]?.count ?? 0),
      };
    },

    async getActionQueueCounts({ lowStockThreshold, warrantyExpiringBefore, now }) {
      const [orderCounts, inquiryCounts, lowStockCounts, warrantyCounts] = await Promise.all([
        db
          .select({
            awaitingQuoteOrders: sql<number>`count(*) filter (where ${orders.status} = 'awaiting_quote')::int`,
            readyToFulfillOrders: sql<number>`count(*) filter (where ${orders.status} in ('paid', 'processing'))::int`,
            pendingPaymentOrders: sql<number>`count(*) filter (where ${orders.status} = 'pending_payment')::int`,
          })
          .from(orders)
          .where(
            inArray(orders.status, ['awaiting_quote', 'paid', 'processing', 'pending_payment']),
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(inquiries)
          .where(eq(inquiries.status, 'new')),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(products)
          .where(and(...activeRecordConditions(products), lte(products.stock, lowStockThreshold))),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(warranties)
          .where(
            and(
              eq(warranties.status, 'active'),
              gte(warranties.expiresAt, now),
              lte(warranties.expiresAt, warrantyExpiringBefore),
            ),
          ),
      ]);

      const ord = orderCounts[0];
      return {
        awaitingQuoteOrders: Number(ord?.awaitingQuoteOrders ?? 0),
        readyToFulfillOrders: Number(ord?.readyToFulfillOrders ?? 0),
        pendingPaymentOrders: Number(ord?.pendingPaymentOrders ?? 0),
        newInquiries: Number(inquiryCounts[0]?.count ?? 0),
        lowStockProducts: Number(lowStockCounts[0]?.count ?? 0),
        expiringWarranties: Number(warrantyCounts[0]?.count ?? 0),
      };
    },

    async getSalesAnalytics({ window, granularity }): Promise<SalesAnalyticsRaw> {
      const bucketExpr = buildWibBucketExpr(granularity);
      const recognizedWindowCond = and(
        gte(orders.createdAt, window.from),
        lte(orders.createdAt, window.to),
        inArray(orders.status, RECOGNIZED_STATUS_LIST),
      );
      const allWindowCond = and(
        gte(orders.createdAt, window.from),
        lte(orders.createdAt, window.to),
      );

      const [
        orderBuckets,
        unitBuckets,
        totalsRows,
        totalUnitsRows,
        statusRows,
        modeRows,
        deliveryRows,
        voucherRows,
      ] = await Promise.all([
        db
          .select({
            bucket: bucketExpr,
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
            netProductRevenueIdr: sql<string>`coalesce(sum(greatest(0, ${orders.subtotalIdr} - ${orders.discountIdr})), 0)`,
            ordersCount: sql<number>`count(*)::int`,
          })
          .from(orders)
          .where(recognizedWindowCond)
          .groupBy(bucketExpr)
          .orderBy(asc(bucketExpr)),
        db
          .select({
            bucket: bucketExpr,
            unitsSold: sql<string>`coalesce(sum(${orderItems.quantity}), 0)`,
          })
          .from(orderItems)
          .innerJoin(orders, eq(orderItems.orderId, orders.id))
          .where(recognizedWindowCond)
          .groupBy(bucketExpr),
        db
          .select({
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
            netProductRevenueIdr: sql<string>`coalesce(sum(greatest(0, ${orders.subtotalIdr} - ${orders.discountIdr})), 0)`,
            totalDiscountIdr: sql<string>`coalesce(sum(${orders.discountIdr}), 0)`,
            totalShippingIdr: sql<string>`coalesce(sum(${orders.shippingIdr}), 0)`,
            paidOrdersCount: sql<number>`count(*)::int`,
          })
          .from(orders)
          .where(recognizedWindowCond),
        db
          .select({
            unitsSold: sql<string>`coalesce(sum(${orderItems.quantity}), 0)`,
          })
          .from(orderItems)
          .innerJoin(orders, eq(orderItems.orderId, orders.id))
          .where(recognizedWindowCond),
        db
          .select({
            status: orders.status,
            ordersCount: sql<number>`count(*)::int`,
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
          })
          .from(orders)
          .where(allWindowCond)
          .groupBy(orders.status),
        db
          .select({
            checkoutMode: orders.checkoutMode,
            ordersCount: sql<number>`count(*)::int`,
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
          })
          .from(orders)
          .where(recognizedWindowCond)
          .groupBy(orders.checkoutMode),
        db
          .select({
            deliveryMethod: orders.deliveryMethod,
            ordersCount: sql<number>`count(*)::int`,
            grossRevenueIdr: sql<string>`coalesce(sum(${orders.totalIdr}), 0)`,
          })
          .from(orders)
          .where(recognizedWindowCond)
          .groupBy(orders.deliveryMethod),
        db
          .select({
            redemptionsCount: sql<number>`count(*)::int`,
            totalDiscountIdr: sql<string>`coalesce(sum(${voucherRedemptions.discountIdr}), 0)`,
            freeShippingCount: sql<number>`count(*) filter (where ${voucherRedemptions.freeShippingApplied} = true)::int`,
          })
          .from(voucherRedemptions)
          .innerJoin(orders, eq(voucherRedemptions.orderId, orders.id))
          .where(recognizedWindowCond),
      ]);

      const unitsByBucket = new Map<string, number>(
        unitBuckets.map((row) => [row.bucket, Number(row.unitsSold)]),
      );

      const buckets: SalesBucketRaw[] = orderBuckets.map((row) => ({
        bucket: row.bucket,
        grossRevenueIdr: Number(row.grossRevenueIdr),
        netProductRevenueIdr: Number(row.netProductRevenueIdr),
        ordersCount: Number(row.ordersCount),
        unitsSold: unitsByBucket.get(row.bucket) ?? 0,
      }));

      const total = totalsRows[0];
      const voucherSummary = voucherRows[0];

      return {
        buckets,
        byStatus: statusRows.map((row) => ({
          status: asOrderStatus(row.status),
          ordersCount: Number(row.ordersCount),
          grossRevenueIdr: Number(row.grossRevenueIdr),
        })),
        byCheckoutMode: modeRows.map((row) => ({
          checkoutMode: asCheckoutMode(row.checkoutMode),
          ordersCount: Number(row.ordersCount),
          grossRevenueIdr: Number(row.grossRevenueIdr),
        })),
        byDeliveryMethod: deliveryRows.map((row) => ({
          deliveryMethod: asDeliveryMethod(row.deliveryMethod),
          ordersCount: Number(row.ordersCount),
          grossRevenueIdr: Number(row.grossRevenueIdr),
        })),
        vouchers: {
          redemptionsCount: Number(voucherSummary?.redemptionsCount ?? 0),
          totalDiscountIdr: Number(voucherSummary?.totalDiscountIdr ?? 0),
          freeShippingCount: Number(voucherSummary?.freeShippingCount ?? 0),
        },
        totals: {
          grossRevenueIdr: Number(total?.grossRevenueIdr ?? 0),
          netProductRevenueIdr: Number(total?.netProductRevenueIdr ?? 0),
          totalDiscountIdr: Number(total?.totalDiscountIdr ?? 0),
          totalShippingIdr: Number(total?.totalShippingIdr ?? 0),
          paidOrdersCount: Number(total?.paidOrdersCount ?? 0),
          unitsSold: Number(totalUnitsRows[0]?.unitsSold ?? 0),
        },
      };
    },

    async getTopProductsAndCategories({ window, limit, sortBy, productType }) {
      const baseConditions: SQL[] = [
        gte(orders.createdAt, window.from),
        lte(orders.createdAt, window.to),
        inArray(orders.status, RECOGNIZED_STATUS_LIST),
      ];
      if (productType !== undefined) {
        baseConditions.push(eq(products.productType, productType));
      }

      const revenueSum = sql<string>`coalesce(sum(${orderItems.lineTotalIdr}), 0)`;
      const unitsSum = sql<string>`coalesce(sum(${orderItems.quantity}), 0)`;
      const ordersDistinct = sql<number>`count(distinct ${orders.id})::int`;

      const primaryOrder =
        sortBy === 'units'
          ? [
              desc(sql`coalesce(sum(${orderItems.quantity}), 0)`),
              desc(sql`coalesce(sum(${orderItems.lineTotalIdr}), 0)`),
            ]
          : [
              desc(sql`coalesce(sum(${orderItems.lineTotalIdr}), 0)`),
              desc(sql`coalesce(sum(${orderItems.quantity}), 0)`),
            ];

      const [productRows, categoryRows] = await Promise.all([
        db
          .select({
            productId: orderItems.productId,
            name: products.name,
            slug: products.slug,
            sku: products.sku,
            productType: products.productType,
            categoryName: categories.name,
            unitsSold: unitsSum,
            ordersCount: ordersDistinct,
            revenueIdr: revenueSum,
            currentStock: products.stock,
            primaryImageUrl: products.primaryImageUrl,
          })
          .from(orderItems)
          .innerJoin(orders, eq(orderItems.orderId, orders.id))
          .innerJoin(products, eq(orderItems.productId, products.id))
          .leftJoin(categories, eq(products.categoryId, categories.id))
          .where(and(...baseConditions))
          .groupBy(
            orderItems.productId,
            products.name,
            products.slug,
            products.sku,
            products.productType,
            categories.name,
            products.stock,
            products.primaryImageUrl,
          )
          .orderBy(...primaryOrder)
          .limit(limit),
        db
          .select({
            categoryId: categories.id,
            categoryName: categories.name,
            categorySlug: categories.slug,
            unitsSold: unitsSum,
            ordersCount: ordersDistinct,
            revenueIdr: revenueSum,
          })
          .from(orderItems)
          .innerJoin(orders, eq(orderItems.orderId, orders.id))
          .innerJoin(products, eq(orderItems.productId, products.id))
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .where(and(...baseConditions))
          .groupBy(categories.id, categories.name, categories.slug)
          .orderBy(...primaryOrder)
          .limit(limit),
      ]);

      return {
        products: productRows.map((row) => ({
          productId: row.productId,
          name: row.name,
          slug: row.slug,
          sku: row.sku,
          productType: asProductType(row.productType),
          categoryName: row.categoryName,
          unitsSold: Number(row.unitsSold),
          ordersCount: Number(row.ordersCount),
          revenueIdr: Number(row.revenueIdr),
          currentStock: Number(row.currentStock),
          primaryImageUrl: row.primaryImageUrl,
        })),
        categories: categoryRows.map((row) => ({
          categoryId: row.categoryId,
          categoryName: row.categoryName,
          categorySlug: row.categorySlug,
          unitsSold: Number(row.unitsSold),
          ordersCount: Number(row.ordersCount),
          revenueIdr: Number(row.revenueIdr),
        })),
      };
    },

    async getOperationalAlerts({ limit, lowStockThreshold }): Promise<DashboardAlertsRaw> {
      const [lowStockRows, quoteRows, inquiryRows, recentOrderRows] = await Promise.all([
        db
          .select({
            id: products.id,
            name: products.name,
            slug: products.slug,
            sku: products.sku,
            productType: products.productType,
            stock: products.stock,
            priceIdr: products.priceIdr,
            categoryName: categories.name,
          })
          .from(products)
          .innerJoin(categories, eq(products.categoryId, categories.id))
          .where(
            and(
              ...activeRecordConditions(products),
              ...activeRecordConditions(categories),
              lte(products.stock, lowStockThreshold),
            ),
          )
          .orderBy(asc(products.stock), asc(products.name))
          .limit(limit),
        db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            deliveryMethod: orders.deliveryMethod,
            subtotalIdr: orders.subtotalIdr,
            totalWeightKg: orders.totalWeightKg,
            shippingRecipient: orders.shippingRecipient,
            shippingPhone: orders.shippingPhone,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .where(eq(orders.status, 'awaiting_quote'))
          .orderBy(asc(orders.createdAt), asc(orders.id))
          .limit(limit),
        db
          .select({
            id: inquiries.id,
            name: inquiries.name,
            email: inquiries.email,
            phone: inquiries.phone,
            productId: inquiries.productId,
            productName: products.name,
            message: inquiries.message,
            createdAt: inquiries.createdAt,
          })
          .from(inquiries)
          .leftJoin(products, eq(inquiries.productId, products.id))
          .where(eq(inquiries.status, 'new'))
          .orderBy(desc(inquiries.createdAt), desc(inquiries.id))
          .limit(limit),
        db
          .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            status: orders.status,
            checkoutMode: orders.checkoutMode,
            deliveryMethod: orders.deliveryMethod,
            totalIdr: orders.totalIdr,
            shippingRecipient: orders.shippingRecipient,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .orderBy(desc(orders.createdAt), desc(orders.id))
          .limit(limit),
      ]);

      return {
        lowStockProducts: lowStockRows.map((row) => ({
          ...row,
          productType: asProductType(row.productType),
        })),
        awaitingQuoteOrders: quoteRows.map((row) => ({
          ...row,
          deliveryMethod: asDeliveryMethod(row.deliveryMethod),
        })),
        newInquiries: inquiryRows,
        recentOrders: recentOrderRows.map((row) => ({
          ...row,
          status: asOrderStatus(row.status),
          checkoutMode: asCheckoutMode(row.checkoutMode),
          deliveryMethod: asDeliveryMethod(row.deliveryMethod),
        })),
      };
    },
  };
}
