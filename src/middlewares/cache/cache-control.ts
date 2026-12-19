import { createMiddleware } from 'hono/factory';
import { computeWeakEtag } from '@/lib/auth/crypto.ts';
import type { AppEnv } from '@/types/app.ts';

export interface PublicCacheOptions {
  readonly maxAgeSec: number;
  readonly sMaxAgeSec?: number;
  readonly staleWhileRevalidateSec?: number;
  /** Bodies above this size keep Cache-Control but skip the hashing/clone cost. */
  readonly maxEtagBodyBytes?: number;
}

const DEFAULT_MAX_ETAG_BODY_BYTES = 256 * 1024;

function buildCacheControlDirective(options: PublicCacheOptions): string {
  const directives = [`public`, `max-age=${options.maxAgeSec}`];
  if (options.sMaxAgeSec !== undefined) {
    directives.push(`s-maxage=${options.sMaxAgeSec}`);
  }
  if (options.staleWhileRevalidateSec !== undefined) {
    directives.push(`stale-while-revalidate=${options.staleWhileRevalidateSec}`);
  }
  return directives.join(', ');
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

function matchesIfNoneMatch(headerValue: string, etag: string): boolean {
  const trimmed = headerValue.trim();
  if (trimmed === '*') {
    return true;
  }
  const normalizedTarget = stripWeakPrefix(etag);
  return trimmed
    .split(',')
    .some((candidate) => stripWeakPrefix(candidate.trim()) === normalizedTarget);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const body = response.body;
  if (body === null) {
    return new Uint8Array(0);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Sets `Cache-Control` and weak `ETag` headers on successful GET/HEAD responses,
 * returning `304 Not Modified` when `If-None-Match` matches.
 */
export function publicCache(options: PublicCacheOptions) {
  const cacheControlValue = buildCacheControlDirective(options);
  const maxEtagBodyBytes = options.maxEtagBodyBytes ?? DEFAULT_MAX_ETAG_BODY_BYTES;

  return createMiddleware<AppEnv>(async (c, next) => {
    await next();

    const method = c.req.method;
    if ((method !== 'GET' && method !== 'HEAD') || c.res.status !== 200) {
      return;
    }

    const existingCacheControl = c.res.headers.get('Cache-Control')?.toLowerCase() ?? '';
    if (
      c.get('user') !== undefined ||
      c.res.headers.has('set-cookie') ||
      existingCacheControl.includes('no-store') ||
      existingCacheControl.includes('private')
    ) {
      return;
    }

    c.res.headers.set('Cache-Control', cacheControlValue);

    const contentLength = Number(c.res.headers.get('Content-Length') ?? '0');
    if (contentLength > maxEtagBodyBytes) {
      return;
    }

    // Hono's `c.json()` omits Content-Length, so bound the stream read explicitly
    // to prevent large responses from buffering unboundedly in memory.
    const bodyBytes = await readBoundedBytes(c.res.clone(), maxEtagBodyBytes);
    if (bodyBytes === null) {
      return;
    }

    const etag = computeWeakEtag(bodyBytes);
    c.res.headers.set('ETag', etag);

    const ifNoneMatch = c.req.header('if-none-match');
    if (ifNoneMatch !== undefined && matchesIfNoneMatch(ifNoneMatch, etag)) {
      c.res.headers.delete('Content-Length');
      const headers = new Headers(c.res.headers);
      await c.res.body?.cancel();
      c.res = new Response(null, {
        status: 304,
        headers,
      });
    }
  });
}
