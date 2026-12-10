/**
 * Shared client-side validation regexes, enums, reserved slugs, and field limits
 * mirroring Project 1 API's server-side Zod schemas.
 *
 * Zero dependencies — safe to import directly in Next.js / React / browser bundles.
 */

export const CRUD_REGEX = {
  /** Kebab-case slug for categories (max 140), brands (max 64), products (max 220), articles (max 280). */
  slug: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,

  /** Strict E.164 phone number used by Users (`PATCH /v1/users/me`, Admin Users), e.g. `+6281234567890`. */
  phoneE164: /^\+[1-9]\d{7,14}$/,

  /** Flexible local/international phone input used by Addresses (`recipientPhone`) & Inquiries (`phone`). */
  phoneFlexible: /^[0-9+()\- ]+$/,

  /** 5-digit Indonesian postal code (kode pos) used by Addresses (`postalCode`). */
  postalCodeId: /^\d{5}$/,

  /** 6-digit numeric WhatsApp OTP code (`POST /v1/auth/whatsapp/verify-otp`). */
  whatsAppOtp: /^\d{6}$/,

  /** `snake_case` specification key used by Categories (`specSchema[].key`) & Products (`specs`). */
  specKey: /^[a-z][a-z0-9_]{0,63}$/,

  /** Numeric literal for Products `?specs=key:gte:value` filter clauses. */
  numericLiteral: /^-?\d+(?:\.\d+)?$/,

  /** Voucher code (trim & uppercase before testing), e.g. `PROMO2026`. */
  voucherCode: /^[A-Z0-9_-]{2,64}$/,

  /** 2-digit Indonesian Kemendagri province code for Shipping Zones (`provinceCode`), e.g. `"31"`. */
  provinceCode: /^\d{2}$/,

  /** Canonical Kemendagri dotted region code (`31`, `31.71`, `31.71.01`, `31.71.01.1001`). */
  regionCodeDotted: /^\d{2}(?:\.\d{2}){0,2}(?:\.\d{4})?$/,

  /** Legacy dotted region code accepted by `/v1/regions/*` & Addresses. */
  regionCodeLegacy: /^\d+(?:\.\d+){0,3}$/,

  /** Undotted numeric region code (`31`, `3171`, `317101`, `3171011001`). */
  regionCodeUndotted: /^\d+$/,

  /** ISO date-only string (`YYYY-MM-DD`) accepted by Commerce pickup, Vouchers, and Dashboard filters. */
  isoDateOnly: /^\d{4}-\d{2}-\d{2}$/,

  /** `Idempotency-Key` header format for Inquiries & Checkout. */
  idempotencyKey: /^[A-Za-z0-9._:-]+$/,

  /** Standard UUID / UUIDv7 format for entity IDs. */
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,

  /** Practical client-side email check (server validates with Zod `z.email()`). */
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
} as const;

export const RESERVED_SLUGS = {
  brands: ['select'] as readonly string[],
  categories: ['select'] as readonly string[],
  products: ['compare', 'recommendations', 'select'] as readonly string[],
} as const;

export const CRUD_ENUMS = {
  recordStatuses: ['active', 'inactive'] as const,
  productTypes: ['equipment', 'sparepart'] as const,
  brandScopes: ['equipment', 'sparepart', 'both'] as const,
  specFieldTypes: ['number', 'text', 'boolean'] as const,
  mediaTypes: ['image', 'video'] as const,
  deliveryMethods: ['truck_delivery', 'pickup'] as const,
  orderStatuses: [
    'awaiting_quote',
    'pending_payment',
    'paid',
    'processing',
    'shipped',
    'completed',
    'cancelled',
    'expired',
  ] as const,
  voucherDiscountTypes: ['fixed', 'percentage', 'none'] as const,
  warrantyStatuses: ['active', 'expired', 'voided'] as const,
  inquiryStatuses: ['new', 'contacted', 'closed'] as const,
  inquiryLocations: ['tangerang', 'jakarta', 'makassar', 'surabaya', 'bekasi'] as const,
  seoEntityTypes: ['product', 'category', 'article'] as const,
} as const;

