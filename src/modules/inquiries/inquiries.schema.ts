import { z } from '@hono/zod-openapi';
import { createBulkUpdateBodySchema } from '@/lib/api/bulk.ts';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
} from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';

export const INQUIRY_STATUSES = ['new', 'contacted', 'closed'] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];

export const InquiryStatusSchema = z.enum(INQUIRY_STATUSES).openapi('InquiryStatus');

export const INQUIRY_LOCATIONS = [
  'tangerang',
  'jakarta',
  'makassar',
  'surabaya',
  'bekasi',
] as const;
export type InquiryLocation = (typeof INQUIRY_LOCATIONS)[number];

export const InquiryLocationSchema = z.enum(INQUIRY_LOCATIONS).openapi('InquiryLocation', {
  description: 'Target branch/office location for the inquiry',
  example: 'jakarta',
});

export const IdempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/, 'Idempotency-Key contains unsupported characters');

export const CreateInquiryHeadersSchema = z
  .object({
    'Idempotency-Key': IdempotencyKeyHeaderSchema.openapi({
      param: { name: 'Idempotency-Key', in: 'header' },
      example: 'rfq-01936c8e-7f2a-7000-8000-000000000401',
    }),
  })
  .openapi('CreateInquiryHeaders');

export const CreateSalesInquiryHeadersSchema = z
  .object({
    'Idempotency-Key': IdempotencyKeyHeaderSchema.optional().openapi({
      param: { name: 'Idempotency-Key', in: 'header' },
      description:
        'Optional idempotency key; retries with the same key return the original receipt.',
      example: 'sales-01936c8e-7f2a-7000-8000-000000000402',
    }),
  })
  .openapi('CreateSalesInquiryHeaders');

export const CreateInquiryItemSchema = z
  .strictObject({
    productId: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000201' }),
    quantity: z.number().int().min(1).max(10_000).default(1).openapi({ example: 2 }),
  })
  .openapi('CreateInquiryItem');

export type CreateInquiryItem = z.infer<typeof CreateInquiryItemSchema>;

export const InquiryCustomSpecSchema = z
  .object({
    label: z.string(),
    value: z.string(),
    unit: z.string().optional(),
  })
  .openapi('InquiryCustomSpec');

export const InquiryItemSchema = z
  .object({
    productId: z.uuid(),
    name: z.string().openapi({ example: 'Tsuzumi TDG 10000S' }),
    slug: z.string().openapi({ example: 'tsuzumi-tdg-10000s' }),
    sku: z.string().nullable().openapi({ example: 'TSZ-TDG10000S' }),
    quantity: z.number().int().min(1).openapi({ example: 2 }),
    unitPriceIdr: z.number().int().nonnegative().openapi({ example: 25_000_000 }),
    lineTotalIdr: z.number().int().nonnegative().openapi({ example: 50_000_000 }),
    requiresQuote: z.boolean().openapi({ example: false }),
    specs: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .openapi({ example: { rated_power_kva: 30, voltage: '380V' } }),
    customSpecs: z.array(InquiryCustomSpecSchema),
    primaryImageUrl: z.string().nullable(),
  })
  .openapi('InquiryItem');

export type InquiryItem = z.infer<typeof InquiryItemSchema>;

function validateInquiryItems(
  data: {
    readonly productId?: string | null | undefined;
    readonly items?: readonly CreateInquiryItem[] | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const hasItems = data.items !== undefined && data.items.length > 0;
  if (data.productId !== undefined && data.productId !== null && hasItems) {
    ctx.addIssue({
      code: 'custom',
      path: ['items'],
      message: 'Provide either items or legacy productId, not both',
    });
  }
  if (data.items !== undefined) {
    const seen = new Set<string>();
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i];
      if (item === undefined) continue;
      if (seen.has(item.productId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'productId'],
          message: 'Duplicate productId in items; combine quantities instead',
        });
      }
      seen.add(item.productId);
    }
  }
}

