export const GOOGLE_REVIEWS_LANGUAGES = ['id', 'en'] as const;
export type GoogleReviewsLanguage = (typeof GOOGLE_REVIEWS_LANGUAGES)[number];

export interface GooglePlaceReview {
  readonly author: string;
  readonly photo: string | null;
  readonly link: string | null;
  readonly rating: number;
  readonly text: string;
  readonly when: string;
  readonly publishTime: string | null;
  readonly originalLanguageCode: string | null;
}

export interface GooglePlaceSnapshot {
  readonly placeName: string | null;
  readonly rating: number | null;
  readonly total: number;
  readonly mapsUri: string | null;
  readonly languageCode: GoogleReviewsLanguage;
  readonly reviews: readonly GooglePlaceReview[];
}

export interface CachedGoogleReviewsEntry {
  readonly fetchedAtMs: number;
  readonly snapshot: GooglePlaceSnapshot;
}

export interface GooglePlacesClient {
  readonly placeId: string | null;
  isConfigured(): boolean;
  fetchPlaceReviews(languageCode: GoogleReviewsLanguage): Promise<GooglePlaceSnapshot>;
}

export interface GoogleReviewsCache {
  get(
    placeId: string,
    languageCode: GoogleReviewsLanguage,
  ): Promise<CachedGoogleReviewsEntry | null>;
  set(
    placeId: string,
    languageCode: GoogleReviewsLanguage,
    entry: CachedGoogleReviewsEntry,
    ttlSec: number,
  ): Promise<void>;
}
