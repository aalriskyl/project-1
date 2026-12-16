import { describe, expect, test } from 'bun:test';
import sharp from 'sharp';
import { sanitizeImage } from '@/lib/integrations/image-sanitizer.ts';

function solid(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: 'red' } });
}

describe('sanitizeImage', () => {
  test('removes GPS metadata and applies the EXIF orientation', async () => {
    const photo = await solid(40, 20)
      .withExif({ IFD0: { Make: 'PhoneCo' }, IFD3: { GPSLatitude: '6/1 12/1 0/1' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();

    const meta = await sharp(await sanitizeImage(photo)).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    // Orientation 6 is a 90 degree rotation, so the stored pixels swap sides.
    expect([meta.width, meta.height]).toEqual([20, 40]);
  });

  test('accepts every allowed format and shrinks oversized images', async () => {
    for (const encoded of [
      await solid(30, 30).png().toBuffer(),
      await solid(30, 30).webp().toBuffer(),
      await solid(30, 30).avif().toBuffer(),
    ]) {
      expect((await sharp(await sanitizeImage(encoded)).metadata()).format).toBe('webp');
    }
    const large = await sharp(
      await sanitizeImage(await solid(3000, 1500).jpeg().toBuffer()),
    ).metadata();
    expect([large.width, large.height]).toEqual([2400, 1200]);
  });

  test('rejects decompression bombs and undecodable files without leaking slots', async () => {
    const bomb = await solid(8000, 8000).png().toBuffer();
    const fake = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
    const results = await Promise.allSettled(
      [bomb, fake, bomb, fake, bomb].map((bytes) => sanitizeImage(bytes)),
    );
    for (const result of results) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { code: 'MEDIA_UPLOAD_MISMATCH' },
      });
    }
    expect((await sanitizeImage(await solid(5, 5).png().toBuffer())).length).toBeGreaterThan(0);
  });
});
