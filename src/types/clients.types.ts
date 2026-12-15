import type { ClientRow } from '@/db/schema/clients.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface CreateClientRecord {
  readonly id: string;
  readonly name: string;
  readonly bannerImageUrl: string;
  readonly websiteUrl: string | null;
  readonly sortOrder: number;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateClientRecord extends SoftDeletePatch {
  readonly name?: string;
  readonly bannerImageUrl?: string;
  readonly websiteUrl?: string | null;
  readonly sortOrder?: number;
}

export type AdminClientsFilter = AdminDateListFilter;

export interface ClientsRepository {
  listPublic(limit: number): Promise<readonly ClientRow[]>;
  listAdminCursor(params: AdminClientsFilter & CursorListParams): Promise<readonly ClientRow[]>;
  listAdminOffset(
    params: AdminClientsFilter & OffsetListParams,
  ): Promise<OffsetListResult<ClientRow>>;
  findById(id: string): Promise<ClientRow | null>;
  create(input: CreateClientRecord): Promise<ClientRow>;
  updateById(id: string, patch: UpdateClientRecord): Promise<ClientRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
}
