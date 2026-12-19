import type { NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import type { UserEntity, UserWithCredentials } from '@/types/users.types.ts';
import type { UserRole } from '@/types/app.ts';

export interface NewUserInput {
  readonly id: string;
  readonly email: string | null;
  readonly passwordHash: string | null;
  readonly googleSub?: string | null;
  readonly phone?: string | null;
  readonly address?: string | null;
  readonly displayName: string;
  readonly role: UserRole;
  readonly emailVerifiedAt?: Date | null;
  readonly phoneVerifiedAt?: Date | null;
}

export interface NewRefreshTokenInput {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export interface NewPasswordResetTokenInput {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export interface NewEmailVerificationTokenInput {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export interface NewWhatsAppOtpTokenInput {
  readonly id: string;
  readonly phone: string;
  readonly codeHash: string;
  readonly expiresAt: Date;
}

export type VerifyWhatsAppOtpResult =
  | { readonly status: 'invalid' }
  | { readonly status: 'max_attempts' }
  | {
      readonly status: 'ok';
      readonly user: UserEntity;
      readonly isNewUser: boolean;
    };

export interface RefreshTokenEntity {
  readonly id: string;
  readonly userId: string;
  readonly familyId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly replacedByTokenId: string | null;
  readonly createdAt: Date;
}

export interface RefreshTokenWithUser {
  readonly token: RefreshTokenEntity;
  readonly user: UserEntity;
}

export interface AuthRepository {
  findUserByIdWithCredentials(id: string): Promise<UserWithCredentials | null>;
  findUserByEmailWithCredentials(email: string): Promise<UserWithCredentials | null>;
  findUserByGoogleSub(googleSub: string): Promise<UserEntity | null>;
  createUserWithRefreshToken(params: {
    readonly user: NewUserInput;
    readonly refreshToken: NewRefreshTokenInput;
    readonly verificationToken?: NewEmailVerificationTokenInput;
    readonly verificationDelivery?: NewMailDelivery;
  }): Promise<UserEntity>;
  linkGoogleSubAndInsertRefreshToken(params: {
    readonly userId: string;
    readonly googleSub: string;
    readonly displayName?: string;
    readonly refreshToken: NewRefreshTokenInput;
  }): Promise<UserEntity>;
  insertRefreshToken(token: NewRefreshTokenInput): Promise<void>;
  findRefreshTokenWithUserByHash(tokenHash: string): Promise<RefreshTokenWithUser | null>;
  findRefreshTokenStateById(id: string): Promise<{
    readonly revokedAt: Date | null;
    readonly replacedByTokenId: string | null;
  } | null>;
  rotateRefreshToken(params: {
    readonly currentTokenId: string;
    readonly nextToken: NewRefreshTokenInput;
    readonly revokedAt: Date;
  }): Promise<boolean>;
  revokeTokenFamily(familyId: string, revokedAt: Date, userId?: string): Promise<void>;
  revokeTokenByHash(tokenHash: string, revokedAt: Date): Promise<void>;
  createPasswordResetToken(
    input: NewPasswordResetTokenInput,
    delivery?: NewMailDelivery,
  ): Promise<void>;
  /**
   * Atomically serializes per-user password-reset issuance via advisory lock, enforces cooldown
   * and a rolling 24-hour cap, invalidates prior unused reset tokens, and persists token + outbox.
   * Returns `false` when suppressed by cooldown or daily cap.
   */
  createPasswordResetTokenIfNotCoolingDown(
    input: NewPasswordResetTokenInput,
    cooldownSince: Date | null,
    now: Date,
    delivery?: NewMailDelivery,
  ): Promise<boolean>;
  hasRecentPasswordResetToken(userId: string, since: Date): Promise<boolean>;
  hasActivePasswordResetToken(tokenHash: string, now: Date): Promise<boolean>;
  consumePasswordResetTokenAndUpdatePassword(params: {
    readonly tokenHash: string;
    readonly passwordHash: string;
    readonly now: Date;
  }): Promise<boolean>;
  updatePasswordAndRevokeSessions(params: {
    readonly userId: string;
    readonly passwordHash: string;
    readonly refreshToken: Omit<NewRefreshTokenInput, 'userId'>;
    readonly now: Date;
  }): Promise<UserEntity | null>;
  createEmailVerificationToken(
    input: NewEmailVerificationTokenInput,
    delivery?: NewMailDelivery,
  ): Promise<void>;
  /**
   * Atomically serializes per-user email-verification issuance via advisory lock, enforces cooldown
   * and a rolling 24-hour cap, invalidates prior unused verification tokens, and persists token + outbox.
   * Returns `false` when suppressed by cooldown or daily cap.
   */
  createEmailVerificationTokenIfNotCoolingDown(
    input: NewEmailVerificationTokenInput,
    cooldownSince: Date | null,
    now: Date,
    delivery?: NewMailDelivery,
  ): Promise<boolean>;
  hasRecentEmailVerificationToken(userId: string, since: Date): Promise<boolean>;
  consumeEmailVerificationTokenAndCreateSession(params: {
    readonly tokenHash: string;
    readonly refreshToken: Omit<NewRefreshTokenInput, 'userId'>;
    readonly now: Date;
  }): Promise<UserEntity | null>;
  createWhatsAppOtpTokenIfNotCoolingDown(
    input: NewWhatsAppOtpTokenInput,
    cooldownSince: Date | null,
    now: Date,
  ): Promise<boolean>;
  deleteWhatsAppOtpToken(id: string): Promise<void>;
  verifyAndConsumeWhatsAppOtp(params: {
    readonly phone: string;
    readonly otp: string;
    readonly maxAttempts: number;
    readonly now: Date;
    readonly newUserId: string;
    readonly defaultDisplayName: string;
    readonly refreshToken: Omit<NewRefreshTokenInput, 'userId'>;
  }): Promise<VerifyWhatsAppOtpResult>;
  pruneExpiredAuthRecords(
    cutoff: Date,
    batchLimit?: number,
  ): Promise<{
    readonly refreshTokensDeleted: number;
    readonly passwordResetTokensDeleted: number;
    readonly emailVerificationTokensDeleted?: number;
    readonly whatsappOtpTokensDeleted?: number;
  }>;
}
