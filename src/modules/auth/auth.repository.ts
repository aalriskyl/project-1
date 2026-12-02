import { and, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { emailVerificationTokens } from '@/db/schema/email-verification-tokens.ts';
import { mailOutbox, type NewMailDelivery } from '@/db/schema/mail-outbox.ts';
import { passwordResetTokens } from '@/db/schema/password-reset-tokens.ts';
import { refreshTokens } from '@/db/schema/refresh-tokens.ts';
import { users } from '@/db/schema/users.ts';
import { isUniqueViolation } from '@/lib/shared/db-helpers.ts';
import { ConflictError, ForbiddenError, UnauthorizedError } from '@/lib/shared/errors.ts';
import type {
  AuthRepository,
  NewEmailVerificationTokenInput,
  NewPasswordResetTokenInput,
  NewRefreshTokenInput,
  RefreshTokenWithUser,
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
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
    deletedAt: users.deletedAt,
  };

  function toUserEntity(row: {
    id: string;
    email: string;
    phone: string | null;
    address: string | null;
    displayName: string;
    role: string;
    isActive: boolean;
    tokenVersion: number;
    emailVerifiedAt: Date | null;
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
      refreshToken,
    }): Promise<UserEntity> {
      try {
        return await db.transaction(async (tx) => {
          const now = new Date();
          const [updated] = await tx
            .update(users)
            .set({
              googleSub,
              emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now})`,
              updatedAt: now,
            })
            .where(
              and(
                eq(users.id, userId),
                eq(users.isActive, true),
                isNull(users.deletedAt),
                or(isNull(users.googleSub), eq(users.googleSub, googleSub)),
              ),
            )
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

    async revokeTokenFamily(familyId: string, revokedAt: Date): Promise<void> {
      await db
        .update(refreshTokens)
        .set({ revokedAt })
        .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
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

        const [updatedUser] = await tx
          .update(users)
          .set({
            passwordHash,
            tokenVersion: sql`${users.tokenVersion} + 1`,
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

        return true;
      });
    },

    async updatePasswordAndRevokeSessions({ userId, passwordHash, now }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [updated] = await tx
          .update(users)
          .set({
            passwordHash,
            tokenVersion: sql`${users.tokenVersion} + 1`,
            updatedAt: now,
          })
          .where(and(eq(users.id, userId), eq(users.isActive, true), isNull(users.deletedAt)))
          .returning({ id: users.id });

        if (updated === undefined) {
          return false;
        }

        await tx
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));

        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));

        return true;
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
            emailVerifiedAt: sql`coalesce(${users.emailVerifiedAt}, ${now})`,
            updatedAt: now,
          })
          .where(
            and(eq(users.id, consumed.userId), eq(users.isActive, true), isNull(users.deletedAt)),
          )
          .returning(userPublicCols);

        if (updatedUser === undefined) {
          throw new ForbiddenError('This account has been deactivated', 'ACCOUNT_INACTIVE');
        }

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

    async pruneExpiredAuthRecords(
      cutoff: Date,
      batchLimit = 500,
    ): Promise<{
      readonly refreshTokensDeleted: number;
      readonly passwordResetTokensDeleted: number;
      readonly emailVerificationTokensDeleted: number;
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

      return {
        refreshTokensDeleted,
        passwordResetTokensDeleted,
        emailVerificationTokensDeleted,
      };
    },
  };
}
