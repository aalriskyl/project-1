export type SslMode = 'require' | false;

export interface VerifiedSsl {
  readonly rejectUnauthorized: true;
  readonly ca?: string;
}

/** Env vars often carry multi-line PEM values with literal `\n` sequences. */
export function normalizePem(raw: string): string {
  return raw.replaceAll('\\n', '\n').trim();
}

function requestsFullVerification(databaseUrl: string): boolean {
  try {
    return new URL(databaseUrl).searchParams.get('sslmode') === 'verify-full';
  } catch {
    return false;
  }
}

/**
 * Upgrades a TLS connection to one that checks the server certificate and hostname.
 * postgres-js treats `'require'` as "encrypt, but accept any certificate", so it does not stop
 * someone on the network path from impersonating the database.
 *
 * - `caCert` set: trust only that CA (Supabase signs with its own CA, not a public one).
 * - `sslmode=verify-full` without `caCert`: trust the system root CAs.
 */
export function withCertificateVerification(
  mode: SslMode,
  databaseUrl: string,
  caCert: string | undefined,
): SslMode | VerifiedSsl {
  const verifyFull = requestsFullVerification(databaseUrl);
  if (mode === false && !verifyFull) return false;
  if (caCert !== undefined && caCert.trim().length > 0) {
    return { rejectUnauthorized: true, ca: normalizePem(caCert) };
  }
  return verifyFull ? { rejectUnauthorized: true } : mode;
}
