import { logger } from '@/lib/logging/logger.ts';

/**
 * Only the database gates readiness. Rate limiting and caching fall back to in-process
 * behaviour without Redis, so failing the probe would turn a degraded cache into an outage.
 */
export function createReadinessCheck(
  checkDatabase: () => Promise<boolean>,
  checkCache: () => Promise<boolean>,
): () => Promise<boolean> {
  return async () => {
    const [databaseOk, cacheOk] = await Promise.all([checkDatabase(), checkCache()]);
    if (!cacheOk) {
      logger.warn('redis is unreachable; serving in degraded mode');
    }
    return databaseOk;
  };
}