export const CRUD_LIMITS = {
  auth: {
    emailMax: 255,
    passwordMin: 12,
    passwordMax: 128,
    displayNameMin: 1,
    displayNameMax: 120,
    phoneMin: 8,
    phoneMax: 24,
    otpLength: 6,
  },
  users: {
    displayNameMin: 1,
    displayNameMax: 120,
    emailMax: 255,
  },
  addresses: {
    maxPerUser: 3,
    labelMin: 1,
    labelMax: 60,
    recipientNameMin: 2,
    recipientNameMax: 160,
    phoneMin: 6,
    phoneMax: 24,
    postalCodeLength: 5,
    streetAddressMin: 5,
    streetAddressMax: 500,
    notesMax: 255,
  },
  categories: {
    nameMin: 1,
    nameMax: 120,
    slugMax: 140,
    descriptionMax: 5_000,
    sortOrderMax: 100_000,
    specSchemaMaxFields: 50,
    specLabelMax: 120,
    specUnitMax: 32,
  },
  brands: {
    nameMin: 1,
    nameMax: 120,
    slugMax: 64,
    descriptionMax: 1_000,
    sortOrderMax: 10_000,
  },
  products: {
    nameMin: 1,
    nameMax: 200,
    slugMax: 220,
    skuMax: 80,
    descriptionMdMax: 50_000,
    mediaMaxItems: 20,
    customSpecsMaxItems: 30,
    compareMinIds: 2,
    compareMaxIds: 4,
  },
  articles: {
    titleMin: 3,
    titleMax: 255,
    slugMax: 280,
    excerptMax: 600,
    contentMdMin: 1,
    contentMdMax: 200_000,
    tagsMaxCount: 12,
    tagMaxLength: 48,
    relatedProductsMaxCount: 20,
  },
  clients: {
    nameMin: 1,
    nameMax: 160,
    urlMax: 2_048,
    sortOrderMax: 10_000,
  },
  reviews: {
    ratingMin: 1,
    ratingMax: 5,
    commentMax: 2_000,
    imageUrlsMaxCount: 5,
  },
  inquiries: {
    nameMin: 2,
    nameMax: 160,
    phoneMin: 6,
    phoneMax: 32,
    messageMax: 5_000,
    itemsMaxCount: 50,
  },
  vouchers: {
    codeMin: 2,
    codeMax: 64,
    nameMin: 1,
    nameMax: 160,
    percentageMax: 100,
  },
  seo: {
    metaTitleMax: 160,
    metaDescriptionMax: 320,
    focusKeywordMax: 120,
  },
  bulk: {
    maxIds: 100,
  },
} as const;

export function isValidSlug(value: string, entity?: keyof typeof RESERVED_SLUGS): boolean {
  const trimmed = value.trim();
  if (!CRUD_REGEX.slug.test(trimmed)) return false;
  if (entity !== undefined && RESERVED_SLUGS[entity].includes(trimmed)) return false;
  return true;
}

export function isValidPhoneE164(value: string): boolean {
  return CRUD_REGEX.phoneE164.test(value.trim());
}

export function isValidPostalCodeId(value: string): boolean {
  return CRUD_REGEX.postalCodeId.test(value.trim());
}

export function isValidWhatsAppOtp(value: string): boolean {
  return CRUD_REGEX.whatsAppOtp.test(value.trim());
}

export function isValidSpecKey(value: string): boolean {
  return CRUD_REGEX.specKey.test(value);
}

export function isValidVoucherCode(value: string): boolean {
  return CRUD_REGEX.voucherCode.test(value.trim().toUpperCase());
}

export function isValidRegionCode(value: string): boolean {
  const trimmed = value.trim();
  return (
    CRUD_REGEX.regionCodeDotted.test(trimmed) ||
    CRUD_REGEX.regionCodeLegacy.test(trimmed) ||
    CRUD_REGEX.regionCodeUndotted.test(trimmed)
  );
}
