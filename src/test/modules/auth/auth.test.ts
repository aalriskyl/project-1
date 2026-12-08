import { describe, expect, test } from 'bun:test';
import { createApp } from '@/app.ts';
import { hashTokenSha256 } from '@/lib/auth/crypto.ts';
import {
  ConflictError,
  ErrorResponseSchema,
  ForbiddenError,
  UnauthorizedError,
} from '@/lib/shared/errors.ts';
import type { GoogleTokenVerifier } from '@/lib/integrations/google-oauth.ts';
import { generateId } from '@/lib/auth/id.ts';
import { hashPassword } from '@/lib/auth/password.ts';
import type {
  EmailVerificationEmailInput,
  PasswordResetEmailInput,
} from '@/lib/integrations/mailer.ts';
import {
  createMockWhatsAppProvider,
  createUnconfiguredWhatsAppProvider,
  type WhatsAppOtpMessageInput,
  type WhatsAppProvider,
} from '@/lib/integrations/whatsapp.ts';
import {
  AuthSessionEnvelopeSchema,
  ResendVerificationEnvelopeSchema,
  WhatsAppRequestOtpEnvelopeSchema,
} from '@/modules/auth/auth.schema.ts';
import { createAuthService } from '@/modules/auth/auth.service.ts';
import { UserEnvelopeSchema } from '@/modules/users/users.schema.ts';
import { createUsersService } from '@/modules/users/users.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';

