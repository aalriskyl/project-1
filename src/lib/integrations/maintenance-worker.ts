import type { Logger } from 'pino';

const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 3_600_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface MaintenanceWorkerOptions {
  readonly initialDelayMs?: number;
  readonly intervalMs?: number;
  readonly shutdownTimeoutMs?: number;
}

/**
 * Periodically executes bounded housekeeping sweeps (expired refresh tokens, used reset tokens,
 * and finished mail outbox rows) with non-overlapping timers and graceful shutdown draining.
 */
export function startMaintenanceWorker(
  runSweep: () => Promise<void>,
  logger: Logger,
  options: MaintenanceWorkerOptions = {},
): () => Promise<void> {
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleNext = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
  };

  const tick = (): void => {
    if (stopped || running !== undefined) return;
    timer = undefined;
    running = (async () => {
      try {
        await runSweep();
      } catch (err: unknown) {
        logger.error({ err }, 'maintenance sweep failed; will retry on next interval');
      } finally {
        running = undefined;
        scheduleNext(intervalMs);
      }
    })();
  };

  scheduleNext(initialDelayMs);

  return async () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (running !== undefined) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          running,
          new Promise<void>((resolve) => {
            deadline = setTimeout(resolve, shutdownTimeoutMs);
          }),
        ]);
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
      }
    }
  };
}
