CREATE TABLE "clients" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" varchar(160) NOT NULL,
	"banner_image_url" text NOT NULL,
	"website_url" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (3) with time zone
);
--> statement-breakpoint
ALTER TABLE "clients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "media_references" DROP CONSTRAINT "media_references_owner_type_chk";--> statement-breakpoint
CREATE INDEX "clients_public_sort_idx" ON "clients" USING btree ("sort_order","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "clients"."deleted_at" is null and "clients"."is_active" = true;--> statement-breakpoint
CREATE INDEX "clients_admin_created_id_idx" ON "clients" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "clients"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "media_references" ADD CONSTRAINT "media_references_owner_type_chk" CHECK ("media_references"."owner_type" in ('products', 'categories', 'articles', 'clients', 'uploads'));