import { env } from '@/config/env.ts';
import { type ResponseCache, responseCache } from '@/lib/cache/cache.ts';
import { logger } from '@/lib/logging/logger.ts';

export interface RevalidateNotifier {
  notify(tags: readonly string[]): Promise<void>;
}

export interface NextJsRevalidateConfig {
  readonly url?: string;
  readonly secret?: string;
  readonly timeoutMs?: number;
}

const REVALIDATE_TIMEOUT_MS = 3_000;
const MAX_IN_FLIGHT_REVALIDATES = 20;
const inFlightRevalidateRequests = new Set<Promise<void>>();

/**
 * Waits for in-flight outbound revalidation webhooks to finish during shutdown,
 * bounded by `timeoutMs`.
 */
export async function drainRevalidateRequests(timeoutMs: number = 3_000): Promise<void> {
  if (inFlightRevalidateRequests.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...inFlightRevalidateRequests]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Non-blocking webhook notifier that triggers Next.js `revalidateTag(...)` when
 * catalog, product, or SEO article records are mutated by an admin.
 */
export function createNextJsRevalidateNotifier(
  config: NextJsRevalidateConfig = {
    ...(env.NEXTJS_REVALIDATE_URL !== undefined ? { url: env.NEXTJS_REVALIDATE_URL } : {}),
    ...(env.NEXTJS_REVALIDATE_SECRET !== undefined ? { secret: env.NEXTJS_REVALIDATE_SECRET } : {}),
  },
): RevalidateNotifier {
  return {
    notify(tags: readonly string[]): Promise<void> {
      const uniqueTags = [...new Set(tags.filter((tag) => tag.length > 0))];
      if (config.url === undefined || uniqueTags.length === 0) {
        return Promise.resolve();
      }
      if (inFlightRevalidateRequests.size >= MAX_IN_FLIGHT_REVALIDATES) {
        logger.warn(
          { inFlight: inFlightRevalidateRequests.size, tags: uniqueTags },
          'dropping nextjs revalidate webhook; too many in-flight requests',
        );
        return Promise.resolve();
      }

      const targetUrl = config.url;
      const timeoutMs = config.timeoutMs ?? REVALIDATE_TIMEOUT_MS;

      // The external webhook is deliberately non-blocking; only local cache invalidation
      // is awaited by callers so read-after-write never observes stale API responses.
      const request = fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.secret !== undefined ? { 'X-Revalidate-Secret': config.secret } : {}),
        },
        body: JSON.stringify({ tags: uniqueTags }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
        .then(async (res) => {
          await res.body?.cancel();
          if (!res.ok) {
            logger.warn(
              { status: res.status, tags: uniqueTags },
              'nextjs revalidate webhook returned non-2xx status',
            );
          }
        })
        .catch((err: unknown) => {
          logger.warn({ err, tags: uniqueTags }, 'nextjs revalidate webhook request failed');
        })
        .finally(() => {
          inFlightRevalidateRequests.delete(request);
        });
      inFlightRevalidateRequests.add(request);
      return Promise.resolve();
    },
  };
}

export function createCompositeRevalidateNotifier(
  notifiers: readonly RevalidateNotifier[],
): RevalidateNotifier {
  return {
    async notify(tags: readonly string[]): Promise<void> {
      await Promise.all(notifiers.map((notifier) => notifier.notify(tags)));
    },
  };
}

export function createCacheInvalidatingNotifier(cache: ResponseCache): RevalidateNotifier {
  return {
    notify(tags: readonly string[]): Promise<void> {
      return cache.invalidateTags(tags);
    },
  };
}

export const revalidateNotifier: RevalidateNotifier = createCompositeRevalidateNotifier([
  createCacheInvalidatingNotifier(responseCache),
  createNextJsRevalidateNotifier(),
]);
