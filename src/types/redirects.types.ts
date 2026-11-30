import type { StructuredDataType } from '@/modules/seo/seo.schema.ts';

export interface RedirectRecord {
  readonly entityType: StructuredDataType;
  readonly oldSlug: string;
  readonly newSlug: string;
  readonly createdAt: string;
}

export interface RedirectRepository {
  /** Removes any redirect whose old slug is being claimed by a newly created entity. */
  claimSlug(entityType: StructuredDataType, slug: string): Promise<void>;
  /** Records `oldSlug -> newSlug` and repoints redirects that previously targeted `oldSlug`. */
  recordSlugChange(entityType: StructuredDataType, oldSlug: string, newSlug: string): Promise<void>;
  findByOldSlug(entityType: StructuredDataType, oldSlug: string): Promise<RedirectRecord | null>;
}
