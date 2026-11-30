-- Supabase Role & Supavisor Timeout Hardening Runbook
-- Run as a Supabase superuser (`postgres`) in the Supabase SQL Editor (not through drizzle-kit).
--
-- Why:
-- 1. Supavisor transaction mode (:6543) drops client startup parameters such as
--    `statement_timeout` and `lock_timeout`. Setting them on the database role guarantees
--    every pooled transaction inherits bounded timeouts (instead of 2min / infinite `0`).
-- 2. Running the API server as the `postgres` superuser violates least privilege. A dedicated
--    `api_service` role limits blast radius to DML on `public` tables + `pg_trgm` reads.
-- 3. Setting `pg_trgm.word_similarity_threshold = 0.45` on the role aligns the indexable
--    `OPERATOR(extensions.<%)` trigram operator with typo-tolerant search expectations.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'api_service') THEN
    -- Replace '<STRONG_RANDOM_PASSWORD>' before running in production.
    CREATE ROLE api_service WITH LOGIN PASSWORD '<STRONG_RANDOM_PASSWORD>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- PostgreSQL only recognizes pg_trgm GUCs after the extension module is loaded in
-- the current session; without this call ALTER ROLE ... SET fails with 42501.
select extensions.word_similarity('abc', 'abd');

-- Safe per-role GUC defaults enforced across Supavisor transaction pooling
ALTER ROLE api_service SET statement_timeout = '12s';
ALTER ROLE api_service SET lock_timeout = '5s';
ALTER ROLE api_service SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE api_service SET pg_trgm.word_similarity_threshold = 0.45;

-- Also bound defaults for `postgres` if the API still connects as `postgres` during transition
ALTER ROLE postgres SET lock_timeout = '5s';
ALTER ROLE postgres SET statement_timeout = '15s';
ALTER ROLE postgres SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE postgres SET pg_trgm.word_similarity_threshold = 0.45;

-- Least-privilege DML grants on `public` (and read-only access to `extensions` for pg_trgm operators)
GRANT USAGE ON SCHEMA public TO api_service;
GRANT USAGE ON SCHEMA extensions TO api_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO api_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO api_service;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO api_service;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO api_service;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO api_service;

-- RLS is enabled on every public table with deny-all policies for anon/authenticated.
-- RLS ALSO applies to api_service: it is not a table owner, so the grants above alone are
-- not enough. Choose ONE of the following BEFORE pointing DATABASE_URL at api_service,
-- otherwise every API query will see zero rows or fail with a permission error.
--
-- Option A (recommended for this backend): RLS is defense-in-depth only and the service
-- layer enforces ownership/roles, so let the backend role bypass it.
--   ALTER ROLE api_service BYPASSRLS;
--
-- Option B (keep RLS enforced): add an explicit policy for every public table. Example:
--   CREATE POLICY api_service_all ON public.products
--     FOR ALL TO api_service USING (true) WITH CHECK (true);
-- Repeat for every table and add a policy whenever a new table is created.
--
-- ANALYZE needs table ownership or MAINTAIN (PostgreSQL 17+); api_service has neither, so
-- bulk seeders warn and skip it rather than failing. Run ANALYZE as the migration owner
-- through DIRECT_URL after seeding, or, on PostgreSQL 17+, grant MAINTAIN on the seeded
-- tables: GRANT MAINTAIN ON public.products, public.categories TO api_service;
--
-- Keep DIRECT_URL on the migration role when running `bun run db:migrate`.
