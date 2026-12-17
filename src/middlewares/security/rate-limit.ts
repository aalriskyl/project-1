import type { Context } from 'hono';
import { isIP } from 'node:net';
import { env, resolveTrustedProxyIps, type Env } from '@/config/env.ts';
import { createMiddleware } from 'hono/factory';
import { RateLimitError } from '@/lib/shared/errors.ts';
import type { AppEnv } from '@/types/app.ts';

export interface RateLimitWindowState {
  readonly count: number;
  readonly resetAtMs: number;
}

/**
 * Pluggable rate-limit backing store.
 * Swap `InMemoryRateLimitStore` for a Redis-backed implementation (`INCR` + `PEXPIRE`)
 * when running multiple horizontally scaled instances.
 */
export interface RateLimitStore {
  increment(key: string, windowMs: number): Promise<RateLimitWindowState>;
}

interface BucketEntry {
  count: number;
  resetAtMs: number;
}

const DEFAULT_MAX_IN_MEMORY_BUCKETS = 10_000;

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly maxEntries: number;
  private operationsSinceSweep = 0;
  private lastSweepAtMs = Date.now();

  constructor(maxEntries: number = DEFAULT_MAX_IN_MEMORY_BUCKETS) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  public increment(key: string, windowMs: number): Promise<RateLimitWindowState> {
    const now = Date.now();
    this.maybeSweepExpired(now);

    const existing = this.buckets.get(key);
    if (existing === undefined || existing.resetAtMs <= now) {
      if (existing !== undefined) {
        // Delete expired key before re-inserting so it moves to the Map's tail (LRU/FIFO freshness).
        this.buckets.delete(key);
      } else if (this.buckets.size >= this.maxEntries) {
        this.sweepExpired(now);
        while (this.buckets.size >= this.maxEntries) {
          const oldestKey = this.buckets.keys().next().value;
          if (oldestKey === undefined) break;
          this.buckets.delete(oldestKey);
        }
      }
      const fresh: BucketEntry = { count: 1, resetAtMs: now + windowMs };
      this.buckets.set(key, fresh);
      return Promise.resolve({ count: fresh.count, resetAtMs: fresh.resetAtMs });
    }

    existing.count += 1;
    return Promise.resolve({ count: existing.count, resetAtMs: existing.resetAtMs });
  }

  private maybeSweepExpired(now: number): void {
    this.operationsSinceSweep += 1;
    if (this.operationsSinceSweep < 500 && now - this.lastSweepAtMs < 60_000) {
      return;
    }
    this.sweepExpired(now);
  }

  private sweepExpired(now: number): void {
    this.operationsSinceSweep = 0;
    this.lastSweepAtMs = now;
    for (const [bucketKey, entry] of this.buckets.entries()) {
      if (entry.resetAtMs <= now) {
        this.buckets.delete(bucketKey);
      }
    }
  }
}

export interface RateLimiterOptions {
  readonly windowMs: number;
  readonly max: number;
  readonly keyPrefix: string;
  readonly store?: RateLimitStore;
  readonly trustedProxyIps?: readonly string[];
  readonly clientIpSource?: Env['CLIENT_IP_SOURCE'];
  readonly keyGenerator?: (c: Context<AppEnv>) => string;
}

