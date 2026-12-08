import { z } from '@hono/zod-openapi';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { hasControlChar } from '@/lib/api/search.ts';

export const STRUCTURED_DATA_TYPES = ['product', 'category', 'article'] as const;
export type StructuredDataType = (typeof STRUCTURED_DATA_TYPES)[number];

export const StructuredDataTypeSchema = z.enum(STRUCTURED_DATA_TYPES).openapi('StructuredDataType');

export const StructuredDataQuerySchema = z
  .object({
    type: StructuredDataTypeSchema.openapi({
      param: { name: 'type', in: 'query' },
      example: 'product',
    }),
    slug: z
      .string()
      .trim()
      .min(1)
      .max(280)
      .refine((value) => !hasControlChar(value), 'Slug contains control characters')
      .openapi({ param: { name: 'slug', in: 'query' }, example: 'genset-silent' }),
  })
  .openapi('StructuredDataQuery');

export type StructuredDataQuery = z.infer<typeof StructuredDataQuerySchema>;

/** A single JSON-LD node. Kept permissive because schema.org vocabularies vary by entity. */
export const JsonLdSchema = z.json().openapi('JsonLd');
export type JsonLd = z.infer<typeof JsonLdSchema>;

export const StructuredDataSchema = z
  .object({
    '@context': z.literal('https://schema.org'),
    '@graph': z.array(JsonLdSchema),
  })
  .openapi('StructuredData');

export type StructuredData = z.infer<typeof StructuredDataSchema>;

export const StructuredDataEnvelopeSchema = createSuccessEnvelopeSchema(
  StructuredDataSchema,
  'StructuredDataEnvelope',
);

export const RedirectSchema = z
  .object({
    entityType: StructuredDataTypeSchema,
    oldSlug: z.string(),
    newSlug: z.string(),
    permanent: z.literal(true),
  })
  .openapi('Redirect');

export type Redirect = z.infer<typeof RedirectSchema>;

export const RedirectEnvelopeSchema = createSuccessEnvelopeSchema(
  RedirectSchema,
  'RedirectEnvelope',
);

export const SEO_CONFLICT_FIELDS = ['focusKeyword', 'metaTitle'] as const;
export const SeoConflictFieldSchema = z.enum(SEO_CONFLICT_FIELDS).openapi('SeoConflictField');

export const SeoConflictsQuerySchema = z
  .object({
    focusKeyword: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((value) => !hasControlChar(value), 'Focus keyword contains control characters')
      .optional()
      .openapi({ param: { name: 'focusKeyword', in: 'query' }, example: 'genset 30 kva silent' }),
    metaTitle: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .refine((value) => !hasControlChar(value), 'Meta title contains control characters')
      .optional()
      .openapi({
        param: { name: 'metaTitle', in: 'query' },
        example: 'Genset 30 kVA Silent Perkins | Tsuzumi Japan',
      }),
    excludeType: StructuredDataTypeSchema.optional().openapi({
      param: { name: 'excludeType', in: 'query' },
      example: 'product',
    }),
    excludeId: z
      .uuid()
      .optional()
      .openapi({
        param: { name: 'excludeId', in: 'query' },
        example: '01936c8e-7f2a-7000-8000-000000000001',
      }),
  })
  .openapi('SeoConflictsQuery');

export type SeoConflictsQuery = z.infer<typeof SeoConflictsQuerySchema>;

export const SeoConflictItemSchema = z
  .object({
    field: SeoConflictFieldSchema,
    entityType: StructuredDataTypeSchema,
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  })
  .openapi('SeoConflictItem');

export type SeoConflictItem = z.infer<typeof SeoConflictItemSchema>;

export const SeoConflictsResultSchema = z
  .object({
    hasConflicts: z.boolean(),
    conflicts: z.array(SeoConflictItemSchema),
  })
  .openapi('SeoConflictsResult');

export type SeoConflictsResult = z.infer<typeof SeoConflictsResultSchema>;

export const SeoConflictsEnvelopeSchema = createSuccessEnvelopeSchema(
  SeoConflictsResultSchema,
  'SeoConflictsEnvelope',
);
