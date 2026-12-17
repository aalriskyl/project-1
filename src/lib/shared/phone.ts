import { z } from '@hono/zod-openapi';

const PHONE_SEPARATOR_RE = /[\s\-().]+/g;
const PHONE_INPUT_CHAR_RE = /^[0-9+()\- ]+$/;
export const PHONE_E164_RE = /^\+[1-9]\d{7,14}$/;

/**
 * Normalizes common Indonesian and international phone inputs into canonical E.164 (`+<country><number>`).
 * Examples:
 * - `0812-3456-7890` -> `+6281234567890`
 * - `6281234567890`  -> `+6281234567890`
 * - `006281234567890` -> `+6281234567890`
 * - `+62081234567890` -> `+6281234567890`
 * - `+62 812 3456 7890` -> `+6281234567890`
 */
export function normalizePhoneToE164(raw: string): string {
  let cleaned = raw.trim().replace(PHONE_SEPARATOR_RE, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }
  if (/^\+?620+/.test(cleaned)) {
    return cleaned.replace(/^\+?620+/, '+62');
  }
  if (cleaned.startsWith('0')) {
    return `+62${cleaned.slice(1)}`;
  }
  if (cleaned.startsWith('62') && !cleaned.startsWith('+')) {
    return `+${cleaned}`;
  }
  return cleaned;
}

/**
 * Shared Zod phone schema for customer-facing inputs (Inquiries, Addresses, Checkout, WhatsApp OTP).
 * Accepts local Indonesian (`08...`), country-code (`628...`), or international E.164 (`+628...`)
 * numbers with optional formatting separators and normalizes them to canonical E.164 (`+6281234567890`).
 */
export const NormalizedPhoneSchema = z
  .string()
  .trim()
  .min(8, 'Phone number is too short')
  .max(24, 'Phone number is too long')
  .regex(PHONE_INPUT_CHAR_RE, 'Phone number may only contain digits and phone punctuation')
  .transform(normalizePhoneToE164)
  .refine((val) => PHONE_E164_RE.test(val), {
    message: 'Phone number must be a valid Indonesian (08... / 628...) or E.164 (+628...) number',
  })
  .openapi({
    type: 'string',
    example: '+6281234567890',
    description:
      'Phone number (accepts 08..., 628..., or +628... with optional separators and normalizes to E.164)',
  });

/**
 * Masks an E.164 phone number for safe operational logs (e.g. `+62••••7890`).
 */
export function maskPhoneNumber(phone: string): string {
  if (phone.length <= 6) {
    return '••••';
  }
  return `${phone.slice(0, 3)}••••${phone.slice(-4)}`;
}

/**
 * Builds a readable fallback display name for phone-only accounts when no name is provided.
 */
export function formatDefaultPhoneDisplayName(phone: string): string {
  const suffix = phone.slice(-4);
  return `Customer ${suffix}`;
}
