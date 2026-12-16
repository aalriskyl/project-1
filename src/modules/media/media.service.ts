import { generateId } from '@/lib/auth/id.ts';
import { env } from '@/config/env.ts';
import { runWithImageBudget } from '@/lib/integrations/image-sanitizer.ts';
import { logger } from '@/lib/logging/logger.ts';
import {
  ConflictError,
  NotFoundError,
  RateLimitError,
  ServiceUnavailableError,
  ValidationError,
} from '@/lib/shared/errors.ts';
import {
  REVIEW_OBJECT_PREFIX,
  type SignedUploadResult,
  type StorageProvider,
  storageProvider,
} from '@/lib/integrations/storage.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { MediaUploadRow } from '@/db/schema/media-uploads.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { MediaRepository } from '@/types/media.types.ts';
import type {
  CleanupOrphansBody,
  CleanupOrphansResult,
  RequestReviewImageUploadUrlBody,
  RequestUploadUrlBody,
} from '@/modules/media/media.schema.ts';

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
  /** Cleanup for the background worker, which has no acting user. Never expose it over HTTP. */
  sweepOrphans(input: CleanupOrphansBody): Promise<CleanupOrphansResult>;
}

const REVIEW_UPLOAD_DAILY_CAP = 30;
const REVIEW_UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1_000;

export function createMediaService(
  mediaRepo: MediaRepository,
  provider: StorageProvider = storageProvider,
  options: {
    readonly maxCustomerReviewUploadsPerDay?: number;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): MediaService {
  const maxDailyReviewUploads = options.maxCustomerReviewUploadsPerDay ?? REVIEW_UPLOAD_DAILY_CAP;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;
  async function issueTrackedUpload(
    actor: AuthUser,
    input: RequestUploadUrlBody,
    quarantine = false,
  ): Promise<SignedUploadResult & { uploadId: string }> {
    const signed = await provider.createSignedImageUpload({ ...input, quarantine });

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

  /**
   * Phone photos carry GPS coordinates, and review photos are public. Publish a re-encoded copy
   * and drop the original, whoever completes the upload.
   */
  async function publishReviewImage(row: MediaUploadRow): Promise<MediaUploadRow | null> {
    const published = await runWithImageBudget(async (sanitize) => {
      const original = await provider.downloadImage(row.bucket, row.objectPath);
      const cleanBytes = await sanitize(original);
      return provider.publishSanitizedImage(row.objectPath, cleanBytes);
    });

    let verified: MediaUploadRow | null;
    try {
      verified = await mediaRepo.markVerified(row.id, new Date(), published);
    } catch (err) {
      // Compensate if DB update fails after publishing a new public object.
      if (row.bucket !== published.bucket) {
        try {
          await provider.deleteObjects(published.bucket, [row.objectPath]);
        } catch (cleanupErr) {
          logger.error(
            {
              err: cleanupErr,
              uploadId: row.id,
              bucket: published.bucket,
              objectPath: row.objectPath,
            },
            'failed to roll back published review photo after verification error',
          );
        }
      }
      throw err;
    }

    if (verified === null) {
      // Upload was claimed/deleted by sweepOrphans while sanitizing; remove the newly
      // published public object so it cannot leak untracked.
      if (row.bucket !== published.bucket) {
        try {
          await provider.deleteObjects(published.bucket, [row.objectPath]);
        } catch (cleanupErr) {
          logger.error(
            {
              err: cleanupErr,
              uploadId: row.id,
              bucket: published.bucket,
              objectPath: row.objectPath,
            },
            'failed to delete published review photo after concurrent orphan sweep',
          );
        }
      }
      return null;
    }

    if (row.bucket !== published.bucket) {
      let deleted = false;
      let lastDeleteErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await provider.deleteObjects(row.bucket, [row.objectPath]);
          deleted = true;
          break;
        } catch (err) {
          lastDeleteErr = err;
        }
      }
      if (!deleted) {
        // Photo is published and original stays in the private bucket, so do not fail the request,
        // but log at error level with exact bucket/path so operators can purge the quarantined file.
        logger.error(
          { err: lastDeleteErr, uploadId: row.id, bucket: row.bucket, objectPath: row.objectPath },
          'failed to delete quarantined original review photo after retries',
        );
      }
    }
    return verified;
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
    const verified = row.objectPath.startsWith(REVIEW_OBJECT_PREFIX)
      ? await publishReviewImage(row)
      : await mediaRepo.markVerified(id, new Date());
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
      // Review photos must always enter private quarantine before EXIF stripping, even for admins.
      return issueTrackedUpload(actor, input, input.folder === 'reviews');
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
        objectPathPrefix: REVIEW_OBJECT_PREFIX,
        since,
      });
      if (recentCount >= maxDailyReviewUploads) {
        throw new RateLimitError(
          Math.ceil(REVIEW_UPLOAD_WINDOW_MS / 1_000),
          'Daily review image upload limit exceeded',
        );
      }

      return issueTrackedUpload(
        actor,
        {
          folder: 'reviews',
          contentType: input.contentType,
          contentLengthBytes: input.contentLengthBytes,
        },
        true,
      );
    },

    async completeCustomerReviewUpload(actor, id) {
      return verifyTrackedUpload(id, {
        userId: actor.id,
        requiredPathPrefix: REVIEW_OBJECT_PREFIX,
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
      const result = await this.sweepOrphans(input);
      await auditRecorder.record({
        actor,
        action: 'bulk_delete',
        resource: 'media',
        metadata: {
          olderThanHours: input.olderThanHours,
          limit: input.limit,
          scannedCount: result.scannedCount,
          deletedCount: result.deletedCount,
        },
      });
      return result;
    },

    async sweepOrphans(input: CleanupOrphansBody): Promise<CleanupOrphansResult> {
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
          // A completion that failed midway may have published a copy without recording it.
          const unrecordedCopies = items.filter(
            (o) => o.verifiedAt === null && o.objectPath.startsWith(REVIEW_OBJECT_PREFIX),
          );
          if (bucket !== env.SUPABASE_STORAGE_BUCKET && unrecordedCopies.length > 0) {
            await provider.deleteObjects(
              env.SUPABASE_STORAGE_BUCKET,
              unrecordedCopies.map((o) => o.objectPath),
            );
          }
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
