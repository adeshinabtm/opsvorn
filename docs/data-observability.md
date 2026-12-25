# Data observability

Data observability watches the pipelines that move and transform data, and the tables they write.
Airflow, dbt, Spark, Dagster and Flink report their runs through **OpenLineage**, the open standard
for lineage events. Opsvorn turns those events into:

- **jobs and runs** (DAGs and tasks, dbt invocations and models, Spark applications and SQL stages), with retries and parent and child runs;
- **datasets** with their schema, schema history, row counts and data-quality test results;
- a **lineage graph** of jobs and datasets, with column lineage and downstream **impact analysis**;
- **data monitors** that open issues and **page the on-call** through the normal Opsvorn escalation policies.

**Warehouse checks** complement this from the outside. Opsvorn connects read-only to a Postgres-protocol
warehouse, runs scheduled freshness, volume, null-rate and custom SQL checks, and snapshots the
schema of every table.

Pipelines also show up everywhere else in Opsvorn. Every run becomes a span, so a DAG and its tasks
form one trace in APM. Every finished run writes a log line and `data_jobs.*` metrics, failed
pipelines and schema changes become change events, and dataset health feeds the `data_quality.*`
metrics. Dashboards, query monitors and SLOs therefore work on pipeline data with no extra setup.

| Piece | Where |
| --- | --- |
| OpenLineage parsing and normalization (RunEvent, DatasetEvent, JobEvent, facets) | `apps/server/src/telemetry/dataobs/openlineage.ts` |
| Ingest: jobs, runs and run trees, datasets, versions, lineage, column lineage, assertions | `telemetry/dataobs/ingest.ts` |
| dbt artifacts (`run_results.json`, `manifest.json`, `catalog.json`) | `telemetry/dataobs/dbt.ts` |
| Spans, logs, metrics and change events | `telemetry/dataobs/emit.ts`, `hooks.ts` |
| Lineage graph and impact analysis | `telemetry/dataobs/lineage.ts` |
| Data monitors, issues and paging | `telemetry/dataobs/monitors.ts` |
| Warehouse connections, checks, schema snapshots and sample redaction | `telemetry/dataobs/warehouse.ts` |
| Read models (overview, jobs, runs, Gantt, datasets, failures) | `telemetry/dataobs/queries.ts` |
| Background loops and retention | `telemetry/dataobs/runtime.ts` |
| Sample event builders (tests and the demo) | `telemetry/dataobs/sample.ts` |
| HTTP API (`/api/v1/data/*`) and intake (`POST /api/v1/lineage`, `POST /api/v1/data/dbt/runs`) | `apps/server/src/api/dataobs.ts` |
| Types and helpers shared with the web UI (`@shared/dataobs`) | `apps/server/src/shared/dataobs.ts` |
| Web UI (`/data-observability/*`) | `apps/web/src/pages/data-observability/` |
| Dev server with the Acme demo data platform | `apps/server/scripts/dev-dataobs.ts`, `scripts/demo-dataobs.ts` |
| Tests | `apps/server/test/dataobs-*.test.ts` |

## Quick start

1. Create an ingest key (`vgi_…`) in **Data sources → Keys**. Use one key per pipeline platform so
   you can rotate them independently.
2. Open **Data observability → Setup**, pick your tool and copy its configuration. The snippets
   below are the same ones, with your URL filled in.
3. Run a pipeline. Its jobs, runs and datasets appear within seconds, and the Setup page lists every
   producer that has reported.
4. Open **Monitors** and add monitors from the templates: *Pipeline failed*, *Pipeline late*, *Run
   much slower than usual*, *Table not updated in 24 hours*, and so on. Pick the service whose
   escalation policy should be paged.
5. Optionally add a **warehouse connection** under **Warehouses** to snapshot schemas and run SQL
   checks.

## Sending lineage

### The endpoint

```
POST /api/v1/lineage
```

This is the path that the OpenLineage HTTP transport and Marquez use, so an existing OpenLineage
setup only needs a new URL and key.

