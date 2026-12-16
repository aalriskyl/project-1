import { describe, expect, test } from 'bun:test';
import sharp from 'sharp';
import { generateId } from '@/lib/auth/id.ts';
import { sanitizeImage } from '@/lib/integrations/image-sanitizer.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';
import { stripReviewPhotoMetadata } from '../../../../scripts/strip-review-photo-metadata.ts';

const PUBLIC = 'public-assets';

function image() {
  return sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } });
}

async function setup() {
  const store = createInMemoryDatastore();
  const objects = new Map<string, Uint8Array>();
  const writes: string[] = [];
  const gps = { IFD3: { GPSLatitude: '6/1 12/1 0/1' } };
  const add = (objectPath: string, bytes: Uint8Array | null, bucket = PUBLIC) => {
    if (bytes !== null) objects.set(objectPath, bytes);
    return store.seedMediaUpload({
      id: generateId(),
      bucket,
      objectPath,
      publicUrl: `https://example.supabase.co/storage/v1/object/public/${bucket}/${objectPath}`,
      contentType: 'image/jpeg',
      uploadedBy: generateId(),
      createdAt: new Date(),
    });
  };
  const gpsJpeg = await image().withExif(gps).jpeg().toBuffer();
  const rows = {
    jpeg: add('reviews/2026/11/gps.jpg', gpsJpeg),
    webp: add('reviews/2026/11/gps.webp', await image().withExif(gps).webp().toBuffer()),
    clean: add('reviews/2026/11/clean.webp', await sanitizeImage(gpsJpeg)),
    missing: add('reviews/2026/11/missing.jpg', null),
    plain: add('reviews/2026/11/plain.png', await image().png().toBuffer()),
    other: add('reviews/2026/11/other.jpg', gpsJpeg, 'old-bucket'),
    product: add('products/2026/11/gps.jpg', gpsJpeg),
  };
  const run = (apply: boolean) =>
    stripReviewPhotoMetadata({
      mediaRepo: store.mediaRepo,
      publicBucket: PUBLIC,
      apply,
      // Smaller than the photo count so paging is exercised.
      pageSize: 2,
      provider: {
        downloadImage: (_bucket, path) => {
          const bytes = objects.get(path);
          return bytes !== undefined
            ? Promise.resolve(bytes)
            : Promise.reject(new ServiceUnavailableError('missing'));
        },
        publishSanitizedImage: (path, bytes) => {
          writes.push(path);
          objects.set(path, bytes);
          return Promise.resolve({
            bucket: PUBLIC,
            contentType: 'image/webp',
            expectedBytes: bytes.length,
          });
        },
      },
    });
  return { store, objects, writes, rows, run };
}

describe('stripReviewPhotoMetadata', () => {
  test('a dry run reports what would change without writing', async () => {
    const { store, writes, rows, run } = await setup();
    expect(await run(false)).toEqual({
      scanned: 6,
      alreadyClean: 1,
      rewritten: 3,
      withMetadata: 2,
      otherBucket: 1,
      failures: [{ objectPath: rows.missing.objectPath, reason: 'missing' }],
    });
    expect(writes).toEqual([]);
    expect(await store.mediaRepo.findById(rows.jpeg.id)).toEqual(rows.jpeg);
  });

  test('applying cleans review photos in place, past failures, and is safe to repeat', async () => {
    const { store, objects, writes, rows, run } = await setup();
    const report = await run(true);
    expect(report.rewritten).toBe(3);
    expect(report.failures).toHaveLength(1);
    // Product images, other buckets and clean photos are untouched.
    expect(writes).toEqual([rows.jpeg.objectPath, rows.webp.objectPath, rows.plain.objectPath]);
    for (const path of writes) {
      const meta = await sharp(objects.get(path)).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.exif).toBeUndefined();
    }
    expect(await store.mediaRepo.findById(rows.jpeg.id)).toEqual({
      ...rows.jpeg,
      contentType: 'image/webp',
      expectedBytes: objects.get(rows.jpeg.objectPath)?.length ?? 0,
    });

    const second = await run(true);
    expect(second).toMatchObject({ rewritten: 0, alreadyClean: 4 });
    expect(writes).toHaveLength(3);
  });
});
