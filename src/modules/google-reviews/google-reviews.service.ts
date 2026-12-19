import { logger } from '@/lib/logging/logger.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  GetGoogleReviewsQuery,
  GoogleReviewsData,
} from '@/modules/google-reviews/google-reviews.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type {
  CachedGoogleReviewsEntry,
  GooglePlacesClient,
  GoogleReviewsCache,
  GoogleReviewsLanguage,
} from '@/types/google-reviews.types.ts';

const DEFAULT_FRESH_TTL_SEC = 3_600;
const DEFAULT_STALE_TTL_SEC = 86_400;
const FAILURE_COOLDOWN_MS = 30_000;

export interface GoogleReviewsService {
  getReviews(query: GetGoogleReviewsQuery): Promise<GoogleReviewsData>;
  refreshReviews(actor: AuthUser, lang: GoogleReviewsLanguage): Promise<GoogleReviewsData>;
}

export interface CreateGoogleReviewsServiceOptions {
  readonly placesClient: GooglePlacesClient;
  readonly cache: GoogleReviewsCache;
  readonly freshTtlSec?: number;
  readonly staleTtlSec?: number;
  readonly revalidator?: RevalidateNotifier;
  readonly auditRecorder?: AuditLogRecorder;
  readonly now?: () => number;
}

function toResponse(
  entry: CachedGoogleReviewsEntry,
  options: { readonly stale: boolean; readonly minRating?: number | undefined },
): GoogleReviewsData {
  const { snapshot, fetchedAtMs } = entry;
  const minRating = options.minRating;
  const reviews =
    minRating !== undefined
      ? snapshot.reviews.filter((review) => review.rating >= minRating)
      : [...snapshot.reviews];

  return {
    placeName: snapshot.placeName,
    rating: snapshot.rating,
    total: snapshot.total,
    mapsUri: snapshot.mapsUri,
    languageCode: snapshot.languageCode,
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    stale: options.stale,
    reviews: reviews.map((review) => ({ ...review })),
  };
}

export function createGoogleReviewsService(
  options: CreateGoogleReviewsServiceOptions,
): GoogleReviewsService {
  const { placesClient, cache } = options;
  const freshTtlMs = (options.freshTtlSec ?? DEFAULT_FRESH_TTL_SEC) * 1_000;
  const staleTtlSec = Math.max(
    options.freshTtlSec ?? DEFAULT_FRESH_TTL_SEC,
    options.staleTtlSec ?? DEFAULT_STALE_TTL_SEC,
  );
  const revalidator = options.revalidator ?? revalidateNotifier;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;
  const now = options.now ?? (() => Date.now());

  // Coalesce concurrent upstream calls per language so cache expiration never stampedes Google API.
  const inFlightFetches = new Map<GoogleReviewsLanguage, Promise<CachedGoogleReviewsEntry>>();
  // Short negative-cache cooldown on cold upstream errors so outages don't hammer Google Places.
  const failureCooldownUntil = new Map<GoogleReviewsLanguage, number>();

  function requirePlaceId(): string {
    if (!placesClient.isConfigured() || placesClient.placeId === null) {
      throw new ServiceUnavailableError(
        'Google Maps reviews are not configured',
        'GOOGLE_REVIEWS_NOT_CONFIGURED',
      );
    }
    return placesClient.placeId;
  }

  async function fetchAndStore(
    placeId: string,
    lang: GoogleReviewsLanguage,
  ): Promise<CachedGoogleReviewsEntry> {
    const existing = inFlightFetches.get(lang);
    if (existing !== undefined) {
      return existing;
    }

    const promise = (async () => {
      const snapshot = await placesClient.fetchPlaceReviews(lang);
      const entry: CachedGoogleReviewsEntry = {
        fetchedAtMs: now(),
        snapshot,
      };
      await cache.set(placeId, lang, entry, staleTtlSec);
      return entry;
    })().finally(() => {
      inFlightFetches.delete(lang);
    });

    inFlightFetches.set(lang, promise);
    return promise;
  }

  return {
    async getReviews(query: GetGoogleReviewsQuery): Promise<GoogleReviewsData> {
      const placeId = requirePlaceId();
      const lang = query.lang;
      const cached = await cache.get(placeId, lang);

      if (cached !== null && now() - cached.fetchedAtMs <= freshTtlMs) {
        return toResponse(cached, { stale: false, minRating: query.minRating });
      }

      if (cached === null) {
        const cooldownUntil = failureCooldownUntil.get(lang);
        if (cooldownUntil !== undefined && now() < cooldownUntil) {
          throw new ServiceUnavailableError(
            'Google Maps reviews are temporarily unavailable',
            'GOOGLE_REVIEWS_UNAVAILABLE',
          );
        }
      }

      try {
        const fresh = await fetchAndStore(placeId, lang);
        failureCooldownUntil.delete(lang);
        return toResponse(fresh, { stale: false, minRating: query.minRating });
      } catch (err: unknown) {
        if (cached !== null) {
          logger.warn(
            { err, languageCode: lang, fetchedAt: new Date(cached.fetchedAtMs).toISOString() },
            'serving stale google reviews snapshot after upstream error',
          );
          return toResponse(cached, { stale: true, minRating: query.minRating });
        }
        failureCooldownUntil.set(lang, now() + FAILURE_COOLDOWN_MS);
        throw err;
      }
    },

    async refreshReviews(actor: AuthUser, lang: GoogleReviewsLanguage): Promise<GoogleReviewsData> {
      assertAdminUser(actor);
      const placeId = requirePlaceId();

      // Fetch directly (bypassing fresh TTL); if this fails, existing stale cache remains intact.
      const fresh = await fetchAndStore(placeId, lang);

      await revalidator.notify(['google-reviews']);
      await auditRecorder.record({
        actor,
        action: 'refresh',
        resource: 'google_reviews',
        resourceLabel: fresh.snapshot.placeName ?? placeId,
        metadata: {
          languageCode: lang,
          rating: fresh.snapshot.rating,
          total: fresh.snapshot.total,
          reviewCount: fresh.snapshot.reviews.length,
        },
      });

      return toResponse(fresh, { stale: false });
    },
  };
}
