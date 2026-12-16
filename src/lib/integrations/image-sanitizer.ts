import sharp from 'sharp';
import { ConflictError, ServiceUnavailableError } from '@/lib/shared/errors.ts';

const MAX_OUTPUT_DIMENSION = 2_400;
const WEBP_QUALITY = 82;
/** Covers 50 MP phone cameras while rejecting decompression bombs before decoding. */
const MAX_INPUT_PIXELS = 50_000_000;
const PROCESSING_TIMEOUT_SEC = 10;
/** Decoded pixels live outside the JS heap, so bound how many images decode at once. */
const MAX_CONCURRENT_IMAGES = 2;
const MAX_WAITING_IMAGES = 16;
const IMAGE_SLOT_WAIT_TIMEOUT_MS = 5_000;

sharp.cache(false);

interface ImageSlotWaiter {
  readonly grant: () => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let active = 0;
let idleResolvers: (() => void)[] = [];
const waiting: ImageSlotWaiter[] = [];

function notifyIfIdle(): void {
  if (active === 0 && idleResolvers.length > 0) {
    const resolvers = idleResolvers;
    idleResolvers = [];
    for (const resolve of resolvers) resolve();
  }
}

async function withImageSlot<T>(run: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT_IMAGES) {
    if (waiting.length >= MAX_WAITING_IMAGES) {
      throw new ServiceUnavailableError(
        'Image processing queue is busy; please try again shortly',
        'SERVICE_UNAVAILABLE',
      );
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: ImageSlotWaiter = {
        grant: () => {
          clearTimeout(waiter.timer);
          resolve();
        },
        reject,
        timer: setTimeout(() => {
          const idx = waiting.indexOf(waiter);
          if (idx !== -1) waiting.splice(idx, 1);
          reject(
            new ServiceUnavailableError(
              'Image processing timed out waiting for a worker slot; please try again',
              'SERVICE_UNAVAILABLE',
            ),
          );
        }, IMAGE_SLOT_WAIT_TIMEOUT_MS),
      };
      waiter.timer.unref?.();
      waiting.push(waiter);
    });
  } else {
    active += 1;
  }
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next !== undefined) next.grant();
    else {
      active -= 1;
      notifyIfIdle();
    }
  }
}

/**
 * Rejects queued image-processing waiters and waits up to `timeoutMs` for in-flight
 * `sharp` decodes to finish before graceful shutdown exits.
 */
export async function drainImageSanitizer(timeoutMs: number = 5_000): Promise<void> {
  while (waiting.length > 0) {
    const waiter = waiting.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.reject(new ServiceUnavailableError('Server is shutting down', 'SERVICE_UNAVAILABLE'));
    }
  }
  if (active === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        idleResolvers.push(resolve);
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function decodeAndReencodeWebp(input: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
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
}

/**
 * Acquires the bounded image-processing slot before downloading untrusted bytes so concurrent
 * requests cannot accumulate raw multi-megabyte buffers while queued.
 */
export async function runWithImageBudget<T>(
  run: (sanitize: (input: Uint8Array) => Promise<Uint8Array<ArrayBuffer>>) => Promise<T>,
): Promise<T> {
  return withImageSlot(() => run(decodeAndReencodeWebp));
}

/**
 * Fully decodes an untrusted image and re-encodes it as WebP. The output has no EXIF, GPS, XMP or
 * trailing payloads; the EXIF orientation is applied to the pixels first so photos stay upright.
 */
export async function sanitizeImage(input: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return withImageSlot(() => decodeAndReencodeWebp(input));
}
