# Database Monitoring

Database Monitoring watches PostgreSQL servers directly, with no agent to install. Opsvorn signs in with a read-only monitoring role and does the following:

- Samples `pg_stat_activity` every 10 seconds and `pg_stat_statements` every minute.
- Explains slow statements and flags plan changes.
- Recommends indexes and settings.
- Watches tables for freshness, volume, schema and null-rate problems, and pages the owning service when one goes wrong.

It lives under **Databases** (`/databases`). PostgreSQL client spans in APM link to the normalized query they ran. The headline numbers are also written as regular `postgresql.*` metrics, so dashboards and query monitors can use them.

| Path | Contents |
| --- | --- |
| `apps/server/src/shared/dbm.ts` | Types, SQL normalization (`normalizeSql`, `querySignature`, `obfuscateSql`), plan parsing and shape hashing, wait groups, the anomaly band and the setup guide (`dbmSetupSteps`) (`@shared/dbm`) |
| `apps/server/src/telemetry/dbm/source.ts` | `PgSource`, the only code that talks to a monitored server, and the connection test |
| `apps/server/src/telemetry/dbm/collect.ts` | The collectors (samples, statements, plans), back-off, health paging and `postgresql.*` metrics |
| `apps/server/src/telemetry/dbm/recommend.ts` | The recommendation rules (`evaluateRules`, pure) and their runner |
| `apps/server/src/telemetry/dbm/monitors.ts` | Data monitors: checks, state changes, paging and notifications |
| `apps/server/src/telemetry/dbm/read.ts`, `apm.ts` | Read models for the API, and the APM ⇄ query link |
| `apps/server/src/telemetry/dbm/manage.ts`, `instances.ts` | Instance and monitor writes, the sealed connection string, setup checks |
| `apps/server/src/telemetry/dbm/runtime.ts`, `retention.ts` | Background loops and retention |
| `apps/server/src/telemetry/dbm/synthetic.ts` | A simulated server (`SyntheticSource`) for the demo and tests |
| `apps/server/src/api/databases.ts` | REST API under `/api/v1/databases` |
| `apps/web/src/pages/databases/` | The UI. The span link is in `apps/web/src/pages/apm/trace/SpanDetail.tsx` |
| `apps/server/scripts/dev-dbm.ts`, `demo-dbm.ts` | Development server and demo seed |

## Setup

The **Setup** tab (`/databases/setup`) shows these steps. Type a role name there and the snippets use it.

1. **Create a monitoring role.** `pg_monitor` lets it read every session and statistics view without being a superuser.

   ```sql
   CREATE ROLE opsvorn WITH LOGIN PASSWORD 'choose-a-strong-password' CONNECTION LIMIT 5;
   GRANT pg_monitor TO opsvorn;
   ```

