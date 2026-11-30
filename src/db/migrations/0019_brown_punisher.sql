DROP INDEX "regions_name_idx";--> statement-breakpoint
CREATE INDEX "regions_name_trgm_gin_idx" ON "regions" USING gin ("name" extensions.gin_trgm_ops);--> statement-breakpoint
ALTER TABLE "locality_units" ADD CONSTRAINT "locality_units_type_chk" CHECK ("locality_units"."type" in ('dusun', 'banjar', 'lingkungan', 'rw', 'rt'));--> statement-breakpoint
ALTER TABLE "regions" ADD CONSTRAINT "regions_level_range_chk" CHECK ("regions"."level" >= 1 and "regions"."level" <= 4);