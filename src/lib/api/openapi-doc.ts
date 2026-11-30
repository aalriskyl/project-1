import { z } from 'zod';

const OperationSchema = z
  .object({
    responses: z.record(z.string(), z.unknown()).optional(),
    security: z.array(z.unknown()).optional(),
  })
  .passthrough();

const DocumentSchema = z
  .object({
    paths: z.record(z.string(), z.record(z.string(), OperationSchema)),
  })
  .passthrough();

const ErrorResponse = {
  description: 'Request rejected',
  content: {
    'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } },
  },
} as const;

const RATE_LIMITED = {
  ...ErrorResponse,
  description: 'Rate limit exceeded',
};

const FORBIDDEN = {
  ...ErrorResponse,
  description: 'Insufficient privileges or inactive account',
};

const PAYLOAD_TOO_LARGE = {
  ...ErrorResponse,
  description: 'Request body exceeds the configured limit',
};

const SERVICE_UNAVAILABLE = {
  ...ErrorResponse,
  description: 'Request timed out or a required dependency is unavailable',
};

/**
 * Error responses that are produced by middleware, not by individual handlers.
 * Applying them once keeps the generated spec honest without repeating them in
 * every route definition.
 */
export function withMiddlewareErrorResponses(spec: unknown): unknown {
  const document = DocumentSchema.parse(spec);
  for (const [path, methods] of Object.entries(document.paths)) {
    if (path === '/health' || path === '/ready') continue;
    const operations = document.paths[path];
    if (operations === undefined) continue;
    for (const [method, operation] of Object.entries(methods)) {
      const responses = { ...(operation.responses ?? {}) };
      if (responses['429'] === undefined) responses['429'] = RATE_LIMITED;
      if (responses['413'] === undefined) responses['413'] = PAYLOAD_TOO_LARGE;
      if (responses['503'] === undefined) responses['503'] = SERVICE_UNAVAILABLE;
      if (operation.security !== undefined && responses['403'] === undefined) {
        responses['403'] = FORBIDDEN;
      }
      operations[method] = { ...operation, responses };
    }
  }
  return document;
}
