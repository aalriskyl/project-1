import type { PortfolioImageRow, PortfolioRow } from '@/db/schema/portfolios.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
} from '@/types/common.ts';

export interface CreatePortfolioRecord {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly images: readonly PortfolioImageRow[];
  readonly sortOrder: number;
  readonly projectDate: string | null;
  readonly location: string | null;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdatePortfolioRecord {
  readonly title?: string;
  readonly description?: string;
  readonly images?: readonly PortfolioImageRow[];
  readonly sortOrder?: number;
  readonly projectDate?: string | null;
  readonly location?: string | null;
  readonly isActive?: boolean;
  readonly deletedAt?: Date | null;
  readonly updatedBy?: string | null;
}

export type AdminPortfoliosFilter = AdminDateListFilter;

export interface PortfoliosRepository {
  listPublic(params: {
    readonly limit: number;
    readonly query?: string;
  }): Promise<readonly PortfolioRow[]>;
  findActiveById(id: string): Promise<PortfolioRow | null>;
  listAdminCursor(
    params: CursorListParams & AdminPortfoliosFilter,
  ): Promise<readonly PortfolioRow[]>;
  listAdminOffset(
    params: OffsetListParams & AdminPortfoliosFilter,
  ): Promise<OffsetListResult<PortfolioRow>>;
  findById(id: string): Promise<PortfolioRow | null>;
  create(input: CreatePortfolioRecord): Promise<PortfolioRow>;
  updateById(id: string, patch: UpdatePortfolioRecord): Promise<PortfolioRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
}
