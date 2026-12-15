import type { BrandRow } from '@/db/schema/brands.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletePatch,
} from '@/types/common.ts';

export type BrandScope = 'equipment' | 'sparepart' | 'both';
export type BrandScopeFilter = 'equipment' | 'sparepart';

export interface CreateBrandRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly scope: BrandScope;
  readonly logoUrl: string | null;
  readonly description: string | null;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateBrandRecord extends SoftDeletePatch {
  readonly name?: string;
  readonly slug?: string;
  readonly scope?: BrandScope;
  readonly logoUrl?: string | null;
  readonly description?: string | null;
  readonly sortOrder?: number;
}

export interface AdminBrandsFilter extends AdminDateListFilter {
  readonly scope?: BrandScope;
}

export interface BrandsRepository {
  listPublic(params: {
    readonly scope?: BrandScopeFilter;
    readonly query?: string;
    readonly limit?: number;
  }): Promise<readonly BrandRow[]>;
  listAdminCursor(params: AdminBrandsFilter & CursorListParams): Promise<readonly BrandRow[]>;
  listAdminOffset(
    params: AdminBrandsFilter & OffsetListParams,
  ): Promise<OffsetListResult<BrandRow>>;
  findById(id: string): Promise<BrandRow | null>;
  findByIds(ids: readonly string[]): Promise<readonly BrandRow[]>;
  findActiveBySlug(slug: string): Promise<BrandRow | null>;
  create(input: CreateBrandRecord): Promise<BrandRow>;
  updateById(id: string, patch: UpdateBrandRecord): Promise<BrandRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
  hasLinkedProductWithDifferentType?(
    brandId: string,
    allowedType: 'equipment' | 'sparepart',
  ): Promise<boolean>;
}
