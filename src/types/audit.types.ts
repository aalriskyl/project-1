import type { AuditLogRow, NewAuditLogRow } from '@/db/schema/audit-logs.ts';
import type { AuditChangesMap } from '@/lib/shared/audit-diff.ts';
import type { AuthUser } from '@/types/app.ts';
import type { CursorListParams, OffsetListParams, OffsetListResult } from '@/types/common.ts';

export const AUDIT_RESOURCES = [
  'products',
  'categories',
  'brands',
  'articles',
  'clients',
  'campaigns',
  'portfolios',
  'reviews',
  'google_reviews',
  'inquiries',
  'orders',
  'shipping_zones',
  'warranties',
  'vouchers',
  'users',
  'media',
] as const;
export type AuditResource = (typeof AUDIT_RESOURCES)[number];

export const AUDIT_ACTIONS = [
  'create',
  'update',
  'delete',
  'bulk_update',
  'bulk_delete',
  'replace_spareparts',
  'moderate',
  'approve_quote',
  'update_status',
  'cancel',
  'void',
  'refresh',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface RecordAuditEventInput {
  readonly actor: AuthUser;
  readonly action: AuditAction;
  readonly resource: AuditResource;
  readonly resourceId?: string | null;
  readonly resourceLabel?: string | null;
  readonly changes?: AuditChangesMap | null;
  readonly metadata?: Record<string, unknown> | null;
}

export interface AuditLogRecorder {
  record(input: RecordAuditEventInput): Promise<void>;
}

export const noopAuditRecorder: AuditLogRecorder = {
  record: () => Promise.resolve(),
};

export interface AuditLogsFilter {
  readonly resource?: AuditResource;
  readonly resourceId?: string;
  readonly action?: AuditAction;
  readonly actorId?: string;
  readonly query?: string;
  readonly createdFrom?: Date;
  readonly createdTo?: Date;
}

export interface AuditLogsRepository {
  insert(entry: NewAuditLogRow): Promise<AuditLogRow>;
  findById(id: string): Promise<AuditLogRow | null>;
  listCursor(params: AuditLogsFilter & CursorListParams): Promise<readonly AuditLogRow[]>;
  listOffset(params: AuditLogsFilter & OffsetListParams): Promise<OffsetListResult<AuditLogRow>>;
  findActorDisplayName(actorId: string): Promise<string | null>;
}

export type { AuditLogRow, NewAuditLogRow };
