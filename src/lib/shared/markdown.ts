const MAX_HTML_STRIP_PASSES = 5;
const SCHEME_PREFIX_SCAN_CHARS = 96;
const DANGEROUS_SCHEMES = ['javascript:', 'data:', 'vbscript:'] as const;

function stripHtmlCommentsLinear(input: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let nextEndHint = 0;

  while (cursor < input.length) {
    const start = input.indexOf('<!--', cursor);
    if (start === -1) {
      parts.push(input.slice(cursor));
      break;
    }
    parts.push(input.slice(cursor, start));

    if (nextEndHint !== -1 && nextEndHint < start + 4) {
      nextEndHint = input.indexOf('-->', start + 4);
    }
    if (nextEndHint === -1) {
      // Unclosed comment marker: drop `<!--` itself rather than scanning quadratically.
      cursor = start + 4;
    } else {
      cursor = nextEndHint + 3;
    }
  }
  return parts.join('');
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function stripHtmlTagsLinear(input: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let nextGtHint = 0;

  while (cursor < input.length) {
    const lt = input.indexOf('<', cursor);
    if (lt === -1) {
      parts.push(input.slice(cursor));
      break;
    }
    const nextCode = input.charCodeAt(lt + 1);
    const afterSlashCode = input.charCodeAt(lt + 2);
    const looksLikeTag =
      isAsciiLetter(nextCode) || (nextCode === 47 /* '/' */ && isAsciiLetter(afterSlashCode));

    if (!looksLikeTag) {
      parts.push(input.slice(cursor, lt + 1));
      cursor = lt + 1;
      continue;
    }

    parts.push(input.slice(cursor, lt));
    if (nextGtHint !== -1 && nextGtHint < lt + 1) {
      nextGtHint = input.indexOf('>', lt + 1);
    }
    if (nextGtHint === -1) {
      // Drop leading `<` of an unclosed tag-like token; keep the loop strictly O(n).
      cursor = lt + 1;
    } else {
      cursor = nextGtHint + 1;
    }
  }
  return parts.join('');
}

function decodeLeadingNumericEntity(
  slice: string,
): { readonly ch: string; readonly consumed: number } | null {
  if (!slice.startsWith('&#')) return null;
  let idx = 2;
  let radix = 10;
  if (slice[idx] === 'x' || slice[idx] === 'X') {
    radix = 16;
    idx += 1;
  }
  const digitStart = idx;
  while (idx < slice.length && idx - digitStart < 8) {
    const code = slice.charCodeAt(idx);
    const isHex =
      (code >= 48 && code <= 57) ||
      (radix === 16 && ((code >= 65 && code <= 70) || (code >= 97 && code <= 102)));
    if (!isHex) break;
    idx += 1;
  }
  if (idx === digitStart) return null;
  const codePoint = Number.parseInt(slice.slice(digitStart, idx), radix);
  if (slice[idx] === ';') idx += 1;
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
    return { ch: '', consumed: idx };
  }
  return { ch: String.fromCodePoint(codePoint).toLowerCase(), consumed: idx };
}

function isDangerousUriTarget(rawTarget: string): boolean {
  const sample = rawTarget.slice(0, SCHEME_PREFIX_SCAN_CHARS);
  let normalized = '';
  for (let i = 0; i < sample.length && normalized.length < 16; i += 1) {
    const code = sample.charCodeAt(i);
    if (code === 38 /* '&' */) {
      if (sample.slice(i, i + 7).toLowerCase() === '&colon;') {
        normalized += ':';
        i += 6;
        continue;
      }
      const entity = decodeLeadingNumericEntity(sample.slice(i));
      if (entity !== null) {
        for (let j = 0; j < entity.ch.length; j += 1) {
          const decodedCode = entity.ch.charCodeAt(j);
          if (decodedCode > 32 && decodedCode !== 60 && decodedCode !== 62) {
            normalized += entity.ch[j];
          }
        }
        i += entity.consumed - 1;
        continue;
      }
    }
    if (code <= 32 || code === 60 /* '<' */ || code === 62 /* '>' */) {
      continue;
    }
    normalized += String.fromCharCode(code).toLowerCase();
  }
  return DANGEROUS_SCHEMES.some((scheme) => normalized.startsWith(scheme));
}

function findMatchingCloseParen(input: string, targetStart: number): number {
  let depth = 1;
  for (let i = targetStart; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    } else if (ch === '\n' && input[i + 1] === '\n') {
      return -1;
    }
  }
  return -1;
}

function stripDangerousInlineLinks(input: string): string {
  const out: string[] = [];
  let emittedCursor = 0;
  let searchCursor = 0;

  while (searchCursor < input.length) {
    const linkMid = input.indexOf('](', searchCursor);
    if (linkMid === -1) {
      break;
    }
    const targetStart = linkMid + 2;
    const prefixWindow = input.slice(targetStart, targetStart + SCHEME_PREFIX_SCAN_CHARS);
    if (!isDangerousUriTarget(prefixWindow)) {
      searchCursor = targetStart;
      continue;
    }

    const closeParen = findMatchingCloseParen(input, targetStart);
    const linkEnd =
      closeParen !== -1 ? closeParen + 1 : targetStart + prefixWindow.search(/\n|$/) + 0;

    // Scan backward at most to emittedCursor so each character is inspected once overall (O(n)).
    let labelOpen = -1;
    for (let i = linkMid - 1; i >= emittedCursor; i -= 1) {
      const ch = input[i];
      if (ch === ']' || ch === '\n') break;
      if (ch === '[') {
        labelOpen = i;
        break;
      }
    }

    if (labelOpen !== -1) {
      const hasBang = labelOpen > emittedCursor && input[labelOpen - 1] === '!';
      const sliceStart = hasBang ? labelOpen - 1 : labelOpen;
      out.push(input.slice(emittedCursor, sliceStart));
      out.push(input.slice(labelOpen + 1, linkMid));
    } else {
      out.push(input.slice(emittedCursor, linkMid));
      out.push(']()');
    }

    emittedCursor =
      closeParen !== -1 ? closeParen + 1 : Math.min(input.length, Math.max(targetStart, linkEnd));
    searchCursor = emittedCursor;
  }

  out.push(input.slice(emittedCursor));
  return out.join('');
}

function stripDangerousReferenceDefinitions(input: string): string {
  const lines = input.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    const colonIdx = line.indexOf(']:');
    if (colonIdx > 0 && colonIdx <= 512) {
      const trimmedPrefix = line.slice(0, colonIdx).trimStart();
      if (trimmedPrefix.startsWith('[') && line.length - line.trimStart().length <= 3) {
        const target = line.slice(colonIdx + 2);
        if (isDangerousUriTarget(target)) {
          continue;
        }
      }
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Linear-time defense-in-depth sanitizer for stored Markdown. Strips raw HTML,
 * comments (including nested reconstructions), and dangerous inline or reference link
 * schemes before persistence; the frontend must still use a real HTML sanitizer.
 */
export function sanitizeMarkdown(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_HTML_STRIP_PASSES; pass += 1) {
    const next = stripHtmlTagsLinear(stripHtmlCommentsLinear(current));
    if (next === current) break;
    current = next;
  }
  return stripDangerousReferenceDefinitions(stripDangerousInlineLinks(current));
}
