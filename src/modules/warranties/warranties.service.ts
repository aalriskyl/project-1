import { WARRANTY_STATUSES, type WarrantyStatus } from '@/db/schema/warranties.ts';
import {
  assertCursorOrPage,
  buildCursorPage,
  buildOffsetPage,
  type CursorPage,
  decodeCursor,
  DEFAULT_PAGE_SIZE,
  encodeCursor,
} from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { generateId } from '@/lib/auth/id.ts';
import { generateRandomCodeHex } from '@/lib/auth/crypto.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  CreateAdminWarrantyBody,
  ListAdminWarrantiesQuery,
  ListMyWarrantiesQuery,
  PublicWarranty,
  UpdateAdminWarrantyBody,
} from '@/modules/warranties/warranties.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { WarrantiesRepository, WarrantyRecord } from '@/types/warranties.types.ts';

function asWarrantyStatus(raw: string): WarrantyStatus {
  return (WARRANTY_STATUSES as readonly string[]).includes(raw)
    ? (raw as WarrantyStatus)
    : 'active';
}

function computeEffectiveStatus(
  status: WarrantyStatus,
  expiresAt: Date,
  now: Date,
): WarrantyStatus {
  if (status === 'active' && expiresAt.getTime() <= now.getTime()) {
    return 'expired';
  }
  return status;
}

