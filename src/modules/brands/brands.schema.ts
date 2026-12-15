import { z } from '@hono/zod-openapi';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
} from '@/lib/api/pagination.ts';
import { AdminActorResponseFields, createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { SearchQueryParamSchema } from '@/lib/api/search.ts';
import { RecordStatusSchema, StatusFilterQueryParamSchema } from '@/lib/api/status.ts';
import { AssetImageUrlSchema } from '@/lib/shared/asset-url.ts';
import { createSlugSchema } from '@/lib/shared/slug.ts';

export const BRAND_SCOPES = ['equipment', 'sparepart', 'both'] as const;
export const BrandScopeSchema = z.enum(BRAND_SCOPES);

export const PUBLIC_BRAND_SCOPE_FILTERS = ['equipment', 'sparepart'] as const;
export const PublicBrandScopeFilterSchema = z.enum(PUBLIC_BRAND_SCOPE_FILTERS);

const RESERVED_BRAND_SLUGS = new Set(['select']);
const BrandSlugSchema = createSlugSchema(64, 'Brand slug must be lowercase kebab-case').refine(
  (slug) => !RESERVED_BRAND_SLUGS.has(slug),
  'This brand slug is reserved by the API',
);

export const BrandSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000151' }),
    name: z.string().openapi({ example: 'Perkins' }),
    slug: z.string().openapi({ example: 'perkins' }),
    scope: BrandScopeSchema.openapi({
      description: 'Whether this brand applies to equipment products, spareparts, or both',
      example: 'both',
    }),
    logoUrl: z.string().nullable().openapi({ example: null }),
    description: z
      .string()
      .nullable()
      .openapi({ example: 'Industrial diesel engines and OEM spare parts.' }),
    sortOrder: z.number().int().nonnegative().openapi({ example: 10 }),
    isActive: z.boolean().openapi({ deprecated: true }),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Brand');

export type Brand = z.infer<typeof BrandSchema>;

export const BrandSelectOptionSchema = z
  .object({
    value: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000151' }),
    label: z.string().openapi({ example: 'Perkins' }),
    slug: z.string().openapi({ example: 'perkins' }),
    scope: BrandScopeSchema.openapi({ example: 'both' }),
    logoUrl: z.string().nullable().openapi({ example: null }),
  })
  .openapi('BrandSelectOption');

export type BrandSelectOption = z.infer<typeof BrandSelectOptionSchema>;

export const ListPublicBrandsQuerySchema = z.object({
  scope: PublicBrandScopeFilterSchema.optional().openapi({
    param: { name: 'scope', in: 'query' },
    description:
      'Filter brands usable for `equipment` or `sparepart` (brands with scope `both` are included in either filter)',
    example: 'equipment',
  }),
  q: SearchQueryParamSchema,
});

export type ListPublicBrandsQuery = z.infer<typeof ListPublicBrandsQuerySchema>;

export const ListAdminBrandsQuerySchema = AdminPaginationQuerySchema.extend({
  scope: BrandScopeSchema.optional().openapi({
    param: { name: 'scope', in: 'query' },
    description: 'Exact scope filter: equipment, sparepart, or both',
  }),
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminBrandsQuery = z.infer<typeof ListAdminBrandsQuerySchema>;

export const BrandSlugParamSchema = z.object({
  slug: BrandSlugSchema.openapi({
    param: { name: 'slug', in: 'path' },
    example: 'perkins',
  }),
});

export const BrandIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Brand UUIDv7',
  }),
});

export const CreateBrandBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120).openapi({ example: 'Perkins' }),
    slug: BrandSlugSchema.optional(),
    scope: BrandScopeSchema.default('both').openapi({ example: 'both' }),
    logoUrl: AssetImageUrlSchema.nullable().optional(),
    description: z.string().trim().max(1_000).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10_000).default(0).openapi({ example: 10 }),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .openapi('CreateBrandBody');

export type CreateBrandBody = z.infer<typeof CreateBrandBodySchema>;

export const UpdateBrandBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    slug: BrandSlugSchema.optional(),
    scope: BrandScopeSchema.optional(),
    logoUrl: AssetImageUrlSchema.nullable().optional(),
    description: z.string().trim().max(1_000).nullable().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateBrandBody');

export type UpdateBrandBody = z.infer<typeof UpdateBrandBodySchema>;

export const BrandEnvelopeSchema = createSuccessEnvelopeSchema(BrandSchema, 'BrandEnvelope');

export const BrandListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(BrandSchema),
  'BrandListEnvelope',
);

export const BrandSelectListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(BrandSelectOptionSchema),
  'BrandSelectListEnvelope',
);

export const BrandCursorPageSchema = createCursorPageSchema(BrandSchema, 'BrandCursorPage');
