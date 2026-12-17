import { describe, expect, test } from 'bun:test';
import { createReadinessCheck } from '@/lib/api/readiness.ts';

describe('createReadinessCheck', () => {
  const check = (databaseOk: boolean, cacheOk: boolean) =>
    createReadinessCheck(
      () => Promise.resolve(databaseOk),
      () => Promise.resolve(cacheOk),
    )();

  test('stays ready when only Redis is down, and fails when the database is down', async () => {
    expect(await check(true, true)).toBe(true);
    expect(await check(true, false)).toBe(true);
    expect(await check(false, true)).toBe(false);
  });

  test('coalesces concurrent probes and caches the readiness result for cacheTtlMs', async () => {
    let dbCalls = 0;
    let cacheCalls = 0;
    let clock = 1_000;
    const ready = createReadinessCheck(
      async () => {
        dbCalls += 1;
        await Bun.sleep(15);
        return true;
      },
      async () => {
        cacheCalls += 1;
        return true;
      },
      { cacheTtlMs: 2_000, now: () => clock },
    );

    const results = await Promise.all(Array.from({ length: 10 }, () => ready()));
    expect(results.every((r) => r)).toBe(true);
    expect(dbCalls).toBe(1);
    expect(cacheCalls).toBe(1);

    // Within TTL window -> cached
    clock += 1_000;
    expect(await ready()).toBe(true);
    expect(dbCalls).toBe(1);

    // Past TTL window -> re-probes once
    clock += 1_500;
    expect(await ready()).toBe(true);
    expect(dbCalls).toBe(2);
  });
});
