import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createRedisCache } from '@/lib/cache/cache.ts';
import {
  checkRedisReadiness,
  createManagedRedisClient,
  type RedisCommandClient,
} from '@/lib/integrations/redis.ts';
import { createCacheInvalidatingNotifier } from '@/lib/integrations/revalidate.ts';
import { createCatalogService } from '@/modules/catalog/catalog.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error('Condition was not met before the timeout');
    await Bun.sleep(10);
  }
}

function createFakeRedis(): {
  readonly client: RedisCommandClient;
  readonly kv: Map<string, string>;
  readonly ttls: Map<string, number>;
} {
  const kv = new Map<string, string>();
  const ttls = new Map<string, number>();

  const client: RedisCommandClient = {
    send(command: string, args: string[]): Promise<unknown> {
      if (command === 'PING') {
        return Promise.resolve('PONG');
      }
      if (command === 'GET') {
        return Promise.resolve(kv.get(args[0] ?? '') ?? null);
      }
      if (command === 'MGET') {
        return Promise.resolve(args.map((key) => kv.get(key) ?? null));
      }
      if (command === 'SET') {
        const [key = '', value = '', opt, rawTtl] = args;
        kv.set(key, value);
        if (opt === 'EX' && rawTtl !== undefined) {
          ttls.set(key, Number(rawTtl));
        } else {
          ttls.delete(key);
        }
        return Promise.resolve('OK');
      }
      if (command === 'DEL') {
        let deleted = 0;
        for (const key of args) {
          if (kv.delete(key)) {
            ttls.delete(key);
            deleted += 1;
          }
        }
        return Promise.resolve(deleted);
      }
      return Promise.resolve(null);
    },
  };

  return { client, kv, ttls };
}

