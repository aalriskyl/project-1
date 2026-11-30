import type { MailOutboxRow, NewMailDelivery } from '@/db/schema/mail-outbox.ts';

export interface NotificationsRepository {
  enqueue(delivery: NewMailDelivery): Promise<void>;
  claim(now: Date): Promise<MailOutboxRow | null>;
  finish(id: string, leaseId: string, now: Date): Promise<void>;
  retry(id: string, leaseId: string, nextAttemptAt: Date): Promise<void>;
  pruneFinished(olderThan: Date, batchLimit?: number): Promise<number>;
}
