# Project 1 API

Stateless, versioned REST API built with **Bun**, **Hono** (`@hono/zod-openapi`), **Zod**, and **Drizzle ORM** (`postgres-js`) targeting **Supabase PostgreSQL**.

## Architecture

```text
src/
  app.ts                 # Hono OpenAPI app composition (no listen; exported for tests & RPC)
  index.ts               # Bun.serve entry point + graceful SIGTERM/SIGINT shutdown
  v1/
    routes.ts            # Central /v1 router aggregator mounting feature modules
  config/
    env.ts               # Fail-fast Zod environment validation
  db/
    client.ts            # Reusable Supavisor-safe postgres-js pool (`prepare: false`)
    data/                # Read-only Kepmendagri Indonesian region dataset
    migrations/          # Drizzle SQL migrations (single source of truth, RLS enabled)
    refresh.ts           # Destructive local DB reset + re-seed helper
    schema/              # Auth, catalog, articles, products, reviews, inquiries, regions, redirects, media & mail outbox
    seed.ts              # Modular development data seeder
    seed-regions.ts      # Kepmendagri region importer (`db:seed:regions`)
    seeders/             # Per-domain idempotent seeders
  lib/
    api/                 # OpenAPI helpers, pagination, response envelope, search, status filters
    auth/                # JWT, Argon2id, hashing and ID generation
    cache/               # Redis JSON cache with versioned tag invalidation
    integrations/        # Redis, Supabase Storage, mailer, revalidation, Google OAuth
    logging/             # Structured pino logger (with Drizzle param scrubbing)
    shared/              # Errors, slug/SEO helpers, asset URL policy, linear markdown sanitizer
  middlewares/
    auth/                # JWT authentication and admin authorization
    cache/               # Public Cache-Control / ETag middleware
    error/               # Centralized error handler
    observability/       # Request ID and request logging
    security/            # Global/auth/RFQ rate limiting and NUL/depth JSON guard
  modules/
    auth/                # Custom auth (Argon2id, HS256 JWT, refresh token rotation + family reuse revocation)
    users/               # User profile, IDOR ownership checks, cursor-based pagination
    catalog/             # Categories, inherited specs and sitemap feed
    products/            # Product catalog, compare and spareparts
    articles/            # Draft/published Markdown articles and SEO metadata
    reviews/             # Authenticated-user reviews; purchase verification is not implemented
    media/               # Signed uploads, completion verification and reference-safe cleanup
    notifications/       # Encrypted password-reset & inquiry outbox, delivery leases and retries
    regions/             # Read-only Kepmendagri Indonesian administrative regions
    seo/                 # Sitemap feed, JSON-LD structured data and permanent slug redirects
    inquiries/           # Public RFQ / pre-order requests and admin workflow
  types/                 # Shared types: Hono `AppEnv`, common helpers, per-feature `*.types.ts`
  test/                  # All tests, mirrored by source area (modules/, lib/, middlewares/)
```

Feature modules normally contain `<feature>.repository.ts`, `<feature>.service.ts`, `<feature>.routes.ts`, and `<feature>.schema.ts`; a few have extra repository files (e.g. media attachments) or fewer (notifications has no public router/schema). Tests live under `src/test/modules/<feature>/`.

Layer boundaries strictly flow `routes → service → repository`. Services are framework-agnostic; repositories are the sole database layer.

Cross-layer types live in `src/types/<feature>.types.ts`: repository row shapes, filter interfaces and repository contracts. These are distinct from `<feature>.schema.ts`, which owns the Zod schemas and `z.infer` API types. Services, tests and app composition import cross-layer types from `src/types/`, never from `.repository.ts`.

## Getting Started

1. **Install dependencies**

   ```bash
   bun install
   ```

