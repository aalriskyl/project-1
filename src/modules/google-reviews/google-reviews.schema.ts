import { z } from '@hono/zod-openapi';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { GOOGLE_REVIEWS_LANGUAGES } from '@/types/google-reviews.types.ts';

export const GoogleReviewsLangSchema = z.enum(GOOGLE_REVIEWS_LANGUAGES).openapi({
  description: 'Preferred display language for Google Maps reviews (`id` or `en`).',
  example: 'id',
});

export const GetGoogleReviewsQuerySchema = z.object({
  lang: GoogleReviewsLangSchema.default('id'),
  minRating: z.coerce.number().int().min(1).max(5).optional().openapi({
    description: 'Filter returned reviews to those with rating >= minRating (1-5).',
    example: 4,
  }),
});

export type GetGoogleReviewsQuery = z.infer<typeof GetGoogleReviewsQuerySchema>;

export const RefreshGoogleReviewsBodySchema = z
  .object({
    lang: GoogleReviewsLangSchema.default('id'),
  })
  .strict();

export type RefreshGoogleReviewsBody = z.infer<typeof RefreshGoogleReviewsBodySchema>;

export const GoogleReviewItemSchema = z
  .object({
    author: z.string().openapi({ example: 'Budi Santoso' }),
    photo: z
      .string()
      .nullable()
      .openapi({ example: 'https://lh3.googleusercontent.com/a/example' }),
    link: z.string().nullable().openapi({ example: 'https://www.google.com/maps/reviews/example' }),
    rating: z.number().int().min(1).max(5).openapi({ example: 5 }),
    text: z.string().openapi({ example: 'Pelayanan sangat cepat dan ramah.' }),
    when: z.string().openapi({ example: '2 months ago' }),
    publishTime: z.string().nullable().openapi({ example: '2026-09-12T08:15:30Z' }),
    originalLanguageCode: z.string().nullable().openapi({ example: 'id' }),
  })
  .openapi('GoogleReviewItem');

export const GoogleReviewsDataSchema = z
  .object({
    placeName: z.string().nullable().openapi({ example: 'Gudang 29 - Tsuzumi japan technology' }),
    rating: z.number().min(0).max(5).nullable().openapi({ example: 4.9 }),
    total: z.number().int().min(0).openapi({ example: 312 }),
    mapsUri: z
      .string()
      .nullable()
      .openapi({ example: 'https://maps.app.goo.gl/fUCZMJQwQpxb8aGf8' }),
    languageCode: GoogleReviewsLangSchema,
    fetchedAt: z.iso.datetime().openapi({ example: '2026-12-17T08:00:00.000Z' }),
    stale: z.boolean().openapi({ example: false }),
    reviews: z.array(GoogleReviewItemSchema),
  })
  .openapi('GoogleReviewsData');

export type GoogleReviewsData = z.infer<typeof GoogleReviewsDataSchema>;

export const GoogleReviewsEnvelopeSchema = createSuccessEnvelopeSchema(
  GoogleReviewsDataSchema,
  'GoogleReviewsResponse',
);
