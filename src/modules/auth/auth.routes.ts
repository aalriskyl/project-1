import { OpenAPIHono } from '@hono/zod-openapi';
import { createNamedRoute } from '@/lib/api/openapi.ts';

const createRoute = createNamedRoute('auth');
import type { MiddlewareHandler } from 'hono';
import { defaultOpenApiHook, ErrorResponseSchema } from '@/lib/shared/errors.ts';
import { ok } from '@/lib/api/response.ts';
import {
  AuthSessionEnvelopeSchema,
  ChangePasswordBodySchema,
  ForgotPasswordBodySchema,
  ForgotPasswordEnvelopeSchema,
  GoogleLoginBodySchema,
  LoginBodySchema,
  LogoutBodySchema,
  RefreshBodySchema,
  RegisterBodySchema,
  ResendVerificationBodySchema,
  ResendVerificationEnvelopeSchema,
  ResetPasswordBodySchema,
  VerifyEmailBodySchema,
  WhatsAppRequestOtpBodySchema,
  WhatsAppRequestOtpEnvelopeSchema,
  WhatsAppVerifyOtpBodySchema,
} from '@/modules/auth/auth.schema.ts';
import type { AuthService } from '@/modules/auth/auth.service.ts';
import type { AppEnv } from '@/types/app.ts';
import { getRequiredUser, requireAuth } from '@/middlewares/auth/auth.ts';