- **Body:** one event, a JSON array of events, or `{"events": [...]}`, with at most 5,000 events
  per request. Bodies may be compressed with `Content-Encoding: gzip` or `deflate`. The size limits
  are `OPSVORN_INTAKE_MAX_BODY_MB` (16 MB by default) and `OPSVORN_INTAKE_MAX_DECOMPRESSED_MB` (64 MB).
- **Authentication:** an ingest key, or a user API key with the responder role or above. Send it as
  `Authorization: Bearer <key>`, which is what the OpenLineage `api_key` auth type sends, or as an
  `X-Opsvorn-Key` header.
- **Event kinds:** RunEvents (`START`, `RUNNING`, `COMPLETE`, `FAIL`, `ABORT`, `OTHER`), and
  DatasetEvents and JobEvents for static lineage that doesn't come from a run.
- **Retries are safe.** Events are deduplicated by a hash of their content.
- **Reply:** `201 {"accepted", "duplicates", "rejected", "errors"?}`. Invalid events are rejected
  one by one with a reason, and the rest of the batch is kept. When every event is invalid the reply
  is `400`.

### Airflow

Airflow 2.7 and later ship the `apache-airflow-providers-openlineage` provider. Configure its HTTP
transport, then restart the scheduler and workers:

```bash
pip install apache-airflow-providers-openlineage
AIRFLOW__OPENLINEAGE__TRANSPORT='{"type": "http", "url": "https://opsvorn.example.com", "endpoint": "api/v1/lineage", "auth": {"type": "api_key", "apiKey": "vgi_…"}}'
AIRFLOW__OPENLINEAGE__NAMESPACE=airflow-production
```

Each DAG run becomes a pipeline run, with one child run per task instance. Retries are kept as
attempts of the same task. Opsvorn reads the DAG schedule from the `airflow` facets, so *Pipeline
late* monitors work without any extra configuration. Operators that the provider understands, such
as SQL, S3 and BigQuery operators, add their input and output tables to the lineage graph.

### dbt

There are two ways to send dbt runs. Use one of them for a project, not both.

**`dbt-ol`** wraps the dbt command and emits OpenLineage events for every model, seed, snapshot and
test:

```bash
pip install openlineage-dbt
export OPENLINEAGE_URL=https://opsvorn.example.com
export OPENLINEAGE_API_KEY=vgi_…
export OPENLINEAGE_NAMESPACE=dbt-production
dbt-ol build
```

**Artifact upload** sends the files dbt already writes to `target/`, so nothing changes in how dbt
runs. This works well from CI or from the cron job that runs dbt:

```bash
jq -n --slurpfile rr target/run_results.json --slurpfile m target/manifest.json \
  '{run_results: $rr[0], manifest: $m[0]}' \
| gzip | curl -sS -X POST \
  "https://opsvorn.example.com/api/v1/data/dbt/runs?job=analytics&schedule=0%206%20*%20*%20*" \
  -H "Authorization: Bearer vgi_…" \
  -H "Content-Type: application/json" -H "Content-Encoding: gzip" \
  --data-binary @-
```

- The body is `{run_results, manifest, catalog?}`. Add `catalog.json` from `dbt docs generate` to
  get column types.
- **Query parameters:**
  - `job`: the pipeline name (default: the dbt project name);
  - `jobNamespace`: the job namespace (default `dbt`);
  - `namespace`: the dataset namespace, for example `postgres://warehouse:5432`, so models line up
    with tables reported by other tools;
  - `schedule`: a cron expression, for *Pipeline late* monitors.
- **What it creates:** one run for the invocation and one child run per model, seed and snapshot.
  Lineage comes from `depends_on`, row counts from the adapter response, and every test is recorded
  as a data-quality assertion on the dataset it tests.
- **Reply:** `201` with the ingest counts plus `invocationId`, `job`, `runs`, `tests` and
  `failures`.

### Spark

The `openlineage-spark` listener reports every application and SQL execution with its input and
output datasets, column lineage and row counts. It works on Databricks, EMR, Dataproc and plain
`spark-submit`:

