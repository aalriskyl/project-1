import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import type { Database } from '@/db/client.ts';
import { mailOutbox } from '@/db/schema/mail-outbox.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { NotificationsRepository } from '@/types/notifications.types.ts';

export const MAX_MAIL_ATTEMPTS = 8;
export function createNotificationsRepository(db: Database): NotificationsRepository {
  return {
    async enqueue(delivery) {
      await db.insert(mailOutbox).values(delivery);
    },
    async claim(now) {
      // Fast read-only probe against `mail_outbox_pending_idx` avoids opening a write
      // transaction on every idle worker poll when nothing is due or stale.
      const [pending] = await db
        .select({ id: mailOutbox.id })
        .from(mailOutbox)
        .where(
          and(
            isNull(mailOutbox.finishedAt),
            or(isNull(mailOutbox.leaseUntil), lte(mailOutbox.leaseUntil, now)),
            or(
              lte(mailOutbox.nextAttemptAt, now),
              lte(mailOutbox.expiresAt, now),
              gte(mailOutbox.attempts, MAX_MAIL_ATTEMPTS),
            ),
          ),
        )
        .limit(1);
      if (pending === undefined) {
        return null;
      }

      return db.transaction(async (tx) => {
        // Bound expired/exhausted cleanup with SKIP LOCKED so multi-replica workers never
        // contend on bulk updates during expiry spikes.
        const staleRows = await tx
          .select({ id: mailOutbox.id })
          .from(mailOutbox)
          .where(
            and(
              isNull(mailOutbox.finishedAt),
              // Never wipe payload/lease while another worker is actively sending.
              or(isNull(mailOutbox.leaseUntil), lte(mailOutbox.leaseUntil, now)),
              or(lte(mailOutbox.expiresAt, now), gte(mailOutbox.attempts, MAX_MAIL_ATTEMPTS)),
            ),
          )
          .limit(50)
          .for('update', { skipLocked: true });
        if (staleRows.length > 0) {
          await tx
            .update(mailOutbox)
            .set({ finishedAt: now, payload: null, leaseId: null, leaseUntil: null })
            .where(
              inArray(
                mailOutbox.id,
                staleRows.map((stale) => stale.id),
              ),
            );
        }
        const [row] = await tx
          .select()
          .from(mailOutbox)
          .where(
            and(
              isNull(mailOutbox.finishedAt),
              gt(mailOutbox.expiresAt, now),
              lt(mailOutbox.attempts, MAX_MAIL_ATTEMPTS),
              lte(mailOutbox.nextAttemptAt, now),
              or(isNull(mailOutbox.leaseUntil), lte(mailOutbox.leaseUntil, now)),
            ),
          )
          .orderBy(mailOutbox.nextAttemptAt, mailOutbox.id)
          .limit(1)
          .for('update', { skipLocked: true });
        if (!row) return null;
        const [claimed] = await tx
          .update(mailOutbox)
          .set({
            attempts: row.attempts + 1,
            leaseId: generateId(),
            leaseUntil: new Date(now.getTime() + 30_000),
          })
          .where(eq(mailOutbox.id, row.id))
          .returning();
        return claimed ?? null;
      });
    },
    async finish(id, leaseId, now) {
      await db
        .update(mailOutbox)
        .set({ finishedAt: now, payload: null, leaseUntil: null, leaseId: null })
        .where(and(eq(mailOutbox.id, id), eq(mailOutbox.leaseId, leaseId)));
    },
    async retry(id, leaseId, nextAttemptAt) {
      await db
        .update(mailOutbox)
        .set({ nextAttemptAt, leaseUntil: null, leaseId: null })
        .where(and(eq(mailOutbox.id, id), eq(mailOutbox.leaseId, leaseId)));
    },
    async pruneFinished(olderThan, batchLimit = 500) {
      const doomed = await db
        .select({ id: mailOutbox.id })
        .from(mailOutbox)
        .where(and(isNotNull(mailOutbox.finishedAt), lt(mailOutbox.finishedAt, olderThan)))
        .limit(batchLimit);
      if (doomed.length === 0) return 0;
      const deleted = await db
        .delete(mailOutbox)
        .where(
          inArray(
            mailOutbox.id,
            doomed.map((row) => row.id),
          ),
        )
        .returning({ id: mailOutbox.id });
      return deleted.length;
    },
  };
}
