import { describe, expect, test } from 'bun:test';
import { DEFAULT_FUZZY_SIMILARITY } from '@/lib/api/search.ts';

describe('fuzzy search configuration', () => {
  test('in-memory threshold matches the pg_trgm role setting in the Supabase runbook', async () => {
    const runbook = await Bun.file('docs/supabase-role-hardening.sql').text();
    const match = /pg_trgm\.word_similarity_threshold\s*=\s*([0-9.]+)/.exec(runbook);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(DEFAULT_FUZZY_SIMILARITY);
  });
});
