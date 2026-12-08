import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  CreateVoucherBodySchema,
  ListAdminVouchersQuerySchema,
  ListPublicVouchersQuerySchema,
  UpdateVoucherBodySchema,
  ValidateVoucherBodySchema,
  VoucherCursorPageSchema,
  VoucherEnvelopeSchema,
  VoucherIdParamSchema,
  VoucherListEnvelopeSchema,
  VoucherValidationEnvelopeSchema,
} from '@/modules/vouchers/vouchers.schema.ts';
import type { VouchersService } from '@/modules/vouchers/vouchers.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createRoute = createNamedRoute('vouchers');

const listPublicVouchersRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Vouchers'],
  summary: 'List Active Public Vouchers',
  description:
    'List currently active, non-expired, non-exhausted promotional vouchers for storefront banners and checkout selection. Optionally filter by `?productId=` (returns matching product-scoped vouchers plus global vouchers).',
  request: {
    query: ListPublicVouchersQuerySchema,
  },
  responses: {
    200: {
      description: 'Active vouchers list',
      content: { 'application/json': { schema: VoucherListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid query parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const validateVoucherRoute = createRoute({
  method: 'post',
  path: '/validate',
  tags: ['Vouchers'],
  summary: 'Validate Voucher Eligibility & Preview Discount',
  description:
    'Check if a voucher code is valid for the authenticated customer given subtotal, shipping cost, and optional productIds/items for product-scoped vouchers.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ValidateVoucherBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Voucher is eligible and discount preview calculated',
      content: { 'application/json': { schema: VoucherValidationEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Voucher not found or inactive',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation error or voucher ineligible (`VOUCHER_INELIGIBLE`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminVouchersRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Vouchers'],
  summary: 'Admin: List Vouchers',
  description:
    'List vouchers with cursor or numbered `?page=` pagination, `?q=` code/name search, `?status=active|inactive`, `?validity=active|upcoming|expired`, `?freeShipping=true|false`, and `?productId=` wired-product filter.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminVouchersQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin vouchers list',
      content: { 'application/json': { schema: VoucherCursorPageSchema } },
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
      description: 'Invalid pagination or filter parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getAdminVoucherByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Vouchers'],
  summary: 'Admin: Get Voucher by ID',
  description: 'Fetch a single voucher record by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: VoucherIdParamSchema,
  },
  responses: {
    200: {
      description: 'Voucher detail',
      content: { 'application/json': { schema: VoucherEnvelopeSchema } },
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
      description: 'Voucher not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createVoucherRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Vouchers'],
  summary: 'Admin: Create Voucher',
  description:
    'Create a promotional voucher with validity dates, min purchase, optional `productIds` wiring (`[]` = all products), 1x per-customer limit, total usage quota (`maxTotalUses`), fixed/percentage discount, and/or Free Ongkir.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateVoucherBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Voucher created',
      content: { 'application/json': { schema: VoucherEnvelopeSchema } },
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
      description: 'Voucher code already exists (`VOUCHER_CODE_ALREADY_EXISTS`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateVoucherRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Vouchers'],
  summary: 'Admin: Update Voucher',
  description:
    'Update voucher conditions, benefits, validity dates, or active status (can restore soft-deleted vouchers with `status: "active"`).',
  security: [{ BearerAuth: [] }],
  request: {
    params: VoucherIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateVoucherBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Voucher updated',
      content: { 'application/json': { schema: VoucherEnvelopeSchema } },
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
      description: 'Voucher not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Voucher code already exists (`VOUCHER_CODE_ALREADY_EXISTS`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteVoucherRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Vouchers'],
  summary: 'Admin: Delete Voucher',
  description: 'Soft-delete a voucher.',
  security: [{ BearerAuth: [] }],
  request: {
    params: VoucherIdParamSchema,
  },
  responses: {
    204: {
      description: 'Voucher soft-deleted',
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
      description: 'Voucher not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicVouchersRoutes(
  vouchersService: VouchersService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
  rateLimiter?: MiddlewareHandler<AppEnv>,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('/', publicCache({ maxAgeSec: 60, sMaxAgeSec: 120, staleWhileRevalidateSec: 300 }));
  if (rateLimiter !== undefined) {
    router.use('/validate', rateLimiter);
  }
  router.use('/validate', authMiddleware);

  return router
    .openapi(listPublicVouchersRoute, async (c) => {
      const query = c.req.valid('query');
      const data = await vouchersService.listPublicVouchers(query);
      return c.json(ok(data, 'Active vouchers retrieved successfully'), 200);
    })
    .openapi(validateVoucherRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await vouchersService.validateVoucher(actor, body);
      return c.json(ok(data, 'Voucher is valid'), 200);
    });
}

export function createAdminVouchersRoutes(
  vouchersService: VouchersService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  return router
    .openapi(listAdminVouchersRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await vouchersService.listAdminVouchers(actor, query);
      return c.json(okPage(page, 'Admin vouchers retrieved successfully'), 200);
    })
    .openapi(getAdminVoucherByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await vouchersService.getAdminVoucherById(actor, id);
      return c.json(ok(data, 'Voucher retrieved successfully'), 200);
    })
    .openapi(createVoucherRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await vouchersService.createVoucher(actor, body);
      return c.json(ok(data, 'Voucher created successfully'), 201);
    })
    .openapi(updateVoucherRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await vouchersService.updateVoucher(actor, id, body);
      return c.json(ok(data, 'Voucher updated successfully'), 200);
    })
    .openapi(deleteVoucherRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await vouchersService.deleteVoucher(actor, id);
      return c.body(null, 204);
    });
}
