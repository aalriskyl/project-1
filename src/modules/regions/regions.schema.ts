import { z } from '@hono/zod-openapi';
import { createCursorPageSchema, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { RequiredSearchQueryParamSchema, SearchQueryParamSchema } from '@/lib/api/search.ts';

const RegionCode = z
  .string()
  .min(2)
  .max(13)
  .regex(/^\d+(?:\.\d+){0,3}$/, 'Invalid region code');

export const RegionSchema = z
  .object({
    code: RegionCode,
    name: z.string(),
    level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
    parentCode: RegionCode.nullable(),
  })
  .openapi('Region');

export type Region = z.infer<typeof RegionSchema>;

export const RegionDetailSchema = RegionSchema.extend({
  ancestors: z.array(RegionSchema),
}).openapi('RegionDetail');

export type RegionDetail = z.infer<typeof RegionDetailSchema>;

export const RegionListQuerySchema = z.object({
  cursor: RegionCode.optional().openapi({
    param: { name: 'cursor', in: 'query' },
    description: 'Region code returned as nextCursor from the previous page',
    example: '31',
  }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE)
    .openapi({
      param: { name: 'limit', in: 'query' },
      description: `Items per page (1..${MAX_PAGE_SIZE}, default ${DEFAULT_PAGE_SIZE})`,
      example: DEFAULT_PAGE_SIZE,
    }),
  q: SearchQueryParamSchema,
});

export type RegionListQuery = z.infer<typeof RegionListQuerySchema>;

export const RegionCodeParamSchema = z.object({
  code: RegionCode.openapi({ param: { name: 'code', in: 'path' } }),
});

export const RegionSearchQuerySchema = z.object({
  q: RequiredSearchQueryParamSchema,
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_SIZE)
    .default(DEFAULT_PAGE_SIZE)
    .openapi({
      param: { name: 'limit', in: 'query' },
    }),
});

export type RegionSearchQuery = z.infer<typeof RegionSearchQuerySchema>;

export const RegionEnvelopeSchema = createSuccessEnvelopeSchema(RegionSchema, 'RegionEnvelope');
export const RegionDetailEnvelopeSchema = createSuccessEnvelopeSchema(
  RegionDetailSchema,
  'RegionDetailEnvelope',
);
export const RegionPageEnvelopeSchema = createCursorPageSchema(RegionSchema, 'RegionCursorPage');
export const RegionListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(RegionSchema),
  'RegionListEnvelope',
);
