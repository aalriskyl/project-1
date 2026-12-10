import { OpenAPIHono, z } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';

const createRoute = createNamedRoute('inquiries');
import {
  BulkDeleteBodySchema,
  BulkDeleteEnvelopeSchema,
  BulkUpdateEnvelopeSchema,
} from '@/lib/api/bulk.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import type { MiddlewareHandler } from 'hono';
import {
  BulkUpdateInquiriesBodySchema,
  CreateAdminInquiryBodySchema,
  CreateInquiryBodySchema,
  CreateInquiryHeadersSchema,
  CreateSalesInquiryBodySchema,
  CreateSalesInquiryHeadersSchema,
  InquiryDetailEnvelopeSchema,
  InquiryEnvelopeSchema,
  InquiryCursorPageSchema,
  ListAdminInquiriesQuerySchema,
  SalesInquiryEnvelopeSchema,
  UpdateInquiryStatusBodySchema,
} from '@/modules/inquiries/inquiries.schema.ts';
import type { InquiriesService } from '@/modules/inquiries/inquiries.service.ts';
import type { AppEnv } from '@/types/app.ts';

const createInquiryRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Inquiries'],
  summary: 'Submit a quote / pre-order request',
  description:
    'Public RFQ submission. Requires an Idempotency-Key header; retries with the same key return the original receipt.',
  request: {
    headers: CreateInquiryHeadersSchema,
    body: { required: true, content: { 'application/json': { schema: CreateInquiryBodySchema } } },
  },
  responses: {
    201: {
      description: 'Inquiry stored',
      content: { 'application/json': { schema: InquiryEnvelopeSchema } },
    },
    400: {
      description: 'Malformed request payload',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Referenced product is not active',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Idempotency-Key reused with a different request body',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createSalesInquiryRoute = createRoute({
  method: 'post',
  path: '/sales',
  tags: ['Inquiries'],
  summary: 'Submit a customer-to-sales product inquiry',
  description:
    'Public customer-to-sales inquiry for a specific product. Requires productId, name, email, and phone; snapshots full product details (specs, SKU, pricing, image), notifies sales via email, and returns the detailed product receipt.',
  request: {
    headers: CreateSalesInquiryHeadersSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: CreateSalesInquiryBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Sales inquiry stored with detailed product snapshot',
      content: { 'application/json': { schema: SalesInquiryEnvelopeSchema } },
    },
    400: {
      description: 'Malformed request payload',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Referenced product is not active',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Idempotency-Key reused with a different request body',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createAdminInquiryRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Create Inquiry',
  description:
    'Admin creates an inquiry on behalf of sales with `salesName` (defaults to admin displayName), generating `PEN-[SALESNAME]-[DDMMYYYY]-[4NUMBER]`.',
  security: [{ BearerAuth: [] }],
  request: {
    headers: CreateSalesInquiryHeadersSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: CreateAdminInquiryBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Inquiry created',
      content: { 'application/json': { schema: InquiryDetailEnvelopeSchema } },
    },
    400: {
      description: 'Malformed request payload',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Referenced product is not active',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Idempotency-Key reused with a different request body',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminInquiriesRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: List Inquiries',
  description:
    'List pre-order/RFQ inquiries with cursor or numbered `?page=` pagination, `?status=`, `?productId=`, and `?createdFrom=` / `?createdTo=` date range filters.',
  security: [{ BearerAuth: [] }],
  request: { query: ListAdminInquiriesQuerySchema },
  responses: {
    200: {
      description: 'Paginated inquiry queue',
      content: { 'application/json': { schema: InquiryCursorPageSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid pagination or filter parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const InquiryIdParamSchema = z.object({
  id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
});

const getAdminInquiryByIdRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Get Inquiry by ID',
  description:
    'Fetch a single inquiry with full contact details and snapshotted product items (quantities, specifications, and prices).',
  security: [{ BearerAuth: [] }],
  request: {
    params: InquiryIdParamSchema,
  },
  responses: {
    200: {
      description: 'Inquiry detail',
      content: {
        'application/json': { schema: InquiryDetailEnvelopeSchema },
      },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Inquiry not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid inquiry UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateInquiryStatusRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Update Inquiry Status',
  security: [{ BearerAuth: [] }],
  request: {
    params: InquiryIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateInquiryStatusBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated inquiry',
      content: {
        'application/json': { schema: InquiryDetailEnvelopeSchema },
      },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Inquiry not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteAdminInquiryRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Delete Inquiry',
  description: 'Delete a single inquiry by UUID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: InquiryIdParamSchema,
  },
  responses: {
    204: {
      description: 'Inquiry deleted',
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'Inquiry not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid inquiry UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkUpdateInquiriesRoute = createRoute({
  method: 'patch',
  path: '/bulk',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Bulk Update Inquiry Status',
  description:
    'Atomically update workflow `status` (`new` | `contacted` | `closed`) on up to 100 inquiries in a single transaction.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkUpdateInquiriesBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Inquiries updated',
      content: { 'application/json': { schema: BulkUpdateEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'One or more inquiries not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkDeleteInquiriesRoute = createRoute({
  method: 'post',
  path: '/bulk-delete',
  tags: ['Admin - Inquiries'],
  summary: 'Admin: Bulk Delete Inquiries',
  description: 'Atomically delete up to 100 inquiries in a single transaction.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkDeleteBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Inquiries deleted',
      content: { 'application/json': { schema: BulkDeleteEnvelopeSchema } },
    },
    401: {
      description: 'Missing or invalid access token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Admin role required',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'One or more inquiries not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicInquiriesRoutes(
  inquiriesService: InquiriesService,
  rateLimiter: MiddlewareHandler<AppEnv>,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', rateLimiter);
  return router
    .openapi(createInquiryRoute, async (c) => {
      const headers = c.req.valid('header');
      const data = await inquiriesService.submit(c.req.valid('json'), headers['Idempotency-Key']);
      return c.json(ok(data, 'Inquiry submitted successfully'), 201);
    })
    .openapi(createSalesInquiryRoute, async (c) => {
      const headers = c.req.valid('header');
      const data = await inquiriesService.submitSalesInquiry(
        c.req.valid('json'),
        headers['Idempotency-Key'],
      );
      return c.json(ok(data, 'Sales inquiry submitted successfully'), 201);
    });
}

export function createAdminInquiriesRoutes(
  inquiriesService: InquiriesService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  // Static segments (/bulk, /bulk-delete) MUST be registered before /{id}.
  return router
    .openapi(createAdminInquiryRoute, async (c) => {
      const actor = getRequiredUser(c);
      const headers = c.req.valid('header');
      const data = await inquiriesService.createAdmin(
        actor,
        c.req.valid('json'),
        headers['Idempotency-Key'],
      );
      return c.json(ok(data, 'Inquiry created successfully'), 201);
    })
    .openapi(listAdminInquiriesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const page = await inquiriesService.listAdmin(actor, c.req.valid('query'));
      return c.json(okPage(page, 'Inquiries retrieved successfully'), 200);
    })
    .openapi(bulkUpdateInquiriesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const data = await inquiriesService.bulkUpdateStatus(actor, c.req.valid('json'));
      return c.json(ok(data, 'Inquiries updated successfully'), 200);
    })
    .openapi(bulkDeleteInquiriesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const data = await inquiriesService.bulkDelete(actor, c.req.valid('json'));
      return c.json(ok(data, 'Inquiries deleted successfully'), 200);
    })
    .openapi(getAdminInquiryByIdRoute, async (c) => {
      const actor = getRequiredUser(c);
      const data = await inquiriesService.getAdminById(actor, c.req.valid('param').id);
      return c.json(ok(data, 'Inquiry retrieved successfully'), 200);
    })
    .openapi(updateInquiryStatusRoute, async (c) => {
      const actor = getRequiredUser(c);
      const data = await inquiriesService.updateStatus(
        actor,
        c.req.valid('param').id,
        c.req.valid('json'),
      );
      return c.json(ok(data, 'Inquiry status updated'), 200);
    })
    .openapi(deleteAdminInquiryRoute, async (c) => {
      const actor = getRequiredUser(c);
      await inquiriesService.deleteById(actor, c.req.valid('param').id);
      return c.body(null, 204);
    });
}