```bash
spark-submit \
  --packages io.openlineage:openlineage-spark_2.12:1.23.0 \
  --conf spark.extraListeners=io.openlineage.spark.agent.OpenLineageSparkListener \
  --conf spark.openlineage.transport.type=http \
  --conf spark.openlineage.transport.url=https://opsvorn.example.com \
  --conf spark.openlineage.transport.endpoint=/api/v1/lineage \
  --conf spark.openlineage.transport.auth.type=api_key \
  --conf spark.openlineage.transport.auth.apiKey=vgi_… \
  --conf spark.openlineage.namespace=spark-production \
  job.py
```

The application is the pipeline run, and each SQL execution is a child run.

### Dagster

The `openlineage-dagster` sensor turns Dagster runs and steps into OpenLineage events. It reads the
same environment variables as `dbt-ol`:

```python
# OPENLINEAGE_URL=https://opsvorn.example.com
# OPENLINEAGE_API_KEY=vgi_…
# OPENLINEAGE_NAMESPACE=dagster-production
from dagster import Definitions
from openlineage.dagster.sensor import openlineage_sensor

defs = Definitions(
    jobs=[...],
    sensors=[openlineage_sensor(minimum_interval_seconds=30)],
)
```

### Flink

`openlineage-flink` registers a job listener that reports Flink jobs with their Kafka, Iceberg and
JDBC sources and sinks. Configure the transport in an `openlineage.yml` next to the job, or with the
same environment variables:

```yaml
transport:
  type: http
  url: https://opsvorn.example.com
  endpoint: api/v1/lineage
  auth:
    type: api_key
    apiKey: vgi_…
```

```java
JobListener listener = OpenLineageFlinkJobListener.builder()
    .executionEnvironment(env)
    .jobNamespace("flink-production")
    .build();
env.registerJobListener(listener);
```

Streaming jobs have a run that stays *running*. They appear in lineage and in the job list, and
*Job failed* monitors page when the job fails.

### Any other tool

Anything that can send HTTP can report runs. A minimal pair of events looks like this:

```bash
curl -sS -X POST https://opsvorn.example.com/api/v1/lineage \
  -H "Authorization: Bearer vgi_…" -H "Content-Type: application/json" \
  -d '{
    "eventType": "COMPLETE",
    "eventTime": "2026-12-11T06:12:00Z",
    "producer": "https://example.com/my-loader",
    "schemaURL": "https://openlineage.io/spec/2-0-2/OpenLineage.json#/definitions/RunEvent",
    "run": {"runId": "0193b1f2-8a6e-7c41-9d1e-5f0a3b2c4d5e"},
    "job": {"namespace": "loaders", "name": "load_orders"},
    "inputs": [{"namespace": "s3://acme-landing", "name": "orders/2026-12-11"}],
    "outputs": [{"namespace": "postgres://warehouse:5432", "name": "acme.raw.orders",
      "outputFacets": {"outputStatistics": {"rowCount": 1250}}}]
  }'
```

Send a `START` event with the same `runId` when the job starts, so durations and *Pipeline late*
monitors work.

### Namespaces join the graph

A dataset is identified by its **namespace and name**, as defined by the OpenLineage naming
conventions: `postgres://host:5432` with `database.schema.table`, `s3://bucket` with a path,
`kafka://broker:9092` with a topic, and so on. When Airflow, dbt, Spark and the warehouse connection
use the same namespace for the same table, their lineage joins into one graph. For dbt artifact
uploads, set `namespace`. For warehouse connections, set the connection's *namespace* field, which
defaults to `postgres://<host>:<port>`.

## What Opsvorn reads from events

