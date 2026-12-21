CREATE TABLE "ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text DEFAULT 'New conversation' NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text DEFAULT 'notebook' NOT NULL,
	"title" text NOT NULL,
	"markdown" text DEFAULT '' NOT NULL,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_name" text,
	"conversation_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_eval_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_name" text NOT NULL,
	"provider_kind" text NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"passed" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"score" double precision DEFAULT 0 NOT NULL,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ai_investigations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_type" text NOT NULL,
	"target_ref" text NOT NULL,
	"target_title" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"hypotheses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_name" text,
	"provider_kind" text,
	"model" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"error" text,
	"posted_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"tool_calls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"citations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"suggestions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_name" text,
	"provider_kind" text,
	"model" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_prompts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"prompt" text NOT NULL,
	"category" text DEFAULT 'general' NOT NULL,
	"uses" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"base_url" text DEFAULT '' NOT NULL,
	"model" text NOT NULL,
	"api_key" text DEFAULT '' NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_usage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"feature" text NOT NULL,
	"via" text DEFAULT 'web' NOT NULL,
	"provider_name" text DEFAULT '' NOT NULL,
	"provider_kind" text DEFAULT '' NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"tool" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"ok" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_event_daily" (
	"day" date NOT NULL,
	"name" text NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "analytics_event_daily_day_name_pk" PRIMARY KEY("day","name")
);
--> statement-breakpoint
CREATE TABLE "analytics_event_defs" (
	"name" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"type" text DEFAULT 'track' NOT NULL,
	"name" text NOT NULL,
	"person_id" text NOT NULL,
	"anonymous_id" text,
	"user_id" text,
	"group_id" text,
	"session_id" text,
	"source_id" uuid,
	"message_id" text,
	"dedup_key" text,
	"page" text,
	"url" text,
	"referrer" text,
	"browser" text,
	"os" text,
	"device" text,
	"country" text,
	"version" text,
	"properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_groups" (
	"group_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prop_times" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_identities" (
	"distinct_id" text PRIMARY KEY NOT NULL,
	"person_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_monitor_history" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"monitor_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"value" double precision,
	"baseline" double precision,
	"sample" integer,
	"state" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"kind" text DEFAULT 'insight' NOT NULL,
	"query" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"condition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"window_minutes" integer DEFAULT 60 NOT NULL,
	"lag_minutes" integer DEFAULT 0 NOT NULL,
	"min_sample" integer DEFAULT 0 NOT NULL,
	"interval_minutes" integer DEFAULT 5 NOT NULL,
	"action" text DEFAULT 'notify' NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"service_id" uuid,
	"severity" text DEFAULT 'high' NOT NULL,
	"state" text DEFAULT 'no_data' NOT NULL,
	"last_value" double precision,
	"last_baseline" double precision,
	"last_sample" integer,
	"last_evaluated_at" timestamp with time zone,
	"last_triggered_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_prop_defs" (
	"scope" text NOT NULL,
	"event" text DEFAULT '' NOT NULL,
	"key" text NOT NULL,
	"type" text DEFAULT 'string' NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	CONSTRAINT "analytics_prop_defs_scope_event_key_pk" PRIMARY KEY("scope","event","key")
);
--> statement-breakpoint
CREATE TABLE "analytics_saved" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"query" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pinned" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_segment_sizes" (
	"segment_id" uuid NOT NULL,
	"day" date NOT NULL,
	"size" integer NOT NULL,
	CONSTRAINT "analytics_segment_sizes_segment_id_day_pk" PRIMARY KEY("segment_id","day")
);
--> statement-breakpoint
CREATE TABLE "analytics_segments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"size" integer,
	"size_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"rum_app_id" uuid,
	"person_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"browser" text,
	"os" text,
	"device" text,
	"country" text,
	"version" text,
	"page_count" integer DEFAULT 0 NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"lcp_ms" double precision,
	"inp_ms" double precision,
	"slow_requests" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"top_error" text,
	"rum" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "analytics_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'browser' NOT NULL,
	"write_key" text NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"event_count" bigint DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_sources_write_key_unique" UNIQUE("write_key")
);
--> statement-breakpoint
CREATE TABLE "analytics_users" (
	"person_id" text PRIMARY KEY NOT NULL,
	"user_id" text,
	"identified" boolean DEFAULT false NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prop_times" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"group_id" text,
	"event_count" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "apm_deps" (
	"res" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"caller" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"callee" text NOT NULL,
	"kind" text NOT NULL,
	"peer" text DEFAULT '' NOT NULL,
	"callee_type" text DEFAULT 'service' NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"dur_sum" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "apm_deps_res_ts_caller_env_callee_kind_peer_pk" PRIMARY KEY("res","ts","caller","env","callee","kind","peer")
);
--> statement-breakpoint
CREATE TABLE "apm_pending_links" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"parent_span_id" text NOT NULL,
	"service" text NOT NULL,
	"kind" text NOT NULL,
	"peer_service" text,
	"status" text NOT NULL,
	"duration_ms" double precision NOT NULL,
	"env" text,
	"start_time" timestamp with time zone NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "apm_pending_links_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id")
);
--> statement-breakpoint
CREATE TABLE "apm_services" (
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"type" text DEFAULT 'custom' NOT NULL,
	"language" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "apm_services_service_env_pk" PRIMARY KEY("service","env")
);
--> statement-breakpoint
CREATE TABLE "apm_stats" (
	"res" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"resource" text NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"dur_sum" double precision DEFAULT 0 NOT NULL,
	"dur_min" double precision DEFAULT 0 NOT NULL,
	"dur_max" double precision DEFAULT 0 NOT NULL,
	"http_2xx" integer DEFAULT 0 NOT NULL,
	"http_3xx" integer DEFAULT 0 NOT NULL,
	"http_4xx" integer DEFAULT 0 NOT NULL,
	"http_5xx" integer DEFAULT 0 NOT NULL,
	"hist" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "apm_stats_res_service_ts_env_resource_version_pk" PRIMARY KEY("res","service","ts","env","resource","version")
);
--> statement-breakpoint
CREATE TABLE "apm_versions" (
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "apm_versions_service_env_version_pk" PRIMARY KEY("service","env","version")
);
--> statement-breakpoint
CREATE TABLE "app_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"query_name" text NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid,
	"requested_by" uuid,
	"requested_by_name" text DEFAULT '' NOT NULL,
	"inputs" jsonb,
	"sealed_inputs" text NOT NULL,
	"approver_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"min_role" text,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" uuid,
	"decided_by_name" text,
	"comment" text DEFAULT '' NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"result" jsonb,
	"error" text,
	"context" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_favorites" (
	"app_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_favorites_app_id_user_id_pk" PRIMARY KEY("app_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "app_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"query_name" text NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"user_name" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"inputs" jsonb,
	"error" text,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"result_bytes" integer DEFAULT 0 NOT NULL,
	"context" jsonb,
	"approval_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "app_usage" (
	"app_id" uuid NOT NULL,
	"day" date NOT NULL,
	"user_id" uuid NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"query_runs" integer DEFAULT 0 NOT NULL,
	"query_errors" integer DEFAULT 0 NOT NULL,
	"action_runs" integer DEFAULT 0 NOT NULL,
	"action_errors" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "app_usage_app_id_day_user_id_pk" PRIMARY KEY("app_id","day","user_id")
);
--> statement-breakpoint
CREATE TABLE "app_versions" (
	"app_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_versions_app_id_version_pk" PRIMARY KEY("app_id","version")
);
--> statement-breakpoint
CREATE TABLE "apps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" text DEFAULT 'AppWindow' NOT NULL,
	"folder" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"owner_id" uuid,
	"owner_team_id" uuid,
	"draft" jsonb NOT NULL,
	"published_version" integer,
	"dirty" boolean DEFAULT true NOT NULL,
	"access" jsonb NOT NULL,
	"template_id" text,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_api_specs" (
	"service" text PRIMARY KEY NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"format" text NOT NULL,
	"base_path" text DEFAULT '' NOT NULL,
	"operations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"raw" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_attack_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"rule" text NOT NULL,
	"severity" text NOT NULL,
	"ip" text DEFAULT '' NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"method" text,
	"route" text,
	"path" text,
	"http_status" integer,
	"location" text,
	"payload" text,
	"user_agent" text,
	"user_id" text,
	"trace_id" text,
	"span_id" text,
	"log_id" bigint,
	"signal_id" uuid
);
--> statement-breakpoint
CREATE TABLE "appsec_denylist" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"value" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"expires_at" timestamp with time zone,
	"signal_id" uuid,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appsec_denylist_value_unique" UNIQUE("value")
);
--> statement-breakpoint
CREATE TABLE "appsec_endpoints" (
	"service" text NOT NULL,
	"method" text NOT NULL,
	"route" text NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"auth_seen" integer DEFAULT 0 NOT NULL,
	"unauth_seen" integer DEFAULT 0 NOT NULL,
	"pii_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"public_seen" boolean DEFAULT false NOT NULL,
	"envs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sample_path" text,
	CONSTRAINT "appsec_endpoints_service_method_route_pk" PRIMARY KEY("service","method","route")
);
--> statement-breakpoint
CREATE TABLE "appsec_findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"service" text,
	"title" text NOT NULL,
	"severity" text NOT NULL,
	"score" double precision,
	"status" text DEFAULT 'open' NOT NULL,
	"status_reason" text,
	"status_until" timestamp with time zone,
	"status_by" uuid,
	"status_at" timestamp with time zone,
	"assignee_id" uuid,
	"rule_id" text NOT NULL,
	"ecosystem" text,
	"package_name" text,
	"package_version" text,
	"fixed_version" text,
	"reachable" boolean DEFAULT false NOT NULL,
	"reachable_evidence" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"case_id" text,
	"case_url" text,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"fixed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appsec_findings_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "appsec_osv_cache" (
	"key" text PRIMARY KEY NOT NULL,
	"vuln_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sbom_id" uuid NOT NULL,
	"service" text NOT NULL,
	"manifest" text NOT NULL,
	"ecosystem" text NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"purl" text,
	"license" text DEFAULT '' NOT NULL,
	"direct" boolean DEFAULT false NOT NULL,
	"dev" boolean DEFAULT false NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_runtime_packages" (
	"service" text NOT NULL,
	"ecosystem" text NOT NULL,
	"name" text NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appsec_runtime_packages_service_ecosystem_name_pk" PRIMARY KEY("service","ecosystem","name")
);
--> statement-breakpoint
CREATE TABLE "appsec_sboms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"manifest" text NOT NULL,
	"format" text NOT NULL,
	"version" text,
	"source" text DEFAULT 'api' NOT NULL,
	"packages" integer DEFAULT 0 NOT NULL,
	"direct" integer DEFAULT 0 NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"service" text,
	"filename" text NOT NULL,
	"format" text NOT NULL,
	"findings" integer DEFAULT 0 NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_signals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule" text NOT NULL,
	"ip" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"title" text NOT NULL,
	"service" text NOT NULL,
	"services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"endpoints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"user_agents" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"users" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"events" integer DEFAULT 0 NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"dedup_key" text NOT NULL,
	"alert_id" integer,
	"status_note" text,
	"status_by" uuid,
	"status_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appsec_vuln_packages" (
	"vuln_id" text NOT NULL,
	"ecosystem" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "appsec_vuln_packages_vuln_id_ecosystem_name_pk" PRIMARY KEY("vuln_id","ecosystem","name")
);
--> statement-breakpoint
CREATE TABLE "appsec_vulns" (
	"id" text PRIMARY KEY NOT NULL,
	"aliases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	"severity" text DEFAULT 'unknown' NOT NULL,
	"cvss_score" double precision,
	"cvss_vector" text,
	"affected" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"references" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"published" timestamp with time zone,
	"modified" timestamp with time zone,
	"withdrawn" timestamp with time zone,
	"source" text DEFAULT 'osv' NOT NULL,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_streams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"delivered_count" bigint DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_delivered_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autofix_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"api_url" text NOT NULL,
	"repos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_branch" text,
	"token" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autofix_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"source_ref" text DEFAULT '' NOT NULL,
	"problem" text DEFAULT 'other' NOT NULL,
	"title" text NOT NULL,
	"service" text,
	"env" text,
	"repo" text,
	"base_ref" text,
	"status" text DEFAULT 'running' NOT NULL,
	"step" text DEFAULT 'evidence' NOT NULL,
	"fixer" text,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence" jsonb,
	"root_cause" jsonb,
	"patch" jsonb,
	"validation" jsonb,
	"pull_request" jsonb,
	"ci" jsonb,
	"provider" jsonb,
	"connection_id" uuid,
	"incident_id" uuid,
	"error" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"additions" integer,
	"deletions" integer,
	"pr_state" text,
	"ci_state" text,
	"pr_opened_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"reverted_at" timestamp with time zone,
	"next_check_at" timestamp with time zone,
	"created_by" uuid,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "autofix_steps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"step" text NOT NULL,
	"state" text NOT NULL,
	"message" text NOT NULL,
	"detail" jsonb,
	"duration_ms" integer,
	"actor_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"case_id" uuid NOT NULL,
	"type" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_id" uuid,
	"actor_name" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"data" text NOT NULL,
	"uploaded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"author_id" uuid,
	"author_name" text DEFAULT '' NOT NULL,
	"body" text NOT NULL,
	"source" text DEFAULT 'vigil' NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"external_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" text,
	"hook_token" text NOT NULL,
	"status" text DEFAULT 'untested' NOT NULL,
	"last_error" text,
	"checked_at" timestamp with time zone,
	"identity" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_incident_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"external_id" text,
	"name" text DEFAULT '' NOT NULL,
	"url" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ref" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"url" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"statuses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"slas" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sync" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"notify_channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_assignee_id" uuid,
	"default_team" text,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"priority" text DEFAULT 'P3' NOT NULL,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"team" text,
	"assignee_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"case_id" uuid,
	"incident_id" uuid,
	"external_id" text NOT NULL,
	"external_key" text NOT NULL,
	"url" text NOT NULL,
	"remote_status" text,
	"synced_at" timestamp with time zone,
	"error" text,
	"cursor" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"layout" text DEFAULT 'list' NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "case_watchers" (
	"case_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "case_watchers_case_id_user_id_pk" PRIMARY KEY("case_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"priority" text DEFAULT 'P3' NOT NULL,
	"assignee_id" uuid,
	"team" text,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"due_at" timestamp with time zone,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"responded_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"breaches" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_entities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"title" text,
	"description" text DEFAULT '' NOT NULL,
	"owner" text,
	"tier" text,
	"lifecycle" text,
	"oncall_service_id" uuid,
	"system" text,
	"type" text,
	"languages" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"runbook_url" text,
	"repo_url" text,
	"docs_url" text,
	"chat_channel" text,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"contacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"relations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"spec" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT 'ui' NOT NULL,
	"git_source_id" uuid,
	"path" text,
	"source_hash" text,
	"synced" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"conflicts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_facts" (
	"entity_ref" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evaluated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_git_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"repo" text NOT NULL,
	"branch" text DEFAULT 'main' NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"api_url" text DEFAULT 'https://api.github.com' NOT NULL,
	"token" text,
	"interval_minutes" integer DEFAULT 15 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_status" text DEFAULT 'never' NOT NULL,
	"last_error" text,
	"last_commit" text,
	"last_stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalog_scorecard_history" (
	"day" date NOT NULL,
	"entity_ref" text NOT NULL,
	"owner" text,
	"level" integer DEFAULT 0 NOT NULL,
	"score" double precision DEFAULT 0 NOT NULL,
	"passed" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "catalog_scorecard_history_day_entity_ref_pk" PRIMARY KEY("day","entity_ref")
);
--> statement-breakpoint
CREATE TABLE "catalog_scorecard_results" (
	"entity_ref" text NOT NULL,
	"rule_id" uuid NOT NULL,
	"outcome" text NOT NULL,
	"message" text,
	"evaluated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "catalog_scorecard_results_entity_ref_rule_id_pk" PRIMARY KEY("entity_ref","rule_id")
);
--> statement-breakpoint
CREATE TABLE "catalog_scorecard_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"scorecard" text NOT NULL,
	"level" integer DEFAULT 1 NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"expression" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"kinds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalog_scorecard_rules_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "cert_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"expected" boolean DEFAULT false NOT NULL,
	"title" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"before" jsonb,
	"after" jsonb
);
--> statement-breakpoint
CREATE TABLE "cert_ct_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain_id" uuid NOT NULL,
	"log_id" text NOT NULL,
	"serial" text NOT NULL,
	"issuer" text DEFAULT '' NOT NULL,
	"common_name" text,
	"names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"not_before" timestamp with time zone,
	"not_after" timestamp with time zone,
	"logged_at" timestamp with time zone,
	"seen_endpoint_id" uuid,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"baseline" boolean DEFAULT false NOT NULL,
	"acknowledged_by" text,
	"acknowledged_at" timestamp with time zone,
	"notified_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cert_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"domain" text NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"service_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"registrar" text,
	"registered_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"last_changed_at" timestamp with time zone,
	"statuses" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"nameservers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dnssec" boolean,
	"rdap_url" text,
	"caa" jsonb,
	"last_checked_at" timestamp with time zone,
	"next_check_at" timestamp with time zone,
	"last_error" text,
	"expiry_level" integer,
	"status_alert" text,
	"alert_service_id" uuid,
	"watch_ct" boolean DEFAULT false NOT NULL,
	"allowed_issuers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ct_last_polled_at" timestamp with time zone,
	"ct_last_error" text,
	"ct_baselined" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cert_domains_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
CREATE TABLE "cert_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 443 NOT NULL,
	"servername" text DEFAULT '' NOT NULL,
	"address" text,
	"label" text,
	"kind" text DEFAULT 'https' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"monitor_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"service_id" uuid,
	"service_locked" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"grade" text,
	"score" integer,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trust_problem" text,
	"not_before" timestamp with time zone,
	"not_after" timestamp with time zone,
	"fingerprint" text,
	"serial" text,
	"subject" text,
	"issuer" text,
	"protocol" text,
	"last_result" jsonb,
	"last_scan_at" timestamp with time zone,
	"next_scan_at" timestamp with time zone,
	"last_error" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"expiry_level" integer,
	"policy_violation" text,
	"alert_service_id" uuid,
	"last_change_at" timestamp with time zone,
	"orphaned" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cert_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"signature" text NOT NULL,
	"ok" boolean NOT NULL,
	"error" text,
	"grade" text,
	"score" integer,
	"fingerprint" text,
	"serial" text,
	"not_after" timestamp with time zone,
	"issuer" text,
	"protocol" text,
	"duration_ms" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "change_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text DEFAULT 'custom' NOT NULL,
	"title" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"service" text,
	"env" text,
	"version" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"url" text,
	"author" text,
	"aggregation_key" text,
	"alert_type" text DEFAULT 'info' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"host" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedup_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_clusters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"api_url" text NOT NULL,
	"token" text NOT NULL,
	"ca_cert" text,
	"insecure_skip_tls_verify" boolean DEFAULT false NOT NULL,
	"namespaces" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_checked_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_drill_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"drill_id" uuid NOT NULL,
	"service_id" uuid,
	"alert_id" integer,
	"status" text DEFAULT 'running' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"gameday_id" uuid,
	"triggered_by" uuid,
	"resolve_by" timestamp with time zone,
	"report" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_drills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"service_id" uuid NOT NULL,
	"team" text DEFAULT '' NOT NULL,
	"severity" text DEFAULT 'high' NOT NULL,
	"auto_resolve_minutes" integer DEFAULT 15 NOT NULL,
	"resolve_on_ack" boolean DEFAULT true NOT NULL,
	"ack_target_sec" integer DEFAULT 300 NOT NULL,
	"schedule_cron" text,
	"schedule_timezone" text DEFAULT 'UTC' NOT NULL,
	"schedule_enabled" boolean DEFAULT false NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_id" uuid,
	"last_run_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"hypothesis" text DEFAULT '' NOT NULL,
	"service_id" uuid,
	"team" text DEFAULT '' NOT NULL,
	"environment" text DEFAULT 'staging' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"schedule_cron" text,
	"schedule_timezone" text DEFAULT 'UTC' NOT NULL,
	"schedule_enabled" boolean DEFAULT false NOT NULL,
	"next_run_at" timestamp with time zone,
	"version" integer DEFAULT 1 NOT NULL,
	"approved_version" integer,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"last_run_id" uuid,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_verdict" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_gamedays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"scheduled_at" timestamp with time zone,
	"status" text DEFAULT 'planned' NOT NULL,
	"facilitator_id" uuid,
	"participants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checklist" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"timeline" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"report" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_proxy_routes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"protocol" text DEFAULT 'http' NOT NULL,
	"location_id" text NOT NULL,
	"listen_host" text DEFAULT '127.0.0.1' NOT NULL,
	"listen_port" integer NOT NULL,
	"upstream" text NOT NULL,
	"service_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chaos_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"experiment_id" uuid NOT NULL,
	"experiment_version" integer NOT NULL,
	"name" text NOT NULL,
	"service_id" uuid,
	"environment" text NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"gameday_id" uuid,
	"triggered_by" uuid,
	"status" text DEFAULT 'queued' NOT NULL,
	"phase" text DEFAULT 'precheck' NOT NULL,
	"verdict" text,
	"halt_reason" text,
	"halted_by" text,
	"plan" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"phases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"detections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"journal" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fault_started_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ci_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pipeline_run_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"stage" text,
	"status" text NOT NULL,
	"queued_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" bigint,
	"queue_ms" bigint,
	"runner" text,
	"url" text,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"failure_reason" text,
	"allow_failure" boolean DEFAULT false NOT NULL,
	"metrics_emitted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ci_pipeline_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"integration_id" uuid,
	"repo" text NOT NULL,
	"repo_url" text,
	"pipeline" text NOT NULL,
	"run_id" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"number" integer,
	"branch" text,
	"tag" text,
	"sha" text,
	"trigger" text,
	"status" text NOT NULL,
	"queued_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" bigint,
	"queue_ms" bigint,
	"url" text,
	"author" text,
	"commit_message" text,
	"pr_number" integer,
	"default_branch" boolean,
	"trace_id" text,
	"trace_written_at" timestamp with time zone,
	"metrics_emitted" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ci_test_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"test_id" uuid NOT NULL,
	"pipeline_run_id" uuid,
	"job_id" uuid,
	"repo" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"duration_ms" double precision,
	"error_type" text,
	"error" text,
	"sha" text,
	"branch" text,
	"flaky" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ci_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo" text NOT NULL,
	"suite" text NOT NULL,
	"name" text NOT NULL,
	"file" text,
	"service" text,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"last_status" text NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"flakes" integer DEFAULT 0 NOT NULL,
	"failure_rate" double precision DEFAULT 0 NOT NULL,
	"flake_rate" double precision DEFAULT 0 NOT NULL,
	"avg_duration_ms" double precision,
	"flaky_since" timestamp with time zone,
	"last_flake_at" timestamp with time zone,
	"quarantined" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"external_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"last_polled_at" timestamp with time zone,
	"last_data_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_resource_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"resource_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"action" text NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"account" text,
	"region" text,
	"service" text,
	"source" text NOT NULL,
	"diff" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_resource_edges" (
	"from_id" text NOT NULL,
	"to_id" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"attrs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	CONSTRAINT "cloud_resource_edges_from_id_to_id_kind_valid_from_pk" PRIMARY KEY("from_id","to_id","kind","valid_from")
);
--> statement-breakpoint
CREATE TABLE "cloud_resource_versions" (
	"resource_id" text NOT NULL,
	"valid_from" timestamp with time zone NOT NULL,
	"valid_to" timestamp with time zone,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "cloud_resource_versions_resource_id_valid_from_pk" PRIMARY KEY("resource_id","valid_from")
);
--> statement-breakpoint
CREATE TABLE "cloud_resources" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"account" text,
	"region" text,
	"zone" text,
	"vpc" text,
	"subnet" text,
	"cluster" text,
	"namespace" text,
	"parent_id" text,
	"service" text,
	"owner" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attrs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"aliases" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hash" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cloudmap_diagrams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloudmap_fixtures" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resources" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cloudmap_fixtures_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "cloudmap_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"severity" text DEFAULT 'high' NOT NULL,
	"cursor_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_fired_at" timestamp with time zone,
	"violations" integer DEFAULT 0 NOT NULL,
	"firing" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloudmap_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"baseline_at" timestamp with time zone,
	"error" text,
	"resources" integer DEFAULT 0 NOT NULL,
	"edges" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_custom_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_finding_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"finding_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"actor" text DEFAULT 'Vigil' NOT NULL,
	"note" text,
	"scan_id" uuid,
	"commit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"fingerprint" text NOT NULL,
	"kind" text DEFAULT 'sast' NOT NULL,
	"tool" text DEFAULT 'vigil' NOT NULL,
	"rule_id" text NOT NULL,
	"rule_name" text NOT NULL,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"severity" text NOT NULL,
	"base_severity" text NOT NULL,
	"cwe" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"owasp" text,
	"language" text DEFAULT 'other' NOT NULL,
	"path" text NOT NULL,
	"line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"col" integer DEFAULT 1 NOT NULL,
	"end_col" integer DEFAULT 1 NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"excerpt" jsonb,
	"flow" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fix" text,
	"autofix" text,
	"help" text DEFAULT '' NOT NULL,
	"help_uri" text,
	"reduced_fidelity" boolean DEFAULT false NOT NULL,
	"secret" jsonb,
	"secret_hash" text,
	"state" text DEFAULT 'new' NOT NULL,
	"present" boolean DEFAULT true NOT NULL,
	"ignore_reason" text,
	"ignore_comment" text,
	"ignored_until" timestamp with time zone,
	"ignored_by" uuid,
	"assignee_id" uuid,
	"production" jsonb,
	"reachable" boolean DEFAULT false NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fixed_at" timestamp with time zone,
	"sla_due_at" timestamp with time zone,
	"first_scan_id" uuid,
	"last_scan_id" uuid,
	"last_commit" text,
	"introduced_pr" integer,
	"introduced_commit" text,
	"introduced_branch" text,
	"alert_service_id" uuid,
	"alerted_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_repos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"auto_services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"team" text,
	"context_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_rule_settings" (
	"rule_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"severity_override" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "codesec_scan_findings" (
	"scan_id" uuid NOT NULL,
	"finding_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"severity" text NOT NULL,
	"is_new" boolean DEFAULT false NOT NULL,
	"suppressed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "codesec_scan_findings_scan_id_finding_id_pk" PRIMARY KEY("scan_id","finding_id")
);
--> statement-breakpoint
CREATE TABLE "codesec_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repo_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"commit" text,
	"base_branch" text,
	"base_commit" text,
	"pr" integer,
	"pr_title" text,
	"kind" text DEFAULT 'sast' NOT NULL,
	"tool" text DEFAULT 'vigil' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"source" text DEFAULT 'api' NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"gate" jsonb,
	"routes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cost_alloc_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"match" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"action" jsonb NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_alloc_splits" (
	"rule_id" uuid NOT NULL,
	"day" date NOT NULL,
	"target" text NOT NULL,
	"fraction" double precision NOT NULL,
	CONSTRAINT "cost_alloc_splits_rule_id_day_target_pk" PRIMARY KEY("rule_id","day","target")
);
--> statement-breakpoint
CREATE TABLE "cost_anomalies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope_key" text NOT NULL,
	"day" date NOT NULL,
	"provider" text NOT NULL,
	"billing_account_id" text DEFAULT '' NOT NULL,
	"account_name" text,
	"service" text DEFAULT '' NOT NULL,
	"actual" double precision NOT NULL,
	"expected" double precision NOT NULL,
	"spread" double precision NOT NULL,
	"score" double precision NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"contributors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"team" text,
	"vigil_service_id" uuid,
	"alert_id" integer,
	"notified_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"period" text DEFAULT 'monthly' NOT NULL,
	"amount" double precision NOT NULL,
	"metric" text DEFAULT 'effective' NOT NULL,
	"thresholds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"forecast_alerts" boolean DEFAULT true NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"page_service_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid,
	"name" text NOT NULL,
	"format" text,
	"status" text DEFAULT 'staged' NOT NULL,
	"files" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"rows_read" integer DEFAULT 0 NOT NULL,
	"rows_skipped" integer DEFAULT 0 NOT NULL,
	"items_stored" integer DEFAULT 0 NOT NULL,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"total" double precision DEFAULT 0 NOT NULL,
	"currency" text,
	"first_day" date,
	"last_day" date,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "cost_items" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"import_id" uuid NOT NULL,
	"day" date NOT NULL,
	"billing_period" text NOT NULL,
	"provider" text NOT NULL,
	"billing_account_id" text DEFAULT '' NOT NULL,
	"billing_account_name" text,
	"sub_account_id" text DEFAULT '' NOT NULL,
	"sub_account_name" text,
	"service" text DEFAULT '' NOT NULL,
	"service_category" text DEFAULT '' NOT NULL,
	"region" text DEFAULT '' NOT NULL,
	"resource_id" text DEFAULT '' NOT NULL,
	"usage_type" text DEFAULT '' NOT NULL,
	"charge_category" text DEFAULT 'Usage' NOT NULL,
	"pricing_category" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"billed_cost" double precision DEFAULT 0 NOT NULL,
	"effective_cost" double precision DEFAULT 0 NOT NULL,
	"list_cost" double precision DEFAULT 0 NOT NULL,
	"usage_quantity" double precision DEFAULT 0 NOT NULL,
	"usage_unit" text DEFAULT '' NOT NULL,
	"team" text,
	"team_rule_id" uuid,
	"service_id" uuid,
	"service_rule_id" uuid
);
--> statement-breakpoint
CREATE TABLE "cost_metric_days" (
	"day" date PRIMARY KEY NOT NULL,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"format" text DEFAULT 'auto' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" text,
	"schedule_minutes" integer DEFAULT 1440 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cost_unit_metrics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"query" jsonb NOT NULL,
	"unit" text DEFAULT 'unit' NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metric" text DEFAULT 'effective' NOT NULL,
	"target" double precision,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_packs" (
	"id" text PRIMARY KEY NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custom_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_roles_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "dashboard_deletions" (
	"dashboard_id" uuid PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL,
	"deleted_by_id" uuid,
	"deleted_by_name" text,
	"purge_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dashboard_report_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"trigger" text NOT NULL,
	"status" text NOT NULL,
	"renderer" text NOT NULL,
	"emailed" integer DEFAULT 0 NOT NULL,
	"channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attachments" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"snapshot_id" uuid
);
--> statement-breakpoint
CREATE TABLE "dashboard_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"name" text NOT NULL,
	"schedule" jsonb NOT NULL,
	"range" text DEFAULT '1d' NOT NULL,
	"variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"format" text DEFAULT 'auto' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "dashboard_share_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"link_id" uuid NOT NULL,
	"email" text NOT NULL,
	"code_hash" text NOT NULL,
	"magic_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dashboard_share_codes_magic_hash_unique" UNIQUE("magic_hash")
);
--> statement-breakpoint
CREATE TABLE "dashboard_share_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"kind" text DEFAULT 'link' NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"mode" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"password_hash" text,
	"invitees" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb NOT NULL,
	"access_epoch" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_viewed_at" timestamp with time zone,
	"view_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "dashboard_share_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "dashboard_share_views" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"link_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"visitor" text NOT NULL,
	"agent" text DEFAULT '' NOT NULL,
	"email" text
);
--> statement-breakpoint
CREATE TABLE "dashboard_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"dashboard_title" text DEFAULT '' NOT NULL,
	"widget_id" text,
	"title" text NOT NULL,
	"format" text NOT NULL,
	"data" "bytea" NOT NULL,
	"from_ms" bigint NOT NULL,
	"to_ms" bigint NOT NULL,
	"source" text DEFAULT 'snapshot' NOT NULL,
	"channels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dashboard_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dashboard_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"content" jsonb NOT NULL,
	"hash" text NOT NULL,
	"author_id" uuid,
	"author_name" text,
	"summary" text DEFAULT '' NOT NULL,
	"widget_count" integer DEFAULT 0 NOT NULL,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dashboards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"widgets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"variables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_range" text DEFAULT '1h' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_assertions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dataset_id" uuid,
	"column" text,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"severity" text DEFAULT 'error' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"failures" integer,
	"run_id" text,
	"job_id" uuid,
	"source" text DEFAULT 'openlineage' NOT NULL,
	"at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_check_results" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"check_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text NOT NULL,
	"value" double precision,
	"violations" integer,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"connection_id" uuid NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"table" text DEFAULT '' NOT NULL,
	"column" text DEFAULT '' NOT NULL,
	"sql" text DEFAULT '' NOT NULL,
	"op" text DEFAULT '<=' NOT NULL,
	"threshold" double precision DEFAULT 0 NOT NULL,
	"every_minutes" integer DEFAULT 60 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dataset_id" uuid,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_value" double precision,
	"last_message" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_column_lineage" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dataset_id" uuid NOT NULL,
	"field" text NOT NULL,
	"input_dataset_id" uuid NOT NULL,
	"input_field" text NOT NULL,
	"transformation" text DEFAULT '' NOT NULL,
	"job_id" uuid,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'postgres' NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 5432 NOT NULL,
	"database" text NOT NULL,
	"user" text NOT NULL,
	"secret" text DEFAULT '' NOT NULL,
	"ssl" text DEFAULT 'disable' NOT NULL,
	"namespace" text DEFAULT '' NOT NULL,
	"schemas" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snapshot_every_minutes" integer DEFAULT 360 NOT NULL,
	"status" text DEFAULT 'untested' NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_error" text,
	"last_snapshot_at" timestamp with time zone,
	"table_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_dataset_versions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dataset_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"run_id" text,
	"job_id" uuid,
	"version" text,
	"row_count" double precision,
	"bytes" double precision,
	"schema_changed" boolean DEFAULT false NOT NULL,
	"lifecycle_state" text,
	"column_metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT 'openlineage' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_datasets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"platform" text DEFAULT 'unknown' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"owner" text DEFAULT '' NOT NULL,
	"data_source" text DEFAULT '' NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"schema_version" integer DEFAULT 0 NOT NULL,
	"last_schema_change_at" timestamp with time zone,
	"last_change_breaking" boolean DEFAULT false NOT NULL,
	"last_updated_at" timestamp with time zone,
	"row_count" double precision,
	"bytes" double precision,
	"lifecycle_state" text,
	"facets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"manual" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_key" text NOT NULL,
	"kind" text NOT NULL,
	"event_type" text DEFAULT '' NOT NULL,
	"event_time" timestamp with time zone NOT NULL,
	"run_id" text,
	"job_namespace" text,
	"job_name" text,
	"producer" text DEFAULT '' NOT NULL,
	"integration" text DEFAULT '' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_issues" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"monitor_id" uuid,
	"check_id" uuid,
	"dedup_key" text NOT NULL,
	"type" text NOT NULL,
	"entity_kind" text NOT NULL,
	"entity_id" text,
	"entity_name" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"summary" text NOT NULL,
	"details" text DEFAULT '' NOT NULL,
	"impact" jsonb,
	"service_id" uuid,
	"alert_id" integer,
	"count" integer DEFAULT 1 NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dataobs_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"namespace" text NOT NULL,
	"name" text NOT NULL,
	"integration" text DEFAULT 'custom' NOT NULL,
	"job_type" text DEFAULT '' NOT NULL,
	"processing_type" text DEFAULT '' NOT NULL,
	"parent_job_id" uuid,
	"description" text DEFAULT '' NOT NULL,
	"owner" text DEFAULT '' NOT NULL,
	"schedule" text,
	"expected_every_minutes" integer,
	"sla_minutes" integer,
	"sql" text DEFAULT '' NOT NULL,
	"source_code" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"facets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"manual" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_state" text,
	"last_run_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_duration_ms" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_lineage_edges" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"job_id" uuid NOT NULL,
	"dataset_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"last_run_id" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"target" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"template" text,
	"state" text DEFAULT 'ok' NOT NULL,
	"state_reason" text DEFAULT '' NOT NULL,
	"last_evaluated_at" timestamp with time zone,
	"last_triggered_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" text NOT NULL,
	"job_id" uuid NOT NULL,
	"parent_run_id" text,
	"root_run_id" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"duration_ms" double precision,
	"nominal_start" timestamp with time zone,
	"nominal_end" timestamp with time zone,
	"attempt" integer DEFAULT 1 NOT NULL,
	"error_message" text,
	"error_stack" text,
	"error_fingerprint" text,
	"producer" text DEFAULT '' NOT NULL,
	"facets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"processing_engine" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"inputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outputs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"synthetic" boolean DEFAULT false NOT NULL,
	"trace_id" text,
	"span_id" text,
	"traced_at" timestamp with time zone,
	"event_count" integer DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dataobs_schema_changes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dataset_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"run_id" text,
	"job_id" uuid,
	"from_version" integer NOT NULL,
	"to_version" integer NOT NULL,
	"added" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"removed" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"retyped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"breaking" boolean DEFAULT false NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT 'openlineage' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dbm_instance_stats" (
	"instance_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"interval_sec" integer NOT NULL,
	"values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "dbm_instance_stats_instance_id_ts_pk" PRIMARY KEY("instance_id","ts")
);
--> statement-breakpoint
CREATE TABLE "dbm_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"engine" text DEFAULT 'postgresql' NOT NULL,
	"host" text DEFAULT '' NOT NULL,
	"port" integer DEFAULT 5432 NOT NULL,
	"database" text DEFAULT '' NOT NULL,
	"username" text DEFAULT '' NOT NULL,
	"connection" text NOT NULL,
	"env" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"last_checked_at" timestamp with time zone,
	"last_collected_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"backoff_until" timestamp with time zone,
	"version" text,
	"info" jsonb,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_recommendations_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dbm_monitor_results" (
	"monitor_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"value" double precision,
	"low" double precision,
	"high" double precision,
	"state" text NOT NULL,
	"message" text,
	CONSTRAINT "dbm_monitor_results_monitor_id_ts_pk" PRIMARY KEY("monitor_id","ts")
);
--> statement-breakpoint
CREATE TABLE "dbm_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"name" text NOT NULL,
	"database" text,
	"schema_name" text DEFAULT 'public' NOT NULL,
	"table_name" text NOT NULL,
	"kind" text NOT NULL,
	"column_name" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"interval_sec" integer DEFAULT 300 NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'no_data' NOT NULL,
	"last_value" double precision,
	"last_low" double precision,
	"last_high" double precision,
	"last_message" text,
	"last_checked_at" timestamp with time zone,
	"last_change_at" timestamp with time zone,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dbm_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"database" text,
	"plan_hash" text NOT NULL,
	"plan" jsonb NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"total_cost" double precision DEFAULT 0 NOT NULL,
	"plan_rows" double precision DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"times_seen" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dbm_queries" (
	"instance_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"query" text NOT NULL,
	"op" text,
	"table_name" text,
	"databases" text[] DEFAULT '{}'::text[] NOT NULL,
	"users" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dbm_queries_instance_id_signature_pk" PRIMARY KEY("instance_id","signature")
);
--> statement-breakpoint
CREATE TABLE "dbm_query_stats" (
	"instance_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"interval_sec" integer NOT NULL,
	"calls" bigint DEFAULT 0 NOT NULL,
	"total_ms" double precision DEFAULT 0 NOT NULL,
	"rows" bigint DEFAULT 0 NOT NULL,
	"shared_hit" bigint DEFAULT 0 NOT NULL,
	"shared_read" bigint DEFAULT 0 NOT NULL,
	"temp_blks" bigint DEFAULT 0 NOT NULL,
	"blk_read_ms" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "dbm_query_stats_instance_id_signature_ts_pk" PRIMARY KEY("instance_id","signature","ts")
);
--> statement-breakpoint
CREATE TABLE "dbm_recommendations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"target" text NOT NULL,
	"why" text NOT NULL,
	"fix" text DEFAULT '' NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signature" text,
	"status" text DEFAULT 'open' NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dbm_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"instance_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"pid" integer NOT NULL,
	"state" text NOT NULL,
	"wait_event_type" text,
	"wait_event" text,
	"wait_group" text NOT NULL,
	"duration_ms" double precision,
	"xact_ms" double precision,
	"query" text DEFAULT '' NOT NULL,
	"signature" text,
	"truncated" boolean DEFAULT false NOT NULL,
	"application" text,
	"client" text,
	"username" text,
	"database" text,
	"blocked_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"backend_type" text
);
--> statement-breakpoint
CREATE TABLE "dbm_snapshots" (
	"instance_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"connections" integer DEFAULT 0 NOT NULL,
	"active" integer DEFAULT 0 NOT NULL,
	"idle_in_transaction" integer DEFAULT 0 NOT NULL,
	"waiting" integer DEFAULT 0 NOT NULL,
	"blocked" integer DEFAULT 0 NOT NULL,
	"wait_groups" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "dbm_snapshots_instance_id_ts_pk" PRIMARY KEY("instance_id","ts")
);
--> statement-breakpoint
CREATE TABLE "devtools_commits" (
	"repo" text NOT NULL,
	"sha" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"author" text,
	"authored_at" timestamp with time zone,
	"committed_at" timestamp with time zone,
	"pushed_at" timestamp with time zone,
	"branch" text,
	"landed_at" timestamp with time zone,
	"pr_number" integer,
	"url" text,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "devtools_commits_repo_sha_pk" PRIMARY KEY("repo","sha")
);
--> statement-breakpoint
CREATE TABLE "devtools_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"integration_id" uuid NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event" text NOT NULL,
	"delivery_id" text,
	"outcome" text NOT NULL,
	"reason" text,
	"status" integer NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"bytes" integer DEFAULT 0 NOT NULL,
	"produced" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "devtools_delivery_ids" (
	"integration_id" uuid NOT NULL,
	"delivery_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devtools_delivery_ids_integration_id_delivery_id_pk" PRIMARY KEY("integration_id","delivery_id")
);
--> statement-breakpoint
CREATE TABLE "devtools_deployment_changes" (
	"deployment_id" uuid NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"author" text,
	"url" text,
	"sha" text,
	"pr_number" integer,
	"first_commit_at" timestamp with time zone,
	"opened_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"coding_ms" bigint DEFAULT 0 NOT NULL,
	"review_ms" bigint DEFAULT 0 NOT NULL,
	"waiting_ms" bigint DEFAULT 0 NOT NULL,
	"deploying_ms" bigint DEFAULT 0 NOT NULL,
	"lead_time_ms" bigint DEFAULT 0 NOT NULL,
	"deployed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "devtools_deployment_changes_deployment_id_key_pk" PRIMARY KEY("deployment_id","key")
);
--> statement-breakpoint
CREATE TABLE "devtools_deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text,
	"env" text NOT NULL,
	"version" text,
	"repo" text,
	"repo_url" text,
	"sha" text,
	"ref" text,
	"provider" text NOT NULL,
	"providers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"integration_id" uuid,
	"external_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"status" text NOT NULL,
	"status_at" timestamp with time zone NOT NULL,
	"url" text,
	"author" text,
	"description" text,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"previous_id" uuid,
	"commit_count" integer DEFAULT 0 NOT NULL,
	"pr_count" integer DEFAULT 0 NOT NULL,
	"lead_time_ms" bigint,
	"lead_time" jsonb,
	"failed" boolean DEFAULT false NOT NULL,
	"failure_reason" text,
	"failure_detail" text,
	"alert_id" integer,
	"recovered_at" timestamp with time zone,
	"recovery_ms" bigint,
	"rollback" boolean DEFAULT false NOT NULL,
	"rollback_of_id" uuid,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"event_key" text,
	"emitted" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"alert_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "devtools_flag_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"integration_id" uuid,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text DEFAULT 'feature_flag' NOT NULL,
	"project" text,
	"flag_key" text NOT NULL,
	"flag_name" text,
	"env" text,
	"service" text,
	"action" text NOT NULL,
	"summary" text NOT NULL,
	"author" text,
	"url" text,
	"enabled" boolean,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "devtools_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"secret" text,
	"secret_source" text DEFAULT 'none' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_received_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"accepted_count" integer DEFAULT 0 NOT NULL,
	"ignored_count" integer DEFAULT 0 NOT NULL,
	"rejected_count" integer DEFAULT 0 NOT NULL,
	"duplicate_count" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devtools_integrations_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "devtools_pull_requests" (
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"provider" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"author" text,
	"url" text,
	"state" text DEFAULT 'open' NOT NULL,
	"opened_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"first_commit_at" timestamp with time zone,
	"merge_sha" text,
	"head_sha" text,
	"head_branch" text,
	"base_branch" text,
	"labels" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"commit_count" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devtools_pull_requests_repo_number_pk" PRIMARY KEY("repo","number")
);
--> statement-breakpoint
CREATE TABLE "devtools_releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"repo" text NOT NULL,
	"tag" text NOT NULL,
	"name" text,
	"service" text,
	"sha" text,
	"url" text,
	"author" text,
	"published_at" timestamp with time zone NOT NULL,
	"prerelease" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_backlog" (
	"system" text NOT NULL,
	"topic" text NOT NULL,
	"group_name" text DEFAULT '' NOT NULL,
	"partition" integer DEFAULT -1 NOT NULL,
	"kind" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"value" double precision NOT NULL,
	"at" double precision NOT NULL,
	CONSTRAINT "dsm_backlog_system_topic_group_name_partition_kind_env_source_ts_pk" PRIMARY KEY("system","topic","group_name","partition","kind","env","source","ts")
);
--> statement-breakpoint
CREATE TABLE "dsm_checkpoints" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"parent_span_id" text,
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"direction" text NOT NULL,
	"system" text NOT NULL,
	"destination" text NOT NULL,
	"group_name" text DEFAULT '' NOT NULL,
	"partition" integer,
	"msg_offset" bigint,
	"payload_bytes" double precision,
	"start_us" double precision NOT NULL,
	"duration_ms" double precision NOT NULL,
	"error" boolean DEFAULT false NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	"messages" integer DEFAULT 1 NOT NULL,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"up_span_id" text,
	"walk_from" text,
	"schema_id" text,
	"message_key" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"pathway" text,
	"origin_us" double precision,
	"up_start_us" double precision,
	"hops" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"check_after" timestamp with time zone DEFAULT now() + interval '10 seconds' NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dsm_checkpoints_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id")
);
--> statement-breakpoint
CREATE TABLE "dsm_dd_hashes" (
	"dd_hash" text PRIMARY KEY NOT NULL,
	"dd_parent" text NOT NULL,
	"pathway" text NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_dd_pending" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dd_hash" text NOT NULL,
	"dd_parent" text NOT NULL,
	"node" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"messages" double precision DEFAULT 0 NOT NULL,
	"edge_lat" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"path_lat" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload_sum" double precision DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_kafka_clusters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"brokers" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"groups" text[] DEFAULT '{}'::text[] NOT NULL,
	"topics" text[] DEFAULT '{}'::text[] NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_seconds" integer DEFAULT 30 NOT NULL,
	"last_poll_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_message_samples" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"system" text NOT NULL,
	"topic" text NOT NULL,
	"service" text NOT NULL,
	"direction" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"partition" integer,
	"msg_offset" bigint,
	"message_key" text,
	"payload_bytes" double precision,
	"schema_id" text,
	"preview" text,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"rule" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"pathway" text DEFAULT '' NOT NULL,
	"system" text DEFAULT '' NOT NULL,
	"topic" text DEFAULT '' NOT NULL,
	"group_name" text DEFAULT '' NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"percentile" text DEFAULT 'p95' NOT NULL,
	"window_minutes" integer DEFAULT 5 NOT NULL,
	"critical" double precision NOT NULL,
	"warning" double precision,
	"service_id" uuid,
	"channel_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"severity" text DEFAULT 'high' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"acted_state" text DEFAULT 'ok' NOT NULL,
	"value" double precision,
	"baseline" double precision,
	"detail" text,
	"evaluated_at" timestamp with time zone,
	"changed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_pathways" (
	"hash" text PRIMARY KEY NOT NULL,
	"parent_hash" text DEFAULT '' NOT NULL,
	"node" text NOT NULL,
	"service" text NOT NULL,
	"direction" text NOT NULL,
	"system" text NOT NULL,
	"destination" text NOT NULL,
	"group_name" text DEFAULT '' NOT NULL,
	"hops" integer DEFAULT 1 NOT NULL,
	"chain" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sources" text DEFAULT 'spans' NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dsm_schemas" (
	"system" text NOT NULL,
	"topic" text NOT NULL,
	"schema_id" text NOT NULL,
	"schema_name" text,
	"schema_type" text,
	"services" text[] DEFAULT '{}'::text[] NOT NULL,
	"messages" double precision DEFAULT 0 NOT NULL,
	"first_seen" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dsm_schemas_system_topic_schema_id_pk" PRIMARY KEY("system","topic","schema_id")
);
--> statement-breakpoint
CREATE TABLE "dsm_stats" (
	"res" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"pathway" text NOT NULL,
	"node" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"source" text NOT NULL,
	"messages" double precision DEFAULT 0 NOT NULL,
	"errors" double precision DEFAULT 0 NOT NULL,
	"unlinked" double precision DEFAULT 0 NOT NULL,
	"edge_lat" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"path_lat" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"payload_sum" double precision DEFAULT 0 NOT NULL,
	"sample_trace" text,
	"sample_span" text,
	CONSTRAINT "dsm_stats_res_ts_pathway_env_source_pk" PRIMARY KEY("res","ts","pathway","env","source")
);
--> statement-breakpoint
CREATE TABLE "error_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fingerprint" text NOT NULL,
	"service" text,
	"env" text,
	"error_type" text,
	"message" text,
	"culprit" text,
	"status" text DEFAULT 'open' NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_trace_id" text,
	"sample" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"assignee_id" uuid,
	"resolved_at" timestamp with time zone,
	"resource" text,
	"regressed_at" timestamp with time zone,
	CONSTRAINT "error_issues_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
CREATE TABLE "error_stats" (
	"fingerprint" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "error_stats_fingerprint_ts_env_pk" PRIMARY KEY("fingerprint","ts","env")
);
--> statement-breakpoint
CREATE TABLE "et_activity" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"issue_id" uuid NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"actor" text DEFAULT 'Vigil' NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"edited_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "et_alert_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"trigger" text NOT NULL,
	"threshold" double precision,
	"window_minutes" integer DEFAULT 60 NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"page" boolean DEFAULT true NOT NULL,
	"service_id" uuid,
	"severity" text DEFAULT 'high' NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"frequency_minutes" integer DEFAULT 60 NOT NULL,
	"last_fired_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_alert_state" (
	"rule_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"fired_at" timestamp with time zone NOT NULL,
	"alert_id" integer,
	"service_id" uuid,
	"open" boolean DEFAULT true NOT NULL,
	"resolved_at" timestamp with time zone,
	"last_value" double precision,
	CONSTRAINT "et_alert_state_rule_id_issue_id_pk" PRIMARY KEY("rule_id","issue_id")
);
--> statement-breakpoint
CREATE TABLE "et_aliases" (
	"source" text NOT NULL,
	"ref" text NOT NULL,
	"fingerprint" text NOT NULL,
	CONSTRAINT "et_aliases_source_ref_fingerprint_pk" PRIMARY KEY("source","ref","fingerprint")
);
--> statement-breakpoint
CREATE TABLE "et_cursors" (
	"name" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" text NOT NULL,
	"issue_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"release" text,
	"platform" text,
	"level" text DEFAULT 'error' NOT NULL,
	"error_type" text,
	"message" text,
	"culprit" text,
	"handled" boolean,
	"user_key" text,
	"session_id" text,
	"trace_id" text,
	"span_id" text,
	"url" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_fingerprint_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"matchers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_fingerprints" (
	"fingerprint" text PRIMARY KEY NOT NULL,
	"issue_id" uuid NOT NULL,
	"origin_issue_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_issue_users" (
	"fingerprint" text NOT NULL,
	"user_key" text NOT NULL,
	"issue_id" uuid NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "et_issue_users_fingerprint_user_key_pk" PRIMARY KEY("fingerprint","user_key")
);
--> statement-breakpoint
CREATE TABLE "et_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"short_id" serial NOT NULL,
	"fingerprint" text NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"title" text NOT NULL,
	"error_type" text,
	"message" text,
	"culprit" text,
	"platform" text,
	"level" text DEFAULT 'error' NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"envs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'unresolved' NOT NULL,
	"resolve_mode" text,
	"resolved_in_release" text,
	"resolve_base_release" text,
	"resolved_at" timestamp with time zone,
	"ignore_until" jsonb,
	"assignee" text,
	"priority" text DEFAULT 'medium' NOT NULL,
	"priority_manual" boolean DEFAULT false NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"user_count" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"first_release" text,
	"last_release" text,
	"regressed_at" timestamp with time zone,
	"regressed_in_release" text,
	"sample" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"merged_into_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "et_issues_short_id_unique" UNIQUE("short_id")
);
--> statement-breakpoint
CREATE TABLE "et_ownership_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"kind" text NOT NULL,
	"pattern" text NOT NULL,
	"owners" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_projects" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"platform" text,
	"public_key" text NOT NULL,
	"ingest_key_id" uuid,
	"event_count" bigint DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "et_projects_public_key_unique" UNIQUE("public_key")
);
--> statement-breakpoint
CREATE TABLE "et_releases" (
	"service" text NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"deployed_at" timestamp with time zone,
	"envs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"commits" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"repo_url" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "et_releases_service_version_pk" PRIMARY KEY("service","version")
);
--> statement-breakpoint
CREATE TABLE "et_saved_filters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"sort" text DEFAULT 'last_seen' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_session_users" (
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"release" text DEFAULT '' NOT NULL,
	"user_key" text NOT NULL,
	"crashed" boolean DEFAULT false NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "et_session_users_service_env_release_user_key_pk" PRIMARY KEY("service","env","release","user_key")
);
--> statement-breakpoint
CREATE TABLE "et_sessions" (
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"release" text DEFAULT '' NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"errored" integer DEFAULT 0 NOT NULL,
	"crashed" integer DEFAULT 0 NOT NULL,
	"abnormal" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "et_sessions_service_env_release_ts_pk" PRIMARY KEY("service","env","release","ts")
);
--> statement-breakpoint
CREATE TABLE "et_source_maps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"release" text NOT NULL,
	"file" text NOT NULL,
	"map" text NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "et_stats" (
	"fingerprint" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"release" text DEFAULT '' NOT NULL,
	"issue_id" uuid NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "et_stats_fingerprint_ts_env_release_pk" PRIMARY KEY("fingerprint","ts","env","release")
);
--> statement-breakpoint
CREATE TABLE "et_webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret" text,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_status" integer,
	"last_error" text,
	"last_delivery_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"sql" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"elapsed_ms" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sql" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"query_id" uuid,
	"value_column" text NOT NULL,
	"group_columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"op" text DEFAULT '>' NOT NULL,
	"threshold" double precision NOT NULL,
	"range_minutes" integer DEFAULT 15 NOT NULL,
	"interval_seconds" integer DEFAULT 60 NOT NULL,
	"service_id" uuid NOT NULL,
	"severity" text DEFAULT 'critical' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"owner_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_queries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sql" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"view" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"owner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_reference_rows" (
	"table_id" uuid NOT NULL,
	"row_num" integer NOT NULL,
	"data" jsonb NOT NULL,
	CONSTRAINT "explorer_reference_rows_table_id_row_num_pk" PRIMARY KEY("table_id","row_num")
);
--> statement-breakpoint
CREATE TABLE "explorer_reference_tables" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schema" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"sql" text,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"range_minutes" integer,
	"refresh_minutes" integer,
	"refreshed_at" timestamp with time zone,
	"next_refresh_at" timestamp with time zone,
	"last_error" text,
	"owner_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_report_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"status" text NOT NULL,
	"trigger" text DEFAULT 'schedule' NOT NULL,
	"row_count" integer DEFAULT 0 NOT NULL,
	"elapsed_ms" integer DEFAULT 0 NOT NULL,
	"deliveries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "explorer_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"query_id" uuid NOT NULL,
	"cron" text NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"range_minutes" integer DEFAULT 10080 NOT NULL,
	"format" text DEFAULT 'table' NOT NULL,
	"max_rows" integer DEFAULT 50 NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"owner_id" uuid,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feature_flags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"type" text DEFAULT 'boolean' NOT NULL,
	"variations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_on_variation" text NOT NULL,
	"default_off_variation" text NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"owner_id" uuid,
	"temporary" boolean DEFAULT true NOT NULL,
	"client_side" boolean DEFAULT false NOT NULL,
	"service_id" uuid,
	"salt" text NOT NULL,
	"guard" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"flag_id" uuid,
	"flag_key" text NOT NULL,
	"env_key" text,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"base_version" integer,
	"requested_by" uuid,
	"actor" text,
	"reviewed_by" uuid,
	"review_comment" text,
	"reviewed_at" timestamp with time zone,
	"scheduled_for" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_code_refs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"repository" text NOT NULL,
	"branch" text DEFAULT 'main' NOT NULL,
	"commit_sha" text,
	"flag_key" text NOT NULL,
	"path" text NOT NULL,
	"line" integer NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_env_configs" (
	"flag_id" uuid NOT NULL,
	"env_key" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"single_since" timestamp with time zone,
	CONSTRAINT "flag_env_configs_flag_id_env_key_pk" PRIMARY KEY("flag_id","env_key")
);
--> statement-breakpoint
CREATE TABLE "flag_environments" (
	"key" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT '#71717a' NOT NULL,
	"require_approval" boolean DEFAULT false NOT NULL,
	"production" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"hypothesis" text DEFAULT '' NOT NULL,
	"flag_id" uuid NOT NULL,
	"env_key" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"control_variation" text NOT NULL,
	"variations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"metrics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confidence" double precision DEFAULT 0.95 NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"decision" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_exposure_units" (
	"experiment_id" uuid NOT NULL,
	"unit_key" text NOT NULL,
	"variant" text NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"mixed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "flag_exposure_units_experiment_id_unit_key_pk" PRIMARY KEY("experiment_id","unit_key")
);
--> statement-breakpoint
CREATE TABLE "flag_exposures" (
	"flag_key" text NOT NULL,
	"env_key" text NOT NULL,
	"variant" text NOT NULL,
	"minute" timestamp with time zone NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "flag_exposures_flag_key_env_key_variant_minute_pk" PRIMARY KEY("flag_key","env_key","variant","minute")
);
--> statement-breakpoint
CREATE TABLE "flag_rollouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"flag_id" uuid NOT NULL,
	"env_key" text NOT NULL,
	"rule_id" text,
	"variation" text NOT NULL,
	"baseline" text NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"current_step" integer DEFAULT 0 NOT NULL,
	"percent" double precision DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"next_step_at" timestamp with time zone,
	"guard" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"started_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "flag_sdk_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"env_key" text NOT NULL,
	"kind" text DEFAULT 'server' NOT NULL,
	"key_hash" text NOT NULL,
	"prefix" text NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_segments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"included" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"excluded" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_track_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"env_key" text NOT NULL,
	"name" text NOT NULL,
	"unit_key" text NOT NULL,
	"value" double precision,
	"ts" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "flag_usage" (
	"flag_key" text NOT NULL,
	"env_key" text NOT NULL,
	"last_evaluated_at" timestamp with time zone NOT NULL,
	"evaluations" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "flag_usage_flag_key_env_key_pk" PRIMARY KEY("flag_key","env_key")
);
--> statement-breakpoint
CREATE TABLE "fleet_agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"instance_uid" text,
	"name" text NOT NULL,
	"version" text,
	"host" text,
	"os" text,
	"arch" text,
	"env" text,
	"service" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"capabilities" bigint DEFAULT 0 NOT NULL,
	"healthy" boolean,
	"health" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"health_state" text DEFAULT 'unknown' NOT NULL,
	"health_changed_at" timestamp with time zone,
	"effective_config" text,
	"effective_config_hash" text,
	"baseline_effective_hash" text,
	"desired_version_id" uuid,
	"desired_hash" text,
	"desired_at" timestamp with time zone,
	"offered_hash" text,
	"offered_at" timestamp with time zone,
	"remote_status" text,
	"remote_hash" text,
	"remote_error" text,
	"packages" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signals" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_data_at" timestamp with time zone,
	"sequence_num" bigint DEFAULT 0 NOT NULL,
	"pending_command" text,
	"ingest_key_id" uuid,
	"connected" boolean DEFAULT false NOT NULL,
	"disconnected_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fleet_agents_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "fleet_alert_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"selector" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"threshold" integer DEFAULT 0 NOT NULL,
	"action" text DEFAULT 'notify' NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_alert_states" (
	"rule_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"fired_at" timestamp with time zone,
	"alert_id" integer,
	"message" text DEFAULT '' NOT NULL,
	CONSTRAINT "fleet_alert_states_rule_id_agent_id_pk" PRIMARY KEY("rule_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "fleet_config_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"config_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hash" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"valid" boolean DEFAULT true NOT NULL,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" text NOT NULL,
	"selector" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"variables" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"deployed_version" integer,
	"deployed_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fleet_configs_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "fleet_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"agent_id" uuid,
	"rollout_id" uuid,
	"type" text NOT NULL,
	"message" text NOT NULL,
	"actor" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_rollout_targets" (
	"rollout_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"batch" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"hash" text,
	"previous_version_id" uuid,
	"previous_hash" text,
	"had_data" boolean DEFAULT false NOT NULL,
	"health_at_start" text,
	"error" text,
	"started_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "fleet_rollout_targets_rollout_id_agent_id_pk" PRIMARY KEY("rollout_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "fleet_rollouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"config_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"from_version" integer,
	"selector" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"strategy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"current_batch" integer DEFAULT 0 NOT NULL,
	"batch_count" integer DEFAULT 0 NOT NULL,
	"batch_started_at" timestamp with time zone,
	"paused_reason" text,
	"accepted_failures" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_signal_buckets" (
	"key" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"spans" bigint DEFAULT 0 NOT NULL,
	"logs" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "fleet_signal_buckets_key_bucket_pk" PRIMARY KEY("key","bucket")
);
--> statement-breakpoint
CREATE TABLE "fleet_targets" (
	"key" text PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "genmetric_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"source" text NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"measure" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"group_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unit" text,
	"description" text,
	"owner" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"cardinality_limit" integer DEFAULT 2000 NOT NULL,
	"live_from" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"over_limit_at" timestamp with time zone,
	"backfill_state" text DEFAULT 'none' NOT NULL,
	"backfill_from" timestamp with time zone,
	"backfill_to" timestamp with time zone,
	"backfill_cursor" jsonb,
	"backfill_rows" bigint DEFAULT 0 NOT NULL,
	"backfill_error" text,
	"backfill_finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "genmetric_rum_claims" (
	"app_id" uuid NOT NULL,
	"key" text NOT NULL,
	"what" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "genmetric_rum_claims_app_id_key_what_pk" PRIMARY KEY("app_id","key","what")
);
--> statement-breakpoint
CREATE TABLE "genmetric_series" (
	"definition_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"group_hash" text NOT NULL,
	"seq" bigserial NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "genmetric_series_definition_id_version_hour_group_hash_pk" PRIMARY KEY("definition_id","version","hour","group_hash")
);
--> statement-breakpoint
CREATE TABLE "genmetric_usage" (
	"definition_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"events" bigint DEFAULT 0 NOT NULL,
	"samples" bigint DEFAULT 0 NOT NULL,
	"series" integer DEFAULT 0 NOT NULL,
	"folded" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "genmetric_usage_definition_id_hour_pk" PRIMARY KEY("definition_id","hour")
);
--> statement-breakpoint
CREATE TABLE "gitops_bindings" (
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"resource_id" text NOT NULL,
	"source_id" uuid,
	"origin" text DEFAULT 'api' NOT NULL,
	"path" text,
	"commit" text,
	"spec_hash" text NOT NULL,
	"live_hash" text NOT NULL,
	"last_applied" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"live_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_hashes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"applied_by" uuid,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"drift_status" text DEFAULT 'in_sync' NOT NULL,
	"drift" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"drift_error" text,
	"drift_checked_at" timestamp with time zone,
	"drift_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitops_bindings_kind_name_pk" PRIMARY KEY("kind","name")
);
--> statement-breakpoint
CREATE TABLE "gitops_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid,
	"origin" text DEFAULT 'api' NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"trigger" text,
	"commit" text,
	"commit_message" text,
	"commit_author" text,
	"ref" text,
	"prune" boolean DEFAULT false NOT NULL,
	"prune_kinds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"documents" text,
	"changes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_by" uuid,
	"applied_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gitops_secrets" (
	"name" text PRIMARY KEY NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"data" text NOT NULL,
	"keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gitops_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"auto_apply" boolean DEFAULT false NOT NULL,
	"prune" boolean DEFAULT false NOT NULL,
	"poll_minutes" integer DEFAULT 5 NOT NULL,
	"revert_drift" boolean DEFAULT false NOT NULL,
	"notify_on_drift" boolean DEFAULT false NOT NULL,
	"notify_channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"page_service_id" uuid,
	"run_as_user_id" uuid,
	"last_sync_at" timestamp with time zone,
	"last_commit" text,
	"last_status" text DEFAULT 'never' NOT NULL,
	"last_error" text,
	"next_sync_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitops_sources_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "gpu_devices" (
	"uuid" text PRIMARY KEY NOT NULL,
	"host" text NOT NULL,
	"gpu_index" integer,
	"name" text DEFAULT '' NOT NULL,
	"model" text DEFAULT 'unknown' NOT NULL,
	"pci_bus_id" text,
	"driver_version" text,
	"cuda_version" text,
	"memory_total_bytes" bigint,
	"power_limit_w" double precision,
	"mig_parent" text,
	"mig_profile" text,
	"pod" text,
	"namespace" text,
	"container" text,
	"workload" text,
	"team" text,
	"job" text,
	"cluster" text,
	"node_pool" text,
	"instance_type" text,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sources" text[] DEFAULT '{}'::text[] NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"health" text DEFAULT 'ok' NOT NULL,
	"last_xid" integer,
	"last_xid_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gpu_health_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"gpu_uuid" text NOT NULL,
	"host" text NOT NULL,
	"rule" text NOT NULL,
	"code" integer,
	"severity" text DEFAULT 'warning' NOT NULL,
	"title" text NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"paged" boolean DEFAULT false NOT NULL,
	"alert_id" integer,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gpu_processes" (
	"gpu_uuid" text NOT NULL,
	"pid" integer NOT NULL,
	"host" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"used_memory_bytes" bigint,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gpu_processes_gpu_uuid_pid_pk" PRIMARY KEY("gpu_uuid","pid")
);
--> statement-breakpoint
CREATE TABLE "gpu_serving_models" (
	"key" text PRIMARY KEY NOT NULL,
	"engine" text NOT NULL,
	"model" text NOT NULL,
	"server" text NOT NULL,
	"target_id" uuid,
	"url" text,
	"host" text,
	"namespace" text,
	"pod" text,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_error" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gpu_usage" (
	"uuid" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"host" text NOT NULL,
	"model" text NOT NULL,
	"mig_parent" text,
	"mig_profile" text,
	"pod" text,
	"namespace" text,
	"team" text,
	"job" text,
	"workload" text,
	"node_pool" text,
	"samples" integer DEFAULT 0 NOT NULL,
	"alloc_n" integer DEFAULT 0 NOT NULL,
	"util_sum" double precision DEFAULT 0 NOT NULL,
	"sm_sum" double precision DEFAULT 0 NOT NULL,
	"sm_n" integer DEFAULT 0 NOT NULL,
	"tensor_sum" double precision DEFAULT 0 NOT NULL,
	"tensor_n" integer DEFAULT 0 NOT NULL,
	"mem_used_max" bigint DEFAULT 0 NOT NULL,
	"mem_total" bigint DEFAULT 0 NOT NULL,
	"power_sum" double precision DEFAULT 0 NOT NULL,
	"power_n" integer DEFAULT 0 NOT NULL,
	"temp_max" double precision,
	CONSTRAINT "gpu_usage_uuid_bucket_pk" PRIMARY KEY("uuid","bucket")
);
--> statement-breakpoint
CREATE TABLE "hosts" (
	"name" text PRIMARY KEY NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sources" text[] DEFAULT '{}'::text[] NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_report_at" timestamp with time zone,
	"muted_until" timestamp with time zone,
	"muted_reason" text
);
--> statement-breakpoint
CREATE TABLE "incident_alerts" (
	"incident_id" uuid NOT NULL,
	"alert_id" integer NOT NULL,
	"linked_by" uuid,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_alerts_incident_id_alert_id_pk" PRIMARY KEY("incident_id","alert_id")
);
--> statement-breakpoint
CREATE TABLE "incident_monitors" (
	"incident_id" uuid NOT NULL,
	"monitor_id" uuid NOT NULL,
	"linked_by" uuid,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_monitors_incident_id_monitor_id_pk" PRIMARY KEY("incident_id","monitor_id")
);
--> statement-breakpoint
CREATE TABLE "incident_postmortems" (
	"incident_id" uuid PRIMARY KEY NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"generated_at" timestamp with time zone,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_responders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"policy_id" uuid,
	"user_id" uuid,
	"alert_id" integer,
	"message" text DEFAULT '' NOT NULL,
	"requested_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"follow_up" boolean DEFAULT false NOT NULL,
	"assignee_id" uuid,
	"due_at" timestamp with time zone,
	"done" boolean DEFAULT false NOT NULL,
	"done_at" timestamp with time zone,
	"done_by" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_timeline" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"incident_id" uuid NOT NULL,
	"type" text NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"system" boolean DEFAULT false NOT NULL,
	"starred" boolean DEFAULT false NOT NULL,
	"author_id" uuid,
	"key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingest_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"created_by" uuid,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingest_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "ingest_pipeline_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pipeline_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"actor_id" uuid,
	"actor_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingest_pipelines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"signal" text DEFAULT 'logs' NOT NULL,
	"filter" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"processors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingest_quota_usage" (
	"quota_id" uuid NOT NULL,
	"day" date NOT NULL,
	"key" text DEFAULT '' NOT NULL,
	"events" bigint DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"dropped_events" bigint DEFAULT 0 NOT NULL,
	"dropped_bytes" bigint DEFAULT 0 NOT NULL,
	"warned_at" timestamp with time zone,
	"exceeded_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingest_quota_usage_quota_id_day_key_pk" PRIMARY KEY("quota_id","day","key")
);
--> statement-breakpoint
CREATE TABLE "ingest_quotas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"signal" text DEFAULT 'logs' NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"group_by" text DEFAULT 'none' NOT NULL,
	"unit" text DEFAULT 'events' NOT NULL,
	"daily_limit" bigint NOT NULL,
	"warn_percent" integer DEFAULT 80 NOT NULL,
	"action" text DEFAULT 'drop' NOT NULL,
	"sample_percent" integer DEFAULT 10 NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"service_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "insight_mutes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"kinds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"until" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "insight_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"service" text DEFAULT '*' NOT NULL,
	"env" text,
	"kinds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"min_severity" text DEFAULT 'high' NOT NULL,
	"target" text DEFAULT 'owner' NOT NULL,
	"oncall_service_id" uuid,
	"last_triggered_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "insights" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"service" text,
	"env" text,
	"resource" text,
	"title" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"observed" double precision,
	"expected" double precision,
	"peak" double precision,
	"unit" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"causes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"related" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"story_id" uuid,
	"feedback" text,
	"alert_id" integer,
	"activity" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "k8s_clusters" (
	"name" text PRIMARY KEY NOT NULL,
	"provider" text,
	"distribution" text,
	"version" text,
	"collector_version" text,
	"agent_version" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "k8s_manifests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster" text NOT NULL,
	"kind" text NOT NULL,
	"namespace" text DEFAULT '' NOT NULL,
	"name" text NOT NULL,
	"uid" text,
	"object" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"hash" text NOT NULL,
	"source" text NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "k8s_objects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cluster" text NOT NULL,
	"kind" text NOT NULL,
	"namespace" text DEFAULT '' NOT NULL,
	"name" text NOT NULL,
	"uid" text,
	"resource_version" text,
	"owner_kind" text,
	"owner_name" text,
	"workload_kind" text,
	"workload_name" text,
	"node" text,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"spec_hash" text,
	"source" text NOT NULL,
	"status" text DEFAULT '' NOT NULL,
	"health" text DEFAULT 'neutral' NOT NULL,
	"restarts" integer DEFAULT 0 NOT NULL,
	"restarts_base" integer DEFAULT 0 NOT NULL,
	"restarts_base_at" timestamp with time zone,
	"restarts_mid" integer,
	"restarts_mid_at" timestamp with time zone,
	"cpu_usage" double precision,
	"mem_usage" double precision,
	"mem_limit_pct" double precision,
	"container_usage" jsonb,
	"usage_at" timestamp with time zone,
	"metric_scheme" text,
	"k8s_created_at" timestamp with time zone,
	"unhealthy_since" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "llm_evaluations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"label" text NOT NULL,
	"metric_type" text NOT NULL,
	"score_value" double precision,
	"categorical_value" text,
	"boolean_value" boolean,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"timestamp" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_model_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text DEFAULT '' NOT NULL,
	"pattern" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"input_per_mtok" double precision NOT NULL,
	"output_per_mtok" double precision DEFAULT 0 NOT NULL,
	"cached_input_per_mtok" double precision,
	"cache_write_per_mtok" double precision,
	"is_default" boolean DEFAULT false NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "llm_span_content" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"start_time" timestamp with time zone NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"extra" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"truncated" boolean DEFAULT false NOT NULL,
	CONSTRAINT "llm_span_content_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id")
);
--> statement-breakpoint
CREATE TABLE "llm_spans" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"parent_span_id" text,
	"service" text NOT NULL,
	"ml_app" text NOT NULL,
	"env" text,
	"kind" text NOT NULL,
	"operation" text,
	"name" text NOT NULL,
	"provider" text,
	"request_model" text,
	"response_model" text,
	"model" text,
	"input_tokens" integer,
	"output_tokens" integer,
	"cache_read_tokens" integer,
	"cache_write_tokens" integer,
	"reasoning_tokens" integer,
	"total_tokens" integer,
	"cost_usd" double precision,
	"cost_source" text,
	"price_id" uuid,
	"duration_ms" double precision NOT NULL,
	"ttft_ms" double precision,
	"start_time" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"error_type" text,
	"error_message" text,
	"finish_reason" text,
	"session_id" text,
	"user_id" text,
	"tool_name" text,
	"template_id" text,
	"template_name" text,
	"template_version" text,
	"input_preview" text,
	"output_preview" text,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"checks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"convention" text NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "llm_spans_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id")
);
--> statement-breakpoint
CREATE TABLE "llm_traces" (
	"trace_id" text PRIMARY KEY NOT NULL,
	"root_span_id" text NOT NULL,
	"root_duration_ms" double precision NOT NULL,
	"ml_app" text NOT NULL,
	"service" text NOT NULL,
	"env" text,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"start_time" timestamp with time zone NOT NULL,
	"end_time" timestamp with time zone NOT NULL,
	"duration_ms" double precision NOT NULL,
	"span_count" integer NOT NULL,
	"llm_calls" integer NOT NULL,
	"error_count" integer NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"total_tokens" bigint NOT NULL,
	"cost_usd" double precision NOT NULL,
	"unpriced_calls" integer NOT NULL,
	"models" text[] DEFAULT '{}'::text[] NOT NULL,
	"flags" text[] DEFAULT '{}'::text[] NOT NULL,
	"session_id" text,
	"user_id" text,
	"input_preview" text,
	"input_span_id" text,
	"input_at" timestamp with time zone,
	"output_preview" text,
	"output_span_id" text,
	"output_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "load_test_points" (
	"run_id" uuid NOT NULL,
	"location" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"elapsed" double precision DEFAULT 0 NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "load_test_points_run_id_location_at_pk" PRIMARY KEY("run_id","location","at")
);
--> statement-breakpoint
CREATE TABLE "load_test_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"test_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"result" text,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"mode" text DEFAULT 'test' NOT NULL,
	"started_by" uuid,
	"started_by_name" text,
	"version" text,
	"commit" text,
	"note" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"locations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"location_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"summary" jsonb,
	"snapshot" jsonb,
	"live" jsonb,
	"breakpoint" jsonb,
	"abort_reason" text,
	"error" text,
	"logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"duration_sec" double precision,
	"reqs" bigint,
	"rps" double precision,
	"p95" double precision,
	"fail_rate" double precision,
	"vus_max" integer,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "load_test_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"host" text NOT NULL,
	"method" text DEFAULT 'manual' NOT NULL,
	"token" text NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"last_error" text,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_by_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "load_test_targets_host_unique" UNIQUE("host")
);
--> statement-breakpoint
CREATE TABLE "load_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"kind" text DEFAULT 'flow' NOT NULL,
	"service_id" uuid,
	"apm_service" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"locations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"schedule" jsonb,
	"notify" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"baseline_run_id" uuid,
	"next_run_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_pipelines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"filter" text DEFAULT '' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"processors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "log_rehydrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"destination_id" uuid,
	"archive_name" text DEFAULT '' NOT NULL,
	"from_ts" timestamp with time zone NOT NULL,
	"to_ts" timestamp with time zone NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"only_dropped" boolean DEFAULT false NOT NULL,
	"max_events" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"files_total" integer DEFAULT 0 NOT NULL,
	"files_done" integer DEFAULT 0 NOT NULL,
	"scanned" bigint DEFAULT 0 NOT NULL,
	"loaded" bigint DEFAULT 0 NOT NULL,
	"skipped" bigint DEFAULT 0 NOT NULL,
	"too_old" bigint DEFAULT 0 NOT NULL,
	"bytes_read" bigint DEFAULT 0 NOT NULL,
	"capped" boolean DEFAULT false NOT NULL,
	"error" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"purged_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "log_saved_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"time_range" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'info' NOT NULL,
	"service" text,
	"host" text,
	"source" text,
	"env" text,
	"message" text DEFAULT '' NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"trace_id" text,
	"span_id" text,
	"fingerprint" text,
	"search" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple', "message") || to_tsvector('simple', translate("message", '/?&=:#', '      '))) STORED
);
--> statement-breakpoint
CREATE TABLE "metric_cap_hits" (
	"cap_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"dropped" bigint DEFAULT 0 NOT NULL,
	"aggregated" bigint DEFAULT 0 NOT NULL,
	"blocked_series" integer DEFAULT 0 NOT NULL,
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"examples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_cap_hits_cap_id_hour_pk" PRIMARY KEY("cap_id","hour")
);
--> statement-breakpoint
CREATE TABLE "metric_cardinality_daily" (
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"series" integer DEFAULT 0 NOT NULL,
	"new_series" integer DEFAULT 0 NOT NULL,
	"tag_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_cardinality_daily_day_metric_pk" PRIMARY KEY("day","metric")
);
--> statement-breakpoint
CREATE TABLE "metric_key_usage" (
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"ingest_key" text NOT NULL,
	"points" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "metric_key_usage_day_metric_ingest_key_pk" PRIMARY KEY("day","metric","ingest_key")
);
--> statement-breakpoint
CREATE TABLE "metric_metadata" (
	"name" text PRIMARY KEY NOT NULL,
	"type" text DEFAULT 'gauge' NOT NULL,
	"unit" text,
	"description" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_points" (
	"series_id" bigint NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"count" bigint NOT NULL,
	"sum" double precision NOT NULL,
	"min" double precision NOT NULL,
	"max" double precision NOT NULL,
	"last" double precision NOT NULL,
	"bins" jsonb,
	CONSTRAINT "metric_points_series_id_ts_pk" PRIMARY KEY("series_id","ts")
);
--> statement-breakpoint
CREATE TABLE "metric_query_usage" (
	"day" date NOT NULL,
	"metric" text NOT NULL,
	"queries" bigint DEFAULT 0 NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"aggregations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_queried_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_query_usage_day_metric_pk" PRIMARY KEY("day","metric")
);
--> statement-breakpoint
CREATE TABLE "metric_rollup_queue" (
	"bucket" timestamp with time zone PRIMARY KEY NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_rollups" (
	"series_id" bigint NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"count" bigint NOT NULL,
	"sum" double precision NOT NULL,
	"min" double precision NOT NULL,
	"max" double precision NOT NULL,
	"last" double precision NOT NULL,
	"bins" jsonb,
	CONSTRAINT "metric_rollups_series_id_ts_pk" PRIMARY KEY("series_id","ts")
);
--> statement-breakpoint
CREATE TABLE "metric_series" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"hash" text NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"host" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_series_hash_unique" UNIQUE("hash")
);
--> statement-breakpoint
CREATE TABLE "metric_series_caps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope" text NOT NULL,
	"target" text NOT NULL,
	"max_series" integer NOT NULL,
	"policy" text DEFAULT 'drop' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "metric_tag_configs" (
	"metric" text PRIMARY KEY NOT NULL,
	"mode" text DEFAULT 'allow' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"percentiles" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"series_before" integer,
	"series_after" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_app_starts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"session_id" text,
	"ts" timestamp with time zone NOT NULL,
	"start_type" text DEFAULT 'cold' NOT NULL,
	"duration_ms" double precision NOT NULL,
	"version" text,
	"os" text,
	"os_version" text,
	"device_model" text,
	"country" text
);
--> statement-breakpoint
CREATE TABLE "mobile_apps" (
	"app_id" uuid PRIMARY KEY NOT NULL,
	"platform" text NOT NULL,
	"bundle_id" text,
	"dd_application_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"require_token" boolean DEFAULT false NOT NULL,
	"service_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_crashes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"issue_id" uuid,
	"event_id" text,
	"session_id" text NOT NULL,
	"view_id" text,
	"view_name" text,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"fatal" boolean DEFAULT true NOT NULL,
	"platform" text NOT NULL,
	"source_type" text,
	"error_type" text DEFAULT 'Crash' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"stack" text,
	"symbolicated_stack" text,
	"threads" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"binary_images" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frames" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"symbolication" text DEFAULT 'not_needed' NOT NULL,
	"missing_symbols" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"custom_fingerprint" text,
	"service" text,
	"env" text,
	"version" text,
	"build_version" text,
	"build_id" text,
	"os" text,
	"os_version" text,
	"device_model" text,
	"device_brand" text,
	"device_type" text,
	"arch" text,
	"country" text,
	"user_id" text,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"kind" text NOT NULL,
	"error_type" text DEFAULT 'Crash' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"culprit" text,
	"status" text DEFAULT 'open' NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"first_version" text,
	"last_version" text,
	"resolved_at" timestamp with time zone,
	"resolved_in_version" text,
	"regressed_at" timestamp with time zone,
	"regressed_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_monitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"threshold" double precision NOT NULL,
	"min_sessions" integer DEFAULT 50 NOT NULL,
	"window_minutes" integer DEFAULT 60 NOT NULL,
	"version_scope" text DEFAULT 'each' NOT NULL,
	"severity" text DEFAULT 'high' NOT NULL,
	"action" text DEFAULT 'page' NOT NULL,
	"service_id" uuid,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"last_result" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_evaluated_at" timestamp with time zone,
	"last_triggered_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_releases" (
	"app_id" uuid NOT NULL,
	"version" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"builds" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "mobile_releases_app_id_version_pk" PRIMARY KEY("app_id","version")
);
--> statement-breakpoint
CREATE TABLE "mobile_sessions" (
	"app_id" uuid NOT NULL,
	"id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"env" text,
	"version" text,
	"build_version" text,
	"os" text,
	"os_version" text,
	"device_model" text,
	"device_brand" text,
	"device_type" text,
	"country" text,
	"user_id" text,
	"synthetic" boolean DEFAULT false NOT NULL,
	"crashed" boolean DEFAULT false NOT NULL,
	"crash_count" integer DEFAULT 0 NOT NULL,
	"anr_count" integer DEFAULT 0 NOT NULL,
	"hang_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"view_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mobile_sessions_app_id_id_pk" PRIMARY KEY("app_id","id")
);
--> statement-breakpoint
CREATE TABLE "mobile_symbol_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"platform" text,
	"service" text,
	"version" text,
	"build" text,
	"debug_id" text,
	"arch" text,
	"name" text NOT NULL,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"data" "bytea" NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT 'api' NOT NULL,
	"uploaded_by" uuid,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mobile_views" (
	"app_id" uuid NOT NULL,
	"view_id" text NOT NULL,
	"session_id" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"name" text,
	"version" text,
	"os" text,
	"os_version" text,
	"device_model" text,
	"device_type" text,
	"country" text,
	"document_version" integer DEFAULT 0 NOT NULL,
	"time_spent_ms" double precision,
	"loading_time_ms" double precision,
	"frozen_frames" integer DEFAULT 0 NOT NULL,
	"slow_frames" integer DEFAULT 0 NOT NULL,
	"refresh_rate_avg" double precision,
	"refresh_rate_min" double precision,
	"cpu_ticks_per_sec" double precision,
	"memory_avg" double precision,
	"memory_max" double precision,
	"crash_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mobile_views_app_id_view_id_pk" PRIMARY KEY("app_id","view_id")
);
--> statement-breakpoint
CREATE TABLE "monitor_group_state" (
	"monitor_id" uuid NOT NULL,
	"group_key" text NOT NULL,
	"group" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"reason" text,
	"value" double precision,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"last_evaluated_at" timestamp with time zone,
	"last_data_at" timestamp with time zone,
	"last_notified_at" timestamp with time zone,
	"notified_level" text,
	CONSTRAINT "monitor_group_state_monitor_id_group_key_pk" PRIMARY KEY("monitor_id","group_key")
);
--> statement-breakpoint
CREATE TABLE "network_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 161 NOT NULL,
	"version" text DEFAULT '2c' NOT NULL,
	"community" text DEFAULT '' NOT NULL,
	"profile" text DEFAULT 'auto' NOT NULL,
	"interval_seconds" integer DEFAULT 60 NOT NULL,
	"timeout_ms" integer DEFAULT 2000 NOT NULL,
	"retries" integer DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service_id" uuid,
	"severity" text DEFAULT 'high' NOT NULL,
	"alert_interfaces" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sys_name" text,
	"sys_descr" text,
	"sys_object_id" text,
	"sys_location" text,
	"sys_contact" text,
	"vendor" text,
	"uptime_seconds" double precision,
	"cpu_pct" double precision,
	"mem_pct" double precision,
	"last_poll_at" timestamp with time zone,
	"last_ok_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"poll_ms" integer,
	"last_change_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "network_devices_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "network_discoveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cidr" text NOT NULL,
	"port" integer DEFAULT 161 NOT NULL,
	"community" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"scanned" integer DEFAULT 0 NOT NULL,
	"found" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"started_by" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "network_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cidr" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'custom' NOT NULL,
	"service" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text DEFAULT 'ui' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "network_endpoints_cidr_unique" UNIQUE("cidr")
);
--> statement-breakpoint
CREATE TABLE "network_exporters" (
	"ip" text PRIMARY KEY NOT NULL,
	"name" text,
	"formats" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"sampling_rate" integer,
	"datagrams" bigint DEFAULT 0 NOT NULL,
	"flows" bigint DEFAULT 0 NOT NULL,
	"interfaces" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_flow_interfaces" (
	"ts" timestamp with time zone NOT NULL,
	"exporter" text NOT NULL,
	"if_index" integer NOT NULL,
	"direction" text NOT NULL,
	"bytes" double precision NOT NULL,
	"packets" double precision NOT NULL,
	"flows" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_flow_interfaces_hourly" (
	"ts" timestamp with time zone NOT NULL,
	"exporter" text NOT NULL,
	"if_index" integer NOT NULL,
	"direction" text NOT NULL,
	"bytes" double precision NOT NULL,
	"packets" double precision NOT NULL,
	"flows" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_flows" (
	"ts" timestamp with time zone NOT NULL,
	"exporter" text NOT NULL,
	"src_ip" text NOT NULL,
	"dst_ip" text NOT NULL,
	"protocol" integer NOT NULL,
	"port" integer NOT NULL,
	"src_name" text,
	"src_kind" text,
	"src_service" text,
	"dst_name" text,
	"dst_kind" text,
	"dst_service" text,
	"bytes" double precision NOT NULL,
	"packets" double precision NOT NULL,
	"flows" double precision NOT NULL,
	"tcp_flags" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_flows_hourly" (
	"ts" timestamp with time zone NOT NULL,
	"exporter" text NOT NULL,
	"src_ip" text NOT NULL,
	"dst_ip" text NOT NULL,
	"protocol" integer NOT NULL,
	"port" integer NOT NULL,
	"src_name" text,
	"src_kind" text,
	"src_service" text,
	"dst_name" text,
	"dst_kind" text,
	"dst_service" text,
	"bytes" double precision NOT NULL,
	"packets" double precision NOT NULL,
	"flows" double precision NOT NULL,
	"tcp_flags" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_interfaces" (
	"device_id" uuid NOT NULL,
	"if_index" integer NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"alias" text DEFAULT '' NOT NULL,
	"descr" text DEFAULT '' NOT NULL,
	"type" integer,
	"mac" text,
	"speed_bps" double precision,
	"mtu" integer,
	"admin_status" text DEFAULT 'unknown' NOT NULL,
	"oper_status" text DEFAULT 'unknown' NOT NULL,
	"alerting" boolean DEFAULT true NOT NULL,
	"in_bps" double precision,
	"out_bps" double precision,
	"in_pps" double precision,
	"out_pps" double precision,
	"in_errors" double precision,
	"out_errors" double precision,
	"in_discards" double precision,
	"out_discards" double precision,
	"counters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_change_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "network_interfaces_device_id_if_index_pk" PRIMARY KEY("device_id","if_index")
);
--> statement-breakpoint
CREATE TABLE "network_path_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"test_id" uuid NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"reached" boolean NOT NULL,
	"latency_ms" double precision,
	"loss_pct" double precision,
	"hop_count" integer DEFAULT 0 NOT NULL,
	"hops" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"path_hash" text,
	"changed" boolean DEFAULT false NOT NULL,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "network_path_tests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"target" text NOT NULL,
	"max_hops" integer DEFAULT 20 NOT NULL,
	"interval_seconds" integer DEFAULT 300 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service_id" uuid,
	"severity" text DEFAULT 'high' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_latency_ms" double precision,
	"last_loss_pct" double precision,
	"last_hop_count" integer,
	"last_hops" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"path_hash" text,
	"last_change_at" timestamp with time zone,
	"last_error" text,
	"failures" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "network_traps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_ip" text NOT NULL,
	"device_id" uuid,
	"source_name" text,
	"version" text NOT NULL,
	"trap_oid" text NOT NULL,
	"trap_name" text NOT NULL,
	"severity" text DEFAULT 'info' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"uptime_seconds" double precision,
	"varbinds" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notebook_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notebook_id" uuid NOT NULL,
	"cell_id" text,
	"parent_id" uuid,
	"body" text NOT NULL,
	"mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notebook_favorites" (
	"notebook_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notebook_favorites_notebook_id_user_id_pk" PRIMARY KEY("notebook_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notebook_reports" (
	"notebook_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"weekday" integer DEFAULT 1 NOT NULL,
	"hour" integer DEFAULT 9 NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"recipients" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"next_run_at" timestamp with time zone,
	"last_sent_at" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notebook_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"notebook_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"views" integer DEFAULT 0 NOT NULL,
	"last_viewed_at" timestamp with time zone,
	"frozen" jsonb
);
--> statement-breakpoint
CREATE TABLE "notebook_versions" (
	"notebook_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"author_id" uuid,
	"summary" text DEFAULT '' NOT NULL,
	"content" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notebook_versions_notebook_id_version_pk" PRIMARY KEY("notebook_id","version")
);
--> statement-breakpoint
CREATE TABLE "notebook_views" (
	"notebook_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"viewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notebook_views_notebook_id_user_id_pk" PRIMARY KEY("notebook_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notebooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"time" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"variables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cells" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_template" boolean DEFAULT false NOT NULL,
	"owner_id" uuid,
	"updated_by" uuid,
	"service_id" uuid,
	"alert_id" integer,
	"incident_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notify_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"channel_id" uuid NOT NULL,
	"source" text NOT NULL,
	"kind" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"ok" boolean NOT NULL,
	"error" text,
	"latency_ms" integer,
	"notification_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_coverage_gaps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"notified_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_handoffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"boundary_at" timestamp with time zone NOT NULL,
	"shift_start" timestamp with time zone NOT NULL,
	"outgoing_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"incoming_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"notes_by" uuid,
	"report" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"delivered_at" timestamp with time zone,
	"delivered_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"read_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_holidays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"calendar" text NOT NULL,
	"date" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_slack_sync" (
	"schedule_id" uuid PRIMARY KEY NOT NULL,
	"user_group_id" text NOT NULL,
	"slack_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"synced_at" timestamp with time zone,
	"error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_swaps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"schedule_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"requester_id" uuid NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"counter_start_at" timestamp with time zone,
	"counter_end_at" timestamp with time zone,
	"target_user_id" uuid,
	"candidate_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"declined_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"accepted_by" uuid,
	"override_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"responded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oncall_time_off" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pack_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"pack_id" text NOT NULL,
	"version" text NOT NULL,
	"scheme" text NOT NULL,
	"options" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"auto_installed" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pack_installations_pack_id_unique" UNIQUE("pack_id")
);
--> statement-breakpoint
CREATE TABLE "pack_state" (
	"pack_id" text PRIMARY KEY NOT NULL,
	"detection" jsonb,
	"last_seen_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"auto_install" boolean DEFAULT false NOT NULL,
	"no_data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"alert_id" integer,
	"alert_seen_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_alert_state" (
	"alert_id" integer PRIMARY KEY NOT NULL,
	"parent_alert_id" integer,
	"group_key" text,
	"urgency" text DEFAULT 'high' NOT NULL,
	"suppressed" boolean DEFAULT false NOT NULL,
	"delayed_until" timestamp with time zone,
	"quiet_until" timestamp with time zone,
	"quiet_notified_at" timestamp with time zone,
	"gated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_canaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"contact_method_id" uuid,
	"channel_id" uuid,
	"interval_minutes" integer DEFAULT 60 NOT NULL,
	"timeout_seconds" integer DEFAULT 300 NOT NULL,
	"confirm" text DEFAULT 'delivery' NOT NULL,
	"failure_threshold" integer DEFAULT 2 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_status" text,
	"last_latency_ms" integer,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_canary_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"canary_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"delivery_ms" integer,
	"confirm_ms" integer,
	"error" text,
	"notification_id" uuid
);
--> statement-breakpoint
CREATE TABLE "paging_hotlines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"service_id" uuid NOT NULL,
	"greeting" text DEFAULT '' NOT NULL,
	"connect" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"last_call_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paging_hotlines_phone_unique" UNIQUE("phone")
);
--> statement-breakpoint
CREATE TABLE "paging_identities" (
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "paging_identities_user_id_provider_pk" PRIMARY KEY("user_id","provider")
);
--> statement-breakpoint
CREATE TABLE "paging_receipts" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"notification_id" uuid,
	"alert_id" integer,
	"canary_run_id" uuid,
	"contact_method_id" uuid,
	"channel_id" uuid,
	"user_id" uuid,
	"provider" text NOT NULL,
	"provider_message_id" text,
	"status" text DEFAULT 'sent' NOT NULL,
	"detail" text DEFAULT '' NOT NULL,
	"fallback_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_reply_tokens" (
	"token" text PRIMARY KEY NOT NULL,
	"alert_id" integer,
	"canary_run_id" uuid,
	"user_id" uuid,
	"contact_method_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service_id" uuid,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"match_mode" text DEFAULT 'all' NOT NULL,
	"conditions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"continue_after" boolean DEFAULT false NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	"last_matched_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_service_settings" (
	"service_id" uuid PRIMARY KEY NOT NULL,
	"grouping_mode" text DEFAULT 'off' NOT NULL,
	"grouping_window_minutes" integer DEFAULT 10 NOT NULL,
	"grouping_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"urgency" text DEFAULT 'high' NOT NULL,
	"support_hours" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_sms_codes" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"contact_method_id" uuid NOT NULL,
	"code" integer NOT NULL,
	"alert_id" integer,
	"canary_run_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_sources" (
	"integration_key_id" uuid PRIMARY KEY NOT NULL,
	"preset" text DEFAULT 'custom' NOT NULL,
	"mapping" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received" integer DEFAULT 0 NOT NULL,
	"last_received_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "paging_verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"contact_method_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pipeline_archive_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"destination_id" uuid NOT NULL,
	"path" text NOT NULL,
	"min_ts" timestamp with time zone NOT NULL,
	"max_ts" timestamp with time zone NOT NULL,
	"events" integer NOT NULL,
	"bytes" bigint NOT NULL,
	"raw_bytes" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pipeline_destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"type" text NOT NULL,
	"signal" text DEFAULT 'logs' NOT NULL,
	"query" text DEFAULT '' NOT NULL,
	"include_dropped" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sent_events" bigint DEFAULT 0 NOT NULL,
	"sent_bytes" bigint DEFAULT 0 NOT NULL,
	"failed_batches" bigint DEFAULT 0 NOT NULL,
	"dead_letter_events" bigint DEFAULT 0 NOT NULL,
	"dropped_events" bigint DEFAULT 0 NOT NULL,
	"last_success_at" timestamp with time zone,
	"last_error_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_drains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"platform" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"secrets" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_error" text,
	"last_received_at" timestamp with time zone,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_drains_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "plugin_kv" (
	"plugin_id" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plugin_kv_plugin_id_key_pk" PRIMARY KEY("plugin_id","key")
);
--> statement-breakpoint
CREATE TABLE "plugin_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"plugin_id" text NOT NULL,
	"level" text NOT NULL,
	"message" text NOT NULL,
	"attrs" jsonb,
	"instance" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugin_usage" (
	"plugin_id" text NOT NULL,
	"contribution" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"total_ms" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "plugin_usage_plugin_id_contribution_hour_pk" PRIMARY KEY("plugin_id","contribution","hour")
);
--> statement-breakpoint
CREATE TABLE "plugin_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plugin_id" text NOT NULL,
	"version" text NOT NULL,
	"sha256" text NOT NULL,
	"size" integer NOT NULL,
	"package" "bytea" NOT NULL,
	"manifest" jsonb NOT NULL,
	"signature" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"installed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plugins" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"version" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"manifest" jsonb NOT NULL,
	"permissions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets" text,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"signature" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"teams" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"auto_update" text DEFAULT 'off' NOT NULL,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"installed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"cloud_account_id" uuid,
	"provider" text NOT NULL,
	"name" text NOT NULL,
	"external_id" text,
	"fixture" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"service_id" uuid,
	"owner" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_scan_at" timestamp with time zone,
	"next_scan_at" timestamp with time zone,
	"last_error" text,
	"last_duration_ms" integer,
	"resource_count" integer DEFAULT 0 NOT NULL,
	"open_findings" integer DEFAULT 0 NOT NULL,
	"score" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posture_accounts_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "posture_custom_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"provider" text NOT NULL,
	"resource_type" text NOT NULL,
	"severity" text NOT NULL,
	"scope" jsonb,
	"condition" jsonb NOT NULL,
	"remediation" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frameworks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posture_custom_rules_rule_id_unique" UNIQUE("rule_id")
);
--> statement-breakpoint
CREATE TABLE "posture_finding_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"finding_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"user_id" uuid,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" text NOT NULL,
	"resource_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"resource_type" text NOT NULL,
	"region" text,
	"status" text NOT NULL,
	"severity" text NOT NULL,
	"rule_severity" text NOT NULL,
	"risk_score" integer DEFAULT 0 NOT NULL,
	"risk_factors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"message" text,
	"owner" text,
	"service" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failing_since" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"muted_at" timestamp with time zone,
	"muted_until" timestamp with time zone,
	"mute_reason" text,
	"muted_by" uuid,
	"alerted_at" timestamp with time zone,
	"alert_kind" text,
	"alert_service_id" uuid
);
--> statement-breakpoint
CREATE TABLE "posture_iac_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"formats" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fail_on" text DEFAULT 'high' NOT NULL,
	"passed" boolean NOT NULL,
	"resource_count" integer DEFAULT 0 NOT NULL,
	"finding_count" integer DEFAULT 0 NOT NULL,
	"passed_checks" integer DEFAULT 0 NOT NULL,
	"counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_resources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"type" text NOT NULL,
	"resource_id" text NOT NULL,
	"name" text NOT NULL,
	"region" text,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"relationships" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hash" text NOT NULL,
	"owner" text,
	"service" text,
	"internet_exposed" boolean DEFAULT false NOT NULL,
	"risk_score" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "posture_rule_settings" (
	"rule_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"severity" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_scans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"resources" integer DEFAULT 0 NOT NULL,
	"evaluations" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"new_findings" integer DEFAULT 0 NOT NULL,
	"resolved_findings" integer DEFAULT 0 NOT NULL,
	"changes" integer DEFAULT 0 NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_settings" (
	"id" text PRIMARY KEY DEFAULT 'default' NOT NULL,
	"scan_interval_minutes" integer DEFAULT 360 NOT NULL,
	"notify_min_severity" text DEFAULT 'high' NOT NULL,
	"page_min_severity" text DEFAULT 'critical' NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"default_service_id" uuid,
	"digest_enabled" boolean DEFAULT true NOT NULL,
	"digest_hour" integer DEFAULT 8 NOT NULL,
	"last_digest_at" timestamp with time zone,
	"snapshot_retention_days" integer DEFAULT 90 NOT NULL,
	"config_change_events" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_snapshots" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"resource_id" uuid NOT NULL,
	"scan_id" uuid,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"diff" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posture_trend" (
	"day" date PRIMARY KEY NOT NULL,
	"score" double precision,
	"critical" integer DEFAULT 0 NOT NULL,
	"high" integer DEFAULT 0 NOT NULL,
	"medium" integer DEFAULT 0 NOT NULL,
	"low" integer DEFAULT 0 NOT NULL,
	"info" integer DEFAULT 0 NOT NULL,
	"frameworks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profile_frames" (
	"id" serial PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"name" text NOT NULL,
	"file" text DEFAULT '' NOT NULL,
	"line" integer DEFAULT 0 NOT NULL,
	"seen_day" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profile_rollups" (
	"service" text NOT NULL,
	"type" text NOT NULL,
	"bucket" timestamp with time zone NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"host" text DEFAULT '' NOT NULL,
	"unit" text NOT NULL,
	"profiles" integer NOT NULL,
	"total" double precision NOT NULL,
	"duration_ms" double precision NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "profile_rollups_service_type_bucket_env_version_host_pk" PRIMARY KEY("service","type","bucket","env","version","host")
);
--> statement-breakpoint
CREATE TABLE "profile_span_samples" (
	"profile_id" bigint NOT NULL,
	"service" text NOT NULL,
	"type" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"span_id" text DEFAULT '' NOT NULL,
	"root_span_id" text DEFAULT '' NOT NULL,
	"endpoint" text DEFAULT '' NOT NULL,
	"total" double precision NOT NULL,
	"data" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profile_stacks" (
	"id" serial PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"frames" integer[] NOT NULL,
	"seen_day" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"upload_id" uuid NOT NULL,
	"service" text NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"version" text DEFAULT '' NOT NULL,
	"host" text DEFAULT '' NOT NULL,
	"runtime" text DEFAULT '' NOT NULL,
	"type" text NOT NULL,
	"unit" text NOT NULL,
	"period" double precision DEFAULT 0 NOT NULL,
	"start" timestamp with time zone NOT NULL,
	"duration_ms" double precision NOT NULL,
	"total" double precision NOT NULL,
	"stacks" integer NOT NULL,
	"samples" integer NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"data" "bytea" NOT NULL,
	"rolled_up" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "replay_interactions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"view_id" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"route" text,
	"target" text,
	"x" integer,
	"y" integer,
	"vw" integer,
	"vh" integer,
	"depth" integer,
	"doc_height" integer,
	"device" text
);
--> statement-breakpoint
CREATE TABLE "replay_segments" (
	"app_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"page" text NOT NULL,
	"seq" integer NOT NULL,
	"view_id" text NOT NULL,
	"url" text,
	"route" text,
	"start_at" timestamp with time zone NOT NULL,
	"end_at" timestamp with time zone NOT NULL,
	"records" integer NOT NULL,
	"has_full" boolean DEFAULT false NOT NULL,
	"raw_bytes" integer NOT NULL,
	"bytes" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replay_segments_app_id_session_id_page_seq_pk" PRIMARY KEY("app_id","session_id","page","seq")
);
--> statement-breakpoint
CREATE TABLE "replay_sessions" (
	"app_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"segment_count" integer DEFAULT 0 NOT NULL,
	"record_count" integer DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"views" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"click_count" integer DEFAULT 0 NOT NULL,
	"dead_click_count" integer DEFAULT 0 NOT NULL,
	"rage_click_count" integer DEFAULT 0 NOT NULL,
	"input_count" integer DEFAULT 0 NOT NULL,
	"console_error_count" integer DEFAULT 0 NOT NULL,
	"first_url" text,
	"width" integer,
	"height" integer,
	"privacy" text DEFAULT 'mask-user-input' NOT NULL,
	"sdk_version" text,
	"has_full" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "replay_sessions_app_id_session_id_pk" PRIMARY KEY("app_id","session_id")
);
--> statement-breakpoint
CREATE TABLE "replay_settings" (
	"app_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"sample_rate" double precision DEFAULT 100 NOT NULL,
	"min_privacy" text DEFAULT 'mask-user-input' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rightsizing_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"recommendation_id" uuid,
	"cluster" text NOT NULL,
	"namespace" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"service" text,
	"method" text NOT NULL,
	"status" text DEFAULT 'applied' NOT NULL,
	"containers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"replicas" jsonb,
	"monthly_savings" double precision DEFAULT 0 NOT NULL,
	"note" text,
	"verify_status" text DEFAULT 'watching' NOT NULL,
	"verify_until" timestamp with time zone,
	"verification" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"alert_id" integer,
	"revert_of" uuid,
	"reverted_by" uuid,
	"pull_request" jsonb,
	"artifact" text,
	"applied_by" uuid,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rightsizing_nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid,
	"cluster" text NOT NULL,
	"pool" text NOT NULL,
	"name" text NOT NULL,
	"state" text NOT NULL,
	"savings" double precision DEFAULT 0 NOT NULL,
	"body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rightsizing_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"priority" integer DEFAULT 100 NOT NULL,
	"match" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"exclude" boolean DEFAULT false NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"auto_apply" text DEFAULT 'off' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rightsizing_recommendations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"run_id" uuid,
	"cluster" text NOT NULL,
	"namespace" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"labels" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"service" text,
	"pool" text,
	"action" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"mode" text NOT NULL,
	"policy_id" uuid,
	"policy_name" text,
	"risk" text DEFAULT 'low' NOT NULL,
	"confidence" double precision DEFAULT 0 NOT NULL,
	"savings" double precision DEFAULT 0 NOT NULL,
	"efficiency" double precision,
	"data_days" double precision DEFAULT 0 NOT NULL,
	"window_days" integer NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"profile" jsonb,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"applied_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"dismissed_by" uuid,
	"dismiss_reason" text
);
--> statement-breakpoint
CREATE TABLE "rightsizing_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"window_days" integer NOT NULL,
	"workloads" integer DEFAULT 0 NOT NULL,
	"recommendations" integer DEFAULT 0 NOT NULL,
	"nodes" integer DEFAULT 0 NOT NULL,
	"savings" double precision DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rightsizing_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"github_token" text,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rightsizing_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"cluster" text,
	"objects" integer DEFAULT 0 NOT NULL,
	"files" integer DEFAULT 0 NOT NULL,
	"content" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"bot_id" uuid NOT NULL,
	"step_id" text NOT NULL,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"data" jsonb,
	"screenshot" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"on_timeout" text DEFAULT 'fail' NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	"comment" text,
	"history" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_bot_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"published_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_bots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"owner_team" text DEFAULT '' NOT NULL,
	"service_id" uuid,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"draft" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"published_version" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"run_counter" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rpa_bots_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "rpa_dataset_rows" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"dataset_id" uuid NOT NULL,
	"key" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_datasets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"columns" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"unique_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rpa_datasets_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "rpa_files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid,
	"run_id" uuid,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"mime" text DEFAULT 'application/octet-stream' NOT NULL,
	"size" integer NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_queue_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue_id" uuid NOT NULL,
	"reference" text DEFAULT '' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"priority" integer DEFAULT 5 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"output" jsonb,
	"run_id" uuid,
	"deadline" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rpa_queues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"bot_id" uuid,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"sla_minutes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rpa_queues_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "rpa_run_logs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"level" text DEFAULT 'info' NOT NULL,
	"message" text NOT NULL,
	"seq" integer
);
--> statement-breakpoint
CREATE TABLE "rpa_run_steps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"segment" integer DEFAULT 0 NOT NULL,
	"seq" integer NOT NULL,
	"step_id" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"type" text NOT NULL,
	"depth" integer DEFAULT 0 NOT NULL,
	"iteration" integer,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"screenshot" text,
	"strategy" integer,
	"strategy_by" text
);
--> statement-breakpoint
CREATE TABLE "rpa_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"version" integer,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"trigger_detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"inputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"outputs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"message" text,
	"error" text,
	"error_step_id" text,
	"priority" integer DEFAULT 5 NOT NULL,
	"location_id" text,
	"task_id" text,
	"attempt" integer DEFAULT 1 NOT NULL,
	"retry_of" uuid,
	"rerun_of" uuid,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"not_before" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"trace_id" text,
	"root_span_id" text,
	"definition" jsonb,
	"resume_sealed" text,
	"debug" jsonb,
	"segment" integer DEFAULT 0 NOT NULL,
	"steps_done" integer DEFAULT 0 NOT NULL,
	"item_id" uuid,
	"sla_breached" boolean DEFAULT false NOT NULL,
	"cancel_request" text,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "rpa_triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bot_id" uuid NOT NULL,
	"type" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"token_hash" text,
	"token_prefix" text,
	"next_run_at" timestamp with time zone,
	"last_fired_at" timestamp with time zone,
	"last_error" text,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rpa_vault" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"sealed" text NOT NULL,
	"field_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"access" text DEFAULT 'all' NOT NULL,
	"bot_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rpa_vault_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "rum_apps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"service" text NOT NULL,
	"env" text DEFAULT 'prod' NOT NULL,
	"client_token" text NOT NULL,
	"allowed_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trace_origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"session_sample_rate" double precision DEFAULT 100 NOT NULL,
	"view_routes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rum_apps_client_token_unique" UNIQUE("client_token")
);
--> statement-breakpoint
CREATE TABLE "rum_error_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"type" text DEFAULT 'Error' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'source' NOT NULL,
	"culprit" text,
	"status" text DEFAULT 'open' NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"first_version" text,
	"last_version" text,
	"sample" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rum_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"view_id" text,
	"type" text NOT NULL,
	"kind" text,
	"ts" timestamp with time zone NOT NULL,
	"name" text,
	"url" text,
	"host" text,
	"path" text,
	"route" text,
	"duration_ms" double precision,
	"status" integer,
	"size_bytes" bigint,
	"fingerprint" text,
	"trace_id" text,
	"frustration" text,
	"env" text,
	"version" text,
	"browser" text,
	"os" text,
	"device" text,
	"country" text,
	"synthetic" boolean DEFAULT false NOT NULL,
	"loading_time_ms" double precision,
	"lcp_ms" double precision,
	"fcp_ms" double precision,
	"inp_ms" double precision,
	"ttfb_ms" double precision,
	"cls" double precision,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rum_sessions" (
	"id" text NOT NULL,
	"app_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"service" text,
	"env" text,
	"version" text,
	"user_id" text,
	"user_name" text,
	"user_email" text,
	"browser" text,
	"browser_version" text,
	"os" text,
	"os_version" text,
	"device" text,
	"country" text,
	"synthetic" boolean DEFAULT false NOT NULL,
	"view_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"action_count" integer DEFAULT 0 NOT NULL,
	"frustration_count" integer DEFAULT 0 NOT NULL,
	"resource_count" integer DEFAULT 0 NOT NULL,
	"long_task_count" integer DEFAULT 0 NOT NULL,
	"first_url" text,
	"last_url" text,
	"context" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "rum_sessions_id_app_id_pk" PRIMARY KEY("id","app_id")
);
--> statement-breakpoint
CREATE TABLE "sampling_rates" (
	"service" text NOT NULL,
	"env" text NOT NULL,
	"rate" double precision NOT NULL,
	"target_tps" double precision NOT NULL,
	"observed_tps" double precision NOT NULL,
	"rule_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sampling_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"service" text NOT NULL,
	"env" text DEFAULT '*' NOT NULL,
	"operation" text,
	"mode" text DEFAULT 'fixed' NOT NULL,
	"sample_rate" double precision,
	"target_tps" double precision,
	"priority" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sampling_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"default_target_tps" double precision,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sampling_stats" (
	"ts" timestamp with time zone NOT NULL,
	"service" text NOT NULL,
	"env" text NOT NULL,
	"mechanism" text NOT NULL,
	"spans" double precision DEFAULT 0 NOT NULL,
	"kept_spans" double precision DEFAULT 0 NOT NULL,
	"est_spans" double precision DEFAULT 0 NOT NULL,
	"traces" double precision DEFAULT 0 NOT NULL,
	"kept_traces" double precision DEFAULT 0 NOT NULL,
	"est_traces" double precision DEFAULT 0 NOT NULL,
	"bytes" double precision DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "scim_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_by" uuid,
	"last_used_at" timestamp with time zone,
	"request_count" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "scrape_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"interval_seconds" integer DEFAULT 30 NOT NULL,
	"timeout_ms" integer DEFAULT 10000 NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"headers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metric_prefix" text,
	"next_scrape_at" timestamp with time zone,
	"last_scrape_at" timestamp with time zone,
	"last_status" text,
	"last_error" text,
	"last_duration_ms" integer,
	"last_sample_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sds_findings" (
	"hour" timestamp with time zone NOT NULL,
	"rule_id" uuid NOT NULL,
	"signal" text NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"field" text DEFAULT '' NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"events" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "sds_findings_hour_rule_id_signal_service_field_pk" PRIMARY KEY("hour","rule_id","signal","service","field")
);
--> statement-breakpoint
CREATE TABLE "sds_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"library_id" text,
	"pattern" text DEFAULT '' NOT NULL,
	"keywords" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"proximity" integer DEFAULT 40 NOT NULL,
	"signals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"scope" text DEFAULT '' NOT NULL,
	"targets" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"action" text DEFAULT 'redact' NOT NULL,
	"replacement" text DEFAULT '[REDACTED]' NOT NULL,
	"mask_keep" integer DEFAULT 4 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_favorites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"entity_id" text,
	"title" text NOT NULL,
	"subtitle" text DEFAULT '' NOT NULL,
	"url" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_queries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"q" text NOT NULL,
	"scope" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'palette' NOT NULL,
	"results" integer DEFAULT 0 NOT NULL,
	"took_ms" double precision DEFAULT 0 NOT NULL,
	"clicked_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_recents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"entity_id" text,
	"title" text NOT NULL,
	"subtitle" text DEFAULT '' NOT NULL,
	"url" text NOT NULL,
	"count" integer DEFAULT 1 NOT NULL,
	"visited_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_saved_views" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"page" text NOT NULL,
	"url" text NOT NULL,
	"filters" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"owner_id" uuid NOT NULL,
	"visibility" text DEFAULT 'private' NOT NULL,
	"teams" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_user_prefs" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"teams" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"onboarding_dismissed_at" timestamp with time zone,
	"onboarding_skipped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_definitions" (
	"service" text PRIMARY KEY NOT NULL,
	"display_name" text,
	"description" text DEFAULT '' NOT NULL,
	"team" text,
	"tier" text,
	"lifecycle" text,
	"oncall_service_id" uuid,
	"runbook_url" text,
	"repo_url" text,
	"docs_url" text,
	"chat_channel" text,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"contacts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"method" text NOT NULL,
	"provider_id" uuid,
	"mfa" boolean DEFAULT false NOT NULL,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siem_intel_indicators" (
	"list_id" uuid NOT NULL,
	"value" text NOT NULL,
	"kind" text NOT NULL,
	"threat" text DEFAULT '' NOT NULL,
	"confidence" integer,
	"description" text DEFAULT '' NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "siem_intel_indicators_list_id_value_pk" PRIMARY KEY("list_id","value")
);
--> statement-breakpoint
CREATE TABLE "siem_intel_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"severity" text DEFAULT 'high' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siem_rule_state" (
	"rule_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "siem_rule_state_rule_id_key_pk" PRIMARY KEY("rule_id","key")
);
--> statement-breakpoint
CREATE TABLE "siem_rule_versions" (
	"rule_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "siem_rule_versions_rule_id_version_pk" PRIMARY KEY("rule_id","version")
);
--> statement-breakpoint
CREATE TABLE "siem_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"severity" text DEFAULT 'medium' NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suppression" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"keep_alive_minutes" integer DEFAULT 60 NOT NULL,
	"max_duration_minutes" integer DEFAULT 1440 NOT NULL,
	"tactic" text,
	"technique" text,
	"description" text DEFAULT '' NOT NULL,
	"triage" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pack" text,
	"notify" text DEFAULT 'auto' NOT NULL,
	"builtin" boolean DEFAULT false NOT NULL,
	"modified" boolean DEFAULT false NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"cursor_at" timestamp with time zone,
	"active_since" timestamp with time zone DEFAULT now() NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_error" text,
	"last_duration_ms" integer,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siem_signal_entities" (
	"signal_id" uuid NOT NULL,
	"type" text NOT NULL,
	"value" text NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	CONSTRAINT "siem_signal_entities_signal_id_type_value_pk" PRIMARY KEY("signal_id","type","value")
);
--> statement-breakpoint
CREATE TABLE "siem_signal_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"signal_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"user_id" uuid,
	"text" text DEFAULT '' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siem_signals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rule_id" uuid,
	"rule_name" text NOT NULL,
	"rule_type" text NOT NULL,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"archive_reason" text,
	"assignee_id" uuid,
	"group_key" text DEFAULT '' NOT NULL,
	"group_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"suppress_key" text DEFAULT '' NOT NULL,
	"entities" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tactic" text,
	"technique" text,
	"count" integer DEFAULT 1 NOT NULL,
	"match_count" integer DEFAULT 0 NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source" text,
	"alert_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siem_suppressions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"rule_id" uuid,
	"query" text NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slo_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slo_id" uuid NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"category" text DEFAULT 'scheduled_maintenance' NOT NULL,
	"kind" text DEFAULT 'once' NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"cron" text,
	"duration_minutes" integer,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"maintenance_window_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slo_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"slo_id" uuid NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slo_freezes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slo_id" uuid,
	"service_id" uuid,
	"services" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"policy_id" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ends_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"ended_by" text,
	"created_by" uuid
);
--> statement-breakpoint
CREATE TABLE "slo_policy_state" (
	"slo_id" uuid NOT NULL,
	"policy_id" text NOT NULL,
	"grp" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'ok' NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	"alert_id" integer,
	"incident_id" uuid,
	"last_value" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slo_policy_state_slo_id_policy_id_grp_pk" PRIMARY KEY("slo_id","policy_id","grp")
);
--> statement-breakpoint
CREATE TABLE "slo_report_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"report_id" uuid NOT NULL,
	"period_from" timestamp with time zone NOT NULL,
	"period_to" timestamp with time zone NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slo_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"schedule" text DEFAULT 'monthly' NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slo_sli_points" (
	"slo_id" uuid NOT NULL,
	"grp" text DEFAULT '' NOT NULL,
	"res" integer NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"good" double precision DEFAULT 0 NOT NULL,
	"total" double precision DEFAULT 0 NOT NULL,
	CONSTRAINT "slo_sli_points_slo_id_grp_res_ts_pk" PRIMARY KEY("slo_id","grp","res","ts")
);
--> statement-breakpoint
CREATE TABLE "slo_status" (
	"slo_id" uuid NOT NULL,
	"grp" text DEFAULT '' NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"sli" double precision,
	"good" double precision DEFAULT 0 NOT NULL,
	"total" double precision DEFAULT 0 NOT NULL,
	"budget_remaining" double precision,
	"burn" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"state" text DEFAULT 'no_data' NOT NULL,
	"extras" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "slo_status_slo_id_grp_pk" PRIMARY KEY("slo_id","grp")
);
--> statement-breakpoint
CREATE TABLE "spans" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"parent_span_id" text,
	"service" text NOT NULL,
	"name" text NOT NULL,
	"resource" text NOT NULL,
	"kind" text DEFAULT 'internal' NOT NULL,
	"start_time" timestamp with time zone NOT NULL,
	"duration_ms" double precision NOT NULL,
	"status" text DEFAULT 'unset' NOT NULL,
	"status_message" text,
	"is_entry" boolean DEFAULT false NOT NULL,
	"env" text,
	"host" text,
	"version" text,
	"http_status" integer,
	"peer_service" text,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resource_attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"links" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error_fingerprint" text,
	"weight" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "spans_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id")
);
--> statement-breakpoint
CREATE TABLE "sso_identities" (
	"provider_id" uuid NOT NULL,
	"subject" text NOT NULL,
	"user_id" uuid NOT NULL,
	"email" text,
	"groups" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_identities_provider_id_subject_pk" PRIMARY KEY("provider_id","subject")
);
--> statement-breakpoint
CREATE TABLE "sso_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text DEFAULT 'oidc' NOT NULL,
	"name" text NOT NULL,
	"preset" text DEFAULT 'generic' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_login_at" timestamp with time zone,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_daily_stats" (
	"status_page_id" uuid NOT NULL,
	"day" date NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"visitors" integer DEFAULT 0 NOT NULL,
	"api_calls" integer DEFAULT 0 NOT NULL,
	"subscribes" integer DEFAULT 0 NOT NULL,
	"unsubscribes" integer DEFAULT 0 NOT NULL,
	"referrers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "status_page_daily_stats_status_page_id_day_pk" PRIMARY KEY("status_page_id","day")
);
--> statement-breakpoint
CREATE TABLE "status_page_deliveries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"status_page_id" uuid NOT NULL,
	"subscriber_id" uuid,
	"event_id" uuid,
	"kind" text DEFAULT 'event' NOT NULL,
	"channel" text NOT NULL,
	"target" text NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error" text,
	"response_code" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "status_page_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status_page_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"dedup_key" text NOT NULL,
	"incident_id" uuid,
	"maintenance_id" uuid,
	"title" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"status" text DEFAULT '' NOT NULL,
	"impact" text DEFAULT 'none' NOT NULL,
	"component_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"recipients" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_external" (
	"url" text PRIMARY KEY NOT NULL,
	"name" text,
	"indicator" text,
	"description" text,
	"components" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_maintenance" (
	"status_page_id" uuid NOT NULL,
	"maintenance_id" uuid NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"component_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notify_schedule" boolean DEFAULT true NOT NULL,
	"notify_before_minutes" integer DEFAULT 60,
	"notify_start" boolean DEFAULT true NOT NULL,
	"notify_end" boolean DEFAULT true NOT NULL,
	"notify_every_occurrence" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_page_maintenance_status_page_id_maintenance_id_pk" PRIMARY KEY("status_page_id","maintenance_id")
);
--> statement-breakpoint
CREATE TABLE "status_page_subscribers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status_page_id" uuid NOT NULL,
	"type" text NOT NULL,
	"target" text NOT NULL,
	"component_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"token" text NOT NULL,
	"secret" text,
	"source" text DEFAULT 'public' NOT NULL,
	"internal" boolean DEFAULT false NOT NULL,
	"locale" text,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"last_notified_at" timestamp with time zone,
	"confirm_sent_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"unsubscribed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "status_page_visitors" (
	"status_page_id" uuid NOT NULL,
	"day" date NOT NULL,
	"visitor" text NOT NULL,
	CONSTRAINT "status_page_visitors_status_page_id_day_visitor_pk" PRIMARY KEY("status_page_id","day","visitor")
);
--> statement-breakpoint
CREATE TABLE "synthetic_baselines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"test_id" uuid NOT NULL,
	"name" text NOT NULL,
	"device" text DEFAULT '' NOT NULL,
	"png" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "synthetic_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"source" text DEFAULT 'ci' NOT NULL,
	"suite_id" uuid,
	"suite_name" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "synthetic_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"test_id" uuid,
	"test_name" text NOT NULL,
	"test_type" text NOT NULL,
	"batch_id" uuid,
	"location_id" text NOT NULL,
	"device" text,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"blocking" boolean DEFAULT true NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"max_attempts" integer DEFAULT 1 NOT NULL,
	"retry_interval_ms" integer DEFAULT 0 NOT NULL,
	"flaky" boolean DEFAULT false NOT NULL,
	"duration_ms" integer,
	"message" text DEFAULT '' NOT NULL,
	"trace_id" text,
	"artifact" text,
	"details" jsonb,
	"payload" jsonb,
	"logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"task_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "synthetic_suites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"selector" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"overrides" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "synthetic_suites_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "synthetic_test_keys" (
	"monitor_id" uuid PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"synced_at" timestamp with time zone,
	CONSTRAINT "synthetic_test_keys_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "synthetic_variables" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"value" text DEFAULT '' NOT NULL,
	"secure" boolean DEFAULT false NOT NULL,
	"totp" jsonb,
	"from_test" jsonb,
	"last_refresh_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "synthetic_variables_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "team_members" (
	"team_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"source" text DEFAULT 'manual' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_members_team_id_user_id_pk" PRIMARY KEY("team_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "team_resources" (
	"team_id" uuid NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "team_resources_entity_type_entity_id_pk" PRIMARY KEY("entity_type","entity_id")
);
--> statement-breakpoint
CREATE TABLE "teams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"handle" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"color" text DEFAULT 'sky' NOT NULL,
	"external_id" text,
	"source" text DEFAULT 'local' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "teams_handle_unique" UNIQUE("handle")
);
--> statement-breakpoint
CREATE TABLE "telemetry_usage" (
	"hour" timestamp with time zone NOT NULL,
	"signal" text NOT NULL,
	"source" text NOT NULL,
	"count" bigint DEFAULT 0 NOT NULL,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"rejected" bigint DEFAULT 0 NOT NULL,
	"last_seen_at" timestamp with time zone,
	CONSTRAINT "telemetry_usage_hour_signal_source_pk" PRIMARY KEY("hour","signal","source")
);
--> statement-breakpoint
CREATE TABLE "usage_budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"product" text DEFAULT '*' NOT NULL,
	"measure" text DEFAULT 'cost' NOT NULL,
	"dimension" text DEFAULT '' NOT NULL,
	"dimension_value" text DEFAULT '' NOT NULL,
	"soft_limit" double precision,
	"hard_limit" double precision,
	"forecast_warning" boolean DEFAULT true NOT NULL,
	"anomaly_detection" boolean DEFAULT true NOT NULL,
	"anomaly_factor" double precision DEFAULT 3 NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"page_service_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"last_value" double precision,
	"last_forecast" double precision,
	"projected_day" integer,
	"last_evaluated_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_cursors" (
	"name" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"severity" text DEFAULT 'warning' NOT NULL,
	"title" text NOT NULL,
	"product" text,
	"metric" text,
	"budget_id" uuid,
	"cap_id" uuid,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedup_key" text NOT NULL,
	"alert_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_events_dedup_key_unique" UNIQUE("dedup_key")
);
--> statement-breakpoint
CREATE TABLE "usage_hourly" (
	"hour" timestamp with time zone NOT NULL,
	"product" text NOT NULL,
	"ingest_key" text DEFAULT '' NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"team" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags_key" text DEFAULT '' NOT NULL,
	"quantity" double precision DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_hourly_hour_product_ingest_key_service_env_team_tags_key_pk" PRIMARY KEY("hour","product","ingest_key","service","env","team","tags_key")
);
--> statement-breakpoint
CREATE TABLE "usage_monthly" (
	"month" text NOT NULL,
	"product" text NOT NULL,
	"ingest_key" text DEFAULT '' NOT NULL,
	"service" text DEFAULT '' NOT NULL,
	"env" text DEFAULT '' NOT NULL,
	"team" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"tags_key" text DEFAULT '' NOT NULL,
	"total" double precision DEFAULT 0 NOT NULL,
	"peak" double precision DEFAULT 0 NOT NULL,
	"hours" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_monthly_month_product_ingest_key_service_env_team_tags_key_pk" PRIMARY KEY("month","product","ingest_key","service","env","team","tags_key")
);
--> statement-breakpoint
CREATE TABLE "usage_prices" (
	"product" text PRIMARY KEY NOT NULL,
	"unit_price" double precision NOT NULL,
	"on_demand_price" double precision,
	"committed" double precision DEFAULT 0 NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_mfa" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"enabled_at" timestamp with time zone,
	"last_step" bigint,
	"recovery_codes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"recovery_generated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"workflow_id" uuid NOT NULL,
	"path" text NOT NULL,
	"step_id" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"approver_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"on_timeout" text DEFAULT 'reject' NOT NULL,
	"decided_by" uuid,
	"decided_by_name" text,
	"comment" text DEFAULT '' NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret" text,
	"created_by" uuid,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"event" text NOT NULL,
	"workflow_id" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"runs" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"claimed_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" serial NOT NULL,
	"workflow_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"trigger_kind" text NOT NULL,
	"trigger_key" text,
	"trigger" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_by" uuid,
	"started_by_name" text,
	"alert_id" integer,
	"incident_id" uuid,
	"error" text,
	"wake_at" timestamp with time zone,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"rerun_of" uuid,
	"rerun_from" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_steps" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"path" text NOT NULL,
	"step_id" text NOT NULL,
	"kind" text NOT NULL,
	"action" text,
	"name" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"handled" boolean DEFAULT false NOT NULL,
	"logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"wake_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer
);
--> statement-breakpoint
CREATE TABLE "workflow_versions" (
	"workflow_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_versions_workflow_id_version_pk" PRIMARY KEY("workflow_id","version")
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"team" text DEFAULT '' NOT NULL,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"runbook" boolean DEFAULT false NOT NULL,
	"trigger_type" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"definition" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"webhook_token" text,
	"webhook_secret" text,
	"next_run_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "scopes" jsonb;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "team_id" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "ip_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "last_used_ip" text;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "previous_key_hash" text;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "previous_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "rotated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "ip" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "user_agent" text;--> statement-breakpoint
ALTER TABLE "audit_log" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "contact_methods" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "number" serial NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "severity" text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "state" text;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "public_title" text;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "summary" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "root_cause" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "customer_impact" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "impact_scope" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "impact_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "impact_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "service_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "tags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "commander_id" uuid;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "roles" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "detected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "acknowledged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "stabilized_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incidents" ADD COLUMN "private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_overrides" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_overrides" ADD COLUMN "swap_id" uuid;--> statement-breakpoint
ALTER TABLE "schedule_overrides" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "owner_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "team" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "channel_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "handoff_reports" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "coverage_alerts" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "holiday_calendar" text;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "slack_user_group_id" text;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "sli_type" text DEFAULT 'monitor' NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "sli" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "group_by" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "group_limit" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "window_type" text DEFAULT 'rolling' NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "calendar_unit" text;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "warning_target" double precision;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "tags" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "team" text;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "alert_policies" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "budget_policies" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "points_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "backfill_cursor" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "backfilled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slos" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "access" text DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "access_password_hash" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "ip_allowlist" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "custom_domain" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_token" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_status" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_error" text;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "domain_lost_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "theme" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "locale" text DEFAULT 'en' NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "strings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "subscriptions" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "options" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "kind" text DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "source" text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "description" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deactivated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "custom_role_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_login_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_documents" ADD CONSTRAINT "ai_documents_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_documents" ADD CONSTRAINT "ai_documents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_eval_runs" ADD CONSTRAINT "ai_eval_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_investigations" ADD CONSTRAINT "ai_investigations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_prompts" ADD CONSTRAINT "ai_prompts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_providers" ADD CONSTRAINT "ai_providers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_events" ADD CONSTRAINT "analytics_events_source_id_analytics_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."analytics_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_monitor_history" ADD CONSTRAINT "analytics_monitor_history_monitor_id_analytics_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."analytics_monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_monitors" ADD CONSTRAINT "analytics_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_monitors" ADD CONSTRAINT "analytics_monitors_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_saved" ADD CONSTRAINT "analytics_saved_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_segment_sizes" ADD CONSTRAINT "analytics_segment_sizes_segment_id_analytics_segments_id_fk" FOREIGN KEY ("segment_id") REFERENCES "public"."analytics_segments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_segments" ADD CONSTRAINT "analytics_segments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_sources" ADD CONSTRAINT "analytics_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_approvals" ADD CONSTRAINT "app_approvals_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_approvals" ADD CONSTRAINT "app_approvals_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_approvals" ADD CONSTRAINT "app_approvals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_favorites" ADD CONSTRAINT "app_favorites_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_favorites" ADD CONSTRAINT "app_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_runs" ADD CONSTRAINT "app_runs_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_runs" ADD CONSTRAINT "app_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_usage" ADD CONSTRAINT "app_usage_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_usage" ADD CONSTRAINT "app_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_versions" ADD CONSTRAINT "app_versions_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_versions" ADD CONSTRAINT "app_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_owner_team_id_teams_id_fk" FOREIGN KEY ("owner_team_id") REFERENCES "public"."teams"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_api_specs" ADD CONSTRAINT "appsec_api_specs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_attack_events" ADD CONSTRAINT "appsec_attack_events_signal_id_appsec_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."appsec_signals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_denylist" ADD CONSTRAINT "appsec_denylist_signal_id_appsec_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."appsec_signals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_denylist" ADD CONSTRAINT "appsec_denylist_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_findings" ADD CONSTRAINT "appsec_findings_status_by_users_id_fk" FOREIGN KEY ("status_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_findings" ADD CONSTRAINT "appsec_findings_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_packages" ADD CONSTRAINT "appsec_packages_sbom_id_appsec_sboms_id_fk" FOREIGN KEY ("sbom_id") REFERENCES "public"."appsec_sboms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_sboms" ADD CONSTRAINT "appsec_sboms_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_scans" ADD CONSTRAINT "appsec_scans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_signals" ADD CONSTRAINT "appsec_signals_status_by_users_id_fk" FOREIGN KEY ("status_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appsec_vuln_packages" ADD CONSTRAINT "appsec_vuln_packages_vuln_id_appsec_vulns_id_fk" FOREIGN KEY ("vuln_id") REFERENCES "public"."appsec_vulns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_connections" ADD CONSTRAINT "autofix_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_sessions" ADD CONSTRAINT "autofix_sessions_connection_id_autofix_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."autofix_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_sessions" ADD CONSTRAINT "autofix_sessions_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_sessions" ADD CONSTRAINT "autofix_sessions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_sessions" ADD CONSTRAINT "autofix_sessions_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_steps" ADD CONSTRAINT "autofix_steps_session_id_autofix_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."autofix_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "autofix_steps" ADD CONSTRAINT "autofix_steps_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_activity" ADD CONSTRAINT "case_activity_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_activity" ADD CONSTRAINT "case_activity_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_attachments" ADD CONSTRAINT "case_attachments_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_attachments" ADD CONSTRAINT "case_attachments_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_comments" ADD CONSTRAINT "case_comments_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_comments" ADD CONSTRAINT "case_comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_incident_links" ADD CONSTRAINT "case_incident_links_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_incident_links" ADD CONSTRAINT "case_incident_links_connection_id_case_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."case_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_links" ADD CONSTRAINT "case_links_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_links" ADD CONSTRAINT "case_links_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_projects" ADD CONSTRAINT "case_projects_default_assignee_id_users_id_fk" FOREIGN KEY ("default_assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_templates" ADD CONSTRAINT "case_templates_project_id_case_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."case_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_templates" ADD CONSTRAINT "case_templates_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_tickets" ADD CONSTRAINT "case_tickets_connection_id_case_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."case_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_tickets" ADD CONSTRAINT "case_tickets_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_tickets" ADD CONSTRAINT "case_tickets_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_views" ADD CONSTRAINT "case_views_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_watchers" ADD CONSTRAINT "case_watchers_case_id_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."cases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "case_watchers" ADD CONSTRAINT "case_watchers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_project_id_case_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."case_projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cases" ADD CONSTRAINT "cases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_entities" ADD CONSTRAINT "catalog_entities_oncall_service_id_services_id_fk" FOREIGN KEY ("oncall_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_entities" ADD CONSTRAINT "catalog_entities_git_source_id_catalog_git_sources_id_fk" FOREIGN KEY ("git_source_id") REFERENCES "public"."catalog_git_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalog_scorecard_results" ADD CONSTRAINT "catalog_scorecard_results_rule_id_catalog_scorecard_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."catalog_scorecard_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_changes" ADD CONSTRAINT "cert_changes_endpoint_id_cert_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."cert_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_ct_entries" ADD CONSTRAINT "cert_ct_entries_domain_id_cert_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."cert_domains"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_ct_entries" ADD CONSTRAINT "cert_ct_entries_seen_endpoint_id_cert_endpoints_id_fk" FOREIGN KEY ("seen_endpoint_id") REFERENCES "public"."cert_endpoints"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_domains" ADD CONSTRAINT "cert_domains_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_endpoints" ADD CONSTRAINT "cert_endpoints_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cert_scans" ADD CONSTRAINT "cert_scans_endpoint_id_cert_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."cert_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drill_runs" ADD CONSTRAINT "chaos_drill_runs_drill_id_chaos_drills_id_fk" FOREIGN KEY ("drill_id") REFERENCES "public"."chaos_drills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drill_runs" ADD CONSTRAINT "chaos_drill_runs_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drill_runs" ADD CONSTRAINT "chaos_drill_runs_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drill_runs" ADD CONSTRAINT "chaos_drill_runs_triggered_by_users_id_fk" FOREIGN KEY ("triggered_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drills" ADD CONSTRAINT "chaos_drills_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_drills" ADD CONSTRAINT "chaos_drills_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_experiments" ADD CONSTRAINT "chaos_experiments_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_experiments" ADD CONSTRAINT "chaos_experiments_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_experiments" ADD CONSTRAINT "chaos_experiments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_experiments" ADD CONSTRAINT "chaos_experiments_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_gamedays" ADD CONSTRAINT "chaos_gamedays_facilitator_id_users_id_fk" FOREIGN KEY ("facilitator_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_gamedays" ADD CONSTRAINT "chaos_gamedays_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_proxy_routes" ADD CONSTRAINT "chaos_proxy_routes_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_runs" ADD CONSTRAINT "chaos_runs_experiment_id_chaos_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."chaos_experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_runs" ADD CONSTRAINT "chaos_runs_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chaos_runs" ADD CONSTRAINT "chaos_runs_triggered_by_users_id_fk" FOREIGN KEY ("triggered_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ci_jobs" ADD CONSTRAINT "ci_jobs_pipeline_run_id_ci_pipeline_runs_id_fk" FOREIGN KEY ("pipeline_run_id") REFERENCES "public"."ci_pipeline_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ci_pipeline_runs" ADD CONSTRAINT "ci_pipeline_runs_integration_id_devtools_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."devtools_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ci_test_runs" ADD CONSTRAINT "ci_test_runs_test_id_ci_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."ci_tests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ci_test_runs" ADD CONSTRAINT "ci_test_runs_pipeline_run_id_ci_pipeline_runs_id_fk" FOREIGN KEY ("pipeline_run_id") REFERENCES "public"."ci_pipeline_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ci_test_runs" ADD CONSTRAINT "ci_test_runs_job_id_ci_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."ci_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloud_accounts" ADD CONSTRAINT "cloud_accounts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloudmap_diagrams" ADD CONSTRAINT "cloudmap_diagrams_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloudmap_fixtures" ADD CONSTRAINT "cloudmap_fixtures_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloudmap_rules" ADD CONSTRAINT "cloudmap_rules_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cloudmap_rules" ADD CONSTRAINT "cloudmap_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_custom_rules" ADD CONSTRAINT "codesec_custom_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_finding_events" ADD CONSTRAINT "codesec_finding_events_finding_id_codesec_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."codesec_findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_finding_events" ADD CONSTRAINT "codesec_finding_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_finding_events" ADD CONSTRAINT "codesec_finding_events_scan_id_codesec_scans_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."codesec_scans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_findings" ADD CONSTRAINT "codesec_findings_repo_id_codesec_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."codesec_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_findings" ADD CONSTRAINT "codesec_findings_ignored_by_users_id_fk" FOREIGN KEY ("ignored_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_findings" ADD CONSTRAINT "codesec_findings_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_findings" ADD CONSTRAINT "codesec_findings_first_scan_id_codesec_scans_id_fk" FOREIGN KEY ("first_scan_id") REFERENCES "public"."codesec_scans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_findings" ADD CONSTRAINT "codesec_findings_last_scan_id_codesec_scans_id_fk" FOREIGN KEY ("last_scan_id") REFERENCES "public"."codesec_scans"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_rule_settings" ADD CONSTRAINT "codesec_rule_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_scan_findings" ADD CONSTRAINT "codesec_scan_findings_scan_id_codesec_scans_id_fk" FOREIGN KEY ("scan_id") REFERENCES "public"."codesec_scans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_scan_findings" ADD CONSTRAINT "codesec_scan_findings_finding_id_codesec_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."codesec_findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_scans" ADD CONSTRAINT "codesec_scans_repo_id_codesec_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."codesec_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "codesec_scans" ADD CONSTRAINT "codesec_scans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_alloc_rules" ADD CONSTRAINT "cost_alloc_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_alloc_splits" ADD CONSTRAINT "cost_alloc_splits_rule_id_cost_alloc_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."cost_alloc_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_anomalies" ADD CONSTRAINT "cost_anomalies_vigil_service_id_services_id_fk" FOREIGN KEY ("vigil_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_anomalies" ADD CONSTRAINT "cost_anomalies_acknowledged_by_users_id_fk" FOREIGN KEY ("acknowledged_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_budgets" ADD CONSTRAINT "cost_budgets_page_service_id_services_id_fk" FOREIGN KEY ("page_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_budgets" ADD CONSTRAINT "cost_budgets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_imports" ADD CONSTRAINT "cost_imports_source_id_cost_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."cost_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_imports" ADD CONSTRAINT "cost_imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_items" ADD CONSTRAINT "cost_items_import_id_cost_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."cost_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_items" ADD CONSTRAINT "cost_items_team_rule_id_cost_alloc_rules_id_fk" FOREIGN KEY ("team_rule_id") REFERENCES "public"."cost_alloc_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_items" ADD CONSTRAINT "cost_items_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_items" ADD CONSTRAINT "cost_items_service_rule_id_cost_alloc_rules_id_fk" FOREIGN KEY ("service_rule_id") REFERENCES "public"."cost_alloc_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_sources" ADD CONSTRAINT "cost_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cost_unit_metrics" ADD CONSTRAINT "cost_unit_metrics_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_packs" ADD CONSTRAINT "custom_packs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_deletions" ADD CONSTRAINT "dashboard_deletions_deleted_by_id_users_id_fk" FOREIGN KEY ("deleted_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_report_deliveries" ADD CONSTRAINT "dashboard_report_deliveries_report_id_dashboard_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."dashboard_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_reports" ADD CONSTRAINT "dashboard_reports_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_share_codes" ADD CONSTRAINT "dashboard_share_codes_link_id_dashboard_share_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."dashboard_share_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_share_links" ADD CONSTRAINT "dashboard_share_links_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_share_views" ADD CONSTRAINT "dashboard_share_views_link_id_dashboard_share_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."dashboard_share_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_snapshots" ADD CONSTRAINT "dashboard_snapshots_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboard_versions" ADD CONSTRAINT "dashboard_versions_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dashboards" ADD CONSTRAINT "dashboards_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_assertions" ADD CONSTRAINT "dataobs_assertions_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_check_results" ADD CONSTRAINT "dataobs_check_results_check_id_dataobs_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."dataobs_checks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_checks" ADD CONSTRAINT "dataobs_checks_connection_id_dataobs_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."dataobs_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_checks" ADD CONSTRAINT "dataobs_checks_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_checks" ADD CONSTRAINT "dataobs_checks_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_column_lineage" ADD CONSTRAINT "dataobs_column_lineage_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_column_lineage" ADD CONSTRAINT "dataobs_column_lineage_input_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("input_dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_dataset_versions" ADD CONSTRAINT "dataobs_dataset_versions_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_issues" ADD CONSTRAINT "dataobs_issues_monitor_id_dataobs_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."dataobs_monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_issues" ADD CONSTRAINT "dataobs_issues_check_id_dataobs_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."dataobs_checks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_issues" ADD CONSTRAINT "dataobs_issues_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_lineage_edges" ADD CONSTRAINT "dataobs_lineage_edges_job_id_dataobs_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."dataobs_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_lineage_edges" ADD CONSTRAINT "dataobs_lineage_edges_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_monitors" ADD CONSTRAINT "dataobs_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_monitors" ADD CONSTRAINT "dataobs_monitors_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_runs" ADD CONSTRAINT "dataobs_runs_job_id_dataobs_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."dataobs_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dataobs_schema_changes" ADD CONSTRAINT "dataobs_schema_changes_dataset_id_dataobs_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."dataobs_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_instance_stats" ADD CONSTRAINT "dbm_instance_stats_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_instances" ADD CONSTRAINT "dbm_instances_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_monitor_results" ADD CONSTRAINT "dbm_monitor_results_monitor_id_dbm_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."dbm_monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_monitors" ADD CONSTRAINT "dbm_monitors_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_monitors" ADD CONSTRAINT "dbm_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_plans" ADD CONSTRAINT "dbm_plans_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_queries" ADD CONSTRAINT "dbm_queries_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_query_stats" ADD CONSTRAINT "dbm_query_stats_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_recommendations" ADD CONSTRAINT "dbm_recommendations_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_samples" ADD CONSTRAINT "dbm_samples_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dbm_snapshots" ADD CONSTRAINT "dbm_snapshots_instance_id_dbm_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dbm_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_deliveries" ADD CONSTRAINT "devtools_deliveries_integration_id_devtools_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."devtools_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_delivery_ids" ADD CONSTRAINT "devtools_delivery_ids_integration_id_devtools_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."devtools_integrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_deployment_changes" ADD CONSTRAINT "devtools_deployment_changes_deployment_id_devtools_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."devtools_deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_deployments" ADD CONSTRAINT "devtools_deployments_integration_id_devtools_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."devtools_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_deployments" ADD CONSTRAINT "devtools_deployments_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_flag_changes" ADD CONSTRAINT "devtools_flag_changes_integration_id_devtools_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "public"."devtools_integrations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devtools_integrations" ADD CONSTRAINT "devtools_integrations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dsm_monitors" ADD CONSTRAINT "dsm_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "error_issues" ADD CONSTRAINT "error_issues_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_activity" ADD CONSTRAINT "et_activity_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_activity" ADD CONSTRAINT "et_activity_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_alert_rules" ADD CONSTRAINT "et_alert_rules_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_alert_rules" ADD CONSTRAINT "et_alert_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_alert_state" ADD CONSTRAINT "et_alert_state_rule_id_et_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."et_alert_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_alert_state" ADD CONSTRAINT "et_alert_state_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_events" ADD CONSTRAINT "et_events_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_fingerprints" ADD CONSTRAINT "et_fingerprints_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_issue_users" ADD CONSTRAINT "et_issue_users_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_projects" ADD CONSTRAINT "et_projects_ingest_key_id_ingest_keys_id_fk" FOREIGN KEY ("ingest_key_id") REFERENCES "public"."ingest_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_projects" ADD CONSTRAINT "et_projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_saved_filters" ADD CONSTRAINT "et_saved_filters_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "et_stats" ADD CONSTRAINT "et_stats_issue_id_et_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."et_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_history" ADD CONSTRAINT "explorer_history_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_monitors" ADD CONSTRAINT "explorer_monitors_query_id_explorer_queries_id_fk" FOREIGN KEY ("query_id") REFERENCES "public"."explorer_queries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_monitors" ADD CONSTRAINT "explorer_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_monitors" ADD CONSTRAINT "explorer_monitors_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_queries" ADD CONSTRAINT "explorer_queries_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_reference_rows" ADD CONSTRAINT "explorer_reference_rows_table_id_explorer_reference_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."explorer_reference_tables"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_reference_tables" ADD CONSTRAINT "explorer_reference_tables_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_report_runs" ADD CONSTRAINT "explorer_report_runs_report_id_explorer_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."explorer_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_reports" ADD CONSTRAINT "explorer_reports_query_id_explorer_queries_id_fk" FOREIGN KEY ("query_id") REFERENCES "public"."explorer_queries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "explorer_reports" ADD CONSTRAINT "explorer_reports_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_changes" ADD CONSTRAINT "flag_changes_flag_id_feature_flags_id_fk" FOREIGN KEY ("flag_id") REFERENCES "public"."feature_flags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_changes" ADD CONSTRAINT "flag_changes_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_changes" ADD CONSTRAINT "flag_changes_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_env_configs" ADD CONSTRAINT "flag_env_configs_flag_id_feature_flags_id_fk" FOREIGN KEY ("flag_id") REFERENCES "public"."feature_flags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_env_configs" ADD CONSTRAINT "flag_env_configs_env_key_flag_environments_key_fk" FOREIGN KEY ("env_key") REFERENCES "public"."flag_environments"("key") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "flag_env_configs" ADD CONSTRAINT "flag_env_configs_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_experiments" ADD CONSTRAINT "flag_experiments_flag_id_feature_flags_id_fk" FOREIGN KEY ("flag_id") REFERENCES "public"."feature_flags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_experiments" ADD CONSTRAINT "flag_experiments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_exposure_units" ADD CONSTRAINT "flag_exposure_units_experiment_id_flag_experiments_id_fk" FOREIGN KEY ("experiment_id") REFERENCES "public"."flag_experiments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_rollouts" ADD CONSTRAINT "flag_rollouts_flag_id_feature_flags_id_fk" FOREIGN KEY ("flag_id") REFERENCES "public"."feature_flags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_rollouts" ADD CONSTRAINT "flag_rollouts_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag_sdk_keys" ADD CONSTRAINT "flag_sdk_keys_env_key_flag_environments_key_fk" FOREIGN KEY ("env_key") REFERENCES "public"."flag_environments"("key") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "flag_sdk_keys" ADD CONSTRAINT "flag_sdk_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_agents" ADD CONSTRAINT "fleet_agents_desired_version_id_fleet_config_versions_id_fk" FOREIGN KEY ("desired_version_id") REFERENCES "public"."fleet_config_versions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_agents" ADD CONSTRAINT "fleet_agents_ingest_key_id_ingest_keys_id_fk" FOREIGN KEY ("ingest_key_id") REFERENCES "public"."ingest_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_alert_rules" ADD CONSTRAINT "fleet_alert_rules_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_alert_states" ADD CONSTRAINT "fleet_alert_states_rule_id_fleet_alert_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."fleet_alert_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_alert_states" ADD CONSTRAINT "fleet_alert_states_agent_id_fleet_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."fleet_agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_config_versions" ADD CONSTRAINT "fleet_config_versions_config_id_fleet_configs_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."fleet_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_config_versions" ADD CONSTRAINT "fleet_config_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_configs" ADD CONSTRAINT "fleet_configs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_events" ADD CONSTRAINT "fleet_events_agent_id_fleet_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."fleet_agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_events" ADD CONSTRAINT "fleet_events_rollout_id_fleet_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."fleet_rollouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_rollout_targets" ADD CONSTRAINT "fleet_rollout_targets_rollout_id_fleet_rollouts_id_fk" FOREIGN KEY ("rollout_id") REFERENCES "public"."fleet_rollouts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_rollout_targets" ADD CONSTRAINT "fleet_rollout_targets_agent_id_fleet_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."fleet_agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_rollouts" ADD CONSTRAINT "fleet_rollouts_config_id_fleet_configs_id_fk" FOREIGN KEY ("config_id") REFERENCES "public"."fleet_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_rollouts" ADD CONSTRAINT "fleet_rollouts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fleet_targets" ADD CONSTRAINT "fleet_targets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genmetric_definitions" ADD CONSTRAINT "genmetric_definitions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genmetric_usage" ADD CONSTRAINT "genmetric_usage_definition_id_genmetric_definitions_id_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."genmetric_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_bindings" ADD CONSTRAINT "gitops_bindings_source_id_gitops_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."gitops_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_bindings" ADD CONSTRAINT "gitops_bindings_applied_by_users_id_fk" FOREIGN KEY ("applied_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_plans" ADD CONSTRAINT "gitops_plans_source_id_gitops_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."gitops_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_plans" ADD CONSTRAINT "gitops_plans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_plans" ADD CONSTRAINT "gitops_plans_applied_by_users_id_fk" FOREIGN KEY ("applied_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_secrets" ADD CONSTRAINT "gitops_secrets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_sources" ADD CONSTRAINT "gitops_sources_page_service_id_services_id_fk" FOREIGN KEY ("page_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_sources" ADD CONSTRAINT "gitops_sources_run_as_user_id_users_id_fk" FOREIGN KEY ("run_as_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitops_sources" ADD CONSTRAINT "gitops_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_alerts" ADD CONSTRAINT "incident_alerts_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_alerts" ADD CONSTRAINT "incident_alerts_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_alerts" ADD CONSTRAINT "incident_alerts_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_monitors" ADD CONSTRAINT "incident_monitors_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_monitors" ADD CONSTRAINT "incident_monitors_monitor_id_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_monitors" ADD CONSTRAINT "incident_monitors_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_postmortems" ADD CONSTRAINT "incident_postmortems_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_postmortems" ADD CONSTRAINT "incident_postmortems_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_responders" ADD CONSTRAINT "incident_responders_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_responders" ADD CONSTRAINT "incident_responders_policy_id_escalation_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."escalation_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_responders" ADD CONSTRAINT "incident_responders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_responders" ADD CONSTRAINT "incident_responders_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_responders" ADD CONSTRAINT "incident_responders_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_tasks" ADD CONSTRAINT "incident_tasks_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_tasks" ADD CONSTRAINT "incident_tasks_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_tasks" ADD CONSTRAINT "incident_tasks_done_by_users_id_fk" FOREIGN KEY ("done_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_tasks" ADD CONSTRAINT "incident_tasks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_timeline" ADD CONSTRAINT "incident_timeline_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_timeline" ADD CONSTRAINT "incident_timeline_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_keys" ADD CONSTRAINT "ingest_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_pipeline_versions" ADD CONSTRAINT "ingest_pipeline_versions_pipeline_id_ingest_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."ingest_pipelines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_pipeline_versions" ADD CONSTRAINT "ingest_pipeline_versions_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_pipelines" ADD CONSTRAINT "ingest_pipelines_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_quota_usage" ADD CONSTRAINT "ingest_quota_usage_quota_id_ingest_quotas_id_fk" FOREIGN KEY ("quota_id") REFERENCES "public"."ingest_quotas"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingest_quotas" ADD CONSTRAINT "ingest_quotas_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_mutes" ADD CONSTRAINT "insight_mutes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_rules" ADD CONSTRAINT "insight_rules_oncall_service_id_services_id_fk" FOREIGN KEY ("oncall_service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insight_rules" ADD CONSTRAINT "insight_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insights" ADD CONSTRAINT "insights_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_test_points" ADD CONSTRAINT "load_test_points_run_id_load_test_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."load_test_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_test_runs" ADD CONSTRAINT "load_test_runs_test_id_load_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."load_tests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_test_runs" ADD CONSTRAINT "load_test_runs_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_test_targets" ADD CONSTRAINT "load_test_targets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_tests" ADD CONSTRAINT "load_tests_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "load_tests" ADD CONSTRAINT "load_tests_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_rehydrations" ADD CONSTRAINT "log_rehydrations_destination_id_pipeline_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."pipeline_destinations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_rehydrations" ADD CONSTRAINT "log_rehydrations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "log_saved_views" ADD CONSTRAINT "log_saved_views_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_cap_hits" ADD CONSTRAINT "metric_cap_hits_cap_id_metric_series_caps_id_fk" FOREIGN KEY ("cap_id") REFERENCES "public"."metric_series_caps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_points" ADD CONSTRAINT "metric_points_series_id_metric_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."metric_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_rollups" ADD CONSTRAINT "metric_rollups_series_id_metric_series_id_fk" FOREIGN KEY ("series_id") REFERENCES "public"."metric_series"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_series_caps" ADD CONSTRAINT "metric_series_caps_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_tag_configs" ADD CONSTRAINT "metric_tag_configs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_app_starts" ADD CONSTRAINT "mobile_app_starts_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_apps" ADD CONSTRAINT "mobile_apps_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_apps" ADD CONSTRAINT "mobile_apps_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_crashes" ADD CONSTRAINT "mobile_crashes_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_crashes" ADD CONSTRAINT "mobile_crashes_issue_id_mobile_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."mobile_issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_issues" ADD CONSTRAINT "mobile_issues_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_monitors" ADD CONSTRAINT "mobile_monitors_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_monitors" ADD CONSTRAINT "mobile_monitors_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_monitors" ADD CONSTRAINT "mobile_monitors_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_releases" ADD CONSTRAINT "mobile_releases_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_sessions" ADD CONSTRAINT "mobile_sessions_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_symbol_files" ADD CONSTRAINT "mobile_symbol_files_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mobile_views" ADD CONSTRAINT "mobile_views_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "monitor_group_state" ADD CONSTRAINT "monitor_group_state_monitor_id_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_devices" ADD CONSTRAINT "network_devices_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_interfaces" ADD CONSTRAINT "network_interfaces_device_id_network_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."network_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_path_runs" ADD CONSTRAINT "network_path_runs_test_id_network_path_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."network_path_tests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_path_tests" ADD CONSTRAINT "network_path_tests_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "network_traps" ADD CONSTRAINT "network_traps_device_id_network_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."network_devices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_comments" ADD CONSTRAINT "notebook_comments_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_comments" ADD CONSTRAINT "notebook_comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_comments" ADD CONSTRAINT "notebook_comments_resolved_by_users_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_favorites" ADD CONSTRAINT "notebook_favorites_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_favorites" ADD CONSTRAINT "notebook_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_reports" ADD CONSTRAINT "notebook_reports_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_reports" ADD CONSTRAINT "notebook_reports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_shares" ADD CONSTRAINT "notebook_shares_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_shares" ADD CONSTRAINT "notebook_shares_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_versions" ADD CONSTRAINT "notebook_versions_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_versions" ADD CONSTRAINT "notebook_versions_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_views" ADD CONSTRAINT "notebook_views_notebook_id_notebooks_id_fk" FOREIGN KEY ("notebook_id") REFERENCES "public"."notebooks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebook_views" ADD CONSTRAINT "notebook_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebooks" ADD CONSTRAINT "notebooks_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebooks" ADD CONSTRAINT "notebooks_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebooks" ADD CONSTRAINT "notebooks_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebooks" ADD CONSTRAINT "notebooks_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notebooks" ADD CONSTRAINT "notebooks_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notify_deliveries" ADD CONSTRAINT "notify_deliveries_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_coverage_gaps" ADD CONSTRAINT "oncall_coverage_gaps_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_handoffs" ADD CONSTRAINT "oncall_handoffs_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_handoffs" ADD CONSTRAINT "oncall_handoffs_notes_by_users_id_fk" FOREIGN KEY ("notes_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_handoffs" ADD CONSTRAINT "oncall_handoffs_read_by_users_id_fk" FOREIGN KEY ("read_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_slack_sync" ADD CONSTRAINT "oncall_slack_sync_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_swaps" ADD CONSTRAINT "oncall_swaps_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_swaps" ADD CONSTRAINT "oncall_swaps_requester_id_users_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_swaps" ADD CONSTRAINT "oncall_swaps_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_swaps" ADD CONSTRAINT "oncall_swaps_accepted_by_users_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_time_off" ADD CONSTRAINT "oncall_time_off_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oncall_time_off" ADD CONSTRAINT "oncall_time_off_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pack_installations" ADD CONSTRAINT "pack_installations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_alert_state" ADD CONSTRAINT "paging_alert_state_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_alert_state" ADD CONSTRAINT "paging_alert_state_parent_alert_id_alerts_id_fk" FOREIGN KEY ("parent_alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_canaries" ADD CONSTRAINT "paging_canaries_contact_method_id_contact_methods_id_fk" FOREIGN KEY ("contact_method_id") REFERENCES "public"."contact_methods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_canaries" ADD CONSTRAINT "paging_canaries_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_canaries" ADD CONSTRAINT "paging_canaries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_canary_runs" ADD CONSTRAINT "paging_canary_runs_canary_id_paging_canaries_id_fk" FOREIGN KEY ("canary_id") REFERENCES "public"."paging_canaries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_hotlines" ADD CONSTRAINT "paging_hotlines_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_identities" ADD CONSTRAINT "paging_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_receipts" ADD CONSTRAINT "paging_receipts_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_receipts" ADD CONSTRAINT "paging_receipts_canary_run_id_paging_canary_runs_id_fk" FOREIGN KEY ("canary_run_id") REFERENCES "public"."paging_canary_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_receipts" ADD CONSTRAINT "paging_receipts_contact_method_id_contact_methods_id_fk" FOREIGN KEY ("contact_method_id") REFERENCES "public"."contact_methods"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_receipts" ADD CONSTRAINT "paging_receipts_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_receipts" ADD CONSTRAINT "paging_receipts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_reply_tokens" ADD CONSTRAINT "paging_reply_tokens_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_reply_tokens" ADD CONSTRAINT "paging_reply_tokens_canary_run_id_paging_canary_runs_id_fk" FOREIGN KEY ("canary_run_id") REFERENCES "public"."paging_canary_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_reply_tokens" ADD CONSTRAINT "paging_reply_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_reply_tokens" ADD CONSTRAINT "paging_reply_tokens_contact_method_id_contact_methods_id_fk" FOREIGN KEY ("contact_method_id") REFERENCES "public"."contact_methods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_rules" ADD CONSTRAINT "paging_rules_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_rules" ADD CONSTRAINT "paging_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_service_settings" ADD CONSTRAINT "paging_service_settings_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_sms_codes" ADD CONSTRAINT "paging_sms_codes_contact_method_id_contact_methods_id_fk" FOREIGN KEY ("contact_method_id") REFERENCES "public"."contact_methods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_sms_codes" ADD CONSTRAINT "paging_sms_codes_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_sms_codes" ADD CONSTRAINT "paging_sms_codes_canary_run_id_paging_canary_runs_id_fk" FOREIGN KEY ("canary_run_id") REFERENCES "public"."paging_canary_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_sources" ADD CONSTRAINT "paging_sources_integration_key_id_integration_keys_id_fk" FOREIGN KEY ("integration_key_id") REFERENCES "public"."integration_keys"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paging_verifications" ADD CONSTRAINT "paging_verifications_contact_method_id_contact_methods_id_fk" FOREIGN KEY ("contact_method_id") REFERENCES "public"."contact_methods"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_archive_files" ADD CONSTRAINT "pipeline_archive_files_destination_id_pipeline_destinations_id_fk" FOREIGN KEY ("destination_id") REFERENCES "public"."pipeline_destinations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_drains" ADD CONSTRAINT "platform_drains_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_kv" ADD CONSTRAINT "plugin_kv_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_logs" ADD CONSTRAINT "plugin_logs_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_usage" ADD CONSTRAINT "plugin_usage_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_versions" ADD CONSTRAINT "plugin_versions_plugin_id_plugins_id_fk" FOREIGN KEY ("plugin_id") REFERENCES "public"."plugins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_accounts" ADD CONSTRAINT "posture_accounts_cloud_account_id_cloud_accounts_id_fk" FOREIGN KEY ("cloud_account_id") REFERENCES "public"."cloud_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_accounts" ADD CONSTRAINT "posture_accounts_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_custom_rules" ADD CONSTRAINT "posture_custom_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_finding_events" ADD CONSTRAINT "posture_finding_events_finding_id_posture_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."posture_findings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_finding_events" ADD CONSTRAINT "posture_finding_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_findings" ADD CONSTRAINT "posture_findings_resource_id_posture_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."posture_resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_findings" ADD CONSTRAINT "posture_findings_account_id_posture_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."posture_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_findings" ADD CONSTRAINT "posture_findings_muted_by_users_id_fk" FOREIGN KEY ("muted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_iac_scans" ADD CONSTRAINT "posture_iac_scans_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_resources" ADD CONSTRAINT "posture_resources_account_id_posture_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."posture_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_rule_settings" ADD CONSTRAINT "posture_rule_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_scans" ADD CONSTRAINT "posture_scans_account_id_posture_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."posture_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_settings" ADD CONSTRAINT "posture_settings_default_service_id_services_id_fk" FOREIGN KEY ("default_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posture_snapshots" ADD CONSTRAINT "posture_snapshots_resource_id_posture_resources_id_fk" FOREIGN KEY ("resource_id") REFERENCES "public"."posture_resources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replay_interactions" ADD CONSTRAINT "replay_interactions_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replay_segments" ADD CONSTRAINT "replay_segments_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replay_sessions" ADD CONSTRAINT "replay_sessions_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replay_settings" ADD CONSTRAINT "replay_settings_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "replay_settings" ADD CONSTRAINT "replay_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_changes" ADD CONSTRAINT "rightsizing_changes_recommendation_id_rightsizing_recommendations_id_fk" FOREIGN KEY ("recommendation_id") REFERENCES "public"."rightsizing_recommendations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_changes" ADD CONSTRAINT "rightsizing_changes_applied_by_users_id_fk" FOREIGN KEY ("applied_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_nodes" ADD CONSTRAINT "rightsizing_nodes_run_id_rightsizing_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rightsizing_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_policies" ADD CONSTRAINT "rightsizing_policies_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_recommendations" ADD CONSTRAINT "rightsizing_recommendations_run_id_rightsizing_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rightsizing_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_recommendations" ADD CONSTRAINT "rightsizing_recommendations_policy_id_rightsizing_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."rightsizing_policies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_recommendations" ADD CONSTRAINT "rightsizing_recommendations_dismissed_by_users_id_fk" FOREIGN KEY ("dismissed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_settings" ADD CONSTRAINT "rightsizing_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rightsizing_snapshots" ADD CONSTRAINT "rightsizing_snapshots_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_approvals" ADD CONSTRAINT "rpa_approvals_run_id_rpa_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rpa_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_approvals" ADD CONSTRAINT "rpa_approvals_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_approvals" ADD CONSTRAINT "rpa_approvals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_bot_versions" ADD CONSTRAINT "rpa_bot_versions_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_bot_versions" ADD CONSTRAINT "rpa_bot_versions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_bots" ADD CONSTRAINT "rpa_bots_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_bots" ADD CONSTRAINT "rpa_bots_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_dataset_rows" ADD CONSTRAINT "rpa_dataset_rows_dataset_id_rpa_datasets_id_fk" FOREIGN KEY ("dataset_id") REFERENCES "public"."rpa_datasets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_files" ADD CONSTRAINT "rpa_files_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_files" ADD CONSTRAINT "rpa_files_run_id_rpa_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rpa_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_queue_items" ADD CONSTRAINT "rpa_queue_items_queue_id_rpa_queues_id_fk" FOREIGN KEY ("queue_id") REFERENCES "public"."rpa_queues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_queues" ADD CONSTRAINT "rpa_queues_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_run_logs" ADD CONSTRAINT "rpa_run_logs_run_id_rpa_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rpa_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_run_steps" ADD CONSTRAINT "rpa_run_steps_run_id_rpa_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rpa_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_runs" ADD CONSTRAINT "rpa_runs_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_runs" ADD CONSTRAINT "rpa_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_triggers" ADD CONSTRAINT "rpa_triggers_bot_id_rpa_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."rpa_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rpa_vault" ADD CONSTRAINT "rpa_vault_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rum_apps" ADD CONSTRAINT "rum_apps_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rum_error_issues" ADD CONSTRAINT "rum_error_issues_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rum_events" ADD CONSTRAINT "rum_events_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rum_sessions" ADD CONSTRAINT "rum_sessions_app_id_rum_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."rum_apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sampling_rates" ADD CONSTRAINT "sampling_rates_rule_id_sampling_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."sampling_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sampling_rules" ADD CONSTRAINT "sampling_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sampling_settings" ADD CONSTRAINT "sampling_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_tokens" ADD CONSTRAINT "scim_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sds_findings" ADD CONSTRAINT "sds_findings_rule_id_sds_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."sds_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_favorites" ADD CONSTRAINT "search_favorites_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_queries" ADD CONSTRAINT "search_queries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_recents" ADD CONSTRAINT "search_recents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_saved_views" ADD CONSTRAINT "search_saved_views_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "search_user_prefs" ADD CONSTRAINT "search_user_prefs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "service_definitions" ADD CONSTRAINT "service_definitions_oncall_service_id_services_id_fk" FOREIGN KEY ("oncall_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_intel_indicators" ADD CONSTRAINT "siem_intel_indicators_list_id_siem_intel_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."siem_intel_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_rule_state" ADD CONSTRAINT "siem_rule_state_rule_id_siem_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."siem_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_rule_versions" ADD CONSTRAINT "siem_rule_versions_rule_id_siem_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."siem_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_rule_versions" ADD CONSTRAINT "siem_rule_versions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_rules" ADD CONSTRAINT "siem_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signal_entities" ADD CONSTRAINT "siem_signal_entities_signal_id_siem_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."siem_signals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signal_events" ADD CONSTRAINT "siem_signal_events_signal_id_siem_signals_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."siem_signals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signal_events" ADD CONSTRAINT "siem_signal_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signals" ADD CONSTRAINT "siem_signals_rule_id_siem_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."siem_rules"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signals" ADD CONSTRAINT "siem_signals_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_signals" ADD CONSTRAINT "siem_signals_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_suppressions" ADD CONSTRAINT "siem_suppressions_rule_id_siem_rules_id_fk" FOREIGN KEY ("rule_id") REFERENCES "public"."siem_rules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siem_suppressions" ADD CONSTRAINT "siem_suppressions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_corrections" ADD CONSTRAINT "slo_corrections_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_corrections" ADD CONSTRAINT "slo_corrections_maintenance_window_id_maintenance_windows_id_fk" FOREIGN KEY ("maintenance_window_id") REFERENCES "public"."maintenance_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_corrections" ADD CONSTRAINT "slo_corrections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_events" ADD CONSTRAINT "slo_events_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_freezes" ADD CONSTRAINT "slo_freezes_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_freezes" ADD CONSTRAINT "slo_freezes_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_freezes" ADD CONSTRAINT "slo_freezes_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_policy_state" ADD CONSTRAINT "slo_policy_state_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_report_runs" ADD CONSTRAINT "slo_report_runs_report_id_slo_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."slo_reports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_reports" ADD CONSTRAINT "slo_reports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_sli_points" ADD CONSTRAINT "slo_sli_points_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slo_status" ADD CONSTRAINT "slo_status_slo_id_slos_id_fk" FOREIGN KEY ("slo_id") REFERENCES "public"."slos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_identities" ADD CONSTRAINT "sso_identities_provider_id_sso_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."sso_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_identities" ADD CONSTRAINT "sso_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_daily_stats" ADD CONSTRAINT "status_page_daily_stats_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_deliveries" ADD CONSTRAINT "status_page_deliveries_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_deliveries" ADD CONSTRAINT "status_page_deliveries_subscriber_id_status_page_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."status_page_subscribers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_deliveries" ADD CONSTRAINT "status_page_deliveries_event_id_status_page_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."status_page_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_events" ADD CONSTRAINT "status_page_events_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_events" ADD CONSTRAINT "status_page_events_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_events" ADD CONSTRAINT "status_page_events_maintenance_id_maintenance_windows_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."maintenance_windows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_maintenance" ADD CONSTRAINT "status_page_maintenance_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_maintenance" ADD CONSTRAINT "status_page_maintenance_maintenance_id_maintenance_windows_id_fk" FOREIGN KEY ("maintenance_id") REFERENCES "public"."maintenance_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_subscribers" ADD CONSTRAINT "status_page_subscribers_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "status_page_visitors" ADD CONSTRAINT "status_page_visitors_status_page_id_status_pages_id_fk" FOREIGN KEY ("status_page_id") REFERENCES "public"."status_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "synthetic_baselines" ADD CONSTRAINT "synthetic_baselines_test_id_monitors_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "synthetic_batches" ADD CONSTRAINT "synthetic_batches_suite_id_synthetic_suites_id_fk" FOREIGN KEY ("suite_id") REFERENCES "public"."synthetic_suites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "synthetic_runs" ADD CONSTRAINT "synthetic_runs_test_id_monitors_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."monitors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "synthetic_runs" ADD CONSTRAINT "synthetic_runs_batch_id_synthetic_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."synthetic_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "synthetic_test_keys" ADD CONSTRAINT "synthetic_test_keys_monitor_id_monitors_id_fk" FOREIGN KEY ("monitor_id") REFERENCES "public"."monitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "team_resources" ADD CONSTRAINT "team_resources_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_budgets" ADD CONSTRAINT "usage_budgets_page_service_id_services_id_fk" FOREIGN KEY ("page_service_id") REFERENCES "public"."services"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_budgets" ADD CONSTRAINT "usage_budgets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_budget_id_usage_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."usage_budgets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_prices" ADD CONSTRAINT "usage_prices_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_mfa" ADD CONSTRAINT "user_mfa_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_approvals" ADD CONSTRAINT "workflow_approvals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_connections" ADD CONSTRAINT "workflow_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_run_id_workflow_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_versions" ADD CONSTRAINT "workflow_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_conversations_user_idx" ON "ai_conversations" USING btree ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "ai_documents_created_idx" ON "ai_documents" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ai_investigations_target_idx" ON "ai_investigations" USING btree ("target_type","target_ref","created_at");--> statement-breakpoint
CREATE INDEX "ai_investigations_created_idx" ON "ai_investigations" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ai_messages_conversation_idx" ON "ai_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_usage_created_idx" ON "ai_usage" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "ai_usage_user_idx" ON "ai_usage" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "analytics_events_name_ts_idx" ON "analytics_events" USING btree ("name","ts");--> statement-breakpoint
CREATE INDEX "analytics_events_person_ts_idx" ON "analytics_events" USING btree ("person_id","ts");--> statement-breakpoint
CREATE INDEX "analytics_events_ts_idx" ON "analytics_events" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "analytics_events_session_idx" ON "analytics_events" USING btree ("session_id") WHERE session_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_events_dedup_uniq" ON "analytics_events" USING btree ("dedup_key") WHERE dedup_key is not null;--> statement-breakpoint
CREATE INDEX "analytics_identities_person_idx" ON "analytics_identities" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "analytics_monitor_history_idx" ON "analytics_monitor_history" USING btree ("monitor_id","ts");--> statement-breakpoint
CREATE INDEX "analytics_sessions_person_idx" ON "analytics_sessions" USING btree ("person_id","started_at");--> statement-breakpoint
CREATE INDEX "analytics_sessions_started_idx" ON "analytics_sessions" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "analytics_users_user_idx" ON "analytics_users" USING btree ("user_id") WHERE user_id is not null;--> statement-breakpoint
CREATE INDEX "analytics_users_seen_idx" ON "analytics_users" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "apm_pending_links_ingested_idx" ON "apm_pending_links" USING btree ("ingested_at");--> statement-breakpoint
CREATE INDEX "apm_stats_ts_idx" ON "apm_stats" USING btree ("res","ts");--> statement-breakpoint
CREATE INDEX "app_approvals_status_idx" ON "app_approvals" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "app_approvals_app_idx" ON "app_approvals" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "app_favorites_user_idx" ON "app_favorites" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "app_runs_app_idx" ON "app_runs" USING btree ("app_id","created_at");--> statement-breakpoint
CREATE INDEX "app_runs_time_idx" ON "app_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "app_usage_day_idx" ON "app_usage" USING btree ("day");--> statement-breakpoint
CREATE INDEX "apps_folder_idx" ON "apps" USING btree ("folder");--> statement-breakpoint
CREATE UNIQUE INDEX "appsec_attack_events_source_idx" ON "appsec_attack_events" USING btree ("source_key");--> statement-breakpoint
CREATE INDEX "appsec_attack_events_ts_idx" ON "appsec_attack_events" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "appsec_attack_events_signal_idx" ON "appsec_attack_events" USING btree ("signal_id","ts");--> statement-breakpoint
CREATE INDEX "appsec_attack_events_ip_idx" ON "appsec_attack_events" USING btree ("ip","ts");--> statement-breakpoint
CREATE INDEX "appsec_endpoints_seen_idx" ON "appsec_endpoints" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "appsec_findings_kind_idx" ON "appsec_findings" USING btree ("kind","status","severity");--> statement-breakpoint
CREATE INDEX "appsec_findings_service_idx" ON "appsec_findings" USING btree ("service","kind");--> statement-breakpoint
CREATE INDEX "appsec_findings_pkg_idx" ON "appsec_findings" USING btree ("ecosystem","package_name");--> statement-breakpoint
CREATE UNIQUE INDEX "appsec_packages_uniq" ON "appsec_packages" USING btree ("service","manifest","ecosystem","name","version");--> statement-breakpoint
CREATE INDEX "appsec_packages_pkg_idx" ON "appsec_packages" USING btree ("ecosystem","name","version");--> statement-breakpoint
CREATE INDEX "appsec_sboms_service_idx" ON "appsec_sboms" USING btree ("service","manifest","created_at");--> statement-breakpoint
CREATE INDEX "appsec_scans_created_idx" ON "appsec_scans" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "appsec_signals_open_idx" ON "appsec_signals" USING btree ("rule","ip","status");--> statement-breakpoint
CREATE INDEX "appsec_signals_seen_idx" ON "appsec_signals" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "appsec_vuln_packages_pkg_idx" ON "appsec_vuln_packages" USING btree ("ecosystem","name");--> statement-breakpoint
CREATE INDEX "autofix_sessions_created_idx" ON "autofix_sessions" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "autofix_sessions_source_idx" ON "autofix_sessions" USING btree ("source","source_ref");--> statement-breakpoint
CREATE INDEX "autofix_sessions_check_idx" ON "autofix_sessions" USING btree ("status","next_check_at");--> statement-breakpoint
CREATE INDEX "autofix_steps_session_idx" ON "autofix_steps" USING btree ("session_id","id");--> statement-breakpoint
CREATE INDEX "case_activity_case_idx" ON "case_activity" USING btree ("case_id","seq");--> statement-breakpoint
CREATE INDEX "case_attachments_case_idx" ON "case_attachments" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "case_comments_case_idx" ON "case_comments" USING btree ("case_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "case_comments_external_idx" ON "case_comments" USING btree ("case_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "case_connections_hook_idx" ON "case_connections" USING btree ("hook_token");--> statement-breakpoint
CREATE UNIQUE INDEX "case_incident_links_unique_idx" ON "case_incident_links" USING btree ("incident_id","connection_id");--> statement-breakpoint
CREATE INDEX "case_incident_links_external_idx" ON "case_incident_links" USING btree ("kind","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "case_links_unique_idx" ON "case_links" USING btree ("case_id","kind","ref");--> statement-breakpoint
CREATE INDEX "case_links_ref_idx" ON "case_links" USING btree ("kind","ref");--> statement-breakpoint
CREATE UNIQUE INDEX "case_projects_key_idx" ON "case_projects" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "case_tickets_external_idx" ON "case_tickets" USING btree ("connection_id","external_id");--> statement-breakpoint
CREATE INDEX "case_tickets_case_idx" ON "case_tickets" USING btree ("case_id");--> statement-breakpoint
CREATE INDEX "case_tickets_incident_idx" ON "case_tickets" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "case_views_owner_idx" ON "case_views" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "case_watchers_user_idx" ON "case_watchers" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cases_project_number_idx" ON "cases" USING btree ("project_id","number");--> statement-breakpoint
CREATE INDEX "cases_project_status_idx" ON "cases" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "cases_assignee_idx" ON "cases" USING btree ("assignee_id");--> statement-breakpoint
CREATE INDEX "cases_updated_idx" ON "cases" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "catalog_entities_ref_idx" ON "catalog_entities" USING btree ("kind","name");--> statement-breakpoint
CREATE INDEX "catalog_entities_git_idx" ON "catalog_entities" USING btree ("git_source_id");--> statement-breakpoint
CREATE INDEX "catalog_scorecard_results_rule_idx" ON "catalog_scorecard_results" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "cert_changes_endpoint_idx" ON "cert_changes" USING btree ("endpoint_id","at");--> statement-breakpoint
CREATE INDEX "cert_changes_at_idx" ON "cert_changes" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "cert_ct_entries_domain_cert_idx" ON "cert_ct_entries" USING btree ("domain_id","serial","issuer");--> statement-breakpoint
CREATE INDEX "cert_ct_entries_state_idx" ON "cert_ct_entries" USING btree ("state");--> statement-breakpoint
CREATE UNIQUE INDEX "cert_endpoints_target_idx" ON "cert_endpoints" USING btree ("host","port","servername");--> statement-breakpoint
CREATE INDEX "cert_endpoints_next_scan_idx" ON "cert_endpoints" USING btree ("enabled","next_scan_at");--> statement-breakpoint
CREATE INDEX "cert_scans_endpoint_idx" ON "cert_scans" USING btree ("endpoint_id","at");--> statement-breakpoint
CREATE INDEX "change_events_ts_idx" ON "change_events" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "change_events_service_ts_idx" ON "change_events" USING btree ("service","ts");--> statement-breakpoint
CREATE UNIQUE INDEX "change_events_dedup_idx" ON "change_events" USING btree ("dedup_key");--> statement-breakpoint
CREATE INDEX "chaos_drill_runs_drill_idx" ON "chaos_drill_runs" USING btree ("drill_id","created_at");--> statement-breakpoint
CREATE INDEX "chaos_drill_runs_status_idx" ON "chaos_drill_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "chaos_drills_next_run_idx" ON "chaos_drills" USING btree ("schedule_enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "chaos_experiments_next_run_idx" ON "chaos_experiments" USING btree ("schedule_enabled","next_run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "chaos_proxy_routes_listen_idx" ON "chaos_proxy_routes" USING btree ("location_id","listen_host","listen_port");--> statement-breakpoint
CREATE INDEX "chaos_runs_experiment_idx" ON "chaos_runs" USING btree ("experiment_id","created_at");--> statement-breakpoint
CREATE INDEX "chaos_runs_status_idx" ON "chaos_runs" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "ci_jobs_key_idx" ON "ci_jobs" USING btree ("pipeline_run_id","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ci_pipeline_runs_key_idx" ON "ci_pipeline_runs" USING btree ("provider","repo","run_id","attempt");--> statement-breakpoint
CREATE INDEX "ci_pipeline_runs_pipeline_idx" ON "ci_pipeline_runs" USING btree ("repo","pipeline","queued_at");--> statement-breakpoint
CREATE INDEX "ci_pipeline_runs_queued_idx" ON "ci_pipeline_runs" USING btree ("queued_at");--> statement-breakpoint
CREATE INDEX "ci_test_runs_test_ts_idx" ON "ci_test_runs" USING btree ("test_id","ts");--> statement-breakpoint
CREATE INDEX "ci_test_runs_test_sha_idx" ON "ci_test_runs" USING btree ("test_id","sha");--> statement-breakpoint
CREATE INDEX "ci_test_runs_repo_ts_idx" ON "ci_test_runs" USING btree ("repo","ts");--> statement-breakpoint
CREATE INDEX "ci_test_runs_run_idx" ON "ci_test_runs" USING btree ("pipeline_run_id");--> statement-breakpoint
CREATE INDEX "ci_test_runs_sha_idx" ON "ci_test_runs" USING btree ("sha");--> statement-breakpoint
CREATE UNIQUE INDEX "ci_tests_key_idx" ON "ci_tests" USING btree ("repo","suite","name");--> statement-breakpoint
CREATE INDEX "ci_tests_flaky_idx" ON "ci_tests" USING btree ("repo","last_flake_at");--> statement-breakpoint
CREATE INDEX "cloud_accounts_provider_idx" ON "cloud_accounts" USING btree ("provider");--> statement-breakpoint
CREATE INDEX "cloud_resource_changes_at_idx" ON "cloud_resource_changes" USING btree ("at");--> statement-breakpoint
CREATE INDEX "cloud_resource_changes_resource_idx" ON "cloud_resource_changes" USING btree ("resource_id","at");--> statement-breakpoint
CREATE INDEX "cloud_resource_edges_current_idx" ON "cloud_resource_edges" USING btree ("valid_to");--> statement-breakpoint
CREATE INDEX "cloud_resource_edges_to_idx" ON "cloud_resource_edges" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "cloud_resource_versions_valid_idx" ON "cloud_resource_versions" USING btree ("valid_from","valid_to");--> statement-breakpoint
CREATE INDEX "cloud_resources_type_idx" ON "cloud_resources" USING btree ("type");--> statement-breakpoint
CREATE INDEX "cloud_resources_deleted_idx" ON "cloud_resources" USING btree ("deleted_at");--> statement-breakpoint
CREATE INDEX "codesec_finding_events_finding_idx" ON "codesec_finding_events" USING btree ("finding_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "codesec_findings_fp_idx" ON "codesec_findings" USING btree ("repo_id","branch","fingerprint");--> statement-breakpoint
CREATE INDEX "codesec_findings_state_idx" ON "codesec_findings" USING btree ("state","severity");--> statement-breakpoint
CREATE INDEX "codesec_findings_repo_idx" ON "codesec_findings" USING btree ("repo_id","branch","tool","present");--> statement-breakpoint
CREATE INDEX "codesec_findings_rule_idx" ON "codesec_findings" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "codesec_findings_secret_idx" ON "codesec_findings" USING btree ("secret_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "codesec_repos_name_idx" ON "codesec_repos" USING btree ("name");--> statement-breakpoint
CREATE INDEX "codesec_scan_findings_finding_idx" ON "codesec_scan_findings" USING btree ("finding_id");--> statement-breakpoint
CREATE INDEX "codesec_scans_repo_idx" ON "codesec_scans" USING btree ("repo_id","created_at");--> statement-breakpoint
CREATE INDEX "codesec_scans_commit_idx" ON "codesec_scans" USING btree ("repo_id","commit");--> statement-breakpoint
CREATE INDEX "codesec_scans_branch_idx" ON "codesec_scans" USING btree ("repo_id","branch","tool","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cost_anomalies_scope_day_idx" ON "cost_anomalies" USING btree ("scope_key","day");--> statement-breakpoint
CREATE INDEX "cost_anomalies_day_idx" ON "cost_anomalies" USING btree ("day");--> statement-breakpoint
CREATE INDEX "cost_imports_created_idx" ON "cost_imports" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "cost_items_day_idx" ON "cost_items" USING btree ("day");--> statement-breakpoint
CREATE INDEX "cost_items_scope_idx" ON "cost_items" USING btree ("provider","billing_account_id","billing_period");--> statement-breakpoint
CREATE INDEX "cost_items_import_idx" ON "cost_items" USING btree ("import_id");--> statement-breakpoint
CREATE INDEX "dashboard_deletions_purge_idx" ON "dashboard_deletions" USING btree ("purge_at");--> statement-breakpoint
CREATE INDEX "dashboard_report_deliveries_report_idx" ON "dashboard_report_deliveries" USING btree ("report_id","at");--> statement-breakpoint
CREATE INDEX "dashboard_reports_due_idx" ON "dashboard_reports" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "dashboard_reports_dashboard_idx" ON "dashboard_reports" USING btree ("dashboard_id");--> statement-breakpoint
CREATE INDEX "dashboard_share_codes_link_idx" ON "dashboard_share_codes" USING btree ("link_id","email");--> statement-breakpoint
CREATE INDEX "dashboard_share_links_dashboard_idx" ON "dashboard_share_links" USING btree ("dashboard_id");--> statement-breakpoint
CREATE INDEX "dashboard_share_views_link_idx" ON "dashboard_share_views" USING btree ("link_id","at");--> statement-breakpoint
CREATE INDEX "dashboard_snapshots_expires_idx" ON "dashboard_snapshots" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "dashboard_snapshots_dashboard_idx" ON "dashboard_snapshots" USING btree ("dashboard_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dashboard_versions_version_idx" ON "dashboard_versions" USING btree ("dashboard_id","version");--> statement-breakpoint
CREATE INDEX "dashboard_versions_saved_idx" ON "dashboard_versions" USING btree ("saved_at");--> statement-breakpoint
CREATE INDEX "dataobs_assertions_dataset_idx" ON "dataobs_assertions" USING btree ("dataset_id","at");--> statement-breakpoint
CREATE INDEX "dataobs_assertions_at_idx" ON "dataobs_assertions" USING btree ("at");--> statement-breakpoint
CREATE INDEX "dataobs_check_results_check_idx" ON "dataobs_check_results" USING btree ("check_id","at");--> statement-breakpoint
CREATE INDEX "dataobs_checks_connection_idx" ON "dataobs_checks" USING btree ("connection_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_column_lineage_key" ON "dataobs_column_lineage" USING btree ("dataset_id","field","input_dataset_id","input_field");--> statement-breakpoint
CREATE INDEX "dataobs_column_lineage_input_idx" ON "dataobs_column_lineage" USING btree ("input_dataset_id");--> statement-breakpoint
CREATE INDEX "dataobs_versions_dataset_idx" ON "dataobs_dataset_versions" USING btree ("dataset_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_datasets_key" ON "dataobs_datasets" USING btree ("namespace","name");--> statement-breakpoint
CREATE INDEX "dataobs_datasets_updated_idx" ON "dataobs_datasets" USING btree ("last_updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_events_key" ON "dataobs_events" USING btree ("event_key");--> statement-breakpoint
CREATE INDEX "dataobs_events_run_idx" ON "dataobs_events" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "dataobs_events_received_idx" ON "dataobs_events" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_issues_open_key" ON "dataobs_issues" USING btree ("dedup_key") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "dataobs_issues_status_idx" ON "dataobs_issues" USING btree ("status","opened_at");--> statement-breakpoint
CREATE INDEX "dataobs_issues_entity_idx" ON "dataobs_issues" USING btree ("entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_jobs_key" ON "dataobs_jobs" USING btree ("namespace","name");--> statement-breakpoint
CREATE INDEX "dataobs_jobs_parent_idx" ON "dataobs_jobs" USING btree ("parent_job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_lineage_edges_key" ON "dataobs_lineage_edges" USING btree ("job_id","dataset_id","direction");--> statement-breakpoint
CREATE INDEX "dataobs_lineage_edges_dataset_idx" ON "dataobs_lineage_edges" USING btree ("dataset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dataobs_runs_run_id_key" ON "dataobs_runs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "dataobs_runs_job_idx" ON "dataobs_runs" USING btree ("job_id","started_at");--> statement-breakpoint
CREATE INDEX "dataobs_runs_parent_idx" ON "dataobs_runs" USING btree ("parent_run_id");--> statement-breakpoint
CREATE INDEX "dataobs_runs_root_idx" ON "dataobs_runs" USING btree ("root_run_id");--> statement-breakpoint
CREATE INDEX "dataobs_runs_started_idx" ON "dataobs_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "dataobs_schema_changes_dataset_idx" ON "dataobs_schema_changes" USING btree ("dataset_id","at");--> statement-breakpoint
CREATE INDEX "dataobs_schema_changes_at_idx" ON "dataobs_schema_changes" USING btree ("at");--> statement-breakpoint
CREATE UNIQUE INDEX "dbm_instances_name_idx" ON "dbm_instances" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "dbm_plans_hash_idx" ON "dbm_plans" USING btree ("instance_id","signature","plan_hash");--> statement-breakpoint
CREATE INDEX "dbm_plans_seen_idx" ON "dbm_plans" USING btree ("instance_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "dbm_queries_signature_idx" ON "dbm_queries" USING btree ("signature");--> statement-breakpoint
CREATE INDEX "dbm_query_stats_ts_idx" ON "dbm_query_stats" USING btree ("instance_id","ts");--> statement-breakpoint
CREATE INDEX "dbm_query_stats_sig_idx" ON "dbm_query_stats" USING btree ("signature","ts");--> statement-breakpoint
CREATE UNIQUE INDEX "dbm_recommendations_key_idx" ON "dbm_recommendations" USING btree ("instance_id","key");--> statement-breakpoint
CREATE INDEX "dbm_samples_ts_idx" ON "dbm_samples" USING btree ("instance_id","ts");--> statement-breakpoint
CREATE INDEX "dbm_samples_sig_idx" ON "dbm_samples" USING btree ("signature","ts");--> statement-breakpoint
CREATE INDEX "devtools_commits_landed_idx" ON "devtools_commits" USING btree ("repo","landed_at");--> statement-breakpoint
CREATE INDEX "devtools_commits_branch_idx" ON "devtools_commits" USING btree ("repo","branch","pushed_at");--> statement-breakpoint
CREATE INDEX "devtools_deliveries_integration_idx" ON "devtools_deliveries" USING btree ("integration_id","id");--> statement-breakpoint
CREATE INDEX "devtools_delivery_ids_received_idx" ON "devtools_delivery_ids" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "devtools_deployment_changes_deployed_idx" ON "devtools_deployment_changes" USING btree ("deployed_at");--> statement-breakpoint
CREATE INDEX "devtools_deployments_started_idx" ON "devtools_deployments" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "devtools_deployments_service_idx" ON "devtools_deployments" USING btree ("service","env","started_at");--> statement-breakpoint
CREATE INDEX "devtools_deployments_repo_idx" ON "devtools_deployments" USING btree ("repo","env","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "devtools_flag_changes_external_idx" ON "devtools_flag_changes" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "devtools_flag_changes_ts_idx" ON "devtools_flag_changes" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "devtools_flag_changes_service_idx" ON "devtools_flag_changes" USING btree ("service","ts");--> statement-breakpoint
CREATE INDEX "devtools_prs_merged_idx" ON "devtools_pull_requests" USING btree ("repo","merged_at");--> statement-breakpoint
CREATE INDEX "devtools_prs_merge_sha_idx" ON "devtools_pull_requests" USING btree ("repo","merge_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "devtools_releases_repo_tag_idx" ON "devtools_releases" USING btree ("repo","tag");--> statement-breakpoint
CREATE INDEX "devtools_releases_published_idx" ON "devtools_releases" USING btree ("published_at");--> statement-breakpoint
CREATE INDEX "dsm_backlog_ts_idx" ON "dsm_backlog" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "dsm_checkpoints_pending_idx" ON "dsm_checkpoints" USING btree ("check_after") WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "dsm_checkpoints_trace_idx" ON "dsm_checkpoints" USING btree ("trace_id","service","start_us");--> statement-breakpoint
CREATE INDEX "dsm_checkpoints_ingested_idx" ON "dsm_checkpoints" USING btree ("ingested_at");--> statement-breakpoint
CREATE INDEX "dsm_dd_hashes_last_seen_idx" ON "dsm_dd_hashes" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "dsm_dd_pending_parent_idx" ON "dsm_dd_pending" USING btree ("dd_parent");--> statement-breakpoint
CREATE INDEX "dsm_message_samples_topic_idx" ON "dsm_message_samples" USING btree ("system","topic","at");--> statement-breakpoint
CREATE UNIQUE INDEX "dsm_monitors_target_idx" ON "dsm_monitors" USING btree ("rule","pathway","system","topic","group_name","env");--> statement-breakpoint
CREATE INDEX "dsm_pathways_parent_idx" ON "dsm_pathways" USING btree ("parent_hash");--> statement-breakpoint
CREATE INDEX "dsm_pathways_node_idx" ON "dsm_pathways" USING btree ("node");--> statement-breakpoint
CREATE INDEX "dsm_pathways_last_seen_idx" ON "dsm_pathways" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "dsm_stats_node_idx" ON "dsm_stats" USING btree ("res","node","ts");--> statement-breakpoint
CREATE INDEX "dsm_stats_ts_idx" ON "dsm_stats" USING btree ("res","ts");--> statement-breakpoint
CREATE INDEX "error_issues_seen_idx" ON "error_issues" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "error_stats_ts_idx" ON "error_stats" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "et_activity_issue_idx" ON "et_activity" USING btree ("issue_id","ts");--> statement-breakpoint
CREATE INDEX "et_alert_state_issue_idx" ON "et_alert_state" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "et_aliases_fp_idx" ON "et_aliases" USING btree ("fingerprint");--> statement-breakpoint
CREATE UNIQUE INDEX "et_events_event_id_idx" ON "et_events" USING btree ("event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "et_events_span_idx" ON "et_events" USING btree ("fingerprint","trace_id","span_id") WHERE span_id is not null;--> statement-breakpoint
CREATE INDEX "et_events_issue_ts_idx" ON "et_events" USING btree ("issue_id","ts");--> statement-breakpoint
CREATE INDEX "et_events_ts_idx" ON "et_events" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "et_fingerprints_issue_idx" ON "et_fingerprints" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "et_issue_users_issue_idx" ON "et_issue_users" USING btree ("issue_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "et_issues_seen_idx" ON "et_issues" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "et_issues_service_idx" ON "et_issues" USING btree ("service","last_seen_at");--> statement-breakpoint
CREATE INDEX "et_issues_merged_idx" ON "et_issues" USING btree ("merged_into_id");--> statement-breakpoint
CREATE INDEX "et_releases_seen_idx" ON "et_releases" USING btree ("first_seen_at");--> statement-breakpoint
CREATE INDEX "et_session_users_seen_idx" ON "et_session_users" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "et_sessions_ts_idx" ON "et_sessions" USING btree ("ts");--> statement-breakpoint
CREATE UNIQUE INDEX "et_source_maps_file_idx" ON "et_source_maps" USING btree ("service","release","file");--> statement-breakpoint
CREATE INDEX "et_stats_issue_ts_idx" ON "et_stats" USING btree ("issue_id","ts");--> statement-breakpoint
CREATE INDEX "et_stats_ts_idx" ON "et_stats" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "explorer_history_user_idx" ON "explorer_history" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "explorer_queries_owner_idx" ON "explorer_queries" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "explorer_reference_tables_name_idx" ON "explorer_reference_tables" USING btree ("schema","name");--> statement-breakpoint
CREATE INDEX "explorer_report_runs_report_idx" ON "explorer_report_runs" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "feature_flags_key_idx" ON "feature_flags" USING btree ("key");--> statement-breakpoint
CREATE INDEX "flag_changes_flag_idx" ON "flag_changes" USING btree ("flag_key","created_at");--> statement-breakpoint
CREATE INDEX "flag_changes_status_idx" ON "flag_changes" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "flag_code_refs_flag_idx" ON "flag_code_refs" USING btree ("flag_key");--> statement-breakpoint
CREATE INDEX "flag_code_refs_repo_idx" ON "flag_code_refs" USING btree ("repository","branch");--> statement-breakpoint
CREATE INDEX "flag_experiments_flag_idx" ON "flag_experiments" USING btree ("flag_id");--> statement-breakpoint
CREATE INDEX "flag_exposures_minute_idx" ON "flag_exposures" USING btree ("minute");--> statement-breakpoint
CREATE INDEX "flag_rollouts_flag_idx" ON "flag_rollouts" USING btree ("flag_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "flag_rollouts_active_idx" ON "flag_rollouts" USING btree ("flag_id","env_key") WHERE status in ('running', 'paused');--> statement-breakpoint
CREATE UNIQUE INDEX "flag_sdk_keys_hash_idx" ON "flag_sdk_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "flag_segments_key_idx" ON "flag_segments" USING btree ("key");--> statement-breakpoint
CREATE INDEX "flag_track_events_name_idx" ON "flag_track_events" USING btree ("env_key","name","ts");--> statement-breakpoint
CREATE INDEX "fleet_agents_kind_idx" ON "fleet_agents" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "fleet_agents_last_seen_idx" ON "fleet_agents" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "fleet_agents_instance_uid_idx" ON "fleet_agents" USING btree ("instance_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "fleet_config_versions_config_version_idx" ON "fleet_config_versions" USING btree ("config_id","version");--> statement-breakpoint
CREATE INDEX "fleet_events_at_idx" ON "fleet_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "fleet_events_agent_idx" ON "fleet_events" USING btree ("agent_id","at");--> statement-breakpoint
CREATE INDEX "fleet_events_rollout_idx" ON "fleet_events" USING btree ("rollout_id","at");--> statement-breakpoint
CREATE INDEX "fleet_rollout_targets_agent_idx" ON "fleet_rollout_targets" USING btree ("agent_id");--> statement-breakpoint
CREATE INDEX "fleet_rollouts_status_idx" ON "fleet_rollouts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "fleet_rollouts_config_idx" ON "fleet_rollouts" USING btree ("config_id");--> statement-breakpoint
CREATE UNIQUE INDEX "genmetric_definitions_name_uniq" ON "genmetric_definitions" USING btree ("name") WHERE deleted_at is null;--> statement-breakpoint
CREATE INDEX "genmetric_definitions_name_idx" ON "genmetric_definitions" USING btree ("name");--> statement-breakpoint
CREATE INDEX "genmetric_definitions_backfill_idx" ON "genmetric_definitions" USING btree ("backfill_state") WHERE backfill_state in ('pending', 'running');--> statement-breakpoint
CREATE INDEX "genmetric_rum_claims_created_idx" ON "genmetric_rum_claims" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "genmetric_series_seq_idx" ON "genmetric_series" USING btree ("definition_id","version","hour","seq");--> statement-breakpoint
CREATE INDEX "genmetric_series_hour_idx" ON "genmetric_series" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "genmetric_usage_hour_idx" ON "genmetric_usage" USING btree ("hour");--> statement-breakpoint
CREATE UNIQUE INDEX "gitops_bindings_resource_idx" ON "gitops_bindings" USING btree ("kind","resource_id");--> statement-breakpoint
CREATE INDEX "gitops_bindings_source_idx" ON "gitops_bindings" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "gitops_plans_source_idx" ON "gitops_plans" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE INDEX "gitops_plans_created_idx" ON "gitops_plans" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "gpu_devices_host_idx" ON "gpu_devices" USING btree ("host");--> statement-breakpoint
CREATE INDEX "gpu_devices_seen_idx" ON "gpu_devices" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "gpu_health_events_open_idx" ON "gpu_health_events" USING btree ("gpu_uuid","rule") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "gpu_health_events_seen_idx" ON "gpu_health_events" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "gpu_processes_host_idx" ON "gpu_processes" USING btree ("host");--> statement-breakpoint
CREATE INDEX "gpu_usage_bucket_idx" ON "gpu_usage" USING btree ("bucket");--> statement-breakpoint
CREATE INDEX "hosts_last_seen_idx" ON "hosts" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "incident_alerts_alert_idx" ON "incident_alerts" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "incident_monitors_monitor_idx" ON "incident_monitors" USING btree ("monitor_id");--> statement-breakpoint
CREATE INDEX "incident_responders_incident_idx" ON "incident_responders" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_responders_alert_idx" ON "incident_responders" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "incident_tasks_incident_idx" ON "incident_tasks" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE INDEX "incident_tasks_assignee_idx" ON "incident_tasks" USING btree ("assignee_id");--> statement-breakpoint
CREATE INDEX "incident_timeline_incident_idx" ON "incident_timeline" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_timeline_key_idx" ON "incident_timeline" USING btree ("incident_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "ingest_pipeline_versions_uq" ON "ingest_pipeline_versions" USING btree ("pipeline_id","version");--> statement-breakpoint
CREATE INDEX "ingest_pipelines_signal_idx" ON "ingest_pipelines" USING btree ("signal","position");--> statement-breakpoint
CREATE INDEX "ingest_quota_usage_day_idx" ON "ingest_quota_usage" USING btree ("day");--> statement-breakpoint
CREATE UNIQUE INDEX "insights_active_key_idx" ON "insights" USING btree ("key") WHERE active;--> statement-breakpoint
CREATE INDEX "insights_started_idx" ON "insights" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "insights_service_idx" ON "insights" USING btree ("service","started_at");--> statement-breakpoint
CREATE INDEX "insights_story_idx" ON "insights" USING btree ("story_id");--> statement-breakpoint
CREATE INDEX "insights_updated_idx" ON "insights" USING btree ("updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "k8s_manifests_key_idx" ON "k8s_manifests" USING btree ("cluster","kind","namespace","name");--> statement-breakpoint
CREATE INDEX "k8s_manifests_deleted_idx" ON "k8s_manifests" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "k8s_objects_key_idx" ON "k8s_objects" USING btree ("cluster","kind","namespace","name");--> statement-breakpoint
CREATE INDEX "k8s_objects_node_idx" ON "k8s_objects" USING btree ("cluster","node");--> statement-breakpoint
CREATE INDEX "k8s_objects_workload_idx" ON "k8s_objects" USING btree ("cluster","workload_kind","workload_name");--> statement-breakpoint
CREATE INDEX "k8s_objects_deleted_idx" ON "k8s_objects" USING btree ("deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "llm_evaluations_key" ON "llm_evaluations" USING btree ("trace_id","span_id","label");--> statement-breakpoint
CREATE INDEX "llm_evaluations_ts_idx" ON "llm_evaluations" USING btree ("timestamp");--> statement-breakpoint
CREATE INDEX "llm_evaluations_label_ts_idx" ON "llm_evaluations" USING btree ("label","timestamp");--> statement-breakpoint
CREATE UNIQUE INDEX "llm_model_prices_key" ON "llm_model_prices" USING btree ("provider","pattern");--> statement-breakpoint
CREATE INDEX "llm_span_content_start_idx" ON "llm_span_content" USING btree ("start_time");--> statement-breakpoint
CREATE INDEX "llm_spans_start_idx" ON "llm_spans" USING btree ("start_time");--> statement-breakpoint
CREATE INDEX "llm_spans_app_start_idx" ON "llm_spans" USING btree ("ml_app","start_time");--> statement-breakpoint
CREATE INDEX "llm_spans_model_start_idx" ON "llm_spans" USING btree ("model","start_time");--> statement-breakpoint
CREATE INDEX "llm_spans_session_idx" ON "llm_spans" USING btree ("session_id","start_time") WHERE session_id is not null;--> statement-breakpoint
CREATE INDEX "llm_spans_template_idx" ON "llm_spans" USING btree ("template_id","start_time") WHERE template_id is not null;--> statement-breakpoint
CREATE INDEX "llm_spans_ingested_idx" ON "llm_spans" USING btree ("ingested_at");--> statement-breakpoint
CREATE INDEX "llm_traces_start_idx" ON "llm_traces" USING btree ("start_time");--> statement-breakpoint
CREATE INDEX "llm_traces_app_start_idx" ON "llm_traces" USING btree ("ml_app","start_time");--> statement-breakpoint
CREATE INDEX "llm_traces_session_idx" ON "llm_traces" USING btree ("session_id","start_time") WHERE session_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "load_test_runs_number_key" ON "load_test_runs" USING btree ("test_id","number");--> statement-breakpoint
CREATE INDEX "load_test_runs_test_created_idx" ON "load_test_runs" USING btree ("test_id","created_at");--> statement-breakpoint
CREATE INDEX "load_test_runs_status_idx" ON "load_test_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "load_test_runs_created_idx" ON "load_test_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "load_tests_next_run_idx" ON "load_tests" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "log_rehydrations_status_idx" ON "log_rehydrations" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "logs_ts_idx" ON "logs" USING btree ("ts","id","status");--> statement-breakpoint
CREATE INDEX "logs_service_ts_idx" ON "logs" USING btree ("service","ts","status");--> statement-breakpoint
CREATE INDEX "logs_host_ts_idx" ON "logs" USING btree ("host","ts");--> statement-breakpoint
CREATE INDEX "logs_trace_idx" ON "logs" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "logs_fingerprint_ts_idx" ON "logs" USING btree ("fingerprint","ts");--> statement-breakpoint
CREATE INDEX "logs_search_idx" ON "logs" USING gin ("search");--> statement-breakpoint
CREATE INDEX "metric_cardinality_daily_metric_idx" ON "metric_cardinality_daily" USING btree ("metric","day");--> statement-breakpoint
CREATE INDEX "metric_points_ts_idx" ON "metric_points" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "metric_query_usage_metric_idx" ON "metric_query_usage" USING btree ("metric");--> statement-breakpoint
CREATE INDEX "metric_rollups_ts_idx" ON "metric_rollups" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "metric_series_name_idx" ON "metric_series" USING btree ("name","last_seen_at");--> statement-breakpoint
CREATE INDEX "metric_series_host_idx" ON "metric_series" USING btree ("host");--> statement-breakpoint
CREATE INDEX "metric_series_seen_idx" ON "metric_series" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "metric_series_caps_target_idx" ON "metric_series_caps" USING btree ("scope","target");--> statement-breakpoint
CREATE INDEX "mobile_app_starts_app_ts_idx" ON "mobile_app_starts" USING btree ("app_id","ts");--> statement-breakpoint
CREATE INDEX "mobile_crashes_app_ts_idx" ON "mobile_crashes" USING btree ("app_id","ts");--> statement-breakpoint
CREATE INDEX "mobile_crashes_issue_ts_idx" ON "mobile_crashes" USING btree ("issue_id","ts");--> statement-breakpoint
CREATE INDEX "mobile_crashes_unsymbolicated_idx" ON "mobile_crashes" USING btree ("app_id","symbolication") WHERE symbolication in ('missing', 'partial');--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_crashes_event_uniq" ON "mobile_crashes" USING btree ("app_id","event_id") WHERE event_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "mobile_issues_fp_idx" ON "mobile_issues" USING btree ("app_id","fingerprint");--> statement-breakpoint
CREATE INDEX "mobile_issues_seen_idx" ON "mobile_issues" USING btree ("app_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "mobile_monitors_app_idx" ON "mobile_monitors" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "mobile_sessions_app_started_idx" ON "mobile_sessions" USING btree ("app_id","started_at");--> statement-breakpoint
CREATE INDEX "mobile_sessions_app_version_idx" ON "mobile_sessions" USING btree ("app_id","version","started_at");--> statement-breakpoint
CREATE INDEX "mobile_symbol_files_debug_idx" ON "mobile_symbol_files" USING btree ("kind","debug_id");--> statement-breakpoint
CREATE INDEX "mobile_symbol_files_version_idx" ON "mobile_symbol_files" USING btree ("kind","service","version");--> statement-breakpoint
CREATE INDEX "mobile_views_app_ts_idx" ON "mobile_views" USING btree ("app_id","ts");--> statement-breakpoint
CREATE INDEX "network_devices_next_poll_idx" ON "network_devices" USING btree ("next_poll_at");--> statement-breakpoint
CREATE INDEX "network_flow_interfaces_ts_idx" ON "network_flow_interfaces" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "network_flow_interfaces_hourly_ts_idx" ON "network_flow_interfaces_hourly" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "network_flows_ts_idx" ON "network_flows" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "network_flows_hourly_ts_idx" ON "network_flows_hourly" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "network_path_runs_test_idx" ON "network_path_runs" USING btree ("test_id","ts");--> statement-breakpoint
CREATE INDEX "network_path_tests_next_run_idx" ON "network_path_tests" USING btree ("next_run_at");--> statement-breakpoint
CREATE INDEX "network_traps_received_idx" ON "network_traps" USING btree ("received_at");--> statement-breakpoint
CREATE INDEX "network_traps_device_idx" ON "network_traps" USING btree ("device_id","received_at");--> statement-breakpoint
CREATE INDEX "notebook_comments_notebook_idx" ON "notebook_comments" USING btree ("notebook_id","created_at");--> statement-breakpoint
CREATE INDEX "notebook_reports_next_idx" ON "notebook_reports" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "notebook_shares_notebook_idx" ON "notebook_shares" USING btree ("notebook_id");--> statement-breakpoint
CREATE INDEX "notebook_views_user_idx" ON "notebook_views" USING btree ("user_id","viewed_at");--> statement-breakpoint
CREATE INDEX "notebooks_updated_idx" ON "notebooks" USING btree ("is_template","updated_at");--> statement-breakpoint
CREATE INDEX "notebooks_service_idx" ON "notebooks" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "notebooks_alert_idx" ON "notebooks" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "notebooks_incident_idx" ON "notebooks" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "notify_deliveries_channel_idx" ON "notify_deliveries" USING btree ("channel_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "notify_deliveries_notification_idx" ON "notify_deliveries" USING btree ("notification_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oncall_coverage_gaps_start_idx" ON "oncall_coverage_gaps" USING btree ("schedule_id","start_at");--> statement-breakpoint
CREATE UNIQUE INDEX "oncall_handoffs_boundary_idx" ON "oncall_handoffs" USING btree ("schedule_id","boundary_at");--> statement-breakpoint
CREATE INDEX "oncall_handoffs_at_idx" ON "oncall_handoffs" USING btree ("boundary_at");--> statement-breakpoint
CREATE UNIQUE INDEX "oncall_holidays_day_idx" ON "oncall_holidays" USING btree ("calendar","date");--> statement-breakpoint
CREATE INDEX "oncall_swaps_schedule_idx" ON "oncall_swaps" USING btree ("schedule_id","status");--> statement-breakpoint
CREATE INDEX "oncall_swaps_status_idx" ON "oncall_swaps" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "oncall_time_off_user_idx" ON "oncall_time_off" USING btree ("user_id","end_at");--> statement-breakpoint
CREATE INDEX "paging_alert_state_parent_idx" ON "paging_alert_state" USING btree ("parent_alert_id");--> statement-breakpoint
CREATE INDEX "paging_canary_runs_canary_idx" ON "paging_canary_runs" USING btree ("canary_id","started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "paging_identities_external_idx" ON "paging_identities" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "paging_receipts_provider_idx" ON "paging_receipts" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "paging_receipts_alert_idx" ON "paging_receipts" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "paging_receipts_notification_idx" ON "paging_receipts" USING btree ("notification_id");--> statement-breakpoint
CREATE INDEX "paging_rules_scope_idx" ON "paging_rules" USING btree ("service_id","position");--> statement-breakpoint
CREATE INDEX "paging_sms_codes_cm_idx" ON "paging_sms_codes" USING btree ("contact_method_id","code");--> statement-breakpoint
CREATE INDEX "paging_verifications_cm_idx" ON "paging_verifications" USING btree ("contact_method_id","created_at");--> statement-breakpoint
CREATE INDEX "pipeline_archive_files_range_idx" ON "pipeline_archive_files" USING btree ("destination_id","min_ts","max_ts");--> statement-breakpoint
CREATE INDEX "platform_drains_platform_idx" ON "platform_drains" USING btree ("platform");--> statement-breakpoint
CREATE INDEX "plugin_logs_plugin_time_idx" ON "plugin_logs" USING btree ("plugin_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "plugin_versions_plugin_version_uq" ON "plugin_versions" USING btree ("plugin_id","version");--> statement-breakpoint
CREATE INDEX "posture_finding_events_finding_idx" ON "posture_finding_events" USING btree ("finding_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "posture_findings_rule_resource_idx" ON "posture_findings" USING btree ("rule_id","resource_id");--> statement-breakpoint
CREATE INDEX "posture_findings_status_idx" ON "posture_findings" USING btree ("status","severity");--> statement-breakpoint
CREATE INDEX "posture_findings_account_idx" ON "posture_findings" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "posture_findings_resource_idx" ON "posture_findings" USING btree ("resource_id");--> statement-breakpoint
CREATE INDEX "posture_iac_scans_created_idx" ON "posture_iac_scans" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "posture_resources_account_rid_idx" ON "posture_resources" USING btree ("account_id","resource_id");--> statement-breakpoint
CREATE INDEX "posture_resources_type_idx" ON "posture_resources" USING btree ("type");--> statement-breakpoint
CREATE INDEX "posture_scans_account_idx" ON "posture_scans" USING btree ("account_id","started_at");--> statement-breakpoint
CREATE INDEX "posture_snapshots_resource_idx" ON "posture_snapshots" USING btree ("resource_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "profile_frames_hash_idx" ON "profile_frames" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "profile_frames_seen_idx" ON "profile_frames" USING btree ("seen_day");--> statement-breakpoint
CREATE INDEX "profile_rollups_bucket_idx" ON "profile_rollups" USING btree ("bucket");--> statement-breakpoint
CREATE INDEX "profile_span_samples_span_idx" ON "profile_span_samples" USING btree ("span_id");--> statement-breakpoint
CREATE INDEX "profile_span_samples_root_idx" ON "profile_span_samples" USING btree ("root_span_id");--> statement-breakpoint
CREATE INDEX "profile_span_samples_endpoint_idx" ON "profile_span_samples" USING btree ("service","endpoint","ts");--> statement-breakpoint
CREATE INDEX "profile_span_samples_profile_idx" ON "profile_span_samples" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX "profile_span_samples_ts_idx" ON "profile_span_samples" USING btree ("ts");--> statement-breakpoint
CREATE UNIQUE INDEX "profile_stacks_hash_idx" ON "profile_stacks" USING btree ("hash");--> statement-breakpoint
CREATE INDEX "profile_stacks_seen_idx" ON "profile_stacks" USING btree ("seen_day");--> statement-breakpoint
CREATE INDEX "profiles_service_type_start_idx" ON "profiles" USING btree ("service","type","start");--> statement-breakpoint
CREATE INDEX "profiles_start_idx" ON "profiles" USING btree ("start");--> statement-breakpoint
CREATE INDEX "profiles_upload_idx" ON "profiles" USING btree ("upload_id");--> statement-breakpoint
CREATE INDEX "profiles_pending_rollup_idx" ON "profiles" USING btree ("start") WHERE not rolled_up;--> statement-breakpoint
CREATE INDEX "replay_interactions_route_idx" ON "replay_interactions" USING btree ("app_id","route","ts");--> statement-breakpoint
CREATE INDEX "replay_interactions_session_idx" ON "replay_interactions" USING btree ("app_id","session_id");--> statement-breakpoint
CREATE INDEX "replay_interactions_ts_idx" ON "replay_interactions" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "replay_segments_session_idx" ON "replay_segments" USING btree ("app_id","session_id","start_at");--> statement-breakpoint
CREATE INDEX "replay_segments_start_idx" ON "replay_segments" USING btree ("start_at");--> statement-breakpoint
CREATE INDEX "replay_sessions_started_idx" ON "replay_sessions" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "replay_sessions_app_started_idx" ON "replay_sessions" USING btree ("app_id","started_at");--> statement-breakpoint
CREATE INDEX "replay_sessions_ended_idx" ON "replay_sessions" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "rightsizing_changes_key_idx" ON "rightsizing_changes" USING btree ("key","applied_at");--> statement-breakpoint
CREATE INDEX "rightsizing_changes_verify_idx" ON "rightsizing_changes" USING btree ("verify_status","verify_until");--> statement-breakpoint
CREATE UNIQUE INDEX "rightsizing_nodes_key_idx" ON "rightsizing_nodes" USING btree ("cluster","name");--> statement-breakpoint
CREATE UNIQUE INDEX "rightsizing_recommendations_key_idx" ON "rightsizing_recommendations" USING btree ("key");--> statement-breakpoint
CREATE INDEX "rightsizing_recommendations_savings_idx" ON "rightsizing_recommendations" USING btree ("savings");--> statement-breakpoint
CREATE INDEX "rightsizing_runs_started_idx" ON "rightsizing_runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "rightsizing_snapshots_kind_idx" ON "rightsizing_snapshots" USING btree ("kind","created_at");--> statement-breakpoint
CREATE INDEX "rpa_approvals_status_idx" ON "rpa_approvals" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "rpa_approvals_run_idx" ON "rpa_approvals" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rpa_bot_versions_key" ON "rpa_bot_versions" USING btree ("bot_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "rpa_dataset_rows_key" ON "rpa_dataset_rows" USING btree ("dataset_id","key");--> statement-breakpoint
CREATE INDEX "rpa_dataset_rows_ds_idx" ON "rpa_dataset_rows" USING btree ("dataset_id","id");--> statement-breakpoint
CREATE INDEX "rpa_files_run_idx" ON "rpa_files" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "rpa_files_bot_idx" ON "rpa_files" USING btree ("bot_id","kind");--> statement-breakpoint
CREATE INDEX "rpa_queue_items_pick_idx" ON "rpa_queue_items" USING btree ("queue_id","status","priority","created_at");--> statement-breakpoint
CREATE INDEX "rpa_run_logs_run_idx" ON "rpa_run_logs" USING btree ("run_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "rpa_run_steps_key" ON "rpa_run_steps" USING btree ("run_id","segment","seq");--> statement-breakpoint
CREATE INDEX "rpa_run_steps_step_idx" ON "rpa_run_steps" USING btree ("step_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rpa_runs_number_key" ON "rpa_runs" USING btree ("bot_id","number");--> statement-breakpoint
CREATE INDEX "rpa_runs_status_idx" ON "rpa_runs" USING btree ("status","priority","queued_at");--> statement-breakpoint
CREATE INDEX "rpa_runs_bot_idx" ON "rpa_runs" USING btree ("bot_id","queued_at");--> statement-breakpoint
CREATE INDEX "rpa_runs_finished_idx" ON "rpa_runs" USING btree ("finished_at");--> statement-breakpoint
CREATE INDEX "rpa_triggers_due_idx" ON "rpa_triggers" USING btree ("type","enabled","next_run_at");--> statement-breakpoint
CREATE INDEX "rpa_triggers_bot_idx" ON "rpa_triggers" USING btree ("bot_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rum_error_issues_fp_idx" ON "rum_error_issues" USING btree ("app_id","fingerprint");--> statement-breakpoint
CREATE INDEX "rum_error_issues_seen_idx" ON "rum_error_issues" USING btree ("last_seen_at");--> statement-breakpoint
CREATE INDEX "rum_events_app_type_ts_idx" ON "rum_events" USING btree ("app_id","type","ts");--> statement-breakpoint
CREATE INDEX "rum_events_type_ts_idx" ON "rum_events" USING btree ("type","ts");--> statement-breakpoint
CREATE INDEX "rum_events_session_idx" ON "rum_events" USING btree ("app_id","session_id","ts");--> statement-breakpoint
CREATE INDEX "rum_events_fingerprint_idx" ON "rum_events" USING btree ("fingerprint","ts") WHERE fingerprint is not null;--> statement-breakpoint
CREATE INDEX "rum_events_trace_idx" ON "rum_events" USING btree ("trace_id") WHERE trace_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "rum_events_view_uniq" ON "rum_events" USING btree ("app_id","view_id") WHERE type = 'view';--> statement-breakpoint
CREATE INDEX "rum_sessions_app_started_idx" ON "rum_sessions" USING btree ("app_id","started_at");--> statement-breakpoint
CREATE INDEX "rum_sessions_started_idx" ON "rum_sessions" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "rum_sessions_seen_idx" ON "rum_sessions" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sampling_rates_key" ON "sampling_rates" USING btree ("service","env");--> statement-breakpoint
CREATE INDEX "sampling_rules_priority_idx" ON "sampling_rules" USING btree ("priority");--> statement-breakpoint
CREATE UNIQUE INDEX "sampling_stats_key" ON "sampling_stats" USING btree ("ts","service","env","mechanism");--> statement-breakpoint
CREATE INDEX "sampling_stats_ts_idx" ON "sampling_stats" USING btree ("ts");--> statement-breakpoint
CREATE INDEX "sds_findings_rule_idx" ON "sds_findings" USING btree ("rule_id","hour");--> statement-breakpoint
CREATE UNIQUE INDEX "search_favorites_user_url_idx" ON "search_favorites" USING btree ("user_id","url");--> statement-breakpoint
CREATE INDEX "search_queries_created_idx" ON "search_queries" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "search_recents_user_url_idx" ON "search_recents" USING btree ("user_id","url");--> statement-breakpoint
CREATE INDEX "search_recents_user_visited_idx" ON "search_recents" USING btree ("user_id","visited_at");--> statement-breakpoint
CREATE INDEX "search_saved_views_page_idx" ON "search_saved_views" USING btree ("page");--> statement-breakpoint
CREATE INDEX "search_saved_views_owner_idx" ON "search_saved_views" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "service_definitions_oncall_idx" ON "service_definitions" USING btree ("oncall_service_id");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "siem_intel_indicators_value_idx" ON "siem_intel_indicators" USING btree ("value");--> statement-breakpoint
CREATE INDEX "siem_rule_state_updated_idx" ON "siem_rule_state" USING btree ("rule_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "siem_rules_key_idx" ON "siem_rules" USING btree ("key");--> statement-breakpoint
CREATE INDEX "siem_rules_enabled_idx" ON "siem_rules" USING btree ("enabled");--> statement-breakpoint
CREATE INDEX "siem_signal_entities_value_idx" ON "siem_signal_entities" USING btree ("type","value");--> statement-breakpoint
CREATE INDEX "siem_signal_events_signal_idx" ON "siem_signal_events" USING btree ("signal_id","id");--> statement-breakpoint
CREATE INDEX "siem_signals_last_seen_idx" ON "siem_signals" USING btree ("last_seen");--> statement-breakpoint
CREATE INDEX "siem_signals_status_idx" ON "siem_signals" USING btree ("status","last_seen");--> statement-breakpoint
CREATE INDEX "siem_signals_rule_idx" ON "siem_signals" USING btree ("rule_id","suppress_key","last_seen");--> statement-breakpoint
CREATE INDEX "slo_corrections_slo_idx" ON "slo_corrections" USING btree ("slo_id");--> statement-breakpoint
CREATE INDEX "slo_events_slo_ts_idx" ON "slo_events" USING btree ("slo_id","ts");--> statement-breakpoint
CREATE INDEX "slo_freezes_active_idx" ON "slo_freezes" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "slo_freezes_slo_idx" ON "slo_freezes" USING btree ("slo_id");--> statement-breakpoint
CREATE INDEX "slo_report_runs_report_idx" ON "slo_report_runs" USING btree ("report_id","created_at");--> statement-breakpoint
CREATE INDEX "slo_sli_points_slo_ts_idx" ON "slo_sli_points" USING btree ("slo_id","ts");--> statement-breakpoint
CREATE INDEX "spans_start_idx" ON "spans" USING btree ("start_time");--> statement-breakpoint
CREATE INDEX "spans_service_start_idx" ON "spans" USING btree ("service","start_time");--> statement-breakpoint
CREATE INDEX "spans_entry_idx" ON "spans" USING btree ("service","start_time") WHERE is_entry;--> statement-breakpoint
CREATE INDEX "spans_resource_idx" ON "spans" USING btree ("service","resource","start_time","duration_ms") WHERE is_entry;--> statement-breakpoint
CREATE INDEX "spans_error_idx" ON "spans" USING btree ("start_time") WHERE status = 'error';--> statement-breakpoint
CREATE INDEX "spans_error_fp_idx" ON "spans" USING btree ("error_fingerprint","start_time") WHERE error_fingerprint is not null;--> statement-breakpoint
CREATE INDEX "sso_identities_user_idx" ON "sso_identities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "status_page_deliveries_queue_idx" ON "status_page_deliveries" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "status_page_deliveries_page_idx" ON "status_page_deliveries" USING btree ("status_page_id","created_at");--> statement-breakpoint
CREATE INDEX "status_page_deliveries_subscriber_idx" ON "status_page_deliveries" USING btree ("subscriber_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_events_dedup_idx" ON "status_page_events" USING btree ("status_page_id","dedup_key");--> statement-breakpoint
CREATE INDEX "status_page_events_time_idx" ON "status_page_events" USING btree ("status_page_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_subscribers_target_idx" ON "status_page_subscribers" USING btree ("status_page_id","type","target");--> statement-breakpoint
CREATE UNIQUE INDEX "status_page_subscribers_token_idx" ON "status_page_subscribers" USING btree ("token");--> statement-breakpoint
CREATE INDEX "status_page_subscribers_status_idx" ON "status_page_subscribers" USING btree ("status_page_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "synthetic_baselines_key_idx" ON "synthetic_baselines" USING btree ("test_id","name","device");--> statement-breakpoint
CREATE INDEX "synthetic_batches_time_idx" ON "synthetic_batches" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "synthetic_runs_test_time_idx" ON "synthetic_runs" USING btree ("test_id","created_at");--> statement-breakpoint
CREATE INDEX "synthetic_runs_batch_idx" ON "synthetic_runs" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "synthetic_runs_time_idx" ON "synthetic_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "team_members_user_idx" ON "team_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "team_resources_team_idx" ON "team_resources" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX "usage_events_created_idx" ON "usage_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "usage_hourly_product_hour_idx" ON "usage_hourly" USING btree ("product","hour");--> statement-breakpoint
CREATE INDEX "usage_hourly_hour_idx" ON "usage_hourly" USING btree ("hour");--> statement-breakpoint
CREATE INDEX "usage_monthly_product_idx" ON "usage_monthly" USING btree ("product","month");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_approvals_step_idx" ON "workflow_approvals" USING btree ("run_id","path");--> statement-breakpoint
CREATE INDEX "workflow_approvals_status_idx" ON "workflow_approvals" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_events_key_idx" ON "workflow_events" USING btree ("key");--> statement-breakpoint
CREATE INDEX "workflow_events_status_idx" ON "workflow_events" USING btree ("status","id");--> statement-breakpoint
CREATE INDEX "workflow_events_created_idx" ON "workflow_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_workflow_idx" ON "workflow_runs" USING btree ("workflow_id","created_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_status_idx" ON "workflow_runs" USING btree ("status","wake_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_created_idx" ON "workflow_runs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "workflow_runs_alert_idx" ON "workflow_runs" USING btree ("alert_id");--> statement-breakpoint
CREATE INDEX "workflow_runs_incident_idx" ON "workflow_runs" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_trigger_idx" ON "workflow_runs" USING btree ("workflow_id","trigger_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_steps_path_idx" ON "workflow_steps" USING btree ("run_id","path");--> statement-breakpoint
CREATE INDEX "workflows_trigger_idx" ON "workflows" USING btree ("trigger_type","enabled");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_webhook_idx" ON "workflows" USING btree ("webhook_token");--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_commander_id_users_id_fk" FOREIGN KEY ("commander_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedule_overrides" ADD CONSTRAINT "schedule_overrides_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_custom_role_id_custom_roles_id_fk" FOREIGN KEY ("custom_role_id") REFERENCES "public"."custom_roles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_previous_hash_idx" ON "api_keys" USING btree ("previous_key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "incidents_number_idx" ON "incidents" USING btree ("number");--> statement-breakpoint
CREATE INDEX "incidents_state_idx" ON "incidents" USING btree ("state","created_at");--> statement-breakpoint
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_custom_domain_unique" UNIQUE("custom_domain");