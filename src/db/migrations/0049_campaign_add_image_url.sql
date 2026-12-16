ALTER TABLE "campaigns" ADD COLUMN "image_url" text;--> statement-breakpoint
UPDATE "campaigns" SET "image_url" = COALESCE("images"->>0, '') WHERE "image_url" IS NULL;--> statement-breakpoint
ALTER TABLE "campaigns" ALTER COLUMN "image_url" SET NOT NULL;