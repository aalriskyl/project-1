import { z } from '@hono/zod-openapi';
import { createBulkUpdateBodySchema } from '@/lib/api/bulk.ts';
import { AssetImageUrlSchema } from '@/lib/shared/asset-url.ts';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
  PublicPaginationQuerySchema,
  PublishedFromQuerySchema,
  PublishedToQuerySchema,
  QueryBooleanSchema,
} from '@/lib/api/pagination.ts';
import { AuthorSummaryRefSchema, CategorySummaryRefSchema } from '@/lib/shared/relations.ts';
import { AdminActorResponseFields, createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { hasControlChar, SearchQueryParamSchema } from '@/lib/api/search.ts';
import {
  SeoMetadataCreateFields,
  SeoMetadataResponseFields,
  SeoMetadataUpdateFields,
} from '@/lib/shared/seo.ts';
import { createSlugSchema } from '@/lib/shared/slug.ts';
import { RecordStatusSchema, StatusFilterQueryParamSchema } from '@/lib/api/status.ts';

const ArticleSlugSchema = createSlugSchema(280);

const TagStringSchema = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .refine((val) => !hasControlChar(val), 'Tag contains control characters')
  .transform((val) => val.toLowerCase());

const ProductIdsQueryParamSchema = z
  .string()
  .trim()
  .min(1)
  .transform((raw, ctx) => {
    const parts = raw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    if (parts.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one product UUID must be provided',
      });
      return z.NEVER;
    }
    const unique = [...new Set(parts)];
    if (unique.length > 12) {
      ctx.addIssue({
        code: 'custom',
        message: 'At most 12 productIds may be provided',
      });
      return z.NEVER;
    }
    for (const part of unique) {
      if (!z.uuid().safeParse(part).success) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid product UUID: ${part}`,
        });
        return z.NEVER;
      }
    }
    return unique;
  });

export const RelatedProductCardSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    category: CategorySummaryRefSchema,
    priceIdr: z.number().int().nonnegative(),
    requiresQuote: z.boolean(),
    primaryImageUrl: z.string().nullable(),
    stock: z.number().int().nonnegative(),
  })
  .openapi('RelatedProductCard');

export type RelatedProductCard = z.infer<typeof RelatedProductCardSchema>;

export const ArticleSummarySchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000201' }),
    authorId: z.uuid().nullable(),
    author: AuthorSummaryRefSchema.nullable(),
    title: z
      .string()
      .openapi({ example: 'Cara Memilih Genset Silent 30 kVA untuk Kebutuhan Industri' }),
    slug: z
      .string()
      .openapi({ example: 'cara-memilih-genset-silent-30-kva-untuk-kebutuhan-industri' }),
    excerpt: z.string().nullable(),
    coverImageUrl: z.string().nullable(),
    ...SeoMetadataResponseFields,
    focusKeyword: z.string().nullable().openapi({ example: 'genset silent 30 kva' }),
    tags: z.array(z.string()),
    relatedProductIds: z.array(z.uuid()),
    relatedProducts: z.array(RelatedProductCardSchema),
    isPublished: z.boolean(),
    isActive: z.boolean().openapi({ deprecated: true }),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    publishedAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('ArticleSummary');

export type ArticleSummary = z.infer<typeof ArticleSummarySchema>;

export const ArticleDetailSchema = ArticleSummarySchema.extend({
  contentMd: z.string().openapi({ example: '## Panduan Kapasitas Genset\n\nPilih daya...' }),
  relatedArticles: z.array(ArticleSummarySchema).optional(),
}).openapi('ArticleDetail');

export type ArticleDetail = z.infer<typeof ArticleDetailSchema>;

export const ListArticlesQuerySchema = PublicPaginationQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .openapi({ param: { name: 'limit', in: 'query' }, example: 10 }),
  tag: TagStringSchema.optional().openapi({
    param: { name: 'tag', in: 'query' },
    description: 'Filter published articles containing this tag',
    example: 'genset',
  }),
  productId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'productId', in: 'query' },
      description: 'Filter published articles linked to this product UUID',
    }),
  productIds: ProductIdsQueryParamSchema.optional().openapi({
    param: { name: 'productIds', in: 'query' },
    description:
      'Comma-separated product UUIDs (up to 12). Matches published articles linked to any of these products.',
    example: '01936c8e-7f2a-7000-8000-000000000501,01936c8e-7f2a-7000-8000-000000000502',
  }),
  q: SearchQueryParamSchema,
  publishedFrom: PublishedFromQuerySchema,
  publishedTo: PublishedToQuerySchema,
});

export type ListArticlesQuery = z.infer<typeof ListArticlesQuerySchema>;

export const ListAdminArticlesQuerySchema = AdminPaginationQuerySchema.extend({
  tag: TagStringSchema.optional().openapi({
    param: { name: 'tag', in: 'query' },
    description: 'Filter articles containing this tag',
    example: 'genset',
  }),
  isPublished: QueryBooleanSchema.optional().openapi({
    param: { name: 'isPublished', in: 'query' },
    description: 'Filter articles by publication state (true = published, false = draft)',
  }),
  authorId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'authorId', in: 'query' },
      description: 'Filter articles by author user UUID',
    }),
  productId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'productId', in: 'query' },
      description: 'Filter articles linked to this product UUID',
    }),
  productIds: ProductIdsQueryParamSchema.optional().openapi({
    param: { name: 'productIds', in: 'query' },
    description:
      'Comma-separated product UUIDs (up to 12). Matches articles linked to any of these products.',
    example: '01936c8e-7f2a-7000-8000-000000000501,01936c8e-7f2a-7000-8000-000000000502',
  }),
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
  publishedFrom: PublishedFromQuerySchema,
  publishedTo: PublishedToQuerySchema,
});

export type ListAdminArticlesQuery = z.infer<typeof ListAdminArticlesQuerySchema>;

export const GetArticleQuerySchema = z.object({
  includeRelated: QueryBooleanSchema.optional().openapi({
    param: { name: 'includeRelated', in: 'query' },
    description: 'When true, includes up to 4 related published articles',
    example: 'true',
  }),
});

export type GetArticleQuery = z.infer<typeof GetArticleQuerySchema>;

export const ArticleSlugParamSchema = z.object({
  slug: ArticleSlugSchema.openapi({
    param: { name: 'slug', in: 'path' },
    example: 'cara-memilih-genset-silent-30-kva',
  }),
});

export const ArticleIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
  }),
});

const UniqueUuidArraySchema = z
  .array(z.uuid())
  .max(12)
  .transform((ids) => [...new Set(ids)]);

const UniqueTagsArraySchema = z
  .array(TagStringSchema)
  .max(20)
  .transform((tags) => [...new Set(tags)]);

export const CreateArticleBodySchema = z
  .strictObject({
    title: z.string().trim().min(3).max(255),
    slug: ArticleSlugSchema.optional(),
    excerpt: z.string().trim().max(600).nullable().optional(),
    contentMd: z.string().trim().min(1).max(200_000),
    coverImageUrl: AssetImageUrlSchema.nullable().optional(),
    ...SeoMetadataCreateFields,
    tags: UniqueTagsArraySchema.default([]),
    relatedProductIds: UniqueUuidArraySchema.default([]).openapi({
      description:
        'Array of up to 12 active product UUIDs linked to this article for filtering and cross-selling',
      example: ['01936c8e-7f2a-7000-8000-000000000501', '01936c8e-7f2a-7000-8000-000000000502'],
    }),
    isPublished: z.boolean().default(false),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .openapi('CreateArticleBody');

export type CreateArticleBody = z.infer<typeof CreateArticleBodySchema>;

export const UpdateArticleBodySchema = z
  .strictObject({
    title: z.string().trim().min(3).max(255).optional(),
    slug: ArticleSlugSchema.optional(),
    excerpt: z.string().trim().max(600).nullable().optional(),
    contentMd: z.string().trim().min(1).max(200_000).optional(),
    coverImageUrl: AssetImageUrlSchema.nullable().optional(),
    ...SeoMetadataUpdateFields,
    tags: UniqueTagsArraySchema.optional(),
    relatedProductIds: UniqueUuidArraySchema.optional().openapi({
      description: 'Replace the linked product UUIDs (up to 12 active products) on this article',
      example: ['01936c8e-7f2a-7000-8000-000000000501', '01936c8e-7f2a-7000-8000-000000000502'],
    }),
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateArticleBody');

export type UpdateArticleBody = z.infer<typeof UpdateArticleBodySchema>;

export const ArticleCursorPageSchema = createCursorPageSchema(
  ArticleSummarySchema,
  'ArticleCursorPage',
);

export const ArticleDetailEnvelopeSchema = createSuccessEnvelopeSchema(
  ArticleDetailSchema,
  'ArticleDetailEnvelope',
);

export const BulkUpdateArticlesDataSchema = z
  .strictObject({
    isPublished: z.boolean().optional(),
    noIndex: z.boolean().optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('BulkUpdateArticlesData');

export const BulkUpdateArticlesBodySchema = createBulkUpdateBodySchema(
  BulkUpdateArticlesDataSchema,
  'BulkUpdateArticlesBody',
);

export type BulkUpdateArticlesBody = z.infer<typeof BulkUpdateArticlesBodySchema>;
