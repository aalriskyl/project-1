-- Rewrites the products table under ACCESS EXCLUSIVE lock. Schedule during a
-- maintenance window on populated environments; fresh installs are unaffected.
-- Dropping the generated column also drops products_search_vector_gin_idx, so
-- the index must be recreated here.
ALTER TABLE "products" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("products"."name", '')), 'A') || setweight(to_tsvector('simple', coalesce("products"."sku", '') || ' ' || coalesce("products"."brand_slug", '')), 'B') || setweight(to_tsvector('simple', coalesce("products"."description_md", '')), 'D')) STORED;--> statement-breakpoint
CREATE INDEX "products_search_vector_gin_idx" ON "products" USING gin ("search_vector");
