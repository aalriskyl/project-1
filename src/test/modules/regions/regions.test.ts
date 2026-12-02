import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import type { RegionRow } from '@/db/schema/regions.ts';
import { tokenizeSearchQuery } from '@/lib/api/search.ts';
import { ErrorResponseSchema } from '@/lib/shared/errors.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';
import {
  RegionDetailEnvelopeSchema,
  RegionListEnvelopeSchema,
  RegionPageEnvelopeSchema,
} from '@/modules/regions/regions.schema.ts';
import { createRegionsService } from '@/modules/regions/regions.service.ts';

function createInMemoryRegionsRepo(seed: readonly RegionRow[]): RegionsRepository {
  const regionsByCode = new Map(seed.map((row) => [row.code, row]));
  const matchesAllTerms = (name: string, query: string): boolean => {
    const terms = tokenizeSearchQuery(query.toLowerCase());
    if (terms.length === 0) return true;
    const lower = name.toLowerCase();
    return terms.every((term) => lower.includes(term));
  };

  return {
    list({ level, parentCode, q, cursor, limit }) {
      const rows = [...regionsByCode.values()]
        .filter((row) => (level !== undefined ? row.level === level : true))
        .filter((row) => (parentCode !== undefined ? row.parentCode === parentCode : true))
        .filter((row) => (q !== undefined ? matchesAllTerms(row.name, q) : true))
        .filter((row) => (cursor !== undefined ? row.code > cursor : true))
        .sort((a, b) => a.code.localeCompare(b.code))
        .slice(0, limit);
      return Promise.resolve(rows);
    },

    findByCode(code) {
      return Promise.resolve(regionsByCode.get(code) ?? null);
    },

    findByCodes(codes) {
      return Promise.resolve(
        codes.flatMap((code) => {
          const found = regionsByCode.get(code);
          return found !== undefined ? [found] : [];
        }),
      );
    },

    search({ q, limit }) {
      const rows = [...regionsByCode.values()]
        .filter((row) => matchesAllTerms(row.name, q ?? ''))
        .sort((a, b) => a.level - b.level || a.code.localeCompare(b.code))
        .slice(0, limit);
      return Promise.resolve(rows);
    },
  };
}

const SAMPLE_REGIONS: readonly RegionRow[] = [
  { code: '31', name: 'DKI Jakarta', level: 1, parentCode: null },
  { code: '31.71', name: 'Kota Adm. Jakarta Pusat', level: 2, parentCode: '31' },
  { code: '31.71.01', name: 'Gambir', level: 3, parentCode: '31.71' },
  { code: '31.71.01.1001', name: 'Gambir', level: 4, parentCode: '31.71.01' },
  { code: '51', name: 'Bali', level: 1, parentCode: null },
  { code: '51.03', name: 'Badung', level: 2, parentCode: '51' },
  { code: '51.03.01', name: 'Kuta', level: 3, parentCode: '51.03' },
  { code: '51.03.01.1001', name: 'Kuta', level: 4, parentCode: '51.03.01' },
];

function setup() {
  const regionsRepo = createInMemoryRegionsRepo(SAMPLE_REGIONS);
  const testApp = createApp({
    regionsService: createRegionsService(regionsRepo),
    checkReadiness: () => Promise.resolve(true),
    globalRateLimitMax: 1000,
  });
  return { testApp };
}

