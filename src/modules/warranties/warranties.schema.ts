import { z } from '@hono/zod-openapi';
import { env } from '@/config/env.ts';
import { WARRANTY_STATUSES } from '@/db/schema/warranties.ts';
import { hasAsciiControlChars } from '@/lib/shared/asset-url.ts';
import {
  AdminPaginationQuerySchema,
  createCursorPageSchema,
  PublicPaginationQuerySchema,
} from '@/lib/api/pagination.ts';
import { AdminActorResponseFields, createSuccessEnvelopeSchema } from '@/lib/api/response.ts';

export const WARRANTY_FILTER_STATUSES = ['all', ...WARRANTY_STATUSES] as const;

export const WarrantyProductSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    sku: z.string().nullable(),
    primaryImageUrl: z.string().nullable(),
  })
  .openapi('WarrantyProductSummary');

export const WarrantySchema = z
  .object({
    id: z.uuid(),
    warrantyCode: z.string().openapi({ example: 'WRN-20261201-01A23068' }),
    userId: z.uuid(),
    productId: z.uuid(),
    orderId: z.uuid().nullable(),
    orderNumber: z.string().nullable(),
    serialNumber: z.string().nullable().openapi({ example: 'TSZ-TPG30-2026-0001' }),
    status: z.enum(WARRANTY_STATUSES).openapi({ example: 'active' }),
    effectiveStatus: z.enum(WARRANTY_STATUSES).openapi({
      example: 'active',
      description:
        'Computed status (returns expired when stored status is active but expiresAt has passed)',
    }),
    startsAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    coverageNotes: z.string().nullable(),
    certificateUrl: z.string().nullable(),
    product: WarrantyProductSummarySchema,
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Warranty');

export type PublicWarranty = z.infer<typeof WarrantySchema>;

export const WarrantyEnvelopeSchema = createSuccessEnvelopeSchema(
  WarrantySchema,
  'WarrantyEnvelope',
);

export const WarrantyCursorPageSchema = createCursorPageSchema(
  WarrantySchema,
  'WarrantyCursorPage',
);

export const WarrantyIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '01936c8e-7f2a-7000-8000-000000000001',
  }),
});

export const ListMyWarrantiesQuerySchema = PublicPaginationQuerySchema.extend({
  status: z
    .enum(WARRANTY_FILTER_STATUSES)
    .default('all')
    .openapi({
      param: { name: 'status', in: 'query' },
      description: 'Filter customer warranties by effective status (all, active, expired, voided)',
      example: 'all',
    }),
});

export type ListMyWarrantiesQuery = z.infer<typeof ListMyWarrantiesQuerySchema>;

export const ListAdminWarrantiesQuerySchema = AdminPaginationQuerySchema.extend({
  status: z
    .enum(WARRANTY_FILTER_STATUSES)
    .default('all')
    .openapi({
      param: { name: 'status', in: 'query' },
      description: 'Filter warranties by effective status (all, active, expired, voided)',
      example: 'all',
    }),
  userId: z
    .uuid()
    .optional()
    .openapi({ param: { name: 'userId', in: 'query' } }),
  productId: z
    .uuid()
    .optional()
    .openapi({ param: { name: 'productId', in: 'query' } }),
  orderId: z
    .uuid()
    .optional()
    .openapi({ param: { name: 'orderId', in: 'query' } }),
  q: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .openapi({
      param: { name: 'q', in: 'query' },
      description: 'Search by warranty code or serial number',
    }),
});

export type ListAdminWarrantiesQuery = z.infer<typeof ListAdminWarrantiesQuerySchema>;

const WarrantyCertificateUrlSchema = z
  .string()
  .max(2_048)
  .refine((raw) => !hasAsciiControlChars(raw), {
    message: 'certificateUrl must not contain control characters',
  })
  .pipe(z.url())
  .refine(
    (raw) => {
      try {
        const parsed = new URL(raw);
        if (parsed.username.length > 0 || parsed.password.length > 0) return false;
        if (parsed.protocol === 'https:') return true;
        return env.NODE_ENV !== 'production' && parsed.protocol === 'http:';
      } catch {
        return false;
      }
    },
    {
      message:
        'certificateUrl must use https:// (or http:// outside production) without embedded credentials',
    },
  )
  .openapi({ type: 'string', format: 'uri', maxLength: 2_048 });

export const CreateAdminWarrantyBodySchema = z
  .strictObject({
    userId: z.uuid(),
    productId: z.uuid(),
    orderId: z.uuid().nullable().optional(),
    warrantyCode: z.string().trim().min(4).max(40).optional(),
    serialNumber: z.string().trim().min(1).max(120).nullable().optional(),
    startsAt: z.iso.datetime({ offset: true }).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    durationMonths: z.number().int().min(1).max(120).default(12),
    coverageNotes: z.string().trim().max(2_000).nullable().optional(),
    certificateUrl: WarrantyCertificateUrlSchema.nullable().optional(),
  })
  .openapi('CreateAdminWarrantyBody');

export type CreateAdminWarrantyBody = z.infer<typeof CreateAdminWarrantyBodySchema>;

export const UpdateAdminWarrantyBodySchema = z
  .strictObject({
    status: z.enum(WARRANTY_STATUSES).optional(),
    serialNumber: z.string().trim().min(1).max(120).nullable().optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
    coverageNotes: z.string().trim().max(2_000).nullable().optional(),
    certificateUrl: WarrantyCertificateUrlSchema.nullable().optional(),
  })
  .refine(
    (body) =>
      body.status !== undefined ||
      body.serialNumber !== undefined ||
      body.expiresAt !== undefined ||
      body.coverageNotes !== undefined ||
      body.certificateUrl !== undefined,
    { message: 'Provide at least one field to update' },
  )
  .openapi('UpdateAdminWarrantyBody');

export type UpdateAdminWarrantyBody = z.infer<typeof UpdateAdminWarrantyBodySchema>;
