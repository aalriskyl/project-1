import { and, eq } from 'drizzle-orm';
import { db, type Database } from '@/db/client.ts';
import { slugRedirects } from '@/db/schema/redirects.ts';
import { StructuredDataTypeSchema } from '@/modules/seo/seo.schema.ts';
import type { RedirectRecord, RedirectRepository } from '@/types/redirects.types.ts';

export const noopRedirectRepository: RedirectRepository = {
  claimSlug: () => Promise.resolve(),
  recordSlugChange: () => Promise.resolve(),
  findByOldSlug: () => Promise.resolve(null),
};

export function createRedirectRepository(database: Database = db): RedirectRepository {
  return {
    async claimSlug(entityType, slug): Promise<void> {
      await database
        .delete(slugRedirects)
        .where(and(eq(slugRedirects.entityType, entityType), eq(slugRedirects.oldSlug, slug)));
    },

    async recordSlugChange(entityType, oldSlug, newSlug): Promise<void> {
      if (oldSlug === newSlug) return;

      await database.transaction(async (tx) => {
        // Drop a mapping that would point back to a slug which is live again.
        await tx
          .delete(slugRedirects)
          .where(and(eq(slugRedirects.entityType, entityType), eq(slugRedirects.oldSlug, newSlug)));

        // Collapse chains: anything that used to point at oldSlug now points at newSlug.
        await tx
          .update(slugRedirects)
          .set({ newSlug })
          .where(and(eq(slugRedirects.entityType, entityType), eq(slugRedirects.newSlug, oldSlug)));

        await tx
          .insert(slugRedirects)
          .values({ entityType, oldSlug, newSlug })
          .onConflictDoUpdate({
            target: [slugRedirects.entityType, slugRedirects.oldSlug],
            set: { newSlug, createdAt: new Date() },
          });
      });
    },

    async findByOldSlug(entityType, oldSlug): Promise<RedirectRecord | null> {
      const [row] = await database
        .select()
        .from(slugRedirects)
        .where(and(eq(slugRedirects.entityType, entityType), eq(slugRedirects.oldSlug, oldSlug)))
        .limit(1);
      if (row === undefined) return null;
      return {
        entityType: StructuredDataTypeSchema.parse(row.entityType),
        oldSlug: row.oldSlug,
        newSlug: row.newSlug,
        createdAt: row.createdAt.toISOString(),
      };
    },
  };
}
