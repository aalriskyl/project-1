import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  ClientCursorPageSchema,
  ClientEnvelopeSchema,
  ClientIdParamSchema,
  ClientListEnvelopeSchema,
  CreateClientBodySchema,
  ListAdminClientsQuerySchema,
  ListPublicClientsQuerySchema,
  UpdateClientBodySchema,
} from '@/modules/clients/clients.schema.ts';
import type { ClientsService } from '@/modules/clients/clients.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('clients');

const listPublicClientsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Clients'],
  summary: 'List Active Client Banners',
  description:
    'List active showcase client banners ordered by `sortOrder` ascending (then newest first) for storefront partner/client logo sections.',
  request: {
    query: ListPublicClientsQuerySchema,
  },
  responses: {
    200: {
      description: 'Active client banners',
      content: { 'application/json': { schema: ClientListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminClientsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Clients'],
  summary: 'Admin: List Clients',
  description:
    'List all clients (active and inactive) with cursor or numbered `?page=` pagination, `?status=active|inactive`, and `?q=` name search.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminClientsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin clients list',
      content: { 'application/json': { schema: ClientCursorPageSchema } },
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
      description: 'Invalid pagination or query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminClientByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Clients'],
  summary: 'Admin: Get Client by ID',
  description: 'Fetch any client banner record by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ClientIdParamSchema,
  },
  responses: {
    200: {
      description: 'Client detail',
      content: { 'application/json': { schema: ClientEnvelopeSchema } },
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
      description: 'Client not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createClientRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Clients'],
  summary: 'Admin: Create Client Banner',
  description:
    'Create a client showcase entry with a verified banner image uploaded via `POST /v1/admin/media/upload-url` (`folder: "clients"`).',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateClientBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Client created',
      content: { 'application/json': { schema: ClientEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin privileges required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Referenced media upload has not been verified',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateClientRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Clients'],
  summary: 'Admin: Update Client Banner',
  description:
    'Update client name, banner image URL, website URL, display sort order, or active status (can restore soft-deleted entries with `status: "active"`).',
  security: [{ BearerAuth: [] }],
  request: {
    params: ClientIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateClientBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Client updated',
      content: { 'application/json': { schema: ClientEnvelopeSchema } },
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
      description: 'Client not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Referenced media upload has not been verified',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteClientRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Clients'],
  summary: 'Admin: Delete Client Banner',
  description: 'Soft-delete a client banner entry.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ClientIdParamSchema,
  },
  responses: {
    204: {
      description: 'Client soft-deleted',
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
      description: 'Client not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicClientsRoutes(clientsService: ClientsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', publicCache({ maxAgeSec: 300, sMaxAgeSec: 3600, staleWhileRevalidateSec: 3600 }));

  return router.openapi(listPublicClientsRoute, async (c) => {
    const query = c.req.valid('query');
    const data = await clientsService.listPublicClients(query);
    return c.json(ok(data, 'Clients retrieved successfully'), 200);
  });
}

export function createAdminClientsRoutes(
  clientsService: ClientsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(listAdminClientsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await clientsService.listAdminClients(actor, query);
      return c.json(okPage(page, 'Admin clients retrieved successfully'), 200);
    })
    .openapi(getAdminClientByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await clientsService.getAdminClientById(actor, id);
      return c.json(ok(data, 'Client retrieved successfully'), 200);
    })
    .openapi(createClientRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await clientsService.createClient(actor, body);
      return c.json(ok(data, 'Client created successfully'), 201);
    })
    .openapi(updateClientRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await clientsService.updateClient(actor, id, body);
      return c.json(ok(data, 'Client updated successfully'), 200);
    })
    .openapi(deleteClientRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await clientsService.deleteClient(actor, id);
      return c.body(null, 204);
    });
}
