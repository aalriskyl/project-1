CREATE TABLE "locality_units" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"region_code" varchar(13) NOT NULL,
	"parent_id" varchar(36),
	"type" varchar(16) NOT NULL,
	"name" varchar(160) NOT NULL,
	"code" varchar(32)
);
--> statement-breakpoint
ALTER TABLE "locality_units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "regions" (
	"code" varchar(13) PRIMARY KEY NOT NULL,
	"name" varchar(160) NOT NULL,
	"level" integer NOT NULL,
	"parent_code" varchar(13)
);
--> statement-breakpoint
ALTER TABLE "regions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "locality_units" ADD CONSTRAINT "locality_units_region_code_regions_code_fk" FOREIGN KEY ("region_code") REFERENCES "public"."regions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "locality_units" ADD CONSTRAINT "locality_units_parent_id_locality_units_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."locality_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "regions" ADD CONSTRAINT "regions_parent_code_regions_code_fk" FOREIGN KEY ("parent_code") REFERENCES "public"."regions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "locality_units_region_code_idx" ON "locality_units" USING btree ("region_code");--> statement-breakpoint
CREATE INDEX "locality_units_parent_id_idx" ON "locality_units" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "regions_parent_code_idx" ON "regions" USING btree ("parent_code");--> statement-breakpoint
CREATE INDEX "regions_level_idx" ON "regions" USING btree ("level");--> statement-breakpoint
CREATE INDEX "regions_name_idx" ON "regions" USING btree ("name");