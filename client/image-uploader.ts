/**
 * Browser-side image uploader: validates, converts to WebP, then uses the API's
 * signed direct-to-Storage flow. No image bytes pass through the API server.
 *
 * This module is standalone by design — it has no imports from `src/` so a
 * frontend can bundle it without pulling in Bun or server code.
 */

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const WEBP_QUALITY = 0.82;
export const MAX_DIMENSION = 2400;

export const ALLOWED_INPUT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/avif'] as const;

export type AllowedInputType = (typeof ALLOWED_INPUT_TYPES)[number];
export type MediaFolder = 'products' | 'categories' | 'articles' | 'clients' | 'brands';

export type ImageUploadErrorCode =
  | 'UNSUPPORTED_TYPE'
  | 'FILE_TOO_LARGE'
  | 'DECODE_FAILED'
  | 'ENCODE_FAILED'
  | 'WEBP_TOO_LARGE'
  | 'UNSUPPORTED_RUNTIME'
  | 'SIGNED_URL_FAILED'
  | 'UPLOAD_FAILED'
  | 'COMPLETE_FAILED';

export class ImageUploadError extends Error {
  readonly code: ImageUploadErrorCode;

  constructor(message: string, code: ImageUploadErrorCode) {
    super(message);
    this.name = 'ImageUploadError';
    this.code = code;
  }
}

export interface ConversionOptions {
  /** Source file limit, and also the limit applied to the converted WebP. */
  readonly maxBytes?: number;
  /** WebP encoder quality, 0..1. Defaults to 0.82. */
  readonly quality?: number;
  /** Longest edge; larger images are downscaled. Defaults to 2400. */
  readonly maxDimension?: number;
}

export interface ConvertedImage {
  readonly blob: Blob;
  readonly originalBytes: number;
  readonly webpBytes: number;
  readonly width: number;
  readonly height: number;
}

export interface UploadImageOptions {
  readonly apiBaseUrl: string;
  readonly accessToken: string;
  readonly file: File;
  readonly folder: MediaFolder;
  readonly conversion?: ConversionOptions;
  /** Optional cancellation signal forwarded to each network request. */
  readonly signal?: AbortSignal;
  /** Injectable for tests; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
}

export interface UploadedImage {
  readonly uploadId: string;
  readonly objectPath: string;
  readonly publicUrl: string;
  readonly originalBytes: number;
  readonly webpBytes: number;
}

function isAllowedInputType(type: string): type is AllowedInputType {
  return (ALLOWED_INPUT_TYPES as readonly string[]).includes(type);
}

type CanvasTarget =
  | { readonly kind: 'offscreen'; readonly canvas: OffscreenCanvas }
  | { readonly kind: 'html'; readonly canvas: HTMLCanvasElement };

function createCanvas(width: number, height: number): CanvasTarget {
  if (typeof OffscreenCanvas === 'function') {
    return { kind: 'offscreen', canvas: new OffscreenCanvas(width, height) };
  }
  if (typeof document === 'undefined') {
    throw new ImageUploadError(
      'A browser DOM or OffscreenCanvas is required',
      'UNSUPPORTED_RUNTIME',
    );
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return { kind: 'html', canvas };
}

async function encodeWebP(target: CanvasTarget, quality: number): Promise<Blob> {
  if (target.kind === 'offscreen') {
    return target.canvas.convertToBlob({ type: 'image/webp', quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    target.canvas.toBlob(
      (blob) => {
        if (blob !== null) resolve(blob);
        else reject(new ImageUploadError('WebP encoding returned no data', 'ENCODE_FAILED'));
      },
      'image/webp',
      quality,
    );
  });
}

function formatByteLimit(bytes: number): string {
  return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
}

/** Converts a supported source image to WebP, enforcing the size limit on both sides. */
export async function convertToWebP(
  file: File,
  options: ConversionOptions = {},
): Promise<ConvertedImage> {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const quality = options.quality ?? WEBP_QUALITY;
  const maxDimension = options.maxDimension ?? MAX_DIMENSION;

  if (!isAllowedInputType(file.type)) {
    throw new ImageUploadError(`Unsupported image type: ${file.type}`, 'UNSUPPORTED_TYPE');
  }
  if (!Number.isFinite(maxBytes) || maxBytes < 1) {
    throw new ImageUploadError('maxBytes must be a positive number', 'ENCODE_FAILED');
  }
  if (file.size > maxBytes) {
    throw new ImageUploadError(
      `Image exceeds the ${formatByteLimit(maxBytes)} limit`,
      'FILE_TOO_LARGE',
    );
  }
  if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
    throw new ImageUploadError('quality must be between 0 and 1', 'ENCODE_FAILED');
  }
  if (!Number.isFinite(maxDimension) || maxDimension < 1) {
    throw new ImageUploadError('maxDimension must be at least 1', 'ENCODE_FAILED');
  }
  if (typeof createImageBitmap !== 'function') {
    throw new ImageUploadError(
      'createImageBitmap is required in this runtime',
      'UNSUPPORTED_RUNTIME',
    );
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new ImageUploadError('Could not decode the image', 'DECODE_FAILED');
  }

