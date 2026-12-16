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

export const CampaignSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000951' }),
    name: z.string().openapi({ example: 'Promo Akhir Tahun Genset 2026' }),
    imageUrl: z.string().openapi({
      description: 'Campaign image URL',
      example:
        'https://your-project.supabase.co/storage/v1/object/public/public-assets/campaigns/promo-banner.webp',
    }),
    sortOrder: z.number().int().nonnegative().openapi({ example: 10 }),
    isActive: z.boolean(),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Campaign');

export type Campaign = z.infer<typeof CampaignSchema>;

export const ListPublicCampaignsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(50)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: 'Maximum active campaigns to return (1..100, default 50)',
      example: 50,
    }),
});

export type ListPublicCampaignsQuery = z.infer<typeof ListPublicCampaignsQuerySchema>;

export const ListAdminCampaignsQuerySchema = AdminPaginationQuerySchema.extend({
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminCampaignsQuery = z.infer<typeof ListAdminCampaignsQuerySchema>;

export const CampaignIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Campaign UUIDv7',
  }),
});

export const CreateCampaignBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160).openapi({ example: 'Promo Akhir Tahun Genset 2026' }),
    imageUrl: AssetImageUrlSchema.openapi({
      description:
        'Verified uploaded image URL from `/v1/admin/media/upload-url` (folder: `campaigns`)',
    }),
    sortOrder: z.number().int().min(0).max(10_000).default(0).openapi({ example: 10 }),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .openapi('CreateCampaignBody');

export type CreateCampaignBody = z.infer<typeof CreateCampaignBodySchema>;

export const UpdateCampaignBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    imageUrl: AssetImageUrlSchema.optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateCampaignBody');

export type UpdateCampaignBody = z.infer<typeof UpdateCampaignBodySchema>;

export const CampaignListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(CampaignSchema),
  'CampaignListEnvelope',
);

export const CampaignEnvelopeSchema = createSuccessEnvelopeSchema(
  CampaignSchema,
  'CampaignEnvelope',
);

export const CampaignCursorPageSchema = createCursorPageSchema(
  CampaignSchema,
  'CampaignCursorPage',
);
