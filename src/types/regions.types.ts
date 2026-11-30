import type { RegionRow } from '@/db/schema/regions.ts';

export interface ListRegionsFilter {
  readonly level?: number;
  readonly parentCode?: string;
  readonly q?: string;
  readonly cursor?: string;
  readonly limit: number;
}

export interface RegionQueryFilter {
  readonly q?: string;
  readonly limit: number;
}

export interface RegionsRepository {
  list(filter: ListRegionsFilter): Promise<readonly RegionRow[]>;
  findByCode(code: string): Promise<RegionRow | null>;
  findByCodes(codes: readonly string[]): Promise<readonly RegionRow[]>;
  search(filter: RegionQueryFilter): Promise<readonly RegionRow[]>;
}
