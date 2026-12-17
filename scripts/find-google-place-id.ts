/**
 * One-off utility to resolve the Google Places API (New v1) `ChIJ...` Place ID
 * for the store location (`Gudang 29 - Tsuzumi japan technology`).
 *
 * Usage:
 *   GOOGLE_PLACES_API_KEY=<your-key> bun run scripts/find-google-place-id.ts
 *   GOOGLE_PLACES_API_KEY=<your-key> bun run scripts/find-google-place-id.ts "Custom search query"
 */
import { z } from 'zod';

const DEFAULT_QUERY = 'Gudang 29 - Tsuzumi japan technology';
const LOCATION_BIAS = {
  circle: {
    center: { latitude: -6.1864293, longitude: 106.6583393 },
    radius: 500,
  },
};

const SearchResponseSchema = z.object({
  places: z
    .array(
      z.object({
        id: z.string(),
        displayName: z.object({ text: z.string() }).optional(),
        formattedAddress: z.string().optional(),
        rating: z.number().optional(),
        userRatingCount: z.number().optional(),
        googleMapsUri: z.string().optional(),
      }),
    )
    .default([]),
});

async function main(): Promise<void> {
  const apiKey = process.env['GOOGLE_PLACES_API_KEY'];
  if (apiKey === undefined || apiKey.trim().length < 10) {
    console.error('Missing GOOGLE_PLACES_API_KEY in environment.');
    process.exit(1);
  }

  const query = process.argv[2]?.trim() || DEFAULT_QUERY;
  const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask':
        'places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.googleMapsUri',
    },
    body: JSON.stringify({
      textQuery: query,
      locationBias: LOCATION_BIAS,
      maxResultCount: 5,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    console.error(`Google Places searchText failed with HTTP ${response.status}`);
    process.exit(1);
  }

  const parsed = SearchResponseSchema.safeParse(await response.json());
  if (!parsed.success || parsed.data.places.length === 0) {
    console.error('No matching Google Places found.');
    process.exit(1);
  }

  for (const place of parsed.data.places) {
    console.log(
      JSON.stringify(
        {
          placeId: place.id,
          name: place.displayName?.text ?? null,
          address: place.formattedAddress ?? null,
          rating: place.rating ?? null,
          total: place.userRatingCount ?? null,
          mapsUri: place.googleMapsUri ?? null,
        },
        null,
        2,
      ),
    );
  }
}

await main();
