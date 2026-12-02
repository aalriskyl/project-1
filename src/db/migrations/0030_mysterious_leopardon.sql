CREATE TABLE "voucher_redemptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"voucher_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"order_id" uuid,
	"discount_idr" bigint DEFAULT 0 NOT NULL,
	"free_shipping_applied" boolean DEFAULT false NOT NULL,
	"redeemed_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "voucher_redemptions_discount_chk" CHECK ("voucher_redemptions"."discount_idr" >= 0)
);
--> statement-breakpoint
ALTER TABLE "voucher_redemptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "vouchers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" varchar(64) NOT NULL,
	"name" varchar(160) NOT NULL,
	"valid_from" timestamp (3) with time zone NOT NULL,
	"valid_until" timestamp (3) with time zone NOT NULL,
	"min_purchase_idr" bigint DEFAULT 0 NOT NULL,
	"jabodetabek_only" boolean DEFAULT false NOT NULL,
	"allowed_regency_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"one_time_per_customer" boolean DEFAULT false NOT NULL,
	"max_total_uses" integer,
	"used_count" integer DEFAULT 0 NOT NULL,
	"discount_type" varchar(16) DEFAULT 'fixed' NOT NULL,
	"discount_value" bigint DEFAULT 0 NOT NULL,
	"max_discount_idr" bigint,
	"free_shipping" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	CONSTRAINT "vouchers_valid_window_chk" CHECK ("vouchers"."valid_until" >= "vouchers"."valid_from"),
	CONSTRAINT "vouchers_discount_type_chk" CHECK ("vouchers"."discount_type" in ('fixed', 'percentage', 'none')),
	CONSTRAINT "vouchers_amounts_chk" CHECK ("vouchers"."min_purchase_idr" >= 0 and "vouchers"."discount_value" >= 0 and ("vouchers"."max_discount_idr" is null or "vouchers"."max_discount_idr" >= 0) and "vouchers"."used_count" >= 0 and ("vouchers"."max_total_uses" is null or "vouchers"."max_total_uses" > 0)),
	CONSTRAINT "vouchers_benefit_chk" CHECK ("vouchers"."free_shipping" = true or ("vouchers"."discount_type" <> 'none' and "vouchers"."discount_value" > 0)),
	CONSTRAINT "vouchers_percentage_cap_chk" CHECK ("vouchers"."discount_type" <> 'percentage' or ("vouchers"."discount_value" >= 1 and "vouchers"."discount_value" <= 100))
);
--> statement-breakpoint
ALTER TABLE "vouchers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "voucher_redemptions" ADD CONSTRAINT "voucher_redemptions_voucher_id_vouchers_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "public"."vouchers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_redemptions" ADD CONSTRAINT "voucher_redemptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voucher_redemptions" ADD CONSTRAINT "voucher_redemptions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "voucher_redemptions_voucher_user_idx" ON "voucher_redemptions" USING btree ("voucher_id","user_id");--> statement-breakpoint
CREATE INDEX "voucher_redemptions_order_id_idx" ON "voucher_redemptions" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "vouchers_code_active_uidx" ON "vouchers" USING btree ("code") WHERE "vouchers"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "vouchers_admin_created_id_idx" ON "vouchers" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "vouchers"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "vouchers_validity_idx" ON "vouchers" USING btree ("valid_from","valid_until") WHERE "vouchers"."deleted_at" is null and "vouchers"."is_active" = true;