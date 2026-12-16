import { afterEach, describe, expect, test } from 'bun:test';
import {
  convertToWebP,
  uploadImage,
  uploadImages,
  type UploadImagesProgress,
} from '../../../client/image-uploader.ts';

const g = globalThis as unknown as {
  createImageBitmap?: typeof createImageBitmap;
  OffscreenCanvas?: typeof OffscreenCanvas;
};
const origCreateImageBitmap = g.createImageBitmap;
const origOffscreenCanvas = g.OffscreenCanvas;

afterEach(() => {
  if (origCreateImageBitmap === undefined) Reflect.deleteProperty(g, 'createImageBitmap');
  else g.createImageBitmap = origCreateImageBitmap;
  if (origOffscreenCanvas === undefined) Reflect.deleteProperty(g, 'OffscreenCanvas');
  else g.OffscreenCanvas = origOffscreenCanvas;
});

function installMockCanvasRuntime(options: {
  readonly width?: number;
  readonly height?: number;
  readonly encodedBlob?: Blob;
  readonly state: {
    bitmapClosed: boolean;
    canvasFinalWidth: number;
    canvasFinalHeight: number;
  };
}) {
  g.createImageBitmap = (() =>
    Promise.resolve({
      width: options.width ?? 100,
      height: options.height ?? 50,
      close() {
        options.state.bitmapClosed = true;
      },
    } as unknown as ImageBitmap)) as typeof createImageBitmap;

  class MockOffscreenCanvas {
    private _w: number;
    private _h: number;
    constructor(w: number, h: number) {
      this._w = w;
      this._h = h;
      options.state.canvasFinalWidth = w;
      options.state.canvasFinalHeight = h;
    }
    get width() {
      return this._w;
    }
    set width(v: number) {
      this._w = v;
      options.state.canvasFinalWidth = v;
    }
    get height() {
      return this._h;
    }
    set height(v: number) {
      this._h = v;
      options.state.canvasFinalHeight = v;
    }
    getContext() {
      return {
        drawImage() {},
      };
    }
    convertToBlob() {
      return Promise.resolve(
        options.encodedBlob ?? new Blob([new Uint8Array(64)], { type: 'image/webp' }),
      );
    }
  }

  g.OffscreenCanvas = MockOffscreenCanvas as unknown as typeof OffscreenCanvas;
}

