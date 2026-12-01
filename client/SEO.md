# Frontend SEO guide (Next.js App Router)

API base: `https://project-1-production-a71136e5.up.railway.app`

## SEO endpoints

| Endpoint                                                               | Purpose                                                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /v1/seo/sitemap`                                                  | Indexable slugs + `updatedAt`, grouped by `categories`, `products`, `articles` |
| `GET /v1/seo/sitemap/page?type=product&limit=500&cursor=...`           | Cursor-paged sitemap for large datasets (>50,000 entries)                      |
| `GET /v1/seo/structured-data?type=product\|category\|article&slug=...` | schema.org `@graph` (Product/CollectionPage/Article + BreadcrumbList)          |
| `GET /v1/seo/redirect?type=...&slug=...`                               | Resolve an old slug to its current slug (301 target)                           |

All are public GETs with `Cache-Control: public, max-age=300, s-maxage=600, stale-while-revalidate=600` and weak ETags.

## Current deployment audit (2026-12-01)

- Sitemap returns 101 categories, 795 products, 219 articles — exactly the indexable set (`no_index = false` for all 1,115 rows).
- JSON-LD graphs verified: product → `Product, BreadcrumbList`; category → `CollectionPage, BreadcrumbList`; article → `Article, BreadcrumbList`.
- `slug_redirects` is empty — no 301 mappings registered yet.
- Missing metadata in the copied dataset: meta description on 39 products and 44 categories; OG image on 2 products, 78 categories, 4 articles. Meta titles and focus keywords are populated everywhere.

⚠️ **Blocking config issue:** `PUBLIC_SITE_URL` is unset, so the API falls back to the first CORS origin and emits canonical URLs like
`http://localhost:5173/products/...` in JSON-LD. Set `PUBLIC_SITE_URL` to the real site origin before shipping any JSON-LD to production. Until then, build canonicals in the frontend from your own site URL and do not reuse the API's JSON-LD URLs verbatim.

## Site URL config

```ts
// lib/site.ts
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? 'http://localhost:5173';
export const API_URL =
  process.env.NEXT_PUBLIC_API_URL ?? 'https://project-1-production-a71136e5.up.railway.app';
```

Use `SITE_URL` for every canonical, sitemap entry, robots entry, and JSON-LD URL. Never use the API's CORS origin as the public site origin.

## `app/sitemap.ts`

```ts
import type { MetadataRoute } from 'next';
import { API_URL, SITE_URL } from '@/lib/site';

export const revalidate = 600; // matches the API's s-maxage

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const res = await fetch(`${API_URL}/v1/seo/sitemap`, { next: { revalidate: 600 } });
  if (!res.ok) return [];
  const { data } = (await res.json()) as {
    data: Record<string, { slug: string; updatedAt: string }[]>;
  };
  const paths: Record<string, string> = {
    categories: '/categories/',
    products: '/products/',
    articles: '/articles/',
  };
  return Object.entries(data).flatMap(([group, entries]) =>
    entries.map((entry) => ({
      url: `${SITE_URL}${paths[group] ?? '/'}${entry.slug}`,
      lastModified: new Date(entry.updatedAt),
      changeFrequency: 'weekly' as const,
      priority: group === 'products' ? 0.8 : 0.6,
    })),
  );
}
```

If the sitemap grows past 50,000 entries, page through `/v1/seo/sitemap/page` with
its `nextCursor` until it is null.

## `app/robots.ts`

```ts
import type { MetadataRoute } from 'next';
import { SITE_URL } from '@/lib/site';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/', disallow: ['/admin/', '/api/'] },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
```

## `generateMetadata` per detail page

```ts
export async function generateMetadata({ params }): Promise<Metadata> {
  const { slug } = await params;
  const res = await fetch(`${API_URL}/v1/products/${slug}`, { next: { revalidate: 600 } });
  if (!res.ok) return { title: 'Not found', robots: { index: false } };
  const { data } = await res.json();

  return {
    title: data.metaTitle ?? data.name,
    description: data.metaDescription ?? data.excerpt ?? undefined,
    alternates: { canonical: `${SITE_URL}/products/${data.slug}` },
    openGraph: { images: data.ogImageUrl ? [data.ogImageUrl] : [] },
    robots: data.noIndex ? { index: false, follow: false } : undefined,
  };
}
```

Do the same for categories and articles; use `/v1/categories/{slug}` and `/v1/articles/{slug}`. Metadata must be server-rendered — never fetch it in a client component.

## JSON-LD injection

```tsx
const res = await fetch(
  `${API_URL}/v1/seo/structured-data?type=product&slug=${encodeURIComponent(slug)}`,
  { next: { revalidate: 600 } },
);
const { data } = await res.json();

<script
  type="application/ld+json"
  dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, '\\u003c') }}
/>;
```

Escape `<` to prevent breaking out of the script tag. Confirm every `url` in the graph starts with `SITE_URL`; if it still says `localhost:5173`, fix `PUBLIC_SITE_URL` on the API rather than patching the payload in the frontend.

## 301 redirects for renamed slugs

```ts
const res = await fetch(
  `${API_URL}/v1/seo/redirect?type=product&slug=${encodeURIComponent(oldSlug)}`,
);
if (res.ok) {
  const { data } = await res.json();
  if (data.permanent) {
    return NextResponse.redirect(
      new URL(`/products/${data.newSlug}`, SITE_URL),
      301, // permanent
    );
  }
}
```

Unknown slugs return 404 — fall through to your normal not-found page.

## Caching and invalidation

- Set `next: { revalidate: 600 }` on SEO fetches to match the API's `s-maxage`.
- After an admin write, invalidate the affected route/tag; on-demand revalidation via `NEXTJS_REVALIDATE_URL` + `NEXTJS_REVALIDATE_SECRET` is not configured on this deployment.
- Backfill the missing meta descriptions and OG images listed above before pushing SEO hard — those fields feed `generateMetadata` and social previews directly.
