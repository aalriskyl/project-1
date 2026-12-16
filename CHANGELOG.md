# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased] — 2026-11-30

### Added

- `bun run media:strip-review-metadata` removes EXIF/GPS metadata from review photos published before uploads were sanitized (dry run unless `--yes`).
- `bun run bench` (`scripts/benchmark-products.ts`) measures cold/avg/p95/min/max latency for storefront and regions read paths via `app.request()`; `BENCH_ITERATIONS` controls sample size.
- `analyzeTables()` runs `ANALYZE` after the region and Tsuzumi bulk seeders, failing soft with a warning for roles without `MAINTAIN`.
- Page-mode storefront searches (`?q=`, `specs`, price, rating) are Redis-cached with order-independent spec keys, normalized query text, and the effective sort; cursor pages stay uncached.
- Shared `createWarnThrottler()` utility replaces duplicated warning-throttle logic in the Redis cache and rate-limit store.
- Generated `api_service` Postgres role on the dev project with `BYPASSRLS`, `MAINTAIN`, bounded timeouts, and `pg_trgm.word_similarity_threshold = 0.45`; runbook updated with the extension-preload requirement.
- `GET /v1/seo/sitemap/page` — cursor-paged sitemap entries for one entity type (`type`, `limit`, `cursor`), while `/v1/seo/sitemap` keeps its existing all-groups response.
- Regression tests for cache keys, fuzzy-threshold parity, the `/v1/products/by-id/{id}` route, and SEO cache/no-index/paging behavior.

### Changed

- Redis rate-limit failures now degrade to a bounded per-instance in-memory limiter instead of returning 503; effective limit becomes `max × replicas` while degraded. Removed the dead `RATE_LIMIT_UNAVAILABLE` error code and regenerated OpenAPI/Postman.
- In-memory fuzzy threshold raised from 0.35 to 0.45 to match the hardened role setting; a drift test compares the code constant with the runbook.
- Admin routers now enforce the role once via `requireAdmin` middleware; handlers use the non-checking `getRequiredUser()`.
- `rejectControlChars` uses Hono's cached `c.req.text()` instead of cloning the raw request body.
- SEO HTTP cache windows: sitemap/structured-data `s-maxage` and `stale-while-revalidate` are 600s (matching the Redis TTL); redirect lookups use a short 60s window because they have no tag invalidation.
- `Token Admin` Postman environment now mirrors all variables used by the collection.

### Fixed

- Uploaded images are stored with a one-year immutable `Cache-Control`. The upload-URL response lists it in `requiredHeaders`; clients must send it on the `PUT`.
- Customer review photos are uploaded to a private bucket, re-encoded with `sharp` and published without EXIF/GPS metadata (migration `0046`, new `SUPABASE_REVIEW_UPLOAD_BUCKET`).
- Restoring a deleted or deactivated review no longer leaves its photos eligible for orphan cleanup; migration `0046` rebuilds missing references. Reviews deleted by their author drop their photos.
- Unused uploads are deleted hourly when `MEDIA_CLEANUP_ENABLED=true`; images used as warranty certificates are never swept.
- CI now runs on pushes to `master`, the actual default branch.
- Database connections can verify the server certificate and hostname through the new `DATABASE_CA_CERT` variable (or `sslmode=verify-full`); production logs a warning when neither is set.
- Concurrent payment retries on different replicas can no longer create two invoices for one order. A retry that overlaps another attempt returns 409 `PAYMENT_ATTEMPT_IN_PROGRESS` (migration `0045`).
- `/ready` no longer fails when only Redis is down, matching the app's in-memory fallbacks.
- `CLIENT_IP_SOURCE=railway` resolves the real client IP behind Railway's edge for rate limits; audit logs now record the resolved client IP instead of the proxy's.
- Admin bulk delete/deactivate (products, articles, categories, reviews), bulk article publish, and all bulk review moderation no longer fail with a 500: raw `Date` values in `sql` templates are now bound as ISO timestamps.
- Paper.id webhooks accept the callback secret from the documented `?token=` query parameter as well as the `X-Paper-Webhook-Token` header.
- Paper.id webhooks return 503 instead of 401 when the invoice status cannot be confirmed, so genuine payment notifications can be redelivered.
- The order-expiry sweep confirms with the payment gateway before expiring an order: missed payments are applied, and orders the gateway cannot confirm wait for the next sweep.
- Webhooks that reference an unknown invoice are logged as errors instead of being dropped silently.
- Product cache keys can no longer be forged with `:`/`=` in `q` or spec values; keys are canonical JSON with a v2 prefix.
- A latent cache-collision bug where `?q=` without `sort` keyed as `newest` while the query ran `relevance`.
- `/v1/seo/structured-data` now returns 404 for entities marked `noIndex`, consistent with the sitemap.
- README drift: stale `0020` migration guidance, product `search_vector` shape, trigram threshold, and caching/rate-limit descriptions.
- Restored the full regions test coverage (ETag/304, NUL injection, multi-word search, no-write-endpoint checks) and stronger Postman assertions.
- Removed fixed-duration sleeps from cache/reconnect tests in favor of condition-based polling and zero-length windows.
- Fixed the Supabase runbook failing with `42501` because `pg_trgm` GUCs require the extension to be loaded in the session first.
