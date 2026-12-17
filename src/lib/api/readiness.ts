import { logger } from '@/lib/logging/logger.ts';

const DEFAULT_READINESS_CACHE_TTL_MS = 2_000;

export interface ReadinessCheckOptions {
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Only the database gates readiness. Rate limiting and caching fall back to in-process
 * behaviour without Redis, so failing the probe would turn a degraded cache into an outage.
 *
 * Concurrent callers share a single in-flight probe and reuse the last result for a short
 * window so unthrottled `/ready` bursts cannot exhaust the Postgres connection pool.
 */
export function createReadinessCheck(
  checkDatabase: () => Promise<boolean>,
  checkCache: () => Promise<boolean>,
  options: ReadinessCheckOptions = {},
): () => Promise<boolean> {
  const cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_READINESS_CACHE_TTL_MS);
  const now = options.now ?? (() => Date.now());
  let cachedResult: { readonly ready: boolean; readonly expiresAt: number } | null = null;
  let inFlight: Promise<boolean> | null = null;

  return () => {
    const currentMs = now();
    if (cacheTtlMs > 0 && cachedResult !== null && currentMs < cachedResult.expiresAt) {
      return Promise.resolve(cachedResult.ready);
    }
    if (inFlight !== null) {
      return inFlight;
    }

    inFlight = (async () => {
      try {
        const [databaseOk, cacheOk] = await Promise.all([checkDatabase(), checkCache()]);
        if (!cacheOk) {
          logger.warn('redis is unreachable; serving in degraded mode');
        }
        if (cacheTtlMs > 0) {
          cachedResult = { ready: databaseOk, expiresAt: now() + cacheTtlMs };
        }
        return databaseOk;
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  };
}
