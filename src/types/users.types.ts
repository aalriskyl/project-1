import type { UserRole } from '@/types/app.ts';
import type {
  AdminDateListFilter,
  CursorListParams,
  OffsetListParams,
  OffsetListResult,
  SoftDeletableEntity,
  SoftDeletePatch,
} from '@/types/common.ts';

export interface UserEntity extends SoftDeletableEntity {
  readonly email: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly displayName: string;
  readonly role: UserRole;
  readonly tokenVersion: number;
  readonly emailVerifiedAt: Date | null;
  readonly phoneVerifiedAt: Date | null;
}

export interface UserWithCredentials extends UserEntity {
  readonly passwordHash: string | null;
  readonly googleSub: string | null;
}

export interface UpdateUserProfilePatch {
  readonly displayName?: string;
  readonly phone?: string | null;
  readonly address?: string | null;
}

export interface AdminCreateUserRecord {
  readonly id: string;
  readonly email: string;
  readonly passwordHash: string;
  readonly displayName: string;
  readonly phone: string | null;
  readonly address: string | null;
  readonly role: UserRole;
  readonly isActive: boolean;
  readonly deletedAt: Date | null;
  readonly createdBy?: string | null;
  readonly updatedBy?: string | null;
}

export interface AdminUpdateUserPatch extends UpdateUserProfilePatch, SoftDeletePatch {
  readonly email?: string;
  readonly role?: UserRole;
}

export interface UsersListFilter extends AdminDateListFilter {
  readonly role?: UserRole;
}

export interface UsersRepository {
  findById(id: string): Promise<UserEntity | null>;
  findByEmailWithCredentials(email: string): Promise<UserWithCredentials | null>;
  createUser(input: AdminCreateUserRecord): Promise<UserEntity>;
  updateProfile(id: string, patch: UpdateUserProfilePatch): Promise<UserEntity | null>;
  adminUpdateById(id: string, patch: AdminUpdateUserPatch, now: Date): Promise<UserEntity | null>;
  listCursor(params: UsersListFilter & CursorListParams): Promise<readonly UserEntity[]>;
  listOffset(params: UsersListFilter & OffsetListParams): Promise<OffsetListResult<UserEntity>>;
}
