import { OpenAPIHono } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';

const createRoute = createNamedRoute('products');
import type { MiddlewareHandler } from 'hono';
import {
  BulkDeleteBodySchema,
  BulkDeleteEnvelopeSchema,
  BulkUpdateEnvelopeSchema,
} from '@/lib/api/bulk.ts';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok, okPage } from '@/lib/api/response.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';
import { requireAdmin } from '@/middlewares/auth/authorize.ts';
import { publicCache } from '@/middlewares/cache/cache-control.ts';
import {
  BulkUpdateProductsBodySchema,
  COMPARE_SLUGS_REMOVAL_DATE,
  COMPARE_SLUGS_SUNSET_HTTP_DATE,
  CompareProductsEnvelopeSchema,
  CompareProductsQuerySchema,
  CreateProductBodySchema,
  GetProductDetailQuerySchema,
  ListAdminProductsQuerySchema,
  ListProductSparepartsQuerySchema,
  ListProductsQuerySchema,
  ProductCardListEnvelopeSchema,
  ProductCursorPageSchema,
  ProductDetailEnvelopeSchema,
  ProductIdParamSchema,
  ProductSelectListEnvelopeSchema,
  ProductSlugParamSchema,
  ProductSparepartsListEnvelopeSchema,
  RecommendationsQuerySchema,
  ReplaceSparepartsBodySchema,
  SelectProductsQuerySchema,
  SparepartCursorPageSchema,
  UpdateProductBodySchema,
} from '@/modules/products/products.schema.ts';
import type { ProductsService } from '@/modules/products/products.service.ts';
import type { AppEnv } from '@/types/app.ts';

const productPublicCache = publicCache({
  maxAgeSec: 60,
  sMaxAgeSec: 300,
  staleWhileRevalidateSec: 300,
});

