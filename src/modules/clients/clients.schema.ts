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
import { AssetImageUrlSchema, hasAsciiControlChars } from '@/lib/shared/asset-url.ts';

const WebsiteUrlSchema = z
  .string()
  .max(2_048)
  .refine((val) => !hasAsciiControlChars(val), {
    message: 'Website URL must not contain control characters',
  })
  .pipe(z.url())
  .refine(
    (val) => {
      try {
        const parsed = new URL(val);
        return (
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          parsed.username === '' &&
          parsed.password === ''
        );
      } catch {
        return false;
      }
    },
    { message: 'Website URL must use http:// or https:// without embedded credentials' },
  )
  .openapi({ type: 'string', format: 'uri', maxLength: 2_048 });

export const ClientSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000801' }),
    name: z.string().openapi({ example: 'PT Wijaya Karya (Persero) Tbk' }),
    bannerImageUrl: z.string().openapi({
      example:
        'https://your-project.supabase.co/storage/v1/object/public/public-assets/clients/wika-banner.webp',
    }),
    websiteUrl: z.string().nullable().openapi({ example: 'https://www.wika.co.id' }),
    sortOrder: z.number().int().nonnegative().openapi({ example: 10 }),
    isActive: z.boolean().openapi({ deprecated: true }),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('Client');

export type Client = z.infer<typeof ClientSchema>;

export const ListPublicClientsQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(100)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: 'Maximum active client banners to return (1..100, default 100)',
      example: 100,
    }),
});

export type ListPublicClientsQuery = z.infer<typeof ListPublicClientsQuerySchema>;

export const ListAdminClientsQuerySchema = AdminPaginationQuerySchema.extend({
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminClientsQuery = z.infer<typeof ListAdminClientsQuerySchema>;

export const ClientIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Client UUIDv7',
  }),
});

export const CreateClientBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160).openapi({ example: 'PT Wijaya Karya (Persero) Tbk' }),
    bannerImageUrl: AssetImageUrlSchema.openapi({
      description:
        'Verified uploaded banner/logo URL from `/v1/admin/media/upload-url` (folder: `clients`)',
    }),
    websiteUrl: WebsiteUrlSchema.nullable()
      .optional()
      .openapi({ example: 'https://www.wika.co.id' }),
    sortOrder: z.number().int().min(0).max(10_000).default(0).openapi({ example: 10 }),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .openapi('CreateClientBody');

export type CreateClientBody = z.infer<typeof CreateClientBodySchema>;

export const UpdateClientBodySchema = z
  .strictObject({
    name: z.string().trim().min(1).max(160).optional(),
    bannerImageUrl: AssetImageUrlSchema.optional(),
    websiteUrl: WebsiteUrlSchema.nullable().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateClientBody');

export type UpdateClientBody = z.infer<typeof UpdateClientBodySchema>;

export const ClientListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(ClientSchema),
  'ClientListEnvelope',
);

export const ClientEnvelopeSchema = createSuccessEnvelopeSchema(ClientSchema, 'ClientEnvelope');

export const ClientCursorPageSchema = createCursorPageSchema(ClientSchema, 'ClientCursorPage');
