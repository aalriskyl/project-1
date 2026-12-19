import { z } from 'zod';
import { env } from '@/config/env.ts';
import { logger } from '@/lib/logging/logger.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import type {
  GooglePlaceReview,
  GooglePlaceSnapshot,
  GooglePlacesClient,
  GoogleReviewsLanguage,
} from '@/types/google-reviews.types.ts';

const GOOGLE_PLACES_BASE_URL = 'https://places.googleapis.com/v1/places';
const GOOGLE_PLACES_FIELD_MASK = 'id,displayName,rating,userRatingCount,googleMapsUri,reviews';
const GOOGLE_PLACES_TIMEOUT_MS = 5_000;

const LocalizedTextSchema = z.object({
  text: z.string(),
  languageCode: z.string().optional(),
});

const AuthorAttributionSchema = z.object({
  displayName: z.string().optional(),
  uri: z.string().optional(),
  photoUri: z.string().optional(),
});

const RawGoogleReviewSchema = z.object({
  name: z.string().optional(),
  relativePublishTimeDescription: z.string().optional(),
  rating: z.number().int().min(1).max(5),
  text: LocalizedTextSchema.optional(),
  originalText: LocalizedTextSchema.optional(),
  authorAttribution: AuthorAttributionSchema.optional(),
  publishTime: z.string().optional(),
  googleMapsUri: z.string().optional(),
});

const GooglePlaceDetailsResponseSchema = z.object({
  id: z.string().optional(),
  displayName: LocalizedTextSchema.optional(),
  rating: z.number().min(0).max(5).optional(),
  userRatingCount: z.number().int().min(0).optional(),
  googleMapsUri: z.string().optional(),
  reviews: z.array(RawGoogleReviewSchema).optional(),
});

export type GooglePlacesFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CreateGooglePlacesClientOptions {
  readonly apiKey?: string | undefined;
  readonly placeId?: string | undefined;
  readonly fallbackMapsUrl?: string | undefined;
  readonly fetchImpl?: GooglePlacesFetch;
  readonly timeoutMs?: number;
}

export function sanitizeHttpsUrl(raw: string | undefined | null): string | null {
  if (raw === undefined || raw === null || raw.length === 0 || raw.length > 2_048) {
    return null;
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (raw.charCodeAt(i) <= 31 || raw.charCodeAt(i) === 127) {
      return null;
    }
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeReview(
  raw: z.infer<typeof RawGoogleReviewSchema>,
  fallbackMapsUri: string | null,
): GooglePlaceReview {
  const safePhoto = sanitizeHttpsUrl(raw.authorAttribution?.photoUri);
  const safeLink =
    sanitizeHttpsUrl(raw.googleMapsUri) ??
    sanitizeHttpsUrl(raw.authorAttribution?.uri) ??
    fallbackMapsUri;
  return {
    author: raw.authorAttribution?.displayName?.trim() || 'Google User',
    photo: safePhoto,
    link: safeLink,
    rating: raw.rating,
    text: raw.text?.text ?? raw.originalText?.text ?? '',
    when: raw.relativePublishTimeDescription ?? '',
    publishTime: raw.publishTime ?? null,
    originalLanguageCode: raw.originalText?.languageCode ?? raw.text?.languageCode ?? null,
  };
}

export function createGooglePlacesClient(
  options: CreateGooglePlacesClientOptions = {},
): GooglePlacesClient {
  const apiKey = 'apiKey' in options ? options.apiKey : env.GOOGLE_PLACES_API_KEY;
  const placeId = 'placeId' in options ? options.placeId : env.GOOGLE_PLACES_PLACE_ID;
  const fallbackMapsUrl =
    'fallbackMapsUrl' in options ? options.fallbackMapsUrl : env.GOOGLE_PLACES_MAPS_URL;
  const http = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? GOOGLE_PLACES_TIMEOUT_MS;

  return {
    placeId: placeId ?? null,

    isConfigured(): boolean {
      return apiKey !== undefined && placeId !== undefined;
    },

    async fetchPlaceReviews(languageCode: GoogleReviewsLanguage): Promise<GooglePlaceSnapshot> {
      if (apiKey === undefined || placeId === undefined) {
        throw new ServiceUnavailableError(
          'Google Maps reviews are not configured',
          'GOOGLE_REVIEWS_NOT_CONFIGURED',
        );
      }

      const url = `${GOOGLE_PLACES_BASE_URL}/${encodeURIComponent(placeId)}?languageCode=${encodeURIComponent(languageCode)}`;
      let response: Response;
      try {
        response = await http(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': GOOGLE_PLACES_FIELD_MASK,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err: unknown) {
        logger.warn({ err, languageCode }, 'google places request failed');
        throw new ServiceUnavailableError(
          'Google Maps reviews are temporarily unavailable',
          'GOOGLE_REVIEWS_UNAVAILABLE',
        );
      }

      if (!response.ok) {
        const status = response.status;
        await response.body?.cancel();
        logger.warn({ status, languageCode }, 'google places upstream returned non-2xx status');
        throw new ServiceUnavailableError(
          'Google Maps reviews are temporarily unavailable',
          'GOOGLE_REVIEWS_UNAVAILABLE',
        );
      }

      const rawJson: unknown = await response.json().catch(() => null);
      const parsed = GooglePlaceDetailsResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        logger.warn(
          { languageCode, issueCount: parsed.error.issues.length },
          'google places upstream returned unexpected payload shape',
        );
        throw new ServiceUnavailableError(
          'Google Maps reviews are temporarily unavailable',
          'GOOGLE_REVIEWS_UNAVAILABLE',
        );
      }

      const data = parsed.data;
      const mapsUri = sanitizeHttpsUrl(data.googleMapsUri) ?? sanitizeHttpsUrl(fallbackMapsUrl);

      return {
        placeName: data.displayName?.text ?? null,
        rating: data.rating ?? null,
        total: data.userRatingCount ?? 0,
        mapsUri,
        languageCode,
        reviews: (data.reviews ?? []).map((review) => normalizeReview(review, mapsUri)),
      };
    },
  };
}
