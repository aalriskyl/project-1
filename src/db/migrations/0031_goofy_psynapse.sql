CREATE TABLE "brands" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"slug" varchar(64) NOT NULL,
	"scope" varchar(20) DEFAULT 'both' NOT NULL,
	"logo_url" text,
	"description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	CONSTRAINT "brands_scope_chk" CHECK ("brands"."scope" in ('equipment', 'sparepart', 'both'))
);
--> statement-breakpoint
ALTER TABLE "brands" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "media_references" DROP CONSTRAINT "media_references_owner_type_chk";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "brand_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "brands_slug_active_uidx" ON "brands" USING btree ("slug") WHERE "brands"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "brands_public_scope_sort_idx" ON "brands" USING btree ("scope","sort_order","name") WHERE "brands"."deleted_at" is null and "brands"."is_active" = true;--> statement-breakpoint
CREATE INDEX "brands_admin_created_id_idx" ON "brands" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "brands"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."brands"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "products_brand_id_idx" ON "products" USING btree ("brand_id") WHERE "products"."deleted_at" is null and "products"."brand_id" is not null;--> statement-breakpoint
ALTER TABLE "media_references" ADD CONSTRAINT "media_references_owner_type_chk" CHECK ("media_references"."owner_type" in ('products', 'categories', 'articles', 'clients', 'brands', 'uploads'));
--> statement-breakpoint
INSERT INTO "brands" ("id", "name", "slug", "scope")
SELECT DISTINCT
  gen_random_uuid(),
  initcap(replace("brand_slug", '-', ' ')),
  "brand_slug",
  'both'
FROM "products"
WHERE "brand_slug" IS NOT NULL
  AND length(trim("brand_slug")) > 0
ON CONFLICT ("slug") WHERE "deleted_at" IS NULL DO NOTHING;
--> statement-breakpoint
UPDATE "products" AS p
SET "brand_id" = b."id"
FROM "brands" AS b
WHERE p."brand_slug" = b."slug"
  AND b."deleted_at" IS NULL
  AND p."brand_id" IS NULL;
