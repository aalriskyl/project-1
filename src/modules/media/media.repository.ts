import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  notExists,
  or,
  type SQL,
} from 'drizzle-orm';
import { escapeLikePattern } from '@/lib/api/search.ts';
import type { Database } from '@/db/client.ts';
import { mediaReferences, mediaUploads } from '@/db/schema/media-uploads.ts';
import { warranties } from '@/db/schema/warranties.ts';
import { lockMediaEntity, lockOrphanSweep } from '@/modules/media/media-attachments.repository.ts';
import type { MediaTransaction } from '@/types/media-attachments.types.ts';
import type { MediaRepository } from '@/types/media.types.ts';

const ORPHAN_CLAIM_LEASE_MS = 15 * 60 * 1_000;

function buildUnreferencedCondition(tx: MediaTransaction): SQL | undefined {
  return and(
    notExists(
      tx
        .select({ id: mediaReferences.uploadId })
        .from(mediaReferences)
        .where(eq(mediaReferences.uploadId, mediaUploads.id)),
    ),
    // Warranty certificates accept any URL and are not tracked in media_references.
    notExists(
      tx
        .select({ id: warranties.id })
        .from(warranties)
        .where(eq(warranties.certificateUrl, mediaUploads.publicUrl)),
    ),
  );
}

export function createMediaRepository(db: Database): MediaRepository {
  return {
    async recordUpload(input) {
      const [created] = await db.insert(mediaUploads).values(input).returning();
      if (created === undefined) throw new Error('Failed to record media upload');
      return created;
    },
    async findById(id) {
      const [row] = await db.select().from(mediaUploads).where(eq(mediaUploads.id, id));
      return row ?? null;
    },
    async countUserUploadsSince({ userId, objectPathPrefix, since }) {
      const [row] = await db
        .select({ total: count() })
        .from(mediaUploads)
        .where(
          and(
            eq(mediaUploads.uploadedBy, userId),
            like(mediaUploads.objectPath, `${escapeLikePattern(objectPathPrefix)}%`),
            gte(mediaUploads.createdAt, since),
          ),
        );
      return row?.total ?? 0;
    },
    async markVerified(id, verifiedAt, published) {
      return db.transaction(async (tx) => {
        await lockMediaEntity(tx, 'uploads', id);
        const [row] = await tx
          .update(mediaUploads)
          .set({ verifiedAt, ...published })
          .where(
            and(
              eq(mediaUploads.id, id),
              isNull(mediaUploads.deletedAt),
              isNull(mediaUploads.deletingAt),
            ),
          )
          .returning();
        return row ?? null;
      });
    },
    async listVerifiedUploads({ objectPathPrefix, afterId, limit }) {
      return db
        .select()
        .from(mediaUploads)
        .where(
          and(
            like(mediaUploads.objectPath, `${escapeLikePattern(objectPathPrefix)}%`),
            isNotNull(mediaUploads.verifiedAt),
            isNull(mediaUploads.deletedAt),
            isNull(mediaUploads.deletingAt),
            afterId !== undefined ? gt(mediaUploads.id, afterId) : undefined,
          ),
        )
        .orderBy(asc(mediaUploads.id))
        .limit(limit);
    },
    async claimOrphans({ olderThan, limit }) {
      return db.transaction(async (tx) => {
        await lockOrphanSweep(tx);
        const now = new Date();
        const staleClaimCutoff = new Date(now.getTime() - ORPHAN_CLAIM_LEASE_MS);
        const rows = await tx
          .select()
          .from(mediaUploads)
          .where(
            and(
              isNull(mediaUploads.deletedAt),
              or(isNull(mediaUploads.deletingAt), lte(mediaUploads.deletingAt, staleClaimCutoff)),
              lte(mediaUploads.createdAt, olderThan),
              buildUnreferencedCondition(tx),
            ),
          )
          .orderBy(asc(mediaUploads.createdAt), asc(mediaUploads.id))
          .limit(limit);
        if (rows.length === 0) return [];

        // Acquire per-upload locks in canonical ID order (matching syncMediaReferences)
        // so concurrent attachments and sweeps can never deadlock.
        const sortedById = [...rows].sort((a, b) => a.id.localeCompare(b.id));
        for (const row of sortedById) {
          await lockMediaEntity(tx, 'uploads', row.id);
        }
        const stillOrphaned = await tx
          .select({ id: mediaUploads.id })
          .from(mediaUploads)
          .where(
            and(
              inArray(
                mediaUploads.id,
                rows.map((r) => r.id),
              ),
              isNull(mediaUploads.deletedAt),
              or(isNull(mediaUploads.deletingAt), lte(mediaUploads.deletingAt, staleClaimCutoff)),
              buildUnreferencedCondition(tx),
            ),
          );
        const claimableIds = new Set(stillOrphaned.map((row) => row.id));
        const claimable = rows.filter((row) => claimableIds.has(row.id));
        if (claimable.length > 0)
          await tx
            .update(mediaUploads)
            .set({ deletingAt: now })
            .where(
              inArray(
                mediaUploads.id,
                claimable.map((r) => r.id),
              ),
            );
        return claimable.map((row) => ({ ...row, deletingAt: now }));
      });
    },
    async releaseOrphanClaims(claims) {
      if (claims.length === 0) return;
      // Compare-and-swap on the exact lease timestamp so a sweep cannot clear a
      // lease that a later sweep has already re-claimed.
      const matchClaims = claims.map((claim) =>
        and(eq(mediaUploads.id, claim.id), eq(mediaUploads.deletingAt, claim.deletingAt)),
      );
      await db
        .update(mediaUploads)
        .set({ deletingAt: null })
        .where(and(isNull(mediaUploads.deletedAt), or(...matchClaims)));
    },
    async markDeletedByIds(ids, deletedAt) {
      if (ids.length > 0)
        await db
          .update(mediaUploads)
          .set({ deletedAt })
          .where(inArray(mediaUploads.id, [...ids]));
    },
  };
}
