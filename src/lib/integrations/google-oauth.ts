import { decode, verifyWithJwks } from 'hono/jwt';
import { z } from 'zod';
import { env } from '@/config/env.ts';
import { ServiceUnavailableError, UnauthorizedError } from '@/lib/shared/errors.ts';

const GOOGLE_JWKS_URI = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUER_PATTERN = /^(https:\/\/)?accounts\.google\.com$/;
const GOOGLE_JWKS_TIMEOUT_MS = 5_000;
const MAX_CLOCK_SKEW_SEC = 30;
const MIN_JWKS_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1_000;
const MAX_JWKS_TTL_MS = 6 * 60 * 60 * 1_000;
// Rate-limit forced refreshes on unknown `kid` so forged headers cannot trigger outbound fetch floods.
const MIN_KID_MISS_REFRESH_INTERVAL_MS = 10_000;

const GoogleJwkSchema = z.object({
  kty: z.string().min(1),
  kid: z.string().min(1),
  alg: z.string().optional(),
  use: z.string().optional(),
  n: z.string().optional(),
  e: z.string().optional(),
  crv: z.string().optional(),
  x: z.string().optional(),
  y: z.string().optional(),
});

type GoogleJwk = z.infer<typeof GoogleJwkSchema>;

const GoogleJwksResponseSchema = z.object({
  keys: z.array(GoogleJwkSchema).min(1),
});

const GoogleClaimsSchema = z.object({
  sub: z.string().min(1).max(128),
  email: z.email(),
  email_verified: z.boolean(),
  exp: z.number().int(),
  iat: z.number().int(),
  name: z.string().optional(),
});

export interface GoogleIdentity {
  readonly sub: string;
  readonly email: string;
  readonly displayName: string;
}

export interface GoogleTokenVerifier {
  verifyIdToken(idToken: string): Promise<GoogleIdentity>;
}

export interface GoogleTokenVerifierOptions {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

function parseCacheMaxAgeMs(cacheControlHeader: string | null): number {
  if (cacheControlHeader === null) return DEFAULT_JWKS_TTL_MS;
  const match = /max-age=(\d+)/i.exec(cacheControlHeader);
  if (match?.[1] === undefined) return DEFAULT_JWKS_TTL_MS;
  const parsedMs = Number(match[1]) * 1_000;
  if (!Number.isFinite(parsedMs)) return DEFAULT_JWKS_TTL_MS;
  return Math.min(MAX_JWKS_TTL_MS, Math.max(MIN_JWKS_TTL_MS, parsedMs));
}

export function createGoogleTokenVerifier(
  clientId: string | undefined = env.GOOGLE_OAUTH_CLIENT_ID,
  options: GoogleTokenVerifierOptions = {},
): GoogleTokenVerifier {
  const http = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());

  let cachedKeys: GoogleJwk[] | undefined;
  let expiresAtMs = 0;
  let lastFetchedAtMs = 0;
  let inFlightFetch: Promise<GoogleJwk[]> | undefined;

  async function refreshJwks(): Promise<GoogleJwk[]> {
    if (inFlightFetch !== undefined) {
      return inFlightFetch;
    }

    inFlightFetch = (async () => {
      let response: Response;
      try {
        response = await http(GOOGLE_JWKS_URI, {
          redirect: 'error',
          signal: AbortSignal.timeout(GOOGLE_JWKS_TIMEOUT_MS),
        });
      } catch {
        throw new ServiceUnavailableError(
          'Google authentication service is temporarily unavailable',
          'SERVICE_UNAVAILABLE',
        );
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new ServiceUnavailableError(
          'Google authentication service is temporarily unavailable',
          'SERVICE_UNAVAILABLE',
        );
      }

      const rawJson: unknown = await response.json().catch(() => null);
      const parsed = GoogleJwksResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new ServiceUnavailableError(
          'Google authentication service returned invalid signing keys',
          'SERVICE_UNAVAILABLE',
        );
      }

      const fetchedAt = now();
      cachedKeys = parsed.data.keys;
      lastFetchedAtMs = fetchedAt;
      expiresAtMs = fetchedAt + parseCacheMaxAgeMs(response.headers.get('cache-control'));
      return cachedKeys;
    })().finally(() => {
      inFlightFetch = undefined;
    });

    return inFlightFetch;
  }

  async function getKeysForKid(kid: string): Promise<GoogleJwk[]> {
    const currentMs = now();
    if (cachedKeys !== undefined && currentMs < expiresAtMs) {
      if (cachedKeys.some((key) => key.kid === kid)) {
        return cachedKeys;
      }
      if (currentMs - lastFetchedAtMs < MIN_KID_MISS_REFRESH_INTERVAL_MS) {
        return cachedKeys;
      }
    }
    return refreshJwks();
  }

  return {
    async verifyIdToken(idToken: string): Promise<GoogleIdentity> {
      if (clientId === undefined) {
        throw new ServiceUnavailableError(
          'Google Sign-In is not configured (missing GOOGLE_OAUTH_CLIENT_ID)',
          'OAUTH_NOT_CONFIGURED',
        );
      }

      // Reject structurally invalid headers before touching the JWKS cache/network.
      let kid: string | undefined;
      try {
        const { header } = decode(idToken);
        if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length === 0) {
          throw new UnauthorizedError('Invalid or expired Google ID token', 'INVALID_GOOGLE_TOKEN');
        }
        kid = header.kid;
      } catch (err) {
        if (err instanceof UnauthorizedError) throw err;
        throw new UnauthorizedError('Invalid or expired Google ID token', 'INVALID_GOOGLE_TOKEN');
      }

      const keys = await getKeysForKid(kid);

      let rawPayload: unknown;
      try {
        rawPayload = await verifyWithJwks(idToken, {
          keys,
          allowedAlgorithms: ['RS256'],
          verification: {
            iss: GOOGLE_ISSUER_PATTERN,
            aud: clientId,
            exp: true,
            // Enforce iat below with bounded clock-skew tolerance instead of 0s strict check.
            iat: false,
          },
        });
      } catch {
        throw new UnauthorizedError('Invalid or expired Google ID token', 'INVALID_GOOGLE_TOKEN');
      }

      const nowSec = Math.floor(now() / 1000);
      const parsed = GoogleClaimsSchema.safeParse(rawPayload);
      if (
        !parsed.success ||
        parsed.data.exp <= nowSec ||
        parsed.data.iat > nowSec + MAX_CLOCK_SKEW_SEC
      ) {
        throw new UnauthorizedError('Invalid or expired Google ID token', 'INVALID_GOOGLE_TOKEN');
      }
      if (!parsed.data.email_verified) {
        throw new UnauthorizedError(
          'Google account email must be verified',
          'UNVERIFIED_GOOGLE_EMAIL',
        );
      }

      const normalizedEmail = parsed.data.email.trim().toLowerCase();
      const fallbackName = normalizedEmail.split('@')[0] ?? 'User';
      const displayName = parsed.data.name?.trim().slice(0, 120) || fallbackName;

      return {
        sub: parsed.data.sub,
        email: normalizedEmail,
        displayName,
      };
    },
  };
}

export const googleTokenVerifier: GoogleTokenVerifier = createGoogleTokenVerifier();
