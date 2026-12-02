import type { CursorPage } from '@/lib/api/pagination.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import type { RegionRow } from '@/db/schema/regions.ts';
import type {
  NamedRegionListQuery,
  Region,
  RegionDetail,
  RegionListQuery,
  RegionSearchQuery,
} from '@/modules/regions/regions.schema.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';

/** Safety ceiling above the largest Kepmendagri parent (108 villages in one district). */
const MAX_ALL_REGION_CHILDREN = 500;

export interface RegionsService {
  listRegions(
    query: RegionListQuery,
    level: number,
    parentCode?: string,
  ): Promise<CursorPage<Region>>;
  listRegionChildren(code: string, query: RegionListQuery): Promise<CursorPage<Region>>;
  listAllProvinces(query?: NamedRegionListQuery): Promise<readonly Region[]>;
  listAllChildren(code: string, query?: NamedRegionListQuery): Promise<readonly Region[]>;
  getRegion(code: string): Promise<RegionDetail>;
  searchRegions(query: RegionSearchQuery): Promise<readonly Region[]>;
}

function serializeRegion(row: RegionRow): Region {
  if (row.level < 1 || row.level > 4) {
    throw new Error(`Unexpected region level ${row.level}`);
  }
  return {
    code: row.code,
    name: row.name,
    level: row.level as Region['level'],
    parentCode: row.parentCode,
  };
}

export function createRegionsService(repo: RegionsRepository): RegionsService {
  async function listRegions(
    query: RegionListQuery,
    level: number,
    parentCode?: string,
  ): Promise<CursorPage<Region>> {
    const rows = await repo.list({
      level,
      ...(parentCode !== undefined ? { parentCode } : {}),
      ...(query.q !== undefined ? { q: query.q } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      limit: query.limit + 1,
    });
    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;
    const last = page[page.length - 1];
    return {
      data: page.map(serializeRegion),
      meta: {
        mode: 'cursor',
        nextCursor: hasMore && last !== undefined ? last.code : null,
        hasMore,
        limit: query.limit,
      },
    };
  }

  return {
    listRegions,

    async listRegionChildren(code, query) {
      const parent = await repo.findByCode(code);
      if (parent === null) throw new NotFoundError('Region not found', 'REGION_NOT_FOUND');
      if (parent.level >= 4) {
        return {
          data: [],
          meta: { mode: 'cursor', nextCursor: null, hasMore: false, limit: query.limit },
        };
      }
      return listRegions(query, parent.level + 1, code);
    },

    async listAllProvinces(query = {}) {
      const rows = await repo.list({
        level: 1,
        ...(query.q !== undefined ? { q: query.q } : {}),
        limit: MAX_ALL_REGION_CHILDREN,
      });
      return rows.map(serializeRegion);
    },

    async listAllChildren(code, query = {}) {
      const parent = await repo.findByCode(code);
      if (parent === null) throw new NotFoundError('Region not found', 'REGION_NOT_FOUND');
      if (parent.level >= 4) return [];
      const rows = await repo.list({
        level: parent.level + 1,
        parentCode: code,
        ...(query.q !== undefined ? { q: query.q } : {}),
        limit: MAX_ALL_REGION_CHILDREN,
      });
      return rows.map(serializeRegion);
    },

    async getRegion(code) {
      const row = await repo.findByCode(code);
      if (row === null) throw new NotFoundError('Region not found', 'REGION_NOT_FOUND');
      const segments = code.split('.');
      const ancestorCodes = segments
        .slice(0, -1)
        .map((_part, index) => segments.slice(0, index + 1).join('.'));
      const ancestors = [...(await repo.findByCodes(ancestorCodes))]
        .sort((a, b) => a.code.localeCompare(b.code))
        .map(serializeRegion);
      return { ...serializeRegion(row), ancestors };
    },

    async searchRegions(query) {
      const rows = await repo.search({ q: query.q, limit: query.limit });
      return rows.map(serializeRegion);
    },
  };
}
