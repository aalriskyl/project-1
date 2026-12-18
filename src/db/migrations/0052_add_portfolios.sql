CREATE TABLE "portfolios" (
	"id" uuid PRIMARY KEY NOT NULL,
	"title" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"project_date" date,
	"location" varchar(160),
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	CONSTRAINT "portfolios_sort_order_non_negative_chk" CHECK ("portfolios"."sort_order" >= 0)
);
--> statement-breakpoint
ALTER TABLE "portfolios" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "media_references" DROP CONSTRAINT "media_references_owner_type_chk";--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolios" ADD CONSTRAINT "portfolios_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "portfolios_public_sort_idx" ON "portfolios" USING btree ("sort_order","project_date" DESC NULLS LAST,"created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "portfolios"."deleted_at" is null and "portfolios"."is_active" = true;--> statement-breakpoint
CREATE INDEX "portfolios_admin_created_id_idx" ON "portfolios" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "portfolios"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "media_references" ADD CONSTRAINT "media_references_owner_type_chk" CHECK ("media_references"."owner_type" in ('products', 'categories', 'articles', 'clients', 'brands', 'campaigns', 'portfolios', 'reviews', 'uploads'));