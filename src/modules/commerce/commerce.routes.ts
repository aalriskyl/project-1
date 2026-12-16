import { OpenAPIHono, z } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';
const createRoute = createNamedRoute('commerce');
import { defaultOpenApiHook, ErrorResponseSchema, UnauthorizedError } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '@/types/app.ts';
import type { CommerceService } from '@/modules/commerce/commerce.service.ts';
import type { PaymentProvider } from '@/types/payment.types.ts';
import {
  AddCartItemBodySchema,
  AdminOrderCursorPageSchema,
  AdminOrderEnvelopeSchema,
  ApproveQuoteBodySchema,
  CartLineEnvelopeSchema,
  CartViewEnvelopeSchema,
  CheckoutBodySchema,
  CheckoutResultEnvelopeSchema,
  CreateShippingZoneBodySchema,
  IdempotencyKeyHeaderSchema,
  ListAdminOrdersQuerySchema,
  ListOrdersQuerySchema,
  ListShippingZonesQuerySchema,
  OrderCursorPageSchema,
  OrderEnvelopeSchema,
  ShippingZoneEnvelopeSchema,
  ShippingZoneListEnvelopeSchema,
  UpdateAdminOrderStatusBodySchema,
  UpdateCartItemBodySchema,
  UpdateShippingZoneBodySchema,
} from '@/modules/commerce/commerce.schema.ts';