export const CreateInquiryBodySchema = z
  .strictObject({
    productId: z.uuid().nullable().optional().openapi({
      deprecated: true,
      description:
        'Legacy single-product shortcut (quantity defaults to 1). Prefer `items` for multi-product quantities.',
    }),
    items: z.array(CreateInquiryItemSchema).max(50).optional().openapi({
      description:
        'List of requested products and quantities. Product specifications and prices are snapshotted server-side.',
    }),
    name: z.string().trim().min(2).max(120).openapi({ example: 'Andi Saputra' }),
    email: z.email().max(254).openapi({ example: 'andi@example.com' }),
    phone: z
      .string()
      .trim()
      .max(40)
      .regex(/^[0-9+()\- ]+$/, 'phone may only contain digits and phone punctuation')
      .nullable()
      .optional(),
    location: InquiryLocationSchema.nullable().optional().openapi({
      description:
        'Target branch location for this inquiry (tangerang, jakarta, makassar, surabaya, bekasi)',
      example: 'jakarta',
    }),
    message: z
      .string()
      .trim()
      .min(10)
      .max(5_000)
      .openapi({ example: 'Saya ingin penawaran harga untuk genset 30 kVA.' }),
  })
  .superRefine(validateInquiryItems)
  .openapi('CreateInquiryBody');

export type CreateInquiryBody = z.infer<typeof CreateInquiryBodySchema>;

export const CreateAdminInquiryBodySchema = z
  .strictObject({
    productId: z.uuid().nullable().optional().openapi({
      description: 'Optional single-product shortcut (quantity defaults to 1).',
    }),
    items: z.array(CreateInquiryItemSchema).max(50).optional().openapi({
      description:
        'List of requested products and quantities. Product specifications and prices are snapshotted server-side.',
    }),
    name: z.string().trim().min(2).max(120).openapi({ example: 'Budi Santoso' }),
    email: z.email().max(254).openapi({ example: 'budi@company.co.id' }),
    phone: z
      .string()
      .trim()
      .max(40)
      .regex(/^[0-9+()\- ]+$/, 'phone may only contain digits and phone punctuation')
      .nullable()
      .optional(),
    location: InquiryLocationSchema.nullable().optional().openapi({
      description: 'Target branch location (tangerang, jakarta, makassar, surabaya, bekasi)',
      example: 'jakarta',
    }),
    salesName: z
      .string()
      .trim()
      .min(2)
      .max(64)
      .regex(/^[A-Za-z0-9 ._-]+$/, 'salesName may only contain letters, digits, spaces, ., _, -')
      .optional()
      .openapi({
        description:
          'Salesperson name embedded in PEN-[SALESNAME]-[DDMMYYYY]-[4NUMBER]. Defaults to logged-in admin displayName.',
        example: 'Andi',
      }),
    status: InquiryStatusSchema.optional().openapi({
      description: 'Initial inquiry status (defaults to "new")',
      example: 'new',
    }),
    message: z
      .string()
      .trim()
      .min(10)
      .max(5_000)
      .openapi({ example: 'Permintaan penawaran harga genset 30 kVA dari tim sales.' }),
  })
  .superRefine(validateInquiryItems)
  .openapi('CreateAdminInquiryBody');

export type CreateAdminInquiryBody = z.infer<typeof CreateAdminInquiryBodySchema>;

export const CreateSalesInquiryBodySchema = z
  .strictObject({
    productId: z.uuid().openapi({
      description: 'Active product UUIDv7 the customer is inquiring about',
      example: '01936c8e-7f2a-7000-8000-000000000201',
    }),
    quantity: z.number().int().min(1).max(10_000).default(1).openapi({ example: 1 }),
    name: z.string().trim().min(2).max(120).openapi({ example: 'Budi Santoso' }),
    email: z.email().max(254).openapi({ example: 'budi@company.co.id' }),
    phone: z
      .string()
      .trim()
      .min(6)
      .max(40)
      .regex(/^[0-9+()\- ]+$/, 'phone may only contain digits and phone punctuation')
      .openapi({ example: '+6281234567890' }),
    location: InquiryLocationSchema.openapi({
      description:
        'Required target branch location (tangerang, jakarta, makassar, surabaya, bekasi)',
      example: 'jakarta',
    }),
    message: z
      .string()
      .trim()
      .max(5_000)
      .optional()
      .openapi({ example: 'Mohon info harga dan ketersediaan unit.' }),
  })
  .openapi('CreateSalesInquiryBody');

