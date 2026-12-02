CREATE TABLE "whatsapp_otp_tokens" (
	"id" uuid PRIMARY KEY NOT NULL,
	"phone" varchar(24) NOT NULL,
	"code_hash" varchar(64) NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"used_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "whatsapp_otp_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_email_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_credential_present_chk";--> statement-breakpoint
DROP INDEX "users_search_trgm_gin_idx";--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "phone_verified_at" timestamp (3) with time zone;--> statement-breakpoint
CREATE INDEX "whatsapp_otp_tokens_phone_created_idx" ON "whatsapp_otp_tokens" USING btree ("phone","created_at");--> statement-breakpoint
CREATE INDEX "whatsapp_otp_tokens_expires_idx" ON "whatsapp_otp_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uidx" ON "users" USING btree ("email") WHERE "users"."email" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "users_phone_verified_uidx" ON "users" USING btree ("phone") WHERE "users"."phone" is not null and "users"."phone_verified_at" is not null;--> statement-breakpoint
CREATE INDEX "users_search_trgm_gin_idx" ON "users" USING gin (("display_name" || ' ' || coalesce("email", '') || ' ' || coalesce("phone", '') || ' ' || coalesce("address", '')) extensions.gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_credential_present_chk" CHECK ("users"."password_hash" is not null or "users"."google_sub" is not null or "users"."phone_verified_at" is not null);