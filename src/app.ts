import { OpenAPIHono, z } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';
import { withMiddlewareErrorResponses } from '@/lib/api/openapi-doc.ts';

const createRoute = createNamedRoute('system');
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { timeout } from 'hono/timeout';
import { env, resolvePublicSiteUrl } from '@/config/env.ts';
import { checkDbReadiness, db } from '@/db/client.ts';
import { type ResponseCache, responseCache } from '@/lib/cache/cache.ts';
import {
  defaultOpenApiHook,
  ErrorResponseSchema,
  ServiceUnavailableError,
} from '@/lib/shared/errors.ts';
import { createReadinessCheck } from '@/lib/api/readiness.ts';
import { checkRedisReadiness, redisClient } from '@/lib/integrations/redis.ts';
import { createGooglePlacesClient } from '@/lib/integrations/google-places.ts';
import { createSuccessEnvelopeSchema, ok } from '@/lib/api/response.ts';
import {
  createCacheInvalidatingNotifier,
  createCompositeRevalidateNotifier,
  createNextJsRevalidateNotifier,
} from '@/lib/integrations/revalidate.ts';
import { createAuthMiddleware } from '@/middlewares/auth/auth.ts';
import { createNotFoundHandler, errorHandler } from '@/middlewares/error/error-handler.ts';
import { requestLoggerMiddleware } from '@/middlewares/observability/logger.ts';
import { createRateLimiter, type RateLimitStore } from '@/middlewares/security/rate-limit.ts';
import { requestIdMiddleware } from '@/middlewares/observability/request-id.ts';
import { redisRateLimitStore } from '@/lib/integrations/redis-rate-limit.ts';
import { createAddressesRepository } from '@/modules/addresses/addresses.repository.ts';
import {
  type AddressesService,
  createAddressesService,
} from '@/modules/addresses/addresses.service.ts';
import { createArticlesRepository } from '@/modules/articles/articles.repository.ts';
import {
  type ArticlesService,
  createArticlesService,
} from '@/modules/articles/articles.service.ts';
import { createInquiriesRepository } from '@/modules/inquiries/inquiries.repository.ts';
import {
  createInquiriesService,
  type InquiriesService,
} from '@/modules/inquiries/inquiries.service.ts';
import { createAuditLogsRepository } from '@/modules/audit/audit.repository.ts';
import { type AuditService, createAuditService } from '@/modules/audit/audit.service.ts';
import { createAuthRepository } from '@/modules/auth/auth.repository.ts';
import { type AuthService, createAuthService } from '@/modules/auth/auth.service.ts';
import { createBrandsRepository } from '@/modules/brands/brands.repository.ts';
import { type BrandsService, createBrandsService } from '@/modules/brands/brands.service.ts';
import { createCatalogRepository } from '@/modules/catalog/catalog.repository.ts';
import { type CatalogService, createCatalogService } from '@/modules/catalog/catalog.service.ts';
import { createCampaignsRepository } from '@/modules/campaigns/campaigns.repository.ts';
import {
  type CampaignsService,
  createCampaignsService,
} from '@/modules/campaigns/campaigns.service.ts';
import { createPortfoliosRepository } from '@/modules/portfolios/portfolios.repository.ts';
import {
  createPortfoliosService,
  type PortfoliosService,
} from '@/modules/portfolios/portfolios.service.ts';
import { createClientsRepository } from '@/modules/clients/clients.repository.ts';
import { type ClientsService, createClientsService } from '@/modules/clients/clients.service.ts';
import { createMediaRepository } from '@/modules/media/media.repository.ts';
import { createMediaService, type MediaService } from '@/modules/media/media.service.ts';
import { createProductsRepository } from '@/modules/products/products.repository.ts';
import {
  createProductsService,
  type ProductsService,
} from '@/modules/products/products.service.ts';
import {
  createMemoryGoogleReviewsCache,
  createRedisGoogleReviewsCache,
} from '@/modules/google-reviews/google-reviews.cache.ts';
import {
  createGoogleReviewsService,
  type GoogleReviewsService,
} from '@/modules/google-reviews/google-reviews.service.ts';
import { createReviewsRepository } from '@/modules/reviews/reviews.repository.ts';
import { createReviewsService, type ReviewsService } from '@/modules/reviews/reviews.service.ts';
import { createCommerceRepository } from '@/modules/commerce/commerce.repository.ts';
import { createNotificationsRepository } from '@/modules/notifications/notifications.repository.ts';
import {
  createCommerceService,
  type CommerceService,
} from '@/modules/commerce/commerce.service.ts';
import { createDashboardRepository } from '@/modules/dashboard/dashboard.repository.ts';
import {
  createDashboardService,
  type DashboardService,
} from '@/modules/dashboard/dashboard.service.ts';
import { paymentProvider } from '@/lib/integrations/payment/index.ts';
import { createRegionsRepository } from '@/modules/regions/regions.repository.ts';
import { createRegionsService, type RegionsService } from '@/modules/regions/regions.service.ts';
import { createRedirectRepository } from '@/modules/seo/redirects.repository.ts';
import { createSeoRepository } from '@/modules/seo/seo.repository.ts';
import { createSeoService, type SeoService } from '@/modules/seo/seo.service.ts';
import { createUsersRepository } from '@/modules/users/users.repository.ts';
import { createUsersService, type UsersService } from '@/modules/users/users.service.ts';
import { createVouchersRepository } from '@/modules/vouchers/vouchers.repository.ts';
import {
  createVouchersService,
  type VouchersService,
} from '@/modules/vouchers/vouchers.service.ts';
import { createWarrantiesRepository } from '@/modules/warranties/warranties.repository.ts';
import {
  createWarrantiesService,
  type WarrantiesService,
} from '@/modules/warranties/warranties.service.ts';
import type { AppEnv } from '@/types/app.ts';
import { createV1Routes } from '@/v1/routes.ts';
import type { RedirectRepository } from '@/types/redirects.types.ts';

