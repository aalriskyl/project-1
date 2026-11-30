import { describe, expect, test } from 'bun:test';
import { createConcurrencySemaphore } from '@/lib/auth/password.ts';

describe('Concurrency semaphore (Argon2id burst limiter)', () => {
  test('never oversubscribes maxConcurrent across overlapping arrival waves and caps queue length', async () => {
    const withSlot = createConcurrencySemaphore(2, 2, 1_000);
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];

    const launch = () =>
      withSlot(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active -= 1;
      });

    // 2 active + 2 queued = capacity full; 5th caller must immediately fail with 503.
    const jobs = [launch(), launch(), launch(), launch()];
    await Promise.resolve();
    await expect(launch()).rejects.toMatchObject({ statusCode: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(active).toBe(2);

    // Release active wave; two microtasks let `work()` return and `finally` run `queue.shift()`,
    // catching the exact handoff window before woken waiters resume `work()`.
    releases.shift()?.();
    releases.shift()?.();
    await Promise.resolve();
    await Promise.resolve();
    jobs.push(launch(), launch());

    // Drain remaining jobs as they enter work().
    let completed = 0;
    const tracked = jobs.map((p) =>
      p.finally(() => {
        completed += 1;
      }),
    );
    while (completed < tracked.length) {
      if (releases.length > 0) {
        releases.shift()?.();
      } else {
        await Bun.sleep(1);
      }
    }
    await Promise.all(tracked);

    expect(peak).toBe(2);
    expect(active).toBe(0);
  });
});
