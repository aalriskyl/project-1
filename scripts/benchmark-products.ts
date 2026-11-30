// Suppress per-request access logs so the result table stays readable. This must
// happen before importing the app, which parses env and creates the logger at load.
process.env['LOG_LEVEL'] = 'silent';

const { createApp } = await import('@/app.ts');
const { closeDb } = await import('@/db/client.ts');
const { closeRedis } = await import('@/lib/integrations/redis.ts');

const iterations = Math.max(1, Number(process.env['BENCH_ITERATIONS'] ?? '20'));
const warmup = 3;

const app = createApp({ globalRateLimitMax: 100_000, authRateLimitMax: 100_000 });

const scenarios = [
  { name: 'products list (cached)', path: '/v1/products?limit=24' },
  { name: 'products search + page', path: '/v1/products?limit=24&page=1&q=genset%20perkins' },
  { name: 'products price sort + page', path: '/v1/products?limit=24&page=1&sort=price_asc' },
  {
    name: 'products spec filter + page',
    path: '/v1/products?limit=24&page=1&specs=rated_power_kva:gte:30',
  },
  { name: 'categories list', path: '/v1/categories?limit=24' },
  { name: 'categories search', path: '/v1/categories?limit=24&q=genset' },
  { name: 'regions provinces', path: '/v1/regions?level=1&limit=24' },
  { name: 'regions search', path: '/v1/regions/search?q=jakarta&limit=10' },
] as const;

interface BenchmarkResult {
  readonly name: string;
  readonly coldMs: number;
  readonly avgMs: number;
  readonly p95Ms: number;
  readonly minMs: number;
  readonly maxMs: number;
}

async function measure(path: string): Promise<number> {
  const started = Bun.nanoseconds();
  const response = await app.request(path, { headers: { Accept: 'application/json' } });
  await response.arrayBuffer();
  if (response.status >= 400) {
    throw new Error(`Benchmark request failed: ${path} -> ${response.status}`);
  }
  return (Bun.nanoseconds() - started) / 1_000_000;
}

function percentile(sorted: readonly number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
  return sorted[index] ?? 0;
}

async function benchmark(): Promise<void> {
  console.log(
    `Benchmarking ${scenarios.length} endpoints (${iterations} measured requests each)\n`,
  );
  const results: BenchmarkResult[] = [];

  for (const scenario of scenarios) {
    const coldMs = await measure(scenario.path);
    for (let i = 0; i < warmup; i += 1) {
      await measure(scenario.path);
    }
    const samples: number[] = [];
    for (let i = 0; i < iterations; i += 1) {
      samples.push(await measure(scenario.path));
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const avgMs = samples.reduce((sum, value) => sum + value, 0) / samples.length;
    results.push({
      name: scenario.name,
      coldMs,
      avgMs,
      p95Ms: percentile(sorted, 0.95),
      minMs: sorted[0] ?? 0,
      maxMs: sorted[sorted.length - 1] ?? 0,
    });
  }

  console.log(
    'Endpoint'.padEnd(32),
    'cold'.padStart(9),
    'avg'.padStart(9),
    'p95'.padStart(9),
    'min'.padStart(9),
    'max'.padStart(9),
  );
  console.log('-'.repeat(78));
  for (const result of results) {
    console.log(
      result.name.padEnd(32),
      result.coldMs.toFixed(2).padStart(9),
      result.avgMs.toFixed(2).padStart(9),
      result.p95Ms.toFixed(2).padStart(9),
      result.minMs.toFixed(2).padStart(9),
      result.maxMs.toFixed(2).padStart(9),
    );
  }
}

try {
  await benchmark();
} finally {
  await closeRedis();
  await closeDb();
}
