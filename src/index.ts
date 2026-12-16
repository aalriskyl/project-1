import { app } from '@/app.ts';
import { env, isMailDeliveryConfigured } from '@/config/env.ts';
import { closeDb, db, isDbCertificateVerified } from '@/db/client.ts';
import { logger } from '@/lib/logging/logger.ts';
import { closeRedis } from '@/lib/integrations/redis.ts';
import { drainImageSanitizer } from '@/lib/integrations/image-sanitizer.ts';
import { drainRevalidateRequests } from '@/lib/integrations/revalidate.ts';
import { startMaintenanceWorker } from '@/lib/integrations/maintenance-worker.ts';
import { startMailWorker } from '@/lib/integrations/mail-worker.ts';
import { mailProvider } from '@/lib/integrations/mailer.ts';
import { paymentProvider } from '@/lib/integrations/payment/index.ts';
import { createAuthRepository } from '@/modules/auth/auth.repository.ts';
import { createCommerceRepository } from '@/modules/commerce/commerce.repository.ts';
import { createCommerceService } from '@/modules/commerce/commerce.service.ts';
import { createMediaRepository } from '@/modules/media/media.repository.ts';
import { createMediaService } from '@/modules/media/media.service.ts';
import { createNotificationsRepository } from '@/modules/notifications/notifications.repository.ts';
import { createNotificationsService } from '@/modules/notifications/notifications.service.ts';

const HTTP_DRAIN_TIMEOUT_MS = Math.min(20_000, env.REQUEST_TIMEOUT_MS + 1_000);
const BUN_IDLE_TIMEOUT_SEC = Math.min(255, Math.ceil(env.REQUEST_TIMEOUT_MS / 1_000) + 5);
const BUN_MAX_BODY_BYTES = env.MAX_BODY_BYTES + 64 * 1024;

const server = Bun.serve({
  hostname: env.HOST,
  port: env.PORT,
  idleTimeout: BUN_IDLE_TIMEOUT_SEC,
  maxRequestBodySize: BUN_MAX_BODY_BYTES,
  fetch(request, server) {
    return app.fetch(request, { clientIp: server.requestIP(request)?.address });
  },
});

if (env.NODE_ENV === 'production' && !isDbCertificateVerified) {
  logger.warn('database TLS certificate is not verified; set DATABASE_CA_CERT');
}

const notificationsRepo = createNotificationsRepository(db);
const authRepo = createAuthRepository(db);
const commerceService = createCommerceService({
  repo: createCommerceRepository(db),
  paymentProvider,
  enqueueMail: (delivery) => notificationsRepo.enqueue(delivery),
  ...(env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined
    ? { mailEncryptionKey: env.MAIL_OUTBOX_ENCRYPTION_KEY }
    : {}),
  appPublicUrl: env.APP_PUBLIC_URL,
});

const stopMailWorker =
  env.MAIL_OUTBOX_ENCRYPTION_KEY !== undefined && isMailDeliveryConfigured(env)
    ? startMailWorker(
        createNotificationsService(
          notificationsRepo,
          mailProvider,
          env.MAIL_OUTBOX_ENCRYPTION_KEY,
          logger,
        ),
        logger,
      )
    : async (): Promise<void> => {};

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const ORDER_EXPIRY_SWEEP_INTERVAL_MS = 5 * 60 * 1_000;
const PRUNE_BATCH_SIZE = 500;
const ORDER_EXPIRY_BATCH_SIZE = 50;
const MAX_PRUNE_BATCHES_PER_SWEEP = 5;

const stopOrderExpiryWorker = startMaintenanceWorker(
  async () => {
    let totalExpired = 0;
    for (let i = 0; i < MAX_PRUNE_BATCHES_PER_SWEEP; i += 1) {
      const expired = await commerceService.expireOverdueOrders(ORDER_EXPIRY_BATCH_SIZE);
      totalExpired += expired;
      if (expired < ORDER_EXPIRY_BATCH_SIZE) break;
    }
    if (totalExpired > 0) {
      logger.info(
        { ordersExpired: totalExpired },
        'order expiry sweep released overdue pending orders',
      );
    }
  },
  logger,
  { intervalMs: ORDER_EXPIRY_SWEEP_INTERVAL_MS },
);

const mediaService = createMediaService(createMediaRepository(db));
const MEDIA_ORPHAN_GRACE_HOURS = 24;
const MEDIA_CLEANUP_BATCH_SIZE = 100;

// Safe on every replica: claims are serialized by a database lock and leased.
const stopMediaCleanupWorker = env.MEDIA_CLEANUP_ENABLED
  ? startMaintenanceWorker(async () => {
      let totalDeleted = 0;
      for (let i = 0; i < MAX_PRUNE_BATCHES_PER_SWEEP; i += 1) {
        const { scannedCount, deletedCount } = await mediaService.sweepOrphans({
          olderThanHours: MEDIA_ORPHAN_GRACE_HOURS,
          limit: MEDIA_CLEANUP_BATCH_SIZE,
        });
        totalDeleted += deletedCount;
        if (scannedCount < MEDIA_CLEANUP_BATCH_SIZE) break;
      }
      if (totalDeleted > 0) {
        logger.info({ mediaDeleted: totalDeleted }, 'media cleanup deleted unused uploads');
      }
    }, logger)
  : async (): Promise<void> => {};
