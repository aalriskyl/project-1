import { z } from '@hono/zod-openapi';
import type { CursorPage } from '@/lib/api/pagination.ts';

/**
 * Wraps any data payload schema in the standard JSON API success envelope:
 * `{ success: true, message: "...", data: ... }`.
 */
export function createSuccessEnvelopeSchema<T extends z.ZodType>(
  dataSchema: T,
  schemaName: string,
) {
  return z
    .object({
      success: z.literal(true),
      message: z.string().optional().openapi({
        deprecated: true,
        description: 'Human-readable summary; prefer the HTTP status',
      }),
      data: dataSchema,
    })
    .openapi(schemaName);
}

/**
 * Optional admin-only actor tracking fields (`createdBy`, `updatedBy`).
 * Populated on admin responses and stripped automatically by `publicView()` on public routes.
 */
export const AdminActorResponseFields = {
  createdBy: z.uuid().nullable().optional(),
  updatedBy: z.uuid().nullable().optional(),
} as const;

/**
 * Removes admin-only audit/soft-delete metadata (`deletedAt`, `createdBy`, `updatedBy`)
 * from a public-facing object. Admin payloads keep them so records remain inspectable.
 */
export function publicView<
  T extends {
    readonly deletedAt?: unknown;
    readonly createdBy?: unknown;
    readonly updatedBy?: unknown;
  },
>(value: T): Omit<T, 'deletedAt' | 'createdBy' | 'updatedBy'> {
  const { deletedAt: _deletedAt, createdBy: _createdBy, updatedBy: _updatedBy, ...rest } = value;
  return rest;
}

/**
 * Builds a standard success response payload.
 */
export function ok<T>(data: T, message: string) {
  return {
    success: true as const,
    message,
    data,
  };
}

/**
 * Builds a standard cursor-paginated success response payload.
 */
export function okPage<T>(page: CursorPage<T>, message: string) {
  return {
    success: true as const,
    message,
    data: [...page.data],
    meta: page.meta,
  };
}