| Facet | Used for |
| --- | --- |
| `parent` (run) | Run trees: tasks under their DAG run, models under their dbt invocation, SQL executions under their Spark application. A parent that never reports itself is created as a *synthetic* run, which ends when all its children have ended and nothing has happened for 5 minutes. |
| `nominalTime` (run) | The scheduled time of the run, used by *Pipeline late* monitors. |
| `errorMessage` (run) | The error message and stack trace of failed runs. Errors are grouped by a fingerprint so recurring failures are counted together. |
| `processing_engine` (run) | Engine name and version (Airflow, Spark, dbt…), used to detect the integration. |
| `airflow`, `airflowDagRun` (run) | DAG schedule, task upstreams and attempt numbers. |
| `jobType` (job) | Integration, processing type (batch or streaming) and job type (DAG, TASK, MODEL…). |
| `ownership`, `documentation`, `tags` (job and dataset) | Owners, descriptions and tags. You can override them in the UI, and *reset* a field to hand it back to the producer. |
| `sql`, `sourceCode`, `sourceCodeLocation` (job) | The query or code shown on the job page. |
| `schema` (dataset) | Columns and types. Each change is stored as a schema version with the added, removed and retyped columns. |
| `columnLineage` (dataset) | Column-level lineage, shown on the dataset page. |
| `outputStatistics`, `inputStatistics` (dataset) | Row counts and bytes for volume monitors. |
| `dataQualityMetrics` (dataset) | Per-column null counts, distinct counts, min and max for column threshold monitors. |
| `dataQualityAssertions` (dataset) | Test results (Great Expectations, dbt-ol, Soda…) for test monitors. A failed assertion with `severity: warn` is recorded as a warning. |
| `lifecycleStateChange`, `version` (dataset) | Creates, overwrites, alters and drops. |

## Data model

| Table | Holds |
| --- | --- |
| `dataobs_jobs` | One row per job (namespace and name): integration, type, parent job, schedule, owner, tags, SLA and the latest run state. |
| `dataobs_runs` | One row per run: state (`running`, `success`, `failed`, `aborted`, `other`), timing, attempt, parent and root run, error and its fingerprint, trace and span ids. |
| `dataobs_datasets` | One row per dataset (namespace and name): platform, current schema, row count, bytes, owner, tags, last update. |
| `dataobs_dataset_versions` | One row per write: row count, bytes, schema-changed flag, column metrics, the run that wrote it. |
| `dataobs_schema_changes` | Added, removed and retyped columns, with breaking changes flagged. |
| `dataobs_lineage_edges`, `dataobs_column_lineage` | Job → dataset edges (input or output) and column-level lineage. |
| `dataobs_assertions` | dbt tests and data-quality assertions with their outcome. |
| `dataobs_events` | The raw events, kept for 30 days and shown on the run page. |
| `dataobs_monitors`, `dataobs_issues` | Monitor definitions and the issues they open. |
| `dataobs_connections`, `dataobs_checks`, `dataobs_check_results` | Warehouse connections, checks and their results. |

A **write** happens when a run that outputs a dataset completes successfully, or when a DatasetEvent
reports a row count, a version or a lifecycle change. Writes set the dataset's *last updated* time,
which freshness monitors use, and add a dataset version, which volume monitors use.

## Runs as traces, logs, metrics and events

Every finished run is also written to the rest of Opsvorn:

- **A span.** The trace id is derived from the root run, so a whole pipeline is one trace, and each
  run is a span under its parent. The span name is `<integration>.<job type>`, for example
  `airflow.task`, and the resource is the job name. The service is the job namespace, for example
  `airflow-production`, or the integration name when the namespace is a URI. Attributes are under
  `data_job.*`. Failed runs carry `error.type`, `error.message` and `error.stack`.
- **A log line**, such as `Data job daily_orders_etl failed after 14m 2s: …`, with the same trace
  and span ids, so the log and the trace link to each other.
- **Metrics:**

  | Metric | Kind | Tags |
  | --- | --- | --- |
  | `data_jobs.runs` | count | `job`, `namespace`, `integration`, `status` |
  | `data_jobs.run.duration` | gauge (seconds) | the same |
  | `data_quality.row_count` | gauge | `dataset`, `namespace`, `platform` (or the check tags for warehouse checks) |
  | `data_quality.null_rate` | gauge (percent) | the same, plus `column` |
  | `data_quality.freshness_seconds` | gauge (seconds) | the same; written every 5 minutes for every dataset |
  | `data_quality.checks` | count | `check`, `check_type`, `connection`, `status`, and `dataset` |
  | `data_quality.check.value` | gauge | the check tags, for checks without a more specific metric |