describe('Regions routes (read-only)', () => {
  test('serves cursor-paginated provinces, children, ancestors, search, ETag caching, and rejects NUL bytes', async () => {
    const { testApp } = setup();

    const page1Res = await testApp.request('/v1/regions?limit=1');
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get('Cache-Control')).toContain('public');
    const etag = page1Res.headers.get('ETag');
    expect(etag).not.toBeNull();
    const page1 = RegionPageEnvelopeSchema.parse(await page1Res.json());
    expect(page1.data).toHaveLength(1);
    expect(page1.data[0]?.code).toBe('31');
    expect(page1.meta.mode).toBe('cursor');
    expect(page1.meta.hasMore).toBe(true);
    expect(page1.meta.nextCursor).toBe('31');

    const notModifiedRes = await testApp.request('/v1/regions?limit=1', {
      headers: { 'If-None-Match': etag ?? '' },
    });
    expect(notModifiedRes.status).toBe(304);

    const page2Res = await testApp.request('/v1/regions?limit=1&cursor=31');
    expect(page2Res.status).toBe(200);
    const page2 = RegionPageEnvelopeSchema.parse(await page2Res.json());
    expect(page2.data[0]?.code).toBe('51');
    expect(page2.meta.hasMore).toBe(false);

    const detailRes = await testApp.request('/v1/regions/31.71.01.1001');
    expect(detailRes.status).toBe(200);
    const detail = RegionDetailEnvelopeSchema.parse(await detailRes.json()).data;
    expect(detail.ancestors.map((a) => a.code)).toEqual(['31', '31.71', '31.71.01']);

    const childrenRes = await testApp.request('/v1/regions/31/children');
    expect(childrenRes.status).toBe(200);
    const children = RegionPageEnvelopeSchema.parse(await childrenRes.json());
    expect(children.data.map((r) => r.code)).toEqual(['31.71']);

    // Level 4 village returns empty cursor page cleanly
    const leafChildrenRes = await testApp.request('/v1/regions/31.71.01.1001/children');
    expect(leafChildrenRes.status).toBe(200);
    expect(RegionPageEnvelopeSchema.parse(await leafChildrenRes.json()).data).toHaveLength(0);

    const searchRes = await testApp.request('/v1/regions/search?q=kuta');
    expect(searchRes.status).toBe(200);
    expect(
      RegionListEnvelopeSchema.parse(await searchRes.json()).data.map((r) => r.code),
    ).toContain('51.03.01');

    // Tokenized multi-word search matches non-adjacent words (e.g. "Kota Adm. Jakarta Pusat")
    const multiWordSearchRes = await testApp.request('/v1/regions/search?q=kota+pusat');
    expect(multiWordSearchRes.status).toBe(200);
    expect(
      RegionListEnvelopeSchema.parse(await multiWordSearchRes.json()).data.map((r) => r.code),
    ).toContain('31.71');

    const missingRes = await testApp.request('/v1/regions/99');
    expect(missingRes.status).toBe(404);
    expect(ErrorResponseSchema.parse(await missingRes.json()).errorCode).toBe('REGION_NOT_FOUND');

    expect((await testApp.request('/v1/regions/search?q=foo%00bar')).status).toBe(422);
    expect((await testApp.request('/v1/regions?q=foo%00bar')).status).toBe(422);
    expect((await testApp.request('/v1/regions?cursor=31%00')).status).toBe(422);
  });

  test('does not expose write endpoints for regions or admin localities', async () => {
    const { testApp } = setup();

    for (const [method, path] of [
      ['POST', '/v1/regions'],
      ['PATCH', '/v1/regions/31'],
      ['DELETE', '/v1/regions/31'],
    ] as const) {
      const res = await testApp.request(path, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toContain('GET');
      expect(ErrorResponseSchema.parse(await res.json()).errorCode).toBe('METHOD_NOT_ALLOWED');
    }

    for (const [method, path] of [
      ['GET', '/v1/admin/localities'],
      ['POST', '/v1/admin/localities'],
    ] as const) {
      const res = await testApp.request(path, { method });
      expect(res.status).toBe(404);
      expect(ErrorResponseSchema.parse(await res.json()).errorCode).toBe('ROUTE_NOT_FOUND');
    }
  });

  test('supports unpaginated named endpoints (/provinces, /cities, /districts, /villages) and undotted codes everywhere', async () => {
    const { testApp } = setup();

    // Named provinces dropdown (returns flat unpaginated list, supports ?q= filter)
    const provincesRes = await testApp.request('/v1/regions/provinces');
    expect(provincesRes.status).toBe(200);
    const provinces = RegionListEnvelopeSchema.parse(await provincesRes.json());
    expect(provinces.data.map((r) => r.code)).toEqual(['31', '51']);

    const filteredProvincesRes = await testApp.request('/v1/regions/provinces?q=jakarta');
    expect(filteredProvincesRes.status).toBe(200);
    expect(
      RegionListEnvelopeSchema.parse(await filteredProvincesRes.json()).data.map((r) => r.code),
    ).toEqual(['31']);

    // Cities inside a province
    const citiesRes = await testApp.request('/v1/regions/cities?provinceCode=31');
    expect(citiesRes.status).toBe(200);
    expect(RegionListEnvelopeSchema.parse(await citiesRes.json()).data.map((r) => r.code)).toEqual([
      '31.71',
    ]);

    // Districts inside a city — both undotted (3171) and dotted (31.71) work identically
    for (const cityCode of ['3171', '31.71']) {
      const districtsRes = await testApp.request(`/v1/regions/districts?cityCode=${cityCode}`);
      expect(districtsRes.status).toBe(200);
      expect(
        RegionListEnvelopeSchema.parse(await districtsRes.json()).data.map((r) => r.code),
      ).toEqual(['31.71.01']);
    }

    // Villages inside a district — both undotted (317101) and dotted (31.71.01) work identically
    for (const districtCode of ['317101', '31.71.01']) {
      const villagesRes = await testApp.request(
        `/v1/regions/villages?districtCode=${districtCode}`,
      );
      expect(villagesRes.status).toBe(200);
      expect(
        RegionListEnvelopeSchema.parse(await villagesRes.json()).data.map((r) => r.code),
      ).toEqual(['31.71.01.1001']);
    }

    // Existing /{code} and /{code}/children also accept undotted codes
    const undottedChildren = await testApp.request('/v1/regions/3171/children');
    expect(undottedChildren.status).toBe(200);
    expect(
      RegionPageEnvelopeSchema.parse(await undottedChildren.json()).data.map((r) => r.code),
    ).toEqual(['31.71.01']);

    const undottedDetail = await testApp.request('/v1/regions/3171011001');
    expect(undottedDetail.status).toBe(200);
    const detail = RegionDetailEnvelopeSchema.parse(await undottedDetail.json()).data;
    expect(detail.code).toBe('31.71.01.1001');
    expect(detail.ancestors.map((a) => a.code)).toEqual(['31', '31.71', '31.71.01']);

    // Validation: wrong level or invalid digit length -> 422; unknown code -> 404
    expect((await testApp.request('/v1/regions/districts?cityCode=31')).status).toBe(422);
    expect((await testApp.request('/v1/regions/villages?districtCode=3171')).status).toBe(422);
    expect((await testApp.request('/v1/regions/317')).status).toBe(422);
    expect((await testApp.request('/v1/regions/cities?provinceCode=99')).status).toBe(404);
  });
});
