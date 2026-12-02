const PHONE_SEPARATOR_RE = /[\s\-().]+/g;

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