2. **Load pg_stat_statements.** Add these lines to `postgresql.conf` (or your provider's parameter group) and restart the server.

   ```ini
   shared_preload_libraries = 'pg_stat_statements'
   pg_stat_statements.track = all
   track_io_timing = on
   compute_query_id = on
   track_activity_query_size = 4096
   ```

3. **Create the extension** in the database Opsvorn connects to. Its statistics cover every database on the server.

   ```sql
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
   ```

4. **Allow explain plans (optional).** Opsvorn runs `EXPLAIN (FORMAT JSON)` and never `ANALYZE`, so nothing is executed.
   - Without the helper below, Opsvorn explains sampled statements that carry literal values. It does this with the monitoring role's own privileges, inside a read-only transaction that it rolls back.
   - The helper lets Opsvorn explain tables the role can't read.
   - On PostgreSQL 16 and later, the helper also explains the `$1` statements from pg_stat_statements (`GENERIC_PLAN`).
   - It accepts exactly one `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `VALUES` or `WITH` statement.

   Create the helper in the database Opsvorn connects to, as a role that can read those tables, not as a superuser.

   ```sql
   CREATE SCHEMA IF NOT EXISTS opsvorn;
   GRANT USAGE ON SCHEMA opsvorn TO opsvorn;

   CREATE OR REPLACE FUNCTION opsvorn.explain_statement(statement text)
   RETURNS json
   LANGUAGE plpgsql
   SECURITY DEFINER
   SET search_path = pg_catalog, public
   AS $fn$
   DECLARE
     plan json;
     options text := 'FORMAT JSON';
   BEGIN
     IF statement !~* '^\s*(select|with|insert|update|delete|values)\s'
        OR rtrim(statement, E' \n\t;') ~ ';' THEN
       RAISE EXCEPTION 'only one SELECT, INSERT, UPDATE, DELETE or VALUES statement';
     END IF;
     -- PostgreSQL 16+ plans $1 parameters (pg_stat_statements text) generically.
     IF statement ~ '\$[0-9]'
        AND current_setting('server_version_num')::int >= 160000 THEN
       options := options || ', GENERIC_PLAN';
     END IF;
     EXECUTE 'EXPLAIN (' || options || ') ' || statement INTO plan;
     RETURN plan;
   END
   $fn$;

   REVOKE ALL ON FUNCTION opsvorn.explain_statement(text) FROM PUBLIC;
   GRANT EXECUTE ON FUNCTION opsvorn.explain_statement(text) TO opsvorn;
   ```

5. **Data monitors (optional).** Freshness, volume and null-rate monitors read the tables they watch, so grant `SELECT` on those tables only.

   ```sql
   GRANT SELECT ON public.orders, public.payments TO opsvorn;
   ```

6. **Add the database.** Click **Add database** and paste a connection string for the monitoring role, such as `postgres://opsvorn:PASSWORD@db.example.internal:5432/app?sslmode=require`. **Test connection** runs the setup checks before anything is saved, and each failed check comes with the fix:
   - Connection.
   - PostgreSQL version (12 or newer).
   - The `pg_monitor` role.
   - `pg_stat_statements`.
   - `track_io_timing`.
   - `track_activity_query_size`.
   - Explain plans.

   The same checks run again every 10 minutes while Opsvorn collects, and the instance page shows the latest results.

   **Database inside your network?** Choose a [private location](../synthetics.md#private-locations) under **Connect from**. Its runner connects to the database and sends the results over HTTPS, so the database needs no public address and no open port.

**Managed PostgreSQL.** Every major provider supports this setup. `pg_monitor` exists on all of them. Set the step 2 settings in:

- Amazon RDS and Aurora: a custom DB parameter group.
- Google Cloud SQL: database flags.
- Azure Database for PostgreSQL: server parameters. Also allow `pg_stat_statements` in `azure.extensions`.

Restart the server if the provider asks you to.

## Instances

Each instance is one PostgreSQL server reached through one connection string. The connection string is sealed with the server's secret. The API accepts it but never returns it, and the audit log records only the host and whether it changed.

| Status | Meaning |
| --- | --- |
| `pending` | Added, not collected yet |
| `ok` | Every enabled collector works |
| `degraded` | Connected, but query metrics fail, usually because `pg_stat_statements` is missing. Sessions are still sampled, and the error is shown on the instance |
| `error` | Can't connect or read. Opsvorn backs off exponentially from 15 seconds up to 10 minutes. After 3 failures in a row it pages the instance's service ("Database orders-primary is unreachable") and resolves that alert when it reconnects |
| `paused` | Disabled; nothing is collected |

| Option | Default | Meaning |
| --- | --- | --- |
| `collectStatements` | `true` | Query metrics from `pg_stat_statements` every minute |
| `collectSamples` | `true` | Session samples from `pg_stat_activity` every 10 seconds |
| `explainPlans` | `true` | Explain sampled and normalized statements |
| `recommendations` | `true` | Run the recommendation rules |
| `databases` | `[]` | Databases inspected for tables, indexes and plans. Empty means the connection's database |
| `longRunningSec` | `30` | Sessions whose query runs longer are flagged as long-running |
| `idleInTransactionSec` | `60` | Sessions idle inside a transaction longer than this are flagged |

`locationId` names the private location that connects to the instance; without one, Opsvorn connects itself. While that location is offline, the instance keeps its last data and shows why nothing new arrives. After 3 failures in a row its service is paged ("Database orders-primary is not being monitored").

Opsvorn uses up to three connections per inspected database: one for the collectors, one for explains and one for data monitor reads.

- Each one sets `application_name = 'opsvorn-dbm'`, which keeps Opsvorn's own sessions out of the samples.
- Each has a 5-second connect timeout, a 10-second `statement_timeout` and a 2-second `lock_timeout`.
- One database fits within the role's `CONNECTION LIMIT 5`. Raise the limit if Opsvorn inspects several.

Link an instance to a service to choose who gets paged.

## What Opsvorn collects

| Every | What | From |
| --- | --- | --- |
| 10 seconds | Running sessions: state, wait event, query, duration (for a session idle in transaction, how long it has been idle), blocking PIDs. Up to 100 per sample: blocked and blocking sessions first, then the longest-running | `pg_stat_activity`, `pg_blocking_pids()` |
| Minute | Per-query deltas of calls, time, rows, shared hits and reads, temp blocks and read time, for up to 5,000 statements. Also database rates (transactions, rollbacks, rows, cache hits, deadlocks, temp bytes) and replication lag | `pg_stat_statements`, `pg_stat_database`, `pg_stat_replication` |
| 5 minutes | Table and index statistics, bloat, XID age and settings, read for the recommendations | `pg_stat_user_tables`, `pg_stat_user_indexes`, the catalogs |
| 10 minutes per query | The plan of a sampled statement with its literal values (up to 2 per sample) | `EXPLAIN (FORMAT JSON)` |
| 30 minutes per query | The generic plan of the 10 most expensive `$1` statements from pg_stat_statements (up to 3 a minute, PostgreSQL 16+ with the helper) | `EXPLAIN (GENERIC_PLAN)` |

A delta across a gap longer than 15 minutes, such as a collector restart or an outage, is dropped instead of being smeared. A statistics reset is treated as a fresh start.

### Metrics

The collectors also write these metrics, tagged with `instance` and `env`. Connection and session gauges are written with each 10-second sample, the rest every minute.

| Metric | Kind | Notes |
| --- | --- | --- |
| `postgresql.queries_per_second`, `postgresql.query_latency` | rate, gauge (ms) | From `pg_stat_statements` |
| `postgresql.queries.count`, `.time`, `.rows` | count | The 50 most expensive queries, tagged `db`, `user` and `query_signature` |
| `postgresql.transactions_per_second`, `postgresql.rollbacks_per_second` | rate | |
| `postgresql.rows_fetched_per_second`, `postgresql.rows_written_per_second` | rate | |
| `postgresql.buffer_hit_percent` | gauge (%) | |
| `postgresql.deadlocks` | count | |
| `postgresql.temp_bytes_per_second` | rate (bytes) | |
| `postgresql.replication_lag` | gauge (ms) | Replay lag on a replica, the worst replica on a primary |
| `postgresql.connections`, `postgresql.max_connections`, `postgresql.percent_usage_connections` | gauge | |
| `postgresql.active_sessions`, `postgresql.sessions_by_wait` | gauge | `sessions_by_wait` is tagged `wait_group` (`cpu`, `lock`, `lwlock`, `io`, `client`, `ipc`, `timeout`, …) |
| `postgresql.database_size` | gauge (bytes) | |

For example, a metric monitor on `avg:postgresql.percent_usage_connections{env:production} by {instance}` with a critical threshold of `> 90` pages before a server runs out of connections. See [monitors.md](monitors.md).

## Queries and plans

The query list (`/databases/queries`) groups statements by **signature**. The signature is a hash of the statement normalized the way pg_stat_statements does it: literals become placeholders, `IN` lists collapse, and whitespace and case are folded. So it is the same for `$1` text, obfuscated APM spans (`?`) and sampled text with real values. Statements are sortable by total time, mean time, calls, rows, I/O and temp spills, and filterable by instance, database and text.

A query page (`/databases/queries/<signature>`) shows:

- Calls, latency, load, rows per call, buffer I/O and temp writes over time. Plan changes are marked on the latency chart.
- The query's execution plans.
- Its time by wait event.
- The services that called it, with their latency and errors, and recent traces.
- Its slowest sampled executions.

Plans are stored by **shape**: the node types, relations, indexes, join types and strategies, ignoring costs and row estimates. A new shape for a query, one that wasn't seen before and replaces the latest plan, is a **plan change**.

- It shows on the Overview and on the query page.
- It becomes a change event such as "Query plan changed for SELECT orders on shop-primary".
- The event is a warning when the estimated cost more than doubled.

The plan view (`/databases/plans/<id>`) draws the tree with each step's own share of the estimated cost, and highlights the most expensive step. The raw `EXPLAIN` JSON is one click away.

## Activity

**Activity** (`/databases/activity`) shows database load, meaning average active sessions split by wait group, for one instance. It also shows:

- Connections against `max_connections`.
- Long-running queries and sessions idle in a transaction, using the instance's thresholds.
- The sessions of any snapshot, picked with the time slider, with the blocking tree.
- The top wait events.
- A searchable list of samples.

The wait groups are `CPU`, `Lock`, `LWLock`, `IO`, `Client`, `IPC`, `Timeout`, `BufferPin`, `Extension`, `Activity` and `Idle in transaction`. A session with no wait event counts as CPU.

## Recommendations

Every 5 minutes, and on **Collect now**, Opsvorn runs these rules over the server's statistics and over what it collected:

| Kind | When |
| --- | --- |
| `missing_index` | A table is scanned the way `seq_scan` describes, and one of the statements that reads it filters, ranges or sorts on columns that no index starts with. Suggests that index. Critical at a billion rows read an hour |
| `seq_scan` | A table of at least 10,000 rows gets at least 60 sequential scans an hour, reading at least 10,000 rows each, and no index can be suggested |
| `unused_index` | An index of at least 1 MB has served no scans since statistics were reset. Unique, primary key and redundant indexes are skipped, and so are replicas |
| `duplicate_index` | A plain B-tree index has the same columns as another index on the table, or its columns are a prefix of another index's |
| `bloat` | At least 20% of a table's rows, and at least 10,000 rows, are dead. Critical at 60% |
| `cache_hit` | Fewer than 95% of the last hour's block reads (at least 10,000) came from shared buffers. Critical below 80% |
| `replication_lag` | Replay lag is at least 30 seconds. Critical at 5 minutes |
| `xid_wraparound` | A database's oldest unfrozen transaction ID is at least 40% of the way to wraparound. Critical at 70% |
| `connections` | Open connections are at least 80% of `max_connections` minus the connections reserved for superusers. Critical at 90% |
| `idle_in_transaction` | In the last 10 minutes, sessions were idle inside a transaction for longer than `idleInTransactionSec`. Critical at 10 minutes |
| `temp_spill` | A statement with at least 5 calls writes at least 1,000 temp blocks (8 MB) per call |
| `setup` | `pg_stat_statements` is missing, `track_io_timing` is off, or the role isn't a member of `pg_monitor` |

Each recommendation names the instance and the target, explains the evidence, and gives the SQL to fix it, such as `CREATE INDEX CONCURRENTLY …`. Opsvorn never runs that SQL. A recommendation resolves itself when a later run no longer finds the problem. If you **dismiss** one, it stays dismissed until you **reopen** it.

## Data monitors

Data monitors (`/databases/monitors`) check a table on a schedule, every 1 minute to 24 hours (default 5 minutes):

| Kind | Checks | Config (default) |
| --- | --- | --- |
| `freshness` | Age of the newest value in a timestamp column | `maxAgeMinutes` (60) |
| `volume` | Row count, all rows or the rows whose `windowColumn` is within the last `windowMinutes` | `sensitivity` (3), `minRows`, `maxRows`, `estimate` |
| `schema` | Columns, types and nullability | `alertOnChange` (false) |
| `null_rate` | Percentage of `NULL` in a column, optionally within a window | `maxNullPct` (5), `windowColumn`, `windowMinutes` |

A volume monitor learns its normal range from its last 30 results: the median plus or minus `sensitivity` robust standard deviations, based on the median absolute deviation. Until it has 6 results it is `learning`, and only `minRows` and `maxRows` apply. `estimate` reads the planner's `reltuples` instead of running `count(*)`, for very large tables.

| State | Meaning |
| --- | --- |
| `ok` | Within limits |
| `alert` | Out of limits. On entering it, Opsvorn pages the monitor's service (or the instance's) and notifies the monitor's channels. Going back to `ok` resolves the alert and sends a recovery notice |
| `learning` | Volume band still learning |
| `changed` | The schema changed in the last 24 hours. The change is sent to the channels and recorded as a change event. With `alertOnChange` it also pages |
| `no_data` | Not checked yet, paused, or no rows (in the window) |
| `error` | The check failed, for example a missing table, a missing privilege or a timeout. The state shows on the monitor, but an error doesn't page. An open alert stays open until the monitor is `ok` again |

Changing what a monitor watches (its database, schema, table, column or kind) resets its state, its history and its learned band. A check can take up to 60 seconds, and each statement in it is still bounded by the 10-second `statement_timeout`.

## APM link

A client span whose `db.system` (or `db.system.name`) is `postgresql` gets a **Query performance** button in the span panel. The statement comes from `db.query.text` or `db.statement`, which OpenTelemetry instrumentation already sets, and the button opens the matching query around the span's time. In the other direction, a query page lists **Called by**. That list shows the services whose spans ran the query, with their call count, average and p95 latency and errors, and up to 10 recent traces. It looks at the latest 5,000 PostgreSQL client spans in the range that mention the query's table.

## Retention

| Data | Kept |
| --- | --- |
| Session samples, activity snapshots | 2 days |
| Query and instance statistics | 8 days |
| Monitor results | 30 days |
| Plans and query texts | 30 days after they were last seen |
| Resolved recommendations | 30 days after they resolved. Open and dismissed ones are kept |

## Privacy

- Sampled statements and plans are obfuscated: literals become `?` before anything is stored.
- Statements from pg_stat_statements carry `$1` placeholders.
- Opsvorn never runs `EXPLAIN ANALYZE`, never writes to a monitored database and never changes its settings.
- Explains are limited to one `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `VALUES` or `WITH` statement.
- Sessions of other users show `<insufficient privilege>` unless the role has `pg_monitor` (or `pg_read_all_stats`).

## The UI

| Page | Path |
| --- | --- |
| Overview: fleet totals, database load per instance, top queries, recommendations, plan changes, data monitors | `/databases` |
| Queries and a page per query | `/databases/queries`, `/databases/queries/<signature>` |
| Plan view | `/databases/plans/<id>` |
| Activity | `/databases/activity?instance=<id>` |
| Recommendations | `/databases/recommendations` |
| Data monitors and a page per monitor | `/databases/monitors`, `/databases/monitors/<id>` |
| Instances and a page per instance: stats, charts, setup checks, server settings | `/databases/instances`, `/databases/instances/<id>` |
| Setup guide | `/databases/setup` |

Pages with time series use the global time range (`from`/`to` in the URL). Drag across a chart to zoom in.

## API

All endpoints are under `/api/v1` and accept a session cookie or an API key (`Authorization: Bearer vgl_…`):

- Reads need the viewer role.
- Adding, editing, deleting and testing a new connection need an admin.
- Collecting, testing a saved instance, listing tables, acting on recommendations, and managing data monitors need a responder.
- Writes are recorded in the audit log.
- `from` and `to` are epoch milliseconds. `to` defaults to now and `from` to an hour earlier (a day for plan changes and monitor results). A range longer than 30 days keeps its end.

| Endpoint | Description |
| --- | --- |
| `GET /databases/overview?from=&to=` | Totals, instances with summaries, top queries, open recommendations, plan changes and monitors |
| `GET /databases/instances?summary=` | `{instances}`; `summary=0` skips the per-instance stats |
| `POST /databases/instances/test` | Body `{connectionString, name?, locationId?}`. Tests a connection without saving it: `{ok, latencyMs, error, info, checks}` |
| `POST /databases/instances` | Body `{name, connectionString, env?, tags?, serviceId?, locationId?, enabled?, options?}`. Returns 201 with the instance |
| `GET`, `PUT`, `DELETE /databases/instances/:id` | `PUT` takes any subset of the create body. An empty `connectionString` keeps the stored one |
| `POST /databases/instances/:id/test` | Tests the stored connection. Body `{locationId?}` tries it from another location |
| `POST /databases/instances/:id/collect` | Collects now and runs the recommendations: `{ok, error, recommendationsError, instance}`. Returns 409 when paused |
| `GET /databases/instances/:id/metrics?from=&to=` | `{from, to, step, series: {qps, meanMs, tps, …}}` as `[ms, value]` points |
| `GET /databases/instances/:id/tables?database=` | Tables and columns, read live (for the monitor form) |
| `GET /databases/queries?instanceId=&database=&search=&sort=&limit=&offset=&from=&to=` | `{from, to, step, rows, total}`. `sort` is `total` (default), `mean`, `calls`, `rows`, `io` or `temp`; `limit` is at most 500 |
| `GET /databases/queries/:signature?instanceId=&from=&to=` | Query detail: totals, series, instances, wait events, slowest samples, plans, plan changes and callers |
| `GET /databases/plan-changes?instanceId=&limit=&from=&to=` | `{changes}`, at most 200 |
| `GET /databases/plans/:id` | A plan with its tree |
| `GET /databases/activity?instanceId=&at=&from=&to=` | Load by wait group and connections over time, the latest snapshot at or before `at` (default: now) with its blocking tree, long-running and idle-in-transaction sessions, and the top wait events |
| `GET /databases/samples?instanceId=&signature=&waitGroup=&state=&search=&minDurationMs=&sort=&limit=&offset=&from=&to=` | Session samples. `sort` is `time` or `duration` |
| `GET /databases/recommendations?instanceId=&status=&kind=` | `{recommendations}`. `status` is `open` (default), `dismissed`, `resolved` or `all` |
| `GET /databases/recommendations/:id` | One recommendation |
| `POST /databases/recommendations/:id/dismiss`, `/reopen` | Returns 409 for a resolved recommendation |
| `GET /databases/monitors?instanceId=&state=` | `{monitors}` |
| `POST /databases/monitors` | Body `{instanceId, table, kind, column?, schema?, database?, name?, config?, intervalSec?, severity?, serviceId?, channelIds?, enabled?}`. Returns 201 |
| `GET`, `PUT`, `DELETE /databases/monitors/:id` | `PUT` takes any subset of the create body except `instanceId` |
| `GET /databases/monitors/:id/results?from=&to=` | `{results: [{ts, value, low, high, state, message}]}` |
| `POST /databases/monitors/:id/run` | Runs the check now: `{result, monitor}` |

The types are exported from `@shared/dbm`. Errors are `{error}` with 400 for validation, 404 for an unknown ID and 409 for a conflict.

```bash
OPSVORN=https://opsvorn.example.com/api/v1
AUTH="Authorization: Bearer $OPSVORN_TOKEN"

# Add a database and page the checkout service when it misbehaves
curl -X POST "$OPSVORN/databases/instances" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name": "orders-primary", "env": "production", "serviceId": "<service id>",
       "connectionString": "postgres://opsvorn:PASSWORD@db.example.internal:5432/app?sslmode=require"}'