describe('client/image-uploader', () => {
  test('validates conversion options and reports missing createImageBitmap as UNSUPPORTED_RUNTIME', async () => {
    const file = new File([new Uint8Array(32)], 'photo.png', { type: 'image/png' });
    Reflect.deleteProperty(g, 'createImageBitmap');

    await expect(convertToWebP(file)).rejects.toMatchObject({ code: 'UNSUPPORTED_RUNTIME' });
    await expect(convertToWebP(file, { quality: Number.NaN })).rejects.toMatchObject({
      code: 'ENCODE_FAILED',
    });
    await expect(convertToWebP(file, { maxDimension: 0 })).rejects.toMatchObject({
      code: 'ENCODE_FAILED',
    });
    await expect(convertToWebP(file, { maxBytes: 16 })).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
    });
  });

  test('closes bitmap, zeroes canvas backing store, validates /complete status, and passes fetch hardening flags', async () => {
    const state = { bitmapClosed: false, canvasFinalWidth: -1, canvasFinalHeight: -1 };
    installMockCanvasRuntime({ state });

    const file = new File([new Uint8Array(128)], 'genset.png', { type: 'image/png' });
    const controller = new AbortController();
    const seenPutInits: RequestInit[] = [];

    const mockFetch: typeof fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/upload-url')) {
          expect(init?.signal).toBe(controller.signal);
          return Promise.resolve(
            Response.json({
              success: true,
              data: {
                uploadId: 'up-1',
                uploadUrl: 'https://storage.example.test/signed?token=abc',
                publicUrl: 'https://storage.example.test/public/products/up-1.webp',
                objectPath: 'products/up-1.webp',
                requiredHeaders: {
                  'Content-Type': 'image/webp',
                  'Cache-Control': 'public, max-age=31536000, immutable',
                },
              },
            }),
          );
        }
        if (url.startsWith('https://storage.example.test/signed')) {
          if (init) seenPutInits.push(init);
          return Promise.resolve(new Response('ok', { status: 200 }));
        }
        return Promise.resolve(
          Response.json({
            success: true,
            data: { uploadId: 'up-1', status: 'verified' },
          }),
        );
      },
      { preconnect: fetch.preconnect },
    );

    const result = await uploadImage({
      apiBaseUrl: 'https://api.example.test',
      accessToken: 'jwt-token',
      file,
      folder: 'products',
      signal: controller.signal,
      fetchImpl: mockFetch,
    });

    expect(result.uploadId).toBe('up-1');
    expect(state.bitmapClosed).toBe(true);
    expect(state.canvasFinalWidth).toBe(0);
    expect(state.canvasFinalHeight).toBe(0);
    expect(new Headers(seenPutInits[0]?.headers).get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(seenPutInits[0]?.credentials).toBe('omit');
    expect(seenPutInits[0]?.redirect).toBe('error');
    expect(seenPutInits[0]?.signal).toBe(controller.signal);

    // Rejects a 200 HTML/non-verified /complete response instead of silently succeeding
    const falseCompleteFetch: typeof fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/upload-url')) {
          return Promise.resolve(
            Response.json({
              success: true,
              data: {
                uploadId: 'up-2',
                uploadUrl: 'https://storage.example.test/signed',
                publicUrl: 'https://storage.example.test/public/products/up-2.webp',
                objectPath: 'products/up-2.webp',
                requiredHeaders: { 'Content-Type': 'image/webp' },
              },
            }),
          );
        }
        if (url.startsWith('https://storage.example.test/signed')) {
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        return Promise.resolve(new Response('<html>SPA fallback</html>', { status: 200 }));
      },
      { preconnect: fetch.preconnect },
    );

    await expect(
      uploadImage({
        apiBaseUrl: 'https://api.example.test',
        accessToken: 'jwt-token',
        file,
        folder: 'products',
        fetchImpl: falseCompleteFetch,
      }),
    ).rejects.toMatchObject({ code: 'COMPLETE_FAILED' });

    // Rejects invalid/relative uploadUrl protocols
    const badUrlFetch: typeof fetch = Object.assign(
      () =>
        Promise.resolve(
          Response.json({
            success: true,
            data: {
              uploadId: 'up-3',
              uploadUrl: '/same-origin-cookie-leak',
              publicUrl: 'https://storage.example.test/public/products/up-3.webp',
              objectPath: 'products/up-3.webp',
              requiredHeaders: { 'Content-Type': 'image/webp' },
            },
          }),
        ),
      { preconnect: fetch.preconnect },
    );

    await expect(
      uploadImage({
        apiBaseUrl: 'https://api.example.test',
        accessToken: 'jwt-token',
        file,
        folder: 'products',
        fetchImpl: badUrlFetch,
      }),
    ).rejects.toMatchObject({ code: 'SIGNED_URL_FAILED' });
  });

  test('uploadImages converts and uploads a batch with bounded concurrency, preserves order, and isolates failures', async () => {
    const state = { bitmapClosed: false, canvasFinalWidth: -1, canvasFinalHeight: -1 };
    installMockCanvasRuntime({ state });

    // Rejects batches larger than maxFiles (default 20) upfront
    const tooMany = Array.from(
      { length: 21 },
      (_, i) => new File([new Uint8Array(32)], `img-${i}.png`, { type: 'image/png' }),
    );
    await expect(
      uploadImages({
        apiBaseUrl: 'https://api.example.test',
        accessToken: 'jwt-token',
        files: tooMany,
        folder: 'products',
      }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_FILES' });

    // Empty batch returns cleanly without network calls
    const empty = await uploadImages({
      apiBaseUrl: 'https://api.example.test',
      accessToken: 'jwt-token',
      files: [],
      folder: 'products',
    });
    expect(empty).toEqual({ uploaded: [], failed: [], mediaItems: [] });

    // Mixed batch: 3 valid PNGs + 1 unsupported GIF -> 3 uploaded in original order, 1 isolated failure
    const f0 = new File([new Uint8Array(64)], 'front.png', { type: 'image/png' });
    const f1 = new File([new Uint8Array(64)], 'animated.gif', { type: 'image/gif' });
    const f2 = new File([new Uint8Array(64)], 'side.png', { type: 'image/png' });
    const f3 = new File([new Uint8Array(64)], 'back.png', { type: 'image/png' });

    let seq = 0;
    let inFlightPuts = 0;
    let maxInFlightPuts = 0;

    const mockFetch: typeof fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/upload-url')) {
          seq += 1;
          const id = `up-${seq}`;
          return Response.json({
            success: true,
            data: {
              uploadId: id,
              uploadUrl: `https://storage.example.test/signed/${id}`,
              publicUrl: `https://storage.example.test/public/products/${id}.webp`,
              objectPath: `products/${id}.webp`,
              requiredHeaders: { 'Content-Type': 'image/webp' },
            },
          });
        }
        if (url.startsWith('https://storage.example.test/signed/')) {
          inFlightPuts += 1;
          maxInFlightPuts = Math.max(maxInFlightPuts, inFlightPuts);
          // Delay the first upload slightly so later items finish sooner (verifies order preservation)
          await new Promise((resolve) => setTimeout(resolve, url.endsWith('up-1') ? 25 : 5));
          inFlightPuts -= 1;
          return new Response('ok', { status: 200 });
        }
        const match = /\/media\/([^/]+)\/complete$/.exec(url);
        return Response.json({
          success: true,
          data: { uploadId: match?.[1] ?? 'unknown', status: 'verified' },
        });
      },
      { preconnect: fetch.preconnect },
    );

    const progressEvents: UploadImagesProgress[] = [];
    const batch = await uploadImages({
      apiBaseUrl: 'https://api.example.test',
      accessToken: 'jwt-token',
      files: [f0, f1, f2, f3],
      folder: 'products',
      concurrency: 2,
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: mockFetch,
    });

    expect(maxInFlightPuts).toBeLessThanOrEqual(2);
    expect(batch.uploaded.map((u) => u.file.name)).toEqual(['front.png', 'side.png', 'back.png']);
    expect(batch.uploaded.map((u) => u.index)).toEqual([0, 2, 3]);
    expect(batch.failed).toHaveLength(1);
    expect(batch.failed[0]?.index).toBe(1);
    expect(batch.failed[0]?.error.code).toBe('UNSUPPORTED_TYPE');
    expect(batch.mediaItems).toEqual(
      batch.uploaded.map((u) => ({ type: 'image', url: u.publicUrl })),
    );
    expect(progressEvents).toHaveLength(4);
    expect(progressEvents.at(-1)?.completed).toBe(4);
    expect(progressEvents.at(-1)?.total).toBe(4);
  });
});
