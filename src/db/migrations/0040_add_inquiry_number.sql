ALTER TABLE "inquiries" ADD COLUMN "inquiry_number" varchar(40);--> statement-breakpoint
UPDATE "inquiries" SET "inquiry_number" = 'INQ-' || to_char("created_at" AT TIME ZONE 'UTC', 'YYYYMMDD') || '-' || upper(substring(md5("id"::text), 1, 10)) WHERE "inquiry_number" IS NULL;--> statement-breakpoint
ALTER TABLE "inquiries" ALTER COLUMN "inquiry_number" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "inquiries_inquiry_number_uidx" ON "inquiries" USING btree ("inquiry_number");
