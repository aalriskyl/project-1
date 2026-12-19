const MAX_SANITIZE_PASSES = 32;
const SCHEME_PREFIX_SCAN_CHARS = 96;
const SAFE_URI_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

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
      isAsciiLetter(nextCode) ||
      nextCode === 33 /* '!' (CDATA/DOCTYPE/declaration) */ ||
      nextCode === 63 /* '?' (processing instruction) */ ||
      (nextCode === 47 /* '/' */ && isAsciiLetter(afterSlashCode));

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
  // Skip arbitrary leading zeros (e.g. `&#00000000058;`) per HTML5 numeric char refs.
  const allDigitsStart = idx;
  while (idx < slice.length && slice.charCodeAt(idx) === 48 /* '0' */) {
    idx += 1;
  }
  const significantStart = idx;
  while (idx < slice.length && idx - significantStart < 8) {
    const code = slice.charCodeAt(idx);
    const isHex =
      (code >= 48 && code <= 57) ||
      (radix === 16 && ((code >= 65 && code <= 70) || (code >= 97 && code <= 102)));
    if (!isHex) break;
    idx += 1;
  }
  if (idx === allDigitsStart) return null;
  const digits = idx === significantStart ? '0' : slice.slice(significantStart, idx);
  const codePoint = Number.parseInt(digits, radix);
  if (slice[idx] === ';') idx += 1;
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
    return { ch: '', consumed: idx };
  }
  return { ch: String.fromCodePoint(codePoint).toLowerCase(), consumed: idx };
}

