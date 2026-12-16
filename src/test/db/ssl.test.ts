import { describe, expect, test } from 'bun:test';
import { withCertificateVerification } from '@/db/ssl.ts';

const URL_BASE = 'postgresql://u:p@db.example.com:5432/app';
const PEM = '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----';

describe('withCertificateVerification', () => {
  test('verifies against the configured CA, accepting escaped newlines', () => {
    const expected = { rejectUnauthorized: true, ca: PEM } as const;
    expect(withCertificateVerification('require', URL_BASE, PEM)).toEqual(expected);
    expect(withCertificateVerification('require', URL_BASE, PEM.replaceAll('\n', '\\n'))).toEqual(
      expected,
    );
  });

  test('verify-full without a CA uses the system roots, even outside production', () => {
    expect(
      withCertificateVerification(false, `${URL_BASE}?sslmode=verify-full`, undefined),
    ).toEqual({ rejectUnauthorized: true });
  });

  test('keeps the existing mode when verification is not configured or TLS is off', () => {
    expect(withCertificateVerification('require', URL_BASE, undefined)).toBe('require');
    expect(withCertificateVerification('require', URL_BASE, '')).toBe('require');
    expect(withCertificateVerification(false, URL_BASE, PEM)).toBe(false);
  });
});
