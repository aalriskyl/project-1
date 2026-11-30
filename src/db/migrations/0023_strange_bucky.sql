ALTER TABLE "products" drop column "search_vector";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "search_vector" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce("products"."name", '')), 'A') || setweight(to_tsvector('simple', coalesce("products"."sku", '') || ' ' || coalesce("products"."brand_slug", '')), 'B')) STORED;--> statement-breakpoint
CREATE INDEX "products_search_vector_gin_idx" ON "products" USING gin ("search_vector");
