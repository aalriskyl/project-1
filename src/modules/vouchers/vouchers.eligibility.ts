import type { VoucherRow } from '@/db/schema/vouchers.ts';
import { AppError } from '@/lib/shared/errors.ts';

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

export interface VoucherEvaluationInput {
  readonly voucher: VoucherRow;
  readonly now: Date;
  readonly subtotalIdr: number;
  readonly shippingIdr: number;
  readonly regencyCode?: string;
  readonly previousCustomerUses: number;
}

export interface VoucherBenefit {
  readonly discountIdr: number;
  readonly shippingDiscountIdr: number;
  readonly freeShipping: boolean;
  readonly finalTotalIdr: number;
}

/**
 * Evaluates all voucher eligibility constraints and computes server-side discount totals.
 * Shared between `POST /v1/vouchers/validate` and atomic checkout redemption so both paths
 * enforce identical rules.
 */
export function evaluateVoucherBenefit(input: VoucherEvaluationInput): VoucherBenefit {
  const { voucher, now, subtotalIdr, shippingIdr, regencyCode, previousCustomerUses } = input;

  if (now.getTime() < voucher.validFrom.getTime()) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Voucher belum berlaku');
  }
  if (now.getTime() > voucher.validUntil.getTime()) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Masa berlaku voucher sudah berakhir');
  }
  if (voucher.maxTotalUses !== null && voucher.usedCount >= voucher.maxTotalUses) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Kuota voucher sudah habis');
  }
  if (subtotalIdr < voucher.minPurchaseIdr) {
    throw new AppError(
      422,
      'VOUCHER_INELIGIBLE',
      `Minimal pembelian untuk voucher ini adalah Rp ${voucher.minPurchaseIdr.toLocaleString('id-ID')}`,
    );
  }

  if (voucher.jabodetabekOnly) {
    if (regencyCode === undefined) {
      throw new AppError(
        422,
        'VOUCHER_INELIGIBLE',
        'Pilih alamat pengiriman terlebih dahulu (voucher khusus area Jabodetabek)',
      );
    }
    if (!JABODETABEK_REGENCY_CODES.has(regencyCode)) {
      throw new AppError(
        422,
        'VOUCHER_INELIGIBLE',
        'Voucher ini hanya berlaku untuk area Jabodetabek',
      );
    }
  }

  if (voucher.allowedRegencyCodes.length > 0) {
    if (regencyCode === undefined) {
      throw new AppError(
        422,
        'VOUCHER_INELIGIBLE',
        'Pilih alamat pengiriman terlebih dahulu untuk memverifikasi cakupan daerah voucher',
      );
    }
    if (!voucher.allowedRegencyCodes.includes(regencyCode)) {
      throw new AppError(
        422,
        'VOUCHER_INELIGIBLE',
        'Voucher ini tidak berlaku untuk wilayah pengiriman Anda',
      );
    }
  }

  if (voucher.oneTimePerCustomer && previousCustomerUses > 0) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Voucher ini maksimal digunakan 1x per customer');
  }

  let rawDiscount = 0;
  if (voucher.discountType === 'fixed') {
    rawDiscount = voucher.discountValue;
  } else if (voucher.discountType === 'percentage') {
    rawDiscount = Math.floor((subtotalIdr * voucher.discountValue) / 100);
    if (voucher.maxDiscountIdr !== null) {
      rawDiscount = Math.min(rawDiscount, voucher.maxDiscountIdr);
    }
  }
  const discountIdr = Math.min(rawDiscount, subtotalIdr);
  const shippingDiscountIdr = voucher.freeShipping ? shippingIdr : 0;
  const finalTotalIdr = Math.max(
    0,
    subtotalIdr - discountIdr + (shippingIdr - shippingDiscountIdr),
  );

  return {
    discountIdr,
    shippingDiscountIdr,
    freeShipping: voucher.freeShipping,
    finalTotalIdr,
  };
}
