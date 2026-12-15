import { and, asc, desc, eq, isNull, or, type SQL, sql } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { emailVerificationTokens } from '@/db/schema/email-verification-tokens.ts';
import { passwordResetTokens } from '@/db/schema/password-reset-tokens.ts';
import { refreshTokens } from '@/db/schema/refresh-tokens.ts';
import { users } from '@/db/schema/users.ts';
import {
  buildDateRangeConditions,
  buildDescCursorCondition,
  buildStatusFilterConditions,
  extractPostgresError,
  isUniqueViolation,
} from '@/lib/shared/db-helpers.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { buildFuzzySearchCondition } from '@/lib/api/search.ts';
import type {
  AdminCreateUserRecord,
  UpdateUserProfilePatch,
  UserEntity,
  UserWithCredentials,
  UsersListFilter,
  UsersRepository,
} from '@/types/users.types.ts';
import type { UserRole } from '@/types/app.ts';

function normalizeRole(rawRole: string): UserRole {
  return rawRole === 'admin' ? 'admin' : 'user';
}

function toUserEntity(row: {
  id: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  displayName: string;
  role: string;
  tokenVersion: number;
  isActive: boolean;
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
    tokenVersion: row.tokenVersion,
    isActive: row.isActive,
    emailVerifiedAt: row.emailVerifiedAt,
    phoneVerifiedAt: row.phoneVerifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

export function createUsersRepository(db: Database): UsersRepository {
  const userSearchTarget = sql`(${users.displayName} || ' ' || coalesce(${users.email}, '') || ' ' || coalesce(${users.phone}, '') || ' ' || coalesce(${users.address}, ''))`;

  const publicColumns = {
    id: users.id,
    email: users.email,
    phone: users.phone,
    address: users.address,
    displayName: users.displayName,
    role: users.role,
    tokenVersion: users.tokenVersion,
    isActive: users.isActive,
    emailVerifiedAt: users.emailVerifiedAt,
    phoneVerifiedAt: users.phoneVerifiedAt,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt,
    deletedAt: users.deletedAt,
  };

  function buildFilterConditions(filter: UsersListFilter): SQL[] {
    const conditions: SQL[] = [
      ...buildStatusFilterConditions(users, filter.status),
      ...buildDateRangeConditions(users.createdAt, filter),
    ];
    if (filter.role !== undefined) {
      conditions.push(eq(users.role, filter.role));
    }
    if (filter.query !== undefined) {
      conditions.push(
        buildFuzzySearchCondition({ targetSql: userSearchTarget, query: filter.query }),
      );
    }
    return conditions;
  }

  return {
    async findById(id: string): Promise<UserEntity | null> {
      const [row] = await db.select(publicColumns).from(users).where(eq(users.id, id)).limit(1);
      return row !== undefined ? toUserEntity(row) : null;
    },

    async findByEmailWithCredentials(email: string): Promise<UserWithCredentials | null> {
      const normalizedEmail = email.trim().toLowerCase();
      const [row] = await db
        .select({
          ...publicColumns,
          passwordHash: users.passwordHash,
          googleSub: users.googleSub,
        })
        .from(users)
        .where(eq(users.email, normalizedEmail))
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

    async createUser(input: AdminCreateUserRecord): Promise<UserEntity> {
      try {
        const [created] = await db
          .insert(users)
          .values({
            id: input.id,
            email: input.email.trim().toLowerCase(),
            passwordHash: input.passwordHash,
            displayName: input.displayName,
            phone: input.phone,
            address: input.address,
            role: input.role,
            isActive: input.isActive,
            emailVerifiedAt: new Date(),
            deletedAt: input.deletedAt,
            createdBy: input.createdBy ?? null,
            updatedBy: input.updatedBy ?? input.createdBy ?? null,
          })
          .returning(publicColumns);

        if (created === undefined) {
          throw new Error('Failed to insert user');
        }
        return toUserEntity(created);
      } catch (err) {
        if (isUniqueViolation(err)) {
          const constraint = extractPostgresError(err)?.constraint_name ?? '';
          if (constraint.includes('phone')) {
            throw new ConflictError(
              'An account with this verified phone number already exists',
              'PHONE_ALREADY_EXISTS',
            );
          }
          throw new ConflictError(
            'An account with this email already exists',
            'EMAIL_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async updateProfile(id: string, patch: UpdateUserProfilePatch): Promise<UserEntity | null> {
      try {
        const whereConditions: SQL[] = [
          eq(users.id, id),
          eq(users.isActive, true),
          isNull(users.deletedAt),
        ];
        if (patch.phone !== undefined) {
          const phoneGuard =
            patch.phone === null
              ? isNull(users.phoneVerifiedAt)
              : or(isNull(users.phoneVerifiedAt), eq(users.phone, patch.phone));
          if (phoneGuard !== undefined) {
            whereConditions.push(phoneGuard);
          }
        }
        const [updated] = await db
          .update(users)
          .set({
            ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
            ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
            ...(patch.address !== undefined ? { address: patch.address } : {}),
            updatedAt: new Date(),
          })
          .where(and(...whereConditions))
          .returning(publicColumns);

        if (updated === undefined && patch.phone !== undefined) {
          const [existing] = await db
            .select({
              id: users.id,
              isActive: users.isActive,
              deletedAt: users.deletedAt,
              phoneVerifiedAt: users.phoneVerifiedAt,
              phone: users.phone,
            })
            .from(users)
            .where(eq(users.id, id))
            .limit(1);
          if (
            existing !== undefined &&
            existing.isActive &&
            existing.deletedAt === null &&
            existing.phoneVerifiedAt !== null &&
            existing.phone !== patch.phone
          ) {
            throw new ConflictError(
              'A verified WhatsApp phone number cannot be changed via profile update',
              'PHONE_VERIFICATION_REQUIRED',
            );
          }
        }

        return updated !== undefined ? toUserEntity(updated) : null;
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictError(
            'An account with this verified phone number already exists',
            'PHONE_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async adminUpdateById(id, patch, now): Promise<UserEntity | null> {
      try {
        return await db.transaction(async (tx) => {
          if (patch.isActive === false || patch.role === 'user') {
            const activeAdmins = await tx
              .select({ id: users.id })
              .from(users)
              .where(
                and(eq(users.role, 'admin'), eq(users.isActive, true), isNull(users.deletedAt)),
              )
              .orderBy(asc(users.id))
              .for('update');
            if (activeAdmins.length <= 1 && activeAdmins.some((admin) => admin.id === id)) {
              throw new ConflictError(
                'Cannot deactivate or demote the last active admin',
                'LAST_ADMIN_REQUIRED',
              );
            }
          }

          const [current] = await tx
            .select({
              id: users.id,
              email: users.email,
              phone: users.phone,
              phoneVerifiedAt: users.phoneVerifiedAt,
              role: users.role,
              isActive: users.isActive,
              passwordHash: users.passwordHash,
              googleSub: users.googleSub,
            })
            .from(users)
            .where(eq(users.id, id))
            .for('update');

          if (current === undefined) {
            return null;
          }

          const normalizedEmail =
            patch.email !== undefined ? patch.email.trim().toLowerCase() : undefined;
          const emailChanged = normalizedEmail !== undefined && normalizedEmail !== current.email;
          const phoneChanged = patch.phone !== undefined && patch.phone !== current.phone;
          const clearingVerifiedPhone = phoneChanged && current.phoneVerifiedAt !== null;

          const hasCredentialAfterUpdate =
            current.passwordHash !== null ||
            (current.googleSub !== null && !emailChanged) ||
            (current.phoneVerifiedAt !== null && !clearingVerifiedPhone);

          if (!hasCredentialAfterUpdate) {
            if (emailChanged) {
              throw new ConflictError(
                'Cannot change email on an account without another retained login method',
                'PASSWORD_NOT_SET',
              );
            }
            throw new ConflictError(
              'Cannot change phone on a WhatsApp-only account without another login method',
              'PHONE_VERIFICATION_REQUIRED',
            );
          }

          const roleChanged = patch.role !== undefined && patch.role !== current.role;
          const deactivating = patch.isActive === false && current.isActive;
          const shouldRevoke = deactivating || roleChanged || emailChanged || clearingVerifiedPhone;

          const [updated] = await tx
            .update(users)
            .set({
              ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
              ...(emailChanged
                ? { email: normalizedEmail, googleSub: null, emailVerifiedAt: now }
                : {}),
              ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
              ...(clearingVerifiedPhone ? { phoneVerifiedAt: null } : {}),
              ...(patch.address !== undefined ? { address: patch.address } : {}),
              ...(patch.role !== undefined ? { role: patch.role } : {}),
              ...(patch.isActive !== undefined ? { isActive: patch.isActive } : {}),
              ...(patch.deletedAt !== undefined ? { deletedAt: patch.deletedAt } : {}),
              ...(patch.updatedBy !== undefined ? { updatedBy: patch.updatedBy } : {}),
              ...(shouldRevoke ? { tokenVersion: sql`${users.tokenVersion} + 1` } : {}),
              updatedAt: now,
            })
            .where(eq(users.id, id))
            .returning(publicColumns);

          if (updated === undefined) {
            return null;
          }

          if (shouldRevoke) {
            await tx
              .update(refreshTokens)
              .set({ revokedAt: now })
              .where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
            await tx
              .update(passwordResetTokens)
              .set({ usedAt: now })
              .where(and(eq(passwordResetTokens.userId, id), isNull(passwordResetTokens.usedAt)));
            await tx
              .update(emailVerificationTokens)
              .set({ usedAt: now })
              .where(
                and(eq(emailVerificationTokens.userId, id), isNull(emailVerificationTokens.usedAt)),
              );
          }

          return toUserEntity(updated);
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          const constraint = extractPostgresError(err)?.constraint_name ?? '';
          if (constraint.includes('phone')) {
            throw new ConflictError(
              'An account with this verified phone number already exists',
              'PHONE_ALREADY_EXISTS',
            );
          }
          throw new ConflictError(
            'An account with this email already exists',
            'EMAIL_ALREADY_EXISTS',
          );
        }
        throw err;
      }
    },

    async listCursor({
      limit,
      cursor,
      query,
      role,
      status,
      createdFrom,
      createdTo,
    }): Promise<readonly UserEntity[]> {
      const conditions = buildFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const cursorCond = buildDescCursorCondition(users.createdAt, users.id, cursor);
      if (cursorCond !== undefined) {
        conditions.push(cursorCond);
      }

      const rows = await db
        .select(publicColumns)
        .from(users)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(users.createdAt), desc(users.id))
        .limit(limit);

      return rows.map(toUserEntity);
    },

    async listOffset({ limit, offset, query, role, status, createdFrom, createdTo }) {
      const conditions = buildFilterConditions({
        ...(query !== undefined ? { query } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(createdFrom !== undefined ? { createdFrom } : {}),
        ...(createdTo !== undefined ? { createdTo } : {}),
      });
      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [rows, countRows] = await Promise.all([
        db
          .select(publicColumns)
          .from(users)
          .where(whereClause)
          .orderBy(desc(users.createdAt), desc(users.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(users)
          .where(whereClause),
      ]);

      return {
        items: rows.map(toUserEntity),
        total: countRows[0]?.total ?? 0,
      };
    },
  };
}
