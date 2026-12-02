import { timingSafeEqual } from 'node:crypto';

const DEFAULT_TOKEN_BYTES = 32;
const DEFAULT_OTP_DIGITS = 6;
const UINT32_RANGE = 0x1_0000_0000;

/**
 * Generates a high-entropy URL-safe opaque token (e.g. for refresh tokens).
 */
export function generateOpaqueToken(byteLength: number = DEFAULT_TOKEN_BYTES): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Buffer.from(bytes).toString('base64url');
}

/**
 * Generates an uppercase CSPRNG hex suffix (e.g. for unique order numbers and warranty codes).
 * Avoids UUIDv7 prefix collisions where the leading 8 hex chars repeat for 65.536s.
 */
export function generateRandomCodeHex(byteLength: number = 5): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Buffer.from(bytes).toString('hex').toUpperCase();
}

/**
 * Generates a uniformly distributed numeric OTP via CSPRNG with rejection sampling
 * so every code in `0..10^digits - 1` has identical probability (zero modulo bias).
 */
export function generateNumericOtp(digits: number = DEFAULT_OTP_DIGITS): string {
  const modulus = 10 ** digits;
  const maxUnbiased = Math.floor(UINT32_RANGE / modulus) * modulus;
  const buf = new Uint32Array(1);

  for (;;) {
    crypto.getRandomValues(buf);
    const sample = buf[0];
    if (sample !== undefined && sample < maxUnbiased) {
      return String(sample % modulus).padStart(digits, '0');
    }
  }
}

/**
 * Computes a deterministic SHA-256 hex digest using Bun's native CryptoHasher.
 * Used so raw tokens and OTPs are never persisted in the database.
 */
export function hashTokenSha256(rawToken: string): string {
  return new Bun.CryptoHasher('sha256').update(rawToken).digest('hex');
}

/**
 * Binds a WhatsApp OTP digest to its challenge ID and normalized E.164 phone number.
 */
export function hashWhatsAppOtp(otpId: string, phone: string, code: string): string {
  return hashTokenSha256(`wa-otp:${otpId}:${phone}:${code}`);
}

/**
 * Constant-time comparison for equal-length hex digests.
 */
export function verifyHashTimingSafe(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'utf8');
  const actual = Buffer.from(actualHex, 'utf8');
  if (expected.length !== actual.length) {
    return false;
  }
  return timingSafeEqual(expected, actual);
}

/**
 * Computes a compact weak HTTP ETag for cacheable JSON payloads.
 */
export function computeWeakEtag(payload: string | Uint8Array): string {
  const digest = new Bun.CryptoHasher('sha256').update(payload).digest('hex').slice(0, 24);
  return `W/"${digest}"`;
}
