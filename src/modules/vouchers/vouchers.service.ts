import type { VoucherRow } from '@/db/schema/vouchers.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import type { ProductSummaryRef } from '@/lib/shared/relations.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  CreateVoucherBody,
  ListAdminVouchersQuery,
  ListPublicVouchersQuery,
  UpdateVoucherBody,
  ValidateVoucherBody,
  Voucher,
  VoucherValidationResult,
} from '@/modules/vouchers/vouchers.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type {
  VoucherDiscountType,
  VouchersRepository,
  VoucherValidityFilter,
} from '@/types/vouchers.types.ts';

import { evaluateVoucherBenefit } from '@/modules/vouchers/vouchers.eligibility.ts';

export type VoucherProductsResolver = (
  productIds: readonly string[],
) => Promise<readonly ProductSummaryRef[]>;

const emptyProductsResolver: VoucherProductsResolver = () => Promise.resolve([]);

export interface VouchersService {
  listPublicVouchers(query?: ListPublicVouchersQuery): Promise<Voucher[]>;
  listAdminVouchers(actor: AuthUser, query: ListAdminVouchersQuery): Promise<CursorPage<Voucher>>;
  getAdminVoucherById(actor: AuthUser, id: string): Promise<Voucher>;
  createVoucher(actor: AuthUser, input: CreateVoucherBody): Promise<Voucher>;
  updateVoucher(actor: AuthUser, id: string, input: UpdateVoucherBody): Promise<Voucher>;
  deleteVoucher(actor: AuthUser, id: string): Promise<void>;
  validateVoucher(actor: AuthUser, input: ValidateVoucherBody): Promise<VoucherValidationResult>;
}

function computeValidityStatus(row: VoucherRow, now: Date): VoucherValidityFilter {
  if (now.getTime() < row.validFrom.getTime()) return 'upcoming';
  if (now.getTime() > row.validUntil.getTime()) return 'expired';
  return 'active';
}

function toDiscountType(raw: string): VoucherDiscountType {
  if (raw === 'fixed' || raw === 'percentage' || raw === 'none') return raw;
  return 'fixed';
}

