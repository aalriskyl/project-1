import { z } from '@hono/zod-openapi';
import { createBulkUpdateBodySchema } from '@/lib/api/bulk.ts';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
  PublicPaginationQuerySchema,
  QueryBooleanSchema,
} from '@/lib/api/pagination.ts';
import { ReviewImageUrlSchema } from '@/lib/shared/asset-url.ts';
import { AuthorSummaryRefSchema, ProductSummaryRefSchema } from '@/lib/shared/relations.ts';
import { AdminActorResponseFields, createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { SearchQueryParamSchema } from '@/lib/api/search.ts';
import { RecordStatusSchema, StatusFilterQueryParamSchema } from '@/lib/api/status.ts';

export const ProductReviewSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000601' }),
    productId: z.uuid(),
    product: ProductSummaryRefSchema,
    userId: z.uuid(),
    authorName: z.string().openapi({ example: 'Budi Santoso' }),
    author: AuthorSummaryRefSchema,
    orderId: z.uuid().nullable(),
    verifiedPurchase: z.boolean().openapi({
      description: 'True when the review is linked to a server-verified completed order',
      example: true,
    }),
    rating: z.number().int().min(1).max(5).openapi({ example: 5 }),
    comment: z.string().nullable().openapi({ example: 'Mesin halus dan irit solar.' }),
    imageUrls: z.array(z.string()).openapi({
      description: 'Optional customer-uploaded review photo URLs (0..5)',
      example: [],
    }),
    isPublished: z.boolean(),
    isActive: z.boolean().openapi({ deprecated: true }),
    status: RecordStatusSchema,
    deletedAt: z.iso.datetime().nullable().optional().openapi({ deprecated: true }),
    ...AdminActorResponseFields,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('ProductReview');

export type PublicProductReview = z.infer<typeof ProductReviewSchema>;

export const ListProductReviewsQuerySchema = PublicPaginationQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .openapi({ param: { name: 'limit', in: 'query' }, example: 10 }),
  rating: z.coerce
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .openapi({
      param: { name: 'rating', in: 'query' },
      description: 'Filter published reviews by exact star rating (1..5)',
      example: 5,
    }),
});

export type ListProductReviewsQuery = z.infer<typeof ListProductReviewsQuerySchema>;

export const ListAdminReviewsQuerySchema = AdminPaginationQuerySchema.extend({
  productId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'productId', in: 'query' },
      description: 'Filter reviews by product UUID',
    }),
  userId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'userId', in: 'query' },
      description: 'Filter reviews by author user UUID',
    }),
  isPublished: QueryBooleanSchema.optional().openapi({
    param: { name: 'isPublished', in: 'query' },
    description: 'Filter reviews by publication status',
  }),
  rating: z.coerce
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .openapi({
      param: { name: 'rating', in: 'query' },
      description: 'Filter reviews by star rating (1..5)',
    }),
  q: SearchQueryParamSchema,
  status: StatusFilterQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAdminReviewsQuery = z.infer<typeof ListAdminReviewsQuerySchema>;

const MAX_REVIEW_IMAGES = 5;

const ReviewImageUrlsInputSchema = z
  .array(ReviewImageUrlSchema)
  .max(MAX_REVIEW_IMAGES, `A review may attach at most ${MAX_REVIEW_IMAGES} images`)
  .refine((urls) => new Set(urls).size === urls.length, {
    message: 'Duplicate image URLs are not allowed',
  });

export const CreateProductReviewBodySchema = z
  .strictObject({
    rating: z.number().int().min(1).max(5).openapi({ example: 5 }),
    comment: z.string().trim().max(2_000).nullable().optional(),
    imageUrls: ReviewImageUrlsInputSchema.optional().openapi({
      description:
        'Optional array of up to 5 verified image URLs uploaded via `POST /v1/media/reviews/upload-url` and completed via `POST /v1/media/reviews/{id}/complete`.',
    }),
    orderId: z.uuid().nullable().optional().openapi({
      description:
        'Optional completed order UUID belonging to the authenticated user that contains this product (grants verifiedPurchase: true).',
    }),
  })
  .openapi('CreateProductReviewBody');

export type CreateProductReviewBody = z.infer<typeof CreateProductReviewBodySchema>;

export const UpdateOwnReviewBodySchema = z
  .strictObject({
    rating: z.number().int().min(1).max(5).optional().openapi({ example: 4 }),
    comment: z.string().trim().max(2_000).nullable().optional(),
    imageUrls: ReviewImageUrlsInputSchema.optional().openapi({
      description: 'Replace attached review image URLs (pass `[]` to remove all images).',
    }),
  })
  .refine(
    (body) =>
      body.rating !== undefined || body.comment !== undefined || body.imageUrls !== undefined,
    {
      message: 'Provide at least one of rating, comment, or imageUrls',
    },
  )
  .openapi('UpdateOwnReviewBody');

export type UpdateOwnReviewBody = z.infer<typeof UpdateOwnReviewBodySchema>;

export const ModerateReviewBodySchema = z
  .strictObject({
    isPublished: z.boolean().optional(),
    isActive: z.boolean().optional(),
    status: RecordStatusSchema.optional(),
  })
  .refine(
    (body) =>
      body.isPublished !== undefined || body.isActive !== undefined || body.status !== undefined,
    {
      message: 'Provide at least one of isPublished, isActive, or status',
    },
  )
  .openapi('ModerateReviewBody');

export type ModerateReviewBody = z.infer<typeof ModerateReviewBodySchema>;

export const ReviewIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
  }),
});

export const ProductReviewDetailParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    description: 'Product UUIDv7',
  }),
  reviewId: z.uuid().openapi({
    param: { name: 'reviewId', in: 'path' },
    description: 'Review UUIDv7',
  }),
});

export const ProductReviewEnvelopeSchema = createSuccessEnvelopeSchema(
  ProductReviewSchema,
  'ProductReviewEnvelope',
);

export const ProductReviewCursorPageSchema = createCursorPageSchema(
  ProductReviewSchema,
  'ProductReviewCursorPage',
);

export const BulkModerateReviewsBodySchema = createBulkUpdateBodySchema(
  ModerateReviewBodySchema,
  'BulkModerateReviewsBody',
);

export type BulkModerateReviewsBody = z.infer<typeof BulkModerateReviewsBodySchema>;
