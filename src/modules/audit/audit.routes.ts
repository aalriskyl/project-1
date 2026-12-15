import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import {
  AuditLogCursorPageSchema,
  AuditLogEnvelopeSchema,
  AuditLogIdParamSchema,
  ListAuditLogsQuerySchema,
} from '@/modules/audit/audit.schema.ts';
import type { AuditService } from '@/modules/audit/audit.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('audit');

const listAuditLogsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Audit Logs'],
  summary: 'Admin: List Audit Logs',
  description:
    'List append-only admin CRUD activity logs with actor info, field-level diffs, and filters (supports cursor and page pagination).',
  security: [{ BearerAuth: [] }],
  request: { query: ListAuditLogsQuerySchema },
  responses: {
    200: {
      description: 'Paginated audit log entries',
      content: { 'application/json': { schema: AuditLogCursorPageSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAuditLogRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Audit Logs'],
  summary: 'Admin: Get Audit Log By ID',
  description: 'Retrieve a single admin audit log entry by UUID.',
  security: [{ BearerAuth: [] }],
  request: { params: AuditLogIdParamSchema },
  responses: {
    200: {
      description: 'Audit log detail',
      content: { 'application/json': { schema: AuditLogEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Audit log entry not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAdminAuditRoutes(
  auditService: AuditService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(listAuditLogsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await auditService.listAuditLogs(actor, query);
      return c.json(okPage(page, 'Audit logs retrieved successfully'), 200);
    })
    .openapi(getAuditLogRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await auditService.getAuditLogById(actor, id);
      return c.json(ok(data, 'Audit log retrieved successfully'), 200);
    });
}
