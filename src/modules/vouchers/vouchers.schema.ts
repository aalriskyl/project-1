import { z } from '@hono/zod-openapi';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
  QueryBooleanSchema,
} from '@/lib/api/pagination.ts';
import { AdminActorResponseFields, createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { SearchQueryParamSchema } from '@/lib/api/search.ts';
import { RecordStatusSchema, StatusFilterQueryParamSchema } from '@/lib/api/status.ts';
import { ProductSummaryRefSchema } from '@/lib/shared/relations.ts';

export const VOUCHER_DISCOUNT_TYPES = ['fixed', 'percentage', 'none'] as const;
export const VOUCHER_VALIDITY_STATUSES = ['active', 'upcoming', 'expired'] as const;

const VOUCHER_CODE_RE = /^[A-Z0-9_-]{2,64}$/;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const IsoDatetimeValidator = z.iso.datetime({ offset: true });

function parseVoucherDate(raw: string, bound: 'start' | 'end'): Date | null {
  const trimmed = raw.trim();
  if (ISO_DATE_ONLY_RE.test(trimmed)) {
    const iso = bound === 'start' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`;
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(trimmed)) {
      return null;
    }
    return parsed;
  }
  if (!IsoDatetimeValidator.safeParse(trimmed).success) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function createVoucherDateSchema(fieldName: 'validFrom' | 'validUntil', bound: 'start' | 'end') {
  return z
    .string()
    .trim()
    .superRefine((raw, ctx) => {
      if (parseVoucherDate(raw, bound) === null) {
        ctx.addIssue({
          code: 'custom',
          message: `${fieldName} must be a valid ISO 8601 date (YYYY-MM-DD) or datetime with timezone`,
        });
      }
    })
    .transform((raw): Date => parseVoucherDate(raw, bound) ?? new Date(0))
    .openapi({
      type: 'string',
      example: bound === 'start' ? '2026-12-01' : '2026-12-31',
      description:
        bound === 'start'
          ? 'Validity start date (YYYY-MM-DD or ISO datetime)'
          : 'Validity end date (YYYY-MM-DD or ISO datetime, inclusive)',
    });
}

const VoucherCodeSchema = z
  .string()
  .trim()
  .transform((val) => val.toUpperCase())
  .refine(
    (val) => VOUCHER_CODE_RE.test(val),
    'Voucher code must be 2-64 characters using A-Z, 0-9, hyphens, or underscores',
  )
  .openapi({ example: 'TSUZUMI50K' });

const UniqueProductIdsSchema = z
  .array(z.uuid())
  .max(200)
  .transform((ids) => [...new Set(ids)])
  .openapi({
    description:
      'Optional list of product UUIDs this voucher applies to. Empty array (`[]`) means the voucher applies to all products.',
    example: [],
  });

export const VoucherSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000901' }),
    code: z.string().openapi({ example: 'TSUZUMI50K' }),
    name: z.string().openapi({ example: 'Promo Akhir Tahun' }),
    validFrom: z.iso.datetime(),
    validUntil: z.iso.datetime(),
    validityStatus: z.enum(VOUCHER_VALIDITY_STATUSES),
    minPurchaseIdr: z.number().int().nonnegative().openapi({ example: 500_000 }),
    productIds: z
      .array(z.uuid())
      .openapi({ description: 'Wired product UUIDs; empty means applies to all products' }),
    products: z
      .array(ProductSummaryRefSchema)
      .openapi({ description: 'Hydrated product summaries for wired productIds' }),
    oneTimePerCustomer: z.boolean().openapi({ example: true }),
    maxTotalUses: z.number().int().positive().nullable().openapi({ example: 100 }),
    usedCount: z.number().int().nonnegative().openapi({ example: 0 }),
    discountType: z.enum(VOUCHER_DISCOUNT_TYPES).openapi({ example: 'fixed' }),
    discountValue: z.number().int().nonnegative().openapi({ example: 50_000 }),
    maxDiscountIdr: z.number().int().nonnegative().nullable().openapi({ example: null }),
    freeShipping: z.boolean().openapi({ example: false }),
    isActive: z.boolean().openapi({ deprecated: true }),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Voucher');

export type Voucher = z.infer<typeof VoucherSchema>;

export const ListAdminVouchersQuerySchema = AdminPaginationQuerySchema.extend({
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  validity: z
    .enum(VOUCHER_VALIDITY_STATUSES)
    .optional()
    .openapi({
      param: { name: 'validity', in: 'query' },
      description: 'Filter by current validity window (active, upcoming, or expired)',
    }),
  freeShipping: QueryBooleanSchema.optional().openapi({
    param: { name: 'freeShipping', in: 'query' },
    description: 'Filter vouchers by whether Free Ongkir is enabled',
  }),
  productId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'productId', in: 'query' },
      description: 'Filter vouchers wired to a specific product UUID',
    }),
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminVouchersQuery = z.infer<typeof ListAdminVouchersQuerySchema>;

export const ListPublicVouchersQuerySchema = z.object({
  productId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'productId', in: 'query' },
      description:
        'Optional product UUID to filter vouchers applicable to that product (includes global vouchers)',
    }),
});

export type ListPublicVouchersQuery = z.infer<typeof ListPublicVouchersQuerySchema>;

export const VoucherListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(VoucherSchema),
  'VoucherListEnvelope',
);

export const VoucherIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Voucher UUIDv7',
  }),
});

export const CreateVoucherBodySchema = z
  .strictObject({
    code: VoucherCodeSchema,
    name: z.string().trim().min(1).max(160).openapi({ example: 'Promo Akhir Tahun' }),
    validFrom: createVoucherDateSchema('validFrom', 'start'),
    validUntil: createVoucherDateSchema('validUntil', 'end'),
    minPurchaseIdr: z.number().int().nonnegative().max(1_000_000_000_000).default(0),
    productIds: UniqueProductIdsSchema.default([]),
    oneTimePerCustomer: z.boolean().default(false),
    maxTotalUses: z.number().int().positive().max(10_000_000).nullable().optional(),
    discountType: z.enum(VOUCHER_DISCOUNT_TYPES).default('fixed'),
    discountValue: z.number().int().nonnegative().max(1_000_000_000_000).default(0),
    maxDiscountIdr: z.number().int().nonnegative().max(1_000_000_000_000).nullable().optional(),
    freeShipping: z.boolean().default(false),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.validUntil.getTime() < data.validFrom.getTime()) {
      ctx.addIssue({
        code: 'custom',
        path: ['validUntil'],
        message: 'validUntil must be on or after validFrom',
      });
    }
    if (
      data.discountType === 'percentage' &&
      (data.discountValue < 1 || data.discountValue > 100)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['discountValue'],
        message: 'Percentage discountValue must be between 1 and 100',
      });
    }
    if (data.discountType === 'none' && data.discountValue > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['discountValue'],
        message: 'discountValue must be 0 when discountType is none',
      });
    }
    const hasDiscount = data.discountType !== 'none' && data.discountValue > 0;
    if (!hasDiscount && !data.freeShipping) {
      ctx.addIssue({
        code: 'custom',
        path: ['discountValue'],
        message: 'Provide a positive discount or enable freeShipping',
      });
    }
  })
  .openapi('CreateVoucherBody');

export type CreateVoucherBody = z.infer<typeof CreateVoucherBodySchema>;

export const UpdateVoucherBodySchema = z
  .strictObject({
    code: VoucherCodeSchema.optional(),
    name: z.string().trim().min(1).max(160).optional(),
    validFrom: createVoucherDateSchema('validFrom', 'start').optional(),
    validUntil: createVoucherDateSchema('validUntil', 'end').optional(),
    minPurchaseIdr: z.number().int().nonnegative().max(1_000_000_000_000).optional(),
    productIds: UniqueProductIdsSchema.optional(),
    oneTimePerCustomer: z.boolean().optional(),
    maxTotalUses: z.number().int().positive().max(10_000_000).nullable().optional(),
    discountType: z.enum(VOUCHER_DISCOUNT_TYPES).optional(),
    discountValue: z.number().int().nonnegative().max(1_000_000_000_000).optional(),
    maxDiscountIdr: z.number().int().nonnegative().max(1_000_000_000_000).nullable().optional(),
    freeShipping: z.boolean().optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateVoucherBody');

export type UpdateVoucherBody = z.infer<typeof UpdateVoucherBodySchema>;

const ValidateVoucherItemSchema = z
  .strictObject({
    productId: z.uuid(),
    lineTotalIdr: z.number().int().nonnegative().max(1_000_000_000_000),
  })
  .openapi('ValidateVoucherItem');

export const ValidateVoucherBodySchema = z
  .strictObject({
    code: VoucherCodeSchema,
    subtotalIdr: z
      .number()
      .int()
      .nonnegative()
      .max(1_000_000_000_000)
      .openapi({ example: 1_500_000 }),
    shippingIdr: z
      .number()
      .int()
      .nonnegative()
      .max(1_000_000_000_000)
      .default(0)
      .openapi({ example: 75_000 }),
    productIds: UniqueProductIdsSchema.optional().openapi({
      description:
        'Optional cart product UUIDs to verify product-scoped vouchers when per-line totals are not supplied.',
    }),
    items: z.array(ValidateVoucherItemSchema).max(100).optional().openapi({
      description:
        'Optional cart line items (`{ productId, lineTotalIdr }`) for exact eligible-subtotal calculation on mixed carts.',
    }),
  })
  .openapi('ValidateVoucherBody');

export type ValidateVoucherBody = z.infer<typeof ValidateVoucherBodySchema>;

export const VoucherValidationResultSchema = z
  .object({
    voucher: VoucherSchema,
    discountIdr: z.number().int().nonnegative(),
    shippingDiscountIdr: z.number().int().nonnegative(),
    freeShipping: z.boolean(),
    finalTotalIdr: z.number().int().nonnegative(),
  })
  .openapi('VoucherValidationResult');

export type VoucherValidationResult = z.infer<typeof VoucherValidationResultSchema>;

export const VoucherEnvelopeSchema = createSuccessEnvelopeSchema(VoucherSchema, 'VoucherEnvelope');

export const VoucherCursorPageSchema = createCursorPageSchema(VoucherSchema, 'VoucherCursorPage');

export const VoucherValidationEnvelopeSchema = createSuccessEnvelopeSchema(
  VoucherValidationResultSchema,
  'VoucherValidationEnvelope',
);
