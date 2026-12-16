import { type Env, env } from '@/config/env.ts';
import { ServiceUnavailableError } from '@/lib/shared/errors.ts';
import { createMockPaymentProvider } from '@/lib/integrations/payment/mock-payment-provider.ts';
import {
  createPaperPaymentProvider,
  PAPER_PRODUCTION_BASE_URL,
  PAPER_STAGING_BASE_URL,
} from '@/lib/integrations/payment/paper-payment-provider.ts';
import type { PaymentProvider } from '@/types/payment.types.ts';

const DEFAULT_MOCK_WEBHOOK_TOKEN = 'test-only-mock-webhook-token';

function createUnconfiguredPaymentProvider(): PaymentProvider {
  const unavailable = (): never => {
    throw new ServiceUnavailableError(
      'No payment provider is configured',
      'PAYMENT_PROVIDER_NOT_CONFIGURED',
    );
  };

  return {
    name: 'unconfigured',
    async createInvoice() {
      return unavailable();
    },
    async getInvoiceStatus() {
      return unavailable();
    },
    async verifyWebhook() {
      return null;
    },
    mapStatus() {
      return 'pending';
    },
  };
}

/** Selects the payment gateway from environment config without breaking app boot. */
export function createPaymentProvider(environment: Env = env): PaymentProvider {
  const wantsMock =
    environment.PAYMENT_PROVIDER === 'mock' ||
    (environment.NODE_ENV === 'test' && environment.PAYMENT_PROVIDER === undefined);

  if (wantsMock) {
    if (environment.NODE_ENV === 'production' && environment.PAYMENT_ALLOW_MOCK !== 'true') {
      throw new ServiceUnavailableError(
        'The mock payment provider is not allowed in production',
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
      );
    }
    if (
      environment.NODE_ENV === 'production' &&
      environment.PAYMENT_MOCK_WEBHOOK_SECRET === undefined
    ) {
      throw new ServiceUnavailableError(
        'PAYMENT_MOCK_WEBHOOK_SECRET is required in production when PAYMENT_ALLOW_MOCK=true',
        'PAYMENT_PROVIDER_NOT_CONFIGURED',
      );
    }
    return createMockPaymentProvider({
      webhookToken: environment.PAYMENT_MOCK_WEBHOOK_SECRET ?? DEFAULT_MOCK_WEBHOOK_TOKEN,
    });
  }

  if (environment.PAPER_CLIENT_ID !== undefined && environment.PAPER_CLIENT_SECRET !== undefined) {
    const defaultBaseUrl =
      environment.NODE_ENV === 'production' ? PAPER_PRODUCTION_BASE_URL : PAPER_STAGING_BASE_URL;
    return createPaperPaymentProvider({
      clientId: environment.PAPER_CLIENT_ID,
      clientSecret: environment.PAPER_CLIENT_SECRET,
      baseUrl: environment.PAPER_API_BASE_URL ?? defaultBaseUrl,
      ...(environment.PAPER_WEBHOOK_SECRET !== undefined
        ? { webhookSecret: environment.PAPER_WEBHOOK_SECRET }
        : {}),
    });
  }

  return createUnconfiguredPaymentProvider();
}

export const paymentProvider: PaymentProvider = createPaymentProvider(env);
