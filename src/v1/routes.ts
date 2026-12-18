import { OpenAPIHono } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { defaultOpenApiHook } from '@/lib/shared/errors.ts';
import { requireAuth } from '@/middlewares/auth/auth.ts';
import { rejectControlChars } from '@/middlewares/security/control-chars.ts';
import { createAddressesRoutes } from '@/modules/addresses/addresses.routes.ts';
import type { AddressesService } from '@/modules/addresses/addresses.service.ts';
import {
  createAdminArticlesRoutes,
  createPublicArticlesRoutes,
} from '@/modules/articles/articles.routes.ts';
import type { ArticlesService } from '@/modules/articles/articles.service.ts';
import { createAdminAuditRoutes } from '@/modules/audit/audit.routes.ts';
import type { AuditService } from '@/modules/audit/audit.service.ts';
import { createAuthRoutes } from '@/modules/auth/auth.routes.ts';
import type { AuthService } from '@/modules/auth/auth.service.ts';
import {
  createAdminBrandsRoutes,
  createPublicBrandsRoutes,
} from '@/modules/brands/brands.routes.ts';
import type { BrandsService } from '@/modules/brands/brands.service.ts';
import {
  createAdminInquiriesRoutes,
  createPublicInquiriesRoutes,
} from '@/modules/inquiries/inquiries.routes.ts';
import type { InquiriesService } from '@/modules/inquiries/inquiries.service.ts';
import {
  createAdminCatalogRoutes,
  createPublicCatalogRoutes,
} from '@/modules/catalog/catalog.routes.ts';
import type { CatalogService } from '@/modules/catalog/catalog.service.ts';
import {
  createAdminCampaignsRoutes,
  createPublicCampaignsRoutes,
} from '@/modules/campaigns/campaigns.routes.ts';
import type { CampaignsService } from '@/modules/campaigns/campaigns.service.ts';
import {
  createAdminPortfoliosRoutes,
  createPublicPortfoliosRoutes,
} from '@/modules/portfolios/portfolios.routes.ts';
import type { PortfoliosService } from '@/modules/portfolios/portfolios.service.ts';
import {
  createAdminClientsRoutes,
  createPublicClientsRoutes,
} from '@/modules/clients/clients.routes.ts';
import type { ClientsService } from '@/modules/clients/clients.service.ts';
import { createAdminMediaRoutes, createCustomerMediaRoutes } from '@/modules/media/media.routes.ts';
import type { MediaService } from '@/modules/media/media.service.ts';
import {
  createAdminProductsRoutes,
  createPublicProductsRoutes,
} from '@/modules/products/products.routes.ts';
import type { ProductsService } from '@/modules/products/products.service.ts';
import {
  createAdminGoogleReviewsRoutes,
  createPublicGoogleReviewsRoutes,
} from '@/modules/google-reviews/google-reviews.routes.ts';
import type { GoogleReviewsService } from '@/modules/google-reviews/google-reviews.service.ts';
import {
  createAdminReviewsRoutes,
  createProductReviewsRoutes,
} from '@/modules/reviews/reviews.routes.ts';
import type { ReviewsService } from '@/modules/reviews/reviews.service.ts';
import { createPublicRegionsRoutes } from '@/modules/regions/regions.routes.ts';
import type { RegionsService } from '@/modules/regions/regions.service.ts';
import { createAdminSeoRoutes, createSeoRoutes } from '@/modules/seo/seo.routes.ts';
import type { SeoService } from '@/modules/seo/seo.service.ts';
import { createUsersRoutes } from '@/modules/users/users.routes.ts';
import type { UsersService } from '@/modules/users/users.service.ts';
import {
  createAdminCommerceRoutes,
  createCommerceWebhookRoutes,
  createPublicCommerceRoutes,
} from '@/modules/commerce/commerce.routes.ts';
import type { CommerceService } from '@/modules/commerce/commerce.service.ts';
import { createAdminDashboardRoutes } from '@/modules/dashboard/dashboard.routes.ts';
import type { DashboardService } from '@/modules/dashboard/dashboard.service.ts';
import {
  createAdminVouchersRoutes,
  createPublicVouchersRoutes,
} from '@/modules/vouchers/vouchers.routes.ts';
import type { VouchersService } from '@/modules/vouchers/vouchers.service.ts';
import {
  createAdminWarrantiesRoutes,
  createPublicWarrantiesRoutes,
} from '@/modules/warranties/warranties.routes.ts';
import type { WarrantiesService } from '@/modules/warranties/warranties.service.ts';
import { paymentProvider as defaultPaymentProvider } from '@/lib/integrations/payment/index.ts';
import type { AppEnv } from '@/types/app.ts';
import type { PaymentProvider } from '@/types/payment.types.ts';

