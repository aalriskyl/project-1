import type { VoucherRow } from '@/db/schema/vouchers.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletePatch,
} from '@/types/common.ts';

export type VoucherDiscountType = 'fixed' | 'percentage' | 'none';
export type VoucherValidityFilter = 'active' | 'upcoming' | 'expired';

export interface CreateVoucherRecord {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly minPurchaseIdr: number;
  readonly applicableProductIds: string[];
  readonly oneTimePerCustomer: boolean;
  readonly maxTotalUses: number | null;
  readonly discountType: VoucherDiscountType;
  readonly discountValue: number;
  readonly maxDiscountIdr: number | null;
  readonly freeShipping: boolean;
  readonly isActive: boolean;
  readonly deletedAt?: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateVoucherRecord extends SoftDeletePatch {
  readonly code?: string;
  readonly name?: string;
  readonly validFrom?: Date;
  readonly validUntil?: Date;
  readonly minPurchaseIdr?: number;
  readonly applicableProductIds?: string[];
  readonly oneTimePerCustomer?: boolean;
  readonly maxTotalUses?: number | null;
  readonly discountType?: VoucherDiscountType;
  readonly discountValue?: number;
  readonly maxDiscountIdr?: number | null;
  readonly freeShipping?: boolean;
}

export interface AdminVouchersFilter extends AdminDateListFilter {
  readonly validity?: VoucherValidityFilter;
  readonly freeShipping?: boolean;
  readonly productId?: string;
  readonly applicableToProductId?: string;
  readonly excludeExhausted?: boolean;
  readonly now?: Date;
}

export interface VouchersRepository {
  listAdminCursor(params: AdminVouchersFilter & CursorListParams): Promise<readonly VoucherRow[]>;
  listAdminOffset(
    params: AdminVouchersFilter & OffsetListParams,
  ): Promise<OffsetListResult<VoucherRow>>;
  findById(id: string): Promise<VoucherRow | null>;
  findActiveByCode(code: string): Promise<VoucherRow | null>;
  countCustomerRedemptions(voucherId: string, userId: string): Promise<number>;
  create(input: CreateVoucherRecord): Promise<VoucherRow>;
  updateById(id: string, patch: UpdateVoucherRecord): Promise<VoucherRow | null>;
  softDeleteById(id: string, deletedAt: Date, updatedBy?: string | null): Promise<boolean>;
}
