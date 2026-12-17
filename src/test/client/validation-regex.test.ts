import { describe, expect, test } from 'bun:test';
import {
  CRUD_ENUMS,
  CRUD_LIMITS,
  isValidIdempotencyKey,
  isValidSalesName,
  isValidSlug,
  isValidVoucherCode,
} from '../../../client/validation-regex.ts';
import { MAX_BULK_IDS } from '@/lib/api/bulk.ts';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGE_UPLOAD_BYTES,
  MEDIA_FOLDERS,
} from '@/lib/integrations/storage.ts';
import { BRAND_SCOPES } from '@/modules/brands/brands.schema.ts';
import {
  ADMIN_ORDER_TARGET_STATUSES,
  DELIVERY_METHODS,
  ORDER_STATUSES,
} from '@/modules/commerce/commerce.schema.ts';
import { INQUIRY_LOCATIONS, INQUIRY_STATUSES } from '@/modules/inquiries/inquiries.schema.ts';
import {
  PRODUCT_SORT_OPTIONS,
  PRODUCT_SPEC_FILTER_OPS,
  PRODUCT_TYPES,
} from '@/modules/products/products.schema.ts';
import {
  VOUCHER_DISCOUNT_TYPES,
  VOUCHER_VALIDITY_STATUSES,
} from '@/modules/vouchers/vouchers.schema.ts';
import { WARRANTY_STATUSES } from '@/db/schema/warranties.ts';
import { USER_ROLES } from '@/types/app.ts';
import { AUDIT_ACTIONS, AUDIT_RESOURCES } from '@/types/audit.types.ts';

describe('client/validation-regex parity with server schemas', () => {
  test('CRUD_ENUMS stay synchronized with backend domain enums', () => {
    expect([...CRUD_ENUMS.userRoles]).toEqual([...USER_ROLES]);
    expect([...CRUD_ENUMS.productTypes]).toEqual([...PRODUCT_TYPES]);
    expect([...CRUD_ENUMS.productSortOptions]).toEqual([...PRODUCT_SORT_OPTIONS]);
    expect([...CRUD_ENUMS.productSpecFilterOps]).toEqual([...PRODUCT_SPEC_FILTER_OPS]);
    expect([...CRUD_ENUMS.brandScopes]).toEqual([...BRAND_SCOPES]);
    expect([...CRUD_ENUMS.mediaFolders]).toEqual([...MEDIA_FOLDERS]);
    expect([...CRUD_ENUMS.allowedImageMimeTypes]).toEqual([...ALLOWED_IMAGE_MIME_TYPES]);
    expect(new Set(CRUD_ENUMS.deliveryMethods)).toEqual(new Set(DELIVERY_METHODS));
    expect([...CRUD_ENUMS.orderStatuses]).toEqual([...ORDER_STATUSES]);
    expect([...CRUD_ENUMS.adminOrderTargetStatuses]).toEqual([...ADMIN_ORDER_TARGET_STATUSES]);
    expect([...CRUD_ENUMS.voucherDiscountTypes]).toEqual([...VOUCHER_DISCOUNT_TYPES]);
    expect([...CRUD_ENUMS.voucherValidityStatuses]).toEqual([...VOUCHER_VALIDITY_STATUSES]);
    expect([...CRUD_ENUMS.warrantyStatuses]).toEqual([...WARRANTY_STATUSES]);
    expect([...CRUD_ENUMS.inquiryStatuses]).toEqual([...INQUIRY_STATUSES]);
    expect([...CRUD_ENUMS.inquiryLocations]).toEqual([...INQUIRY_LOCATIONS]);
    expect([...CRUD_ENUMS.auditResources]).toEqual([...AUDIT_RESOURCES]);
    expect([...CRUD_ENUMS.auditActions]).toEqual([...AUDIT_ACTIONS]);
  });

  test('CRUD_LIMITS match key backend constants and helpers validate boundaries', () => {
    expect(CRUD_LIMITS.media.maxImageUploadBytes).toBe(MAX_IMAGE_UPLOAD_BYTES);
    expect(CRUD_LIMITS.bulk.maxIds).toBe(MAX_BULK_IDS);
    expect(CRUD_LIMITS.campaigns.nameMax).toBe(160);
    expect(CRUD_LIMITS.products.nameMin).toBe(2);
    expect(CRUD_LIMITS.products.nameMax).toBe(255);
    expect(CRUD_LIMITS.products.descriptionMdMax).toBe(100_000);
    expect(CRUD_LIMITS.inquiries.nameMax).toBe(120);
    expect(CRUD_LIMITS.inquiries.messageMin).toBe(10);

    expect(isValidSlug('tsuzumi-genset-30kva', 'products')).toBe(true);
    expect(isValidSlug('compare', 'products')).toBe(false);
    expect(isValidVoucherCode('promo_2026')).toBe(true);
    expect(isValidSalesName('Andi_S')).toBe(true);
    expect(isValidSalesName('A')).toBe(false);
    expect(isValidSalesName('Andi@123')).toBe(false);
    expect(isValidIdempotencyKey('rfq-01936c8e-7f2a')).toBe(true);
    expect(isValidIdempotencyKey('short')).toBe(false);
  });
});
