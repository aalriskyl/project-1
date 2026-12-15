import { describe, expect, test } from 'bun:test';
import { computeAuditDiff, sanitizeAuditMetadata } from '@/lib/shared/audit-diff.ts';

describe('audit-diff utility', () => {
  test('computes field-level diffs, ignores timestamp/internal keys, and returns null when unchanged', () => {
    const before = {
      name: 'Genset 30 kVA',
      priceIdr: 150_000_000,
      stock: 2,
      specs: { kva: 30, phase: '3-phase' },
      updatedAt: new Date('2026-12-01T00:00:00.000Z'),
      searchVector: 'old',
    };
    const after = {
      name: 'Genset 30 kVA Silent',
      priceIdr: 175_000_000,
      stock: 2,
      specs: { kva: 30, phase: '3-phase' },
      updatedAt: new Date('2026-12-02T00:00:00.000Z'),
      searchVector: 'new',
    };

    expect(computeAuditDiff(before, after)).toEqual({
      name: { from: 'Genset 30 kVA', to: 'Genset 30 kVA Silent' },
      priceIdr: { from: 150_000_000, to: 175_000_000 },
    });

    expect(computeAuditDiff(before, { ...before, updatedAt: new Date() })).toBeNull();
  });

  test('redacts sensitive fields and truncates long strings', () => {
    const longText = 'A'.repeat(650);
    const diff = computeAuditDiff(
      { passwordHash: 'old-hash', descriptionMd: 'short', googleSub: 'sub-1' },
      { passwordHash: 'new-hash', descriptionMd: longText, googleSub: 'sub-2' },
    );

    expect(diff).toEqual({
      passwordHash: { from: '[REDACTED]', to: '[REDACTED]' },
      googleSub: { from: '[REDACTED]', to: '[REDACTED]' },
      descriptionMd: {
        from: 'short',
        to: `${'A'.repeat(200)}… (650 chars)`,
      },
    });

    expect(
      sanitizeAuditMetadata({
        slug: 'genset-30',
        apiKey: 'sk_live_secret',
        nested: { refreshToken: 'rt-123' },
      }),
    ).toEqual({
      slug: 'genset-30',
      apiKey: '[REDACTED]',
      nested: { refreshToken: '[REDACTED]' },
    });
  });
});