function isAsciiPunctuation(code: number): boolean {
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

function skipLeadingWhitespaceAndControl(input: string, startIndex: number): number {
  let idx = startIndex;
  while (idx < input.length && input.charCodeAt(idx) <= 32) {
    idx += 1;
  }
  return idx;
}

const MAX_IGNORED_LEADING_CHARS = 128;

function isDangerousUriTarget(rawTarget: string): boolean {
  const trimmedStart = skipLeadingWhitespaceAndControl(rawTarget, 0);
  let normalized = '';
  let ignoredLeading = 0;
  for (let i = trimmedStart; i < rawTarget.length && normalized.length < 32; i += 1) {
    const code = rawTarget.charCodeAt(i);
    if (normalized.length === 0 && ignoredLeading > MAX_IGNORED_LEADING_CHARS) {
      // Fail closed on obfuscated whitespace/entity padding before scheme.
      return true;
    }
    // Unescape CommonMark backslash escapes before ASCII punctuation (e.g., `javascript\:`).
    if (
      code === 92 /* '\\' */ &&
      i + 1 < rawTarget.length &&
      isAsciiPunctuation(rawTarget.charCodeAt(i + 1))
    ) {
      i += 1;
      const escapedCode = rawTarget.charCodeAt(i);
      if (escapedCode !== 60 && escapedCode !== 62) {
        normalized += String.fromCharCode(escapedCode).toLowerCase();
      } else if (normalized.length === 0) {
        ignoredLeading += 1;
      }
      continue;
    }
    if (code === 38 /* '&' */) {
      const restLower = rawTarget.slice(i, i + 10).toLowerCase();
      if (restLower.startsWith('&colon;')) {
        normalized += ':';
        i += 6;
        continue;
      }
      if (restLower.startsWith('&tab;')) {
        if (normalized.length === 0) ignoredLeading += 5;
        i += 4;
        continue;
      }
      if (restLower.startsWith('&newline;')) {
        if (normalized.length === 0) ignoredLeading += 9;
        i += 8;
        continue;
      }
      const entity = decodeLeadingNumericEntity(rawTarget.slice(i));
      if (entity !== null) {
        if (entity.consumed > 64) {
          // Fail closed on heavily zero-padded/obfuscated numeric entities inside URI schemes.
          return true;
        }
        let emitted = false;
        for (let j = 0; j < entity.ch.length; j += 1) {
          const decodedCode = entity.ch.charCodeAt(j);
          if (decodedCode > 32 && decodedCode !== 60 && decodedCode !== 62) {
            normalized += entity.ch[j];
            emitted = true;
          }
        }
        if (!emitted && normalized.length === 0) {
          ignoredLeading += entity.consumed;
        }
        i += entity.consumed - 1;
        continue;
      }
    }
    if (code <= 32 || code === 60 /* '<' */ || code === 62 /* '>' */) {
      if (normalized.length === 0) ignoredLeading += 1;
      continue;
    }
    normalized += String.fromCharCode(code).toLowerCase();
  }

  // Allowlist: if a URI scheme appears before any path/query/fragment delimiter,
  // reject anything outside http:, https:, mailto:.
  const colonIdx = normalized.indexOf(':');
  if (colonIdx === -1) return false;
  for (let i = 0; i < colonIdx; i += 1) {
    const ch = normalized[i];
    if (ch === '/' || ch === '?' || ch === '#') {
      return false;
    }
  }
  const scheme = normalized.slice(0, colonIdx + 1);
  return !SAFE_URI_SCHEMES.has(scheme);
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
    const trimmedTargetStart = skipLeadingWhitespaceAndControl(input, targetStart);
    const scanWindow = input.slice(
      trimmedTargetStart,
      Math.min(
        input.length,
        trimmedTargetStart + MAX_IGNORED_LEADING_CHARS + SCHEME_PREFIX_SCAN_CHARS,
      ),
    );
    if (!isDangerousUriTarget(scanWindow)) {
      searchCursor = targetStart;
      continue;
    }

    const closeParen = findMatchingCloseParen(input, targetStart);
    const newlineOffset = scanWindow.indexOf('\n');
    const linkEnd =
      closeParen !== -1
        ? closeParen + 1
        : newlineOffset !== -1
          ? trimmedTargetStart + newlineOffset
          : input.length;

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

const MAX_COMMONMARK_REF_LABEL_LEN = 999;

function stripContainerBlockPrefix(line: string): string {
  let rest = line;
  // Iteratively strip CommonMark blockquote (`>`) and list-item (`-`, `*`, `+`, `1.`, `1)`)
  // markers so link reference definitions nested inside containers are still inspected.
  for (let depth = 0; depth < 16; depth += 1) {
    const trimmed = rest.trimStart();
    const indent = rest.length - trimmed.length;
    if (indent > 3) {
      break;
    }
    if (trimmed.startsWith('>')) {
      rest = trimmed[1] === ' ' || trimmed[1] === '\t' ? trimmed.slice(2) : trimmed.slice(1);
      continue;
    }
    if (
      (trimmed.startsWith('-') || trimmed.startsWith('*') || trimmed.startsWith('+')) &&
      (trimmed.length === 1 || trimmed[1] === ' ' || trimmed[1] === '\t')
    ) {
      rest = trimmed.slice(1).replace(/^[ \t]{1,4}/, '');
      continue;
    }
    const orderedMatch = /^(\d{1,9})[.)](?:[ \t]{1,4}|$)/.exec(trimmed);
    if (orderedMatch !== null) {
      rest = trimmed.slice(orderedMatch[0].length);
      continue;
    }
    break;
  }
  return rest;
}

function stripDangerousReferenceDefinitions(input: string): string {
  const lines = input.split('\n');
  const dropLines = new Set<number>();

  // CommonMark §4.7 permits link reference labels up to 999 chars spanning multiple
  // non-blank lines (e.g. `[click\nme]: javascript:alert(1)`). Track any open `[`
  // at line start (<= 3 spaces indent, including inside blockquotes/lists) across
  // consecutive non-blank lines.
  let openStartLine = -1;
  let openLabelLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? '';
    const line = stripContainerBlockPrefix(rawLine);
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      openStartLine = -1;
      openLabelLen = 0;
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const startsWithBracket = indent <= 3 && line.trimStart().startsWith('[');
    if (startsWithBracket) {
      openStartLine = i;
      openLabelLen = 0;
    }

    const colonIdx = line.indexOf(']:');
    const inSingleLineDef =
      startsWithBracket && colonIdx > 0 && colonIdx <= MAX_COMMONMARK_REF_LABEL_LEN + 4;
    const inMultiLineDef =
      !startsWithBracket &&
      openStartLine !== -1 &&
      colonIdx >= 0 &&
      openLabelLen + colonIdx <= MAX_COMMONMARK_REF_LABEL_LEN + 4;

    if (inSingleLineDef || inMultiLineDef) {
      const target = line.slice(colonIdx + 2);
      const defStart = inSingleLineDef ? i : openStartLine;
      if (target.trim().length > 0) {
        if (isDangerousUriTarget(target)) {
          for (let j = defStart; j <= i; j += 1) dropLines.add(j);
        }
      } else if (i + 1 < lines.length) {
        // CommonMark §4.7 allows placing the reference destination on the following line.
        const nextLine = stripContainerBlockPrefix(lines[i + 1] ?? '');
        if (isDangerousUriTarget(nextLine)) {
          for (let j = defStart; j <= i + 1; j += 1) dropLines.add(j);
          i += 1;
        }
      }
      openStartLine = -1;
      openLabelLen = 0;
      continue;
    }

    if (openStartLine !== -1) {
      openLabelLen += line.length + 1;
      if (openLabelLen > MAX_COMMONMARK_REF_LABEL_LEN + 4) {
        openStartLine = -1;
        openLabelLen = 0;
      }
    }
  }

  if (dropLines.size === 0) return input;
  return lines.filter((_line, idx) => !dropLines.has(idx)).join('\n');
}

/**
 * Linear-time defense-in-depth sanitizer for stored Markdown. Strips raw HTML,
 * comments (including nested reconstructions), and dangerous inline or reference link
 * schemes before persistence; the frontend must still use a real HTML sanitizer.
 */
export function sanitizeMarkdown(raw: string): string {
  let current = raw;
  for (let pass = 0; pass < MAX_SANITIZE_PASSES; pass += 1) {
    const withoutLinks = stripDangerousReferenceDefinitions(stripDangerousInlineLinks(current));
    const next = stripHtmlTagsLinear(stripHtmlCommentsLinear(withoutLinks));
    if (next === current) return next;
    current = next;
  }
  // Defense-in-depth fallback if deeply nested tag fragments exceed MAX_SANITIZE_PASSES.
  return current.replaceAll('<', '&lt;');
}
