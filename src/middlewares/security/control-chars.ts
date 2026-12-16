import type { Context, MiddlewareHandler, Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ValidationError } from '@/lib/shared/errors.ts';
import type { AppEnv } from '@/types/app.ts';

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// PostgreSQL text parameters reject NUL (22P05). Other control characters such
// as newlines and tabs are valid in Markdown bodies, so only NUL is rejected.
const NUL = String.fromCharCode(0);
const ESCAPED_NUL_RE = /\\u0000/i;
const MAX_DEPTH = 32;

function hasNulOrExcessiveDepth(value: unknown, depth = 0): 'nul' | 'depth' | null {
  if (depth > MAX_DEPTH) return 'depth';
  if (typeof value === 'string') return value.includes(NUL) ? 'nul' : null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = hasNulOrExcessiveDepth(item, depth + 1);
      if (issue !== null) return issue;
    }
    return null;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (key.includes(NUL)) return 'nul';
      const issue = hasNulOrExcessiveDepth(item, depth + 1);
      if (issue !== null) return issue;
    }
  }
  return null;
}

const QUOTE_CHAR = 34; // '"'
const BACKSLASH_CHAR = 92; // '\'
const OPEN_BRACE = 123; // '{'
const CLOSE_BRACE = 125; // '}'
const OPEN_BRACKET = 91; // '['
const CLOSE_BRACKET = 93; // ']'

/**
 * Single linear pass over raw JSON text to enforce `MAX_DEPTH` without extra `JSON.parse()`,
 * ignoring brackets/braces inside quoted string literals.
 */
function exceedsMaxJsonDepth(rawText: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < rawText.length; i += 1) {
    const code = rawText.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === BACKSLASH_CHAR) {
        escaped = true;
      } else if (code === QUOTE_CHAR) {
        inString = false;
      }
      continue;
    }

    if (code === QUOTE_CHAR) {
      inString = true;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      depth += 1;
      if (depth > maxDepth) return true;
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      depth = Math.max(0, depth - 1);
    }
  }

  return false;
}

/**
 * Scans JSON request bodies for excessive nesting depth and raw NUL characters in keys/values.
 * Runs an O(n) lexical depth scan on every JSON payload and only invokes a full `JSON.parse()`
 * when literal or escaped NUL bytes are present; malformed JSON falls through to Hono's Zod validators.
 */
export const rejectControlChars: MiddlewareHandler<AppEnv> = async (
  c: Context<AppEnv>,
  next: Next,
) => {
  // Reject NUL bytes in path or query parameters before any route handler hits Postgres (22P05).
  const rawUrl = c.req.url;
  if (rawUrl.includes(NUL) || /%00/i.test(rawUrl)) {
    let hasQueryOrPathNul = c.req.path.includes(NUL);
    if (!hasQueryOrPathNul) {
      const qIdx = rawUrl.indexOf('?');
      if (qIdx !== -1) {
        const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
        for (const [key, value] of params) {
          if (key.includes(NUL) || value.includes(NUL)) {
            hasQueryOrPathNul = true;
            break;
          }
        }
      }
    }
    if (hasQueryOrPathNul) {
      throw new ValidationError('Request URL contains a NUL character', [
        {
          field: 'query',
          message: 'NUL characters are not allowed in URL path or query parameters',
        },
      ]);
    }
  }

  if (BODYLESS_METHODS.has(c.req.method.toUpperCase())) return next();

  const contentType = (c.req.header('content-type') ?? '').toLowerCase();
  if (!contentType.includes('json')) return next();

  let rawText: string;
  try {
    // Hono caches this read and reuses it for c.req.json(), avoiding a second
    // full-body clone/buffer allocation on every JSON request.
    rawText = await c.req.text();
  } catch (err: unknown) {
    // Never swallow Hono's bodyLimit or HTTPException rejections on chunked/oversized streams.
    if (err instanceof HTTPException || (err instanceof Error && err.name === 'BodyLimitError')) {
      throw err;
    }
    return next();
  }

  if (exceedsMaxJsonDepth(rawText, MAX_DEPTH)) {
    throw new ValidationError('Request body exceeds maximum nesting depth', [
      { field: 'body', message: `JSON nesting depth cannot exceed ${MAX_DEPTH}` },
    ]);
  }

  // Only valid JSON containing a literal NUL byte or `\u0000` escape can decode
  // to a string containing U+0000, so normal payloads skip redundant JSON.parse().
  if (!rawText.includes(NUL) && !ESCAPED_NUL_RE.test(rawText)) {
    return next();
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return next();
  }

  const issue = hasNulOrExcessiveDepth(payload);
  if (issue === 'nul') {
    throw new ValidationError('Request body contains a NUL character', [
      { field: 'body', message: 'NUL characters are not allowed in text fields' },
    ]);
  }
  if (issue === 'depth') {
    throw new ValidationError('Request body exceeds maximum nesting depth', [
      { field: 'body', message: `JSON nesting depth cannot exceed ${MAX_DEPTH}` },
    ]);
  }
  return next();
};
