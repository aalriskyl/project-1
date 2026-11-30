import { z } from 'zod';
import { regions } from '@/db/schema/regions.ts';
import { createConcurrencySemaphore } from '@/lib/auth/password.ts';
import { analyzeTables } from '@/lib/shared/db-helpers.ts';

const BATCH_SIZE = 500;
const API_BASE = 'https://wilayah.id/api';
const CONCURRENCY = 16;
const MAX_FETCH_QUEUE = 10_000;
const FETCH_QUEUE_TIMEOUT_MS = 60_000;
const remote = process.argv.includes('--remote');
const refresh = process.argv.includes('--refresh');

const ApiRegionSchema = z.object({
  code: z.string().min(2),
  name: z.string().min(1),
});

const ApiRegionResponseSchema = z.object({
  data: z.array(ApiRegionSchema),
});

type ApiRegion = z.infer<typeof ApiRegionSchema>;

const withLimit = createConcurrencySemaphore(CONCURRENCY, MAX_FETCH_QUEUE, FETCH_QUEUE_TIMEOUT_MS);

/**
 * Compares region codes (`code|name`) in strict parent-before-child codepoint order so
 * dotted ancestors (e.g. `11`) always precede children (`11.01`).
 */
export function compareRegionLine(a: string, b: string): number {
  const sepA = a.indexOf('|');
  const sepB = b.indexOf('|');
  const codeA = sepA === -1 ? a : a.slice(0, sepA);
  const codeB = sepB === -1 ? b : b.slice(0, sepB);
  return codeA < codeB ? -1 : codeA > codeB ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

async function fetchJson(path: string, attempt = 0): Promise<readonly ApiRegion[]> {
  try {
    const response = await withLimit(async () => {
      const res = await fetch(`${API_BASE}${path}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status} for ${path}`);
      }
      return res;
    });
    const payload: unknown = await response.json();
    const parsed = ApiRegionResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error(`Malformed response for ${path}`);
    }
    return parsed.data.data;
  } catch (error) {
    if (attempt >= 2) throw error;
    await Bun.sleep(500 * (attempt + 1));
    return fetchJson(path, attempt + 1);
  }
}

/** Pulls the full four-level hierarchy from wilayah.id (the API behind the MIT snapshot). */
async function fetchRemoteRows(): Promise<string[]> {
  const rows: string[] = [];
  const provinces = await fetchJson('/provinces.json');
  console.log(`Fetched ${provinces.length} provinces`);

  await Promise.all(
    provinces.map(async (province) => {
      rows.push(`${province.code}|${province.name}`);
      const regencies = await fetchJson(`/regencies/${province.code}.json`);
      await Promise.all(
        regencies.map(async (regency) => {
          rows.push(`${regency.code}|${regency.name}`);
          const districts = await fetchJson(`/districts/${regency.code}.json`);
          await Promise.all(
            districts.map(async (district) => {
              rows.push(`${district.code}|${district.name}`);
              const villages = await fetchJson(`/villages/${district.code}.json`);
              for (const village of villages) rows.push(`${village.code}|${village.name}`);
            }),
          );
        }),
      );
    }),
  );
  return rows;
}

if (import.meta.main) {
  const snapshotUrl = new URL('./data/regions.txt', import.meta.url);
  const rows = remote
    ? await fetchRemoteRows()
    : (await Bun.file(snapshotUrl).text())
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

  if (refresh) {
    await Bun.write(snapshotUrl, rows.sort(compareRegionLine).join('\n') + '\n');
    console.log(`Refreshed local snapshot with ${rows.length} regions`);
    process.exit(0);
  }

  const parsed = rows.map((line, index) => {
    const separator = line.indexOf('|');
    if (separator <= 0 || separator >= line.length - 1) {
      throw new Error(`Malformed region snapshot line ${index + 1}: "${line}"`);
    }
    const code = line.slice(0, separator);
    const name = line.slice(separator + 1);
    const level = code.split('.').length;
    const parentCode = level === 1 ? null : code.slice(0, code.lastIndexOf('.'));
    return { code, name, level, parentCode };
  });

  const { closeDb, db } = await import('@/db/client.ts');
  let inserted = 0;
  try {
    for (let index = 0; index < parsed.length; index += BATCH_SIZE) {
      const batch = parsed.slice(index, index + BATCH_SIZE);
      const written = await db
        .insert(regions)
        .values(batch)
        .onConflictDoNothing()
        .returning({ code: regions.code });
      inserted += written.length;
    }
    console.log(`Regions: ${inserted} inserted, ${parsed.length - inserted} already present`);
    const analyzed = await analyzeTables(db, [regions]);
    if (!analyzed) {
      console.warn(
        'ANALYZE regions failed; run ANALYZE manually for up-to-date planner statistics',
      );
    }
  } finally {
    await closeDb();
  }
}
