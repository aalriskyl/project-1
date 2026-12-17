import { z } from '@hono/zod-openapi';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
  PublicPaginationQuerySchema,
  QueryBooleanSchema,
} from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { NormalizedPhoneSchema } from '@/lib/shared/phone.ts';
import { SearchQueryParamSchema } from '@/lib/api/search.ts';

export const DELIVERY_METHODS = ['pickup', 'truck_delivery'] as const;
export type DeliveryMethod = (typeof DELIVERY_METHODS)[number];

export const ORDER_STATUSES = [
  'awaiting_quote',
  'pending_payment',
  'paid',
  'processing',
  'shipped',
  'completed',
  'cancelled',
  'expired',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_TABS = ['all', 'ongoing', 'completed', 'cancelled'] as const;
export type OrderTab = (typeof ORDER_TABS)[number];

/** Maps Daftar Transaksi UI tabs (Semua, Sedang Berlangsung, Selesai, Dibatalkan) to order statuses. */
export const ORDER_TAB_STATUSES: Readonly<Record<OrderTab, readonly OrderStatus[] | undefined>> = {
  all: undefined,
  ongoing: ['awaiting_quote', 'pending_payment', 'paid', 'processing', 'shipped'],
  completed: ['completed'],
  cancelled: ['cancelled', 'expired'],
};

const CartLineSchema = z
  .object({
    productId: z.uuid(),
    slug: z.string(),
    name: z.string(),
    sku: z.string().nullable(),
    priceIdr: z.number().int(),
    quantity: z.number().int().positive(),
    stock: z.number().int().nonnegative(),
    requiresQuote: z.boolean(),
    weightKg: z.string().nullable(),
  })
  .openapi('CartLine');

export const CartLineEnvelopeSchema = createSuccessEnvelopeSchema(
  CartLineSchema,
  'CartLineEnvelope',
);

export const CartViewSchema = z
  .object({
    lines: z.array(CartLineSchema),
    subtotalIdr: z.number().int(),
    totalWeightKg: z.number(),
  })
  .openapi('CartView');

export const CartViewEnvelopeSchema = createSuccessEnvelopeSchema(
  CartViewSchema,
  'CartViewEnvelope',
);

export const AddCartItemBodySchema = z
  .strictObject({
    productId: z.uuid(),
    quantity: z.number().int().positive().max(10_000),
  })
  .openapi('AddCartItemBody');

export const UpdateCartItemBodySchema = z
  .strictObject({
    quantity: z.number().int().positive().max(10_000),
  })
  .openapi('UpdateCartItemBody');

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const IsoDatetimeValidator = z.iso.datetime({ offset: true });

const PickupScheduledAtSchema = z
  .string()
  .trim()
  .superRefine((raw, ctx) => {
    if (ISO_DATE_ONLY_RE.test(raw)) {
      const parsed = new Date(`${raw}T09:00:00+07:00`);
      if (Number.isNaN(parsed.getTime())) {
        ctx.addIssue({ code: 'custom', message: 'Invalid pickupScheduledAt date' });
      }
      return;
    }
    if (!IsoDatetimeValidator.safeParse(raw).success) {
      ctx.addIssue({
        code: 'custom',
        message: 'pickupScheduledAt must be an ISO 8601 datetime or YYYY-MM-DD date',
      });
    }
  })
  .transform((raw) =>
    ISO_DATE_ONLY_RE.test(raw) ? new Date(`${raw}T09:00:00+07:00`) : new Date(raw),
  )
  .openapi({
    type: 'string',
    format: 'date-time',
    example: '2026-12-05T10:00:00+07:00',
    description:
      'Optional preferred warehouse pickup date/time when deliveryMethod is "pickup" (accepts ISO datetime or YYYY-MM-DD).',
  });

export const CheckoutBodySchema = z
  .strictObject({
    deliveryMethod: z.enum(DELIVERY_METHODS).default('truck_delivery').openapi({
      example: 'truck_delivery',
      description:
        'Delivery method: "pickup" (Ambil di Tempat / self-pickup at Tsuzumi warehouse, Rp 0 shipping) or "truck_delivery" (Tsuzumi internal truck fleet). Defaults to "truck_delivery".',
    }),
    addressId: z.uuid().optional().openapi({
      description:
        'Optional saved address UUID from GET /v1/users/me/addresses. Automatically fills provinceCode, regencyCode, shippingRecipient, shippingPhone, and shippingAddress (or contact name/phone for pickup).',
    }),
    provinceCode: z.string().trim().min(1).max(10).optional(),
    regencyCode: z.string().trim().min(1).max(16).optional(),
    shippingRecipient: z.string().trim().min(2).max(120).optional(),
    shippingPhone: NormalizedPhoneSchema.optional(),
    shippingAddress: z.string().trim().min(5).max(500).optional(),
    pickupScheduledAt: PickupScheduledAtSchema.optional(),
    pickupNotes: z.string().trim().max(500).optional().openapi({
      example: 'Ambil dengan mobil pickup L300, hubungi Pak Budi saat tiba',
    }),
    taxNpwp: z.string().trim().max(32).optional(),
    customerNotes: z.string().trim().max(2000).optional(),
    customerEmail: z.email().optional(),
    customerName: z.string().trim().max(120).optional(),
    voucherCode: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .transform((value) => value.toUpperCase())
      .optional()
      .openapi({ example: 'ONGKIRFREE2026' }),
  })
  .superRefine((body, ctx) => {
    if (body.addressId !== undefined) return;
    if (body.deliveryMethod === 'pickup') {
      const requiredPickup = [
        ['shippingRecipient', body.shippingRecipient],
        ['shippingPhone', body.shippingPhone],
      ] as const;
      for (const [field, value] of requiredPickup) {
        if (value === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `${field} is required for pickup when addressId is not provided`,
          });
        }
      }
      return;
    }
    const required = [
      ['provinceCode', body.provinceCode],
      ['shippingRecipient', body.shippingRecipient],
      ['shippingPhone', body.shippingPhone],
      ['shippingAddress', body.shippingAddress],
    ] as const;
    for (const [field, value] of required) {
      if (value === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} is required when addressId is not provided`,
        });
      }
    }
  })
  .openapi('CheckoutBody');

export const IdempotencyKeyHeaderSchema = z
  .object({
    'Idempotency-Key': z.string().trim().min(8).max(128),
  })
  .openapi('CommerceIdempotencyHeaders');

export const OrderItemSchema = z
  .object({
    id: z.uuid(),
    productId: z.uuid(),
    productNameSnapshot: z.string(),
    skuSnapshot: z.string().nullable(),
    unitPriceIdr: z.number().int(),
    weightKgSnapshot: z.string(),
    quantity: z.number().int().positive(),
    lineTotalIdr: z.number().int(),
  })
  .openapi('OrderItem');

export const OrderPaymentSummarySchema = z
  .object({
    id: z.uuid(),
    provider: z.string(),
    externalInvoiceId: z.string(),
    checkoutUrl: z.string(),
    amountIdr: z.number().int(),
    status: z.enum(['pending', 'paid', 'expired', 'failed']),
    paidAt: z.iso.datetime().nullable(),
    expiresAt: z.iso.datetime(),
  })
  .openapi('OrderPaymentSummary');

export const OrderSchema = z
  .object({
    id: z.uuid(),
    orderNumber: z.string(),
    userId: z.uuid(),
    checkoutMode: z.enum(['instant', 'quote']),
    deliveryMethod: z.enum(DELIVERY_METHODS).openapi({ example: 'truck_delivery' }),
    status: z.enum(ORDER_STATUSES),
    subtotalIdr: z.number().int(),
    shippingIdr: z.number().int(),
    discountIdr: z.number().int(),
    totalIdr: z.number().int(),
    totalWeightKg: z.string(),
    shippingZoneId: z.uuid().nullable(),
    shippingRecipient: z.string(),
    shippingPhone: z.string(),
    shippingAddress: z.string(),
    shippingCourier: z.string().nullable().openapi({ example: 'Armada Tsuzumi (B 1234 XYZ)' }),
    trackingNumber: z.string().nullable().openapi({ example: 'DO-20261203-001' }),
    pickupScheduledAt: z.iso.datetime().nullable().openapi({ example: null }),
    pickupNotes: z.string().nullable().openapi({ example: null }),
    shippedAt: z.iso.datetime().nullable(),
    completedAt: z.iso.datetime().nullable(),
    taxNpwp: z.string().nullable(),
    customerNotes: z.string().nullable(),
    adminQuoteNotes: z.string().nullable(),
    stockReserved: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    items: z.array(OrderItemSchema),
    payment: OrderPaymentSummarySchema.nullable(),
  })
  .openapi('Order');

export type PublicOrder = z.infer<typeof OrderSchema>;

export const OrderEnvelopeSchema = createSuccessEnvelopeSchema(OrderSchema, 'OrderEnvelope');

export const ListOrdersQuerySchema = PublicPaginationQuerySchema.extend({
  tab: z
    .enum(ORDER_TABS)
    .default('all')
    .openapi({
      param: { name: 'tab', in: 'query' },
      description:
        'Daftar Transaksi tab filter: all (Semua), ongoing (Sedang Berlangsung), completed (Selesai), cancelled (Dibatalkan)',
      example: 'all',
    }),
  status: z
    .enum(ORDER_STATUSES)
    .optional()
    .openapi({
      param: { name: 'status', in: 'query' },
      description: 'Optional exact order status filter (overrides tab when provided)',
    }),
});

export type ListOrdersQuery = z.infer<typeof ListOrdersQuerySchema>;

export const OrderCursorPageSchema = createCursorPageSchema(OrderSchema, 'OrderCursorPage');

export const CheckoutResultSchema = z
  .object({
    order: OrderSchema,
    payment: OrderPaymentSummarySchema.nullable(),
    retryable: z.boolean(),
  })
  .openapi('CheckoutResult');

export type CheckoutResultDto = z.infer<typeof CheckoutResultSchema>;

export const CheckoutResultEnvelopeSchema = createSuccessEnvelopeSchema(
  CheckoutResultSchema,
  'CheckoutResultEnvelope',
);

export const ShippingZoneSchema = z
  .object({
    id: z.uuid(),
    name: z.string().openapi({ example: 'DKI Jakarta (Armada Tsuzumi)' }),
    provinceCode: z.string().openapi({ example: '31' }),
    baseRateIdr: z.number().int().nonnegative().openapi({ example: 150_000 }),
    perKgRateIdr: z.number().int().nonnegative().openapi({ example: 0 }),
    maxInstantWeightKg: z.string().openapi({ example: '500.00' }),
    isActive: z.boolean().openapi({ example: true }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('ShippingZone');

export type PublicShippingZone = z.infer<typeof ShippingZoneSchema>;

export const ShippingZoneEnvelopeSchema = createSuccessEnvelopeSchema(
  ShippingZoneSchema,
  'ShippingZoneEnvelope',
);

export const ShippingZoneListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(ShippingZoneSchema),
  'ShippingZoneListEnvelope',
);

export const ListShippingZonesQuerySchema = z.object({
  isActive: QueryBooleanSchema.optional().openapi({
    param: { name: 'isActive', in: 'query' },
    description: 'Filter shipping zones by active status',
  }),
  q: SearchQueryParamSchema,
});

export type ListShippingZonesQuery = z.infer<typeof ListShippingZonesQuerySchema>;

export const CreateShippingZoneBodySchema = z
  .strictObject({
    name: z.string().trim().min(2).max(120).openapi({ example: 'DKI Jakarta (Armada Tsuzumi)' }),
    provinceCode: z
      .string()
      .trim()
      .regex(/^\d{2}$/, 'provinceCode must be a 2-digit Indonesian province code (e.g. "31")')
      .openapi({ example: '31' }),
    baseRateIdr: z
      .number()
      .int()
      .nonnegative()
      .max(1_000_000_000)
      .openapi({ example: 150_000, description: 'Base / flat truck delivery fee in IDR' }),
    perKgRateIdr: z
      .number()
      .int()
      .nonnegative()
      .max(10_000_000)
      .default(0)
      .openapi({ example: 0, description: 'Optional per-kg surcharge in IDR (0 for flat rate)' }),
    maxInstantWeightKg: z.number().positive().max(100_000).default(500).openapi({
      example: 500,
      description: 'Orders heavier than this weight automatically route to admin RFQ quote',
    }),
    isActive: z.boolean().default(true),
  })
  .openapi('CreateShippingZoneBody');

export type CreateShippingZoneBody = z.infer<typeof CreateShippingZoneBodySchema>;

export const UpdateShippingZoneBodySchema = z
  .strictObject({
    name: z.string().trim().min(2).max(120).optional(),
    provinceCode: z
      .string()
      .trim()
      .regex(/^\d{2}$/, 'provinceCode must be a 2-digit Indonesian province code (e.g. "31")')
      .optional(),
    baseRateIdr: z.number().int().nonnegative().max(1_000_000_000).optional(),
    perKgRateIdr: z.number().int().nonnegative().max(10_000_000).optional(),
    maxInstantWeightKg: z.number().positive().max(100_000).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Provide at least one field to update',
  })
  .openapi('UpdateShippingZoneBody');

export type UpdateShippingZoneBody = z.infer<typeof UpdateShippingZoneBodySchema>;

export const ApproveQuoteBodySchema = z
  .strictObject({
    shippingIdr: z.number().int().nonnegative().max(1_000_000_000_000),
    discountIdr: z.number().int().nonnegative().max(1_000_000_000_000),
    notes: z.string().trim().max(2000).optional(),
  })
  .openapi('ApproveQuoteBody');

export const AdminOrderCustomerSchema = z
  .object({
    id: z.uuid(),
    email: z.email().nullable(),
    name: z.string(),
    phone: z.string().nullable(),
  })
  .openapi('AdminOrderCustomer');

export const AdminOrderSchema = OrderSchema.extend({
  customer: AdminOrderCustomerSchema.nullable(),
}).openapi('AdminOrder');

export type AdminOrder = z.infer<typeof AdminOrderSchema>;

export const AdminOrderEnvelopeSchema = createSuccessEnvelopeSchema(
  AdminOrderSchema,
  'AdminOrderEnvelope',
);

export const AdminOrderCursorPageSchema = createCursorPageSchema(
  AdminOrderSchema,
  'AdminOrderCursorPage',
);

export const ListAdminOrdersQuerySchema = AdminPaginationQuerySchema.extend({
  tab: z
    .enum(ORDER_TABS)
    .default('all')
    .openapi({
      param: { name: 'tab', in: 'query' },
      description: 'Tab filter: all, ongoing, completed, cancelled',
      example: 'all',
    }),
  status: z
    .enum(ORDER_STATUSES)
    .optional()
    .openapi({
      param: { name: 'status', in: 'query' },
      description: 'Optional exact order status filter (overrides tab when provided)',
    }),
  checkoutMode: z
    .enum(['instant', 'quote'])
    .optional()
    .openapi({
      param: { name: 'checkoutMode', in: 'query' },
      description: 'Filter by checkout mode (instant or quote)',
    }),
  userId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'userId', in: 'query' },
      description: 'Filter orders placed by a specific customer UUID',
    }),
  q: SearchQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminOrdersQuery = z.infer<typeof ListAdminOrdersQuerySchema>;

export const ADMIN_ORDER_TARGET_STATUSES = [
  'processing',
  'shipped',
  'completed',
  'cancelled',
] as const;
export type AdminOrderTargetStatus = (typeof ADMIN_ORDER_TARGET_STATUSES)[number];

export const UpdateAdminOrderStatusBodySchema = z
  .strictObject({
    status: z.enum(ADMIN_ORDER_TARGET_STATUSES).openapi({ example: 'shipped' }),
    shippingCourier: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .openapi({ example: 'Armada Tsuzumi (B 1234 XYZ)' }),
    trackingNumber: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .openapi({ example: 'DO-20261203-001' }),
    notes: z.string().trim().max(2000).optional(),
  })
  .openapi('UpdateAdminOrderStatusBody');

export type UpdateAdminOrderStatusBody = z.infer<typeof UpdateAdminOrderStatusBodySchema>;

export const WebhookBodySchema = z.unknown().openapi('PaymentWebhookBody');