  let target: CanvasTarget | undefined;
  let bitmapClosed = false;
  try {
    const longestEdge = Math.max(bitmap.width, bitmap.height);
    if (!Number.isFinite(longestEdge) || longestEdge < 1) {
      throw new ImageUploadError('Decoded image has invalid dimensions', 'DECODE_FAILED');
    }
    const scale = Math.min(1, maxDimension / longestEdge);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    try {
      target = createCanvas(width, height);
      const context =
        target.kind === 'offscreen'
          ? target.canvas.getContext('2d')
          : target.canvas.getContext('2d');
      if (context === null) {
        throw new ImageUploadError('Could not acquire a 2D canvas context', 'ENCODE_FAILED');
      }
      context.drawImage(bitmap, 0, 0, width, height);
    } catch (error) {
      if (error instanceof ImageUploadError) throw error;
      throw new ImageUploadError('Could not draw image onto canvas', 'ENCODE_FAILED');
    } finally {
      // Release decoded bitmap immediately after drawImage so it does not stay resident during encoding.
      bitmap.close();
      bitmapClosed = true;
    }

    let blob: Blob;
    try {
      blob = await encodeWebP(target, quality);
    } catch (error) {
      if (error instanceof ImageUploadError) throw error;
      throw new ImageUploadError('Could not encode the image as WebP', 'ENCODE_FAILED');
    }
    // Canvas falls back to PNG when WebP encoding is unsupported; uploading that
    // blob as image/webp would fail the server-side signature check after the
    // object was already written to Storage.
    if (blob.type !== 'image/webp') {
      throw new ImageUploadError(`WebP encoding unavailable (got ${blob.type})`, 'ENCODE_FAILED');
    }
    if (blob.size > maxBytes) {
      throw new ImageUploadError(
        `Converted WebP exceeds the ${formatByteLimit(maxBytes)} limit; lower quality or maxDimension`,
        'WEBP_TOO_LARGE',
      );
    }
    return {
      blob,
      originalBytes: file.size,
      webpBytes: blob.size,
      width,
      height,
    };
  } finally {
    if (!bitmapClosed) {
      bitmap.close();
    }
    if (target !== undefined) {
      // Zero canvas dimensions so Safari/WebKit reclaims the GPU/RGBA backing store immediately.
      target.canvas.width = 0;
      target.canvas.height = 0;
    }
  }
}

interface SignedUpload {
  readonly uploadId: string;
  readonly uploadUrl: string;
  readonly publicUrl: string;
  readonly objectPath: string;
  readonly contentType: string;
}