function parseIpv6Hextets(rawIpv6: string): number[] | null {
  const zoneIdx = rawIpv6.indexOf('%');
  const clean = (zoneIdx === -1 ? rawIpv6 : rawIpv6.slice(0, zoneIdx)).toLowerCase();
  const [left = '', right, extra] = clean.split('::');
  if (extra !== undefined) return null;

  const parseSide = (side: string, isTrailing: boolean): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? '';
      if (token.includes('.')) {
        if (!isTrailing && right !== undefined) return null;
        if (i !== tokens.length - 1 || isIP(token) !== 4) return null;
        const [o0, o1, o2, o3] = token.split('.').map((part) => Number.parseInt(part, 10));
        if (
          o0 === undefined ||
          o1 === undefined ||
          o2 === undefined ||
          o3 === undefined ||
          [o0, o1, o2, o3].some((n) => !Number.isInteger(n) || n < 0 || n > 255)
        ) {
          return null;
        }
        out.push(((o0 << 8) | o1) >>> 0, ((o2 << 8) | o3) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const leftHextets = parseSide(left, right === undefined);
  const rightHextets = right !== undefined ? parseSide(right, true) : [];
  if (leftHextets === null || rightHextets === null) return null;

  if (right === undefined) {
    return leftHextets.length === 8 ? leftHextets : null;
  }
  const missing = 8 - (leftHextets.length + rightHextets.length);
  if (missing < 1) return null;
  return [...leftHextets, ...Array<number>(missing).fill(0), ...rightHextets];
}

function normalizeIpAddress(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (isIP(trimmed) !== 6) {
    return trimmed;
  }
  const hextets = parseIpv6Hextets(trimmed);
  if (hextets === null) {
    return trimmed;
  }
  // Convert any ::ffff:0:0/96 IPv4-mapped form (dotted or hex) to canonical IPv4.
  if (
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff
  ) {
    const hi = hextets[6] ?? 0;
    const lo = hextets[7] ?? 0;
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }
  return hextets.map((h) => h.toString(16).padStart(4, '0')).join(':');
}

function normalizeRateLimitIpKey(rawIp: string): string {
  const normalized = normalizeIpAddress(rawIp);
  if (isIP(normalized) !== 6) {
    return normalized;
  }
  // Bucket IPv6 clients by /64 prefix to prevent trivial address rotation within one allocation.
  const prefix64 = normalized.split(':').slice(0, 4).join(':');
  return `${prefix64}::/64`;
}

/**
 * Walks X-Forwarded-For right-to-left, skipping trusted proxy hops. Only the
 * entry immediately left of those hops is the client IP; further-left entries
 * are attacker-controlled. Stops and falls back to the peer IP if any rightmost
 * hop is not a valid bare IP address.
 *
 * RFC 7239 `Forwarded` and `X-Real-IP` are deliberately ignored here: common
 * proxies append/overwrite X-Forwarded-For only and pass the other headers
 * through unchanged, which would let a client choose its own rate-limit key.
 */
function resolveForwardedClientIp(
  c: Context<AppEnv>,
  trustedSet: ReadonlySet<string>,
): string | undefined {
  const header = c.req.header('x-forwarded-for');
  if (header === undefined || header.trim().length === 0) return undefined;

  const rawChain = header.split(',').map((part) => part.trim());

  for (let index = rawChain.length - 1; index >= 0; index -= 1) {
    const rawEntry = rawChain[index];
    if (rawEntry === undefined || rawEntry.length === 0) {
      return undefined;
    }
    const stripped = rawEntry.replace(/^\[|\]$/g, '');
    const normalized = normalizeIpAddress(stripped);
    if (isIP(normalized) === 0) {
      return undefined;
    }
    if (!trustedSet.has(normalized)) {
      return normalized;
    }
  }
  return undefined;
}

/**
 * Railway's edge sets `X-Real-IP` to the client address and publishes no fixed proxy IPs to
 * allowlist. Only opt in when all traffic arrives through that edge: callers on Railway private
 * networking or a TCP proxy bypass it and can send any value.
 */
function resolveRailwayClientIp(c: Context<AppEnv>): string | undefined {
  const header = c.req.header('x-real-ip');
  if (header === undefined) return undefined;
  const stripped = header.trim().replace(/^\[|\]$/g, '');
  const normalized = normalizeIpAddress(stripped);
  return isIP(normalized) === 0 ? undefined : normalized;
}

/** Best-known client IP under the configured proxy policy; falls back to the TCP peer. */
export function resolveClientIp(
  c: Context<AppEnv>,
  trustedProxyIps: readonly string[] | ReadonlySet<string> = resolveTrustedProxyIps(env),
  clientIpSource: Env['CLIENT_IP_SOURCE'] = env.CLIENT_IP_SOURCE,
): string | undefined {
  const rawPeer = c.env?.clientIp;
  if (clientIpSource === 'railway') return resolveRailwayClientIp(c) ?? rawPeer;
  const peer = rawPeer !== undefined ? normalizeIpAddress(rawPeer) : undefined;
  const trustedSet: ReadonlySet<string> =
    'has' in trustedProxyIps ? trustedProxyIps : new Set(trustedProxyIps.map(normalizeIpAddress));
  // Forwarded headers are only meaningful when the immediate peer is a configured proxy.
  if (peer !== undefined && trustedSet.has(peer)) {
    const clientIp = resolveForwardedClientIp(c, trustedSet);
    if (clientIp !== undefined) return clientIp;
  }
  return rawPeer;
}

export function createRateLimiter(options: RateLimiterOptions) {
  const store = options.store ?? new InMemoryRateLimitStore();
  const trustedProxyIps = options.trustedProxyIps ?? resolveTrustedProxyIps(env);
  const trustedProxySet = new Set(trustedProxyIps.map(normalizeIpAddress));

  return createMiddleware<AppEnv>(async (c, next) => {
    const clientIp = resolveClientIp(c, trustedProxySet, options.clientIpSource);
    const clientId =
      options.keyGenerator !== undefined
        ? options.keyGenerator(c)
        : `ip:${clientIp !== undefined ? normalizeRateLimitIpKey(clientIp) : 'unknown'}`;
    const key = `${options.keyPrefix}:${clientId}`;

    const state = await store.increment(key, options.windowMs);
    const remaining = Math.max(0, options.max - state.count);
    const resetSec = Math.max(1, Math.ceil((state.resetAtMs - Date.now()) / 1000));

    c.header('RateLimit-Limit', String(options.max));
    c.header('RateLimit-Remaining', String(remaining));
    c.header('RateLimit-Reset', String(resetSec));

    if (state.count > options.max) {
      throw new RateLimitError(resetSec);
    }

    await next();
  });
}
