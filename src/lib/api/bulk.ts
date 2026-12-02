import { z } from '@hono/zod-openapi';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';

export const MAX_BULK_IDS = 100;

export const BulkIdsArraySchema = z
  .array(z.uuid())
  .min(1, 'Provide at least one ID')
  .max(MAX_BULK_IDS, `At most ${MAX_BULK_IDS} IDs are allowed per bulk request`)
  .transform((ids) => [...new Set(ids)]);

export const BulkDeleteBodySchema = z
  .strictObject({
    ids: BulkIdsArraySchema,
  })
  .openapi('BulkDeleteBody');

export type BulkDeleteBody = z.infer<typeof BulkDeleteBodySchema>;

export function createBulkUpdateBodySchema<T extends z.ZodType>(
  dataSchema: T,
  openApiName: string,
) {
  return z
    .strictObject({
      ids: BulkIdsArraySchema,
      data: dataSchema,
    })
    .openapi(openApiName);
}

export const BulkUpdateResultSchema = z
  .object({
    updatedCount: z.number().int().nonnegative(),
    ids: z.array(z.uuid()),
  })
  .openapi('BulkUpdateResult');

export type BulkUpdateResult = z.infer<typeof BulkUpdateResultSchema>;

export const BulkUpdateEnvelopeSchema = createSuccessEnvelopeSchema(
  BulkUpdateResultSchema,
  'BulkUpdateEnvelope',
);

export const BulkDeleteResultSchema = z
  .object({
    deletedCount: z.number().int().nonnegative(),
    ids: z.array(z.uuid()),
  })
  .openapi('BulkDeleteResult');

export type BulkDeleteResult = z.infer<typeof BulkDeleteResultSchema>;

export const BulkDeleteEnvelopeSchema = createSuccessEnvelopeSchema(
  BulkDeleteResultSchema,
  'BulkDeleteEnvelope',
);