const listProductsRoute = createRoute({
  method: 'get',
  path: '/',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'List Products',
  description:
    'List and search active products with cursor or optional numbered `page` (1..200) pagination, sorting (`?sort=newest|price_asc|price_desc|rating_desc|relevance`), category (`categorySlug` or `categoryId`), multi-brand (`brandSlug=perkins,cummins`), price/stock/rating filters, dynamic JSONB `specs` filters (`?specs=rated_power_kva:gte:30,silent_canopy:eq:true`), and `?q=` fuzzy search. `relevance` requires `?q=` and is the default when `?q=` is present.',
  request: {
    query: ListProductsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated product cards (cursor or offset mode)',
      content: { 'application/json': { schema: ProductCursorPageSchema } },
    },
    422: {
      description: 'Invalid filter or pagination parameters',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const selectProductsRoute = createRoute({
  method: 'get',
  path: '/select',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'Select Products (Dropdown)',
  description:
    'Lightweight unpaginated list of active products (`{ id, name }`) for UI select dropdowns. Supports optional `?type=`, `?categoryId=`, and `?q=` filters.',
  request: {
    query: SelectProductsQuerySchema,
  },
  responses: {
    200: {
      description: 'Lightweight product select options',
      content: { 'application/json': { schema: ProductSelectListEnvelopeSchema } },
    },
    422: {
      description: 'Invalid filter query parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const compareProductsRoute = createRoute({
  method: 'get',
  path: '/compare',
  tags: ['Products'],
  summary: 'Compare Products',
  description: `Compare 2 to 4 active products in a single batched query with aligned \`specSchema\` rows. Prefer \`?ids=\`; \`?slugs=\` is deprecated and will be removed after ${COMPARE_SLUGS_REMOVAL_DATE}.`,
  middleware: [
    productPublicCache,
    (c, next) => {
      if (c.req.query('slugs') !== undefined) {
        c.header('Deprecation', 'true');
        c.header('Sunset', COMPARE_SLUGS_SUNSET_HTTP_DATE);
      }
      return next();
    },
  ] as const,
  request: {
    query: CompareProductsQuerySchema,
  },
  responses: {
    200: {
      description: 'Aligned specSchema + product details',
      content: { 'application/json': { schema: CompareProductsEnvelopeSchema } },
    },
    422: {
      description:
        'Invalid ids/slugs query parameter, or fewer than 2 matching active products (`COMPARE_PRODUCTS_NOT_FOUND`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const recommendationsRoute = createRoute({
  method: 'get',
  path: '/recommendations',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'Get Product Recommendations',
  description:
    'List recommended and featured products without expensive `ORDER BY RANDOM()` scans.',
  request: {
    query: RecommendationsQuerySchema,
  },
  responses: {
    200: {
      description: 'Recommended product cards',
      content: { 'application/json': { schema: ProductCardListEnvelopeSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listSparepartsRoute = createRoute({
  method: 'get',
  path: '/{id}/spareparts',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'List Product Spare Parts',
  description:
    'List compatible spare parts for an equipment product with cursor pagination and optional `?q=` fuzzy search.',
  request: {
    params: ProductIdParamSchema,
    query: ListProductSparepartsQuerySchema,
  },
  responses: {
    200: {
      description: 'Cursor-paginated spare part cards',
      content: { 'application/json': { schema: SparepartCursorPageSchema } },
    },
    404: {
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid product ID or cursor',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getProductByIdRoute = createRoute({
  method: 'get',
  path: '/by-id/{id}',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'Get Product by ID',
  description:
    'Public product lookup by UUID with media (images & YouTube videos), specs, dimensions, SEO metadata, and compatible `spareparts`.',
  request: { params: ProductIdParamSchema },
  responses: {
    200: {
      description: 'Product detail',
      content: { 'application/json': { schema: ProductDetailEnvelopeSchema } },
    },
    404: {
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid product UUID',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const getProductBySlugRoute = createRoute({
  method: 'get',
  path: '/{slug}',
  middleware: [productPublicCache] as const,
  tags: ['Products'],
  summary: 'Get Product by Slug',
  description:
    'Fetch full product detail by slug (media including YouTube videos, specs, dimensions, SEO metadata, compatible `spareparts` by default, and optional `related` via `?include=related`).',
  request: {
    params: ProductSlugParamSchema,
    query: GetProductDetailQuerySchema,
  },
  responses: {
    200: {
      description: 'Product detail',
      content: { 'application/json': { schema: ProductDetailEnvelopeSchema } },
    },
    404: {
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid slug or include parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const listAdminProductsRoute = createRoute({
  method: 'get',
  path: '/',
  tags: ['Admin - Products'],
  summary: 'Admin: List Products',
  description:
    'List products (active and inactive) with cursor or optional numbered `?page=` pagination, `?status=active|inactive`, and `?q=` fuzzy search.',
  security: [{ BearerAuth: [] }],
  request: {
    query: ListAdminProductsQuerySchema,
  },
  responses: {
    200: {
      description: 'Paginated admin products',
      content: { 'application/json': { schema: ProductCursorPageSchema } },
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

const getAdminProductRoute = createRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Admin - Products'],
  summary: 'Admin: Get Product by ID',
  description: 'Fetch any product (active or inactive) by ID.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ProductIdParamSchema,
  },
  responses: {
    200: {
      description: 'Product detail',
      content: { 'application/json': { schema: ProductDetailEnvelopeSchema } },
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
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const createProductRoute = createRoute({
  method: 'post',
  path: '/',
  tags: ['Admin - Products'],
  summary: 'Admin: Create Product',
  description:
    'Create a product with dynamic `specs` validation against its category `effectiveSpecSchema`.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateProductBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Product created',
      content: { 'application/json': { schema: ProductDetailEnvelopeSchema } },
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
      description: 'Category not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Duplicate slug or SKU',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation or category specSchema check failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const updateProductRoute = createRoute({
  method: 'patch',
  path: '/{id}',
  tags: ['Admin - Products'],
  summary: 'Admin: Update Product',
  description: 'Update product pricing, stock, media, specs, or SEO fields.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ProductIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateProductBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Product updated',
      content: { 'application/json': { schema: ProductDetailEnvelopeSchema } },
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
      description: 'Product or category not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Duplicate slug or SKU',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation or category specSchema check failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const deleteProductRoute = createRoute({
  method: 'delete',
  path: '/{id}',
  tags: ['Admin - Products'],
  summary: 'Admin: Delete Product',
  description: 'Soft-delete a product.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ProductIdParamSchema,
  },
  responses: {
    204: {
      description: 'Product soft-deleted',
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
      description: 'Product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Invalid UUID path parameter',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkUpdateProductsRoute = createRoute({
  method: 'patch',
  path: '/bulk',
  tags: ['Admin - Products'],
  summary: 'Admin: Bulk Update Products',
  description:
    'Atomically update shared fields (`status`, `categoryId`, `brandSlug`, `productType`, `isFeatured`, `requiresQuote`) on up to 100 products in a single transaction.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkUpdateProductsBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Products updated',
      content: { 'application/json': { schema: BulkUpdateEnvelopeSchema } },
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
      description: 'One or more products (or target category) not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation or category specSchema check failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const bulkDeleteProductsRoute = createRoute({
  method: 'post',
  path: '/bulk-delete',
  tags: ['Admin - Products'],
  summary: 'Admin: Bulk Delete Products',
  description: 'Atomically soft-delete up to 100 products in a single transaction.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkDeleteBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Products soft-deleted',
      content: { 'application/json': { schema: BulkDeleteEnvelopeSchema } },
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
      description: 'One or more products not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const replaceSparepartsRoute = createRoute({
  method: 'put',
  path: '/{id}/spareparts',
  tags: ['Admin - Products'],
  summary: 'Admin: Replace Product Spare Parts',
  description: 'Atomically replace compatible spare-part links for a parent equipment product.',
  security: [{ BearerAuth: [] }],
  request: {
    params: ProductIdParamSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: ReplaceSparepartsBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated spare-part links',
      content: {
        'application/json': {
          schema: ProductSparepartsListEnvelopeSchema,
        },
      },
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
      description: 'Parent or spare part product not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Self-link or duplicate sparepartProductId',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createPublicProductsRoutes(productsService: ProductsService) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  // Public cache is attached per-route above so sibling `/products/{id}/reviews*`
  // routes mounted on the same prefix do not execute publicCache twice.
  // Static segments (/select, /compare, /recommendations) MUST be registered before /{slug}.
  return router
    .openapi(listProductsRoute, async (c) => {
      const query = c.req.valid('query');
      const page = await productsService.listPublicProducts(query);
      return c.json(okPage(page, 'Products retrieved successfully'), 200);
    })
    .openapi(selectProductsRoute, async (c) => {
      const query = c.req.valid('query');
      const data = await productsService.selectPublicProducts(query);
      return c.json(ok([...data], 'Product select options retrieved successfully'), 200);
    })
    .openapi(compareProductsRoute, async (c) => {
      const query = c.req.valid('query');
      const result = await productsService.compareProducts(query);
      return c.json(
        ok(
          {
            specSchema: [...result.specSchema],
            products: [...result.products],
          },
          'Product comparison retrieved successfully',
        ),
        200,
      );
    })
    .openapi(recommendationsRoute, async (c) => {
      const query = c.req.valid('query');
      const data = await productsService.listRecommendations(query);
      return c.json(ok([...data], 'Product recommendations retrieved successfully'), 200);
    })
    .openapi(listSparepartsRoute, async (c) => {
      const { id } = c.req.valid('param');
      const query = c.req.valid('query');
      const page = await productsService.listProductSpareparts(id, query);
      return c.json(okPage(page, 'Product spare parts retrieved successfully'), 200);
    })
    .openapi(getProductByIdRoute, async (c) => {
      const data = await productsService.getPublicProductById(c.req.valid('param').id);
      return c.json(ok(data, 'Product retrieved successfully'), 200);
    })
    .openapi(getProductBySlugRoute, async (c) => {
      const { slug } = c.req.valid('param');
      const query = c.req.valid('query');
      const data = await productsService.getPublicProductBySlug(slug, query);
      return c.json(ok(data, 'Product retrieved successfully'), 200);
    });
}

export function createAdminProductsRoutes(
  productsService: ProductsService,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', authMiddleware);
  router.use('*', requireAdmin);

  // Static segments (/bulk, /bulk-delete) MUST be registered before /{id}.
  return router
    .openapi(listAdminProductsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const query = c.req.valid('query');
      const page = await productsService.listAdminProducts(actor, query);
      return c.json(okPage(page, 'Products retrieved successfully'), 200);
    })
    .openapi(bulkUpdateProductsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await productsService.bulkUpdateProducts(actor, body);
      return c.json(ok(data, 'Products updated successfully'), 200);
    })
    .openapi(bulkDeleteProductsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await productsService.bulkDeleteProducts(actor, body);
      return c.json(ok(data, 'Products deleted successfully'), 200);
    })
    .openapi(getAdminProductRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const data = await productsService.getAdminProductById(actor, id);
      return c.json(ok(data, 'Product retrieved successfully'), 200);
    })
    .openapi(createProductRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await productsService.createProduct(actor, body);
      return c.json(ok(data, 'Product created successfully'), 201);
    })
    .openapi(updateProductRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await productsService.updateProduct(actor, id, body);
      return c.json(ok(data, 'Product updated successfully'), 200);
    })
    .openapi(deleteProductRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      await productsService.deleteProduct(actor, id);
      return c.body(null, 204);
    })
    .openapi(replaceSparepartsRoute, async (c) => {
      const actor = getRequiredUser(c);
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const data = await productsService.replaceProductSpareparts(actor, id, body);
      return c.json(ok([...data], 'Product spare parts updated successfully'), 200);
    });
}
