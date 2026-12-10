import { generateId } from '@/lib/auth/id.ts';
import { env } from '@/config/env.ts';
import {
  ConflictError,
  NotFoundError,
  RateLimitError,
  ServiceUnavailableError,
  ValidationError,
} from '@/lib/shared/errors.ts';
import {
  type SignedUploadResult,
  type StorageProvider,
  storageProvider,
} from '@/lib/integrations/storage.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { MediaRepository } from '@/types/media.types.ts';
import type {
  CleanupOrphansBody,
  CleanupOrphansResult,
  RequestReviewImageUploadUrlBody,
  RequestUploadUrlBody,
} from '@/modules/media/media.schema.ts';
import type { AuthUser } from '@/types/app.ts';

export interface MediaService {
  createUploadUrl(
    actor: AuthUser,
    input: RequestUploadUrlBody,
  ): Promise<SignedUploadResult & { uploadId: string }>;
  completeUpload(
    actor: AuthUser,
    id: string,
  ): Promise<{ uploadId: string; publicUrl: string; status: 'verified' }>;
  createCustomerReviewUploadUrl(
    actor: AuthUser,
    input: RequestReviewImageUploadUrlBody,
  ): Promise<SignedUploadResult & { uploadId: string }>;
  completeCustomerReviewUpload(
    actor: AuthUser,
    id: string,
  ): Promise<{ uploadId: string; publicUrl: string; status: 'verified' }>;
  cleanupOrphans(actor: AuthUser, input: CleanupOrphansBody): Promise<CleanupOrphansResult>;
}

const REVIEW_UPLOAD_DAILY_CAP = 30;
const REVIEW_UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1_000;

export function createMediaService(
  mediaRepo: MediaRepository,
  provider: StorageProvider = storageProvider,
  options: { readonly maxCustomerReviewUploadsPerDay?: number } = {},
): MediaService {
  const maxDailyReviewUploads = options.maxCustomerReviewUploadsPerDay ?? REVIEW_UPLOAD_DAILY_CAP;
  async function issueTrackedUpload(
    actor: AuthUser,
    input: RequestUploadUrlBody,
  ): Promise<SignedUploadResult & { uploadId: string }> {
    const signed = await provider.createSignedImageUpload(input);

    const uploadId = generateId();
    await mediaRepo.recordUpload({
      id: uploadId,
      bucket: signed.bucket,
      objectPath: signed.objectPath,
      publicUrl: signed.publicUrl,
      contentType: input.contentType,
      expectedBytes: input.contentLengthBytes,
      uploadedBy: actor.id,
    });

    return { ...signed, uploadId };
  }

  async function verifyTrackedUpload(
    id: string,
    ownership?: { readonly userId: string; readonly requiredPathPrefix: string },
  ): Promise<{ uploadId: string; publicUrl: string; status: 'verified' }> {
    const row = await mediaRepo.findById(id);
    if (
      row === null ||
      row.deletedAt !== null ||
      (ownership !== undefined &&
        (row.uploadedBy !== ownership.userId ||
          !row.objectPath.startsWith(ownership.requiredPathPrefix)))
    ) {
      throw new NotFoundError('Media upload not found', 'MEDIA_NOT_FOUND');
    }
    if (row.deletingAt !== null) {
      throw new ConflictError('Media upload is being deleted', 'MEDIA_DELETING');
    }
    if (row.verifiedAt !== null) {
      return { uploadId: row.id, publicUrl: row.publicUrl, status: 'verified' };
    }
    await provider.verifyImageUpload(
      row.bucket,
      row.objectPath,
      row.contentType,
      row.expectedBytes,
    );
    const verified = await mediaRepo.markVerified(id, new Date());
    if (verified === null) {
      throw new ConflictError('Media upload is being deleted', 'MEDIA_DELETING');
    }
    return { uploadId: verified.id, publicUrl: verified.publicUrl, status: 'verified' };
  }

  return {
    async createUploadUrl(
      actor: AuthUser,
      input: RequestUploadUrlBody,
    ): Promise<SignedUploadResult & { uploadId: string }> {
      assertAdminUser(actor);
      return issueTrackedUpload(actor, input);
    },

    async completeUpload(actor, id) {
      assertAdminUser(actor);
      return verifyTrackedUpload(id);
    },

    async createCustomerReviewUploadUrl(
      actor: AuthUser,
      input: RequestReviewImageUploadUrlBody,
    ): Promise<SignedUploadResult & { uploadId: string }> {
      const since = new Date(Date.now() - REVIEW_UPLOAD_WINDOW_MS);
      const recentCount = await mediaRepo.countUserUploadsSince({
        userId: actor.id,
        objectPathPrefix: 'reviews/',
        since,
      });
      if (recentCount >= maxDailyReviewUploads) {
        throw new RateLimitError(
          Math.ceil(REVIEW_UPLOAD_WINDOW_MS / 1_000),
          'Daily review image upload limit exceeded',
        );
      }

      return issueTrackedUpload(actor, {
        folder: 'reviews',
        contentType: input.contentType,
        contentLengthBytes: input.contentLengthBytes,
      });
    },

    async completeCustomerReviewUpload(actor, id) {
      return verifyTrackedUpload(id, {
        userId: actor.id,
        requiredPathPrefix: 'reviews/',
      });
    },

    async cleanupOrphans(
      actor: AuthUser,
      input: CleanupOrphansBody,
    ): Promise<CleanupOrphansResult> {
      assertAdminUser(actor);
      if (env.NODE_ENV === 'production' && !env.MEDIA_CLEANUP_ENABLED)
        throw new ServiceUnavailableError(
          'Media cleanup is disabled until reference backfill and rollout are complete',
          'MEDIA_CLEANUP_DISABLED',
        );
      if (input.olderThanHours < 3)
        throw new ValidationError('Cleanup grace window must exceed the signed upload lifetime', [
          { field: 'olderThanHours', message: 'Must be at least 3 hours' },
        ]);

      const cutoff = new Date(Date.now() - input.olderThanHours * 3_600 * 1_000);
      const candidates = await mediaRepo.claimOrphans({
        olderThan: cutoff,
        limit: input.limit,
      });

      if (candidates.length === 0) {
        return { scannedCount: 0, deletedCount: 0, deletedPaths: [] };
      }

      const byBucket = new Map<string, (typeof candidates)[number][]>();
      for (const item of candidates) {
        const group = byBucket.get(item.bucket) ?? [];
        group.push(item);
        byBucket.set(item.bucket, group);
      }

      const deletedPaths: string[] = [];
      const deletedIds = new Set<string>();

      for (const [bucket, items] of byBucket.entries()) {
        const orphanPaths = items.map((o) => o.objectPath);
        try {
          await provider.deleteObjects(bucket, orphanPaths);
        } catch (err) {
          const remainingClaims = candidates
            .filter((c) => !deletedIds.has(c.id))
            .map((c) => ({ id: c.id, deletingAt: c.deletingAt }))
            .filter(
              (claim): claim is { id: string; deletingAt: Date } => claim.deletingAt !== null,
            );
          await mediaRepo.releaseOrphanClaims(remainingClaims);
          throw err;
        }

        for (const orphan of items) {
          deletedIds.add(orphan.id);
          deletedPaths.push(orphan.objectPath);
        }
        await mediaRepo.markDeletedByIds(
          items.map((item) => item.id),
          new Date(),
        );
      }

      return {
        scannedCount: candidates.length,
        deletedCount: deletedPaths.length,
        deletedPaths,
      };
    },
  };
}
