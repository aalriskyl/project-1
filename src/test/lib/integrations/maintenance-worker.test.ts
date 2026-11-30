import { describe, expect, test } from 'bun:test';
import pino from 'pino';
import { startMaintenanceWorker } from '@/lib/integrations/maintenance-worker.ts';

describe('startMaintenanceWorker', () => {
  test('executes periodic sweeps, survives errors, and stops cleanly', async () => {
    let calls = 0;
    const stop = startMaintenanceWorker(
      () => {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new Error('transient DB hiccup'));
        }
        return Promise.resolve();
      },
      pino({ level: 'silent' }),
      { initialDelayMs: 10, intervalMs: 15, shutdownTimeoutMs: 500 },
    );

    await Bun.sleep(60);
    await stop();
    const callsAtStop = calls;
    expect(callsAtStop).toBeGreaterThanOrEqual(2);

    await Bun.sleep(40);
    expect(calls).toBe(callsAtStop);
  });
});
