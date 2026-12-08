import { describe, expect, test } from 'bun:test';
import { compareRegionLine } from '@/db/seed-regions.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';

describe('sanitizeMarkdown', () => {
  test('strips raw HTML, comments, and dangerous link schemes', () => {
    const input =
      '<!-- hidden -->Hello <img src=x onerror=alert(1)> [click](javascript:alert(1)) ![pic](data:text/html,x) **safe**';
    const output = sanitizeMarkdown(input);

    expect(output).not.toContain('<img');
    expect(output).not.toContain('<!--');
    expect(output).not.toContain('javascript:');
    expect(output).not.toContain('data:text/html');
    expect(output).toContain('Hello');
    expect(output).toContain('**safe**');
  });

  test('neutralizes nested HTML tag reconstruction, obfuscated schemes, and reference links', () => {
    expect(sanitizeMarkdown('<<x>script>alert(1)<</x>/script>')).not.toContain('<script');
    expect(sanitizeMarkdown('<<x>img src=x onerror=alert(1)>')).not.toContain('<img');
    expect(sanitizeMarkdown('[click](java\tscript:alert(1))')).toBe('click');
    expect(sanitizeMarkdown('[click](&#x6a;avascript:alert(1))')).toBe('click');
    expect(sanitizeMarkdown('[click][x]\n\n[x]: javascript:alert(1)\nsafe')).toBe(
      '[click][x]\n\nsafe',
    );
    expect(sanitizeMarkdown('[docs](https://example.com/manual) and 1 < 2')).toBe(
      '[docs](https://example.com/manual) and 1 < 2',
    );
    // Regression H1: link-unwrapped HTML reconstruction, long whitespace prefix, backslash escape, named entity, deep nesting
    expect(
      sanitizeMarkdown('<[script](javascript:x)>alert(1)</[script](javascript:x)>'),
    ).not.toContain('<script');
    expect(sanitizeMarkdown(`[click](${' '.repeat(120)}javascript:alert(1))`)).toBe('click');
    expect(sanitizeMarkdown('[click](javascript\\:alert(1))')).toBe('click');
    expect(sanitizeMarkdown('[click](java&Tab;script:alert(1))')).toBe('click');
    expect(sanitizeMarkdown(`${'<'.repeat(10)}x>${'script'.padEnd(6)}>alert(1)`)).not.toContain(
      '<script',
    );
  });

  test('handles pathological ReDoS-shaped inputs in linear time', () => {
    const start = performance.now();
    sanitizeMarkdown('['.repeat(100_000));
    sanitizeMarkdown('<!--'.repeat(30_000));
    sanitizeMarkdown('<a'.repeat(50_000));
    sanitizeMarkdown(']('.repeat(50_000));
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(200);
  });

  test('compareRegionLine preserves parent-before-child ordering', () => {
    const unsorted = [
      '11.01.01.2001|Keude Bakongan',
      '11.01.01|Bakongan',
      '11.01|Kabupaten Aceh Selatan',
      '11|Aceh',
    ];
    expect([...unsorted].sort(compareRegionLine)).toEqual([
      '11|Aceh',
      '11.01|Kabupaten Aceh Selatan',
      '11.01.01|Bakongan',
      '11.01.01.2001|Keude Bakongan',
    ]);
  });
});
