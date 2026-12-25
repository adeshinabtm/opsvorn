ALTER TABLE "dataobs_connections" ADD COLUMN "location_id" text;--> statement-breakpoint
ALTER TABLE "dbm_instances" ADD COLUMN "location_id" text;--> statement-breakpoint
ALTER TABLE "network_devices" ADD COLUMN "location_id" text;--> statement-breakpoint
ALTER TABLE "network_discoveries" ADD COLUMN "location_id" text;--> statement-breakpoint
ALTER TABLE "network_path_tests" ADD COLUMN "location_id" text;--> statement-breakpoint
ALTER TABLE "dataobs_connections" ADD CONSTRAINT "dataobs_connections_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_instances" ADD CONSTRAINT "dbm_instances_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_devices" ADD CONSTRAINT "network_devices_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_discoveries" ADD CONSTRAINT "network_discoveries_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_path_tests" ADD CONSTRAINT "network_path_tests_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;