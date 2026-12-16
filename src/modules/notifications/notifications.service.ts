import type { Logger } from 'pino';
import { decryptOutboxMail } from '@/lib/integrations/mail-outbox-crypto.ts';
import type { MailProvider } from '@/lib/integrations/mailer.ts';
import type { NotificationsRepository } from '@/types/notifications.types.ts';
import { MAX_MAIL_ATTEMPTS } from '@/modules/notifications/notifications.repository.ts';

export interface NotificationsService {
  processNext(): Promise<boolean>;
}
export function createNotificationsService(
  repo: NotificationsRepository,
  mailer: MailProvider,
  key: string,
  logger: Logger,
  now: () => Date = () => new Date(),
): NotificationsService {
  return {
    async processNext() {
      const row = await repo.claim(now());
      if (!row) return false;
      if (!row.leaseId) throw new Error('Invalid claimed mail delivery');
      if (!row.payload) {
        await repo.finish(row.id, row.leaseId, now());
        logger.error(
          { deliveryId: row.id },
          'mail outbox delivery had empty payload; marked finished',
        );
        return true;
      }

      let message: Awaited<ReturnType<typeof decryptOutboxMail>>;
      try {
        message = await decryptOutboxMail(row.payload, key);
      } catch {
        // Decryption or payload schema corruption is permanent; fail fast without 8 retries.
        await repo.finish(row.id, row.leaseId, now());
        logger.error(
          { deliveryId: row.id, attempt: row.attempts },
          'mail outbox payload failed decryption/validation; marked finished without retry',
        );
        return true;
      }

      const kind = message.kind;
      try {
        if (message.kind === 'inquiry') {
          await mailer.sendInquiryEmail({
            ...message.input,
            idempotencyKey: `inquiry/${row.id}`,
          });
        } else if (message.kind === 'email-verification') {
          await mailer.sendEmailVerificationEmail({
            ...message.input,
            idempotencyKey: `email-verification/${row.id}`,
          });
        } else if (message.kind === 'order-notification') {
          await mailer.sendOrderNotificationEmail({
            ...message.input,
            idempotencyKey: `order-notification/${row.id}`,
          });
        } else {
          await mailer.sendPasswordResetEmail({
            ...message.input,
            idempotencyKey: `password-reset/${row.id}`,
          });
        }
      } catch {
        // Never log the provider error object: it may contain recipient or request payloads.
        logger.warn(
          { deliveryId: row.id, attempt: row.attempts, kind },
          'mail outbox delivery failed',
        );
        if (row.attempts >= MAX_MAIL_ATTEMPTS || row.expiresAt <= now()) {
          await repo.finish(row.id, row.leaseId, now());
          logger.error({ deliveryId: row.id, kind }, 'mail outbox delivery exhausted');
        } else {
          const delayMs = Math.min(300_000, 5_000 * 2 ** (row.attempts - 1));
          await repo.retry(row.id, row.leaseId, new Date(now().getTime() + delayMs));
        }
        return true;
      }
      await repo.finish(row.id, row.leaseId, now());
      return true;
    },
  };
}
