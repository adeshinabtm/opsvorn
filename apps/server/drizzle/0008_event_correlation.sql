CREATE TABLE "correlation_groups" (
	"id" serial PRIMARY KEY NOT NULL,
	"rule_id" uuid,
	"rule_name" text NOT NULL,
	"title" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_alert_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "correlation_members" (
	"alert_id" integer PRIMARY KEY NOT NULL,
	"group_id" integer NOT NULL,
	"why" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "correlation_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"match_mode" text DEFAULT 'all' NOT NULL,
	"conditions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"link" text NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"members" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"window_minutes" integer DEFAULT 15 NOT NULL,
	"paging" text DEFAULT 'first' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"last_matched_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "correlation_suggestions" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"members" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rule_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "correlation_groups" ADD CONSTRAINT "correlation_groups_rule_id_correlation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."correlation_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correlation_members" ADD CONSTRAINT "correlation_members_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correlation_members" ADD CONSTRAINT "correlation_members_group_id_correlation_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."correlation_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correlation_rules" ADD CONSTRAINT "correlation_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "correlation_suggestions" ADD CONSTRAINT "correlation_suggestions_rule_id_correlation_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."correlation_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "correlation_groups_started_idx" ON "correlation_groups" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "correlation_groups_open_idx" ON "correlation_groups" USING btree ("resolved_at");--> statement-breakpoint
CREATE INDEX "correlation_members_group_idx" ON "correlation_members" USING btree ("group_id");--> statement-breakpoint
CREATE INDEX "correlation_rules_position_idx" ON "correlation_rules" USING btree ("position");