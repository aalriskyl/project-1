import { describe, expect, test } from 'bun:test';
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import {
  defaultOpenApiHook,
  formatZodIssueMessage,
  RateLimitError,
  summarizeValidationIssues,
} from '@/lib/shared/errors.ts';
import type { AppEnv } from '@/types/app.ts';

describe('human-friendly error formatting', () => {
  test('formats common Zod issues into clear, non-confusing messages', () => {
    expect(
      formatZodIssueMessage({
        code: 'invalid_type',
        path: ['name'],
        expected: 'string',
        received: 'undefined',
        message: 'Invalid input: expected string, received undefined',
      }),
    ).toBe('This field is required');

    expect(
      formatZodIssueMessage({
        code: 'invalid_type',
        path: ['priceIdr'],
        expected: 'number',
        received: 'string',
        message: 'Invalid input: expected number, received string',
      }),
    ).toBe('Must be a number');

    expect(
      formatZodIssueMessage({
        code: 'invalid_format',
        path: ['productId'],
        format: 'uuid',
        message: 'Invalid UUID',
      }),
    ).toBe('Must be a valid UUID');

    expect(
      formatZodIssueMessage({
        code: 'invalid_value',
        path: ['status'],
        values: ['active', 'inactive'],
        message: 'Invalid option: expected one of "active"|"inactive"',
      }),
    ).toBe('Must be one of: active, inactive');

    expect(
      formatZodIssueMessage({
        code: 'unrecognized_keys',
        path: [],
        keys: ['extraField'],
        message: 'Unrecognized key: "extraField"',
      }),
    ).toBe("Unknown field 'extraField' is not allowed");

    expect(
      formatZodIssueMessage({
        code: 'too_small',
        path: ['name'],
        minimum: 2,
        origin: 'string',
        inclusive: true,
        message: 'Too small: expected string to have >=2 characters',
      }),
    ).toBe('Must be at least 2 characters');

    // Preserves explicit custom messages from .refine()
    expect(
      formatZodIssueMessage({
        code: 'custom',
        path: ['brochureUrl'],
        message: 'Brochure URL must use https:// without embedded credentials',
      }),
    ).toBe('Brochure URL must use https:// without embedded credentials');
  });

  test('summarizes single and multi-field validation errors clearly via defaultOpenApiHook', async () => {
    const app = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
    const BodySchema = z.strictObject({
      name: z.string().min(2),
      email: z.email(),
      role: z.enum(['admin', 'user']),
    });
    const testRoute = createRoute({
      method: 'post',
      path: '/items',
      request: {
        body: { required: true, content: { 'application/json': { schema: BodySchema } } },
      },
      responses: { 200: { description: 'ok' } },
    });
    app.openapi(testRoute, (c) => c.json({ ok: true }, 200));

    // Single missing required field -> top-level message names the field directly
    const missingRes = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', role: 'user' }),
    });
    expect(missingRes.status).toBe(422);
    const missingBody = (await missingRes.json()) as {
      message: string;
      details: { field: string; message: string }[];
    };
    expect(missingBody.message).toBe("Missing required field 'name'");
    expect(missingBody.details).toEqual([{ field: 'name', message: 'This field is required' }]);

    // Single unrecognized field -> names the unexpected field cleanly
    const extraRes = await app.request('/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Budi', email: 'a@example.com', role: 'user', bogus: 1 }),
    });
    expect(extraRes.status).toBe(422);
    const extraBody = (await extraRes.json()) as {
      message: string;
      details: { field: string; message: string }[];
    };
    expect(extraBody.details).toEqual([
      { field: 'bogus', message: "Unknown field 'bogus' is not allowed" },
    ]);

    // Multiple invalid fields -> summarizes field names clearly
    const multiSummary = summarizeValidationIssues([
      { field: 'name', message: 'This field is required' },
      { field: 'email', message: 'Must be a valid email address' },
      { field: 'role', message: 'Must be one of: admin, user' },
      { field: 'phone', message: 'Invalid phone number' },
    ]);
    expect(multiSummary).toBe(
      "Validation failed on 4 fields (name, email, role, and 1 more). Check 'details' for specifics.",
    );

    // RateLimitError includes human-friendly wait duration
    expect(new RateLimitError(45).message).toBe(
      'Too many requests. Please wait 45 seconds before trying again.',
    );
    expect(new RateLimitError(1).message).toBe(
      'Too many requests. Please wait 1 second before trying again.',
    );
  });
});
