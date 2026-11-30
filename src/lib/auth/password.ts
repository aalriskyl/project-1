import { ServiceUnavailableError } from '@/lib/shared/errors.ts';

const ARGON2_MEMORY_COST_KIB = 65_536; // 64 MiB
const ARGON2_TIME_COST = 2;
// Bound concurrent 64 MiB Argon2id jobs so distributed bursts cannot OOM the process.
const MAX_CONCURRENT_ARGON2 = 4;
const MAX_ARGON2_QUEUE = 64;
const ARGON2_QUEUE_TIMEOUT_MS = 5_000;

interface QueueWaiter {
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createConcurrencySemaphore(
  maxConcurrent: number,
  maxQueue: number,
  queueTimeoutMs: number,
): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: QueueWaiter[] = [];

  return async function withSlot<T>(work: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      if (queue.length >= maxQueue) {
        throw new ServiceUnavailableError(
          'Authentication service is busy; please retry shortly',
          'SERVICE_UNAVAILABLE',
        );
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: QueueWaiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = queue.indexOf(waiter);
            if (idx !== -1) queue.splice(idx, 1);
            reject(
              new ServiceUnavailableError(
                'Authentication service is busy; please retry shortly',
                'SERVICE_UNAVAILABLE',
              ),
            );
          }, queueTimeoutMs),
        };
        waiter.timer.unref?.();
        queue.push(waiter);
      });
    } else {
      active += 1;
    }

    try {
      return await work();
    } finally {
      // Transfer slot ownership directly so arriving callers cannot double-claim
      // the slot between Promise resolution and microtask resumption.
      const next = queue.shift();
      if (next !== undefined) {
        clearTimeout(next.timer);
        next.resolve();
      } else {
        active -= 1;
      }
    }
  };
}

const withArgon2Slot = createConcurrencySemaphore(
  MAX_CONCURRENT_ARGON2,
  MAX_ARGON2_QUEUE,
  ARGON2_QUEUE_TIMEOUT_MS,
);

let cachedDummyHashPromise: Promise<string> | undefined;

function getDummyHash(): Promise<string> {
  if (cachedDummyHashPromise === undefined) {
    cachedDummyHashPromise = hashPassword('dummy-password-for-constant-time-auth-check').catch(
      (err: unknown) => {
        cachedDummyHashPromise = undefined;
        throw err;
      },
    );
  }
  return cachedDummyHashPromise;
}

/**
 * Hashes a plaintext password using Bun's native Argon2id implementation.
 */
export async function hashPassword(plainPassword: string): Promise<string> {
  return withArgon2Slot(() =>
    Bun.password.hash(plainPassword, {
      algorithm: 'argon2id',
      memoryCost: ARGON2_MEMORY_COST_KIB,
      timeCost: ARGON2_TIME_COST,
    }),
  );
}

/**
 * Verifies a plaintext password against an Argon2id hash.
 */
export async function verifyPassword(
  plainPassword: string,
  passwordHash: string,
): Promise<boolean> {
  return withArgon2Slot(() => Bun.password.verify(plainPassword, passwordHash));
}

/**
 * Runs a full Argon2id verification against a dummy hash when an account does not exist
 * so login latency does not leak account existence.
 */
export async function verifyAgainstDummyPassword(plainPassword: string): Promise<void> {
  const dummyHash = await getDummyHash();
  await verifyPassword(plainPassword, dummyHash);
}
