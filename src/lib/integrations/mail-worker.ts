import type { Logger } from 'pino';
import type { NotificationsService } from '@/modules/notifications/notifications.service.ts';

const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_IDLE_POLL_INTERVAL_MS = 10_000;
// Must exceed MAIL_TIMEOUT_MS (6s) so an in-flight provider send can record completion before closeDb().
const WORKER_SHUTDOWN_TIMEOUT_MS = 10_000;

export function startMailWorker(
  service: NotificationsService,
  logger: Logger,
): () => Promise<void> {
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let nextDelayMs = MIN_POLL_INTERVAL_MS;

  const scheduleNext = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(tick, delayMs);
  };

  const tick = (): void => {
    if (stopped || running !== undefined) return;
    timer = undefined;
    running = (async () => {
      let processed = 0;
      try {
        for (let i = 0; i < 20 && !stopped; i += 1) {
          if (!(await service.processNext())) break;
          processed += 1;
        }
        nextDelayMs =
          processed > 0
            ? MIN_POLL_INTERVAL_MS
            : Math.min(MAX_IDLE_POLL_INTERVAL_MS, nextDelayMs * 2);
      } catch (err: unknown) {
        logger.error({ err }, 'mail outbox worker failed; retrying on next poll');
        nextDelayMs = Math.min(MAX_IDLE_POLL_INTERVAL_MS, nextDelayMs * 2);
      } finally {
        running = undefined;
        scheduleNext(nextDelayMs);
      }
    })();
  };

  tick();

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
            deadline = setTimeout(resolve, WORKER_SHUTDOWN_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (deadline !== undefined) clearTimeout(deadline);
      }
    }
  };
}