const registerRoute = createRoute({
  method: 'post',
  path: '/register',
  tags: ['Auth'],
  summary: 'Register a new user account',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: RegisterBodySchema } },
    },
  },
  responses: {
    201: {
      description: 'Account created and initial token pair issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    409: {
      description: 'Email already registered',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const loginRoute = createRoute({
  method: 'post',
  path: '/login',
  tags: ['Auth'],
  summary: 'Authenticate with email and password',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: LoginBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Authenticated and new token pair issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Invalid credentials',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description:
        'Account has been deactivated or email is not yet verified (`EMAIL_NOT_VERIFIED`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const verifyEmailRoute = createRoute({
  method: 'post',
  path: '/verify-email',
  tags: ['Auth'],
  summary: 'Verify email address using a single-use token',
  description:
    'Consumes the single-use verification token sent to the user via HTML email, marks the account email as verified, and issues a fresh session token pair.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: VerifyEmailBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Email verified and session issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Invalid, expired, or already-used verification token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Account has been deactivated',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const resendVerificationRoute = createRoute({
  method: 'post',
  path: '/resend-verification',
  tags: ['Auth'],
  summary: 'Resend email verification link',
  description:
    'Queues a fresh HTML verification email (with 60s per-account cooldown) if an active, unverified account exists for the email. Always returns 202 to prevent account enumeration.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ResendVerificationBodySchema } },
    },
  },
  responses: {
    202: {
      description: 'Verification email queued if unverified account exists',
      content: { 'application/json': { schema: ResendVerificationEnvelopeSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'Email delivery is not configured',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const whatsappRequestOtpRoute = createRoute({
  method: 'post',
  path: '/whatsapp/request-otp',
  tags: ['Auth'],
  summary: 'Request a 6-digit WhatsApp OTP for phone registration or login',
  description:
    'Generates a single-use 6-digit OTP (valid for 5 minutes with a 60s per-phone cooldown) and sends it via the configured WhatsApp provider. Works for both new phone-only registrations and existing verified-phone logins. Always returns 202 to avoid phone enumeration.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: WhatsAppRequestOtpBodySchema } },
    },
  },
  responses: {
    202: {
      description: 'WhatsApp OTP dispatched (or suppressed within cooldown window)',
      content: { 'application/json': { schema: WhatsAppRequestOtpEnvelopeSchema } },
    },
    422: {
      description: 'Validation failed (invalid phone format)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'WhatsApp provider is not configured or rejected delivery',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const whatsappVerifyOtpRoute = createRoute({
  method: 'post',
  path: '/whatsapp/verify-otp',
  tags: ['Auth'],
  summary: 'Verify a WhatsApp OTP to sign in or auto-register a phone-only account',
  description:
    'Consumes the single-use 6-digit WhatsApp OTP. Signs in the existing verified-phone account or auto-registers a new phone-only customer account (`email: null`, `phoneVerified: true`) and returns a fresh JWT + refresh token session.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: WhatsAppVerifyOtpBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Phone verified and session issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Invalid or expired OTP (`INVALID_OTP`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Account has been deactivated (`ACCOUNT_INACTIVE`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description:
        'Too many invalid OTP attempts (`OTP_MAX_ATTEMPTS_EXCEEDED`) or auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const googleLoginRoute = createRoute({
  method: 'post',
  path: '/google',
  tags: ['Auth'],
  summary: 'Authenticate or register using a Google Sign-In ID token (verified via JWKS)',
  description:
    'Verifies a Google OpenID Connect ID token via Google JWKS. Logs in existing Google users, auto-registers new customer accounts, and auto-links verified emails to existing unlinked customer accounts (admin accounts still require explicit authenticated linking via `POST /v1/auth/google/link`).',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: GoogleLoginBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Authenticated via Google and token pair issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Invalid or unverified Google ID token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Account has been deactivated',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description:
        'Admin account requires explicit authenticated linking (`GOOGLE_LINK_REQUIRED`), or account is already linked to a different Google identity (`GOOGLE_SUB_MISMATCH`)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'Google OAuth client ID not configured',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const googleLinkRoute = createRoute({
  ...googleLoginRoute,
  path: '/google/link',
  summary: 'Link Google to the authenticated account with a matching email',
  description:
    'Explicitly link a Google identity to the currently authenticated account (required for admin accounts).',
  security: [{ BearerAuth: [] }],
});

const forgotPasswordRoute = createRoute({
  method: 'post',
  path: '/forgot-password',
  tags: ['Auth'],
  summary: 'Request a single-use password reset email',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ForgotPasswordBodySchema } },
    },
  },
  responses: {
    202: {
      description: 'Reset email queued if account exists',
      content: { 'application/json': { schema: ForgotPasswordEnvelopeSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    503: {
      description: 'Password reset mail delivery is not configured',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const resetPasswordRoute = createRoute({
  method: 'post',
  path: '/reset-password',
  tags: ['Auth'],
  summary: 'Consume a password reset token, update password, and revoke all sessions',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ResetPasswordBodySchema } },
    },
  },
  responses: {
    204: {
      description: 'Password reset succeeded and active sessions revoked',
    },
    401: {
      description: 'Invalid or expired reset token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const changePasswordRoute = createRoute({
  method: 'post',
  path: '/change-password',
  tags: ['Auth'],
  summary: 'Change Password',
  description:
    'Verify the current password, update to a new password, revoke all other active sessions, and return fresh access + refresh tokens so the current device stays signed in.',
  security: [{ BearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ChangePasswordBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Password updated, other sessions revoked, and fresh session tokens issued',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Unauthorized or current password is incorrect',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    403: {
      description: 'Account has been deactivated',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    404: {
      description: 'User not found',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    409: {
      description: 'Account has no local password set (Google-only account)',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const refreshRoute = createRoute({
  method: 'post',
  path: '/refresh',
  tags: ['Auth'],
  summary: 'Rotate refresh token and issue a new access token',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: RefreshBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Rotated token pair',
      content: { 'application/json': { schema: AuthSessionEnvelopeSchema } },
    },
    401: {
      description: 'Invalid, expired, or reused refresh token',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

const logoutRoute = createRoute({
  method: 'post',
  path: '/logout',
  tags: ['Auth'],
  summary: 'Revoke a refresh token',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: LogoutBodySchema } },
    },
  },
  responses: {
    204: {
      description: 'Refresh token revoked',
    },
    422: {
      description: 'Validation failed',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Auth rate limit exceeded',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});

export function createAuthRoutes(
  authService: AuthService,
  authRateLimiter?: MiddlewareHandler<AppEnv>,
  authMiddleware: MiddlewareHandler<AppEnv> = requireAuth,
) {
  const router = new OpenAPIHono<AppEnv>({ defaultHook: defaultOpenApiHook });

  router.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  if (authRateLimiter !== undefined) {
    router.use('*', authRateLimiter);
  }
  router.use('/google/link', authMiddleware);
  router.use('/change-password', authMiddleware);

  return router
    .openapi(registerRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.register(body);
      return c.json(ok(data, 'Account registered successfully'), 201);
    })
    .openapi(loginRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.login(body);
      return c.json(ok(data, 'Logged in successfully'), 200);
    })
    .openapi(verifyEmailRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.verifyEmail(body);
      return c.json(ok(data, 'Email verified successfully'), 200);
    })
    .openapi(resendVerificationRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.resendVerification(body);
      return c.json(ok(data, data.message), 202);
    })
    .openapi(whatsappRequestOtpRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.requestWhatsAppOtp(body);
      return c.json(ok(data, data.message), 202);
    })
    .openapi(whatsappVerifyOtpRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.verifyWhatsAppOtp(body);
      return c.json(ok(data, 'Signed in with WhatsApp successfully'), 200);
    })
    .openapi(googleLoginRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.googleLogin(body);
      return c.json(ok(data, 'Signed in with Google successfully'), 200);
    })
    .openapi(googleLinkRoute, async (c) => {
      const data = await authService.linkGoogle(getRequiredUser(c), c.req.valid('json'));
      return c.json(ok(data, 'Google account linked successfully'), 200);
    })
    .openapi(forgotPasswordRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.forgotPassword(body);
      return c.json(ok(data, data.message), 202);
    })
    .openapi(resetPasswordRoute, async (c) => {
      const body = c.req.valid('json');
      await authService.resetPassword(body);
      return c.body(null, 204);
    })
    .openapi(changePasswordRoute, async (c) => {
      const actor = getRequiredUser(c);
      const body = c.req.valid('json');
      const data = await authService.changePassword(actor, body);
      return c.json(ok(data, 'Password changed successfully'), 200);
    })
    .openapi(refreshRoute, async (c) => {
      const body = c.req.valid('json');
      const data = await authService.refresh(body);
      return c.json(ok(data, 'Tokens refreshed successfully'), 200);
    })
    .openapi(logoutRoute, async (c) => {
      const body = c.req.valid('json');
      await authService.logout(body);
      return c.body(null, 204);
    });
}
