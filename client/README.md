# Frontend request patterns (TanStack Query)

Target: `https://project-1-production-a71136e5.up.railway.app`

This deployment is `NODE_ENV=development` with no Redis. Rate limits are in-memory
and **not shared across instances**, so keep request volume modest.

## API facts to design against

| Behavior                             | Value                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| Success envelope                     | `{ success, message, data, meta }`                                            |
| Cursor pagination                    | `meta.mode === 'cursor'`, `meta.nextCursor`, `meta.hasMore`, `meta.limit`     |
| Access token lifetime                | 900 seconds (`data.tokens.expiresIn`)                                         |
| Global rate limit                    | 100 requests / 60 s, `RateLimit-*` headers, `Retry-After` on 429              |
| `GET /v1/products`                   | `Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=300` |
| `GET /v1/categories`, `/v1/articles` | `max-age=300`                                                                 |
| `GET /v1/regions*`                   | `max-age=3600`                                                                |
| Conditional requests                 | Weak `ETag`; `If-None-Match` returns `304 Not Modified`                       |

Do **not** set `cache: 'no-store'` in `fetch` — the browser then cannot send
`If-None-Match` and the API's ETags become useless. TanStack Query's in-memory
cache is the first layer; the browser HTTP cache is the second.

## Query client

```ts
import { QueryClient } from '@tanstack/react-query';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Match the API's max-age so a mounted query does not refetch on every render.
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry(failureCount, error) {
        if (!(error instanceof HttpError)) return failureCount < 2;
        // Never retry permanent 4xx; do retry 408/429 and 5xx.
        if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
          return false;
        }
        return failureCount < 2;
      },
      retryDelay(attempt, error) {
        if (error instanceof HttpError && error.retryAfterMs !== undefined) {
          return Math.min(error.retryAfterMs, 30_000);
        }
        return Math.min(1_000 * 2 ** attempt, 15_000) + Math.random() * 250;
      },
    },
    mutations: { retry: false },
  },
});
```

## Typed fetch wrapper

```ts
const BASE = 'https://project-1-production-a71136e5.up.railway.app';

export interface Envelope<T> {
  success: boolean;
  message: string;
  data: T;
  meta?: {
    mode?: 'cursor' | 'offset';
    nextCursor?: string | null;
    hasMore?: boolean;
    limit?: number;
  };
}

export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<Envelope<T>> {
  const response = await fetch(`${BASE}${path}`, {
    headers: { Accept: 'application/json' },
    signal,
  });
  if (!response.ok) {
    const retryAfter = response.headers.get('Retry-After');
    throw new HttpError(
      response.status,
      await response.text(),
      retryAfter === null ? undefined : Number(retryAfter) * 1_000,
    );
  }
  return (await response.json()) as Envelope<T>;
}
```

Pass TanStack's `signal` through so navigating away cancels in-flight work.

## Cursor pagination

```ts
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';

export const productKeys = {
  all: ['products'] as const,
  list: (filters: Record<string, string | number | boolean>) =>
    [...productKeys.all, 'list', filters] as const,
};

function toStrings(filters: Record<string, string | number | boolean>): Record<string, string> {
  return Object.fromEntries(Object.entries(filters).map(([key, value]) => [key, String(value)]));
}

export function useProducts(filters: Record<string, string | number | boolean>) {
  return useInfiniteQuery({
    queryKey: productKeys.list(filters),
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: '24', ...toStrings(filters) });
      if (pageParam !== undefined) params.set('cursor', pageParam);
      return apiGet<Product[]>('/v1/products?' + params.toString(), signal);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.meta?.hasMore === true ? (lastPage.meta.nextCursor ?? undefined) : undefined,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
}
```

`placeholderData: keepPreviousData` keeps the old list on screen while filters
change — no loading flash and no duplicate request storm.

## Rules of thumb

- **Debounce search inputs** (250–300 ms) and disable the query while the term is
  empty. One `q` request per keystroke will hit the 100/60 s limit quickly.
- Use resource-specific `staleTime`: products 60 s, categories/articles 300 s,
  regions 3600 s. Do not poll; invalidate after a mutation instead.
- After an admin write, call `queryClient.invalidateQueries({ queryKey: productKeys.all })`
  rather than refetching every observer manually.
- Keep the access token in memory and refresh via `POST /v1/auth/refresh` shortly
  before `expiresIn`; never put it in `localStorage`.
- Do not retry 401/403/404/422. Do retry 408/429/5xx with the backoff above.

## Bulk product image upload (browser WebP conversion)

Use `uploadImages` from `client/image-uploader.ts` when adding or editing a product. It converts every selected image (JPEG/PNG/AVIF/WebP) to compressed WebP in the browser, uploads up to 20 files in parallel directly to Supabase Storage via the existing signed-URL endpoints, preserves selection order, and isolates per-file failures:

```ts
import { uploadImages } from './image-uploader';

const { mediaItems, failed } = await uploadImages({
  apiBaseUrl: BASE,
  accessToken,
  files: inputElement.files!, // FileList or File[] (max 20)
  folder: 'products',
  concurrency: 4,
  onProgress: ({ completed, total }) => setProgress(`${completed}/${total}`),
});

// Create product: pass `media: mediaItems`
// Edit product: append to existing media: `media: [...existingMedia, ...mediaItems]`
```
