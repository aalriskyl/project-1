import { describe, expect, test } from 'bun:test';
import {
  type CatalogSnapshot,
  deriveBrandSlug,
  deterministicUuidFromKey,
  extractExcerpt,
  htmlToMarkdown,
  normalizePositiveNumeric,
  transformCatalogSnapshot,
} from '@/db/seed-tsuzumi.ts';

describe('Tsuzumi live catalog importer helpers', () => {
  test('converts HTML descriptions to clean sanitized Markdown without scripts or unsafe links', () => {
    const html =
      '<h2>Spesifikasi</h2><p>Mesin <strong>Perkins</strong> &amp; Yanmar<br>Kapasitas 30&nbsp;kVA</p>' +
      '<ul><li>Silent canopy</li><li><a href="https://tsuzumijapan.com">Resmi</a></li>' +
      '<li><a href="javascript:alert(1)">Bad Link</a></li></ul>' +
      '<script>alert("xss")</script>';

    const md = htmlToMarkdown(html);
    expect(md).toContain('## Spesifikasi');
    expect(md).toContain('**Perkins** & Yanmar');
    expect(md).toContain('- Silent canopy');
    expect(md).toContain('[Resmi](https://tsuzumijapan.com)');
    expect(md).not.toContain('javascript:');
    expect(md).not.toContain('<script');
    expect(extractExcerpt(md, 37)).toBe('Spesifikasi Mesin Perkins & Yanmar...');
  });

  test('generates deterministic RFC 4122 UUIDs, detects brands cleanly, and formats positive dimensions', () => {
    const uuidA = deterministicUuidFromKey('tsuzumi-article', '6b091f2844ee80a7c9946347');
    const uuidB = deterministicUuidFromKey('tsuzumi-article', '6b091f2844ee80a7c9946347');
    const uuidC = deterministicUuidFromKey('tsuzumi-article', '6b091f2844ee80a7c9946348');

    expect(uuidA).toBe(uuidB);
    expect(uuidA).not.toBe(uuidC);
    expect(uuidA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    expect(deriveBrandSlug('Genset Silent 42.5 Kva Tsuzumi Engine Powered by Yanmar')).toBe(
      'yanmar',
    );
    expect(deriveBrandSlug('Genset Silent Diesel Tsuzumi TDG20000')).toBe('tsuzumi');
    expect(deriveBrandSlug('Generic Rubber Mounting Bracket')).toBeNull();

    expect(normalizePositiveNumeric(4.45)).toBe('4.45');
    expect(normalizePositiveNumeric(0)).toBeNull();
    expect(normalizePositiveNumeric(-5)).toBeNull();
  });

  test('transforms categories, falls back for deleted subcategories, resolves sparepart links, and deduplicates slugs', () => {
    const rootCatId = '11111111-1111-4111-8111-111111111111';
    const spareCatId = '22222222-2222-4222-8222-222222222222';
    const activeSubId = '33333333-3333-4333-8333-333333333333';
    const deletedSubId = '44444444-4444-4444-8444-444444444444';
    const gensetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const sparepartId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const fallbackProdId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const snapshot: CatalogSnapshot = {
      fetchedAt: '2026-11-30T00:00:00.000Z',
      categories: [
        {
          id: rootCatId,
          name: 'Genset',
          desc: '<p>Generator set</p>',
          url_image: 'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/cat.png',
          deleted_at: null,
          sub_categories: [
            {
              id: activeSubId,
              category_id: rootCatId,
              name: 'Genset Silent',
              desc: '',
              deleted_at: null,
            },
            {
              id: deletedSubId,
              category_id: rootCatId,
              name: 'Deleted Sub',
              desc: '',
              deleted_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
        {
          id: spareCatId,
          name: 'Sparepart',
          deleted_at: null,
        },
      ],
      subCategories: [],
      products: [
        {
          id: gensetId,
          name: 'Genset Perkins 30 kVA',
          slug: 'genset-test',
          type: 'product',
          category_id: rootCatId,
          sub_category_id: activeSubId,
          price: 0,
          stock: -3,
          length: 200,
          width: 90,
          height: 120,
          weight: 850.5,
          is_best_product: true,
          productImages: [
            {
              id: 'img-2',
              image: 'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/b.png',
              order: 2,
            },
            {
              id: 'img-1',
              image: 'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/a.png',
              order: 1,
            },
          ],
          videos: ['https://www.youtube.com/watch?v=ObH3ZNu6OFU'],
          sparepart_products: [gensetId],
          deleted_at: null,
        },
        {
          id: sparepartId,
          name: 'AVR Tsuzumi',
          slug: 'genset-test',
          type: 'sparepart',
          category_id: spareCatId,
          sub_category_id: null,
          price: 1_500_000,
          stock: 12,
          sparepart_products: [gensetId, '99999999-9999-4999-8999-999999999999'],
          deleted_at: null,
        },
        {
          id: fallbackProdId,
          name: 'Unit under deleted subcat',
          slug: 'compare',
          type: 'product',
          category_id: rootCatId,
          sub_category_id: deletedSubId,
          price: 5_000_000,
          stock: 1,
          deleted_at: null,
        },
      ],
      articles: [
        {
          id: '6b091f2844ee80a7c9946347',
          title: 'Panduan Perawatan Genset',
          slug: 'panduan-perawatan:-genset',
          photo: 'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/art.jpg',
          content: '<p>Lakukan servis berkala.</p>',
          created_at: '2026-11-27T06:11:52.714Z',
          updated_at: '2026-11-27T06:19:09.605Z',
        },
      ],
    };

    const result = transformCatalogSnapshot(snapshot);
    expect(result.rootCategories).toHaveLength(2);
    expect(result.subCategories).toHaveLength(1);
    expect(result.subCategories[0]?.id).toBe(activeSubId);

    expect(result.products).toHaveLength(3);
    const p1 = result.products.find((p) => p.id === gensetId);
    expect(p1?.categoryId).toBe(activeSubId);
    expect(p1?.requiresQuote).toBe(true);
    expect(p1?.stock).toBe(0);
    expect(p1?.brandSlug).toBe('perkins');
    expect(p1?.primaryImageUrl).toBe(
      'https://tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com/a.png',
    );
    expect(p1?.media).toHaveLength(3);
    expect(p1?.weightKg).toBe('850.50');

    const p2 = result.products.find((p) => p.id === sparepartId);
    expect(p2?.productType).toBe('sparepart');
    expect(p2?.slug).toBe('genset-test-2');

    const p3 = result.products.find((p) => p.id === fallbackProdId);
    expect(p3?.categoryId).toBe(rootCatId);
    expect(p3?.slug).not.toBe('compare');

    // Only valid non-self equipment -> sparepart link survives
    expect(result.sparepartLinks).toEqual([
      { parentProductId: gensetId, sparepartProductId: sparepartId },
    ]);

    expect(result.articles).toHaveLength(1);
    expect(result.articles[0]?.slug).toBe('panduan-perawatan-genset');
    expect(result.articles[0]?.isPublished).toBe(true);
    expect(result.articles[0]?.publishedAt).toBeInstanceOf(Date);
  });
});