describe('AuthService (unit)', () => {
  test('registers user with Argon2id hash, gates refresh until verified, rotates refresh token, and revokes family on replay', async () => {
    const store = createInMemoryDatastore();
    const sentVerifications: EmailVerificationEmailInput[] = [];
    const service = createAuthService(store.authRepo, {
      mailer: {
        sendPasswordResetEmail: () => Promise.resolve(),
        sendEmailVerificationEmail: (input) => {
          sentVerifications.push(input);
          return Promise.resolve();
        },
        sendInquiryEmail: () => Promise.resolve(),
        sendOrderNotificationEmail: () => Promise.resolve(),
      },
    });

    const initial = await service.register({
      email: 'ada@example.com',
      password: 'correct-horse-battery-staple',
      displayName: 'Ada Lovelace',
    });

    expect(initial.user.email).toBe('ada@example.com');
    expect(initial.tokens.tokenType).toBe('Bearer');

    // Unverified accounts cannot refresh sessions until email is verified (H1).
    await expect(
      service.refresh({ refreshToken: initial.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    const stored = await store.authRepo.findUserByEmailWithCredentials('ada@example.com');
    expect(stored).not.toBeNull();
    expect(stored?.passwordHash).not.toBe('correct-horse-battery-staple');
    expect(stored?.passwordHash?.startsWith('$argon2id$')).toBe(true);

    const verifyToken =
      new URL(sentVerifications[0]?.verifyUrl ?? 'http://localhost').searchParams.get('token') ??
      '';
    const verified = await service.verifyEmail({ token: verifyToken });

    const rotated = await service.refresh({
      refreshToken: verified.tokens.refreshToken,
    });
    expect(rotated.tokens.refreshToken).not.toBe(verified.tokens.refreshToken);

    // Replaying the already-rotated token must fail AND revoke the entire token family.
    await expect(
      service.refresh({ refreshToken: verified.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(UnauthorizedError);

    // The descendant token in the compromised family must now also be rejected.
    await expect(
      service.refresh({ refreshToken: rotated.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('rejects duplicate registration and invalid credentials', async () => {
    const store = createInMemoryDatastore();
    const service = createAuthService(store.authRepo);

    await service.register({
      email: 'grace@example.com',
      password: 'correct-horse-battery-staple',
      displayName: 'Grace Hopper',
    });

    await expect(
      service.register({
        email: 'grace@example.com',
        password: 'another-valid-password-123',
        displayName: 'Grace Duplicate',
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      service.login({
        email: 'grace@example.com',
        password: 'wrong-password-attempt',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);

    await expect(
      service.login({
        email: 'nobody@example.com',
        password: 'wrong-password-attempt',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('rejects expired refresh tokens', async () => {
    const store = createInMemoryDatastore();
    const expiredService = createAuthService(store.authRepo, { refreshTokenTtlSec: -10 });
    const passwordHash = await hashPassword('correct-horse-battery-staple');
    store.seedUser({
      id: generateId(),
      email: 'linus@example.com',
      passwordHash,
      displayName: 'Linus',
    });

    const session = await expiredService.login({
      email: 'linus@example.com',
      password: 'correct-horse-battery-staple',
    });

    await expect(
      expiredService.refresh({ refreshToken: session.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('C1 regression: Google login reclaiming an unverified pre-registered account wipes attacker password and sessions', async () => {
    const store = createInMemoryDatastore();
    const service = createAuthService(store.authRepo, {
      googleVerifier: {
        verifyIdToken: () =>
          Promise.resolve({
            sub: 'google-victim-sub-1',
            email: 'victim@example.com',
            displayName: 'Real Victim',
          }),
      },
    });

    // Attacker pre-registers victim's email before victim uses Google Sign-In
    const attackerSession = await service.register({
      email: 'victim@example.com',
      password: 'attacker-password-12345',
      displayName: 'Attacker Name',
      phone: '+6281111111111',
    });

    // Victim signs in with Google -> reclaims unverified account cleanly
    const victimSession = await service.googleLogin({ idToken: 'valid-victim-google-token' });
    expect(victimSession.user.displayName).toBe('Real Victim');
    expect(victimSession.user.phone).toBeNull();
    expect(victimSession.user.emailVerified).toBe(true);

    // Attacker's password and pre-issued refresh token must both fail
    await expect(
      service.login({ email: 'victim@example.com', password: 'attacker-password-12345' }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(
      service.refresh({ refreshToken: attackerSession.tokens.refreshToken }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  test('rejects deactivated accounts across login, refresh, reset and Google sign-in', async () => {
    const store = createInMemoryDatastore();
    const inactiveId = generateId();
    const rawRefreshToken = 'inactive-user-refresh-token-value';
    await store.authRepo.insertRefreshToken({
      id: generateId(),
      userId: inactiveId,
      familyId: generateId(),
      tokenHash: hashTokenSha256(rawRefreshToken),
      expiresAt: new Date(Date.now() + 60_000),
    });
    store.seedUser({
      id: inactiveId,
      email: 'inactive@example.com',
      passwordHash: await hashPassword('correct-horse-battery-staple'),
      displayName: 'Inactive User',
      isActive: false,
    });

    const sentEmails: PasswordResetEmailInput[] = [];
    const service = createAuthService(store.authRepo, {
      mailer: {
        sendPasswordResetEmail(input) {
          sentEmails.push(input);
          return Promise.resolve();
        },
        sendEmailVerificationEmail() {
          return Promise.resolve();
        },
        sendInquiryEmail() {
          return Promise.resolve();
        },
        sendOrderNotificationEmail() {
          return Promise.resolve();
        },
      },
      googleVerifier: {
        verifyIdToken: () =>
          Promise.resolve({
            sub: 'inactive-google-sub',
            email: 'inactive@example.com',
            displayName: 'Inactive User',
          }),
      },
    });
    const actor = { id: inactiveId, email: 'inactive@example.com', role: 'user' as const };

    await expect(
      service.login({ email: 'inactive@example.com', password: 'correct-horse-battery-staple' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.refresh({ refreshToken: rawRefreshToken })).rejects.toMatchObject({
      code: 'ACCOUNT_INACTIVE',
    });
    expect((await service.forgotPassword({ email: 'inactive@example.com' })).message).toContain(
      'If an account exists',
    );
    expect(sentEmails).toHaveLength(0);
    await expect(service.googleLogin({ idToken: 'any-google-token' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(
      service.changePassword(actor, {
        currentPassword: 'correct-horse-battery-staple',
        newPassword: 'brand-new-password-123',
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('Auth HTTP routes (/v1/auth — register, login, google, forgot/reset, refresh, logout)', () => {
  function setupTestApp(
    authRateLimitMax: number = 30,
    options: {
      readonly whatsAppProvider?: WhatsAppProvider;
      readonly whatsAppOtpCooldownMs?: number;
      readonly whatsAppOtpMaxAttempts?: number;
    } = {},
  ) {
    const store = createInMemoryDatastore();
    const sentEmails: PasswordResetEmailInput[] = [];
    const sentVerificationEmails: EmailVerificationEmailInput[] = [];
    const sentWhatsAppOtps: WhatsAppOtpMessageInput[] = [];

    const mockGoogleVerifier: GoogleTokenVerifier = {
      verifyIdToken(idToken) {
        if (idToken === 'valid-google-token-new-user') {
          return Promise.resolve({
            sub: 'google-sub-1001',
            email: 'ken@example.com',
            displayName: 'Ken Thompson',
          });
        }
        if (idToken === 'valid-google-token-existing-ada') {
          return Promise.resolve({
            sub: 'google-sub-ada-1',
            email: 'ada@example.com',
            displayName: 'Ada Lovelace',
          });
        }
        if (idToken === 'valid-google-token-different-sub-ada') {
          return Promise.resolve({
            sub: 'google-sub-ada-impostor',
            email: 'ada@example.com',
            displayName: 'Other Sub',
          });
        }
        if (idToken === 'valid-google-token-admin') {
          return Promise.resolve({
            sub: 'google-sub-admin-1',
            email: 'admin@example.com',
            displayName: 'Admin User',
          });
        }
        return Promise.reject(
          new UnauthorizedError('Invalid Google token', 'INVALID_GOOGLE_TOKEN'),
        );
      },
    };

    const testApp = createApp({
      authService: createAuthService(store.authRepo, {
        googleVerifier: mockGoogleVerifier,
        mailer: {
          sendPasswordResetEmail(input) {
            sentEmails.push(input);
            return Promise.resolve();
          },
          sendEmailVerificationEmail(input) {
            sentVerificationEmails.push(input);
            return Promise.resolve();
          },
          sendInquiryEmail() {
            return Promise.resolve();
          },
          sendOrderNotificationEmail() {
            return Promise.resolve();
          },
        },
        whatsAppProvider:
          options.whatsAppProvider ??
          createMockWhatsAppProvider({
            logOtp: false,
            onSend(input) {
              sentWhatsAppOtps.push(input);
            },
          }),
        ...(options.whatsAppOtpCooldownMs !== undefined
          ? { whatsAppOtpCooldownMs: options.whatsAppOtpCooldownMs }
          : {}),
        ...(options.whatsAppOtpMaxAttempts !== undefined
          ? { whatsAppOtpMaxAttempts: options.whatsAppOtpMaxAttempts }
          : {}),
      }),
      usersService: createUsersService(store.usersRepo),
      checkReadiness: () => Promise.resolve(true),
      authRateLimitMax,
    });

    return { testApp, sentEmails, sentVerificationEmails, sentWhatsAppOtps, store };
  }

  test('POST /login rejects a deactivated account with 403 ACCOUNT_INACTIVE', async () => {
    const { testApp, store } = setupTestApp();
    store.seedUser({
      id: generateId(),
      email: 'deactivated@example.com',
      passwordHash: await hashPassword('correct-horse-battery-staple'),
      displayName: 'Deactivated User',
      isActive: false,
    });

    const res = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'deactivated@example.com',
        password: 'correct-horse-battery-staple',
      }),
    });
    expect(res.status).toBe(403);
    expect(ErrorResponseSchema.parse(await res.json()).errorCode).toBe('ACCOUNT_INACTIVE');
  });

  test('POST /register, /login, /google account linking, /forgot-password + /reset-password session revocation, and /logout', async () => {
    const { testApp, sentEmails, store } = setupTestApp();

    const registerRes = await testApp.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'Ada@Example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Ada Lovelace',
        phone: '+6281234567890',
      }),
    });

    expect(registerRes.status).toBe(201);
    const registerJson = AuthSessionEnvelopeSchema.parse(await registerRes.json());
    expect(registerJson.data.user.email).toBe('ada@example.com');
    expect(registerJson.data.user.phone).toBe('+6281234567890');

    // Google Sign-In creates a Google-only account and blocks password login on it
    const googleNewRes = await testApp.request('/v1/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-google-token-new-user' }),
    });
    expect(googleNewRes.status).toBe(200);
    const googleNew = AuthSessionEnvelopeSchema.parse(await googleNewRes.json());
    expect(googleNew.data.user.email).toBe('ken@example.com');

    const pwLoginOnGoogleOnly = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ken@example.com', password: 'any-password-12345' }),
    });
    expect(pwLoginOnGoogleOnly.status).toBe(401);

    // Verified Google email auto-links to existing unlinked customer account on first Google login
    const autoLinkedRes = await testApp.request('/v1/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-google-token-existing-ada' }),
    });
    expect(autoLinkedRes.status).toBe(200);
    const autoLinked = AuthSessionEnvelopeSchema.parse(await autoLinkedRes.json());
    expect(autoLinked.data.user.id).toBe(registerJson.data.user.id);

    // Different Google sub for an already-linked account is still rejected with 409
    const googleMismatchRes = await testApp.request('/v1/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-google-token-different-sub-ada' }),
    });
    expect(googleMismatchRes.status).toBe(409);
    expect(ErrorResponseSchema.parse(await googleMismatchRes.json()).errorCode).toBe(
      'GOOGLE_SUB_MISMATCH',
    );

    // Admin accounts still require explicit authenticated linking via POST /v1/auth/google/link
    store.seedUser({
      id: generateId(),
      email: 'admin@example.com',
      passwordHash: await hashPassword('admin-strong-password-2026'),
      displayName: 'Admin User',
      role: 'admin',
    });
    const adminImplicitRes = await testApp.request('/v1/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-google-token-admin' }),
    });
    expect(adminImplicitRes.status).toBe(409);
    expect(ErrorResponseSchema.parse(await adminImplicitRes.json()).errorCode).toBe(
      'GOOGLE_LINK_REQUIRED',
    );

    const adminLoginRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@example.com',
        password: 'admin-strong-password-2026',
      }),
    });
    const adminSession = AuthSessionEnvelopeSchema.parse(await adminLoginRes.json());

    const linkRequest = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'valid-google-token-admin' }),
    };
    expect((await testApp.request('/v1/auth/google/link', linkRequest)).status).toBe(401);
    expect(
      (
        await testApp.request('/v1/auth/google/link', {
          ...linkRequest,
          headers: {
            ...linkRequest.headers,
            Authorization: `Bearer ${googleNew.data.tokens.accessToken}`,
          },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await testApp.request('/v1/auth/google/link', {
          ...linkRequest,
          headers: {
            ...linkRequest.headers,
            Authorization: `Bearer ${adminSession.data.tokens.accessToken}`,
          },
          body: JSON.stringify({ idToken: 'short' }),
        })
      ).status,
    ).toBe(422);
    const adminLinkRes = await testApp.request('/v1/auth/google/link', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminSession.data.tokens.accessToken}`,
      },
      body: JSON.stringify({ idToken: 'valid-google-token-admin' }),
    });
    expect(adminLinkRes.status).toBe(200);

    // Forgot password -> cooldown suppresses rapid duplicate emails while returning 202
    const forgotRes = await testApp.request('/v1/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com' }),
    });
    expect(forgotRes.status).toBe(202);
    expect(sentEmails).toHaveLength(1);

    const rapidRepeatForgotRes = await testApp.request('/v1/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com' }),
    });
    expect(rapidRepeatForgotRes.status).toBe(202);
    expect(sentEmails).toHaveLength(1);

    const resetLink = new URL(sentEmails[0]?.resetUrl ?? 'http://localhost');
    const rawResetToken = resetLink.searchParams.get('token') ?? '';

    const resetRes = await testApp.request('/v1/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: rawResetToken,
        newPassword: 'brand-new-secure-password-999',
      }),
    });
    expect(resetRes.status).toBe(204);

    // Reusing consumed reset token fails with 401
    const replayResetRes = await testApp.request('/v1/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: rawResetToken,
        newPassword: 'another-password-9999',
      }),
    });
    expect(replayResetRes.status).toBe(401);

    // Existing refresh token from before password reset must now be revoked!
    const refreshOldSessionRes = await testApp.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: registerJson.data.tokens.refreshToken }),
    });
    expect(refreshOldSessionRes.status).toBe(401);

    // Login with new password succeeds
    const newLoginRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ada@example.com',
        password: 'brand-new-secure-password-999',
      }),
    });
    expect(newLoginRes.status).toBe(200);
    const newLoginJson = AuthSessionEnvelopeSchema.parse(await newLoginRes.json());

    // Change password: wrong current password -> 401
    const wrongCurrentPwRes = await testApp.request('/v1/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${newLoginJson.data.tokens.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: 'not-the-right-password',
        newPassword: 'another-brand-new-password-111',
      }),
    });
    expect(wrongCurrentPwRes.status).toBe(401);

    // Change password: new password identical to current -> 422
    const samePwRes = await testApp.request('/v1/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${newLoginJson.data.tokens.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: 'brand-new-secure-password-999',
        newPassword: 'brand-new-secure-password-999',
      }),
    });
    expect(samePwRes.status).toBe(422);

    // Change password: Google-only user (no password hash) -> 409 PASSWORD_NOT_SET
    const googleOnlyChangePwRes = await testApp.request('/v1/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${googleNew.data.tokens.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: 'any-current-password-123',
        newPassword: 'another-brand-new-password-222',
      }),
    });
    expect(googleOnlyChangePwRes.status).toBe(409);

    // Change password: valid -> 200 with fresh tokens while revoking prior sessions
    const changePwRes = await testApp.request('/v1/auth/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${newLoginJson.data.tokens.accessToken}`,
      },
      body: JSON.stringify({
        currentPassword: 'brand-new-secure-password-999',
        newPassword: 'final-rotated-password-2026',
      }),
    });
    expect(changePwRes.status).toBe(200);
    const changePwJson = AuthSessionEnvelopeSchema.parse(await changePwRes.json());

    // Fresh tokens returned by change-password keep the current device logged in
    const keptLoggedInRes = await testApp.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${changePwJson.data.tokens.accessToken}` },
    });
    expect(keptLoggedInRes.status).toBe(200);

    const freshRefreshRes = await testApp.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: changePwJson.data.tokens.refreshToken }),
    });
    expect(freshRefreshRes.status).toBe(200);

    // Refresh token and access token issued prior to password change are immediately revoked -> 401
    const revokedAccessRes = await testApp.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${newLoginJson.data.tokens.accessToken}` },
    });
    expect(revokedAccessRes.status).toBe(401);

    const revokedAfterChangeRes = await testApp.request('/v1/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: newLoginJson.data.tokens.refreshToken }),
    });
    expect(revokedAfterChangeRes.status).toBe(401);

    // Login with the newly changed password succeeds
    const finalLoginRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ada@example.com',
        password: 'final-rotated-password-2026',
      }),
    });
    expect(finalLoginRes.status).toBe(200);
    const finalLoginJson = AuthSessionEnvelopeSchema.parse(await finalLoginRes.json());

    // Lowercase bearer scheme per RFC 6750/9110 is accepted
    const lowerBearerRes = await testApp.request('/v1/users/me', {
      headers: { Authorization: `bearer ${finalLoginJson.data.tokens.accessToken}` },
    });
    expect(lowerBearerRes.status).toBe(200);

    const logoutRes = await testApp.request('/v1/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: finalLoginJson.data.tokens.refreshToken }),
    });
    expect(logoutRes.status).toBe(204);
  });

  test('email verification lifecycle: blocks login until verified, supports resend cooldown, and consumes single-use token', async () => {
    const { testApp, sentVerificationEmails } = setupTestApp();

    // 1. Register creates an unverified account and sends an HTML verification email
    const registerRes = await testApp.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'verify-me@example.com',
        password: 'correct-horse-battery-staple',
        displayName: 'Budi Santoso',
      }),
    });
    expect(registerRes.status).toBe(201);
    const registerJson = AuthSessionEnvelopeSchema.parse(await registerRes.json());
    expect(registerJson.data.user.emailVerified).toBe(false);
    expect(registerJson.data.user.emailVerifiedAt).toBeNull();
    expect(sentVerificationEmails).toHaveLength(1);
    expect(sentVerificationEmails[0]?.to).toBe('verify-me@example.com');
    const verifyUrl = new URL(sentVerificationEmails[0]?.verifyUrl ?? 'http://localhost');
    expect(verifyUrl.pathname).toBe('/auth/verify-email');
    const rawToken = verifyUrl.searchParams.get('token') ?? '';
    expect(rawToken.length).toBeGreaterThanOrEqual(20);

    // 2. Hard login gate: unverified password login returns 403 EMAIL_NOT_VERIFIED
    const blockedLoginRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'verify-me@example.com',
        password: 'correct-horse-battery-staple',
      }),
    });
    expect(blockedLoginRes.status).toBe(403);
    expect(ErrorResponseSchema.parse(await blockedLoginRes.json()).errorCode).toBe(
      'EMAIL_NOT_VERIFIED',
    );

    // 3. Resend verification immediately after registration is suppressed by 60s cooldown (still 202 anti-enumeration)
    const resendCooldownRes = await testApp.request('/v1/auth/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'verify-me@example.com' }),
    });
    expect(resendCooldownRes.status).toBe(202);
    expect(
      ResendVerificationEnvelopeSchema.parse(await resendCooldownRes.json()).data.message,
    ).toContain('If an unverified account exists');
    expect(sentVerificationEmails).toHaveLength(1);

    // Unknown email also returns identical 202 and sends nothing
    const resendUnknownRes = await testApp.request('/v1/auth/resend-verification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'does-not-exist@example.com' }),
    });
    expect(resendUnknownRes.status).toBe(202);
    expect(sentVerificationEmails).toHaveLength(1);

    // 4. Invalid token fails with 401 INVALID_VERIFICATION_TOKEN
    const badVerifyRes = await testApp.request('/v1/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'completely-invalid-verification-token-value' }),
    });
    expect(badVerifyRes.status).toBe(401);
    expect(ErrorResponseSchema.parse(await badVerifyRes.json()).errorCode).toBe(
      'INVALID_VERIFICATION_TOKEN',
    );

    // 5. Valid token marks email verified and returns a fresh session
    const verifyRes = await testApp.request('/v1/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    expect(verifyRes.status).toBe(200);
    const verifiedSession = AuthSessionEnvelopeSchema.parse(await verifyRes.json());
    expect(verifiedSession.data.user.emailVerified).toBe(true);
    expect(verifiedSession.data.user.emailVerifiedAt).not.toBeNull();

    // 6. Replaying the same single-use token fails with 401 INVALID_VERIFICATION_TOKEN
    const replayVerifyRes = await testApp.request('/v1/auth/verify-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    expect(replayVerifyRes.status).toBe(401);
    expect(ErrorResponseSchema.parse(await replayVerifyRes.json()).errorCode).toBe(
      'INVALID_VERIFICATION_TOKEN',
    );

    // 7. Login now succeeds after verification
    const loginAfterVerifyRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'verify-me@example.com',
        password: 'correct-horse-battery-staple',
      }),
    });
    expect(loginAfterVerifyRes.status).toBe(200);
    const loggedIn = AuthSessionEnvelopeSchema.parse(await loginAfterVerifyRes.json());
    expect(loggedIn.data.user.emailVerified).toBe(true);
  });

  test('returns 422 on weak password or unknown strict fields and 429 when auth rate limit exceeded', async () => {
    const { testApp } = setupTestApp(2);

    const invalidRes = await testApp.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'ada@example.com',
        password: 'short',
        displayName: 'Ada',
        role: 'admin',
      }),
    });
    expect(invalidRes.status).toBe(422);
    const invalidJson = ErrorResponseSchema.parse(await invalidRes.json());
    expect(invalidJson.success).toBe(false);
    expect(invalidJson.errorCode).toBe('VALIDATION_ERROR');
    expect(invalidJson.details?.length).toBeGreaterThan(0);

    const secondRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bad', password: 'x' }),
    });
    expect(secondRes.status).toBe(422);

    const thirdRes = await testApp.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ada@example.com', password: 'password' }),
    });
    expect(thirdRes.status).toBe(429);
    expect(Number(thirdRes.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  test('WhatsApp OTP lifecycle: registers phone-only user, enforces cooldown & attempt lockout, and logs in existing user', async () => {
    // 1. Unconfigured provider returns 503 WHATSAPP_NOT_CONFIGURED
    const unconfigured = setupTestApp(100, {
      whatsAppProvider: createUnconfiguredWhatsAppProvider(),
    });
    const unconfiguredRes = await unconfigured.testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0812-3456-7890' }),
    });
    expect(unconfiguredRes.status).toBe(503);
    expect(ErrorResponseSchema.parse(await unconfiguredRes.json()).errorCode).toBe(
      'WHATSAPP_NOT_CONFIGURED',
    );

    // 2. Request OTP normalizes Indonesian format (0812-3456-7890 -> +6281234567890) and suppresses rapid resends
    const { testApp, sentWhatsAppOtps } = setupTestApp(100, {
      whatsAppOtpMaxAttempts: 3,
      whatsAppOtpCooldownMs: 60_000,
    });

    const invalidPhoneRes = await testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: 'not-a-phone' }),
    });
    expect(invalidPhoneRes.status).toBe(422);

    const requestRes = await testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0812-3456-7890' }),
    });
    expect(requestRes.status).toBe(202);
    const requestJson = WhatsAppRequestOtpEnvelopeSchema.parse(await requestRes.json());
    expect(requestJson.data.expiresInSec).toBe(300);
    expect(sentWhatsAppOtps).toHaveLength(1);
    expect(sentWhatsAppOtps[0]?.to).toBe('+6281234567890');
    const firstOtp = sentWhatsAppOtps[0]?.code ?? '';
    expect(firstOtp).toMatch(/^\d{6}$/);

    // Immediate resend is suppressed by 60s cooldown (still 202)
    const cooldownRes = await testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281234567890' }),
    });
    expect(cooldownRes.status).toBe(202);
    expect(sentWhatsAppOtps).toHaveLength(1);

    // 3. Wrong OTP increments attempts; reaching max attempts locks out with 429 OTP_MAX_ATTEMPTS_EXCEEDED
    const wrongCode = firstOtp === '000000' ? '111111' : '000000';
    for (let i = 0; i < 2; i += 1) {
      const wrongRes = await testApp.request('/v1/auth/whatsapp/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+6281234567890', otp: wrongCode }),
      });
      expect(wrongRes.status).toBe(401);
      expect(ErrorResponseSchema.parse(await wrongRes.json()).errorCode).toBe('INVALID_OTP');
    }
    const lockedRes = await testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281234567890', otp: wrongCode }),
    });
    expect(lockedRes.status).toBe(429);
    expect(ErrorResponseSchema.parse(await lockedRes.json()).errorCode).toBe(
      'OTP_MAX_ATTEMPTS_EXCEEDED',
    );

    // Previously valid OTP is now invalidated after lockout
    const invalidatedRes = await testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281234567890', otp: firstOtp }),
    });
    expect(invalidatedRes.status).toBe(401);

    // H3 regression: exhausting attempts does NOT reset the 60s per-phone cooldown
    const postLockoutResend = await testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281234567890' }),
    });
    expect(postLockoutResend.status).toBe(202);
    expect(sentWhatsAppOtps).toHaveLength(1);

    // 4. Fresh OTP auto-registers a phone-only user (email: null, phoneVerified: true)
    const flow = setupTestApp(100, { whatsAppOtpCooldownMs: 0 });
    const req1 = await flow.testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '081398765432' }),
    });
    expect(req1.status).toBe(202);
    const otp1 = flow.sentWhatsAppOtps[0]?.code ?? '';

    const verify1 = await flow.testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: '6281398765432',
        otp: otp1,
        displayName: 'Siti Rahma',
      }),
    });
    expect(verify1.status).toBe(200);
    const session1 = AuthSessionEnvelopeSchema.parse(await verify1.json());
    expect(session1.data.user.email).toBeNull();
    expect(session1.data.user.phone).toBe('+6281398765432');
    expect(session1.data.user.phoneVerified).toBe(true);
    expect(session1.data.user.phoneVerifiedAt).not.toBeNull();
    expect(session1.data.user.emailVerified).toBe(false);
    expect(session1.data.user.displayName).toBe('Siti Rahma');

    // Replaying consumed OTP fails with 401 INVALID_OTP
    const replayRes = await flow.testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281398765432', otp: otp1 }),
    });
    expect(replayRes.status).toBe(401);

    // Phone-only JWT works on GET /v1/users/me and PATCH /v1/users/me (blocks verified phone change)
    const meRes = await flow.testApp.request('/v1/users/me', {
      headers: { Authorization: `Bearer ${session1.data.tokens.accessToken}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = UserEnvelopeSchema.parse(await meRes.json());
    expect(meJson.data.email).toBeNull();
    expect(meJson.data.phoneVerified).toBe(true);

    const changeVerifiedPhoneRes = await flow.testApp.request('/v1/users/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session1.data.tokens.accessToken}`,
      },
      body: JSON.stringify({ phone: '+6281999999999' }),
    });
    expect(changeVerifiedPhoneRes.status).toBe(409);
    expect(ErrorResponseSchema.parse(await changeVerifiedPhoneRes.json()).errorCode).toBe(
      'PHONE_VERIFICATION_REQUIRED',
    );

    // 5. Subsequent WhatsApp OTP login signs into the exact same user
    const req2 = await flow.testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281398765432' }),
    });
    expect(req2.status).toBe(202);
    const otp2 = flow.sentWhatsAppOtps[1]?.code ?? '';

    const verify2 = await flow.testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+6281398765432', otp: otp2 }),
    });
    expect(verify2.status).toBe(200);
    const session2 = AuthSessionEnvelopeSchema.parse(await verify2.json());
    expect(session2.data.user.id).toBe(session1.data.user.id);
    expect(session2.data.user.displayName).toBe('Siti Rahma');

    // 6. Deactivated phone-only user is rejected with 403 ACCOUNT_INACTIVE
    const deactivatedPhone = '+6281700011122';
    flow.store.seedUser({
      id: generateId(),
      email: null,
      passwordHash: null,
      phone: deactivatedPhone,
      phoneVerifiedAt: new Date(),
      displayName: 'Inactive WA User',
      isActive: false,
    });
    await flow.testApp.request('/v1/auth/whatsapp/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: deactivatedPhone }),
    });
    const otp3 = flow.sentWhatsAppOtps[2]?.code ?? '';
    const inactiveVerify = await flow.testApp.request('/v1/auth/whatsapp/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: deactivatedPhone, otp: otp3 }),
    });
    expect(inactiveVerify.status).toBe(403);
    expect(ErrorResponseSchema.parse(await inactiveVerify.json()).errorCode).toBe(
      'ACCOUNT_INACTIVE',
    );
  });
});
