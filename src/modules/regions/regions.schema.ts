import { z } from '@hono/zod-openapi';
import { createCursorPageSchema, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { RequiredSearchQueryParamSchema, SearchQueryParamSchema } from '@/lib/api/search.ts';

const CANONICAL_DOTTED_CODE_RE = /^\d{2}(?:\.\d{2}){0,2}(?:\.\d{4})?$/;
const LEGACY_DOTTED_CODE_RE = /^\d+(?:\.\d+){0,3}$/;
const UNDOTTED_DIGITS_RE = /^\d+$/;

/**
 * Converts either canonical dotted Kepmendagri codes (`31.71.01.1001`) or
 * undotted fixed-width codes (`31`, `3171`, `317101`, `3171011001`) into
 * canonical dotted format. Returns `null` for invalid codes.
 */
export function normalizeRegionCode(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 13) return null;
  if (trimmed.includes('.')) {
    return CANONICAL_DOTTED_CODE_RE.test(trimmed) || LEGACY_DOTTED_CODE_RE.test(trimmed)
      ? trimmed
      : null;
  }
  if (!UNDOTTED_DIGITS_RE.test(trimmed)) return null;
  if (trimmed.length === 2) return trimmed;
  if (trimmed.length === 4) return `${trimmed.slice(0, 2)}.${trimmed.slice(2, 4)}`;
  if (trimmed.length === 6) {
    return `${trimmed.slice(0, 2)}.${trimmed.slice(2, 4)}.${trimmed.slice(4, 6)}`;
  }
  if (trimmed.length === 10) {
    return `${trimmed.slice(0, 2)}.${trimmed.slice(2, 4)}.${trimmed.slice(4, 6)}.${trimmed.slice(6, 10)}`;
  }
  return null;
}

function createRegionCodeInputSchema(expectedLevel?: 1 | 2 | 3 | 4) {
  return z
    .string()
    .trim()
    .refine(
      (raw) => {
        const normalized = normalizeRegionCode(raw);
        if (normalized === null) return false;
        if (expectedLevel === undefined) return true;
        return normalized.split('.').length === expectedLevel;
      },
      expectedLevel === undefined
        ? 'Invalid region code (use dotted e.g. 31.71.01 or undotted e.g. 317101)'
        : expectedLevel === 1
          ? 'Invalid province code (expected 2 digits, e.g. 31)'
          : expectedLevel === 2
            ? 'Invalid city/regency code (expected e.g. 3171 or 31.71)'
            : expectedLevel === 3
              ? 'Invalid district code (expected e.g. 317101 or 31.71.01)'
              : 'Invalid village code (expected e.g. 3171011001 or 31.71.01.1001)',
    )
    .transform((raw) => normalizeRegionCode(raw) ?? raw);
}

const RegionCode = z.string().min(2).max(13).regex(LEGACY_DOTTED_CODE_RE, 'Invalid region code');

export const RegionCodeInputSchema = createRegionCodeInputSchema();
export const ProvinceCodeInputSchema = createRegionCodeInputSchema(1);
export const CityCodeInputSchema = createRegionCodeInputSchema(2);
export const DistrictCodeInputSchema = createRegionCodeInputSchema(3);
export const VillageCodeInputSchema = createRegionCodeInputSchema(4);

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
  cursor: RegionCodeInputSchema.optional().openapi({
    param: { name: 'cursor', in: 'query' },
    description: 'Region code returned as nextCursor from the previous page (dotted or undotted)',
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

export const NamedRegionListQuerySchema = z.object({
  q: SearchQueryParamSchema,
});

export type NamedRegionListQuery = z.infer<typeof NamedRegionListQuerySchema>;

export const ListCitiesQuerySchema = NamedRegionListQuerySchema.extend({
  provinceCode: ProvinceCodeInputSchema.openapi({
    param: { name: 'provinceCode', in: 'query' },
    description: 'Province code (2 digits, e.g. 31)',
    example: '31',
  }),
});

export const ListDistrictsQuerySchema = NamedRegionListQuerySchema.extend({
  cityCode: CityCodeInputSchema.openapi({
    param: { name: 'cityCode', in: 'query' },
    description: 'City/regency code (undotted e.g. 3171 or dotted e.g. 31.71)',
    example: '3171',
  }),
});

export const ListVillagesQuerySchema = NamedRegionListQuerySchema.extend({
  districtCode: DistrictCodeInputSchema.openapi({
    param: { name: 'districtCode', in: 'query' },
    description: 'District (kecamatan) code (undotted e.g. 317101 or dotted e.g. 31.71.01)',
    example: '317101',
  }),
});

export const RegionCodeParamSchema = z.object({
  code: RegionCodeInputSchema.openapi({
    param: { name: 'code', in: 'path' },
    description: 'Region code (undotted e.g. 3171011001 or dotted e.g. 31.71.01.1001)',
    example: '3171',
  }),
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
