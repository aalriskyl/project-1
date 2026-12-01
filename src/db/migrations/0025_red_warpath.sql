CREATE TABLE "warranties" (
	"id" uuid PRIMARY KEY NOT NULL,
	"warranty_code" varchar(40) NOT NULL,
	"user_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"order_id" uuid,
	"serial_number" varchar(120),
	"status" varchar(24) DEFAULT 'active' NOT NULL,
	"starts_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"coverage_notes" text,
	"certificate_url" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warranties_status_chk" CHECK ("warranties"."status" in ('active', 'expired', 'voided')),
	CONSTRAINT "warranties_period_chk" CHECK ("warranties"."expires_at" > "warranties"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "warranties" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "warranties" ADD CONSTRAINT "warranties_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warranties" ADD CONSTRAINT "warranties_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warranties" ADD CONSTRAINT "warranties_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "warranties_warranty_code_uidx" ON "warranties" USING btree ("warranty_code");--> statement-breakpoint
CREATE INDEX "warranties_user_created_id_idx" ON "warranties" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "warranties_status_expires_idx" ON "warranties" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "warranties_order_id_idx" ON "warranties" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "warranties_product_id_idx" ON "warranties" USING btree ("product_id");