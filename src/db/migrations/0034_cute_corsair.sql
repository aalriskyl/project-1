ALTER TABLE "orders" ADD COLUMN "delivery_method" varchar(24) DEFAULT 'truck_delivery' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pickup_scheduled_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pickup_notes" text;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_delivery_method_chk" CHECK ("orders"."delivery_method" in ('pickup', 'truck_delivery'));