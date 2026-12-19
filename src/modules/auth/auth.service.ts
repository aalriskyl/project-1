import { env, isMailDeliveryConfigured } from '@/config/env.ts';
import {
  generateNumericOtp,
  generateOpaqueToken,
  hashTokenSha256,
  hashWhatsAppOtp,
} from '@/lib/auth/crypto.ts';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '@/lib/shared/errors.ts';
import { type GoogleTokenVerifier, googleTokenVerifier } from '@/lib/integrations/google-oauth.ts';
import { generateId } from '@/lib/auth/id.ts';
import { type JwtConfig, signAccessToken } from '@/lib/auth/jwt.ts';
import {
  encryptEmailVerificationMail,
  encryptMail,
} from '@/lib/integrations/mail-outbox-crypto.ts';
import { type MailProvider } from '@/lib/integrations/mailer.ts';
import {
  whatsAppProvider as defaultWhatsAppProvider,
  type WhatsAppProvider,
} from '@/lib/integrations/whatsapp.ts';
import { hashPassword, verifyAgainstDummyPassword, verifyPassword } from '@/lib/auth/password.ts';
import { formatDefaultPhoneDisplayName } from '@/lib/shared/phone.ts';
import { isRecordActive } from '@/lib/api/status.ts';
import type { AuthRepository, NewRefreshTokenInput } from '@/types/auth.types.ts';
import type {
  AuthSession,
  ChangePasswordBody,
  ForgotPasswordBody,
  GoogleLoginBody,
  LoginBody,
  LogoutBody,
  RefreshBody,
  RegisterBody,
  ResendVerificationBody,
  ResetPasswordBody,
  VerifyEmailBody,
  WhatsAppRequestOtpBody,
  WhatsAppVerifyOtpBody,
} from '@/modules/auth/auth.schema.ts';
import type { UserEntity } from '@/types/users.types.ts';
import { serializeUser } from '@/modules/users/users.service.ts';
import type { AuthUser } from '@/types/app.ts';

const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an account exists for that email, a password reset link has been sent.';
const GENERIC_RESEND_VERIFICATION_MESSAGE =
  'If an unverified account exists for that email, a verification link has been sent.';
const GENERIC_WHATSAPP_OTP_MESSAGE =
  'If the phone number is valid, a WhatsApp verification code has been sent.';
const DEFAULT_FORGOT_PASSWORD_COOLDOWN_MS = 60_000;
const DEFAULT_WHATSAPP_OTP_COOLDOWN_MS = 60_000;
const DEFAULT_FORGOT_PASSWORD_MIN_DURATION_MS = 50;

export interface AuthServiceOptions {
  readonly refreshTokenTtlSec?: number;
  readonly passwordResetTtlSec?: number;
  readonly emailVerificationTtlSec?: number;
  readonly whatsAppOtpTtlSec?: number;
  readonly whatsAppOtpMaxAttempts?: number;
  readonly whatsAppOtpCooldownMs?: number;
  readonly forgotPasswordCooldownMs?: number;
  readonly forgotPasswordMinDurationMs?: number;
  readonly appPublicUrl?: string;
  readonly jwtConfig?: JwtConfig;
  readonly googleVerifier?: GoogleTokenVerifier;
  readonly mailer?: MailProvider;
  readonly whatsAppProvider?: WhatsAppProvider;
}

export interface AuthService {
  register(input: RegisterBody): Promise<AuthSession>;
  login(input: LoginBody): Promise<AuthSession>;
  verifyEmail(input: VerifyEmailBody): Promise<AuthSession>;
  resendVerification(input: ResendVerificationBody): Promise<{ readonly message: string }>;
  requestWhatsAppOtp(
    input: WhatsAppRequestOtpBody,
  ): Promise<{ readonly message: string; readonly expiresInSec: number }>;
  verifyWhatsAppOtp(input: WhatsAppVerifyOtpBody): Promise<AuthSession>;
  googleLogin(input: GoogleLoginBody): Promise<AuthSession>;
  linkGoogle(actor: AuthUser, input: GoogleLoginBody): Promise<AuthSession>;
  forgotPassword(input: ForgotPasswordBody): Promise<{ readonly message: string }>;
  resetPassword(input: ResetPasswordBody): Promise<void>;
  changePassword(actor: AuthUser, input: ChangePasswordBody): Promise<AuthSession>;
  refresh(input: RefreshBody): Promise<AuthSession>;
  logout(input: LogoutBody): Promise<void>;
}

