import type { VoucherRow } from '@/db/schema/vouchers.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { AppError, NotFoundError, ValidationError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  CreateVoucherBody,
  ListAdminVouchersQuery,
  UpdateVoucherBody,
  ValidateVoucherBody,
  Voucher,
  VoucherValidationResult,
} from '@/modules/vouchers/vouchers.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import type {
  VoucherDiscountType,
  VouchersRepository,
  VoucherValidityFilter,
} from '@/types/vouchers.types.ts';

/** Official Kepmendagri level-2 Kabupaten/Kota codes covering Jabodetabek. */
export const JABODETABEK_REGENCY_CODES: ReadonlySet<string> = new Set([
  '31.01', // Kab. Administrasi Kepulauan Seribu
  '31.71', // Kota Administrasi Jakarta Pusat
  '31.72', // Kota Administrasi Jakarta Utara
  '31.73', // Kota Administrasi Jakarta Barat
  '31.74', // Kota Administrasi Jakarta Selatan
  '31.75', // Kota Administrasi Jakarta Timur
  '32.01', // Kab. Bogor
  '32.16', // Kab. Bekasi
  '32.71', // Kota Bogor
  '32.75', // Kota Bekasi
  '32.76', // Kota Depok
  '36.03', // Kab. Tangerang
  '36.71', // Kota Tangerang
  '36.74', // Kota Tangerang Selatan
]);

export interface VouchersService {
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

export function serializeVoucher(row: VoucherRow, now: Date = new Date()): Voucher {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    validFrom: row.validFrom.toISOString(),
    validUntil: row.validUntil.toISOString(),
    validityStatus: computeValidityStatus(row, now),
    minPurchaseIdr: row.minPurchaseIdr,
    jabodetabekOnly: row.jabodetabekOnly,
    allowedRegencyCodes: [...row.allowedRegencyCodes],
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
  options: { readonly now?: () => Date } = {},
): VouchersService {
  const getNow = options.now ?? (() => new Date());

  return {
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
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
        now,
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          vouchersRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          vouchersRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: (row) => serializeVoucher(row, now),
      });
    },

    async getAdminVoucherById(actor: AuthUser, id: string): Promise<Voucher> {
      assertAdminUser(actor);

      const found = await vouchersRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }
      return serializeVoucher(found, getNow());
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

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const created = await vouchersRepo.create({
        id: generateId(),
        code: input.code,
        name: input.name,
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        minPurchaseIdr: input.minPurchaseIdr,
        jabodetabekOnly: input.jabodetabekOnly,
        allowedRegencyCodes: input.allowedRegencyCodes,
        oneTimePerCustomer: input.oneTimePerCustomer,
        maxTotalUses: input.maxTotalUses ?? null,
        discountType: input.discountType,
        discountValue: input.discountValue,
        maxDiscountIdr: input.maxDiscountIdr ?? null,
        freeShipping: input.freeShipping,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : getNow(),
      });

      return serializeVoucher(created, getNow());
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
        ...(input.jabodetabekOnly !== undefined ? { jabodetabekOnly: input.jabodetabekOnly } : {}),
        ...(input.allowedRegencyCodes !== undefined
          ? { allowedRegencyCodes: input.allowedRegencyCodes }
          : {}),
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
      });

      if (updated === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }
      return serializeVoucher(updated, getNow());
    },

    async deleteVoucher(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await vouchersRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Voucher not found', 'VOUCHER_NOT_FOUND');
      }

      await vouchersRepo.softDeleteById(id, existing.deletedAt ?? getNow());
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

      if (now.getTime() < voucher.validFrom.getTime()) {
        throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Voucher belum berlaku');
      }
      if (now.getTime() > voucher.validUntil.getTime()) {
        throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Masa berlaku voucher sudah berakhir');
      }
      if (voucher.maxTotalUses !== null && voucher.usedCount >= voucher.maxTotalUses) {
        throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Kuota voucher sudah habis');
      }
      if (input.subtotalIdr < voucher.minPurchaseIdr) {
        throw new AppError(
          422,
          'VOUCHER_INELIGIBLE',
          `Minimal pembelian untuk voucher ini adalah Rp ${voucher.minPurchaseIdr.toLocaleString('id-ID')}`,
        );
      }

      if (voucher.jabodetabekOnly) {
        if (input.regencyCode === undefined) {
          throw new AppError(
            422,
            'VOUCHER_INELIGIBLE',
            'Pilih alamat pengiriman terlebih dahulu (voucher khusus area Jabodetabek)',
          );
        }
        if (!JABODETABEK_REGENCY_CODES.has(input.regencyCode)) {
          throw new AppError(
            422,
            'VOUCHER_INELIGIBLE',
            'Voucher ini hanya berlaku untuk area Jabodetabek',
          );
        }
      }

      if (voucher.allowedRegencyCodes.length > 0) {
        if (input.regencyCode === undefined) {
          throw new AppError(
            422,
            'VOUCHER_INELIGIBLE',
            'Pilih alamat pengiriman terlebih dahulu untuk memverifikasi cakupan daerah voucher',
          );
        }
        if (!voucher.allowedRegencyCodes.includes(input.regencyCode)) {
          throw new AppError(
            422,
            'VOUCHER_INELIGIBLE',
            'Voucher ini tidak berlaku untuk wilayah pengiriman Anda',
          );
        }
      }

      if (voucher.oneTimePerCustomer) {
        const previousUses = await vouchersRepo.countCustomerRedemptions(voucher.id, actor.id);
        if (previousUses > 0) {
          throw new AppError(
            422,
            'VOUCHER_INELIGIBLE',
            'Voucher ini maksimal digunakan 1x per customer',
          );
        }
      }

      const discountType = toDiscountType(voucher.discountType);
      let rawDiscount = 0;
      if (discountType === 'fixed') {
        rawDiscount = voucher.discountValue;
      } else if (discountType === 'percentage') {
        rawDiscount = Math.floor((input.subtotalIdr * voucher.discountValue) / 100);
        if (voucher.maxDiscountIdr !== null) {
          rawDiscount = Math.min(rawDiscount, voucher.maxDiscountIdr);
        }
      }
      const discountIdr = Math.min(rawDiscount, input.subtotalIdr);
      const shippingDiscountIdr = voucher.freeShipping ? input.shippingIdr : 0;
      const finalTotalIdr = Math.max(
        0,
        input.subtotalIdr - discountIdr + (input.shippingIdr - shippingDiscountIdr),
      );

      return {
        voucher: publicView(serializeVoucher(voucher, now)),
        discountIdr,
        shippingDiscountIdr,
        freeShipping: voucher.freeShipping,
        finalTotalIdr,
      };
    },
  };
}