- **Change events** for failed or aborted pipelines and for breaking schema changes. These appear
  on the Events page and as markers on dashboards.

The run page shows the run tree as a **Gantt chart**, with attempts, the critical path, and the
inputs and outputs of each run.

## Lineage and impact analysis

**Lineage** (`GET /api/v1/data/lineage`) returns the graph of jobs and datasets around a focus node
up to a depth, or the whole estate when there is no focus. You can filter by name and integration,
and collapse tasks into their pipelines. The UI lays the graph out left to right, colors nodes by
health, and shows column lineage on dataset pages.

**Impact analysis** (`GET /api/v1/data/lineage/impact?node=job:<id>` or `dataset:<id>`) walks
downstream from a failed job or a bad dataset. It returns every dataset and job that would receive
stale or wrong data, how far away each one is, its owner, and whether it already has an open issue.
When a monitor opens an issue, the page includes this impact, for example *Downstream impact:
3 datasets and 2 jobs – analytics.fct_orders, …*, and the owners. The on-call then knows who to
tell before anyone looks at a broken dashboard.

## Data monitors

A data monitor applies one rule to a set of jobs or datasets. Each matching entity is evaluated on
its own, and each entity that breaks the rule gets its own issue. Monitors are evaluated every
60 seconds, and also immediately after new events arrive for the entities they watch.

### Targets

| Field | Meaning |
| --- | --- |
| `kind` | `job` or `dataset`, set by the monitor type. |
| `ids` | Explicit entities. Leave it empty to match every entity that passes the other filters. |
| `pattern` | A glob (`*`, `?`) on the job or dataset name, for example `acme.*` or `*.fct_*`. |
| `integration` | Jobs only: only `airflow`, `dbt`, `spark`, `dagster`, `flink`… |
| `topLevelOnly` | Jobs only: skip tasks and other jobs that have a parent, so a failed DAG pages once rather than once per task. |

### Types and settings

