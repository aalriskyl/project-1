import type { NewWarranty, WarrantyRow, WarrantyStatus } from '@/db/schema/warranties.ts';
import type { DecodedCursor } from '@/lib/api/pagination.ts';

export type WarrantyFilterStatus = 'all' | WarrantyStatus;

export interface WarrantyRecord {
  readonly warranty: WarrantyRow;
  readonly product: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly sku: string | null;
    readonly primaryImageUrl: string | null;
  };
  readonly orderNumber: string | null;
}

export interface ListWarrantiesFilter {
  readonly userId?: string;
  readonly productId?: string;
  readonly orderId?: string;
  readonly status?: WarrantyFilterStatus;
  readonly q?: string;
  readonly now: Date;
  readonly limit: number;
  readonly offset?: number;
  readonly cursor?: DecodedCursor;
}

export interface UpdateWarrantyFields {
  readonly status?: WarrantyStatus;
  readonly serialNumber?: string | null;
  readonly expiresAt?: Date;
  readonly coverageNotes?: string | null;
  readonly certificateUrl?: string | null;
  readonly updatedBy?: string | null;
}

export interface WarrantiesRepository {
  findById(id: string): Promise<WarrantyRecord | null>;
  list(filter: ListWarrantiesFilter): Promise<readonly WarrantyRecord[]>;
  listOffset(
    filter: Omit<ListWarrantiesFilter, 'cursor'> & { readonly offset: number },
  ): Promise<{ readonly items: readonly WarrantyRecord[]; readonly total: number }>;
  create(record: NewWarranty): Promise<WarrantyRecord>;
  update(id: string, patch: UpdateWarrantyFields): Promise<WarrantyRecord | null>;
  userExists(userId: string): Promise<boolean>;
  productExists(productId: string): Promise<boolean>;
  orderExists(orderId: string, userId?: string, productId?: string): Promise<boolean>;
}

export type { NewWarranty, WarrantyRow, WarrantyStatus };
