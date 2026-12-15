import type { InquiryItemSnapshot, InquiryRow } from '@/db/schema/inquiries.ts';
import type { NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import type { DecodedCursor } from '@/lib/api/pagination.ts';
import type { InquiryLocation, InquiryStatus } from '@/modules/inquiries/inquiries.schema.ts';

export interface CreateInquiryRecord {
  readonly id: string;
  readonly inquiryNumber: string;
  readonly productId: string | null;
  readonly items: InquiryItemSnapshot[];
  readonly name: string;
  readonly email: string;
  readonly phone: string | null;
  readonly location: InquiryLocation | null;
  readonly salesName: string | null;
  readonly message: string;
  readonly status: InquiryStatus;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface UpdateInquiryRecord {
  readonly productId?: string | null | undefined;
  readonly items?: InquiryItemSnapshot[] | undefined;
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly phone?: string | null | undefined;
  readonly location?: InquiryLocation | null | undefined;
  readonly salesName?: string | null | undefined;
  readonly message?: string | undefined;
  readonly status?: InquiryStatus | undefined;
  readonly updatedBy?: string | null | undefined;
}

export interface InquiryListFilter {
  readonly status?: InquiryStatus | undefined;
  readonly location?: InquiryLocation | undefined;
  readonly salesName?: string | undefined;
  readonly productId?: string | undefined;
  readonly createdFrom?: Date | undefined;
  readonly createdTo?: Date | undefined;
}

export interface InquiriesRepository {
  findByIdempotencyKey(key: string): Promise<InquiryRow | null>;
  findById(id: string): Promise<InquiryRow | null>;
  createWithDelivery(input: CreateInquiryRecord, delivery?: NewMailDelivery): Promise<InquiryRow>;
  listCursor(params: {
    readonly limit: number;
    readonly cursor?: DecodedCursor | undefined;
    readonly filter?: InquiryListFilter | undefined;
  }): Promise<readonly InquiryRow[]>;
  listOffset(params: {
    readonly limit: number;
    readonly offset: number;
    readonly filter?: InquiryListFilter | undefined;
  }): Promise<{ readonly items: readonly InquiryRow[]; readonly total: number }>;
  updateById(id: string, patch: UpdateInquiryRecord, now: Date): Promise<InquiryRow | null>;
  bulkUpdateStatus(
    ids: readonly string[],
    status: InquiryStatus,
    now: Date,
    updatedBy?: string | null,
  ): Promise<readonly string[]>;
  bulkDeleteByIds(ids: readonly string[]): Promise<readonly string[]>;
}
