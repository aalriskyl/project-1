import { RedisClient } from 'bun';
import { env } from '@/config/env.ts';
import { logger } from '@/lib/logging/logger.ts';

export interface RedisCommandClient {
  send(command: string, args: string[]): Promise<unknown>;
}

export interface ManagedRedisClient extends RedisCommandClient {
  close(): Promise<void> | void;
}

const REDIS_CONNECT_TIMEOUT_MS = 2_000;
const REDIS_COMMAND_TIMEOUT_MS = 1_000;
const MIN_RECONNECT_INTERVAL_MS = 1_000;
const BASE_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 30_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createManagedRedisClient(
  url: string,
  commandTimeoutMs: number = REDIS_COMMAND_TIMEOUT_MS,
): ManagedRedisClient {
  const raw = new RedisClient(url, {
    connectionTimeout: REDIS_CONNECT_TIMEOUT_MS,
    maxRetries: 3,
    enableOfflineQueue: false,
  });

  let closing = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectPromise: Promise<void> | undefined;
  let lastReconnectAttemptAt = 0;

  function clearReconnectTimer(): void {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  }

  function scheduleReconnect(): void {
    if (closing || reconnectTimer !== undefined) {
      return;
    }
    const delayMs = Math.min(
      MAX_RECONNECT_DELAY_MS,
      BASE_RECONNECT_DELAY_MS * 2 ** Math.min(reconnectAttempt, 6),
    );
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void ensureConnected().catch((err: unknown) => {
        logger.debug({ err }, 'scheduled redis reconnect attempt failed');
      });
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function ensureConnected(): Promise<void> {
    if (closing) {
      throw new Error('Redis client is closing');
    }
    if (raw.connected) {
      return;
    }
    if (reconnectPromise !== undefined) {
      return reconnectPromise;
    }
    if (Date.now() - lastReconnectAttemptAt < MIN_RECONNECT_INTERVAL_MS) {
      throw new Error('Redis reconnecting');
    }

    lastReconnectAttemptAt = Date.now();
    reconnectAttempt += 1;
    reconnectPromise = (async () => {
      try {
        await raw.connect();
      } catch (err) {
        scheduleReconnect();
        throw err;
      } finally {
        reconnectPromise = undefined;
      }
    })();

    return reconnectPromise;
  }

  raw.onconnect = () => {
    reconnectAttempt = 0;
    clearReconnectTimer();
  };

  raw.onclose = () => {
    if (!closing) {
      scheduleReconnect();
    }
  };

  return {
    async send(command: string, args: string[]): Promise<unknown> {
      if (!raw.connected) {
        await ensureConnected();
      }
      const pending = raw.send(command, args);
      // Attach a noop rejection handler so a late rejection after timeout cannot trigger unhandledRejection.
      pending.catch(() => {});
      return withTimeout(pending, commandTimeoutMs, `Redis ${command} timed out`);
    },

    close(): void {
      closing = true;
      clearReconnectTimer();
      raw.close();
    },
  };
}

export const redisClient: ManagedRedisClient | undefined =
  env.REDIS_URL === undefined ? undefined : createManagedRedisClient(env.REDIS_URL);

/**
 * Verifies Redis connectivity via `PING` within `timeoutMs`. Returns `true`
 * when Redis is not configured (development fallback), or when `PING` replies `PONG`.
 */
export async function checkRedisReadiness(
  client: RedisCommandClient | undefined = redisClient,
  timeoutMs: number = REDIS_CONNECT_TIMEOUT_MS,
): Promise<boolean> {
  if (client === undefined) {
    return true;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pingPromise = client.send('PING', []).catch(() => undefined);
    const reply = await Promise.race([
      pingPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Redis readiness check timed out'));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return reply === 'PONG';
  } catch {
    return false;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function closeRedis(): Promise<void> {
  await redisClient?.close();
}