function buildRefreshTokenCandidate(
  userId: string,
  familyId: string,
  refreshTokenTtlSec: number,
  nowMs: number = Date.now(),
): {
  readonly rawRefreshToken: string;
  readonly record: NewRefreshTokenInput;
} {
  const rawRefreshToken = generateOpaqueToken();
  return {
    rawRefreshToken,
    record: {
      id: generateId(),
      userId,
      familyId,
      tokenHash: hashTokenSha256(rawRefreshToken),
      expiresAt: new Date(nowMs + refreshTokenTtlSec * 1000),
    },
  };
}

export function createAuthService(
  authRepo: AuthRepository,
  options: AuthServiceOptions = {},
): AuthService {
  const refreshTokenTtlSec = options.refreshTokenTtlSec ?? env.REFRESH_TOKEN_TTL_SEC;
  const passwordResetTtlSec = options.passwordResetTtlSec ?? env.PASSWORD_RESET_TTL_SEC;
  const emailVerificationTtlSec = options.emailVerificationTtlSec ?? env.EMAIL_VERIFICATION_TTL_SEC;
  const whatsAppOtpTtlSec = options.whatsAppOtpTtlSec ?? env.WHATSAPP_OTP_TTL_SEC;
  const whatsAppOtpMaxAttempts = options.whatsAppOtpMaxAttempts ?? env.WHATSAPP_OTP_MAX_ATTEMPTS;
  const whatsAppOtpCooldownMs = options.whatsAppOtpCooldownMs ?? DEFAULT_WHATSAPP_OTP_COOLDOWN_MS;
  const forgotPasswordCooldownMs =
    options.forgotPasswordCooldownMs ?? DEFAULT_FORGOT_PASSWORD_COOLDOWN_MS;
  const forgotPasswordMinDurationMs =
    options.forgotPasswordMinDurationMs ??
    (env.NODE_ENV === 'test' ? 0 : DEFAULT_FORGOT_PASSWORD_MIN_DURATION_MS);
  const appPublicUrl = (options.appPublicUrl ?? env.APP_PUBLIC_URL).replace(/\/+$/, '');
  const googleVerifier = options.googleVerifier ?? googleTokenVerifier;
  const mailer = options.mailer;
  const activeWhatsAppProvider = options.whatsAppProvider ?? defaultWhatsAppProvider;

  async function buildSessionResponse(
    user: UserEntity,
    rawRefreshToken: string,
  ): Promise<AuthSession> {
    const signedAccess = await signAccessToken(
      {
        id: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: user.tokenVersion,
      },
      options.jwtConfig,
    );

    return {
      user: serializeUser(user),
      tokens: {
        accessToken: signedAccess.token,
        refreshToken: rawRefreshToken,
        tokenType: 'Bearer',
        expiresIn: signedAccess.expiresIn,
      },
    };
  }

  return {
    async register(input: RegisterBody): Promise<AuthSession> {
      const existing = await authRepo.findUserByEmailWithCredentials(input.email);
      if (existing !== null) {
        throw new ConflictError(
          'An account with this email already exists',
          'EMAIL_ALREADY_EXISTS',
        );
      }

      const resolvedName = input.name ?? input.displayName ?? input.email;
      const passwordHash = await hashPassword(input.password);
      const userId = generateId();
      const familyId = generateId();
      const { rawRefreshToken, record } = buildRefreshTokenCandidate(
        userId,
        familyId,
        refreshTokenTtlSec,
      );
      const rawVerificationToken = generateOpaqueToken();
      const verificationId = generateId();
      const verificationExpiresAt = new Date(Date.now() + emailVerificationTtlSec * 1000);
      const verificationEmail = {
        to: input.email,
        displayName: resolvedName,
        verifyUrl: `${appPublicUrl}/auth/verify-email?token=${encodeURIComponent(rawVerificationToken)}`,
        expiresInHours: Math.max(1, Math.round(emailVerificationTtlSec / 3600)),
      };
      const verificationDelivery =
        mailer === undefined &&
        env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined &&
        isMailDeliveryConfigured(env)
          ? {
              id: verificationId,
              payload: await encryptEmailVerificationMail(
                verificationEmail,
                env.MAIL_OUTBOX_ENCRYPTION_KEY,
              ),
              expiresAt: verificationExpiresAt,
            }
          : undefined;

      const createdUser = await authRepo.createUserWithRefreshToken({
        user: {
          id: userId,
          email: input.email,
          passwordHash,
          phone: input.phone ?? null,
          address: input.address ?? null,
          displayName: resolvedName,
          role: 'user',
          emailVerifiedAt: null,
        },
        refreshToken: record,
        verificationToken: {
          id: verificationId,
          userId,
          tokenHash: hashTokenSha256(rawVerificationToken),
          expiresAt: verificationExpiresAt,
        },
        ...(verificationDelivery !== undefined ? { verificationDelivery } : {}),
      });

      if (mailer !== undefined) {
        await mailer.sendEmailVerificationEmail(verificationEmail);
      }

      return buildSessionResponse(createdUser, rawRefreshToken);
    },

    async login(input: LoginBody): Promise<AuthSession> {
      const existing = await authRepo.findUserByEmailWithCredentials(input.email);
      if (existing === null || existing.passwordHash === null) {
        await verifyAgainstDummyPassword(input.password);
        throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
      }

      const validPassword = await verifyPassword(input.password, existing.passwordHash);
      if (!validPassword) {
        throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
      }

      if (!isRecordActive(existing)) {
        throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
      }

      if (existing.emailVerifiedAt === null) {
        throw new ForbiddenError(
          'Please verify your email address before signing in',
          'EMAIL_NOT_VERIFIED',
        );
      }

      const familyId = generateId();
      const { rawRefreshToken, record } = buildRefreshTokenCandidate(
        existing.id,
        familyId,
        refreshTokenTtlSec,
      );

      await authRepo.insertRefreshToken(record);

      return buildSessionResponse(existing, rawRefreshToken);
    },

    async verifyEmail(input: VerifyEmailBody): Promise<AuthSession> {
      const now = new Date();
      const rawRefreshToken = generateOpaqueToken();
      const verifiedUser = await authRepo.consumeEmailVerificationTokenAndCreateSession({
        tokenHash: hashTokenSha256(input.token),
        refreshToken: {
          id: generateId(),
          familyId: generateId(),
          tokenHash: hashTokenSha256(rawRefreshToken),
          expiresAt: new Date(now.getTime() + refreshTokenTtlSec * 1000),
        },
        now,
      });

      if (verifiedUser === null) {
        throw new UnauthorizedError(
          'Email verification link is invalid or has expired',
          'INVALID_VERIFICATION_TOKEN',
        );
      }

      return buildSessionResponse(verifiedUser, rawRefreshToken);
    },

    async resendVerification(input: ResendVerificationBody): Promise<{ readonly message: string }> {
      if (
        mailer === undefined &&
        (env.MAIL_OUTBOX_ENCRYPTION_KEY === undefined || !isMailDeliveryConfigured(env))
      ) {
        throw new ServiceUnavailableError(
          'Verification email delivery is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      }

      const startedAt = Date.now();
      const finish = async (): Promise<{ readonly message: string }> => {
        if (forgotPasswordMinDurationMs > 0) {
          const remaining = forgotPasswordMinDurationMs - (Date.now() - startedAt);
          if (remaining > 0) {
            await Bun.sleep(remaining);
          }
        }
        return { message: GENERIC_RESEND_VERIFICATION_MESSAGE };
      };

      const existing = await authRepo.findUserByEmailWithCredentials(input.email);
      if (
        existing === null ||
        existing.email === null ||
        !isRecordActive(existing) ||
        existing.emailVerifiedAt !== null
      ) {
        return finish();
      }

      const now = new Date();
      const cooldownSince =
        forgotPasswordCooldownMs > 0 ? new Date(now.getTime() - forgotPasswordCooldownMs) : null;

      const rawToken = generateOpaqueToken();
      const tokenId = generateId();
      const expiresAt = new Date(now.getTime() + emailVerificationTtlSec * 1000);
      const email = {
        to: existing.email,
        displayName: existing.displayName,
        verifyUrl: `${appPublicUrl}/auth/verify-email?token=${encodeURIComponent(rawToken)}`,
        expiresInHours: Math.max(1, Math.round(emailVerificationTtlSec / 3600)),
      };
      const delivery =
        mailer === undefined && env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined
          ? {
              id: tokenId,
              payload: await encryptEmailVerificationMail(email, env.MAIL_OUTBOX_ENCRYPTION_KEY),
              expiresAt,
            }
          : undefined;

      const created = await authRepo.createEmailVerificationTokenIfNotCoolingDown(
        {
          id: tokenId,
          userId: existing.id,
          tokenHash: hashTokenSha256(rawToken),
          expiresAt,
        },
        cooldownSince,
        now,
        delivery,
      );

      if (created && mailer !== undefined) {
        await mailer.sendEmailVerificationEmail(email);
      }

      return finish();
    },

    async requestWhatsAppOtp(
      input: WhatsAppRequestOtpBody,
    ): Promise<{ readonly message: string; readonly expiresInSec: number }> {
      if (!activeWhatsAppProvider.isConfigured()) {
        throw new ServiceUnavailableError(
          'WhatsApp OTP delivery is not configured',
          'WHATSAPP_NOT_CONFIGURED',
        );
      }

      const startedAt = Date.now();
      const finish = async (): Promise<{
        readonly message: string;
        readonly expiresInSec: number;
      }> => {
        if (forgotPasswordMinDurationMs > 0) {
          const remaining = forgotPasswordMinDurationMs - (Date.now() - startedAt);
          if (remaining > 0) {
            await Bun.sleep(remaining);
          }
        }
        return {
          message: GENERIC_WHATSAPP_OTP_MESSAGE,
          expiresInSec: whatsAppOtpTtlSec,
        };
      };

      const now = new Date();
      const cooldownSince =
        whatsAppOtpCooldownMs > 0 ? new Date(now.getTime() - whatsAppOtpCooldownMs) : null;

      const otpId = generateId();
      const code = generateNumericOtp(6);
      const codeHash = hashWhatsAppOtp(otpId, input.phone, code);
      const expiresAt = new Date(now.getTime() + whatsAppOtpTtlSec * 1000);

      const issued = await authRepo.createWhatsAppOtpTokenIfNotCoolingDown(
        {
          id: otpId,
          phone: input.phone,
          codeHash,
          expiresAt,
        },
        cooldownSince,
        now,
      );
      if (!issued) {
        return finish();
      }

      try {
        await activeWhatsAppProvider.sendOtp({
          to: input.phone,
          code,
          expiresInMinutes: Math.max(1, Math.round(whatsAppOtpTtlSec / 60)),
        });
      } catch (err) {
        await authRepo.deleteWhatsAppOtpToken(otpId);
        throw err;
      }

      return finish();
    },

    async verifyWhatsAppOtp(input: WhatsAppVerifyOtpBody): Promise<AuthSession> {
      const now = new Date();
      const rawRefreshToken = generateOpaqueToken();
      const defaultDisplayName =
        input.name ?? input.displayName ?? formatDefaultPhoneDisplayName(input.phone);

      const result = await authRepo.verifyAndConsumeWhatsAppOtp({
        phone: input.phone,
        otp: input.otp,
        maxAttempts: whatsAppOtpMaxAttempts,
        now,
        newUserId: generateId(),
        defaultDisplayName,
        refreshToken: {
          id: generateId(),
          familyId: generateId(),
          tokenHash: hashTokenSha256(rawRefreshToken),
          expiresAt: new Date(now.getTime() + refreshTokenTtlSec * 1000),
        },
      });

      if (result.status === 'max_attempts') {
        throw new AppError(
          429,
          'OTP_MAX_ATTEMPTS_EXCEEDED',
          'Too many invalid verification attempts. Please request a new code.',
        );
      }

      if (result.status !== 'ok') {
        throw new UnauthorizedError('Invalid or expired verification code', 'INVALID_OTP');
      }

      return buildSessionResponse(result.user, rawRefreshToken);
    },

    async googleLogin(input: GoogleLoginBody): Promise<AuthSession> {
      const identity = await googleVerifier.verifyIdToken(input.idToken);

      const existingBySub = await authRepo.findUserByGoogleSub(identity.sub);
      if (existingBySub !== null) {
        if (!isRecordActive(existingBySub)) {
          throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
        }
        const familyId = generateId();
        const { rawRefreshToken, record } = buildRefreshTokenCandidate(
          existingBySub.id,
          familyId,
          refreshTokenTtlSec,
        );
        await authRepo.insertRefreshToken(record);
        return buildSessionResponse(existingBySub, rawRefreshToken);
      }

      const existingByEmail = await authRepo.findUserByEmailWithCredentials(identity.email);
      if (existingByEmail !== null) {
        if (!isRecordActive(existingByEmail)) {
          throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
        }
        // Admin accounts require explicit authenticated linking to prevent privilege escalation.
        if (existingByEmail.role === 'admin') {
          throw new ConflictError(
            'Sign in to your existing admin account before linking Google',
            'GOOGLE_LINK_REQUIRED',
          );
        }
        const { rawRefreshToken, record } = buildRefreshTokenCandidate(
          existingByEmail.id,
          generateId(),
          refreshTokenTtlSec,
        );
        const linked = await authRepo.linkGoogleSubAndInsertRefreshToken({
          userId: existingByEmail.id,
          googleSub: identity.sub,
          displayName: identity.displayName,
          refreshToken: record,
        });
        return buildSessionResponse(linked, rawRefreshToken);
      }

      const userId = generateId();
      const familyId = generateId();
      const { rawRefreshToken, record } = buildRefreshTokenCandidate(
        userId,
        familyId,
        refreshTokenTtlSec,
      );

      let createdUser;
      try {
        createdUser = await authRepo.createUserWithRefreshToken({
          user: {
            id: userId,
            email: identity.email,
            passwordHash: null,
            googleSub: identity.sub,
            displayName: identity.displayName,
            role: 'user',
            emailVerifiedAt: new Date(),
          },
          refreshToken: record,
        });
      } catch (err: unknown) {
        // Two simultaneous first-time logins can race on the unique google_sub
        // index. The loser should receive a session for the winner's account.
        if (!(err instanceof ConflictError) || err.code !== 'EMAIL_ALREADY_EXISTS') throw err;
        const winner = await authRepo.findUserByGoogleSub(identity.sub);
        if (winner === null) throw err;
        if (!isRecordActive(winner)) {
          throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
        }
        const retryFamilyId = generateId();
        const retryToken = buildRefreshTokenCandidate(winner.id, retryFamilyId, refreshTokenTtlSec);
        await authRepo.insertRefreshToken(retryToken.record);
        return buildSessionResponse(winner, retryToken.rawRefreshToken);
      }

      return buildSessionResponse(createdUser, rawRefreshToken);
    },

    async linkGoogle(actor: AuthUser, input: GoogleLoginBody): Promise<AuthSession> {
      const identity = await googleVerifier.verifyIdToken(input.idToken);
      const existing = await authRepo.findUserByEmailWithCredentials(identity.email);
      if (existing === null || existing.id !== actor.id) {
        throw new ConflictError(
          'Google email must match the authenticated account',
          'GOOGLE_ACCOUNT_MISMATCH',
        );
      }
      if (!isRecordActive(existing)) {
        throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
      }
      const { rawRefreshToken, record } = buildRefreshTokenCandidate(
        actor.id,
        generateId(),
        refreshTokenTtlSec,
      );
      const linked = await authRepo.linkGoogleSubAndInsertRefreshToken({
        userId: actor.id,
        googleSub: identity.sub,
        refreshToken: record,
      });
      return buildSessionResponse(linked, rawRefreshToken);
    },

    async forgotPassword(input: ForgotPasswordBody): Promise<{ readonly message: string }> {
      if (
        mailer === undefined &&
        (env.MAIL_OUTBOX_ENCRYPTION_KEY === undefined || !isMailDeliveryConfigured(env))
      )
        throw new ServiceUnavailableError(
          'Password reset email is not configured',
          'MAIL_NOT_CONFIGURED',
        );
      const startedAt = Date.now();
      const finishForgotPassword = async (): Promise<{ readonly message: string }> => {
        if (forgotPasswordMinDurationMs > 0) {
          const remaining = forgotPasswordMinDurationMs - (Date.now() - startedAt);
          if (remaining > 0) {
            await Bun.sleep(remaining);
          }
        }
        return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
      };

      const existing = await authRepo.findUserByEmailWithCredentials(input.email);
      if (existing === null || existing.email === null || !isRecordActive(existing)) {
        return finishForgotPassword();
      }

      const now = new Date();
      const cooldownSince =
        forgotPasswordCooldownMs > 0 ? new Date(now.getTime() - forgotPasswordCooldownMs) : null;

      const rawResetToken = generateOpaqueToken();
      const tokenHash = hashTokenSha256(rawResetToken);
      const expiresAt = new Date(now.getTime() + passwordResetTtlSec * 1000);

      const id = generateId();
      const resetUrl = `${appPublicUrl}/auth/reset-password?token=${encodeURIComponent(rawResetToken)}`;
      const email = {
        to: existing.email,
        displayName: existing.displayName,
        resetUrl,
        expiresInMinutes: Math.max(1, Math.round(passwordResetTtlSec / 60)),
      };
      const delivery =
        mailer === undefined && env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined
          ? { id, payload: await encryptMail(email, env.MAIL_OUTBOX_ENCRYPTION_KEY), expiresAt }
          : undefined;
      const created = await authRepo.createPasswordResetTokenIfNotCoolingDown(
        {
          id,
          userId: existing.id,
          tokenHash,
          expiresAt,
        },
        cooldownSince,
        now,
        delivery,
      );
      if (created && mailer !== undefined) await mailer.sendPasswordResetEmail(email);

      return finishForgotPassword();
    },

    async resetPassword(input: ResetPasswordBody): Promise<void> {
      const tokenHash = hashTokenSha256(input.token);
      const now = new Date();
      // Reject unknown/expired tokens BEFORE running 64 MiB Argon2id hashing.
      const hasValidToken = await authRepo.hasActivePasswordResetToken(tokenHash, now);
      if (!hasValidToken) {
        throw new UnauthorizedError(
          'Invalid or expired password reset token',
          'INVALID_RESET_TOKEN',
        );
      }

      const passwordHash = await hashPassword(input.newPassword);

      const consumed = await authRepo.consumePasswordResetTokenAndUpdatePassword({
        tokenHash,
        passwordHash,
        now: new Date(),
      });

      if (!consumed) {
        throw new UnauthorizedError(
          'Invalid or expired password reset token',
          'INVALID_RESET_TOKEN',
        );
      }
    },

    async changePassword(actor: AuthUser, input: ChangePasswordBody): Promise<AuthSession> {
      const existing = await authRepo.findUserByIdWithCredentials(actor.id);
      if (existing === null) {
        throw new NotFoundError('User not found', 'USER_NOT_FOUND');
      }
      if (!isRecordActive(existing)) {
        throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
      }
      if (existing.passwordHash === null) {
        throw new ConflictError(
          'This account does not have a local password set',
          'PASSWORD_NOT_SET',
        );
      }

      const validCurrent = await verifyPassword(input.currentPassword, existing.passwordHash);
      if (!validCurrent) {
        throw new UnauthorizedError('Current password is incorrect', 'INVALID_CREDENTIALS');
      }

      const nextHash = await hashPassword(input.newPassword);
      const now = new Date();
      const { rawRefreshToken, record } = buildRefreshTokenCandidate(
        actor.id,
        generateId(),
        refreshTokenTtlSec,
        now.getTime(),
      );
      const updatedUser = await authRepo.updatePasswordAndRevokeSessions({
        userId: actor.id,
        passwordHash: nextHash,
        refreshToken: {
          id: record.id,
          familyId: record.familyId,
          tokenHash: record.tokenHash,
          expiresAt: record.expiresAt,
        },
        now,
      });
      if (updatedUser === null) {
        throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
      }

      return buildSessionResponse(updatedUser, rawRefreshToken);
    },

    async refresh(input: RefreshBody): Promise<AuthSession> {
      const tokenHash = hashTokenSha256(input.refreshToken);
      const found = await authRepo.findRefreshTokenWithUserByHash(tokenHash);

      if (found === null) {
        throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
      }

      const now = new Date();

      if (!isRecordActive(found.user)) {
        await authRepo.revokeTokenFamily(found.token.familyId, now);
        throw new UnauthorizedError('Account has been deactivated', 'ACCOUNT_INACTIVE');
      }

      if (
        found.user.email !== null &&
        found.user.emailVerifiedAt === null &&
        found.user.phoneVerifiedAt === null
      ) {
        throw new ForbiddenError(
          'Please verify your email address before refreshing your session',
          'EMAIL_NOT_VERIFIED',
        );
      }

      if (found.token.revokedAt !== null) {
        if (found.token.replacedByTokenId !== null) {
          // Replay of an already-rotated token compromises the entire session family.
          await authRepo.revokeTokenFamily(found.token.familyId, now, found.user.id);
          throw new UnauthorizedError(
            'Refresh token reuse detected; session revoked',
            'REFRESH_TOKEN_REUSED',
          );
        }
        throw new UnauthorizedError('Refresh token has been revoked', 'INVALID_REFRESH_TOKEN');
      }

      if (found.token.expiresAt.getTime() <= now.getTime()) {
        await authRepo.revokeTokenByHash(tokenHash, now);
        throw new UnauthorizedError('Refresh token has expired', 'REFRESH_TOKEN_EXPIRED');
      }

      const { rawRefreshToken, record: nextToken } = buildRefreshTokenCandidate(
        found.user.id,
        found.token.familyId,
        refreshTokenTtlSec,
        now.getTime(),
      );

      const rotated = await authRepo.rotateRefreshToken({
        currentTokenId: found.token.id,
        nextToken,
        revokedAt: now,
      });

      if (!rotated) {
        // A concurrent refresh with the same token can win the conditional update.
        // Treat that as an idempotent retry instead of revoking the winner's session.
        const latest = await authRepo.findRefreshTokenStateById(found.token.id);
        if (latest?.revokedAt !== null && latest?.replacedByTokenId !== null) {
          throw new UnauthorizedError('Refresh token already rotated', 'INVALID_REFRESH_TOKEN');
        }
        await authRepo.revokeTokenFamily(found.token.familyId, now, found.user.id);
        throw new UnauthorizedError(
          'Refresh token reuse detected; session revoked',
          'REFRESH_TOKEN_REUSED',
        );
      }

      return buildSessionResponse(found.user, rawRefreshToken);
    },

    async logout(input: LogoutBody): Promise<void> {
      const tokenHash = hashTokenSha256(input.refreshToken);
      const now = new Date();
      // Revoke the full family (even if the supplied token was already rotated) so
      // a stolen descendant token in the same session cannot survive logout.
      const found = await authRepo.findRefreshTokenWithUserByHash(tokenHash);
      if (found !== null) {
        await authRepo.revokeTokenFamily(found.token.familyId, now);
      } else {
        await authRepo.revokeTokenByHash(tokenHash, now);
      }
    },
  };
}
