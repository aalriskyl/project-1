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

export const MAX_PORTFOLIO_IMAGES = 20;

export const PortfolioImageSchema = z
  .strictObject({
    url: AssetImageUrlSchema.openapi({
      description:
        'Verified uploaded image URL from `/v1/admin/media/upload-url` (folder: `portfolios`)',
      example:
        'https://your-project.supabase.co/storage/v1/object/public/public-assets/portfolios/project-1.webp',
    }),
    sortOrder: z.number().int().min(0).max(10_000).default(0).openapi({
      description: 'Display order of the image within the portfolio gallery (ascending)',
      example: 0,
    }),
    altText: z.string().trim().min(1).max(200).optional().openapi({
      description: 'Optional accessible image caption / alt text',
      example: 'Instalasi Genset Tsuzumi 100kVA di Pabrik Cikarang',
    }),
  })
  .openapi('PortfolioImage');

export type PortfolioImage = z.infer<typeof PortfolioImageSchema>;

export const PortfolioSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000961' }),
    title: z.string().openapi({ example: 'Instalasi Genset 100kVA Pabrik Cikarang' }),
    description: z.string().openapi({
      description: 'Project description (plain text or sanitized Markdown)',
      example: 'Pengadaan dan instalasi unit genset silent 100kVA lengkap dengan panel ATS-AMF.',
    }),
    images: z.array(PortfolioImageSchema).openapi({
      description: 'Ordered gallery images sorted by `sortOrder` ascending',
    }),
    sortOrder: z.number().int().nonnegative().openapi({ example: 10 }),
    projectDate: z.iso.date().nullable().openapi({
      description: 'Project completion or delivery date (`YYYY-MM-DD`)',
      example: '2026-10-15',
    }),
    location: z.string().nullable().openapi({
      description: 'Project city or site location',
      example: 'Cikarang, Bekasi',
    }),
    isActive: z.boolean(),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Portfolio');

export type Portfolio = z.infer<typeof PortfolioSchema>;

export const ListPublicPortfoliosQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(50)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: 'Maximum active portfolios to return (1..100, default 50)',
      example: 50,
    }),
  q: SearchQueryParamSchema,
});

export type ListPublicPortfoliosQuery = z.infer<typeof ListPublicPortfoliosQuerySchema>;

export const ListAdminPortfoliosQuerySchema = AdminPaginationQuerySchema.extend({
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminPortfoliosQuery = z.infer<typeof ListAdminPortfoliosQuerySchema>;

export const PortfolioIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Portfolio UUIDv7',
  }),
});

export const CreatePortfolioBodySchema = z
  .strictObject({
    title: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .openapi({ example: 'Instalasi Genset 100kVA Pabrik Cikarang' }),
    description: z.string().trim().min(1).max(10_000).openapi({
      example: 'Pengadaan dan instalasi unit genset silent 100kVA lengkap dengan panel ATS-AMF.',
    }),
    images: z.array(PortfolioImageSchema).max(MAX_PORTFOLIO_IMAGES).default([]).openapi({
      description:
        'Up to 20 verified uploaded images from `/v1/admin/media/upload-url` (`folder: "portfolios"`), each with its own `sortOrder`',
    }),
    sortOrder: z.number().int().min(0).max(10_000).default(0).openapi({ example: 10 }),
    projectDate: z.iso.date().nullable().optional().openapi({ example: '2026-10-15' }),
    location: z.string().trim().min(1).max(160).nullable().optional().openapi({
      example: 'Cikarang, Bekasi',
    }),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .openapi('CreatePortfolioBody');

export type CreatePortfolioBody = z.infer<typeof CreatePortfolioBodySchema>;

export const UpdatePortfolioBodySchema = z
  .strictObject({
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().min(1).max(10_000).optional(),
    images: z.array(PortfolioImageSchema).max(MAX_PORTFOLIO_IMAGES).optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    projectDate: z.iso.date().nullable().optional(),
    location: z.string().trim().min(1).max(160).nullable().optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdatePortfolioBody');

export type UpdatePortfolioBody = z.infer<typeof UpdatePortfolioBodySchema>;

export const PortfolioListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(PortfolioSchema),
  'PortfolioListEnvelope',
);

export const PortfolioEnvelopeSchema = createSuccessEnvelopeSchema(
  PortfolioSchema,
  'PortfolioEnvelope',
);

export const PortfolioCursorPageSchema = createCursorPageSchema(
  PortfolioSchema,
  'PortfolioCursorPage',
);
