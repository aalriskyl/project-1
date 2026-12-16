import { describe, expect, test } from 'bun:test';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { mediaReferences } from '@/db/schema/media-uploads.ts';
import { MEDIA_FOLDERS } from '@/lib/integrations/storage.ts';
import { mediaEntityLockKey } from '@/modules/media/media-attachments.repository.ts';

describe('media advisory lock keys', () => {
  test('are stable per entity and distinct across entities', () => {
    const productA = mediaEntityLockKey('products', 'product-a');
    const productB = mediaEntityLockKey('products', 'product-b');
    const categoryA = mediaEntityLockKey('categories', 'product-a');

    expect(mediaEntityLockKey('products', 'product-a')).toBe(productA);
    expect(productA).not.toBe(productB);
    expect(productA).not.toBe(categoryA);
  });

  test('media_references_owner_type_chk allows every MEDIA_FOLDERS value plus uploads', () => {
    const { checks } = getTableConfig(mediaReferences);
    const ownerCheck = checks.find((c) => c.name === 'media_references_owner_type_chk');
    expect(ownerCheck).toBeDefined();
    if (ownerCheck === undefined) return;

    const sqlText = new PgDialect().sqlToQuery(ownerCheck.value).sql;
    for (const owner of [...MEDIA_FOLDERS, 'uploads']) {
      expect(sqlText).toContain(`'${owner}'`);
    }
  });
});
