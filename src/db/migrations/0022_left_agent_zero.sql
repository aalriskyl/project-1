DROP INDEX "regions_parent_code_idx";--> statement-breakpoint
DROP INDEX "regions_level_idx";--> statement-breakpoint
CREATE INDEX "regions_parent_code_code_idx" ON "regions" USING btree ("parent_code","code");--> statement-breakpoint
CREATE INDEX "regions_level_code_idx" ON "regions" USING btree ("level","code");