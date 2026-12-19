import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { emailVerificationTokens } from '@/db/schema/email-verification-tokens.ts';
import { mailOutbox, type NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import { passwordResetTokens } from '@/db/schema/password-reset-tokens.ts';
import { refreshTokens } from '@/db/schema/refresh-tokens.ts';
import { users } from '@/db/schema/users.ts';
import { whatsappOtpTokens } from '@/db/schema/whatsapp-otp-tokens.ts';
import { isRecordActive } from '@/lib/api/status.ts';
import { hashWhatsAppOtp, verifyHashTimingSafe } from '@/lib/auth/crypto.ts';
import { isUniqueViolation } from '@/lib/shared/db-helpers.ts';
import { ConflictError, ForbiddenError, UnauthorizedError } from '@/lib/shared/errors.ts';
import type {
  AuthRepository,
  NewEmailVerificationTokenInput,
  NewPasswordResetTokenInput,
  NewRefreshTokenInput,
  NewWhatsAppOtpTokenInput,
  RefreshTokenWithUser,
  VerifyWhatsAppOtpResult,
} from '@/types/auth.types.ts';
import type { UserEntity, UserWithCredentials } from '@/types/users.types.ts';
import type { UserRole } from '@/types/app.ts';

function normalizeRole(rawRole: string): UserRole {
  return rawRole === 'admin' ? 'admin' : 'user';
}

export function createAuthRepository(db: Database): AuthRepository {
  const userPublicCols = {
    id: users.id,
    email: users.email,
    phone: users.phone,
    address: users.address,
    displayName: users.displayName,
    role: users.role,
    isActive: users.isActive,
    tokenVersion: users.tokenVersion,
    emailVerifiedAt: users.emailVerifiedAt,
    phoneVerifiedAt: users.phoneVerifiedAt,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
    deletedAt: users.deletedAt,
  };

  function toUserEntity(row: {
    id: string;
    email: string | null;
    phone: string | null;
    address: string | null;
    displayName: string;
    role: string;
    isActive: boolean;
    tokenVersion: number;
    emailVerifiedAt: Date | null;
    phoneVerifiedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
  }): UserEntity {
    return {
      id: row.id,
      email: row.email,
      phone: row.phone,
      address: row.address,
      displayName: row.displayName,
      role: normalizeRole(row.role),
      isActive: row.isActive,
      tokenVersion: row.tokenVersion,
      emailVerifiedAt: row.emailVerifiedAt,
      phoneVerifiedAt: row.phoneVerifiedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      deletedAt: row.deletedAt,
    };
  }

  return {
    async findUserByIdWithCredentials(id: string): Promise<UserWithCredentials | null> {
      const [row] = await db
        .select({
          ...userPublicCols,
          passwordHash: users.passwordHash,
          googleSub: users.googleSub,
        })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);

      if (row === undefined) {
        return null;
      }

      return {
        ...toUserEntity(row),
        passwordHash: row.passwordHash,
        googleSub: row.googleSub,
      };
    },

    async findUserByEmailWithCredentials(email: string): Promise<UserWithCredentials | null> {
      const normalized = email.trim().toLowerCase();
      const [row] = await db
        .select({
          ...userPublicCols,
          passwordHash: users.passwordHash,
          googleSub: users.googleSub,
        })
        .from(users)
        .where(eq(users.email, normalized))
        .limit(1);

      if (row === undefined) {
        return null;
      }

      return {
        ...toUserEntity(row),
        passwordHash: row.passwordHash,
        googleSub: row.googleSub,
      };
    },

    async findUserByGoogleSub(googleSub: string): Promise<UserEntity | null> {
      const [row] = await db
        .select(userPublicCols)
        .from(users)
        .where(eq(users.googleSub, googleSub))
        .limit(1);

      return row !== undefined ? toUserEntity(row) : null;
    },

    async createUserWithRefreshToken({
      user,
      refreshToken,
      verificationToken,
      verificationDelivery,
    }): Promise<UserEntity> {
      try {
        return await db.transaction(async (tx) => {
          const [created] = await tx
            .insert(users)
            .values({
              id: user.id,
              email: user.email,
              passwordHash: user.passwordHash,
              googleSub: user.googleSub ?? null,
              phone: user.phone ?? null,
              address: user.address ?? null,
              displayName: user.displayName,
              role: user.role,
              emailVerifiedAt: user.emailVerifiedAt ?? null,
              phoneVerifiedAt: user.phoneVerifiedAt ?? null,
            })
            .returning(userPublicCols);

          if (created === undefined) {
            throw new Error('Failed to insert user row');
          }

          await tx.insert(refreshTokens).values({
            id: refreshToken.id,
            userId: refreshToken.userId,
            familyId: refreshToken.familyId,
            tokenHash: refreshToken.tokenHash,
            expiresAt: refreshToken.expiresAt,
          });

          if (verificationToken !== undefined) {
            await tx.insert(emailVerificationTokens).values({
              id: verificationToken.id,
              userId: verificationToken.userId,
              tokenHash: verificationToken.tokenHash,
              expiresAt: verificationToken.expiresAt,
            });
          }

          if (verificationDelivery !== undefined) {
            await tx.insert(mailOutbox).values(verificationDelivery);
          }

          return toUserEntity(created);
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An account with this email or Google identity already exists',
            'EMAIL_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async linkGoogleSubAndInsertRefreshToken({
      userId,
      googleSub,
      displayName,
      refreshToken,
    }): Promise<UserEntity> {
      try {
        return await db.transaction(async (tx) => {
          const now = new Date();
          const [current] = await tx
            .select({
              id: users.id,
              googleSub: users.googleSub,
              isActive: users.isActive,
              deletedAt: users.deletedAt,
              emailVerifiedAt: users.emailVerifiedAt,
              displayName: users.displayName,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1)
            .for('update');

          if (current === undefined || !isRecordActive(current)) {
            throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
          }
          if (current.googleSub !== null && current.googleSub !== googleSub) {
            throw new ConflictError(
              'Account is already linked to another Google identity',
              'GOOGLE_SUB_MISMATCH',
            );
          }

          // Pre-account takeover defense: an unverified account may have been pre-registered
          // by an attacker before the legitimate email owner signed in via Google. Wipe
          // untrusted credentials, profile fields, and all pre-existing sessions/tokens.
          const reclaimingUnverified = current.emailVerifiedAt === null;
          if (reclaimingUnverified) {
            await tx
              .update(refreshTokens)
              .set({ revokedAt: now })
              .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
            await tx
              .update(passwordResetTokens)
              .set({ usedAt: now })
              .where(
                and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)),
              );
            await tx
              .update(emailVerificationTokens)
              .set({ usedAt: now })
              .where(
                and(
                  eq(emailVerificationTokens.userId, userId),
                  isNull(emailVerificationTokens.usedAt),
                ),
              );
          }

          const [updated] = await tx
            .update(users)
            .set({
              googleSub,
              emailVerifiedAt: current.emailVerifiedAt ?? now,
              ...(reclaimingUnverified
                ? {
                    passwordHash: null,
                    phone: null,
                    phoneVerifiedAt: null,
                    address: null,
                    displayName: displayName ?? current.displayName,
                    tokenVersion: sql`${users.tokenVersion} + 1`,
                  }
                : {}),
              updatedAt: now,
            })
            .where(eq(users.id, userId))
            .returning(userPublicCols);

          if (updated === undefined) {
            throw new ConflictError(
              'Account is already linked to another Google identity',
              'GOOGLE_SUB_MISMATCH',
            );
          }

          await tx.insert(refreshTokens).values({
            id: refreshToken.id,
            userId: refreshToken.userId,
            familyId: refreshToken.familyId,
            tokenHash: refreshToken.tokenHash,
            expiresAt: refreshToken.expiresAt,
          });

          return toUserEntity(updated);
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'Google account is already linked to another user',
            'GOOGLE_ALREADY_LINKED',
          );
        }
        throw err;
      }
    },

    async insertRefreshToken(token: NewRefreshTokenInput): Promise<void> {
      await db.insert(refreshTokens).values({
        id: token.id,
        userId: token.userId,
        familyId: token.familyId,
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
      });
    },

    async findRefreshTokenWithUserByHash(tokenHash: string): Promise<RefreshTokenWithUser | null> {
      const [row] = await db
        .select({
          token: {
            id: refreshTokens.id,
            userId: refreshTokens.userId,
            familyId: refreshTokens.familyId,
            tokenHash: refreshTokens.tokenHash,
            expiresAt: refreshTokens.expiresAt,
            revokedAt: refreshTokens.revokedAt,
            replacedByTokenId: refreshTokens.replacedByTokenId,
            createdAt: refreshTokens.createdAt,
          },
          user: userPublicCols,
        })
        .from(refreshTokens)
        .innerJoin(users, eq(refreshTokens.userId, users.id))
        .where(eq(refreshTokens.tokenHash, tokenHash))
        .limit(1);

      if (row === undefined) {
        return null;
      }

      return {
        token: row.token,
        user: toUserEntity(row.user),
      };
    },

    async findRefreshTokenStateById(id) {
      const [row] = await db
        .select({
          revokedAt: refreshTokens.revokedAt,
          replacedByTokenId: refreshTokens.replacedByTokenId,
        })
        .from(refreshTokens)
        .where(eq(refreshTokens.id, id))
        .limit(1);
      return row ?? null;
    },

    async rotateRefreshToken({ currentTokenId, nextToken, revokedAt }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [revoked] = await tx
          .update(refreshTokens)
          .set({
            revokedAt,
            replacedByTokenId: nextToken.id,
          })
          .where(and(eq(refreshTokens.id, currentTokenId), isNull(refreshTokens.revokedAt)))
          .returning({ id: refreshTokens.id });

        if (revoked === undefined) {
          return false;
        }

        await tx.insert(refreshTokens).values({
          id: nextToken.id,
          userId: nextToken.userId,
          familyId: nextToken.familyId,
          tokenHash: nextToken.tokenHash,
          expiresAt: nextToken.expiresAt,
        });

        return true;
      });
    },

    async revokeTokenFamily(familyId: string, revokedAt: Date, userId?: string): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .update(refreshTokens)
          .set({ revokedAt })
          .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
        if (userId !== undefined) {
          // Bump tokenVersion so any live JWT access token minted before reuse detection fails auth immediately.
          await tx
            .update(users)
            .set({
              tokenVersion: sql`${users.tokenVersion} + 1`,
              updatedAt: revokedAt,
            })
            .where(eq(users.id, userId));
        }
      });
    },

    async revokeTokenByHash(tokenHash: string, revokedAt: Date): Promise<void> {
      await db
        .update(refreshTokens)
        .set({ revokedAt })
        .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));
    },

    async createPasswordResetToken(
      input: NewPasswordResetTokenInput,
      delivery?: NewMailDelivery,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        await tx.insert(passwordResetTokens).values({
          id: input.id,
          userId: input.userId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
        });
        if (delivery !== undefined) await tx.insert(mailOutbox).values(delivery);
      });
    },

    async createPasswordResetTokenIfNotCoolingDown(
      input: NewPasswordResetTokenInput,
      cooldownSince: Date | null,
      now: Date,
      delivery?: NewMailDelivery,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pwreset:${input.userId}`}))`);

        if (cooldownSince !== null) {
          const [recent] = await tx
            .select({ id: passwordResetTokens.id })
            .from(passwordResetTokens)
            .where(
              and(
                eq(passwordResetTokens.userId, input.userId),
                gt(passwordResetTokens.createdAt, cooldownSince),
              ),
            )
            .limit(1);
          if (recent !== undefined) {
            return false;
          }
        }

        const dailyWindowStart = new Date(now.getTime() - 24 * 60 * 60 * 1_000);
        const dailyRows = await tx
          .select({ id: passwordResetTokens.id })
          .from(passwordResetTokens)
          .where(
            and(
              eq(passwordResetTokens.userId, input.userId),
              gt(passwordResetTokens.createdAt, dailyWindowStart),
            ),
          )
          .limit(10);
        if (dailyRows.length >= 10) {
          return false;
        }

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(
            and(eq(passwordResetTokens.userId, input.userId), isNull(passwordResetTokens.usedAt)),
          );

        await tx.insert(passwordResetTokens).values({
          id: input.id,
          userId: input.userId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
        });
        if (delivery !== undefined) {
          await tx.insert(mailOutbox).values(delivery);
        }
        return true;
      });
    },

    async hasRecentPasswordResetToken(userId: string, since: Date): Promise<boolean> {
      const now = new Date();
      const [row] = await db
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, userId),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, now),
            gt(passwordResetTokens.createdAt, since),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    async hasActivePasswordResetToken(tokenHash: string, now: Date): Promise<boolean> {
      const [row] = await db
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .innerJoin(users, eq(passwordResetTokens.userId, users.id))
        .where(
          and(
            eq(passwordResetTokens.tokenHash, tokenHash),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, now),
            eq(users.isActive, true),
            isNull(users.deletedAt),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    async consumePasswordResetTokenAndUpdatePassword({
      tokenHash,
      passwordHash,
      now,
    }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [consumed] = await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(passwordResetTokens.tokenHash, tokenHash),
              isNull(passwordResetTokens.usedAt),
              gt(passwordResetTokens.expiresAt, now),
            ),
          )
          .returning({ userId: passwordResetTokens.userId });

        if (consumed === undefined) {
          return false;
        }

        const nowIso = now.toISOString();
        const [updatedUser] = await tx
          .update(users)
          .set({
            passwordHash,
            tokenVersion: sql`${users.tokenVersion} + 1`,
            // Proving email control via reset link verifies unverified accounts and clears
            // any untrusted pre-verification profile fields (matching Google linking).
            phone: sql`case when ${users.emailVerifiedAt} is null then null else ${users.phone} end`,
            phoneVerifiedAt: sql`case when ${users.emailVerifiedAt} is null then null else ${users.phoneVerifiedAt} end`,
            address: sql`case when ${users.emailVerifiedAt} is null then null else ${users.address} end`,
            emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${nowIso}::timestamptz)`,
            updatedAt: now,
          })
          .where(
            and(eq(users.id, consumed.userId), eq(users.isActive, true), isNull(users.deletedAt)),
          )
          .returning({ id: users.id });

        if (updatedUser === undefined) {
          // Roll back the token consumption: burning a reset link without changing
          // the password would permanently strand a valid recovery attempt.
          throw new UnauthorizedError(
            'Cannot reset password for an inactive account',
            'ACCOUNT_INACTIVE',
          );
        }

        // Revoke all active sessions and any remaining unused reset tokens for this user.
        await tx
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, consumed.userId), isNull(refreshTokens.revokedAt)));

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(passwordResetTokens.userId, consumed.userId),
              isNull(passwordResetTokens.usedAt),
            ),
          );

        await tx
          .update(emailVerificationTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(emailVerificationTokens.userId, consumed.userId),
              isNull(emailVerificationTokens.usedAt),
            ),
          );

        return true;
      });
    },

    async updatePasswordAndRevokeSessions({
      userId,
      passwordHash,
      refreshToken,
      now,
    }): Promise<UserEntity | null> {
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(users)
          .set({
            passwordHash,
            tokenVersion: sql`${users.tokenVersion} + 1`,
            updatedAt: now,
          })
          .where(and(eq(users.id, userId), eq(users.isActive, true), isNull(users.deletedAt)))
          .returning(userPublicCols);

        if (updated === undefined) {
          return null;
        }

        await tx
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));

        await tx
          .update(emailVerificationTokens)
          .set({ usedAt: now })
          .where(
            and(eq(emailVerificationTokens.userId, userId), isNull(emailVerificationTokens.usedAt)),
          );

        await tx.insert(refreshTokens).values({
          id: refreshToken.id,
          userId: updated.id,
          familyId: refreshToken.familyId,
          tokenHash: refreshToken.tokenHash,
          expiresAt: refreshToken.expiresAt,
        });

        return toUserEntity(updated);
      });
    },

    async createEmailVerificationToken(
      input: NewEmailVerificationTokenInput,
      delivery?: NewMailDelivery,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        await tx.insert(emailVerificationTokens).values({
          id: input.id,
          userId: input.userId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
        });
        if (delivery !== undefined) {
          await tx.insert(mailOutbox).values(delivery);
        }
      });
    },

    async createEmailVerificationTokenIfNotCoolingDown(
      input: NewEmailVerificationTokenInput,
      cooldownSince: Date | null,
      now: Date,
      delivery?: NewMailDelivery,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`emailverify:${input.userId}`}))`,
        );

        if (cooldownSince !== null) {
          const [recent] = await tx
            .select({ id: emailVerificationTokens.id })
            .from(emailVerificationTokens)
            .where(
              and(
                eq(emailVerificationTokens.userId, input.userId),
                gt(emailVerificationTokens.createdAt, cooldownSince),
              ),
            )
            .limit(1);
          if (recent !== undefined) {
            return false;
          }
        }

        const dailyWindowStart = new Date(now.getTime() - 24 * 60 * 60 * 1_000);
        const dailyRows = await tx
          .select({ id: emailVerificationTokens.id })
          .from(emailVerificationTokens)
          .where(
            and(
              eq(emailVerificationTokens.userId, input.userId),
              gt(emailVerificationTokens.createdAt, dailyWindowStart),
            ),
          )
          .limit(10);
        if (dailyRows.length >= 10) {
          return false;
        }

        await tx
          .update(emailVerificationTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(emailVerificationTokens.userId, input.userId),
              isNull(emailVerificationTokens.usedAt),
            ),
          );

        await tx.insert(emailVerificationTokens).values({
          id: input.id,
          userId: input.userId,
          tokenHash: input.tokenHash,
          expiresAt: input.expiresAt,
        });
        if (delivery !== undefined) {
          await tx.insert(mailOutbox).values(delivery);
        }
        return true;
      });
    },

    async hasRecentEmailVerificationToken(userId: string, since: Date): Promise<boolean> {
      const [row] = await db
        .select({ id: emailVerificationTokens.id })
        .from(emailVerificationTokens)
        .where(
          and(
            eq(emailVerificationTokens.userId, userId),
            gt(emailVerificationTokens.createdAt, since),
          ),
        )
        .limit(1);
      return row !== undefined;
    },

    async consumeEmailVerificationTokenAndCreateSession({
      tokenHash,
      refreshToken,
      now,
    }): Promise<UserEntity | null> {
      return db.transaction(async (tx) => {
        const [consumed] = await tx
          .update(emailVerificationTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(emailVerificationTokens.tokenHash, tokenHash),
              isNull(emailVerificationTokens.usedAt),
              gt(emailVerificationTokens.expiresAt, now),
            ),
          )
          .returning({ userId: emailVerificationTokens.userId });

        if (consumed === undefined) {
          return null;
        }

        const [updatedUser] = await tx
          .update(users)
          .set({
            // Raw SQL parameters bypass Drizzle's timestamp column encoder.
            emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now.toISOString()}::timestamptz)`,
            // Invalidate any pre-verification access tokens before minting the verified session.
            tokenVersion: sql`${users.tokenVersion} + 1`,
            updatedAt: now,
          })
          .where(
            and(eq(users.id, consumed.userId), eq(users.isActive, true), isNull(users.deletedAt)),
          )
          .returning(userPublicCols);

        if (updatedUser === undefined) {
          throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
        }

        // Revoke any pre-verification refresh tokens so they cannot activate after verification.
        await tx
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, consumed.userId), isNull(refreshTokens.revokedAt)));

        await tx
          .update(emailVerificationTokens)
          .set({ usedAt: now })
          .where(
            and(
              eq(emailVerificationTokens.userId, consumed.userId),
              isNull(emailVerificationTokens.usedAt),
            ),
          );

        await tx.insert(refreshTokens).values({
          id: refreshToken.id,
          userId: updatedUser.id,
          familyId: refreshToken.familyId,
          tokenHash: refreshToken.tokenHash,
          expiresAt: refreshToken.expiresAt,
        });

        return toUserEntity(updatedUser);
      });
    },

    async createWhatsAppOtpTokenIfNotCoolingDown(
      input: NewWhatsAppOtpTokenInput,
      cooldownSince: Date | null,
      now: Date,
    ): Promise<boolean> {
      return db.transaction(async (tx) => {
        // Serialize per-phone OTP issuance so concurrent requests cannot race cooldown or active rows.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.phone}))`);

        if (cooldownSince !== null) {
          const [recent] = await tx
            .select({ id: whatsappOtpTokens.id })
            .from(whatsappOtpTokens)
            .where(
              and(
                eq(whatsappOtpTokens.phone, input.phone),
                gt(whatsappOtpTokens.createdAt, cooldownSince),
              ),
            )
            .limit(1);
          if (recent !== undefined) {
            return false;
          }
        }

        // Rolling 24-hour per-phone cap prevents WhatsApp OTP toll fraud across rotating IPs.
        const dailyWindowStart = new Date(now.getTime() - 24 * 60 * 60 * 1_000);
        const dailyRows = await tx
          .select({ id: whatsappOtpTokens.id })
          .from(whatsappOtpTokens)
          .where(
            and(
              eq(whatsappOtpTokens.phone, input.phone),
              gt(whatsappOtpTokens.createdAt, dailyWindowStart),
            ),
          )
          .limit(10);
        if (dailyRows.length >= 10) {
          return false;
        }

        await tx
          .update(whatsappOtpTokens)
          .set({ usedAt: now })
          .where(and(eq(whatsappOtpTokens.phone, input.phone), isNull(whatsappOtpTokens.usedAt)));

        await tx.insert(whatsappOtpTokens).values({
          id: input.id,
          phone: input.phone,
          codeHash: input.codeHash,
          attempts: 0,
          expiresAt: input.expiresAt,
        });
        return true;
      });
    },

    async deleteWhatsAppOtpToken(id: string): Promise<void> {
      await db.delete(whatsappOtpTokens).where(eq(whatsappOtpTokens.id, id));
    },

    async verifyAndConsumeWhatsAppOtp({
      phone,
      otp,
      maxAttempts,
      now,
      newUserId,
      defaultDisplayName,
      refreshToken,
    }): Promise<VerifyWhatsAppOtpResult> {
      return db.transaction(async (tx) => {
        const [activeOtp] = await tx
          .select({
            id: whatsappOtpTokens.id,
            codeHash: whatsappOtpTokens.codeHash,
            attempts: whatsappOtpTokens.attempts,
          })
          .from(whatsappOtpTokens)
          .where(
            and(
              eq(whatsappOtpTokens.phone, phone),
              isNull(whatsappOtpTokens.usedAt),
              gt(whatsappOtpTokens.expiresAt, now),
            ),
          )
          .orderBy(desc(whatsappOtpTokens.createdAt), desc(whatsappOtpTokens.id))
          .limit(1)
          .for('update');

        if (activeOtp === undefined) {
          return { status: 'invalid' };
        }

        if (activeOtp.attempts >= maxAttempts) {
          await tx
            .update(whatsappOtpTokens)
            .set({ usedAt: now })
            .where(eq(whatsappOtpTokens.id, activeOtp.id));
          return { status: 'max_attempts' };
        }

        const candidateHash = hashWhatsAppOtp(activeOtp.id, phone, otp);
        if (!verifyHashTimingSafe(activeOtp.codeHash, candidateHash)) {
          const nextAttempts = activeOtp.attempts + 1;
          const exhausted = nextAttempts >= maxAttempts;
          await tx
            .update(whatsappOtpTokens)
            .set({
              attempts: nextAttempts,
              ...(exhausted ? { usedAt: now } : {}),
            })
            .where(eq(whatsappOtpTokens.id, activeOtp.id));
          return { status: exhausted ? 'max_attempts' : 'invalid' };
        }

        await tx
          .update(whatsappOtpTokens)
          .set({ usedAt: now })
          .where(and(eq(whatsappOtpTokens.phone, phone), isNull(whatsappOtpTokens.usedAt)));

        const [existingUser] = await tx
          .select(userPublicCols)
          .from(users)
          .where(and(eq(users.phone, phone), isNotNull(users.phoneVerifiedAt)))
          .limit(1);

        if (existingUser !== undefined) {
          const entity = toUserEntity(existingUser);
          if (!isRecordActive(entity)) {
            throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
          }
          await tx.insert(refreshTokens).values({
            id: refreshToken.id,
            userId: entity.id,
            familyId: refreshToken.familyId,
            tokenHash: refreshToken.tokenHash,
            expiresAt: refreshToken.expiresAt,
          });
          return { status: 'ok', user: entity, isNewUser: false };
        }

        const [createdUser] = await tx
          .insert(users)
          .values({
            id: newUserId,
            email: null,
            passwordHash: null,
            googleSub: null,
            phone,
            address: null,
            displayName: defaultDisplayName,
            role: 'user',
            emailVerifiedAt: null,
            phoneVerifiedAt: now,
          })
          .returning(userPublicCols);

        if (createdUser === undefined) {
          throw new Error('Failed to create WhatsApp user');
        }

        await tx.insert(refreshTokens).values({
          id: refreshToken.id,
          userId: createdUser.id,
          familyId: refreshToken.familyId,
          tokenHash: refreshToken.tokenHash,
          expiresAt: refreshToken.expiresAt,
        });

        return { status: 'ok', user: toUserEntity(createdUser), isNewUser: true };
      });
    },

    async pruneExpiredAuthRecords(
      cutoff: Date,
      batchLimit = 500,
    ): Promise<{
      readonly refreshTokensDeleted: number;
      readonly passwordResetTokensDeleted: number;
      readonly emailVerificationTokensDeleted: number;
      readonly whatsappOtpTokensDeleted: number;
    }> {
      const doomedRefresh = await db
        .select({ id: refreshTokens.id })
        .from(refreshTokens)
        .where(
          or(
            lt(refreshTokens.expiresAt, cutoff),
            and(isNotNull(refreshTokens.revokedAt), lt(refreshTokens.revokedAt, cutoff)),
          ),
        )
        .limit(batchLimit);

      const refreshTokensDeleted =
        doomedRefresh.length === 0
          ? 0
          : (
              await db
                .delete(refreshTokens)
                .where(
                  inArray(
                    refreshTokens.id,
                    doomedRefresh.map((r) => r.id),
                  ),
                )
                .returning({ id: refreshTokens.id })
            ).length;

      const doomedReset = await db
        .select({ id: passwordResetTokens.id })
        .from(passwordResetTokens)
        .where(
          or(
            lt(passwordResetTokens.expiresAt, cutoff),
            and(isNotNull(passwordResetTokens.usedAt), lt(passwordResetTokens.usedAt, cutoff)),
          ),
        )
        .limit(batchLimit);

      const passwordResetTokensDeleted =
        doomedReset.length === 0
          ? 0
          : (
              await db
                .delete(passwordResetTokens)
                .where(
                  inArray(
                    passwordResetTokens.id,
                    doomedReset.map((r) => r.id),
                  ),
                )
                .returning({ id: passwordResetTokens.id })
            ).length;

      const doomedVerification = await db
        .select({ id: emailVerificationTokens.id })
        .from(emailVerificationTokens)
        .where(
          or(
            lt(emailVerificationTokens.expiresAt, cutoff),
            and(
              isNotNull(emailVerificationTokens.usedAt),
              lt(emailVerificationTokens.usedAt, cutoff),
            ),
          ),
        )
        .limit(batchLimit);

      const emailVerificationTokensDeleted =
        doomedVerification.length === 0
          ? 0
          : (
              await db
                .delete(emailVerificationTokens)
                .where(
                  inArray(
                    emailVerificationTokens.id,
                    doomedVerification.map((r) => r.id),
                  ),
                )
                .returning({ id: emailVerificationTokens.id })
            ).length;

      const doomedWhatsappOtp = await db
        .select({ id: whatsappOtpTokens.id })
        .from(whatsappOtpTokens)
        .where(
          or(
            lt(whatsappOtpTokens.expiresAt, cutoff),
            and(isNotNull(whatsappOtpTokens.usedAt), lt(whatsappOtpTokens.usedAt, cutoff)),
          ),
        )
        .limit(batchLimit);

      const whatsappOtpTokensDeleted =
        doomedWhatsappOtp.length === 0
          ? 0
          : (
              await db
                .delete(whatsappOtpTokens)
                .where(
                  inArray(
                    whatsappOtpTokens.id,
                    doomedWhatsappOtp.map((r) => r.id),
                  ),
                )
                .returning({ id: whatsappOtpTokens.id })
            ).length;

      return {
        refreshTokensDeleted,
        passwordResetTokensDeleted,
        emailVerificationTokensDeleted,
        whatsappOtpTokensDeleted,
      };
    },
  };
}