function addMonthsUtc(base: Date, months: number): Date {
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth() + months;
  const targetYear = year + Math.floor(month / 12);
  const targetMonth = ((month % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(base.getUTCDate(), lastDayOfTargetMonth);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
}

function serializeWarranty(record: WarrantyRecord, now: Date): PublicWarranty {
  const storedStatus = asWarrantyStatus(record.warranty.status);
  return {
    id: record.warranty.id,
    warrantyCode: record.warranty.warrantyCode,
    userId: record.warranty.userId,
    productId: record.warranty.productId,
    orderId: record.warranty.orderId,
    orderNumber: record.orderNumber,
    serialNumber: record.warranty.serialNumber,
    status: storedStatus,
    effectiveStatus: computeEffectiveStatus(storedStatus, record.warranty.expiresAt, now),
    startsAt: record.warranty.startsAt.toISOString(),
    expiresAt: record.warranty.expiresAt.toISOString(),
    coverageNotes: record.warranty.coverageNotes,
    certificateUrl: record.warranty.certificateUrl,
    product: record.product,
    createdBy: record.warranty.createdBy ?? null,
    updatedBy: record.warranty.updatedBy ?? null,
    createdAt: record.warranty.createdAt.toISOString(),
    updatedAt: record.warranty.updatedAt.toISOString(),
  };
}

export interface WarrantiesService {
  listMyWarranties(
    actor: AuthUser,
    query?: Partial<ListMyWarrantiesQuery>,
  ): Promise<CursorPage<PublicWarranty>>;
  getWarrantyById(actor: AuthUser, warrantyId: string): Promise<PublicWarranty>;
  listAdminWarranties(
    actor: AuthUser,
    query?: Partial<ListAdminWarrantiesQuery>,
  ): Promise<CursorPage<PublicWarranty>>;
  createWarranty(actor: AuthUser, body: CreateAdminWarrantyBody): Promise<PublicWarranty>;
  updateWarranty(
    actor: AuthUser,
    warrantyId: string,
    body: UpdateAdminWarrantyBody,
  ): Promise<PublicWarranty>;
  voidWarranty(actor: AuthUser, warrantyId: string): Promise<void>;
}

export function createWarrantiesService(
  repo: WarrantiesRepository,
  now: () => Date = () => new Date(),
  auditRecorder: AuditLogRecorder = noopAuditRecorder,
): WarrantiesService {
  function generateWarrantyCode(at: Date): string {
    const date = at.toISOString().slice(0, 10).replace(/-/g, '');
    return `WRN-${date}-${generateRandomCodeHex(5)}`;
  }

  return {
    async listMyWarranties(actor, query = {}) {
      assertCursorOrPage(query);
      const current = now();
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (query.page !== undefined) {
        const offset = (query.page - 1) * limit;
        const { items, total } = await repo.listOffset({
          userId: actor.id,
          status: query.status ?? 'all',
          now: current,
          limit,
          offset,
        });
        return buildOffsetPage(
          items.map((record) => publicView(serializeWarranty(record, current))),
          total,
          query.page,
          limit,
        );
      }
      const cursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;
      const rows = await repo.list({
        userId: actor.id,
        status: query.status ?? 'all',
        now: current,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });

      return buildCursorPage(
        rows.map((record) => ({
          id: record.warranty.id,
          createdAt: record.warranty.createdAt,
          record,
        })),
        limit,
        (entry) => publicView(serializeWarranty(entry.record, current)),
        (entry) => encodeCursor({ id: entry.id, createdAt: entry.createdAt }),
      );
    },

    async getWarrantyById(actor, warrantyId) {
      const found = await repo.findById(warrantyId);
      if (found === null) {
        throw new NotFoundError('Warranty not found', 'WARRANTY_NOT_FOUND');
      }
      if (actor.role !== 'admin' && found.warranty.userId !== actor.id) {
        throw new NotFoundError('Warranty not found', 'WARRANTY_NOT_FOUND');
      }
      const serialized = serializeWarranty(found, now());
      return actor.role === 'admin' ? serialized : publicView(serialized);
    },

    async listAdminWarranties(actor, query = {}) {
      assertAdminUser(actor);
      assertCursorOrPage(query);
      const current = now();
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      if (query.page !== undefined) {
        const offset = (query.page - 1) * limit;
        const { items, total } = await repo.listOffset({
          ...(query.userId !== undefined ? { userId: query.userId } : {}),
          ...(query.productId !== undefined ? { productId: query.productId } : {}),
          ...(query.orderId !== undefined ? { orderId: query.orderId } : {}),
          status: query.status ?? 'all',
          ...(query.q !== undefined ? { q: query.q } : {}),
          now: current,
          limit,
          offset,
        });
        return buildOffsetPage(
          items.map((record) => serializeWarranty(record, current)),
          total,
          query.page,
          limit,
        );
      }
      const cursor = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;
      const rows = await repo.list({
        ...(query.userId !== undefined ? { userId: query.userId } : {}),
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.orderId !== undefined ? { orderId: query.orderId } : {}),
        status: query.status ?? 'all',
        ...(query.q !== undefined ? { q: query.q } : {}),
        now: current,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });

      return buildCursorPage(
        rows.map((record) => ({
          id: record.warranty.id,
          createdAt: record.warranty.createdAt,
          record,
        })),
        limit,
        (entry) => serializeWarranty(entry.record, current),
        (entry) => encodeCursor({ id: entry.id, createdAt: entry.createdAt }),
      );
    },

    async createWarranty(actor, body) {
      assertAdminUser(actor);
      const current = now();
      const startsAt = body.startsAt !== undefined ? new Date(body.startsAt) : current;
      const expiresAt =
        body.expiresAt !== undefined
          ? new Date(body.expiresAt)
          : addMonthsUtc(startsAt, body.durationMonths);

      if (expiresAt.getTime() <= startsAt.getTime()) {
        throw new ValidationError('Invalid warranty period', [
          { field: 'expiresAt', message: 'expiresAt must be strictly after startsAt' },
        ]);
      }

      const [hasUser, hasProduct, hasOrder] = await Promise.all([
        repo.userExists(body.userId),
        repo.productExists(body.productId),
        body.orderId !== undefined && body.orderId !== null
          ? repo.orderExists(body.orderId, body.userId, body.productId)
          : Promise.resolve(true),
      ]);
      if (!hasUser) throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      if (!hasProduct) throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
      if (!hasOrder) throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');

      const created = await repo.create({
        id: generateId(),
        warrantyCode: body.warrantyCode ?? generateWarrantyCode(current),
        userId: body.userId,
        productId: body.productId,
        orderId: body.orderId ?? null,
        serialNumber: body.serialNumber ?? null,
        status: 'active',
        startsAt,
        expiresAt,
        coverageNotes: body.coverageNotes ?? null,
        certificateUrl: body.certificateUrl ?? null,
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'warranties',
        resourceId: created.warranty.id,
        resourceLabel: created.warranty.warrantyCode,
        metadata: { userId: created.warranty.userId, productId: created.warranty.productId },
      });

      return serializeWarranty(created, current);
    },

    async updateWarranty(actor, warrantyId, body) {
      assertAdminUser(actor);
      const existing = await repo.findById(warrantyId);
      if (existing === null) {
        throw new NotFoundError('Warranty not found', 'WARRANTY_NOT_FOUND');
      }

      if (
        existing.warranty.status === 'voided' &&
        body.status !== undefined &&
        body.status !== 'voided'
      ) {
        throw new ConflictError('Voided warranties cannot be reactivated', 'CONFLICT');
      }

      const nextExpiresAt = body.expiresAt !== undefined ? new Date(body.expiresAt) : undefined;
      if (
        nextExpiresAt !== undefined &&
        nextExpiresAt.getTime() <= existing.warranty.startsAt.getTime()
      ) {
        throw new ValidationError('Invalid warranty period', [
          { field: 'expiresAt', message: 'expiresAt must be strictly after startsAt' },
        ]);
      }

      const updated = await repo.update(warrantyId, {
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.serialNumber !== undefined ? { serialNumber: body.serialNumber } : {}),
        ...(nextExpiresAt !== undefined ? { expiresAt: nextExpiresAt } : {}),
        ...(body.coverageNotes !== undefined ? { coverageNotes: body.coverageNotes } : {}),
        ...(body.certificateUrl !== undefined ? { certificateUrl: body.certificateUrl } : {}),
        updatedBy: actor.id,
      });
      if (updated === null) {
        throw new NotFoundError('Warranty not found', 'WARRANTY_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'warranties',
        resourceId: updated.warranty.id,
        resourceLabel: updated.warranty.warrantyCode,
        changes: computeAuditDiff(existing.warranty, updated.warranty),
      });
      return serializeWarranty(updated, now());
    },

    async voidWarranty(actor, warrantyId) {
      assertAdminUser(actor);
      const existing = await repo.findById(warrantyId);
      const updated = await repo.update(warrantyId, { status: 'voided', updatedBy: actor.id });
      if (updated === null) {
        throw new NotFoundError('Warranty not found', 'WARRANTY_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'void',
        resource: 'warranties',
        resourceId: updated.warranty.id,
        resourceLabel: updated.warranty.warrantyCode,
        changes: existing !== null ? computeAuditDiff(existing.warranty, updated.warranty) : null,
      });
    },
  };
}