# The ten queries that took the most time in the last 24 hours
curl -H "$AUTH" "$OPSVORN/databases/queries?sort=total&limit=10&from=$(( ($(date +%s) - 86400) * 1000 ))"

# Page when no order has arrived for 15 minutes
curl -X POST "$OPSVORN/databases/monitors" -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"instanceId": "<instance id>", "table": "orders", "kind": "freshness", "column": "created_at",
       "config": {"maxAgeMinutes": 15}, "intervalSec": 300, "severity": "high"}'

# Open critical recommendations
curl -H "$AUTH" "$OPSVORN/databases/recommendations?status=open" | jq '.recommendations[] | select(.severity == "critical") | .title'
```

## Development

```bash
pnpm build
PORT=4020 pnpm --filter @opsvorn/server exec tsx scripts/dev-dbm.ts
```

`scripts/dev-dbm.ts` runs Opsvorn in memory with two simulated PostgreSQL 16 servers, `shop-primary` and `shop-replica`. They come with hours of history collected by the real collectors, then live collection. APM spans for the same statements make the query pages list their callers. The demo tells a story:

- Checkout 2.15.0 drops `orders_created_at_idx`. The daily sales report flips from an index scan to a sequential scan, which is a plan change, and checkout starts locking inventory rows one by one.
- A Stripe outage keeps those locks and payment transactions open. Sessions pile up idle in transaction and waiting on locks, and the ledger stops posting.
- Data monitors page about it.

The simulation is `SyntheticSource` in `synthetic.ts`. `scripts/demo.ts` seeds the same data through `demo-dbm.ts`. Sign in as `dev@example.com` with `opsvorn-dev-pass`.

| Variable | Effect |
| --- | --- |
| `DBM_LOCAL` | `1` also monitors the real PostgreSQL server at `postgres:///postgres?host=/tmp` as `local-postgres`; a `postgres://` URL picks another server |
| `DBM_HOURS` | Hours of history to backfill, 1 to 24 (default 6) |
| `OPSVORN_DEMO_DBM_LOCAL` | The same as `DBM_LOCAL`, for `scripts/demo.ts` |

