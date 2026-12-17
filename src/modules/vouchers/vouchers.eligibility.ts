import type { VoucherRow } from '@/db/schema/vouchers.ts';
import { AppError } from '@/lib/shared/errors.ts';

export interface VoucherItemInput {
  readonly productId: string;
  readonly lineTotalIdr: number;
}

export interface VoucherEvaluationInput {
  readonly voucher: VoucherRow;
  readonly now: Date;
  readonly subtotalIdr: number;
  readonly shippingIdr: number;
  readonly productIds?: readonly string[];
  readonly items?: readonly VoucherItemInput[];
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
  const { voucher, now, subtotalIdr, shippingIdr, productIds, items, previousCustomerUses } = input;

  if (now.getTime() < voucher.validFrom.getTime()) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Voucher belum berlaku');
  }
  if (now.getTime() > voucher.validUntil.getTime()) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Masa berlaku voucher sudah berakhir');
  }
  if (voucher.maxTotalUses !== null && voucher.usedCount >= voucher.maxTotalUses) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Kuota voucher sudah habis');
  }

  let eligibleSubtotalIdr = subtotalIdr;
  if (voucher.applicableProductIds.length > 0) {
    const allowedSet = new Set(voucher.applicableProductIds);
    if (items !== undefined && items.length > 0) {
      const matchingItems = items.filter((item) => allowedSet.has(item.productId));
      if (matchingItems.length === 0) {
        throw new AppError(
          422,
          'VOUCHER_INELIGIBLE',
          'Voucher ini tidak berlaku untuk produk di keranjang Anda',
        );
      }
      eligibleSubtotalIdr = matchingItems.reduce((sum, item) => sum + item.lineTotalIdr, 0);
    } else if (productIds !== undefined && productIds.length > 0) {
      if (!productIds.some((id) => allowedSet.has(id))) {
        throw new AppError(
          422,
          'VOUCHER_INELIGIBLE',
          'Voucher ini tidak berlaku untuk produk yang dipilih',
        );
      }
    } else {
      throw new AppError(
        422,
        'VOUCHER_INELIGIBLE',
        'Voucher ini hanya berlaku untuk produk tertentu',
      );
    }
  }

  if (eligibleSubtotalIdr < voucher.minPurchaseIdr) {
    throw new AppError(
      422,
      'VOUCHER_INELIGIBLE',
      `Minimal pembelian untuk voucher ini adalah Rp ${voucher.minPurchaseIdr.toLocaleString('id-ID')}`,
    );
  }

  if (voucher.oneTimePerCustomer && previousCustomerUses > 0) {
    throw new AppError(422, 'VOUCHER_INELIGIBLE', 'Voucher ini maksimal digunakan 1x per customer');
  }

  let rawDiscount = 0;
  if (voucher.discountType === 'fixed') {
    rawDiscount = voucher.discountValue;
  } else if (voucher.discountType === 'percentage') {
    rawDiscount = Math.floor((eligibleSubtotalIdr * voucher.discountValue) / 100);
    if (voucher.maxDiscountIdr !== null) {
      rawDiscount = Math.min(rawDiscount, voucher.maxDiscountIdr);
    }
  }
  const discountIdr = Math.min(rawDiscount, eligibleSubtotalIdr, subtotalIdr);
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
