import { describe, expect, test } from 'bun:test';
import { sign } from 'hono/jwt';
import { createGoogleTokenVerifier } from '@/lib/integrations/google-oauth.ts';

async function createTestRsaKeypair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    publicJwk: { ...publicJwk, kid, alg: 'RS256', use: 'sig' },
    privateJwk: { ...privateJwk, kid, alg: 'RS256' },
  };
}

describe('Google JWKS token verifier', () => {
  test('caches JWKS across verifications and avoids network calls for malformed headers', async () => {
    const keypair = await createTestRsaKeypair('test-kid-1');
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await sign(
      {
        sub: 'google-sub-123',
        email: 'Ada@Example.com',
        email_verified: true,
        name: 'Ada Lovelace',
        iss: 'https://accounts.google.com',
        aud: 'google-client-id-123456',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      keypair.privateJwk,
      'RS256',
    );

    let fetchCount = 0;
    const mockFetch: typeof fetch = Object.assign(
      () => {
        fetchCount += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ keys: [keypair.publicJwk] }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'public, max-age=3600',
            },
          }),
        );
      },
      { preconnect: fetch.preconnect },
    );

    const verifier = createGoogleTokenVerifier('google-client-id-123456', {
      fetchImpl: mockFetch,
    });

    // Structurally malformed token is rejected before touching JWKS endpoint
    await expect(verifier.verifyIdToken('not-a-jwt')).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_GOOGLE_TOKEN',
    });
    expect(fetchCount).toBe(0);

    const first = await verifier.verifyIdToken(idToken);
    const second = await verifier.verifyIdToken(idToken);
    expect(first).toEqual({
      sub: 'google-sub-123',
      email: 'ada@example.com',
      displayName: 'Ada Lovelace',
    });
    expect(second).toEqual(first);
    expect(fetchCount).toBe(1);
  });

  test('returns 503 ServiceUnavailableError when Google JWKS endpoint fails', async () => {
    const keypair = await createTestRsaKeypair('test-kid-2');
    const nowSec = Math.floor(Date.now() / 1000);
    const idToken = await sign(
      {
        sub: 'google-sub-456',
        email: 'grace@example.com',
        email_verified: true,
        iss: 'https://accounts.google.com',
        aud: 'google-client-id-123456',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      keypair.privateJwk,
      'RS256',
    );

    const failingFetch: typeof fetch = Object.assign(
      () => Promise.resolve(new Response('upstream down', { status: 502 })),
      { preconnect: fetch.preconnect },
    );

    const verifier = createGoogleTokenVerifier('google-client-id-123456', {
      fetchImpl: failingFetch,
    });

    await expect(verifier.verifyIdToken(idToken)).rejects.toMatchObject({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  test('allows small clock skew on iat, falls back blank name, and distinguishes invalid vs unverified tokens', async () => {
    const keypair = await createTestRsaKeypair('test-kid-skew');
    const nowSec = Math.floor(Date.now() / 1000);
    const mockFetch: typeof fetch = Object.assign(
      () =>
        Promise.resolve(
          new Response(JSON.stringify({ keys: [keypair.publicJwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        ),
      { preconnect: fetch.preconnect },
    );
    const verifier = createGoogleTokenVerifier('google-client-id-123456', {
      fetchImpl: mockFetch,
    });

    const slightSkewToken = await sign(
      {
        sub: 'google-sub-skew',
        email: 'skew.user@example.com',
        email_verified: true,
        name: '   ',
        iss: 'https://accounts.google.com',
        aud: 'google-client-id-123456',
        iat: nowSec + 5,
        exp: nowSec + 300,
      },
      keypair.privateJwk,
      'RS256',
    );
    expect(await verifier.verifyIdToken(slightSkewToken)).toEqual({
      sub: 'google-sub-skew',
      email: 'skew.user@example.com',
      displayName: 'skew.user',
    });

    const farFutureIatToken = await sign(
      {
        sub: 'google-sub-future',
        email: 'future@example.com',
        email_verified: true,
        iss: 'https://accounts.google.com',
        aud: 'google-client-id-123456',
        iat: nowSec + 60,
        exp: nowSec + 300,
      },
      keypair.privateJwk,
      'RS256',
    );
    await expect(verifier.verifyIdToken(farFutureIatToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_GOOGLE_TOKEN',
    });

    const unverifiedToken = await sign(
      {
        sub: 'google-sub-unverified',
        email: 'unverified@example.com',
        email_verified: false,
        iss: 'https://accounts.google.com',
        aud: 'google-client-id-123456',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      keypair.privateJwk,
      'RS256',
    );
    await expect(verifier.verifyIdToken(unverifiedToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'UNVERIFIED_GOOGLE_EMAIL',
    });
  });
});
