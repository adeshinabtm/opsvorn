-- The product was developed under the name Vigil. Columns, defaults and saved definitions take its current
-- name; telemetry and history keep what was recorded.
ALTER TABLE "cost_anomalies" RENAME COLUMN "vigil_service_id" TO "opsvorn_service_id";--> statement-breakpoint
ALTER TABLE "cost_anomalies" RENAME CONSTRAINT "cost_anomalies_vigil_service_id_services_id_fk" TO "cost_anomalies_opsvorn_service_id_services_id_fk";--> statement-breakpoint
ALTER TABLE "case_comments" ALTER COLUMN "source" SET DEFAULT 'opsvorn';--> statement-breakpoint
ALTER TABLE "codesec_findings" ALTER COLUMN "tool" SET DEFAULT 'opsvorn';--> statement-breakpoint
ALTER TABLE "codesec_scans" ALTER COLUMN "tool" SET DEFAULT 'opsvorn';--> statement-breakpoint
ALTER TABLE "codesec_finding_events" ALTER COLUMN "actor" SET DEFAULT 'Opsvorn';--> statement-breakpoint
ALTER TABLE "et_activity" ALTER COLUMN "actor" SET DEFAULT 'Opsvorn';--> statement-breakpoint
UPDATE "case_comments" SET "source" = 'opsvorn' WHERE "source" = 'vigil';--> statement-breakpoint
UPDATE "codesec_findings" SET "tool" = 'opsvorn' WHERE "tool" = 'vigil';--> statement-breakpoint
UPDATE "codesec_scans" SET "tool" = 'opsvorn' WHERE "tool" = 'vigil';--> statement-breakpoint
UPDATE "codesec_finding_events" SET "actor" = 'Opsvorn' WHERE "actor" = 'Vigil';--> statement-breakpoint
UPDATE "et_activity" SET "actor" = 'Opsvorn' WHERE "actor" = 'Vigil';--> statement-breakpoint
UPDATE "devtools_integrations" SET "secret_source" = 'opsvorn' WHERE "secret_source" = 'vigil';--> statement-breakpoint
UPDATE "hosts" SET "sources" = array_replace("sources", 'vigil-agent', 'opsvorn-agent') WHERE 'vigil-agent' = ANY("sources");--> statement-breakpoint
UPDATE "workflow_steps" SET "action" = 'opsvorn' || substr("action", 6) WHERE "action" LIKE 'vigil.%';--> statement-breakpoint
UPDATE "app_runs" SET "provider" = 'opsvorn' || substr("provider", 6) WHERE "provider" LIKE 'vigil.%';--> statement-breakpoint
UPDATE "app_approvals" SET "provider" = 'opsvorn' || substr("provider", 6) WHERE "provider" LIKE 'vigil.%';--> statement-breakpoint
UPDATE "siem_rules" SET "key" = 'opsvorn' || substr("key", 6) WHERE "builtin" AND "key" LIKE 'vigil-%';--> statement-breakpoint
UPDATE "siem_rules" SET "pack" = 'opsvorn' WHERE "pack" = 'vigil';--> statement-breakpoint
UPDATE "siem_rules" SET "definition" = regexp_replace("definition"::text, '(source:|@)vigil([.-])', '\1opsvorn\2', 'g')::jsonb WHERE "definition"::text ~ '(source:|@)vigil[.-]';--> statement-breakpoint
UPDATE "settings" SET "value" = regexp_replace("value"::text, '"vigil(Prices|InfraFilter)"', '"opsvorn\1"', 'g')::jsonb WHERE "value"::text ~ '"vigil(Prices|InfraFilter)"';--> statement-breakpoint
DO $$
DECLARE
	c record;
BEGIN
	-- Action ids ("vigil.alert.ack"), sources ("vigil") and cost dimensions ("vigil_service").
	FOR c IN
		SELECT table_name AS t, column_name AS n FROM information_schema.columns
		WHERE table_schema = current_schema() AND data_type = 'jsonb' AND table_name IN (
			'app_versions', 'apps', 'cost_alloc_rules', 'cost_budgets', 'cost_unit_metrics', 'dashboard_versions', 'dashboards',
			'monitors', 'notebook_versions', 'notebooks', 'rpa_bot_versions', 'rpa_bots', 'workflow_versions', 'workflows'
		)
	LOOP
		EXECUTE format(
			$sql$UPDATE %1$I SET %2$I = regexp_replace(%2$I::text, '(["''])vigil(\.[a-z]|_service["'']|["''])', '\1opsvorn\2', 'g')::jsonb WHERE %2$I::text ~ '["'']vigil(\.[a-z]|_service["'']|["''])'$sql$,
			c.t, c.n
		);
	END LOOP;
END $$;