2. **Create a development database**

   Use a **separate** database for frontend work — never point a dev frontend at the production Supabase project. Two supported options:

   - **Supabase dev project** (recommended if you already use Supabase): create a second project, then copy its connection strings into `.env.dev` (start from `.env.dev.example`):
     - `DATABASE_URL`: **transaction pooler** (`:6543`) — used by the app; prepared statements are disabled automatically (`prepare: false`).
     - `DIRECT_URL`: **session pooler** (`:5432`, IPv4) or direct host — used **only** by `drizzle-kit` migrations.
   - **Local Postgres**: install PostgreSQL 17 (Docker Compose also provides `postgres-test`/`postgres` services) and use `postgresql://postgres:postgres@127.0.0.1:5432/project_1_dev` for both URLs.

   ```bash
   cp .env.dev.example .env.dev   # then edit the values
   ```

   Use a different `JWT_ACCESS_SECRET` from production. Redis is optional in development (in-memory rate limiting is used when `REDIS_URL` is unset).

3. **Migrate, seed, and start**

   Always pass the env file explicitly so you cannot accidentally use `.env` (production):

   ```bash
   bun --env-file=.env.dev run db:migrate
   bun --env-file=.env.dev run db:seed
   bun --env-file=.env.dev run db:seed:regions
   bun --env-file=.env.dev run dev
   ```

   Seed admin (override with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`): `admin@tsuzumi.test` / `dev-admin-password` from `.env.dev.example`. Other optional overrides: `SEED_USER_EMAIL`, `SEED_USER_PASSWORD`, `SEED_SUPERADMIN_EMAIL`, `SEED_SUPERADMIN_PASSWORD`. `SEED_ALLOW_PRODUCTION=true` and `DB_REFRESH_CONFIRM=true` bypass destructive-operation guards — never set them on production.

   - Liveness: `GET /health`
   - Readiness: `GET /ready` (checks the DB; a Redis outage only logs a warning)
   - OpenAPI 3.1 spec: `GET /v1/openapi.json` — generated from Zod; every `/v1` operation documents `429`, and authenticated operations document `403`.

## Frontend development

- **Base URL:** `http://localhost:3000`; all feature routes are under `/v1`.
- **CORS:** add your frontend origin to `CORS_ORIGINS` in `.env.dev` (defaults allow `http://localhost:3000` and `http://localhost:5173`).
- **Auth:** `POST /v1/auth/register` / `login` return an access token; send it as `Authorization: Bearer <token>`. Admin routes additionally require the seeded admin account. Access tokens are short-lived; use `/v1/auth/refresh` with the refresh token.
- **Public reads:** `/v1/categories`, `/v1/products`, `/v1/products/by-id/{id}`, `/v1/products/{slug}`, `/v1/articles`, `/v1/regions`, `/v1/seo/*`.
- **Product search:** `GET /v1/products?q=<text>` uses full-text (`tsvector`) plus indexable trigram word matching. The trigram threshold comes from `pg_trgm.word_similarity_threshold` on the database role (0.45 in `docs/supabase-role-hardening.sql`, PostgreSQL default 0.6 otherwise) — in-memory tests use 0.45 to match the runbook (a drift test enforces this); without the role setting, PostgreSQL's default 0.6 is stricter. When `?q=` is present, results default to `sort=relevance` (ranked by `ts_rank_cd` + word similarity) with a score-bearing keyset cursor; explicit `sort=newest|price_asc|price_desc|rating_desc` still works. `sort=relevance` without `?q=` returns `422`. Cursor pages are never response-cached; bounded `?page=` search/filter results are cached for 30s with tag invalidation.
- **RFQ form:** `POST /v1/inquiries` requires an `Idempotency-Key` header. Retries with the same key return the original receipt; reusing a key with a different body returns `409`.
- **Generated clients:** the Postman collection is exported to `postman/exports/project-1-api.postman_collection.json` (66 requests).

### Regions (Indonesia)

Public endpoints under `/v1/regions` expose the official Kepmendagri hierarchy (2025 decree): `GET /` (provinces), `GET /search?q=`, `GET /:code`, and `GET /:code/children`. Codes are dotted (`31.71.01.1001`) and the cursor is the last code.

Data is stored locally in the `regions` table and seeded from the MIT dataset that powers [wilayah.id](https://wilayah.id/) (`cahyadsn/wilayah`), covering 38 provinces, 514 regencies/cities, 7,285 districts and 83,762 kelurahan/desa. `bun run db:seed:regions` loads the checked-in snapshot; `bun run db:seed:regions:remote` fetches the same data live from `https://wilayah.id/api`; add `--refresh` to update the snapshot. The seeder is idempotent. See `src/db/data/README.md` for attribution. Official coding stops at village level — lower units (dusun/banjar/linkungan, RW, RT) have no authoritative national dataset.

### Deprecations

- `GET /v1/products/compare?slugs=<slug,slug>` is deprecated (RFC 8594 `Deprecation: true` and `Sunset` response headers; the parameter is flagged `deprecated` in OpenAPI). Use `?ids=<uuid,uuid>` instead: IDs survive slug renames, whereas a compare URL built from slugs breaks when a slug changes. To migrate, resolve each slug with `GET /v1/products/{slug}` (the detail response includes `id`), then pass those IDs. The `slugs` parameter will be removed after **26 Feb 2027** — removal is a breaking v1 change and will be announced separately, not shipped silently in a patch.

### SEO endpoints

- `GET /v1/seo/sitemap` — indexable slugs + `updatedAt` for `app/sitemap.ts`; capped at 50,000 per group.
- `GET /v1/seo/sitemap/page?type=category|product|article&limit=&cursor=` — cursor-paged entries for one group (ascending by slug), for sitemap files that outgrow the 50,000 cap.
- `GET /v1/seo/structured-data?type=product|category|article&slug=...` — schema.org `@graph` to inject into `<script type="application/ld+json">`; returns 404 for entities marked `noIndex`.
- `GET /v1/seo/redirect?type=product|category|article&slug=<old>` — permanent redirect target after a slug rename (404 when none).

`PUBLIC_SITE_URL` / `PUBLIC_SITE_NAME` control the absolute URLs in JSON-LD. When `PUBLIC_SITE_URL` is omitted, the first `CORS_ORIGINS` entry is used. Slug renames are recorded in `slug_redirects` by the admin update endpoints; the frontend should issue a 301 using the redirect lookup above.

Sitemap and structured-data responses use `Cache-Control: max-age=300, s-maxage=600, stale-while-revalidate=600`, matching the sitemap's 600s cache TTL. Redirect lookups have no tag invalidation, so they use a shorter `max-age=60, s-maxage=60`; the frontend should fetch them with `cache: 'no-store'` to guarantee immediate correctness after a rename.

### RFQ workflow

- `POST /v1/inquiries` — public; requires an `Idempotency-Key` header. Retries with the same key return the original receipt. Stricter rate limit (`INQUIRY_RATE_LIMIT_MAX`, default 10/window).
- `GET /v1/admin/inquiries` — paginated queue with `status` / `productId` filters (admin only).
- `PATCH /v1/admin/inquiries/{id}` — move a request to `new` / `contacted` / `closed`.

Set `INQUIRY_NOTIFICATION_EMAIL` to email new requests through the existing encrypted mail outbox; without it, requests are still stored. Apply all pending migrations (`bun run db:migrate`) before deploying. Reusing an idempotency key with a different body returns `409`.

## Benchmarking

`bun run bench` issues real read requests through `createApp()` against the configured database (and Redis, when configured), reporting cold, average, p95, min and max latency per endpoint. Set `BENCH_ITERATIONS` to change the sample size (default 20). It raises the in-process rate limits so benchmarking does not produce 429s; all requests are GETs. Bulk seeders run `ANALYZE` on the tables they load — if the connected role lacks `MAINTAIN`, they print a warning and you should run `ANALYZE` manually before trusting query plans.

## Scripts

| Script                       | Description                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `bun run dev`                | Start server with hot reload (`bun --hot src/index.ts`)                                  |
| `bun run start`              | Start production server                                                                  |
| `bun test`                   | Run unit & route tests (`TEST_DATABASE_URL` enables live Postgres integration suite)     |
| `bun run typecheck`          | Run strict TypeScript check (`tsc --noEmit`)                                             |
| `bun run lint`               | Run ESLint + Prettier check                                                              |
| `bun run format`             | Format codebase with Prettier                                                            |
| `bun run audit`              | Audit dependencies for known vulnerabilities                                             |
| `bun run bench`              | Measure cold/warm latency of the main storefront and regions read paths                  |
| `bun run db:generate`        | Generate SQL migrations from `src/db/schema`                                             |
| `bun run db:migrate`         | Apply pending migrations via `DIRECT_URL`                                                |
| `db:seed`                    | Seed development data (including the admin user)                                         |
| `db:seed:tsuzumi`            | Seed live Tsuzumi catalog/articles from snapshot (`--remote --refresh` updates snapshot) |
| `bun run db:seed:regions`    | Seed official Kepmendagri regions (`--remote --refresh` updates snapshot)                |
| `bun run db:refresh`         | Destructive: truncate local app tables and re-seed (`-- --yes` to confirm)               |
| `bun run db:studio`          | Launch Drizzle Studio                                                                    |
| `bun run docs:openapi`       | Regenerate `postman/specs/openapi.json` from the app                                     |
| `bun run docs:check`         | Fail if the OpenAPI snapshot is stale                                                    |
| `bun run docs:postman`       | Regenerate the Postman collection/environment exports                                    |
| `bun run docs:postman:check` | Fail if the Postman exports are stale (enforced in CI)                                   |

Toolchain versions are pinned in `bun.lock` and CI (`bun 1.4.5`). The `esbuild` override to `^0.28.2` keeps drizzle-kit's bundled loader compatible with that Bun toolchain on Windows; `bun run db:migrate` in CI exercises it on every PR.

## Security Conventions

- **CORS:** explicit origin allowlist; wildcards are rejected. In development and test, `http://localhost:3000` is the default when `CORS_ORIGINS` is unset. Production requires an explicit allowlist.
- **RLS everywhere:** Every table in `public` calls `.enableRLS()` in Drizzle so Supabase's auto-exposed PostgREST Data API denies `anon` access by default.
- **Custom Auth (Option B):** Passwords hashed with `Bun.password` (`argon2id`). Access tokens are short-lived `HS256` JWTs verified with pinned `alg`, `iss`, `aud`, and `exp`. Refresh tokens are stored as SHA-256 hashes and rotated atomically; replaying an already-rotated token revokes the entire token family.
- **Authorization:** Ownership and role checks are enforced server-side in services (`UsersService.getUserById`, `UsersService.listUsers`) to prevent IDOR.
- **Rate limiting:** Production requires `REDIS_URL` and an explicit `CLIENT_IP_SOURCE`. `socket` uses Bun's connection address and ignores all forwarded headers. `trusted-proxy` requires non-empty `TRUSTED_PROXY_IPS` and resolves the client from `X-Forwarded-For` only (skipping trusted hops). `railway` reads `X-Real-IP`, which Railway's public edge sets; use it only when untrusted callers cannot bypass that edge. In `trusted-proxy` mode the `Forwarded` and `X-Real-IP` headers are deliberately ignored because common proxies pass them through unchanged, letting a client choose its own rate-limit bucket. Configure ingress to append or overwrite `X-Forwarded-For` — never pass through client-supplied values. Redis failures degrade to a bounded per-instance in-memory limiter rather than returning 503: requests stay metered, but the effective limit becomes `max × replicas` until Redis recovers. Monitor the `Redis rate limit store degraded` warning and Redis health.
- **Database TLS:** set `DATABASE_CA_CERT` to your provider's CA certificate (PEM) so the app and `src/db/migrate.ts` verify the server's certificate and hostname. Without it, production traffic is encrypted but unauthenticated and the app logs a warning at startup. `sslmode=verify-full` verifies against the system CAs instead.
- **Database timeouts & role hardening:** Postgres `statement_timeout` and `lock_timeout` (capped at 5s) are set on direct/session connections; because Supabase Supavisor transaction mode (`:6543`) drops startup parameters, run [docs/supabase-role-hardening.sql](docs/supabase-role-hardening.sql) in the Supabase SQL Editor to enforce `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, `pg_trgm.word_similarity_threshold`, and a least-privilege `api_service` role. That role needs RLS bypass (or explicit per-table policies) before switching `DATABASE_URL` to it, because RLS applies to it too; it also cannot run `ANALYZE`, so seeders warn and you should run `ANALYZE` as the migration owner. Keep `DB_POOL_MAX * EXPECTED_MAX_REPLICAS <= 50` for Supabase transaction-pooler limits.
- **Markdown:** raw HTML and `javascript:`/`data:` links are stripped on write for article bodies, product descriptions and review comments. The frontend must still use a real Markdown sanitizer when rendering.
- **JSON-LD:** escape `<`, `>` and `&` as `\u003c`, `\u003e`, `\u0026` when interpolating API strings into `<script type="application/ld+json">`.
- **Sessions:** a concurrent refresh retry with the same token returns 401 without revoking the winning session family; true replay of an already-rotated token still revokes the family.
- **Media cleanup:** orphan claims use compare-and-swap on the lease timestamp, and both the sweep and attachment path lock each upload before deciding whether it is safe to delete or reference.
- **Caches:** product/article detail responses are cached for 60s with dependency tags; stale tag members are pruned to prevent unbounded Redis set growth.

## Media uploads

Files go directly from the client to Supabase Storage; the Hono API accepts JSON metadata, not multipart file bodies. The application caps images at **5 MiB (5,242,880 bytes)**; legacy buckets configured at 10 MiB still work, but verification rejects stored objects over 5 MiB.

1. Create a **public** bucket matching `SUPABASE_STORAGE_BUCKET`. Set its maximum file size to **5 MiB (5,242,880 bytes)** (10 MiB is tolerated for existing buckets) and explicitly allow only the formats you use: `image/jpeg`, `image/png`, `image/webp`, `image/avif`. Wildcards and unrestricted MIME settings are rejected by the API. Public access allows downloads; do not create anonymous upload/update/delete policies. Objects must be immutable after upload. Existing legacy catalog/article assets imported from `tsuzumi-bucket.s3.ap-southeast-1.amazonaws.com` are also allowlisted by `isAllowedAssetImageUrl` in production.
2. Configure `SUPABASE_URL` and the server-only `SUPABASE_SERVICE_ROLE_KEY`.
3. As an admin, `POST /v1/admin/media/upload-url` with `folder`, `contentType`, and the **exact** `contentLengthBytes`. The API checks bucket restrictions before returning `uploadId`, `uploadUrl`, and `publicUrl`. The record is pending.
4. `PUT` the binary image to `uploadUrl` with **every** header in `requiredHeaders`. Without the returned `Cache-Control`, Storage marks the image `no-cache` and browsers re-check it on every view. The signed token is already in the URL; do not send your API bearer token to Storage. Signed URLs are credentials: do not log them.
5. `POST /v1/admin/media/{uploadId}/complete`. The API verifies the stored size, MIME header, and bounded file signature, then marks the record verified. This endpoint is idempotent.
6. Save the returned `publicUrl` in product, category, or article content. New attachments to unknown, pending, deleting, or deleted managed objects return `409 MEDIA_NOT_VERIFIED`. Inline Markdown references are tracked too.

For frontends, `client/image-uploader.ts` is a standalone browser module that validates the source (≤5 MiB, JPEG/PNG/WebP/AVIF), downscales to 2400 px on the longest edge, encodes WebP at quality 0.82, and runs steps 3–5 above. It has no server imports. Type-check it with `bun run typecheck` (the root script also checks `client/tsconfig.json`); inject `fetchImpl` in tests.

**Customer review photos** (`/v1/media/reviews/*`) follow the same steps but upload to the private `SUPABASE_REVIEW_UPLOAD_BUCKET`. Completion decodes the photo with `sharp`, applies its orientation, strips all metadata (including GPS), shrinks it to 2400 px and publishes a WebP at the `publicUrl` returned in step 3. That URL returns nothing until completion succeeds, so do not preview it earlier. Photos over 50 megapixels are rejected. Review photos verified before this change were published as uploaded and may still contain metadata.

To clean those older photos, run `bun run media:strip-review-metadata` from a checkout whose environment points at the target database and bucket. It previews by default, changing nothing; add `--yes` to replace the files at the same URLs. Originals are not kept. It can be re-run safely: clean photos are skipped, and failures are listed with a non-zero exit code. The public bucket must allow `image/webp`.

For admin uploads, signature checks identify a format; they are **not full image decoding, malware scanning, or protection against decompression bombs**. The public object URL can be downloaded before completion; completion controls attachment in this API. If uploads become untrusted, use a private quarantine bucket and a decoding/re-encoding worker before promoting assets to the public bucket.

With `MEDIA_CLEANUP_ENABLED=true`, a background worker deletes unused uploads older than 24 hours, hourly on each replica. The same cleanup can be run manually: admin `POST /v1/admin/media/cleanup-orphans` accepts `olderThanHours` (default 24, minimum 3) and `limit` (1–500). The minimum exceeds the two-hour signed-upload lifetime so a still-valid URL cannot recreate a deleted object. Cleanup selects only unreferenced records, claims deletion transactionally, then calls Storage outside the transaction. Failed deletions retain a deleting state and are retried by the next cleanup call. `scannedCount` counts claimed orphan records, not every retained asset.

Content writes take a short advisory lock keyed by owner type + row id, so edits to different records never block each other; orphan claims use a separate short-lived sweep lock. Indexed `media_references` replace full scans of all Markdown bodies. Existing references are preserved by the additive backfill migration; legacy uploads remain unverified. An existing legacy attachment may be retained by its owner, but must pass completion before attachment to a different record. Imported assets without tracking records need an explicit import/verification step.

### Rollout and compatibility

Migration `0013_purple_silver_fox.sql` changes timestamp precision with `ALTER COLUMN ... SET DATA TYPE` on several populated tables. PostgreSQL rewrites those tables under an `ACCESS EXCLUSIVE` lock for the duration of the migration transaction, so apply it during a maintenance window on existing environments (fresh installs are unaffected by data volume). The accompanying `articles_published_at_present_chk` is added `NOT VALID`, legacy published rows without `published_at` are backfilled from `updated_at`, and the constraint is then validated, so one inconsistent legacy row cannot abort the whole migration.

Index `CREATE`/`DROP` statements in the migrations are not `CONCURRENTLY` because drizzle-kit's migrator wraps each migration in a transaction. On large populated tables, schedule those steps separately outside the migrator.

`products.search_vector` is a stored generated `tsvector` backed by `products_search_vector_gin_idx`. Migration `0017_premium_reaper.sql` added weighted columns (name `A`, SKU/brand `B`, description `D`); `0023_strange_bucky.sql` rewrote it again to **name `A`, SKU/brand `B` only** — description text is no longer full-text indexed. Both migrations drop and re-add the generated column under an `ACCESS EXCLUSIVE` lock and recreate the GIN index. Fresh installs are unaffected by data volume, but apply each rewrite during a maintenance window on populated environments.

Media lifecycle writes use per-record advisory locks derived from `(owner type, row id)`, so concurrent edits to different products/categories/articles run in parallel. `claimOrphans` takes a distinct sweep lock that is held only for its short claim transaction (no Storage calls inside it). A cleanup run can still race a just-created reference; keep `MEDIA_CLEANUP_ENABLED=false` until all old replicas that could write unreferenced attachments are drained.

These are security-related behavior changes within v1: Google email matching no longer auto-links accounts; unverified new media attachments return 409; non-null review `orderId` values return 422; cleanup requires at least three hours. Update clients and Postman before rollout.

Apply the generated schema and reference-backfill migrations before deploying this version. Keep production `MEDIA_CLEANUP_ENABLED=false`. Drain all older API replicas, rerun the idempotent statements in `0007_media_reference_backfill.sql` through your controlled migration/rollout process if old replicas wrote during deployment, and verify references before enabling cleanup. Do not set legacy uploads to verified without checking Storage. Never roll back to an application version that bypasses attachment checks while cleanup is enabled.

## Google account linking

`POST /v1/auth/google` signs in an already-linked Google identity or creates a new account. If the email already exists, it returns `409 GOOGLE_LINK_REQUIRED` and does not change the account. Sign in to that account first, then call `POST /v1/auth/google/link` with its bearer token and a Google ID token for the same email. Linking rejects other users and conflicting identities; the repository checks the identity atomically. Registration currently has no email-verification flow, so registration alone does not prove email ownership.

## Password-reset delivery

Configure either **Resend** (`RESEND_API_KEY`) or **Gmail OAuth2 REST API** (`MAIL_PROVIDER=gmail`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` with the `https://www.googleapis.com/auth/gmail.send` scope — keep separate from `GOOGLE_OAUTH_CLIENT_ID` used for user sign-in), together with `MAIL_FROM`, `APP_PUBLIC_URL`, and `MAIL_OUTBOX_ENCRYPTION_KEY` (32 random bytes encoded as 64 hex characters). Production requires complete mail provider credentials, the encryption key, Redis URL, and an HTTPS public URL at boot. Development without mail configuration returns `503 MAIL_NOT_CONFIGURED` for all reset requests; it does not pretend delivery succeeded. Note: if using Gmail OAuth2, publish your Google Cloud OAuth consent screen (apps left in Testing mode expire refresh tokens every 7 days) and note that Gmail's `messages.send` API does not support provider-side `Idempotency-Key` headers on retries.

The reset token hash and encrypted delivery payload commit in one transaction. The request returns a generic 202 for known and unknown accounts without waiting for the provider. The server polls the outbox, leases jobs across replicas, and retries with exponential backoff (5 seconds up to 5 minutes, maximum 8 attempts, bounded by token expiry). A stable provider idempotency key protects retries. Success, exhaustion, and expiry clear the encrypted payload. Logs contain delivery IDs and attempt counts, not reset URLs or recipients. Provider acceptance is not a guarantee of inbox delivery; monitor provider delivery/bounce events separately.

Keep the encryption key stable while pending jobs exist; changing it without draining or re-encrypting the outbox makes those jobs unreadable. All replicas processing the outbox must use the same key. Monitor `mail_outbox` backlog age and exhausted-delivery error logs.

## Reviews and rich text

Reviews currently require authentication and allow one review per user/product. They are immediately published and can be moderated by admins. They are **not verified purchases**: omit `orderId` or send null until an orders module can verify ownership, completion, and line items. Review mutations lock the product before changing reviews and recomputing rating totals.

`articles.related_product_ids` is a plain UUID array without a foreign key. Public article responses filter IDs whose product no longer resolves; admin responses retain them for inspection. Normalizing these links into a join table with a real FK is the durable fix.

Markdown storage does not make rendering automatically safe. The frontend must disable raw HTML or sanitize rendered HTML, reject unsafe URL schemes, and avoid rendering untrusted content with an unsanitized HTML sink. No frontend renderer is included in this repository.

## Postman and verification

Select the Local environment. For media, set `uploadContentType` and `uploadContentLengthBytes` to the actual local file, run **Create Presigned Media Upload URL**, select the file in **Upload Image From PC to Signed URL**, then run **Complete Media Upload**. Only completion sets `uploadedPublicUrl`; requesting another URL clears the previous value. **Link Google Account** overrides the Auth folder's no-auth setting with your current bearer token.

`bun run docs:openapi` regenerates `postman/specs/openapi.json` using isolated test configuration. `bun run docs:check` checks for drift. The checked-in Postman requests and the generated spec are validated in tests.

Local unit/HTTP tests: `bun run typecheck`, `bun run lint`, `bun test`. For real integration tests, start `docker compose --profile test up -d postgres-test redis`, then in PowerShell:

```powershell
$env:TEST_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:5433/project_1_test'
$env:TEST_REDIS_URL = 'redis://127.0.0.1:6379'
$env:DIRECT_URL = $env:TEST_DATABASE_URL
bun run db:migrate
bun test
```

Integration tests require a local database whose name ends in `_test`; they never target production Supabase. CI supplies real Postgres and Redis and runs migrations before tests. Without these environment variables the integration suites are skipped. HTTP tests with in-memory repositories exercise contracts but do not verify SQL or concurrency.

`bun run db:seed` seeds development data; `--only=products` selects a subset with prerequisites. `bun run db:refresh -- --yes` is destructive: it clears local application data and re-seeds. Do not point either command at production. The runtime Docker image does not include drizzle-kit; apply migrations as a separate controlled step using `docker build --target migrate .` (or `bun run db:migrate` outside the container). The compose dev stack runs this migrate service before starting the API.