export type CreateSalesInquiryBody = z.infer<typeof CreateSalesInquiryBodySchema>;

export const SalesInquiryReceiptSchema = z
  .object({
    id: z.uuid(),
    inquiryNumber: z.string().openapi({ example: 'PEN-10122026-4821' }),
    product: InquiryItemSchema,
    location: InquiryLocationSchema.nullable(),
    estimatedTotalIdr: z.number().int().nonnegative().openapi({ example: 25_000_000 }),
    status: InquiryStatusSchema,
    createdAt: z.iso.datetime(),
  })
  .openapi('SalesInquiryReceipt');

export type SalesInquiryReceipt = z.infer<typeof SalesInquiryReceiptSchema>;

export const SalesInquiryEnvelopeSchema = createSuccessEnvelopeSchema(
  SalesInquiryReceiptSchema,
  'SalesInquiryEnvelope',
);

/**
 * The public receipt deliberately omits contact details and echoing the message.
 */
export const InquiryReceiptSchema = z
  .object({
    id: z.uuid(),
    inquiryNumber: z.string().openapi({ example: 'PEN-10122026-4821' }),
    productId: z.uuid().nullable(),
    items: z.array(InquiryItemSchema),
    location: InquiryLocationSchema.nullable(),
    estimatedTotalIdr: z.number().int().nonnegative().openapi({ example: 50_000_000 }),
    status: InquiryStatusSchema,
    createdAt: z.iso.datetime(),
  })
  .openapi('InquiryReceipt');

export type InquiryReceipt = z.infer<typeof InquiryReceiptSchema>;

export const InquirySchema = InquiryReceiptSchema.extend({
  inquiryNumber: z.string().openapi({ example: 'PEN-ANDI-10122026-4821' }),
  salesName: z.string().nullable().openapi({ example: 'Andi' }),
  name: z.string(),
  email: z.email(),
  phone: z.string().nullable(),
  message: z.string(),
  updatedAt: z.iso.datetime(),
}).openapi('Inquiry');

export type Inquiry = z.infer<typeof InquirySchema>;

export const InquiryEnvelopeSchema = createSuccessEnvelopeSchema(
  InquiryReceiptSchema,
  'InquiryEnvelope',
);

export const InquiryDetailEnvelopeSchema = createSuccessEnvelopeSchema(
  InquirySchema,
  'InquiryDetailEnvelope',
);

export const InquiryCursorPageSchema = createCursorPageSchema(InquirySchema, 'InquiryCursorPage');

export const ListAdminInquiriesQuerySchema = AdminPaginationQuerySchema.extend({
  status: InquiryStatusSchema.optional().openapi({
    param: { name: 'status', in: 'query' },
    description: 'Filter by workflow status',
  }),
  location: InquiryLocationSchema.optional().openapi({
    param: { name: 'location', in: 'query' },
    description: 'Filter by branch location (tangerang, jakarta, makassar, surabaya, bekasi)',
  }),
  productId: z
    .uuid()
    .optional()
    .openapi({ param: { name: 'productId', in: 'query' } }),
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminInquiriesQuery = z.infer<typeof ListAdminInquiriesQuerySchema>;

export const UpdateInquiryStatusBodySchema = z
  .strictObject({ status: InquiryStatusSchema })
  .openapi('UpdateInquiryStatusBody');

export type UpdateInquiryStatusBody = z.infer<typeof UpdateInquiryStatusBodySchema>;

export const BulkUpdateInquiriesBodySchema = createBulkUpdateBodySchema(
  UpdateInquiryStatusBodySchema,
  'BulkUpdateInquiriesBody',
);

export type BulkUpdateInquiriesBody = z.infer<typeof BulkUpdateInquiriesBodySchema>;