| Type | Alerts when | Settings |
| --- | --- | --- |
| `job_failed` | A run failed or was aborted. Resolves after the next successful run. | `consecutive`: only after N failed runs in a row (default 1). |
| `job_late` | A scheduled run didn't start within the grace period after its expected start, or didn't finish within the SLA. | `cron` and `timezone` (default: the job's schedule, in UTC), `graceMinutes` (default 30), `slaMinutes`, `expectedEveryMinutes` for jobs without a cron. |
| `job_duration` | A run took much longer, or shorter, than usual. The band is the median ± `sensitivity` robust standard deviations (1.4826 × the median absolute deviation) of recent successful runs, and at least ± 10% of the median or 30 seconds. | `sensitivity` (default 3), `minRuns` (default 5), `window` (default 30), `direction` (default `above`). |
| `freshness` | A dataset had no write for longer than `maxHours`. | `maxHours` (default 24). |
| `volume` | The row count of the latest write is outside the band learned from earlier writes (computed like the duration band, with a floor of 10 rows), or outside fixed bounds. | `sensitivity` (default 3), `minRuns` (default 7), `window` (default 30), `direction` (default `both`), `minRows`, `maxRows`. |
| `schema_change` | Columns were removed or changed type. | `includeAdditive` also reports added columns at info severity. `autoResolveHours` (default 24) resolves the issue when there have been no further changes. |
| `dbt_test` | The latest result of a dbt test or data-quality assertion on the dataset is `fail` or `error`. Resolves when it passes again. | `testPattern` (a glob on the test name), `includeWarnings` (also alert on `warn`: dbt tests with `severity: warn`, and OpenLineage assertions that failed with severity `warn`). |
| `column_threshold` | A column metric crossed a threshold. | `column` (an exact column name, case-insensitive; empty checks every column), `metric` (`null_rate`, `null_count`, `distinct_count`, `uniqueness`, `min`, `max`), `op`, `threshold`. |

Jobs and datasets keep their own settings too. A job's schedule, expected cadence and SLA, and the
owner of a job or dataset, can be edited on its page (`PATCH /data/jobs/:id`,
`PATCH /data/datasets/:id`). Monitors use these settings when their own configuration leaves them
out.

### Paging and issues

- **Severity:** `critical`, `high`, `warning` or `info`.
- **Service:** when a monitor has a service, a new issue creates an Opsvorn **alert** on it. The
  service's escalation policy then pages the on-call, with acknowledgement, escalation and
  notification rules, exactly like an uptime monitor. The alert's dedup key is the issue's, so
  repeated findings don't page again.
- **Channels:** `channelIds` also posts the issue to notification channels such as Slack, email or
  webhooks, without paging anyone.
- **One issue per entity and rule.** An issue stays open while the condition holds, counting
  repeats. It resolves automatically when the condition clears, which also resolves the alert. You
  can also resolve it by hand on the Issues page. Deleting or disabling a monitor resolves its
  issues.
- **Page content:** the summary, the details (the error message, the band and the value, or the
  removed columns), the downstream impact and owners, and a link to the entity in Opsvorn.

### Templates and preview

`GET /data/monitors/templates` lists ready-made monitors: *Pipeline failed*, *Task failing
repeatedly*, *Pipeline late*, *Run much slower than usual*, *Table not updated in 24 hours*,
*Row count anomaly*, *Breaking schema change*, *dbt test failed* and *Null rate above 5%*.
`POST /data/monitors/preview` evaluates a definition without saving it and lists what it would
match and which entities would alert. The monitor editor shows this live as you type.

## Warehouse connections and checks

### Connections and schema snapshots

A connection points at a **Postgres-protocol** database: `postgres`, `redshift`, `timescaledb` or
`cockroachdb`. Its fields are `host`, `port`, `database`, `user`, `password`, `ssl` (`disable`,
`require` or `verify-full`), `namespace` (default `postgres://<host>:<port>`, or `redshift://…`), `schemas` (empty
means `public`), `snapshotEveryMinutes` (default 360; 0 turns snapshots off) and `locationId`: the
[private location](synthetics.md#private-locations) that connects to it (**Connect from**), empty for
Opsvorn itself. Snapshots, checks and **Test connection** all go through that location.

A **snapshot** reads `information_schema` and the table statistics. Every table becomes a dataset,
with its columns, an estimated row count and its size. Columns that were removed or retyped since
the last snapshot are recorded as schema changes, so *Breaking schema change* monitors also catch
changes made outside the pipelines, such as a manual `ALTER TABLE`. A snapshot reads at most 2,000
tables.

### Checks

| Check | Measures | Default comparison |
| --- | --- | --- |
| `freshness` | Seconds since `max(<timestamp column>)` | `<=` |
| `row_count` | `count(*)` | `>=` |
| `null_pct` | The percentage of `NULL` values in a column | `<=` |
| `distinct_count` | `count(DISTINCT column)` | `>=` |
| `min`, `max` | The smallest or largest value of a numeric column | `>=`, `<=` |
| `custom_sql` | Every row the query returns is a violation, so the value is the number of rows | `<=` |

- A check passes when `value <op> threshold` holds. It runs every `everyMinutes` (default 60), and
  you can also run it on demand or preview it before saving.
- A failing check opens an issue and pages its service, or notifies its channels. For custom SQL,
  the page includes a few sample violating rows. The issue resolves when the check passes again.
- A check that can't run, for example because the warehouse is down or a table was dropped, opens a
  separate *cannot run* issue at warning severity, but only after 3 errors in a row.
- Checks on a table are linked to its dataset, so the dataset page shows them, and their results
  feed the `data_quality.*` metrics.

### Security

- **Read-only.** Every query runs on a fresh connection inside a `READ ONLY` transaction that is
  always rolled back, with `statement_timeout` set to 30 seconds and a 10-second connect timeout.
  Use a database user that only has `SELECT` and `USAGE` privileges as well.
- **Validated SQL.** Table and column names are parsed and quoted, never pasted into the query.
  Custom SQL must be a single statement, at most 20,000 characters, and is wrapped as
  `SELECT count(*) FROM (<query>)`. At most 10 sample rows are read.
- **Custom SQL needs the admin role** to create, edit, preview or delete. Responders can manage the
  other check types.
- **Passwords** are encrypted at rest with a key derived from the instance secret, and they're
  masked in every API response.
- **Masked samples.** Sample rows are capped at 10 rows, 20 columns and 200 characters per value.
  Columns whose names look sensitive (password, token, secret, SSN, card, IBAN, salary, birth date…)
  are replaced with `[redacted]`. Email addresses are masked (`j***@example.com`), and card-like
  numbers keep only their last 4 digits.

## Roles

| Action | Role |
| --- | --- |
| View jobs, runs, datasets, lineage, monitors, issues, connections and checks; preview a monitor | viewer |
| Edit job and dataset settings; create, edit, delete and evaluate monitors; create, edit and delete non-SQL checks; run any saved check now; resolve issues; test a saved connection or take a snapshot | responder |
| Create, edit and delete connections; test unsaved connection settings; create, edit, preview and delete custom SQL checks | admin |
| Send lineage or dbt artifacts | an ingest key, or an API key with the responder role or above |

## API reference

All routes are under `/api/v1`.

| Route | Description |
| --- | --- |
| `POST /lineage` | OpenLineage intake. |
| `POST /data/dbt/runs` | dbt artifact upload. |
| `GET /data/overview` | Counts, health, recent failures, open issues and the slowest pipelines. |
| `GET /data/setup` | Intake URLs, ingest key count and the producers seen so far. |
| `GET /data/search?q=` | Jobs and datasets by name. |
| `GET /data/jobs`, `GET /data/jobs/:id`, `PATCH /data/jobs/:id` | Jobs, filtered by name (`q`), `integration`, last run `state` (or `never`) and `topLevel`, and sorted by `recent`, `name` or `failing`. |
| `GET /data/jobs/:id/runs`, `/durations`, `/failures` | Run history, the duration series and grouped errors of a job. |
| `GET /data/runs`, `GET /data/runs/:id`, `GET /data/runs/:id/events` | Runs; one run with its tree (the Gantt), datasets and errors; its raw events. |
| `GET /data/failures` | Failed runs grouped by error fingerprint. |
| `GET /data/datasets`, `GET /data/datasets/:id`, `PATCH /data/datasets/:id` | Datasets with their schema, versions, schema changes, assertions, column lineage and checks. |
| `GET /data/lineage`, `GET /data/lineage/impact` | The lineage graph and downstream impact. |
| `GET /data/monitors/templates` | Monitor templates and type descriptions. |
| `GET`/`POST /data/monitors`, `GET`/`PUT`/`PATCH`/`DELETE /data/monitors/:id` | Data monitors. `PATCH` takes partial updates, such as `{"enabled": false}`. |
| `POST /data/monitors/preview`, `POST /data/monitors/:id/evaluate` | Dry run; evaluate now. |
| `GET /data/issues`, `GET /data/issues/:id`, `POST /data/issues/:id/resolve` | Issues opened by monitors and checks. |
| `GET`/`POST /data/connections`, `GET`/`PUT`/`DELETE /data/connections/:id` | Warehouse connections. |
| `POST /data/connections/test`, `POST /data/connections/:id/test`, `POST /data/connections/:id/snapshot` | Test settings before saving; test a saved connection; snapshot schemas now. |
| `GET`/`POST /data/checks`, `GET`/`PUT`/`DELETE /data/checks/:id` | Warehouse checks. |
| `GET /data/checks/:id/results`, `POST /data/checks/preview`, `POST /data/checks/:id/run` | Result history; run a definition without saving it; run now. |

## Web UI

| Page | Shows |
| --- | --- |
| **Overview** (`/data-observability`) | Runs in the last 24 hours (pipelines and standalone jobs, not their tasks), open issues, incidents caused by data issues, failing jobs, late jobs, stale datasets (no write in 30 hours), recent schema changes and recent runs. |
| **Jobs** and a job | Every pipeline and task with its last runs. A job page has the duration chart with the learned band, failures grouped by error over 14 days, inputs and outputs, monitors, issues, runs, the SQL and source code, job facets, and a settings dialog. |
| A run | The Gantt chart of the run tree with earlier attempts and the critical path, the error with its stack trace, inputs and outputs, and a link to the trace. A pipeline run that reports no datasets itself shows its tasks' boundary: everything its tasks wrote, and what they read that no task in the run wrote. |
| **Datasets** and a dataset | Every table with freshness and row count. A dataset page has its monitors and issues, row counts per write (schema changes highlighted), upstream and downstream datasets, the jobs that write and read it, columns and schema history, tests with flaky-test badges, the column profile, warehouse checks and column lineage. |
| **Lineage** | The interactive graph with health colors, focus and depth, an option to group tasks into their pipelines, and an impact panel. It opens at a readable zoom, centered on the focus or starting at the sources; **Fit to screen** shows the whole graph. |
| **Monitors** | Monitor list with states; the editor with templates and a live preview. |
| **Issues** | Open and resolved issues with impact and owners. |
| **Warehouses** | Connections, snapshots and checks with their result history and sample violations. |
| **Setup** | Per-tool setup snippets and the producers that have reported. |

## Retention

| Data | Kept |
| --- | --- |
| Raw OpenLineage events | 30 days |
| Warehouse check results | 30 days |
| Assertions (test results) | 90 days |
| Dataset versions (writes) | 90 days |

Jobs, runs, datasets, lineage, schema changes and issues are kept. The spans, logs and metrics that
runs produce follow the retention of traces, logs and metrics.

## Limits

- 5,000 events per lineage request, plus the intake body size limits.
- The lineage graph returns up to 500 nodes and 10 levels around a focus node; narrow it with a
  focus node or a filter.
- Impact analysis visits up to 1,000 nodes and 20 levels.
- Up to 2,000 tables per warehouse snapshot, and 10 sample rows per check.
- Warehouse queries time out after 30 seconds.

## Development

```bash
PORT=4037 pnpm --filter @opsvorn/server exec tsx scripts/dev-dataobs.ts
```

This starts an in-memory Opsvorn, signs you in as `dev@example.com` / `opsvorn-dev-pass`, and seeds the
**Acme data platform** (`scripts/demo-dataobs.ts`):

- **14 days of history** for an Airflow DAG `daily_orders_etl`: `extract_orders` →
  `transform_orders`, which runs dbt models `stg_orders`, `dim_customers` and `fct_orders` →
  `load_warehouse`, with a retried attempt → `refresh_revenue_dashboard`.
- **Today's failure.** The shop database dropped the `discount_code` column, so `stg_orders`
  fails with a Postgres error, the DAG fails and the dashboard data goes stale.
- A Spark job `recommendations_training` that ran 2.6 times slower than usual today, a Dagster job
  and a streaming Flink job.
- Monitors that page: *Pipeline failed*, *Breaking schema change*, and the negative-orders warehouse
  check. Others notify: the slow Spark run, the stale `fct_orders`, and the dbt test failures.
- A demo warehouse with 37,500 orders, served from an in-process PGlite over a local Postgres wire
  shim, with five checks. One custom SQL check finds 3 negative orders and pages.

Pages and notifications go to a local webhook sink, which prints them in the terminal.

## Known limitations

- Warehouse checks speak the Postgres protocol only. Snowflake, BigQuery and Databricks SQL aren't
  supported yet; their pipelines still report lineage through OpenLineage.
- A warehouse only reachable inside your network needs a private location whose runner can reach it.
  Checks wait while that location is offline.
- Opsvorn receives events but doesn't poll the Airflow or dbt Cloud APIs. Runs that never emit an
  event, for example because the scheduler is down, are caught by *Pipeline late* monitors rather
  than reported.
- Spark executor metrics (CPU, memory, shuffle) aren't collected; use the Spark metrics sink with the
  metrics intake for those.
- There is no Marquez-compatible read API, so tools that read lineage from Marquez can't read it from
  Opsvorn.
