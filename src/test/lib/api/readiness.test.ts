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
});
