CREATE TABLE "debugger_instances" (
	"id" text PRIMARY KEY NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"version" text,
	"host" text,
	"language" text NOT NULL,
	"sdk_version" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "debugger_probe_status" (
	"probe_id" uuid NOT NULL,
	"instance" text NOT NULL,
	"revision" integer NOT NULL,
	"state" text NOT NULL,
	"message" text,
	"file" text,
	"line" integer,
	"source" jsonb,
	"hits" bigint DEFAULT 0 NOT NULL,
	"dropped" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "debugger_probe_status_probe_id_instance_pk" PRIMARY KEY("probe_id","instance")
);
--> statement-breakpoint
CREATE TABLE "debugger_probes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"file" text NOT NULL,
	"line" integer NOT NULL,
	"condition" text DEFAULT '' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"capture" boolean DEFAULT false NOT NULL,
	"metric" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"hits" bigint DEFAULT 0 NOT NULL,
	"dropped" bigint DEFAULT 0 NOT NULL,
	"last_snapshot_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "debugger_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"probe_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"message" text NOT NULL,
	"env" text,
	"host" text,
	"version" text,
	"instance" text NOT NULL,
	"trace_id" text,
	"span_id" text,
	"variables" json,
	"stack" json
);
--> statement-breakpoint
ALTER TABLE "debugger_probe_status" ADD CONSTRAINT "debugger_probe_status_probe_id_debugger_probes_id_fk" FOREIGN KEY ("probe_id") REFERENCES "public"."debugger_probes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debugger_probes" ADD CONSTRAINT "debugger_probes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "debugger_snapshots" ADD CONSTRAINT "debugger_snapshots_probe_id_debugger_probes_id_fk" FOREIGN KEY ("probe_id") REFERENCES "public"."debugger_probes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "debugger_instances_service_idx" ON "debugger_instances" USING btree ("service","last_seen_at");--> statement-breakpoint
CREATE INDEX "debugger_instances_seen_idx" ON "debugger_instances" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "debugger_probes_service_idx" ON "debugger_probes" USING btree ("service","expires_at");--> statement-breakpoint
CREATE INDEX "debugger_probes_created_idx" ON "debugger_probes" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "debugger_snapshots_probe_idx" ON "debugger_snapshots" USING btree ("probe_id","at");--> statement-breakpoint
CREATE INDEX "debugger_snapshots_at_idx" ON "debugger_snapshots" USING btree ("at");