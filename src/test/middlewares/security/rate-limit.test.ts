import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { createRateLimiter, InMemoryRateLimitStore } from '@/middlewares/security/rate-limit.ts';
import { errorHandler } from '@/middlewares/error/error-handler.ts';
import { createRedisRateLimitStore } from '@/lib/integrations/redis-rate-limit.ts';
import type { AppEnv } from '@/types/app.ts';

describe('Rate-limit client identity', () => {
  function setup(trustedProxyIps: string[] = []) {
    const app = new Hono<AppEnv>();
    app.use(
      '*',
      createRateLimiter({ max: 1, windowMs: 60_000, keyPrefix: 'test', trustedProxyIps }),
    );
    app.get('/', (c) => c.text('ok'));
    app.onError(errorHandler);
    return app;
  }
  test('ignores forged proxy headers and separates real connections', async () => {
    const app = setup();
    expect(
      (await app.request('/', { headers: { 'X-Real-IP': '1.1.1.1' } }, { clientIp: '203.0.113.1' }))
        .status,
    ).toBe(200);
    const blocked = await app.request(
      '/',
      { headers: { 'X-Real-IP': '8.8.8.8', 'X-Forwarded-For': '9.9.9.9' } },
      { clientIp: '203.0.113.1' },
    );
    expect(blocked.status).toBe(429);
    const retryAfterHeader = Number(blocked.headers.get('Retry-After'));
    expect(retryAfterHeader).toBeGreaterThan(0);
    const blockedBody = (await blocked.json()) as {
      success: boolean;
      message: string;
      errorCode: string;
      retryAfterSec: number;
    };
    expect(blockedBody).toMatchObject({
      success: false,
      message: `Too many requests. Please wait ${retryAfterHeader} seconds before trying again.`,
      errorCode: 'RATE_LIMIT_EXCEEDED',
      retryAfterSec: retryAfterHeader,
    });
    expect((await app.request('/', {}, { clientIp: '203.0.113.2' })).status).toBe(200);
  });
  test('railway mode limits each X-Real-IP client separately behind one shared proxy', async () => {
    const app = new Hono<AppEnv>();
    app.use(
      '*',
      createRateLimiter({
        max: 1,
        windowMs: 60_000,
        keyPrefix: 'railway',
        clientIpSource: 'railway',
      }),
    );
    app.get('/', (c) => c.text('ok'));
    app.onError(errorHandler);
    const statusFor = async (headers: Record<string, string>) =>
      (await app.request('/', { headers }, { clientIp: '100.64.0.2' })).status;

    expect(await statusFor({ 'X-Real-IP': '203.0.113.1' })).toBe(200);
    expect(await statusFor({ 'X-Real-IP': '203.0.113.2' })).toBe(200);
    // X-Forwarded-For must not let a client pick a new bucket.
    expect(await statusFor({ 'X-Real-IP': '203.0.113.1', 'X-Forwarded-For': '9.9.9.9' })).toBe(429);
    // Missing or malformed values share the proxy's bucket instead of creating new ones.
    expect(await statusFor({ 'X-Real-IP': 'not-an-ip' })).toBe(200);
    expect(await statusFor({})).toBe(429);
  });
  test('ignores X-Real-IP even from a configured proxy', async () => {
    const app = setup(['127.0.0.1']);
    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Real-IP': '203.0.113.1' } },
          { clientIp: '127.0.0.1' },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Real-IP': '203.0.113.2' } },
          { clientIp: '127.0.0.1' },
        )
      ).status,
    ).toBe(429);
  });
  test('skips trusted proxy hops in X-Forwarded-For and ignores forged left entries', async () => {
    const app = setup(['127.0.0.1']);
    const first = await app.request(
      '/',
      { headers: { 'X-Forwarded-For': '203.0.113.10, 127.0.0.1' } },
      { clientIp: '127.0.0.1' },
    );
    expect(first.status).toBe(200);

    // A client-controlled leftmost value must not change the resolved identity.
    const spoofed = await app.request(
      '/',
      { headers: { 'X-Forwarded-For': '9.9.9.9, 203.0.113.10, 127.0.0.1' } },
      { clientIp: '127.0.0.1' },
    );
    expect(spoofed.status).toBe(429);

    const otherClient = await app.request(
      '/',
      { headers: { 'X-Forwarded-For': '203.0.113.11, 127.0.0.1' } },
      { clientIp: '127.0.0.1' },
    );
    expect(otherClient.status).toBe(200);
  });

  test('ignores a client-supplied Forwarded header', async () => {
    const app = setup(['127.0.0.1']);
    const request = (forIp: string) =>
      app.request(
        '/',
        { headers: { Forwarded: `for=${forIp};proto=https` } },
        { clientIp: '127.0.0.1' },
      );
    expect((await request('203.0.113.20')).status).toBe(200);
    expect((await request('203.0.113.21')).status).toBe(429);
  });

  test('degrades to bounded in-memory buckets on Redis failures or malformed counters', async () => {
    const valid = createRedisRateLimitStore({ send: () => Promise.resolve([2, 500]) });
    expect((await valid.increment('ip:test', 1000)).count).toBe(2);
    for (const send of [
      () => Promise.resolve('invalid'),
      () => Promise.reject(new Error('connection lost')),
    ]) {
      const degraded = createRedisRateLimitStore({ send });
      expect((await degraded.increment('ip:test', 1000)).count).toBe(1);
      expect((await degraded.increment('ip:test', 1000)).count).toBe(2);
    }
  });

  test('bounds InMemoryRateLimitStore capacity under unique-key floods', async () => {
    const store = new InMemoryRateLimitStore(3);
    for (let i = 0; i < 10; i += 1) {
      const state = await store.increment(`ip:192.0.2.${i}`, 60_000);
      expect(state.count).toBe(1);
    }
    // Evicted oldest key starts a fresh counter; newest key retains its window.
    expect((await store.increment('ip:192.0.2.9', 60_000)).count).toBe(2);
    expect((await store.increment('ip:192.0.2.0', 60_000)).count).toBe(1);
  });

  test('falls back to peer IP on malformed rightmost XFF entries, canonicalizes IPv6 proxies, and refreshes expired Map order', async () => {
    const app = setup(['10.0.0.1']);
    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Forwarded-For': '1.1.1.1, unknown' } },
          { clientIp: '10.0.0.1' },
        )
      ).status,
    ).toBe(200);
    // Second request with different forged IP still shares the peer IP bucket (`10.0.0.1`).
    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Forwarded-For': '2.2.2.2, unknown' } },
          { clientIp: '10.0.0.1' },
        )
      ).status,
    ).toBe(429);

    // Non-canonical IPv6 trusted proxy form (`0:0:0:0:0:0:0:1`) matches `::1`,
    // and `::ffff:0a00:0001` canonicalizes to IPv4 `10.0.0.1`.
    const v6ProxyApp = setup(['0:0:0:0:0:0:0:1']);
    expect(
      (
        await v6ProxyApp.request(
          '/',
          { headers: { 'X-Forwarded-For': '::ffff:0a00:0001' } },
          { clientIp: '::1' },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await v6ProxyApp.request(
          '/',
          { headers: { 'X-Forwarded-For': '10.0.0.1' } },
          { clientIp: '::1' },
        )
      ).status,
    ).toBe(429);

    // Expired bucket refresh moves key to tail so it is not evicted before older active keys.
    const lruStore = new InMemoryRateLimitStore(2);
    await lruStore.increment('a', 0); // zero-length window expires without a real-time sleep
    await lruStore.increment('b', 60_000);
    await lruStore.increment('a', 60_000); // Refreshes expired 'a' -> should move behind 'b'
    await lruStore.increment('c', 60_000); // Evicts oldest -> 'b', keeps 'a'
    expect((await lruStore.increment('a', 60_000)).count).toBe(2);
  });

  test('strips brackets on IPv6 X-Real-IP in railway mode and degrades quickly when Redis stalls', async () => {
    const app = new Hono<AppEnv>();
    app.use(
      '*',
      createRateLimiter({
        max: 1,
        windowMs: 60_000,
        keyPrefix: 'railway-v6',
        clientIpSource: 'railway',
      }),
    );
    app.get('/', (c) => c.text('ok'));
    app.onError(errorHandler);

    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Real-IP': '[2001:db8:abcd:0012::1]' } },
          { clientIp: '100.64.0.2' },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(
          '/',
          { headers: { 'X-Real-IP': '2001:db8:abcd:12::ffff' } },
          { clientIp: '100.64.0.2' },
        )
      ).status,
    ).toBe(429);

    const stalledStore = createRedisRateLimitStore(
      { send: () => new Promise(() => {}) },
      new InMemoryRateLimitStore(100),
      50,
    );
    const first = await stalledStore.increment('ip:203.0.113.1', 60_000);
    const second = await stalledStore.increment('ip:203.0.113.1', 60_000);
    expect(first.count).toBe(1);
    expect(second.count).toBe(2);
  });
});