export function createPublicCommerceRoutes(
  commerceService: CommerceService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
  writeRateLimiter?: MiddlewareHandler<AppEnv>,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  for (const path of ['/cart', '/cart/*', '/checkout', '/orders', '/orders/*']) {
    router.use(path, authMiddleware);
  }
  if (writeRateLimiter !== undefined) {
    router.use('/checkout', writeRateLimiter);
    router.use('/orders/:id/retry-payment', writeRateLimiter);
  }

  const cartRoute = createRoute({
    method: 'get',
    path: '/cart',
    tags: ['Commerce'],
    summary: 'Get current user cart',
    security: [{ BearerAuth: [] }],
    responses: {
      200: {
        description: 'Cart',
        content: { 'application/json': { schema: CartViewEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const addItemRoute = createRoute({
    method: 'post',
    path: '/cart/items',
    tags: ['Commerce'],
    summary: 'Add or update cart item',
    security: [{ BearerAuth: [] }],
    request: {
      body: { required: true, content: { 'application/json': { schema: AddCartItemBodySchema } } },
    },
    responses: {
      200: {
        description: 'Updated cart line',
        content: { 'application/json': { schema: CartLineEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const updateItemRoute = createRoute({
    method: 'patch',
    path: '/cart/items/{productId}',
    tags: ['Commerce'],
    summary: 'Update cart item quantity',
    security: [{ BearerAuth: [] }],
    request: {
      params: z.object({
        productId: z.uuid().openapi({ param: { name: 'productId', in: 'path' } }),
      }),
      body: {
        required: true,
        content: { 'application/json': { schema: UpdateCartItemBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Updated cart line',
        content: { 'application/json': { schema: CartLineEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const removeItemRoute = createRoute({
    method: 'delete',
    path: '/cart/items/{productId}',
    tags: ['Commerce'],
    summary: 'Remove cart item',
    security: [{ BearerAuth: [] }],
    request: {
      params: z.object({
        productId: z.uuid().openapi({ param: { name: 'productId', in: 'path' } }),
      }),
    },
    responses: {
      204: { description: 'Removed' },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const clearCartRoute = createRoute({
    method: 'delete',
    path: '/cart',
    tags: ['Commerce'],
    summary: 'Clear cart',
    security: [{ BearerAuth: [] }],
    responses: {
      204: { description: 'Cleared' },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const listPublicShippingZonesRoute = createRoute({
    method: 'get',
    path: '/shipping/zones',
    tags: ['Commerce'],
    summary: 'List active internal truck delivery zones',
    description:
      'Returns active provinces covered by Tsuzumi internal truck delivery along with flat/per-kg rates and instant-checkout weight caps. Orders outside listed zones automatically route to an admin shipping quote (RFQ); self-pickup ("pickup" / Ambil di Tempat) is always Rp 0.',
    responses: {
      200: {
        description: 'Active shipping zones',
        content: { 'application/json': { schema: ShippingZoneListEnvelopeSchema } },
      },
    },
  });

  const checkoutRoute = createRoute({
    method: 'post',
    path: '/checkout',
    tags: ['Commerce'],
    summary: 'Checkout cart',
    description:
      'Checkout the current user cart. Set `deliveryMethod` to `"pickup"` (Ambil di Tempat, Rp 0 shipping, requires contact name/phone + optional `pickupScheduledAt` and `pickupNotes`) or `"truck_delivery"` (Tsuzumi internal truck fleet; supply `addressId` or `provinceCode` + `shipping*` fields; unlisted provinces or heavy orders automatically route to RFQ quote).',
    security: [{ BearerAuth: [] }],
    request: {
      headers: IdempotencyKeyHeaderSchema,
      body: { required: true, content: { 'application/json': { schema: CheckoutBodySchema } } },
    },
    responses: {
      200: {
        description: 'Checkout result',
        content: { 'application/json': { schema: CheckoutResultEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Saved address not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const listOrdersRoute = createRoute({
    method: 'get',
    path: '/orders',
    tags: ['Commerce'],
    summary: 'List my orders (Daftar Transaksi)',
    description:
      'Cursor-paginated customer orders filtered by UI tab (`all`, `ongoing`, `completed`, `cancelled`) or exact `status`, hydrated with line items and latest payment link.',
    security: [{ BearerAuth: [] }],
    request: { query: ListOrdersQuerySchema },
    responses: {
      200: {
        description: 'Paginated orders',
        content: { 'application/json': { schema: OrderCursorPageSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid query parameters or cursor',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const getOrderRoute = createRoute({
    method: 'get',
    path: '/orders/{id}',
    tags: ['Commerce'],
    summary: 'Get order detail',
    security: [{ BearerAuth: [] }],
    request: { params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }) },
    responses: {
      200: {
        description: 'Order with items and latest payment',
        content: { 'application/json': { schema: OrderEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const cancelOrderRoute = createRoute({
    method: 'post',
    path: '/orders/{id}/cancel',
    tags: ['Commerce'],
    summary: 'Cancel my unpaid order',
    description:
      'Cancels an awaiting_quote or pending_payment order owned by the authenticated user and releases any reserved stock.',
    security: [{ BearerAuth: [] }],
    request: { params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }) },
    responses: {
      200: {
        description: 'Cancelled order',
        content: { 'application/json': { schema: OrderEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Order cannot be cancelled in its current state',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const completeOrderRoute = createRoute({
    method: 'post',
    path: '/orders/{id}/complete',
    tags: ['Commerce'],
    summary: 'Confirm order received',
    description: 'Transitions a shipped order owned by the authenticated user to completed.',
    security: [{ BearerAuth: [] }],
    request: { params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }) },
    responses: {
      200: {
        description: 'Completed order',
        content: { 'application/json': { schema: OrderEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Order is not shipped',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const retryPaymentRoute = createRoute({
    method: 'post',
    path: '/orders/{id}/retry-payment',
    tags: ['Commerce'],
    summary: 'Retry payment for pending order',
    description:
      'Returns 409 `PAYMENT_ATTEMPT_IN_PROGRESS` while another request is already creating the invoice; retry after a short delay.',
    security: [{ BearerAuth: [] }],
    request: { params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }) },
    responses: {
      200: {
        description: 'Checkout result',
        content: { 'application/json': { schema: CheckoutResultEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Conflict',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  return router
    .openapi(listPublicShippingZonesRoute, async (c) => {
      const data = await commerceService.listPublicShippingZones();
      return c.json(ok(data, 'Shipping zones retrieved'), 200);
    })
    .openapi(cartRoute, async (c) => {
      const user = getRequiredUser(c);
      const data = await commerceService.getCart(user.id);
      return c.json(ok(data, 'Cart retrieved'), 200);
    })
    .openapi(addItemRoute, async (c) => {
      const user = getRequiredUser(c);
      const body = c.req.valid('json');
      const line = await commerceService.addToCart(user.id, body.productId, body.quantity);
      return c.json(ok(line, 'Cart updated'), 200);
    })
    .openapi(updateItemRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      const body = c.req.valid('json');
      const line = await commerceService.updateCartItem(user.id, params.productId, body.quantity);
      return c.json(ok(line, 'Cart updated'), 200);
    })
    .openapi(removeItemRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      await commerceService.removeFromCart(user.id, params.productId);
      return c.body(null, 204);
    })
    .openapi(clearCartRoute, async (c) => {
      const user = getRequiredUser(c);
      await commerceService.clearCart(user.id);
      return c.body(null, 204);
    })
    .openapi(checkoutRoute, async (c) => {
      const user = getRequiredUser(c);
      const headers = c.req.valid('header');
      const body = c.req.valid('json');
      const data = await commerceService.createCheckout(user.id, {
        ...body,
        ...(body.customerEmail === undefined && user.email !== null
          ? { customerEmail: user.email }
          : {}),
        idempotencyKey: headers['Idempotency-Key'],
      });
      return c.json(ok(data, 'Checkout created'), 200);
    })
    .openapi(listOrdersRoute, async (c) => {
      const user = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await commerceService.listOrders(user.id, query);
      return c.json(okPage(page, 'Orders retrieved'), 200);
    })
    .openapi(getOrderRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      const data = await commerceService.getOrder(user.id, params.id);
      return c.json(ok(data, 'Order retrieved'), 200);
    })
    .openapi(cancelOrderRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      const data = await commerceService.cancelOrder(user.id, params.id);
      return c.json(ok(data, 'Order cancelled'), 200);
    })
    .openapi(completeOrderRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      const data = await commerceService.completeOrder(user.id, params.id);
      return c.json(ok(data, 'Order completed'), 200);
    })
    .openapi(retryPaymentRoute, async (c) => {
      const user = getRequiredUser(c);
      const params = c.req.valid('param');
      const data = await commerceService.retryPayment(user.id, params.id);
      return c.json(ok(data, 'Payment retried'), 200);
    });
}

export function createAdminCommerceRoutes(
  commerceService: CommerceService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  const adminOrderIdParams = z.object({
    id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }),
  });

  const listAdminOrdersRoute = createRoute({
    method: 'get',
    path: '/orders',
    tags: ['Admin - Commerce'],
    summary: 'Admin: List Orders',
    description:
      'List all customer orders with cursor or numbered `?page=` pagination, `?tab=`, `?status=`, `?checkoutMode=`, `?userId=`, `?q=` search (orderNumber, recipient, phone, trackingNumber, customer email/name), and date range filters.',
    security: [{ BearerAuth: [] }],
    request: {
      query: ListAdminOrdersQuerySchema,
    },
    responses: {
      200: {
        description: 'Paginated admin orders list',
        content: { 'application/json': { schema: AdminOrderCursorPageSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid query parameters',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const getAdminOrderRoute = createRoute({
    method: 'get',
    path: '/orders/{id}',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Get Order by ID',
    description:
      'Fetch full order detail including customer summary, snapshot items, latest payment transaction, and shipping/tracking fields.',
    security: [{ BearerAuth: [] }],
    request: {
      params: adminOrderIdParams,
    },
    responses: {
      200: {
        description: 'Order detail',
        content: { 'application/json': { schema: AdminOrderEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Order not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid order UUID',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const updateAdminOrderStatusRoute = createRoute({
    method: 'patch',
    path: '/orders/{id}/status',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Update Order Status & Tracking',
    description:
      'Advance order fulfillment lifecycle (`paid` -> `processing` -> `shipped` -> `completed`, or `cancelled` with automatic stock release). For `truck_delivery` orders, `shippingCourier` (e.g. truck plate / driver) is required when marking `shipped`. For `pickup` (Ambil di Tempat) orders, `paid`/`processing` can transition directly to `completed` once collected, and `shippingCourier` defaults to `"Ambil di Tempat"` if marked `shipped`.',
    security: [{ BearerAuth: [] }],
    request: {
      params: adminOrderIdParams,
      body: {
        required: true,
        content: { 'application/json': { schema: UpdateAdminOrderStatusBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Order status and tracking updated',
        content: { 'application/json': { schema: AdminOrderEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Order not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Invalid order state transition',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed (e.g. missing shippingCourier when shipping)',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const approveQuoteRoute = createRoute({
    method: 'patch',
    path: '/orders/{id}/quote',
    tags: ['Admin - Commerce'],
    summary: 'Approve quote and invoice',
    security: [{ BearerAuth: [] }],
    request: {
      params: adminOrderIdParams,
      body: { required: true, content: { 'application/json': { schema: ApproveQuoteBodySchema } } },
    },
    responses: {
      200: {
        description: 'Checkout result',
        content: { 'application/json': { schema: CheckoutResultEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const listAdminShippingZonesRoute = createRoute({
    method: 'get',
    path: '/shipping-zones',
    tags: ['Admin - Commerce'],
    summary: 'Admin: List Shipping Zones',
    description:
      'List all internal truck delivery shipping zones (active and inactive) with optional `?isActive=` and `?q=` filters.',
    security: [{ BearerAuth: [] }],
    request: {
      query: ListShippingZonesQuerySchema,
    },
    responses: {
      200: {
        description: 'Shipping zones list',
        content: { 'application/json': { schema: ShippingZoneListEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid query parameters',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const createShippingZoneRoute = createRoute({
    method: 'post',
    path: '/shipping-zones',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Create Shipping Zone',
    description:
      'Create an internal truck delivery rate zone for a 2-digit Indonesian province code.',
    security: [{ BearerAuth: [] }],
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: CreateShippingZoneBodySchema } },
      },
    },
    responses: {
      201: {
        description: 'Shipping zone created',
        content: { 'application/json': { schema: ShippingZoneEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Shipping zone for this province already exists',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const updateShippingZoneRoute = createRoute({
    method: 'patch',
    path: '/shipping-zones/{id}',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Update Shipping Zone',
    description:
      'Update internal truck delivery rates, weight cap, province code, or active status.',
    security: [{ BearerAuth: [] }],
    request: {
      params: adminOrderIdParams,
      body: {
        required: true,
        content: { 'application/json': { schema: UpdateShippingZoneBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Shipping zone updated',
        content: { 'application/json': { schema: ShippingZoneEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Shipping zone not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      409: {
        description: 'Shipping zone for this province already exists',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Validation failed',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const deleteShippingZoneRoute = createRoute({
    method: 'delete',
    path: '/shipping-zones/{id}',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Delete Shipping Zone',
    description:
      'Delete an internal truck shipping zone. Historical orders keep their recorded shipping fee and have `shippingZoneId` set to null.',
    security: [{ BearerAuth: [] }],
    request: {
      params: adminOrderIdParams,
    },
    responses: {
      204: { description: 'Shipping zone deleted' },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Shipping zone not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid UUID',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  const getAdminShippingZoneRoute = createRoute({
    method: 'get',
    path: '/shipping-zones/{id}',
    tags: ['Admin - Commerce'],
    summary: 'Admin: Get shipping zone by ID',
    description: 'Fetch a single internal truck delivery shipping zone by UUID.',
    security: [{ BearerAuth: [] }],
    request: {
      params: z.object({ id: z.uuid().openapi({ param: { name: 'id', in: 'path' } }) }),
    },
    responses: {
      200: {
        description: 'Shipping zone detail',
        content: { 'application/json': { schema: ShippingZoneEnvelopeSchema } },
      },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      403: {
        description: 'Forbidden',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      404: {
        description: 'Shipping zone not found',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
      422: {
        description: 'Invalid UUID',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });

  return router
    .openapi(listAdminOrdersRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await commerceService.listAdminOrders(actor, query);
      return c.json(okPage(page, 'Orders retrieved successfully'), 200);
    })
    .openapi(getAdminOrderRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await commerceService.getAdminOrder(actor, id);
      return c.json(ok(data, 'Order retrieved successfully'), 200);
    })
    .openapi(updateAdminOrderStatusRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await commerceService.updateAdminOrderStatus(actor, id, body);
      return c.json(ok(data, 'Order status updated successfully'), 200);
    })
    .openapi(approveQuoteRoute, async (c) => {
      const actor = getRequiredUser(c);
      const params = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await commerceService.approveQuote(actor, params.id, body);
      return c.json(ok(data, 'Quote approved'), 200);
    })
    .openapi(listAdminShippingZonesRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const data = await commerceService.listAdminShippingZones(actor, query);
      return c.json(ok(data, 'Shipping zones retrieved successfully'), 200);
    })
    .openapi(getAdminShippingZoneRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await commerceService.getAdminShippingZoneById(actor, id);
      return c.json(ok(data, 'Shipping zone retrieved successfully'), 200);
    })
    .openapi(createShippingZoneRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await commerceService.createShippingZone(actor, body);
      return c.json(ok(data, 'Shipping zone created successfully'), 201);
    })
    .openapi(updateShippingZoneRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await commerceService.updateShippingZone(actor, id, body);
      return c.json(ok(data, 'Shipping zone updated successfully'), 200);
    })
    .openapi(deleteShippingZoneRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await commerceService.deleteShippingZone(actor, id);
      return c.body(null, 204);
    });
}

export function createCommerceWebhookRoutes(
  commerceService: CommerceService,
  paymentProvider: PaymentProvider,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  const webhookRoute = createRoute({
    method: 'post',
    path: '/webhooks/payments',
    tags: ['Commerce'],
    summary: 'Payment webhook',
    description:
      'Gateway callback. Paper.id authenticates with the `X-Paper-Webhook-Token` header or a `?token=` query parameter. Returns 503 when the gateway cannot confirm the payment, so the callback should be retried.',
    request: { body: { required: true, content: { 'application/json': { schema: z.unknown() } } } },
    responses: {
      200: { description: 'Acknowledged' },
      401: {
        description: 'Unauthorized',
        content: { 'application/json': { schema: ErrorResponseSchema } },
      },
    },
  });
  return router.openapi(webhookRoute, async (c) => {
    const raw = await c.req.text();
    const event = await paymentProvider.verifyWebhook(c.req.raw.headers, raw, c.req.url);
    if (event === null) {
      throw new UnauthorizedError('Invalid payment webhook signature or payload', 'UNAUTHORIZED');
    }
    if (event.type === 'ignored') {
      return c.json(ok({ received: true, ignored: true }, 'Webhook acknowledged (ignored)'), 200);
    }
    await commerceService.processWebhook(event);
    return c.json(ok({ received: true }, 'Webhook processed'), 200);
  });
}
