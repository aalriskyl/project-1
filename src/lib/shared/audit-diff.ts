export interface AuditFieldDiff {
  readonly from: unknown;
  readonly to: unknown;
}

export type AuditChangesMap = Record<string, AuditFieldDiff>;

const DEFAULT_IGNORED_KEYS = new Set([
  'updatedAt',
  'createdAt',
  'searchVector',
  'tokenVersion',
  'updatedBy',
  'createdBy',
  'paymentAttemptExpiresAt',
]);

const SENSITIVE_KEY_PATTERN = /(password|secret|token|googlesub|apikey|credential|privatekey)/i;
const MAX_STRING_LEN = 500;
const TRUNCATED_PREVIEW_LEN = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (value instanceof Date) return false;
  return true;
}

function sanitizeAuditValue(key: string, value: unknown): unknown {
  if (SENSITIVE_KEY_PATTERN.test(key)) {
    return value === null || value === undefined ? null : '[REDACTED]';
  }
  if (value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    if (value.length > MAX_STRING_LEN) {
      return `${value.slice(0, TRUNCATED_PREVIEW_LEN)}… (${value.length} chars)`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue('', item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeAuditValue(k, v);
    }
    return out;
  }
  return value;
}

function areValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a === null || b === null || a === undefined || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => areValuesEqual(item, b[idx]));
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.hasOwn(b, k) && areValuesEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Computes a compact field-level `{ field: { from, to } }` diff between two record states.
 * Automatically ignores timestamp/internal keys, redacts sensitive fields, and truncates long strings.
 */
export function computeAuditDiff(
  before: object,
  after: object,
  options?: { readonly ignoreKeys?: readonly string[] },
): AuditChangesMap | null {
  const beforeRec = before as Record<string, unknown>;
  const afterRec = after as Record<string, unknown>;
  const ignored = new Set(DEFAULT_IGNORED_KEYS);
  if (options?.ignoreKeys !== undefined) {
    for (const k of options.ignoreKeys) ignored.add(k);
  }

  const allKeys = new Set([...Object.keys(beforeRec), ...Object.keys(afterRec)]);
  const diff: AuditChangesMap = {};

  for (const key of allKeys) {
    if (ignored.has(key)) continue;
    const prev = beforeRec[key];
    const next = afterRec[key];
    if (areValuesEqual(prev, next)) continue;
    diff[key] = {
      from: sanitizeAuditValue(key, prev),
      to: sanitizeAuditValue(key, next),
    };
  }

  return Object.keys(diff).length > 0 ? diff : null;
}

/**
 * Sanitizes a single record (e.g., for metadata or create snapshots) by redacting sensitive keys
 * and truncating overly long text values.
 */
export function sanitizeAuditMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    out[k] = sanitizeAuditValue(k, v);
  }
  return out;
}