describe('Redis readiness & response cache', () => {
  test('checkRedisReadiness handles unset client, PONG, non-PONG, and errors', async () => {
    expect(await checkRedisReadiness(undefined)).toBe(true);

    const { client } = createFakeRedis();
    expect(await checkRedisReadiness(client)).toBe(true);

    const badReplyClient: RedisCommandClient = {
      send: () => Promise.resolve('ERR'),
    };
    expect(await checkRedisReadiness(badReplyClient)).toBe(false);

    const failingClient: RedisCommandClient = {
      send: () => Promise.reject(new Error('ECONNREFUSED')),
    };
    expect(await checkRedisReadiness(failingClient)).toBe(false);

    const hangingClient: RedisCommandClient = {
      send: () => new Promise(() => {}),
    };
    expect(await checkRedisReadiness(hangingClient, 25)).toBe(false);
  });

  test('createManagedRedisClient recovers automatically after server restart', async () => {
    const handleResp3 = (
      socket: { write(data: string): void },
      chunk: Uint8Array,
      bufferRef: { text: string },
    ) => {
      bufferRef.text += new TextDecoder().decode(chunk);
      if (bufferRef.text.toUpperCase().includes('HELLO')) {
        bufferRef.text = '';
        socket.write('%1\r\n+proto\r\n:3\r\n');
      } else if (bufferRef.text.toUpperCase().includes('PING')) {
        bufferRef.text = '';
        socket.write('+PONG\r\n');
      }
    };

    const startMockRespServer = (port: number) =>
      Bun.listen<{ text: string }>({
        hostname: '127.0.0.1',
        port,
        socket: {
          open(socket) {
            socket.data = { text: '' };
          },
          data(socket, data) {
            handleResp3(socket, data, socket.data);
          },
        },
      });

    let server1 = startMockRespServer(0);
    const port = server1.port;
    const client = createManagedRedisClient(`redis://127.0.0.1:${port}`);

    try {
      expect(await client.send('PING', [])).toBe('PONG');
      await server1.stop(true);
      // Wait for the socket to actually close instead of assuming a fixed delay.
      await waitFor(async () => {
        try {
          await client.send('PING', []);
          return false;
        } catch {
          return true;
        }
      });

      // Restart mock Redis on the same port; poll through the reconnect backoff.
      server1 = startMockRespServer(port);
      await waitFor(async () => {
        try {
          return (await client.send('PING', [])) === 'PONG';
        } catch {
          return false;
        }
      });
    } finally {
      await client.close();
      await server1.stop(true);
    }
  });

  test('caches JSON with schema validation, invalidates by tag, sets finite TTLs on every key, and fails open on Redis errors', async () => {
    const { client, kv, ttls } = createFakeRedis();
    const cache = createRedisCache(client);
    const PayloadSchema = z.object({ count: z.number().int() });

    expect(await cache.getJson('stats', PayloadSchema)).toBeNull();
    await cache.setJson('stats', { count: 42 }, 60, ['categories', 'sitemap']);
    expect(await cache.getJson('stats', PayloadSchema)).toEqual({ count: 42 });
    // Read-only writes must not leak tag keys into Redis, and every stored key must have a finite TTL.
    expect([...kv.keys()]).toEqual(['cache:v2:stats']);
    expect(ttls.get('cache:v2:stats')).toBe(60);

    // Stale/corrupted shape fails validation and returns null (miss)
    kv.set('cache:v2:stats', JSON.stringify({ v: {}, d: { count: 'not-a-number' } }));
    expect(await cache.getJson('stats', PayloadSchema)).toBeNull();
    kv.set('cache:v2:stats', JSON.stringify({ count: 42 }));
    expect(await cache.getJson('stats', PayloadSchema)).toBeNull();

    await cache.setJson('stats', { count: 99 }, 60, ['categories']);
    await cache.invalidateTags(['categories']);
    expect(await cache.getJson('stats', PayloadSchema)).toBeNull();

    // Pre-read tag snapshot prevents stale DB reads invalidated mid-flight from poisoning cache.
    const snapshotBeforeRead = await cache.snapshotTags(['categories']);
    await cache.invalidateTags(['categories']);
    await cache.setJson('stats', { count: 123 }, 60, ['categories'], snapshotBeforeRead);
    expect(await cache.getJson('stats', PayloadSchema)).toBeNull();
    // Invalidated tag version keys must also carry a finite TTL.
    expect(ttls.get('cache:v2:tagver:categories')).toBeGreaterThan(0);
    for (const key of kv.keys()) {
      expect(ttls.get(key)).toBeGreaterThan(0);
    }

    // Fail-open when Redis throws
    const brokenCache = createRedisCache({
      send: () => Promise.reject(new Error('Redis down')),
    });
    expect(await brokenCache.getJson('stats', PayloadSchema)).toBeNull();
    await brokenCache.setJson('stats', { count: 1 }, 60, ['categories']);
    await brokenCache.invalidateTags(['categories']);
  });

  test('CatalogService serves cached categories & sitemap and invalidates on admin mutations', async () => {
    const store = createInMemoryDatastore();
    const { client } = createFakeRedis();
    const cache = createRedisCache(client);
    const revalidator = createCacheInvalidatingNotifier(cache);

    let listActiveCalls = 0;
    let sitemapCalls = 0;
    const spiedCatalogRepo = {
      ...store.catalogRepo,
      listActive: (filter?: Parameters<typeof store.catalogRepo.listActive>[0]) => {
        listActiveCalls += 1;
        return store.catalogRepo.listActive(filter);
      },
      listSitemapIndex: () => {
        sitemapCalls += 1;
        return store.catalogRepo.listSitemapIndex();
      },
    };

    const service = createCatalogService(spiedCatalogRepo, revalidator, cache);
    const admin = {
      id: '01936c8e-7f2a-7000-8000-000000000001',
      email: 'a@b.com',
      role: 'admin' as const,
    };

    await service.createCategory(admin, {
      name: 'Genset Silent',
      noIndex: false,
      specSchema: [],
      sortOrder: 0,
    });

    const firstCats = await service.listPublicCategories({ tree: true });
    const secondCats = await service.listPublicCategories({ tree: true });
    expect(firstCats).toHaveLength(1);
    expect(secondCats).toHaveLength(1);
    expect(listActiveCalls).toBe(1);

    const firstMap = await service.getSitemap();
    const secondMap = await service.getSitemap();
    expect(firstMap.categories).toHaveLength(1);
    expect(secondMap.categories).toHaveLength(1);
    expect(sitemapCalls).toBe(1);

    // Admin mutation invalidates both 'categories' and 'sitemap' tags
    await service.createCategory(admin, {
      name: 'Pompa Air',
      noIndex: false,
      specSchema: [],
      sortOrder: 1,
    });
    // Allow microtask queue for void cache.invalidateTags(...)
    await Promise.resolve();
    await Promise.resolve();

    const refreshedCats = await service.listPublicCategories({ tree: true });
    const refreshedMap = await service.getSitemap();
    expect(refreshedCats).toHaveLength(2);
    expect(refreshedMap.categories).toHaveLength(2);
    expect(listActiveCalls).toBe(2);
    expect(sitemapCalls).toBe(2);
  });
});
