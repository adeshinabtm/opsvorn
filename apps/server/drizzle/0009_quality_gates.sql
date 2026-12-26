CREATE TABLE "coverage_parts" (
	"report_id" uuid NOT NULL,
	"flag" text NOT NULL,
	"lines" integer NOT NULL,
	"covered" integer NOT NULL,
	"data" "bytea",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coverage_parts_report_id_flag_pk" PRIMARY KEY("report_id","flag")
);
--> statement-breakpoint
CREATE TABLE "coverage_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"repo_url" text,
	"sha" text NOT NULL,
	"branch" text,
	"base" text,
	"base_branch" text,
	"pr" integer,
	"lines" integer DEFAULT 0 NOT NULL,
	"covered" integer DEFAULT 0 NOT NULL,
	"files" integer DEFAULT 0 NOT NULL,
	"changes" jsonb,
	"patch_lines" integer,
	"patch_covered" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quality_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"kind" text NOT NULL,
	"stage" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"blocking" boolean DEFAULT true NOT NULL,
	"on_no_data" text DEFAULT 'pass' NOT NULL,
	"watch_minutes" integer DEFAULT 15 NOT NULL,
	"workflow_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quality_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stage" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"repo" text,
	"sha" text,
	"branch" text,
	"base" text,
	"pr" integer,
	"service" text,
	"env" text,
	"version" text,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"workflow_runs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"deployment_id" uuid,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"watch_until" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "coverage_parts" ADD CONSTRAINT "coverage_parts_report_id_coverage_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."coverage_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quality_rules" ADD CONSTRAINT "quality_rules_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "coverage_reports_commit_idx" ON "coverage_reports" USING btree ("repo","sha");--> statement-breakpoint
CREATE INDEX "coverage_reports_created_idx" ON "coverage_reports" USING btree ("repo","created_at");--> statement-breakpoint
CREATE INDEX "quality_runs_started_idx" ON "quality_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "quality_runs_sha_idx" ON "quality_runs" USING btree ("sha");--> statement-breakpoint
CREATE INDEX "quality_runs_open_idx" ON "quality_runs" USING btree ("status") WHERE "quality_runs"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "quality_runs_deployment_idx" ON "quality_runs" USING btree ("deployment_id") WHERE "quality_runs"."deployment_id" is not null;