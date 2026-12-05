import { expect, test } from 'bun:test';
import { z } from 'zod';
import { serializeSafeError } from '@/lib/logging/logger.ts';

test('retains the database error cause while redacting bind parameters', () => {
  const cause = Object.assign(new Error('Synthetic database failure'), {
    code: 'SYNTHETIC_ERROR',
    parameters: ['secret-token-value'],
    query: 'select sensitive_value',
  });
  const error = new Error('Failed query: select $1\nparams: secret-token-value', { cause });
  const serialized = serializeSafeError(error);
  const nested = z.object({ message: z.string(), code: z.string() }).parse(serialized['cause']);
  expect(nested.message).toBe('Synthetic database failure');
  expect(nested.code).toBe('SYNTHETIC_ERROR');
  expect(JSON.stringify(serialized)).not.toContain('secret-token-value');
  expect(JSON.stringify(serialized)).not.toContain('select sensitive_value');
});