const HealthResponseSchema = createSuccessEnvelopeSchema(
  z.object({
    status: z.enum(['ok', 'ready']).openapi({ example: 'ok' }),
    timestamp: z.iso.datetime().openapi({ example: '2026-11-24T06:00:00.000Z' }),
  }),
  'HealthResponse',
);

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  tags: ['System'],
  summary: 'Liveness probe',
  responses: {
    200: {
      description: 'Process is alive',
      content: { 'application/json': { schema: HealthResponseSchema } },
    },
  },
});

const readyRoute = createRoute({
  method: 'get',
  path: '/ready',
  tags: ['System'],
  summary: 'Readiness probe (verifies database connectivity)',
  responses: {
    200: {
      description: 'Service and database are ready (a Redis outage only degrades the service)',
      content: { 'application/json': { schema: HealthResponseSchema } },
    },
    503: {
      description: 'Database is unreachable',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export interface AppDependencies {
  readonly authService?: AuthService;
  readonly usersService?: UsersService;
  readonly addressesService?: AddressesService;
  readonly catalogService?: CatalogService;
  readonly brandsService?: BrandsService;
  readonly productsService?: ProductsService;
  readonly reviewsService?: ReviewsService;
  readonly googleReviewsService?: GoogleReviewsService;
  readonly regionsService?: RegionsService;
  readonly articlesService?: ArticlesService;
  readonly clientsService?: ClientsService;
  readonly campaignsService?: CampaignsService;
  readonly portfoliosService?: PortfoliosService;
  readonly inquiryService?: InquiriesService;
  readonly seoService?: SeoService;
  readonly redirectsRepo?: RedirectRepository;
  readonly mediaService?: MediaService;
  readonly commerceService?: CommerceService;
  readonly dashboardService?: DashboardService;
  readonly vouchersService?: VouchersService;
  readonly warrantiesService?: WarrantiesService;
  readonly auditService?: AuditService;
  readonly authMiddleware?: MiddlewareHandler<AppEnv>;
  readonly checkReadiness?: () => Promise<boolean>;
  readonly responseCache?: ResponseCache;
  readonly rateLimitStore?: RateLimitStore;
  readonly globalRateLimitMax?: number;
  readonly authRateLimitMax?: number;
  readonly inquiryRateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxBodyBytes?: number;
}

export function createApp(deps: AppDependencies = {}) {
  const application = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  const catalogRepo = createCatalogRepository(db);
  const brandsRepo = createBrandsRepository(db);
  const productsRepo = createProductsRepository(db);
  const activeCache = deps.responseCache ?? responseCache;
  const activeRevalidator = createCompositeRevalidateNotifier([
    createCacheInvalidatingNotifier(activeCache),
    createNextJsRevalidateNotifier(),
  ]);
  const dashboardTagsByResource: Readonly<Record<string, readonly string[]>> = {
    orders: ['dashboard', 'orders'],
    inquiries: ['dashboard', 'inquiries'],
    users: ['dashboard', 'users'],
    warranties: ['dashboard', 'warranties'],
    products: ['dashboard', 'products'],
  };
  const auditService =
    deps.auditService ??
    createAuditService(createAuditLogsRepository(db), {
      onRecorded: async (resource) => {
        const tags = dashboardTagsByResource[resource];
        if (tags !== undefined) {
          await activeCache.invalidateTags(tags);
        }
      },
    });

  const redirectsRepo = deps.redirectsRepo ?? createRedirectRepository();
  const regionsRepo = createRegionsRepository(db);
  const regionsService = deps.regionsService ?? createRegionsService(regionsRepo, activeCache);
  const addressesService =
    deps.addressesService ?? createAddressesService(createAddressesRepository(db), regionsRepo);
  const authService = deps.authService ?? createAuthService(createAuthRepository(db));
  const usersService =
    deps.usersService ??
    createUsersService(createUsersRepository(db), {
      listUserAddresses: (actor) => addressesService.listMyAddresses(actor),
      auditRecorder: auditService,
    });
  const catalogService =
    deps.catalogService ??
    createCatalogService(catalogRepo, activeRevalidator, activeCache, redirectsRepo, auditService);
  const brandsService =
    deps.brandsService ??
    createBrandsService(brandsRepo, {
      revalidator: activeRevalidator,
      cache: activeCache,
      auditRecorder: auditService,
    });
  const productsService =
    deps.productsService ??
    createProductsService(
      productsRepo,
      catalogRepo,
      activeRevalidator,
      redirectsRepo,
      activeCache,
      brandsRepo,
      auditService,
    );
  const reviewsService =
    deps.reviewsService ??
    createReviewsService(
      createReviewsRepository(db),
      productsRepo,
      activeRevalidator,
      auditService,
    );
  const googleReviewsService =
    deps.googleReviewsService ??
    createGoogleReviewsService({
      placesClient: createGooglePlacesClient(),
      cache:
        redisClient !== undefined
          ? createRedisGoogleReviewsCache(redisClient)
          : createMemoryGoogleReviewsCache(),
      freshTtlSec: env.GOOGLE_PLACES_CACHE_TTL_SEC,
      staleTtlSec: env.GOOGLE_PLACES_STALE_TTL_SEC,
      revalidator: activeRevalidator,
      auditRecorder: auditService,
    });
  const articlesService =
    deps.articlesService ??
    createArticlesService(createArticlesRepository(db), {
      revalidator: activeRevalidator,
      redirectsRepo,
      cache: activeCache,
      resolveRelatedProducts: (ids) => productsService.resolveRelatedProductCards(ids),
      auditRecorder: auditService,
    });
  const inquiryService =
    deps.inquiryService ??
    createInquiriesService({
      inquiriesRepo: createInquiriesRepository(db),
      productsRepo,
      resolveAdminDisplayName: async (actor) =>
        (await usersService.getUserById(actor, actor.id)).displayName,
      auditRecorder: auditService,
      ...(env.INQUIRY_NOTIFICATION_EMAIL !== undefined
        ? { notificationEmail: env.INQUIRY_NOTIFICATION_EMAIL }
        : {}),
      ...(env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined
        ? { mailEncryptionKey: env.MAIL_OUTBOX_ENCRYPTION_KEY }
        : {}),
    });
  const mediaService =
    deps.mediaService ??
    createMediaService(createMediaRepository(db), undefined, { auditRecorder: auditService });
  const notificationsRepo = createNotificationsRepository(db);
  const commerceService =
    deps.commerceService ??
    createCommerceService({
      repo: createCommerceRepository(db),
      paymentProvider,
      resolveAddress: (userId, addressId) =>
        addressesService.resolveAddressForCheckout(userId, addressId),
      enqueueMail: (delivery) => notificationsRepo.enqueue(delivery),
      auditRecorder: auditService,
      ...(env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined
        ? { mailEncryptionKey: env.MAIL_OUTBOX_ENCRYPTION_KEY }
        : {}),
      appPublicUrl: env.APP_PUBLIC_URL,
    });
  const dashboardService =
    deps.dashboardService ??
    createDashboardService({
      repo: createDashboardRepository(db),
      cache: activeCache,
    });
  const warrantiesService =
    deps.warrantiesService ??
    createWarrantiesService(createWarrantiesRepository(db), undefined, auditService);
  const vouchersService =
    deps.vouchersService ??
    createVouchersService(createVouchersRepository(db), {
      resolveProducts: (ids) => productsService.resolveRelatedProductCards(ids),
      auditRecorder: auditService,
    });
  const clientsService =
    deps.clientsService ??
    createClientsService(createClientsRepository(db), {
      revalidator: activeRevalidator,
      cache: activeCache,
      auditRecorder: auditService,
    });
  const campaignsService =
    deps.campaignsService ??
    createCampaignsService(createCampaignsRepository(db), {
      revalidator: activeRevalidator,
      cache: activeCache,
      auditRecorder: auditService,
    });
  const portfoliosService =
    deps.portfoliosService ??
    createPortfoliosService(createPortfoliosRepository(db), {
      revalidator: activeRevalidator,
      cache: activeCache,
      auditRecorder: auditService,
    });
  const seoService =
    deps.seoService ??
    createSeoService({
      catalogService,
      productsService,
      articlesService,
      siteUrl: resolvePublicSiteUrl(env),
      siteName: env.PUBLIC_SITE_NAME,
      redirectsRepo,
      seoRepo: createSeoRepository(db),
    });
  const authMiddleware =
    deps.authMiddleware ??
    createAuthMiddleware({
      resolveSessionUser: (userId) => usersService.resolveAuthUser(userId),
    });
  const checkReadiness =
    deps.checkReadiness ??
    createReadinessCheck(
      () => checkDbReadiness(db),
      () => checkRedisReadiness(),
    );
  const windowMs = deps.rateLimitWindowMs ?? env.RATE_LIMIT_WINDOW_MS;
  const rateLimitStore = deps.rateLimitStore ?? redisRateLimitStore;

  const globalRateLimiter = createRateLimiter({
    windowMs,
    max: deps.globalRateLimitMax ?? env.RATE_LIMIT_MAX,
    keyPrefix: 'global',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  const authRateLimiter = createRateLimiter({
    windowMs,
    max: deps.authRateLimitMax ?? env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: 'auth',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  const inquiryRateLimiter = createRateLimiter({
    windowMs,
    max: deps.inquiryRateLimitMax ?? env.INQUIRY_RATE_LIMIT_MAX,
    keyPrefix: 'inquiry',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  const mediaRateLimiter = createRateLimiter({
    windowMs,
    max: deps.authRateLimitMax ?? env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: 'media-customer',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  const voucherRateLimiter = createRateLimiter({
    windowMs,
    max: deps.authRateLimitMax ?? env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: 'vouchers',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  const commerceWriteRateLimiter = createRateLimiter({
    windowMs,
    max: deps.authRateLimitMax ?? env.AUTH_RATE_LIMIT_MAX,
    keyPrefix: 'commerce-write',
    ...(rateLimitStore !== undefined ? { store: rateLimitStore } : {}),
  });

  application.use('*', requestIdMiddleware);
  application.use('*', requestLoggerMiddleware);
  application.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    }),
  );
  application.use('*', compress());
  application.use(
    '*',
    cors({
      origin: (origin) => (env.CORS_ORIGINS.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-Request-Id',
        'Idempotency-Key',
        'If-None-Match',
      ],
      exposeHeaders: [
        'X-Request-Id',
        'ETag',
        'Deprecation',
        'Sunset',
        'RateLimit-Limit',
        'RateLimit-Remaining',
        'RateLimit-Reset',
        'Retry-After',
      ],
      credentials: true,
      maxAge: 600,
    }),
  );
  application.use('*', timeout(env.REQUEST_TIMEOUT_MS));
  application.use(
    '*',
    bodyLimit({
      maxSize: deps.maxBodyBytes ?? env.MAX_BODY_BYTES,
      onError: (c) =>
        c.json(
          {
            success: false as const,
            message: 'Request body exceeds maximum allowed size',
            errorCode: 'PAYLOAD_TOO_LARGE',
            requestId: c.get('requestId'),
          },
          413,
        ),
    }),
  );

  application.use('/v1/openapi.json', async (c, next) => {
    await next();
    if (c.res.status !== 200) return;
    let generated: unknown;
    try {
      generated = await c.res.json();
    } catch {
      return;
    }
    c.res.headers.delete('Content-Length');
    const headers = new Headers(c.res.headers);
    c.res = new Response(JSON.stringify(withMiddlewareErrorResponses(generated)), { headers });
  });

  application.openAPIRegistry.registerComponent('securitySchemes', 'BearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: 'Short-lived HS256 JWT access token issued by /v1/auth/login or /v1/auth/refresh',
  });

  const v1Routes = createV1Routes({
    authService,
    usersService,
    addressesService,
    catalogService,
    brandsService,
    productsService,
    reviewsService,
    googleReviewsService,
    regionsService,
    articlesService,
    clientsService,
    campaignsService,
    portfoliosService,
    seoService,
    mediaService,
    commerceService,
    dashboardService,
    vouchersService,
    warrantiesService,
    auditService,
    globalRateLimiter,
    authRateLimiter,
    inquiryRateLimiter,
    mediaRateLimiter,
    voucherRateLimiter,
    commerceWriteRateLimiter,
    inquiryService,
    authMiddleware,
  });

  // Readiness/liveness probes must never be rate-limited: a 429 would make the
  // orchestrator drain a healthy replica and amplify an incident.
  // The /v1 router's wildcard limiter already covers /v1/openapi.json; a second
  // explicit registration here would consume two tokens per request.

  const routes = application
    .openapi(healthRoute, (c) =>
      c.json(
        ok(
          {
            status: 'ok' as const,
            timestamp: new Date().toISOString(),
          },
          'Service is healthy',
        ),
        200,
      ),
    )
    .openapi(readyRoute, async (c) => {
      const ready = await checkReadiness();
      if (!ready) {
        throw new ServiceUnavailableError(
          'Service dependency (database) is unreachable',
          'SERVICE_UNAVAILABLE',
        );
      }
      return c.json(
        ok(
          {
            status: 'ready' as const,
            timestamp: new Date().toISOString(),
          },
          'Service is ready',
        ),
        200,
      );
    })
    .route('/v1', v1Routes)
    .doc31('/v1/openapi.json', {
      openapi: '3.1.0',
      info: {
        title: 'Project 1 API',
        version: '1.0.0',
        description: 'Versioned REST API built with Bun, Hono, Zod OpenAPI, and Drizzle ORM.',
      },
    });

  application.onError(errorHandler);
  application.notFound(createNotFoundHandler(application.routes));

  return routes;
}

export const app = createApp();
export type AppType = typeof app;
