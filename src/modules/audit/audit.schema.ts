import { z } from '@hono/zod-openapi';
import {
  AdminPaginationQuerySchema,
  CreatedFromQuerySchema,
  CreatedToQuerySchema,
  createCursorPageSchema,
} from '@/lib/api/pagination.ts';
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import { SearchQueryParamSchema } from '@/lib/api/search.ts';
import { AUDIT_ACTIONS, AUDIT_RESOURCES } from '@/types/audit.types.ts';

export const AuditResourceSchema = z.enum(AUDIT_RESOURCES);
export const AuditActionSchema = z.enum(AUDIT_ACTIONS);

const AuditFieldDiffSchema = z.object({
  from: z.unknown(),
  to: z.unknown(),
});

export const AuditLogActorSchema = z
  .object({
    id: z.uuid().nullable(),
    email: z.string().nullable(),
    name: z.string().nullable(),
  })
  .openapi('AuditLogActor');

export const AuditLogSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000901' }),
    actor: AuditLogActorSchema,
    action: AuditActionSchema.openapi({ example: 'update' }),
    resource: AuditResourceSchema.openapi({ example: 'products' }),
    resourceId: z.uuid().nullable(),
    resourceLabel: z.string().nullable().openapi({ example: 'Genset 30 kVA Silent' }),
    changes: z.record(z.string(), AuditFieldDiffSchema).nullable(),
    metadata: z.record(z.string(), z.unknown()).nullable(),
    requestId: z.string().nullable(),
    ipAddress: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .openapi('AuditLog');

export type PublicAuditLog = z.infer<typeof AuditLogSchema>;

export const AuditLogEnvelopeSchema = createSuccessEnvelopeSchema(
  AuditLogSchema,
  'AuditLogEnvelope',
);

export const AuditLogCursorPageSchema = createCursorPageSchema(
  AuditLogSchema,
  'AuditLogCursorPage',
);

export const AuditLogIdParamSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

export const ListAuditLogsQuerySchema = AdminPaginationQuerySchema.extend({
  resource: AuditResourceSchema.optional().openapi({
    param: { name: 'resource', in: 'query' },
    description: 'Filter audit logs by resource module',
  }),
  resourceId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'resourceId', in: 'query' },
      description: 'Filter audit logs by target entity UUID',
    }),
  action: AuditActionSchema.optional().openapi({
    param: { name: 'action', in: 'query' },
    description: 'Filter audit logs by action type',
  }),
  actorId: z
    .uuid()
    .optional()
    .openapi({
      param: { name: 'actorId', in: 'query' },
      description: 'Filter audit logs by admin actor UUID',
    }),
  q: SearchQueryParamSchema,
  createdFrom: CreatedFromQuerySchema,
  createdTo: CreatedToQuerySchema,
});

export type ListAuditLogsQuery = z.infer<typeof ListAuditLogsQuerySchema>;
