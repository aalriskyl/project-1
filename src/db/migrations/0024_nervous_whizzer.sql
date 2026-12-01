CREATE TABLE "cart_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cart_items_quantity_chk" CHECK ("cart_items"."quantity" > 0)
);
--> statement-breakpoint
ALTER TABLE "cart_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"product_name_snapshot" varchar(255) NOT NULL,
	"sku_snapshot" varchar(80),
	"unit_price_idr" bigint NOT NULL,
	"weight_kg_snapshot" numeric(10, 2) NOT NULL,
	"quantity" integer NOT NULL,
	"line_total_idr" bigint NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_items_quantity_chk" CHECK ("order_items"."quantity" > 0),
	CONSTRAINT "order_items_amounts_chk" CHECK ("order_items"."unit_price_idr" >= 0 and "order_items"."line_total_idr" >= 0)
);
--> statement-breakpoint
ALTER TABLE "order_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_number" varchar(40) NOT NULL,
	"user_id" uuid NOT NULL,
	"checkout_mode" varchar(20) NOT NULL,
	"status" varchar(32) NOT NULL,
	"subtotal_idr" bigint NOT NULL,
	"shipping_idr" bigint DEFAULT 0 NOT NULL,
	"discount_idr" bigint DEFAULT 0 NOT NULL,
	"total_idr" bigint NOT NULL,
	"total_weight_kg" numeric(10, 2) NOT NULL,
	"shipping_zone_id" uuid,
	"shipping_recipient" varchar(160) NOT NULL,
	"shipping_phone" varchar(24) NOT NULL,
	"shipping_address" text NOT NULL,
	"tax_npwp" varchar(32),
	"customer_notes" text,
	"admin_quote_notes" text,
	"stock_reserved" boolean DEFAULT false NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_checkout_mode_chk" CHECK ("orders"."checkout_mode" in ('instant', 'quote')),
	CONSTRAINT "orders_status_chk" CHECK ("orders"."status" in ('awaiting_quote', 'pending_payment', 'paid', 'processing', 'shipped', 'completed', 'cancelled', 'expired')),
	CONSTRAINT "orders_amounts_chk" CHECK ("orders"."subtotal_idr" >= 0 and "orders"."shipping_idr" >= 0 and "orders"."discount_idr" >= 0 and "orders"."total_idr" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_transactions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" varchar(32) NOT NULL,
	"external_invoice_id" varchar(128) NOT NULL,
	"idempotency_reference" varchar(128) NOT NULL,
	"checkout_url" text NOT NULL,
	"amount_idr" bigint NOT NULL,
	"status" varchar(32) NOT NULL,
	"raw_webhook_payload" jsonb,
	"paid_at" timestamp (3) with time zone,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_transactions_status_chk" CHECK ("payment_transactions"."status" in ('pending', 'paid', 'expired', 'failed')),
	CONSTRAINT "payment_transactions_amount_chk" CHECK ("payment_transactions"."amount_idr" >= 0)
);
--> statement-breakpoint
ALTER TABLE "payment_transactions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "shipping_zones" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" varchar(120) NOT NULL,
	"province_code" varchar(16) NOT NULL,
	"base_rate_idr" bigint NOT NULL,
	"per_kg_rate_idr" bigint NOT NULL,
	"max_instant_weight_kg" numeric(10, 2) DEFAULT '100.00' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shipping_zones_rates_chk" CHECK ("shipping_zones"."base_rate_idr" >= 0 and "shipping_zones"."per_kg_rate_idr" >= 0)
);
--> statement-breakpoint
ALTER TABLE "shipping_zones" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cart_items" ADD CONSTRAINT "cart_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_shipping_zone_id_shipping_zones_id_fk" FOREIGN KEY ("shipping_zone_id") REFERENCES "public"."shipping_zones"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_transactions" ADD CONSTRAINT "payment_transactions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cart_items_user_product_uidx" ON "cart_items" USING btree ("user_id","product_id");--> statement-breakpoint
CREATE INDEX "cart_items_product_id_idx" ON "cart_items" USING btree ("product_id");--> statement-breakpoint
CREATE INDEX "order_items_order_id_idx" ON "order_items" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_items_product_id_idx" ON "order_items" USING btree ("product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_order_number_uidx" ON "orders" USING btree ("order_number");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_user_idempotency_uidx" ON "orders" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "orders_user_created_id_idx" ON "orders" USING btree ("user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_status_created_id_idx" ON "orders" USING btree ("status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "orders_shipping_zone_id_idx" ON "orders" USING btree ("shipping_zone_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_transactions_external_invoice_uidx" ON "payment_transactions" USING btree ("external_invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_transactions_idempotency_ref_uidx" ON "payment_transactions" USING btree ("idempotency_reference");--> statement-breakpoint
CREATE INDEX "payment_transactions_order_id_idx" ON "payment_transactions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payment_transactions_status_expires_idx" ON "payment_transactions" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "shipping_zones_province_code_uidx" ON "shipping_zones" USING btree ("province_code");