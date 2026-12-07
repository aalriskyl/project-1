import { describe, expect, test } from 'bun:test';
import {
  computeRelevanceScore,
  DEFAULT_FUZZY_SIMILARITY,
  expandSearchText,
  matchesFuzzyInMemory,
  splitAlphanumericToken,
} from '@/lib/api/search.ts';

describe('fuzzy search configuration', () => {
  test('in-memory threshold matches the pg_trgm role setting in the Supabase runbook', async () => {
    const runbook = await Bun.file('docs/supabase-role-hardening.sql').text();
    const match = /pg_trgm\.word_similarity_threshold\s*=\s*([0-9.]+)/.exec(runbook);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(DEFAULT_FUZZY_SIMILARITY);
  });

  test('splits glued alphanumeric search tokens like genset30kva without cross-matching numbers', () => {
    expect(splitAlphanumericToken('genset30kva')).toEqual(['genset', '30', 'kva']);
    expect(splitAlphanumericToken('30kva')).toEqual(['30', 'kva']);
    expect(expandSearchText('  genset30kva  ')).toBe('genset 30 kva');

    const genset30 = ['Genset Silent 30 kVA', 'TSZ-GS30', 'tsuzumi'];
    const genset50 = ['Genset Silent 50 kVA', 'TSZ-GS50', 'tsuzumi'];
    const tdg10000 = ['Tsuzumi TDG10000S', 'TSZ-TDG10000S', 'tsuzumi'];

    expect(matchesFuzzyInMemory(genset30, 'genset 30 kva')).toBe(true);
    expect(matchesFuzzyInMemory(genset30, 'genset30kva')).toBe(true);
    expect(matchesFuzzyInMemory(genset30, '30kva')).toBe(true);
    expect(matchesFuzzyInMemory(genset30, 'genset30')).toBe(true);
    expect(matchesFuzzyInMemory(genset30, 'gense30kva')).toBe(true);

    // Numeric tokens stay exact so 30 kVA never cross-matches 50 kVA
    expect(matchesFuzzyInMemory(genset50, 'genset30kva')).toBe(false);
    expect(matchesFuzzyInMemory(genset50, '30kva')).toBe(false);

    // Exact glued SKUs / model codes continue to match
    expect(matchesFuzzyInMemory(tdg10000, 'TDG10000S')).toBe(true);
    expect(matchesFuzzyInMemory(tdg10000, 'tdg 10000 s')).toBe(true);
    expect(matchesFuzzyInMemory(tdg10000, 'TDG5000S')).toBe(false);

    // Relevance score for glued query ranks the matching product above non-matching
    expect(computeRelevanceScore('genset30kva', genset30)).toBeGreaterThan(
      computeRelevanceScore('genset30kva', genset50),
    );
  });
});
