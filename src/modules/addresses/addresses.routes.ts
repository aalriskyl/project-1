import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import {
  AddressIdParamSchema,
  CreateUserAddressBodySchema,
  UpdateUserAddressBodySchema,
  UserAddressEnvelopeSchema,
  UserAddressListEnvelopeSchema,
} from '@/modules/addresses/addresses.schema.ts';
import type { AddressesService } from '@/modules/addresses/addresses.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('addresses');

const listMyAddressesRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Users'],
  summary: 'List My Saved Addresses',
  description:
    'List all saved shipping addresses for the authenticated user (default address first, max 20).',
  security: [{ BearerAuth: [] }],
  responses: {
    200: {
      description: 'Saved shipping addresses',
      content: { 'application/json': { schema: UserAddressListEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getMyAddressRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Users'],
  summary: 'Get Saved Address by ID',
  description: 'Fetch a single saved shipping address owned by the authenticated user.',
  security: [{ BearerAuth: [] }],
  request: {
    params: AddressIdParamSchema,
  },
  responses: {
    200: {
      description: 'Saved shipping address',
      content: { 'application/json': { schema: UserAddressEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Address not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid address UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createMyAddressRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Users'],
  summary: 'Create Saved Address',
  description:
    'Save a new shipping address with validated Indonesian region codes (dotted or undotted). The first address is automatically set as default.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateUserAddressBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Address created',
      content: { 'application/json': { schema: UserAddressEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Address limit exceeded (max 20)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed or invalid region hierarchy',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateMyAddressRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Users'],
  summary: 'Update Saved Address',
  description:
    'Update fields of a saved shipping address or promote it to default (`isDefault: true`).',
  security: [{ BearerAuth: [] }],
  request: {
    params: AddressIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateUserAddressBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Address updated',
      content: { 'application/json': { schema: UserAddressEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Address not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed or invalid region hierarchy',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteMyAddressRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Users'],
  summary: 'Delete Saved Address',
  description:
    'Delete a saved shipping address owned by the authenticated user. If the default address is deleted, the most recently updated remaining address becomes default.',
  security: [{ BearerAuth: [] }],
  request: {
    params: AddressIdParamSchema,
  },
  responses: {
    204: {
      description: 'Address deleted',
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Address not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid address UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAddressesRoutes(
  addressesService: AddressesService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware);

  return router
    .openapi(listMyAddressesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const data = await addressesService.listMyAddresses(actor);
      return c.json(ok([...data], 'Addresses retrieved successfully'), 200);
    })
    .openapi(createMyAddressRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await addressesService.createMyAddress(actor, body);
      return c.json(ok(data, 'Address created successfully'), 201);
    })
    .openapi(getMyAddressRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await addressesService.getMyAddressById(actor, id);
      return c.json(ok(data, 'Address retrieved successfully'), 200);
    })
    .openapi(updateMyAddressRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await addressesService.updateMyAddress(actor, id, body);
      return c.json(ok(data, 'Address updated successfully'), 200);
    })
    .openapi(deleteMyAddressRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await addressesService.deleteMyAddress(actor, id);
      return c.body(null, 204);
    });
}