export function serializeVoucher(
  row: VoucherRow,
  now: Date = new Date(),
  products: readonly ProductSummaryRef[] = [],
): Voucher {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    validFrom: row.validFrom.toISOString(),
    validUntil: row.validUntil.toISOString(),
    validityStatus: computeValidityStatus(row, now),
    minPurchaseIdr: row.minPurchaseIdr,
    productIds: [...row.applicableProductIds],
    products: products.map((product) => ({
      id: product.id,
      name: product.name,
      slug: product.slug,
    })),
    oneTimePerCustomer: row.oneTimePerCustomer,
    maxTotalUses: row.maxTotalUses,
    usedCount: row.usedCount,
    discountType: toDiscountType(row.discountType),
    discountValue: row.discountValue,
    maxDiscountIdr: row.maxDiscountIdr,
    freeShipping: row.freeShipping,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertValidVoucherInvariants(state: {
  readonly validFrom: Date;
  readonly validUntil: Date;
  readonly discountType: VoucherDiscountType;
  readonly discountValue: number;
  readonly freeShipping: boolean;
}): void {
  if (state.validUntil.getTime() < state.validFrom.getTime()) {
    throw new ValidationError('Invalid voucher validity window', [
      { field: 'validUntil', message: 'validUntil must be on or after validFrom' },
    ]);
  }
  if (
    state.discountType === 'percentage' &&
    (state.discountValue < 1 || state.discountValue > 100)
  ) {
    throw new ValidationError('Invalid percentage discount', [
      { field: 'discountValue', message: 'Percentage discountValue must be between 1 and 100' },
    ]);
  }
  if (state.discountType === 'none' && state.discountValue > 0) {
    throw new ValidationError('Invalid discount value', [
      { field: 'discountValue', message: 'discountValue must be 0 when discountType is none' },
    ]);
  }
  const hasDiscount = state.discountType !== 'none' && state.discountValue > 0;
  if (!hasDiscount && !state.freeShipping) {
    throw new ValidationError('Voucher must provide at least one benefit', [
      { field: 'discountValue', message: 'Provide a positive discount or enable freeShipping' },
    ]);
  }
}

export function createVouchersService(
  vouchersRepo: VouchersRepository,
  options: {
    readonly now?: () => Date;
    readonly resolveProducts?: VoucherProductsResolver;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): VouchersService {
  const getNow = options.now ?? (() => new Date());
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;
  const hasProductsResolver = options.resolveProducts !== undefined;
  const resolveProducts = options.resolveProducts ?? emptyProductsResolver;

  async function validateProductIds(
    productIds: readonly string[],
  ): Promise<readonly ProductSummaryRef[]> {
    if (productIds.length === 0 || !hasProductsResolver) {
      return [];
    }
    const uniqueIds = [...new Set(productIds)];
    const resolved = await resolveProducts(uniqueIds);
    if (resolved.length !== uniqueIds.length) {
      throw new NotFoundError(
        'One or more wired products were not found or are inactive',
        'PRODUCT_NOT_FOUND',
      );
    }
    const byId = new Map(resolved.map((product) => [product.id, product]));
    return uniqueIds
      .map((id) => byId.get(id))
      .filter((product): product is ProductSummaryRef => product !== undefined);
  }

  async function hydrateVouchers(rows: readonly VoucherRow[], now: Date): Promise<Voucher[]> {
    const allIds = [...new Set(rows.flatMap((row) => row.applicableProductIds))];
    const resolved = allIds.length > 0 && hasProductsResolver ? await resolveProducts(allIds) : [];
    const byId = new Map(resolved.map((product) => [product.id, product]));

    return rows.map((row) => {
      const products = row.applicableProductIds
        .map((id) => byId.get(id))
        .filter((product): product is ProductSummaryRef => product !== undefined);
      return serializeVoucher(row, now, products);
    });
  }

  async function hydrateSingleVoucher(row: VoucherRow, now: Date): Promise<Voucher> {
    const [hydrated] = await hydrateVouchers([row], now);
    if (hydrated === undefined) {
      return serializeVoucher(row, now);
    }
    return hydrated;
  }

  return {
    async listPublicVouchers(query: ListPublicVouchersQuery = {}): Promise<Voucher[]> {
      const current = getNow();
      const rows = await vouchersRepo.listAdminCursor({
        limit: 50,
        status: 'active',
        validity: 'active',
        excludeExhausted: true,
        ...(query.productId !== undefined ? { applicableToProductId: query.productId } : {}),
        now: current,
      });

      const available = rows.filter((row) => {
        if (row.maxTotalUses !== null && row.usedCount >= row.maxTotalUses) {
          return false;
        }
        if (
          query.productId !== undefined &&
          row.applicableProductIds.length > 0 &&
          !row.applicableProductIds.includes(query.productId)
        ) {
          return false;
        }
        return true;
      });

      const hydrated = await hydrateVouchers(available, current);
      return hydrated.map((voucher) => publicView(voucher));
    },

    async listAdminVouchers(
      actor: AuthUser,
      query: ListAdminVouchersQuery,
    ): Promise<CursorPage<Voucher>> {
      assertAdminUser(actor);
      const now = getNow();

      const filters = {
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.validity !== undefined ? { validity: query.validity } : {}),
        ...(query.freeShipping !== undefined ? { freeShipping: query.freeShipping } : {}),
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
        now,
      };

      const rawPage = await paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          vouchersRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          vouchersRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: (row) => row,
      });

      return {
        data: await hydrateVouchers(rawPage.data, now),
        meta: rawPage.meta,
      };
    },

    async getAdminVoucherById(actor: AuthUser, id: string): Promise<Voucher> {
      assertAdminUser(actor);

      const found = await vouchersRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }
      return hydrateSingleVoucher(found, getNow());
    },

    async createVoucher(actor: AuthUser, input: CreateVoucherBody): Promise<Voucher> {
      assertAdminUser(actor);

      assertValidVoucherInvariants({
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        discountType: input.discountType,
        discountValue: input.discountValue,
        freeShipping: input.freeShipping,
      });

      const resolvedProducts = await validateProductIds(input.productIds);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const created = await vouchersRepo.create({
        id: generateId(),
        code: input.code,
        name: input.name,
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        minPurchaseIdr: input.minPurchaseIdr,
        applicableProductIds: input.productIds,
        oneTimePerCustomer: input.oneTimePerCustomer,
        maxTotalUses: input.maxTotalUses ?? null,
        discountType: input.discountType,
        discountValue: input.discountValue,
        maxDiscountIdr: input.maxDiscountIdr ?? null,
        freeShipping: input.freeShipping,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : getNow(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'vouchers',
        resourceId: created.id,
        resourceLabel: created.code,
        metadata: { name: created.name, discountType: created.discountType },
      });

      return serializeVoucher(created, getNow(), resolvedProducts);
    },

    async updateVoucher(actor: AuthUser, id: string, input: UpdateVoucherBody): Promise<Voucher> {
      assertAdminUser(actor);

      const existing = await vouchersRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }

      const nextValidFrom = input.validFrom ?? existing.validFrom;
      const nextValidUntil = input.validUntil ?? existing.validUntil;
      const nextDiscountType = input.discountType ?? toDiscountType(existing.discountType);
      const nextDiscountValue =
        input.discountValue ?? (input.discountType === 'none' ? 0 : existing.discountValue);
      const nextFreeShipping = input.freeShipping ?? existing.freeShipping;

      assertValidVoucherInvariants({
        validFrom: nextValidFrom,
        validUntil: nextValidUntil,
        discountType: nextDiscountType,
        discountValue: nextDiscountValue,
        freeShipping: nextFreeShipping,
      });

      if (
        input.maxTotalUses !== undefined &&
        input.maxTotalUses !== null &&
        input.maxTotalUses < existing.usedCount
      ) {
        throw new ValidationError('maxTotalUses cannot be less than current usedCount', [
          {
            field: 'maxTotalUses',
            message: `Must be at least ${existing.usedCount} (current redemption count)`,
          },
        ]);
      }

      if (input.productIds !== undefined) {
        await validateProductIds(input.productIds);
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? getNow()),
            }
          : {};

      const updated = await vouchersRepo.updateById(id, {
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
        ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
        ...(input.minPurchaseIdr !== undefined ? { minPurchaseIdr: input.minPurchaseIdr } : {}),
        ...(input.productIds !== undefined ? { applicableProductIds: input.productIds } : {}),
        ...(input.oneTimePerCustomer !== undefined
          ? { oneTimePerCustomer: input.oneTimePerCustomer }
          : {}),
        ...(input.maxTotalUses !== undefined ? { maxTotalUses: input.maxTotalUses } : {}),
        ...(input.discountType !== undefined ? { discountType: input.discountType } : {}),
        ...(input.discountValue !== undefined || input.discountType === 'none'
          ? { discountValue: nextDiscountValue }
          : {}),
        ...(input.maxDiscountIdr !== undefined ? { maxDiscountIdr: input.maxDiscountIdr } : {}),
        ...(input.freeShipping !== undefined ? { freeShipping: input.freeShipping } : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'vouchers',
        resourceId: updated.id,
        resourceLabel: updated.code,
        changes: computeAuditDiff(existing, updated),
      });
      return hydrateSingleVoucher(updated, getNow());
    },

    async deleteVoucher(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await vouchersRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }

      await vouchersRepo.softDeleteById(id, existing.deletedAt ?? getNow(), actor.id);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'vouchers',
        resourceId: existing.id,
        resourceLabel: existing.code,
      });
    },

    async validateVoucher(
      actor: AuthUser,
      input: ValidateVoucherBody,
    ): Promise<VoucherValidationResult> {
      const now = getNow();
      const voucher = await vouchersRepo.findActiveByCode(input.code);
      if (voucher === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }

      const previousUses = voucher.oneTimePerCustomer
        ? await vouchersRepo.countCustomerRedemptions(voucher.id, actor.id)
        : 0;

      const benefit = evaluateVoucherBenefit({
        voucher,
        now,
        subtotalIdr: input.subtotalIdr,
        shippingIdr: input.shippingIdr,
        ...(input.productIds !== undefined ? { productIds: input.productIds } : {}),
        ...(input.items !== undefined ? { items: input.items } : {}),
        previousCustomerUses: previousUses,
      });

      const hydrated = await hydrateSingleVoucher(voucher, now);
      return {
        voucher: publicView(hydrated),
        discountIdr: benefit.discountIdr,
        shippingDiscountIdr: benefit.shippingDiscountIdr,
        freeShipping: benefit.freeShipping,
        finalTotalIdr: benefit.finalTotalIdr,
      };
    },
  };
}