if (!env.MEDIA_CLEANUP_ENABLED) {
  logger.info('media cleanup is disabled; unused uploads are kept (MEDIA_CLEANUP_ENABLED=false)');
}

const stopMaintenanceWorker = startMaintenanceWorker(async () => {
  const cutoff = new Date(Date.now() - RETENTION_MS);
  let totalRefreshDeleted = 0;
  let totalResetDeleted = 0;
  let totalVerificationDeleted = 0;
  let totalWhatsappOtpDeleted = 0;
  let totalOutboxDeleted = 0;

  for (let i = 0; i < MAX_PRUNE_BATCHES_PER_SWEEP; i += 1) {
    const authRes = await authRepo.pruneExpiredAuthRecords(cutoff, PRUNE_BATCH_SIZE);
    const outboxDeleted = await notificationsRepo.pruneFinished(cutoff, PRUNE_BATCH_SIZE);
    const verificationDeleted = authRes.emailVerificationTokensDeleted ?? 0;
    const whatsappOtpDeleted = authRes.whatsappOtpTokensDeleted ?? 0;
    totalRefreshDeleted += authRes.refreshTokensDeleted;
    totalResetDeleted += authRes.passwordResetTokensDeleted;
    totalVerificationDeleted += verificationDeleted;
    totalWhatsappOtpDeleted += whatsappOtpDeleted;
    totalOutboxDeleted += outboxDeleted;
    if (
      authRes.refreshTokensDeleted < PRUNE_BATCH_SIZE &&
      authRes.passwordResetTokensDeleted < PRUNE_BATCH_SIZE &&
      verificationDeleted < PRUNE_BATCH_SIZE &&
      whatsappOtpDeleted < PRUNE_BATCH_SIZE &&
      outboxDeleted < PRUNE_BATCH_SIZE
    ) {
      break;
    }
  }

  if (
    totalRefreshDeleted > 0 ||
    totalResetDeleted > 0 ||
    totalVerificationDeleted > 0 ||
    totalWhatsappOtpDeleted > 0 ||
    totalOutboxDeleted > 0
  ) {
    logger.info(
      {
        refreshTokensDeleted: totalRefreshDeleted,
        passwordResetTokensDeleted: totalResetDeleted,
        emailVerificationTokensDeleted: totalVerificationDeleted,
        whatsappOtpTokensDeleted: totalWhatsappOtpDeleted,
        mailOutboxDeleted: totalOutboxDeleted,
      },
      'maintenance prune sweep deleted expired records',
    );
  }
}, logger);

logger.info(
  {
    host: server.hostname,
    port: server.port,
    env: env.NODE_ENV,
  },
  'server listening',
);

let shuttingDown = false;

async function drainHttpServer(): Promise<void> {
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.stop(false),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, HTTP_DRAIN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (timedOut) {
    logger.warn('HTTP drain timeout exceeded; forcing remaining connections closed');
    await server.stop(true);
  }
}

async function runShutdownPhase(
  steps: ReadonlyArray<readonly [string, () => Promise<void>]>,
): Promise<boolean> {
  const results = await Promise.allSettled(steps.map(([, fn]) => fn()));
  let hadError = false;
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i];
    if (result?.status === 'rejected') {
      hadError = true;
      const step = steps[i]?.[0] ?? 'unknown';
      logger.error({ err: result.reason, step }, 'error during graceful shutdown step');
    }
  }
  return hadError;
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, 'received shutdown signal; draining in-flight requests');

  // Stop HTTP intake and background workers concurrently so total shutdown stays
  // well within standard 15-30s container termination grace periods.
  const phase1Err = await runShutdownPhase([
    ['drainHttpServer', drainHttpServer],
    ['stopMailWorker', stopMailWorker],
    ['stopOrderExpiryWorker', stopOrderExpiryWorker],
    ['stopMediaCleanupWorker', stopMediaCleanupWorker],
    ['stopMaintenanceWorker', stopMaintenanceWorker],
  ]);
  const phase2Err = await runShutdownPhase([
    ['drainImageSanitizer', () => drainImageSanitizer(5_000)],
    ['drainRevalidateRequests', () => drainRevalidateRequests(3_000)],
  ]);
  const phase3Err = await runShutdownPhase([
    ['closeRedis', closeRedis],
    ['closeDb', closeDb],
  ]);

  const hadError = phase1Err || phase2Err || phase3Err;
  logger.info({ hadError }, 'graceful shutdown complete');
  logger.flush();
  process.exit(hadError ? 1 : 0);
}

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM');
});

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT');
});

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaught exception; initiating shutdown');
  void gracefulShutdown('uncaughtException');
});
