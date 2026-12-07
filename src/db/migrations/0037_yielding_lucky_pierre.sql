ALTER TABLE "inquiries" ADD COLUMN "items" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "inquiries_items_gin_idx" ON "inquiries" USING gin ("items" jsonb_path_ops);