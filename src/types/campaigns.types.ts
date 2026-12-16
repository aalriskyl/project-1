import type { CampaignRow } from '@/db/schema/campaigns.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface CreateCampaignRecord {
  readonly id: string;
  readonly name: string;
  readonly imageUrl: string;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateCampaignRecord extends SoftDeletePatch {
  readonly name?: string;
  readonly imageUrl?: string;
  readonly sortOrder?: number;
}

export type AdminCampaignsFilter = AdminDateListFilter;

export interface CampaignsRepository {
  listPublic(limit: number): Promise<readonly CampaignRow[]>;
  findActiveById(id: string): Promise<CampaignRow | null>;
  listAdminCursor(params: AdminCampaignsFilter & CursorListParams): Promise<readonly CampaignRow[]>;
  listAdminOffset(
    params: AdminCampaignsFilter & OffsetListParams,
  ): Promise<OffsetListResult<CampaignRow>>;
  findById(id: string): Promise<CampaignRow | null>;
  create(input: CreateCampaignRecord): Promise<CampaignRow>;
  updateById(id: string, patch: UpdateCampaignRecord): Promise<CampaignRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
}