function parseSignedUpload(payload: unknown): SignedUpload {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('success' in payload) ||
    payload.success !== true ||
    !('data' in payload) ||
    typeof payload.data !== 'object' ||
    payload.data === null ||
    !('uploadId' in payload.data) ||
    typeof payload.data.uploadId !== 'string' ||
    !('uploadUrl' in payload.data) ||
    typeof payload.data.uploadUrl !== 'string' ||
    !('publicUrl' in payload.data) ||
    typeof payload.data.publicUrl !== 'string' ||
    !('objectPath' in payload.data) ||
    typeof payload.data.objectPath !== 'string' ||
    !('requiredHeaders' in payload.data) ||
    typeof payload.data.requiredHeaders !== 'object' ||
    payload.data.requiredHeaders === null ||
    !('Content-Type' in payload.data.requiredHeaders) ||
    typeof payload.data.requiredHeaders['Content-Type'] !== 'string'
  ) {
    throw new ImageUploadError('Unexpected upload-url response', 'SIGNED_URL_FAILED');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(payload.data.uploadUrl);
  } catch {
    throw new ImageUploadError('Unexpected uploadUrl returned by API', 'SIGNED_URL_FAILED');
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new ImageUploadError('Unsupported uploadUrl protocol', 'SIGNED_URL_FAILED');
  }
  const contentType = payload.data.requiredHeaders['Content-Type'];
  if (contentType !== 'image/webp') {
    throw new ImageUploadError(
      'Unexpected Content-Type requirement for WebP upload',
      'SIGNED_URL_FAILED',
    );
  }
  return {
    uploadId: payload.data.uploadId,
    uploadUrl: parsedUrl.toString(),
    publicUrl: payload.data.publicUrl,
    objectPath: payload.data.objectPath,
    contentType,
  };
}

function assertCompletedUpload(payload: unknown): void {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('success' in payload) ||
    payload.success !== true ||
    !('data' in payload) ||
    typeof payload.data !== 'object' ||
    payload.data === null ||
    !('status' in payload.data) ||
    payload.data.status !== 'verified'
  ) {
    throw new ImageUploadError(
      'Upload verification did not confirm verified status',
      'COMPLETE_FAILED',
    );
  }
}

async function cancelBodyQuietly(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** Converts, requests a signed URL, uploads directly to Storage, then completes verification. */
export async function uploadImage(options: UploadImageOptions): Promise<UploadedImage> {
  const http = options.fetchImpl ?? fetch;
  const converted = await convertToWebP(options.file, options.conversion);
  const baseUrl = options.apiBaseUrl.replace(/\/+$/, '');
  const authHeaders = { Authorization: `Bearer ${options.accessToken}` };
  const signalInit = options.signal !== undefined ? { signal: options.signal } : {};

  let signedResponse: Response;
  try {
    signedResponse = await http(`${baseUrl}/v1/admin/media/upload-url`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        folder: options.folder,
        contentType: 'image/webp',
        contentLengthBytes: converted.blob.size,
      }),
      ...signalInit,
    });
  } catch {
    throw new ImageUploadError('Network error requesting an upload URL', 'SIGNED_URL_FAILED');
  }
  if (!signedResponse.ok) {
    await cancelBodyQuietly(signedResponse);
    throw new ImageUploadError('Could not obtain an upload URL', 'SIGNED_URL_FAILED');
  }
  let signedPayload: unknown;
  try {
    signedPayload = await signedResponse.json();
  } catch {
    throw new ImageUploadError('Malformed upload-url response', 'SIGNED_URL_FAILED');
  }
  const signed = parseSignedUpload(signedPayload);

  let uploadResponse: Response;
  try {
    uploadResponse = await http(signed.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': signed.contentType },
      body: converted.blob,
      credentials: 'omit',
      redirect: 'error',
      ...signalInit,
    });
  } catch {
    throw new ImageUploadError('Network error during Storage upload', 'UPLOAD_FAILED');
  }
  try {
    if (!uploadResponse.ok) {
      throw new ImageUploadError('Storage rejected the upload', 'UPLOAD_FAILED');
    }
  } finally {
    await cancelBodyQuietly(uploadResponse);
  }

  let completeResponse: Response;
  try {
    completeResponse = await http(
      `${baseUrl}/v1/admin/media/${encodeURIComponent(signed.uploadId)}/complete`,
      { method: 'POST', headers: authHeaders, ...signalInit },
    );
  } catch {
    throw new ImageUploadError('Network error during verification', 'COMPLETE_FAILED');
  }
  if (!completeResponse.ok) {
    await cancelBodyQuietly(completeResponse);
    throw new ImageUploadError('Upload verification failed', 'COMPLETE_FAILED');
  }
  let completePayload: unknown;
  try {
    completePayload = await completeResponse.json();
  } catch {
    throw new ImageUploadError('Malformed verification response', 'COMPLETE_FAILED');
  }
  assertCompletedUpload(completePayload);

  return {
    uploadId: signed.uploadId,
    objectPath: signed.objectPath,
    publicUrl: signed.publicUrl,
    originalBytes: converted.originalBytes,
    webpBytes: converted.webpBytes,
  };
}
