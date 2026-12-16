import sharp from 'sharp';
import { env } from '@/config/env.ts';
import { closeDb, db } from '@/db/client.ts';
import type { MediaUploadRow } from '@/db/schema/media-uploads.ts';
import { sanitizeImage } from '@/lib/integrations/image-sanitizer.ts';
import {
  REVIEW_OBJECT_PREFIX,
  type StorageProvider,
  storageProvider,
} from '@/lib/integrations/storage.ts';
import { createMediaRepository } from '@/modules/media/media.repository.ts';
import type { MediaRepository } from '@/types/media.types.ts';

/**
 * One-off: re-encodes customer review photos published before uploads were sanitized, so their
 * EXIF/GPS metadata is no longer public. Files are replaced at the same path, which keeps every
 * saved URL working. Originals are NOT kept. Previews by default; `--yes` applies the changes.
 */

const CONFIRM_FLAG = '--yes';
const DRY_RUN_FLAG = '--dry-run';
const PAGE_SIZE = 100;

export interface StripMetadataOptions {
  readonly mediaRepo: Pick<MediaRepository, 'listVerifiedUploads' | 'markVerified'>;
  readonly provider: Pick<StorageProvider, 'downloadImage' | 'publishSanitizedImage'>;
  readonly publicBucket: string;
  readonly apply: boolean;
  readonly pageSize?: number;
}

export interface StripMetadataReport {
  scanned: number;
  alreadyClean: number;
  /** Photos that need rewriting; with `apply`, the ones that were rewritten. */
  rewritten: number;
  /** Subset of `rewritten` in which EXIF, XMP or IPTC metadata was found. */
  withMetadata: number;
  /** Rows in a bucket other than the configured public one; this script leaves them alone. */
  otherBucket: number;
  readonly failures: { readonly objectPath: string; readonly reason: string }[];
}

async function inspect(bytes: Uint8Array): Promise<{ clean: boolean; hasMetadata: boolean }> {
  const meta = await sharp(bytes).metadata();
  const hasMetadata = meta.exif !== undefined || meta.xmp !== undefined || meta.iptc !== undefined;
  // The sanitizer only produces WebP. Other formats are always rewritten because they can carry
  // data that is not reported here, such as the video appended to a phone's motion photo.
  return { clean: meta.format === 'webp' && !hasMetadata, hasMetadata };
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
}

export async function stripReviewPhotoMetadata({
  mediaRepo,
  provider,
  publicBucket,
  apply,
  pageSize = PAGE_SIZE,
}: StripMetadataOptions): Promise<StripMetadataReport> {
  const report: StripMetadataReport = {
    scanned: 0,
    alreadyClean: 0,
    rewritten: 0,
    withMetadata: 0,
    otherBucket: 0,
    failures: [],
  };

  async function processPhoto(row: MediaUploadRow): Promise<void> {
    const original = await provider.downloadImage(row.bucket, row.objectPath);
    const { clean, hasMetadata } = await inspect(original);
    if (clean) {
      report.alreadyClean += 1;
      return;
    }
    // Also done in a preview, so photos that cannot be processed show up before anything changes.
    const sanitized = await sanitizeImage(original);
    if (apply) {
      const published = await provider.publishSanitizedImage(row.objectPath, sanitized);
      const updated = await mediaRepo.markVerified(row.id, row.verifiedAt ?? new Date(), published);
      if (updated === null) throw new Error('Upload was deleted while it was being processed');
    }
    report.rewritten += 1;
    if (hasMetadata) report.withMetadata += 1;
  }

  let afterId: string | undefined;
  for (;;) {
    const rows = await mediaRepo.listVerifiedUploads({
      objectPathPrefix: REVIEW_OBJECT_PREFIX,
      ...(afterId !== undefined ? { afterId } : {}),
      limit: pageSize,
    });
    for (const row of rows) {
      report.scanned += 1;
      if (row.bucket !== publicBucket) {
        report.otherBucket += 1;
        continue;
      }
      try {
        await processPhoto(row);
      } catch (err) {
        // One bad photo must not leave the remaining ones exposed.
        report.failures.push({ objectPath: row.objectPath, reason: describeError(err) });
      }
    }
    afterId = rows.at(-1)?.id;
    if (rows.length < pageSize) return report;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const [mode = DRY_RUN_FLAG, ...extra] = args;
  if (extra.length > 0 || (mode !== CONFIRM_FLAG && mode !== DRY_RUN_FLAG)) {
    console.error(
      `Use either ${DRY_RUN_FLAG} (default) or ${CONFIRM_FLAG}. Got: ${args.join(' ')}`,
    );
    process.exitCode = 1;
    return;
  }
  const apply = mode === CONFIRM_FLAG;

  console.log(
    apply ? 'APPLYING: photos are replaced permanently.' : 'Dry run: nothing is changed.',
  );
  console.log(`  database: ${new URL(env.DATABASE_URL).host}`);
  console.log(`  storage:  ${env.SUPABASE_URL ?? '(not configured)'}`);
  console.log(`  bucket:   ${env.SUPABASE_STORAGE_BUCKET}\n`);

  try {
    const report = await stripReviewPhotoMetadata({
      mediaRepo: createMediaRepository(db),
      provider: storageProvider,
      publicBucket: env.SUPABASE_STORAGE_BUCKET,
      apply,
    });
    console.log(`Review photos checked:   ${report.scanned}`);
    console.log(`Already clean:           ${report.alreadyClean}`);
    console.log(
      `${apply ? 'Rewritten:              ' : 'Would be rewritten:     '} ${report.rewritten}`,
    );
    console.log(`  with EXIF/XMP/IPTC:    ${report.withMetadata}`);
    console.log(`In another bucket:       ${report.otherBucket}`);
    console.log(`Failed:                  ${report.failures.length}`);
    for (const { objectPath, reason } of report.failures) {
      console.error(`  ${objectPath}: ${reason}`);
    }
    if (report.failures.length > 0) process.exitCode = 1;
    if (!apply && report.rewritten > 0) {
      console.log(`\nApply with: bun run media:strip-review-metadata ${CONFIRM_FLAG}`);
    }
  } finally {
    await closeDb();
  }
}

if (import.meta.main) {
  await main();
}
