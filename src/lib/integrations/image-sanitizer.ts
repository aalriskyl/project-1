import sharp from 'sharp';
import { ConflictError } from '@/lib/shared/errors.ts';

const MAX_OUTPUT_DIMENSION = 2_400;
const WEBP_QUALITY = 82;
/** Covers 50 MP phone cameras while rejecting decompression bombs before decoding. */
const MAX_INPUT_PIXELS = 50_000_000;
const PROCESSING_TIMEOUT_SEC = 10;
/** Decoded pixels live outside the JS heap, so bound how many images decode at once. */
const MAX_CONCURRENT_IMAGES = 2;

sharp.cache(false);

let active = 0;
const waiting: (() => void)[] = [];

async function withImageSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_IMAGES) {
    // The finishing task hands its slot over directly, so `active` stays unchanged.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    active += 1;
  }
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next !== undefined) next();
    else active -= 1;
  }
}

/**
 * Fully decodes an untrusted image and re-encodes it as WebP. The output has no EXIF, GPS, XMP or
 * trailing payloads; the EXIF orientation is applied to the pixels first so photos stay upright.
 */
export async function sanitizeImage(input: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return withImageSlot(async () => {
    try {
      const output = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
        .timeout({ seconds: PROCESSING_TIMEOUT_SEC })
        .rotate()
        .resize({
          width: MAX_OUTPUT_DIMENSION,
          height: MAX_OUTPUT_DIMENSION,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer();
      return new Uint8Array(output);
    } catch (err) {
      throw new ConflictError(
        'The uploaded file could not be processed as an image',
        'MEDIA_UPLOAD_MISMATCH',
        { cause: err },
      );
    }
  });
}
