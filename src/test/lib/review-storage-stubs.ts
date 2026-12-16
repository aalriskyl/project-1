import sharp from 'sharp';
import type { StorageProvider } from '@/lib/integrations/storage.ts';

/** Storage calls used when a review photo is re-encoded and published. */
export const reviewStorageStubs: Pick<StorageProvider, 'downloadImage' | 'publishSanitizedImage'> =
  {
    downloadImage: async () =>
      new Uint8Array(
        await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } })
          .jpeg()
          .toBuffer(),
      ),
    publishSanitizedImage: (_objectPath, bytes) =>
      Promise.resolve({
        bucket: 'public-assets',
        contentType: 'image/webp',
        expectedBytes: bytes.length,
      }),
  };