export interface V1RoutesDependencies {
  readonly authService: AuthService;
  readonly usersService: UsersService;
  readonly addressesService: AddressesService;
  readonly catalogService: CatalogService;
  readonly brandsService: BrandsService;
  readonly productsService: ProductsService;
  readonly reviewsService: ReviewsService;
  readonly googleReviewsService?: GoogleReviewsService;
  readonly regionsService: RegionsService;
  readonly articlesService: ArticlesService;
  readonly clientsService: ClientsService;
  readonly campaignsService?: CampaignsService;
  readonly portfoliosService?: PortfoliosService;
  readonly seoService: SeoService;
  readonly mediaService: MediaService;
  readonly commerceService: CommerceService;
  readonly dashboardService: DashboardService;
  readonly paymentProvider?: PaymentProvider;
  readonly vouchersService: VouchersService;
  readonly warrantiesService: WarrantiesService;
  readonly auditService?: AuditService;
  readonly globalRateLimiter: MiddlewareHandler<AppEnv>;
  readonly authRateLimiter: MiddlewareHandler<AppEnv>;
  readonly inquiryRateLimiter: MiddlewareHandler<AppEnv>;
  readonly mediaRateLimiter?: MiddlewareHandler<AppEnv>;
  readonly voucherRateLimiter?: MiddlewareHandler<AppEnv>;
  readonly commerceWriteRateLimiter?: MiddlewareHandler<AppEnv>;
  readonly inquiryService: InquiriesService;
  readonly authMiddleware?: MiddlewareHandler<AppEnv>;
}

export function createV1Routes(deps: V1RoutesDependencies) {
  const v1 = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });
  const authGuard = deps.authMiddleware ?? requireAuth;
  const activePaymentProvider = deps.paymentProvider ?? defaultPaymentProvider;

  v1.use('*', deps.globalRateLimiter);
  v1.use('*', rejectControlChars);

  return v1
    .route('/auth', createAuthRoutes(deps.authService, deps.authRateLimiter, authGuard))
    .route('/users/me/addresses', createAddressesRoutes(deps.addressesService, authGuard))
    .route('/users', createUsersRoutes(deps.usersService, authGuard))
    .route('/categories', createPublicCatalogRoutes(deps.catalogService))
    .route('/brands', createPublicBrandsRoutes(deps.brandsService))
    .route('/products', createProductReviewsRoutes(deps.reviewsService, authGuard))
    .route('/products', createPublicProductsRoutes(deps.productsService))
    .route(
      '/google-reviews',
      ...(deps.googleReviewsService !== undefined
        ? ([createPublicGoogleReviewsRoutes(deps.googleReviewsService)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route('/articles', createPublicArticlesRoutes(deps.articlesService))
    .route('/clients', createPublicClientsRoutes(deps.clientsService))
    .route(
      '/campaigns',
      ...(deps.campaignsService !== undefined
        ? ([createPublicCampaignsRoutes(deps.campaignsService)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route(
      '/portfolios',
      ...(deps.portfoliosService !== undefined
        ? ([createPublicPortfoliosRoutes(deps.portfoliosService)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route('/inquiries', createPublicInquiriesRoutes(deps.inquiryService, deps.inquiryRateLimiter))
    .route('/seo', createSeoRoutes(deps.catalogService, deps.seoService))
    .route('/regions', createPublicRegionsRoutes(deps.regionsService))
    .route('/admin/categories', createAdminCatalogRoutes(deps.catalogService, authGuard))
    .route('/admin/brands', createAdminBrandsRoutes(deps.brandsService, authGuard))
    .route('/admin/products', createAdminProductsRoutes(deps.productsService, authGuard))
    .route('/admin/reviews', createAdminReviewsRoutes(deps.reviewsService, authGuard))
    .route(
      '/admin/google-reviews',
      ...(deps.googleReviewsService !== undefined
        ? ([createAdminGoogleReviewsRoutes(deps.googleReviewsService, authGuard)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route('/admin/articles', createAdminArticlesRoutes(deps.articlesService, authGuard))
    .route('/admin/clients', createAdminClientsRoutes(deps.clientsService, authGuard))
    .route(
      '/admin/campaigns',
      ...(deps.campaignsService !== undefined
        ? ([createAdminCampaignsRoutes(deps.campaignsService, authGuard)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route(
      '/admin/portfolios',
      ...(deps.portfoliosService !== undefined
        ? ([createAdminPortfoliosRoutes(deps.portfoliosService, authGuard)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    )
    .route('/admin/inquiries', createAdminInquiriesRoutes(deps.inquiryService, authGuard))
    .route('/admin/media', createAdminMediaRoutes(deps.mediaService, authGuard))
    .route(
      '/media',
      createCustomerMediaRoutes(
        deps.mediaService,
        authGuard,
        deps.mediaRateLimiter ?? deps.authRateLimiter,
      ),
    )
    .route(
      '/',
      createPublicCommerceRoutes(deps.commerceService, authGuard, deps.commerceWriteRateLimiter),
    )
    .route('/', createCommerceWebhookRoutes(deps.commerceService, activePaymentProvider))
    .route('/admin/commerce', createAdminCommerceRoutes(deps.commerceService, authGuard))
    .route('/admin/dashboard', createAdminDashboardRoutes(deps.dashboardService, authGuard))
    .route('/admin/seo', createAdminSeoRoutes(deps.seoService, authGuard))
    .route('/warranties', createPublicWarrantiesRoutes(deps.warrantiesService, authGuard))
    .route('/admin/warranties', createAdminWarrantiesRoutes(deps.warrantiesService, authGuard))
    .route(
      '/vouchers',
      createPublicVouchersRoutes(
        deps.vouchersService,
        authGuard,
        deps.voucherRateLimiter ?? deps.authRateLimiter,
      ),
    )
    .route('/admin/vouchers', createAdminVouchersRoutes(deps.vouchersService, authGuard))
    .route(
      '/admin/audit-logs',
      ...(deps.auditService !== undefined
        ? ([createAdminAuditRoutes(deps.auditService, authGuard)] as const)
        : ([new OpenAPIHono<AppEnv>()] as const)),
    );
}