Tests:

- `apps/server/test/dbm-unit.test.ts`: signatures, connection strings, plans, anomaly bands, blocking trees, the index advisor and monitor config.
- `dbm-collect.test.ts`: collectors, plans, recommendations, health and retention against `SyntheticSource`.
- `dbm-monitors.test.ts`: data monitors and paging.
- `dbm-api.test.ts`: routes, roles and validation.
- `dbm-pg.test.ts`: the same against a real server. It's skipped unless `OPSVORN_DBM_PG_URL` names a user that may create databases and roles, for example `OPSVORN_DBM_PG_URL='postgres:///postgres?host=/tmp' pnpm exec vitest run test/dbm-pg.test.ts`. It runs every SQL snippet of `dbmSetupSteps` in a scratch database with a scratch role, and drops both afterwards.

## Known limitations

- PostgreSQL only. MySQL, SQL Server, Oracle and MongoDB aren't supported yet.
- Generic plans of `$1` statements need PostgreSQL 16+ and the helper. Before 16, only sampled statements with literal values are explained.
- Plans are estimates (`EXPLAIN` without `ANALYZE`). Actual row counts and timings per node aren't available.
- Samples are polled every 10 seconds, so shorter statements show up in query metrics but rarely in samples.
- `pg_stat_statements` only keeps `pg_stat_statements.max` statements (5,000 by default). Statements it evicts between collections are missed.
- A data monitor check that fails (state `error`) doesn't page. It shows on the monitor and in the monitor list.
- Data monitors read tables with the monitoring role. A `count(*)` or null scan that takes longer than 10 seconds fails; use `estimate` or a window.
