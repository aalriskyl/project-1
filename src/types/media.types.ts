import type { MediaUploadRow } from '@/db/schema/media-uploads.ts';

export interface CreateMediaUploadRecord {
  readonly id: string;
  readonly bucket: string;
  readonly objectPath: string;
  readonly publicUrl: string;
  readonly contentType: string;
  readonly expectedBytes: number;
  readonly uploadedBy: string;
}
export interface MediaRepository {
  recordUpload(input: CreateMediaUploadRecord): Promise<MediaUploadRow>;
  findById(id: string): Promise<MediaUploadRow | null>;
  countUserUploadsSince(params: {
    readonly userId: string;
    readonly objectPathPrefix: string;
    readonly since: Date;
  }): Promise<number>;
  /** `published` records the new location of a file that was re-encoded out of quarantine. */
  markVerified(
    id: string,
    verifiedAt: Date,
    published?: Pick<MediaUploadRow, 'bucket' | 'contentType' | 'expectedBytes'>,
  ): Promise<MediaUploadRow | null>;
  /** Verified, undeleted uploads in ID order; pass the last ID back as `afterId` to continue. */
  listVerifiedUploads(params: {
    readonly objectPathPrefix: string;
    readonly afterId?: string;
    readonly limit: number;
  }): Promise<readonly MediaUploadRow[]>;
  claimOrphans(params: {
    readonly olderThan: Date;
    readonly limit: number;
  }): Promise<readonly MediaUploadRow[]>;
  releaseOrphanClaims(
    claims: readonly { readonly id: string; readonly deletingAt: Date }[],
  ): Promise<void>;
  markDeletedByIds(ids: readonly string[], deletedAt: Date): Promise<void>;
}
