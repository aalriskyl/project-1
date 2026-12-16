import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import sharp from 'sharp';
import { generateId } from '@/lib/auth/id.ts';
import type { StorageProvider } from '@/lib/integrations/storage.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { createMediaService } from '@/modules/media/media.service.ts';
import { createInMemoryDatastore } from '@/test/in-memory-repos.ts';

const CUSTOMER = { id: generateId(), email: 'buyer@tsuzumi.test', role: 'user' as const };
const PUBLIC = 'public-assets';
const PRIVATE = 'review-uploads';

/** Storage double that keeps real bytes per bucket so leaks are observable. */
async function setup() {
  const store = createInMemoryDatastore();
  const photo = new Uint8Array(
    await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } })
      .withExif({ IFD3: { GPSLatitude: '6/1 12/1 0/1' } })
      .jpeg()
      .toBuffer(),
  );
  const objects = new Map<string, Uint8Array>();
  const failing = { publish: false, delete: false };
  const provider: StorageProvider = {
    createSignedImageUpload({ folder, contentType, quarantine }) {
      const objectPath = `${folder}/2026/12/${generateId()}.webp`;
      return Promise.resolve({
        bucket: quarantine === true ? PRIVATE : PUBLIC,
        objectPath,
        uploadUrl: 'https://example.supabase.co/upload',
        publicUrl: `https://example.supabase.co/storage/v1/object/public/${PUBLIC}/${objectPath}`,
        token: 't',
        expiresInSec: 7_200,
        requiredHeaders: { 'Content-Type': contentType },
      });
    },
    verifyImageUpload: () => Promise.resolve(),
    downloadImage: (bucket, path) => {
      const bytes = objects.get(`${bucket}/${path}`);
      return bytes !== undefined
        ? Promise.resolve(bytes)
        : Promise.reject(new ServiceUnavailableError('missing'));
    },
    publishSanitizedImage: (path, bytes) => {
      if (failing.publish) return Promise.reject(new ServiceUnavailableError('down'));
      objects.set(`${PUBLIC}/${path}`, bytes);
      return Promise.resolve({
        bucket: PUBLIC,
        contentType: 'image/webp',
        expectedBytes: bytes.length,
      });
    },
    deleteObjects: (bucket, paths) => {
      if (failing.delete) return Promise.reject(new ServiceUnavailableError('down'));
      for (const path of paths) objects.delete(`${bucket}/${path}`);
      return Promise.resolve();
    },
  };
  const service = createMediaService(store.mediaRepo, provider);
  const upload = async () => {
    const signed = await service.createCustomerReviewUploadUrl(CUSTOMER, {
      contentType: 'image/jpeg',
      contentLengthBytes: photo.length,
    });
    objects.set(`${signed.bucket}/${signed.objectPath}`, photo);
    return signed;
  };
  return { store, service, objects, failing, upload };
}

describe('customer review photos', () => {
  afterEach(() => {
    setSystemTime();
  });

  test('only a metadata-free copy is ever public, at the URL promised up front', async () => {
    const env = await setup();
    const signed = await env.upload();
    expect([...env.objects.keys()]).toEqual([`${PRIVATE}/${signed.objectPath}`]);

    const done = await env.service.completeCustomerReviewUpload(CUSTOMER, signed.uploadId);
    expect(done.publicUrl).toBe(signed.publicUrl);
    expect([...env.objects.keys()]).toEqual([`${PUBLIC}/${signed.objectPath}`]);
    const meta = await sharp(env.objects.get(`${PUBLIC}/${signed.objectPath}`)).metadata();
    expect(meta.exif).toBeUndefined();
    expect(await env.store.mediaRepo.findById(signed.uploadId)).toMatchObject({
      bucket: PUBLIC,
      contentType: 'image/webp',
    });
  });

  test('completion can be retried after a storage failure', async () => {
    const env = await setup();
    const signed = await env.upload();
    env.failing.publish = true;
    const complete = () => env.service.completeCustomerReviewUpload(CUSTOMER, signed.uploadId);
    await expect(complete()).rejects.toThrow(ServiceUnavailableError);
    env.failing.publish = false;
    // A leftover private original must not fail an upload that was already published.
    env.failing.delete = true;
    expect((await complete()).status).toBe('verified');
  });

  test('the background sweep removes abandoned originals without an admin user', async () => {
    const env = await setup();
    const { objectPath } = await env.upload();
    // The public copy comes from a completion that crashed before it was recorded.
    env.objects.set(`${PUBLIC}/${objectPath}`, new Uint8Array(1));

    setSystemTime(Date.now() + 25 * 3_600_000);
    const result = await env.service.sweepOrphans({ olderThanHours: 24, limit: 100 });
    expect(result.deletedCount).toBe(1);
    expect(env.objects.size).toBe(0);
  });
});
