# Data explorer

The Data explorer answers questions that span all of Opsvorn's data with SQL. You write one `SELECT`
over logs, spans, traces, metrics, RUM events, LLM calls, error issues, monitor results, alerts,
incidents, schedules and who is on call. You can join these with your own CSV **reference tables**.
Opsvorn never sends your text to the database. It parses the query in its own SELECT-only dialect and
compiles it into one parameterized, time-bounded, row-capped statement, which runs in a
`READ ONLY` transaction.

Results show as a grid, a chart or a pivot. A saved query can be shared, put on a dashboard, stored
as a **materialized view**, delivered as a **scheduled report**, or turned into a **SQL monitor**
that pages a service.

| Piece | Where |
| --- | --- |
| Lexer, parser, syntax tree | `apps/server/src/telemetry/explorer/lexer.ts`, `parser.ts`, `ast.ts` |
| Compiler: scopes, types, functions, time ranges, rendering | `telemetry/explorer/compiler.ts`, `typing.ts`, `calls.ts`, `functions.ts`, `consteval.ts`, `timeparse.ts`, `frag.ts` |
| Catalog of tables and columns | `telemetry/explorer/catalog.ts`; computed on-call tables in `computed.ts` |
| Executor (`runSqlQuery`, explain, audit, history), concurrency, async jobs | `telemetry/explorer/execute.ts`, `limits.ts`, `jobs.ts`, `store.ts` |
| Reference tables (CSV) and materialized views | `telemetry/explorer/tables.ts`, `csv.ts` |
| Scheduled reports | `telemetry/explorer/reports.ts` |
| SQL monitors | `telemetry/explorer/monitors.ts` |
| Dashboard widget (type `sql`) | `telemetry/explorer/widget.ts` |
| Background loops | `telemetry/explorer/runtime.ts` |
| Built-in example queries | `telemetry/explorer/examples.ts` |
| Seam for other modules | `telemetry/explorer/index.ts` |
| HTTP API (`/api/v1/explorer/*`) | `apps/server/src/api/explorer.ts` |
| Tables (`explorer_queries`, `explorer_history`, `explorer_reference_tables`, `explorer_reference_rows`, `explorer_reports`, `explorer_report_runs`, `explorer_monitors`) | `apps/server/src/db/schema.ts`, section `// ---- sql` |
| Web UI (`/explorer/*`) | `apps/web/src/pages/explorer/` |
| Demo seed, dev script | `apps/server/scripts/demo-sql.ts`, `scripts/dev-sql.ts` |
| Tests | `apps/server/test/sql-dialect.test.ts`, `sql-fuzz.test.ts`, `sql-api.test.ts` |

## Quick start

1. Open **Data explorer** (`/explorer`). The time picker sits in the toolbar above the editor and
   defaults to the last hour.
2. Write a query, or load one from the **Examples** tab on the left, then press **Cmd+Enter**
   (**Ctrl+Enter**). The server checks the query shortly after you stop typing. The line under
   the editor shows the output columns and the time range of each table, or the error and its
   position. Click the error to jump to it.
3. Show the result in the **Table**, **Chart** (line, area, bars, top list or pie) or **Pivot**
   tab. **Computed** adds columns calculated from the result.
4. **Save** the query (Cmd+S). Saved queries are private unless you share them. The **⋯** menu
   has more actions: **Create SQL monitor**, **Save as view**, **Schedule report**, **Copy link**
   and **Copy as cURL**.

```sql
SELECT service,
       count(*) AS logs,
       count_if(status IN ('error', 'critical')) AS errors,
       round(100.0 * count_if(status IN ('error', 'critical')) / count(*), 2) AS error_pct
FROM logs
GROUP BY service
ORDER BY error_pct DESC
```

The same query over the API (an API key works the same way as a session):

```bash
curl -s $OPSVORN/api/v1/explorer/query \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H 'content-type: application/json' \
  -d '{"sql": "SELECT service, count(*) AS logs FROM logs GROUP BY service",
       "from": "2026-12-11T09:00:00Z", "to": "2026-12-11T10:00:00Z"}'
```

`from` and `to` accept epoch milliseconds or ISO-8601 text. Relative times belong in the query
(`WHERE ts > now() - interval '1 hour'`).

## The dialect

The dialect is a subset of PostgreSQL. A query is one `SELECT`, with an optional single trailing
`;`.

```text
[WITH name [(column, …)] AS (query) [, …]]
SELECT [DISTINCT] expression [[AS] name], … | * | alias.*
[FROM table [[AS] alias]
   [[INNER] JOIN | LEFT [OUTER] JOIN  table [[AS] alias] ON condition] …]
[WHERE condition]
[GROUP BY expression | position, …]
[HAVING condition]
[UNION ALL query …]
[ORDER BY expression | position [ASC | DESC] [NULLS FIRST | NULLS LAST], …]
[LIMIT n] [OFFSET n]
```

- **Tables** are the catalog tables listed in [Tables](#tables), plus `reference.<name>` and
  `views.<name>`. A `WITH` query name can be used as a table, and so can a subquery in `FROM`
  with an alias.
- **Expressions**:
  - arithmetic `+ - * / %` and text concatenation `||`;
  - comparisons `= <> != < <= > >=`, `AND`, `OR`, `NOT`;
  - `IN (list)` and `IN (SELECT one column …)`, `BETWEEN … AND …`, `LIKE` and `ILIKE` (the
    escape character is `\`);
  - `IS [NOT] NULL`, `IS [NOT] TRUE` and `IS [NOT] FALSE`, `IS [NOT] DISTINCT FROM`;
  - `CASE` (simple and searched), `CAST(x AS type)` and `x::type`, `EXTRACT(field FROM x)`.
- **Aggregates and windows**:
  - aggregates take `DISTINCT` and `FILTER (WHERE …)`;
  - `WITHIN GROUP (ORDER BY …)` is used for `percentile_cont`, `percentile_disc` and `mode`;
  - window functions use `OVER (PARTITION BY … ORDER BY … [ROWS | RANGE frame])`.
- **Grouping and ordering**: `GROUP BY` takes an expression, a position (`GROUP BY 1`) or an output
  name, when no table column has that name. `HAVING` and `ORDER BY` can use the `AS` names of the
  select list, also inside expressions such as `ORDER BY errors * 1.0 / logs`.
- **Types**: `number` (also `integer`, `int`, `bigint`, `float`, `double`, `real`, `numeric`,
  `decimal`), `text` (`varchar`, `char`, `string`), `boolean` (`bool`), `timestamp`
  (`timestamptz`, `datetime`), `date` (a timestamp at UTC midnight), `interval`, and `json`
  (`jsonb`). Columns can also be `uuid`. Compare a uuid with text like `'…'` or `{{param}}`.
- **Literals**:
  - numbers, `'text'` (write `''` for a quote), `TRUE`, `FALSE` and `NULL`;
  - `interval '5 minutes'`, `timestamp '2026-01-01 12:00'` and `date '2026-01-01'`;
  - `now()`, `current_timestamp` and `current_date`.

  A plain string next to a timestamp is read as a timestamp, as in `ts >= '2026-01-01'`.
  - Timestamps are `YYYY-MM-DD[ HH:MM[:SS[.ffffff]]]`, with an optional `Z`, `UTC` or `±HH:MM`.
    They are in UTC when there is no zone. The words `now`, `today`, `yesterday` and `tomorrow`
    also work.
  - Intervals can be written as `5 minutes`, `1h30m`, `2 days 03:00:00`, `-1 week` or
    `3 hours ago`.
- **Names**:
  - Unquoted names are case-insensitive ASCII.
  - Reserved words such as `"from"` and `"order"` must be in double quotes, and so must names with
    other characters. Names can be up to 63 characters long.
  - Output names are the aliases you write. Repeated names get `_2`, `_3`, … in the result.
- **Comments**: `-- …` and `/* … */` are removed before compiling, so they never reach the database.
- **Behaviour**:
  - Division by zero returns `NULL`. The query does not fail.
  - A text or JSON value that cannot be converted to a number, boolean or timestamp gives `NULL`
    in `CAST`, so `CAST(attributes['code'] AS number)` is `NULL` for `'n/a'`. A literal that
    cannot be converted, such as `CAST('n/a' AS number)`, is an error, and so is
    `CAST(text AS json)` on text that is not JSON.
  - Time functions work in UTC.

### Parameters

`{{name}}` is a parameter. Names use letters, digits and underscores and are case-insensitive. A
parameter can stand anywhere a value can. It also works inside a string literal: `'%{{term}}%'`
and `interval '{{window}}'`.

The editor shows an input for each parameter. Over the API you send `params: {"name": "value"}`.
A parameter without a value is an error that names it.

Values are always sent to the database as bound parameters, never spliced into the SQL. A string
that contains a parameter is still one bound value. Values are text, typed by where they are used:
`service = {{service}}`, `duration_ms > {{min_ms}}`, `ts > now() - interval '{{window}}'`.

```sql
SELECT trace_id, name, duration_ms, span_count, error_count, start_time
FROM traces
WHERE service = {{service}} AND duration_ms > {{min_ms}}
ORDER BY duration_ms DESC
LIMIT 50
```

### JSON attributes

`attributes`, `tags`, `meta` and the other `json` columns are read with subscripts:
`attributes['http.status_code']`. A key is looked up as written first, so dotted OpenTelemetry keys
work. If the key is not found, the dots are followed as a path.

The value converts to whatever it is compared or combined with, as in
`attributes['http.status_code'] >= 500`. If it does not fit that type, it becomes `NULL` and the
query does not fail. Use `CAST(… AS number)` where the type is not otherwise clear, for example in
`p95(CAST(attributes['duration_ms'] AS number))`.

Subscripts chain, as in `attributes['user']['plan']`. A whole number reads an array position from
0, as in `attributes['items'][0]`. Keys can be up to 1,000 characters long, and a key can also be an
expression. Only JSON can be subscripted: write `CAST(x AS json)['key']` for text that holds JSON.
Other ways to read JSON are `json_extract(x, 'a.b')`, `json_has`, `json_contains` and
`json_typeof`.

### What is rejected, and what to use instead

The query is rejected before it reaches the database. The message points to the token (line,
column and offset) and, for most constructs, says what to write instead.

| Not supported | Use instead |
| --- | --- |
| Any other statement: `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `DROP`, `CREATE`, `ALTER`, `TRUNCATE`, `GRANT`, `COPY`, `SET`, `SHOW`, `EXPLAIN`, `CALL`, `DO`, `BEGIN`, `LOCK`, `LISTEN`, `NOTIFY`, `PREPARE`, `VALUES`, `TABLE` | Only `SELECT` |
| Two statements (`…; …`) | One statement |
| `$1` placeholders, `$$…$$` and `E'…'`/`U&'…'`/`B'…'` strings, `?`, backticks | `{{name}}`, `'…'`, `"…"` |
| `~`, `~*`, `SIMILAR TO` | `regexp_like(text, pattern)` |
| `UNION` (without `ALL`), `INTERSECT`, `EXCEPT` | `UNION ALL`, `SELECT DISTINCT` over it, or `IN` |
| `RIGHT`/`FULL`/`CROSS`/`NATURAL` joins, comma joins, `USING`, `LATERAL` | `JOIN … ON`, `LEFT JOIN` with the tables swapped |
| `EXISTS`, scalar subqueries `(SELECT …)`, correlated subqueries | `IN (SELECT …)` or a `JOIN` (or a `WITH` query) |
| `WITH RECURSIVE`, `MATERIALIZED` hints, `DISTINCT ON`, `GROUPING SETS`/`ROLLUP`/`CUBE`, named `WINDOW`s, `FETCH`, `FOR UPDATE`, `SELECT INTO`, `TABLESAMPLE` | |
| Table functions, array and row constructors, `ANY`/`ALL`, chained comparisons (`a < b < c`) | |
| System catalogs (`pg_*`, `information_schema`), Opsvorn's own tables, any function not in [Functions](#functions) | The catalog tables |

## Time ranges

Every time-series table is read over a **bounded time range**, which the compiler decides before
the query runs:

1. **From the query.** Conditions on the table's time column in `WHERE` set the range. So do
   conditions in a `JOIN … ON` (for a `LEFT JOIN`, only the joined table). The comparisons can be
   `=`, `<`, `<=`, `>`, `>=` and `BETWEEN`, against a constant: `now() - interval '1 hour'`,
   `'2026-01-01'`, `date_trunc('day', now())`, `{{since}}`. When only an upper bound is given, the
   table's default window before it is read, with a warning. Source: `where`.
2. **From the time picker**, or the `from` and `to` of the API call (both are needed), when the
   query does not bound the table itself. Source: `picker`.
3. **Otherwise, the table's default window** up to now (see [Tables](#tables)), with a warning.
   `oncall_shifts` also reads the next 7 days. Source: `default`.

A range is never longer than **400 days**. Longer ranges are clamped, with a warning. Every result
includes `timeRanges`: for each table, its `table`, `alias`, `from`, `to` (`null` means up to now)
and `source`. The editor shows them under the query.

Tables without a time column (`monitors`, `services`, `users`…) are read in full. `metrics`
reads raw points for the raw-retention window of the telemetry retention settings (3 days by
default) and 5-minute rollups for older data. The `resolution` column tells you which.

## Limits and safety

### How a query becomes SQL

- The lexer and parser accept only the dialect above.
- Every catalog table becomes a derived subquery. It reads only the columns the query uses, inside
  the table's time range and, for incidents, the caller's visibility.
- Every value from the user becomes a bound parameter: literals, `{{params}}` and time bounds. User
  names never reach the SQL. Output columns get internal names, and the result carries your names.
- Functions come from an allowlist and are rewritten into equivalent PostgreSQL.
- Every piece of trusted SQL text is checked for `;`, comment markers, `$`, backslashes and NUL
  bytes. A final check refuses the whole statement if it contains a statement separator or a
  comment.
- The statement runs alone in a `READ ONLY` transaction. It cannot write, even if every check above
  failed.

### Caps

| Limit | Value |
| --- | --- |
| Query text | 100,000 characters, 20,000 tokens |
| Nesting depth | 120 levels |
| Expression size | 200,000 expressions (`Query is too complex`) |
| Distinct bound values | 32,767 |
| Table references (tables, `WITH` names and subqueries in `FROM` and `JOIN`) | 64 |
| `IN` list | 10,000 values |
| Output columns | 1,000 |
| Rows returned | `limit` of the request: default 1,000, at most 100,000. A smaller `LIMIT` in the query wins. More rows set `truncated`. |
| `OFFSET` | 10,000,000 |
| Result size | 32 MB of rows (`truncated` beyond it); an estimated result over 1 GB is refused (`too_large`) |
| Planner cost | `EXPLAIN` before running. The query is refused above `OPSVORN_EXPLORER_MAX_COST`, which defaults to 2e8 on Postgres and 2e6 on PGlite (`too_costly`). |
| Timeout | 30 s by default, `timeoutMs` up to 300 s (`timeout`). Postgres enforces it with `statement_timeout`, and **Cancel** stops the running statement with `pg_cancel_backend`. |
| Concurrent queries (per server process) | Postgres: 3 per user, 8 in total. PGlite: 2 and 2. Editor and API queries get `429` (`busy`) at once. Dashboard widgets wait up to 10 s for a slot, scheduled monitor evaluations 30 s, and reports and view refreshes 60 s. |
| `{{param}}` value | 10,000 characters; 100-character names |

PGlite cannot interrupt a running statement. On PGlite the planner cost cap is what keeps a query
from running long.

### Errors

Errors return `{error, code, position?}`. `position` is `{offset, line, column}` in the query text.

| `code` | Status | Meaning |
| --- | --- | --- |
| `invalid` | 400 | Syntax, unknown names, type errors, missing parameters, and database errors the user can fix (for example an invalid regular expression). Database messages are rewritten in the query's terms. |
| `too_costly` | 400 | The plan cost is above the cap. Narrow the time range, filter or aggregate. |
| `too_large` | 400 | The estimated result is too big. Select fewer columns or lower the limit. |
| `timeout` | 400 | The query ran longer than its timeout. |
| `cancelled` | 400 | Cancelled by the user. |
| `busy` | 429 | Too many queries are running for this user or server. |

### Audit and history

- Runs from the editor, the API, reports and view refreshes write an `explorer.query` audit log
  entry. It records the source (`editor`, `api`, `report`, `view`), the status, the row count, the
  duration, the tables read and the SQL. Dashboard widgets and SQL monitors, including previews,
  run on a timer or on every page load, so they skip the audit entry.
- Queries run in the browser are also kept in the user's **History**: the last 200 per user. API
  key calls are not kept. You can clear it from the History tab or with `DELETE
  /explorer/history`.

## Who sees what

| Role | Can |
| --- | --- |
| viewer | Run and validate queries, read schemas, examples, saved queries, tables, reports and monitors, preview monitors |
| responder | Also save queries, upload reference tables, create views, reports and SQL monitors, and run reports and monitors now |
| admin, owner | Also change or delete anything, read `audit_log`, see the generated SQL and plan in **Explain** |

- Only the owner or an admin can change or delete a saved query, table, view, report or monitor.
- Saved queries are visible to their owner, and to everyone once shared.
- Private incidents and their `incident_services` rows appear only for the people involved and for
  admins, exactly as in the incidents UI.
- Queries run with the rights of the person who runs them. Reports and monitors run with their
  owner's role; when the owner is gone, they run as a viewer. Views and dashboard widgets always
  run as a plain viewer, because everyone can read their output.

## Tables

| Table | Group | Time column (default window) | Contents |
|---|---|---|---|
| `logs` | Telemetry | `ts` (1 hour) | Log events |
| `spans` | Telemetry | `start_time` (1 hour) | APM spans |
| `traces` | Telemetry | `start_time` (1 hour) | One row per trace, rolled up from the spans that start in the range |
| `metrics` | Telemetry | `ts` (1 hour) | Metric points: raw points for recent data, 5-minute rollups for older data |
| `rum_events` | Telemetry | `ts` (1 hour) | Real user monitoring events (views, actions, resources, errors, vitals) |
| `events` | Telemetry | `ts` (30 days) | Change events: deploys, config changes, feature flags and custom events |
| `llm_spans` | Telemetry | `start_time` (1 hour) | LLM calls, tools and agent steps with tokens and cost |
| `error_issues` | Telemetry | `last_seen_at` (30 days) | Error tracking issues (grouped exceptions) |
| `monitors` | Monitoring | — | Uptime, synthetic and other monitors |
| `monitor_results` | Monitoring | `ts` (1 hour) | Individual monitor check results |
| `monitor_events` | Monitoring | `created_at` (30 days) | Monitor status changes |
| `hosts` | Monitoring | — | Infrastructure hosts |
| `alerts` | On-call | `created_at` (30 days) | Alerts that paged services |
| `incidents` | On-call | `created_at` (30 days) | Incidents (private incidents only for the people involved) |
| `incident_services` | On-call | — | One row per incident and affected service |
| `services` | On-call | — | Services that alerts page |
| `service_catalog` | On-call | — | Service catalog definitions: team, tier and the on-call service |
| `users` | On-call | — | Users |
| `schedules` | On-call | — | On-call schedules |
| `oncall_shifts` | On-call | `start_at` (7 days back, 7 days ahead) | Final on-call shifts of every schedule (layers and overrides applied) in the range |
| `oncall_now` | On-call | — | Who each service pages right now, per escalation level |
| `escalation_policies` | On-call | — | Escalation policies |
| `escalation_steps` | On-call | — | Steps of escalation policies |
| `slos` | On-call | — | Service level objectives |
| `audit_log` | Admin | `created_at` (30 days) | Audit log of every change (admins only) |

`oncall_shifts` and `oncall_now` are **computed** by the on-call engine for the query, with layers,
restrictions and overrides applied:

- `oncall_shifts` gives the final shifts in the range. With no range, it covers 7 days back and 7
  days ahead.
- `oncall_now` gives who each service pages right now, per escalation level.
- A computed table can have up to 50,000 rows per query. Narrow the time range beyond that.

The full column list of every table is in the [appendix](#appendix-columns). The editor's
**Schema** tab and `GET /explorer/schema` list the same columns.

### Reference tables (CSV)

Upload a CSV on **Tables & views**, or with `POST /explorer/tables`, and query it as
`reference.<name>`. Typical uploads are customers and their tiers, service owners, cost centres
and SLAs. You can then join them to telemetry.

- **Names**: start with a letter, then lower-case letters, digits and underscores, up to 63
  characters.
- **Headers** become column names: lower case, `_` for other characters, and a `_` suffix on
  reserved words. For example, `Customer ID` becomes `customer_id`.
- **Types** are inferred per column as the narrowest type every value fits: `bool` (`true`/`false`,
  `yes`/`no`, `t`/`f`, `y`/`n`), then `number`, then `timestamp` (values starting with
  `YYYY-MM-DD`), then `json`, and otherwise `text`.
  - Numbers with a leading zero or more than 15 digits stay text, so ZIP codes and long IDs keep
    their digits.
  - Override any column with `types: {"column": "text"}`.
  - Empty cells are `NULL`.
- **Limits**: 50,000 rows, 100 columns, 16 MB and 10,000 characters per cell. Uploading again with
  `replace: true` swaps the rows atomically.

```sql
SELECT c.name AS customer, c.tier, count(*) AS requests,
       round(p95(CAST(l.attributes['duration_ms'] AS number))) AS p95_ms
FROM logs l
JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
WHERE l.service = 'api-gateway'
GROUP BY c.name, c.tier
ORDER BY p95_ms DESC
LIMIT 10
```

### Materialized views

**Save as view** stores the result of a query as `views.<name>`, refreshed on a schedule. A view
works well for expensive aggregations that dashboards read often, such as gateway usage per hour,
or for joining data across longer ranges.

- `refreshMinutes` can be from 5 minutes to 7 days. The default is 60.
- `rangeMinutes` sets the window the query reads when it does not bound itself. Without it, the
  tables' default windows apply.
- A view keeps up to 100,000 rows. `uuid` and `interval` columns are stored as text.
- Refreshes run as a viewer, with a 2-minute timeout, and wait up to a minute for a free query
  slot. When a refresh fails, the previous rows stay and the error is shown on the table.
- `POST /explorer/tables/:id/refresh` refreshes a view now.

## Functions

Function names are case-insensitive. A function that is not listed here is rejected, and the error
suggests the closest listed name where there is one.

### Aggregate

| Function | Description |
|---|---|
| `count(*) · count(x) · count(DISTINCT x)` | Rows, or non-null values of x |
| `sum(x)` | Sum of numbers or intervals |
| `avg(x)` | Average of numbers or intervals (alias: `mean`) |
| `min(x)` | Smallest value |
| `max(x)` | Largest value |
| `count_if(condition)` | Rows where the condition is true |
| `sum_if(x, condition)` | Sum of x over rows where the condition is true |
| `avg_if(x, condition)` | Average of x over rows where the condition is true |
| `count_distinct(x)` | Distinct non-null values of x (alias: `approx_count_distinct`) |
| `stddev(x)` | Sample standard deviation (alias: `stddev_samp`) |
| `stddev_pop(x)` | Population standard deviation |
| `variance(x)` | Sample variance (alias: `var_samp`) |
| `var_pop(x)` | Population variance |
| `string_agg(x, separator)` | Values joined into one text |
| `bool_and(condition)` | True when the condition holds for every row (alias: `every`) |
| `bool_or(condition)` | True when the condition holds for any row |
| `first(x, by)` | Value of x on the row with the smallest `by` |
| `last(x, by)` | Value of x on the row with the largest `by` |
| `array_agg(x)` | Values collected into a JSON array (alias: `json_agg`) |

### Percentile

| Function | Description |
|---|---|
| `percentile(x, 0.95) · percentile(x, 95)` | Interpolated percentile of numbers or intervals |
| `median(x)` | Interpolated median (p50) |
| `p50(x) · p75(x) · p90(x) · p95(x) · p99(x) · p999(x)` | Shorthand percentiles: pNN(x) is percentile(x, NN) |
| `percentile_cont(0.95) WITHIN GROUP (ORDER BY x)` | Interpolated percentile (standard SQL form) |
| `percentile_disc(0.95) WITHIN GROUP (ORDER BY x)` | First value at or above the percentile |
| `mode() WITHIN GROUP (ORDER BY x)` | Most frequent value |

### Window

| Function | Description |
|---|---|
| `row_number() OVER (…)` | Row number within the partition, from 1 |
| `rank() OVER (…)` | Rank with gaps |
| `dense_rank() OVER (…)` | Rank without gaps |
| `percent_rank() OVER (…)` | Relative rank from 0 to 1 |
| `cume_dist() OVER (…)` | Cumulative distribution from 0 to 1 |
| `ntile(n) OVER (…)` | Bucket number from 1 to n |
| `lag(x[, offset[, default]]) OVER (…)` | Value of x on an earlier row |
| `lead(x[, offset[, default]]) OVER (…)` | Value of x on a later row |
| `first_value(x) OVER (…)` | First value in the window frame |
| `last_value(x) OVER (…)` | Last value in the window frame |
| `nth_value(x, n) OVER (…)` | n-th value in the window frame |

### Conditional

| Function | Description |
|---|---|
| `coalesce(a, b, …)` | First non-null argument (alias: `nvl`, `ifnull`) |
| `nullif(a, b)` | NULL when a = b, else a |
| `greatest(a, b, …)` | Largest argument |
| `least(a, b, …)` | Smallest argument |
| `if(condition, then[, else])` | then when the condition is true, else otherwise (alias: `iif`) |

### Math

| Function | Description |
|---|---|
| `abs(x)` | Absolute value |
| `ceil(x)` | Smallest integer ≥ x (alias: `ceiling`) |
| `floor(x)` | Largest integer ≤ x |
| `sign(x)` | -1, 0 or 1 |
| `sqrt(x)` | Square root |
| `cbrt(x)` | Cube root |
| `exp(x)` | e to the power x |
| `ln(x)` | Natural logarithm |
| `log(x) · log(base, x)` | Base-10 logarithm, or logarithm in a base |
| `log10(x)` | Base-10 logarithm |
| `power(x, y)` | x to the power y (alias: `pow`) |
| `pi()` | π |
| `round(x[, digits])` | Rounded to the nearest integer or to `digits` decimals |
| `trunc(x[, digits])` | Truncated toward zero (alias: `truncate`) |
| `mod(x, y)` | Remainder of x / y (NULL when y = 0) |
| `div(x, y)` | Integer quotient of x / y (NULL when y = 0) |

### Text

| Function | Description |
|---|---|
| `lower(text)` | Lower case |
| `upper(text)` | Upper case |
| `length(text)` | Number of characters (alias: `char_length`, `character_length`, `len`) |
| `trim(text[, characters])` | Removes spaces (or the characters) at both ends (alias: `btrim`) |
| `ltrim(text[, characters])` | Removes spaces (or the characters) at the start |
| `rtrim(text[, characters])` | Removes spaces (or the characters) at the end |
| `substr(text, start[, length])` | Part of the text, from 1-based start (alias: `substring`) |
| `replace(text, from, to)` | Replaces every occurrence |
| `concat(a, b, …)` | Joins values as text (NULLs are skipped) |
| `concat_ws(separator, a, b, …)` | Joins values with a separator |
| `left(text, n)` | First n characters |
| `right(text, n)` | Last n characters |
| `lpad(text, length[, fill])` | Pads at the start to the length |
| `rpad(text, length[, fill])` | Pads at the end to the length |
| `split_part(text, delimiter, n)` | n-th field (negative counts from the end) |
| `strpos(text, substring)` | 1-based position of the substring, 0 when absent |
| `starts_with(text, prefix)` | True when text starts with prefix |
| `ends_with(text, suffix)` | True when text ends with suffix |
| `contains(text, substring)` | True when text contains the substring |
| `md5(text)` | MD5 hash as hex |
| `reverse(text)` | Characters in reverse order |
| `initcap(text)` | First letter of each word in upper case |
| `to_char(x, 'YYYY-MM-DD HH24:MI')` | Formats a timestamp, interval or number |

### Regex

| Function | Description |
|---|---|
| `regexp_like(text, pattern[, 'i'])` | True when the text matches the regular expression (alias: `regexp_matches`) |
| `regexp_extract(text, pattern[, group])` | Text matched by a capture group (default 1, or the whole match without groups) |
| `regexp_replace(text, pattern, replacement[, 'gi'])` | Replaces matches (g: every match, i: ignore case) |

### Time

| Function | Description |
|---|---|
| `now()` | Time the query started (the same instant everywhere in the query) |
| `date_trunc('hour', ts)` | Truncates to second, minute, hour, day, week, month, quarter or year (UTC) |
| `time_bucket(interval '5 minutes', ts)` | Start of the fixed-size bucket containing ts |
| `bucket(ts, interval '5 minutes')` | Same as time_bucket with the arguments swapped |
| `date_part('hour', ts)` | A field of a timestamp or interval, like EXTRACT |
| `date_diff('minute', start, end)` | Whole units from start to end (millisecond … week) (alias: `datediff`) |
| `to_timestamp(epoch_seconds)` | Timestamp from Unix seconds |
| `epoch(ts)` | Unix seconds of a timestamp, or the seconds in an interval |
| `date(ts)` | Midnight (UTC) of the day |

### JSON

| Function | Description |
|---|---|
| `json_extract(json, 'key.path')` | Same as json['key.path'] (alias: `json_get`) |
| `json_typeof(json)` | object, array, string, number, boolean or null |
| `json_array_length(json)` | Length of a JSON array (NULL for other values) |
| `json_has(json, 'key')` | True when the object has the key (or the array has the string) |
| `json_contains(json, '{"a": 1}')` | True when the JSON contains the other JSON |
| `to_json(x)` | Any value as JSON |

### Conversion

| Function | Description |
|---|---|
| `to_number(text)` | Number from text (NULL when it is not a number) |
| `to_text(x)` | Any value as text |

## The editor

- **Layout**: the editor is a textarea with highlighting, a line gutter and **schema-aware
  autocomplete**. Suggestions appear as you type a name, and Ctrl+Space opens them anywhere. Enter
  or Tab accepts a suggestion; otherwise Tab indents. The side panel has four tabs: **Schema**
  (tables, columns and types, with your reference tables and views), **Saved**, **History** (with
  a button to clear it) and **Examples**.
- **Drafts**: the current draft, with its parameters and result settings, is kept in the
  browser's local storage.
  - `/explorer?q=<id>` opens a saved query.
  - `/explorer?sql=<text>` opens a draft, which **Copy link** produces.
- **Checking**: shortly after you stop typing, the server compiles the query
  (`POST /explorer/validate`) without running it. The line under the editor shows the output
  columns and the time range of each table. An error is underlined with a wavy line at its
  position.
  - **Explain** shows the estimated cost against the allowed maximum, the estimated rows and row
    width, and the tables and time ranges, before running.
  - Admins also see the generated SQL and the JSON plan.
- **Running**: long queries continue as background jobs, and **Cancel** stops them.
- **Result tabs**: **Table**, **Chart** and **Pivot**.
- **Table**:
  - **Filter rows** searches the result. Click a header to sort (ascending, descending, then
    off), drag a header edge to resize, and double-click the edge to fit the content.
  - Click a cell to inspect it in the footer, with **Copy value** and **Copy row JSON**. Arrow
    keys move between cells, and Cmd/Ctrl+C or a double-click copies a cell.
  - A timestamp column whose values are all at UTC midnight is shown as dates.
- **Chart**: **Line**, **Area**, **Bars**, **Top list** and **Pie**.
  - Pick the **X axis**, one or more **Y values** and an optional **Split by** column. Top list
    and pie take a **Label** and a single **Value**.
  - Bars and area can be **Stacked**.
  - Chart settings are saved with the query (`view`).
- **Pivot**: choose row and column fields and a value, then aggregate with Sum, Avg, Count, Min or
  Max. The pivot runs in the browser on the result, and **Download** saves it as CSV.
- **Computed columns**: the **Computed** button adds spreadsheet-style formulas over the result,
  evaluated in the browser, such as `error_pct = round(100 * errors / total, 2)` or
  `label = if(errors > 10, 'hot', 'ok')`. A formula can use the result's columns and the computed
  columns above it.
  - Operators are `+ - * / % ||`, comparisons, `and`/`or`/`not`, and `[column name]` for names with
    spaces.
  - Functions: `abs`, `ceil`, `floor`, `sqrt`, `ln`, `log10`, `exp`, `round`, `pow`, `min`, `max`,
    `coalesce`, `if`, `concat`, `lower`, `upper`, `trim`, `length`, `substr`, `contains`, `number`,
    `text`, `year`, `month`, `day`, `hour`, `minute`, `weekday` and `epoch_ms`.
- **Export**: the shown result, with computed columns, as CSV or JSON.

## Scheduled reports

A report runs a saved query on a cron schedule and sends the result to notification channels such
as Slack, email or webhooks, through the same delivery as other notices.

| Field | Notes |
| --- | --- |
| `queryId` | The saved query to run. Its `params`, overridden by the report's `params`. |
| `cron`, `timezone` | Standard 5-field cron in an IANA time zone (default `UTC`) |
| `rangeMinutes` | Window the query reads when it does not bound itself; default 7 days, at most 366 days |
| `format` | `table`: the first `maxRows` rows as a text table. `csv`: the message data also includes the result as CSV, up to 10,000 rows and 1 MB. |
| `maxRows` | 1–500, default 50 |
| `channelIds` | Up to 20 notification channels |

- Reports run with the owner's role, with a 2-minute timeout, and wait up to a minute for a free
  query slot.
- Each run is recorded with its status (`ok`, `partial` when some channels failed, or `error`), the
  row count, the duration, the deliveries and the error.
- `POST /explorer/reports/:id/run` sends a report now. `GET /explorer/reports/:id/runs` lists the
  last runs.

## SQL monitors

A SQL monitor runs a query on an interval and pages a service when a value crosses a threshold,
**per group**. It turns any question you can write in SQL into an alert, for example:

- the error rate of a customer tier;
- p95 latency per endpoint from span attributes;
- failed checkouts joined with a reference table;
- alerts acknowledged too slowly.

| Field | Notes |
| --- | --- |
| `sql`, `params` (or `queryId`) | The query. It is checked when saved: it must compile for its owner and return the value and group columns. |
| `valueColumn` | Numeric column compared with the threshold |
| `groupColumns` | Up to 10 columns. Each distinct combination is its own alert, such as `enterprise / eu-west`. Without group columns there is one alert. |
| `op`, `threshold` | `>`, `>=`, `<`, `<=`, `=` or `!=`; a number |
| `rangeMinutes` | Window each evaluation reads when the query does not bound itself; 1 minute to 7 days, default 15 |
| `intervalSeconds` | Every 30 seconds to 24 hours; default 60 |
| `serviceId`, `severity` | The service to page (its escalation policy applies), and `critical`/`high`/`warning`/`info` (default `critical`) |

How evaluation works:

- Each evaluation reads up to 5,000 rows. A group that appears on several rows breaches when any of
  its rows does. A `NULL` value never breaches.
- **Paging**: each newly breaching group opens an alert with `source = 'sql_monitor'` and the dedup
  key `sql:<monitorId>:<group>`. The alert's summary names the value, the group and the threshold,
  and its details include the query.
- **Limits on pages**: at most 50 groups page at once. Groups that already have an alert come first,
  then the groups furthest past the threshold. The rest are counted as `suppressed`. A group that is
  still breaching is not paged again, even after someone resolved its alert by hand. It pages again
  only after it recovers and breaches anew.
- **Resolving**: an alert resolves on its own when its group recovers or disappears from the
  result. Disabling or deleting a monitor, moving it to another service or changing its group
  columns resolves its open alerts.
- **Status**: the monitor's status is `ok`, `alert`, `error` (the query failed, and open alerts
  stay as they are), `pending` or `disabled`. Its state keeps the last value of every group.
- **Scheduling**: a monitor runs with its owner's role. A scheduled evaluation waits up to 30
  seconds for a free query slot.
- **Testing**: **Preview** (`POST /explorer/monitors/preview`) shows which groups would alert, with
  no side effects. **Evaluate now** (`POST /explorer/monitors/:id/evaluate`) runs a real
  evaluation.

```sql
-- Page when more than 5% of an enterprise tier's checkouts fail (group by tier)
SELECT c.tier,
       count(*) AS checkouts,
       round(100.0 * count_if(CAST(l.attributes['http.status_code'] AS number) >= 500) / count(*), 2) AS error_pct
FROM logs l
JOIN reference.customers c ON c.customer_id = l.attributes['customer.id']
WHERE l.service = 'api-gateway' AND l.attributes['http.route'] = '/v2/checkout'
GROUP BY c.tier
HAVING count(*) >= 20
```

With `valueColumn = error_pct`, `groupColumns = [tier]`, `op = >` and `threshold = 5`, each tier
pages on its own.

## Dashboard widget

On a signed-in dashboard, use **Edit → Add widget → SQL table**. Choose inline SQL or a shared saved query. Check the result preview, add the widget and save the dashboard. This table is never included in public links, snapshots or scheduled dashboard reports. The `sql` widget's `options` are:

- `{sql}`, or `{queryId}` of a **shared** saved query;
- optional `params`;
- optional `limit`, up to 10,000 (default 1,000).

Dashboard variables with a value fill `{{params}}` of the same name, over the widget's and the
saved query's values. The dashboard's time range is the picker range. Widgets run as a viewer and
wait up to 10 seconds for a free query slot.

## HTTP API

All routes are under `/api/v1`. Bodies are JSON. In the table, **R** means responder or above and
**V** means viewer.

| Method and path | Role | Purpose |
| --- | --- | --- |
| `POST /explorer/query` | V | Run `{sql, params?, from?, to?, limit?, timeoutMs?, waitMs?, queryId?}`. Answers the result, or `202` with a job after `waitMs` (default 15 s, at most 30 s; `0` always answers `202`). |
| `GET /explorer/jobs/:id`, `DELETE /explorer/jobs/:id` | V | Poll a job (`running`, `done`, `error`, `cancelled`, with `result` or `error`), or cancel it. Finished jobs are kept for 10 minutes, the last 20 per user. |
| `POST /explorer/validate` | V | Compile without running. Returns `{ok, columns, params, tables, limit, timeRanges, warnings}` or `{ok: false, params, error, code, position}`. |
| `POST /explorer/explain` | V | Planner estimate: `cost`, `maxCost` and `tooCostly`, `rows`, `width`, tables, time ranges and warnings. Admins also get `sql` and `plan`. |
| `GET /explorer/schema` | V | Visible tables with their columns and time columns, reference tables and views, functions, keywords and limits |
| `GET /explorer/examples`, `GET /explorer/status` | V | Built-in examples; the number of the caller's running queries and the database kind |
| `GET`/`POST /explorer/queries`, `GET`/`PATCH`/`DELETE /explorer/queries/:id` | V / R | Saved queries `{name, description?, sql, params?, view?, shared?}` |
| `POST /explorer/queries/:id/run` | V | Run a saved query, with optional `params`, `from`, `to`, `limit` and `timeoutMs` |
| `GET`/`DELETE /explorer/history`, `DELETE /explorer/history/:id` | V | The caller's editor history |
| `GET`/`POST /explorer/tables`, `GET`/`PATCH`/`DELETE /explorer/tables/:id` | V / R | Reference tables `{name, description?, csv, types?, replace?}` and views. `GET /:id` includes preview rows. |
| `POST /explorer/views`, `POST /explorer/tables/:id/refresh` | R | Create a view `{name, description?, sql, params?, rangeMinutes?, refreshMinutes}`; refresh one now |
| `GET`/`POST /explorer/reports`, `GET`/`PATCH`/`DELETE /explorer/reports/:id`, `POST /:id/run`, `GET /:id/runs` | V / R | Scheduled reports |
| `GET`/`POST /explorer/monitors`, `GET`/`PATCH`/`DELETE /explorer/monitors/:id`, `POST /:id/evaluate` | V / R | SQL monitors |
| `POST /explorer/monitors/preview` | V | `{sql, params?, valueColumn, groupColumns?, op?, threshold, rangeMinutes?}` → the groups and which would alert |

A result looks like this:

```json
{
  "columns": [{ "name": "service", "type": "text" }, { "name": "logs", "type": "number" }],
  "rows": [["checkout", 5120], ["api-gateway", 4410]],
  "stats": {
    "rowCount": 2, "truncated": false, "limit": 1000, "elapsedMs": 14, "planCost": 1830.5, "bytes": 52,
    "tables": ["logs"],
    "timeRanges": [{ "table": "logs", "alias": "logs", "from": "2026-12-11T09:00:00.000Z", "to": "2026-12-11T10:00:00.000Z", "source": "picker" }],
    "warnings": []
  }
}
```

Rows are arrays in column order. The column `type` is one of `number`, `text`, `bool`, `timestamp`,
`interval`, `json` or `uuid`. Timestamps are ISO-8601 strings, intervals are PostgreSQL interval
text such as `01:30:00` (use `epoch(x)` for seconds), and JSON is parsed.

## Using it from code

Other modules call the seam in `telemetry/explorer/index.ts`:

```ts
import { NIL_UUID, runSqlQuery } from '../telemetry/explorer';

const result = await runSqlQuery(ctx, {
  sql: 'SELECT service, count(*) AS n FROM logs GROUP BY service',
  params: {},
  from: Date.now() - 3_600_000,
  to: Date.now(),
  limit: 100,
  role: 'viewer',            // which tables are visible
  userId: NIL_UUID,          // which private incidents (NIL_UUID: none)
  source: 'api',             // recorded in the audit log
  queueMs: 10_000,           // wait for a slot instead of failing with 429
});
// result: { columns: [{ name, type }], rows: unknown[][], stats }
```

- **Inputs**: `timeoutMs`, `maxCost`, `signal` (an `AbortSignal`), `audit`, `history`, `entityId`
  and `now` are optional.
- **Failures**: errors the user can fix throw `ExplorerError` or `SqlError`. `explorerErrorBody(err)`
  turns them into `{status, body}` for the HTTP response above, and returns `null` for other
  errors.
- **Compiling only**: `compileSql(text, options)` compiles without running.
- **Catalog**: `TABLES`, `visibleTables(role)` and `FUNCTIONS` describe the catalog.

## Examples

Most of these queries are also in the editor's **Examples** tab, which has 16 in all.

Latency percentiles of entry spans:

```sql
SELECT service, resource, count(*) AS requests,
       p50(duration_ms) AS p50_ms, p95(duration_ms) AS p95_ms, p99(duration_ms) AS p99_ms
FROM spans
WHERE is_entry
GROUP BY service, resource
ORDER BY p95_ms DESC
LIMIT 25
```

HTTP status classes per minute:

```sql
SELECT time_bucket(interval '1 minute', start_time) AS minute,
       CASE WHEN http_status >= 500 THEN '5xx' WHEN http_status >= 400 THEN '4xx' ELSE '2xx/3xx' END AS class,
       count(*) AS requests
FROM spans
WHERE is_entry AND http_status IS NOT NULL
GROUP BY minute, class
ORDER BY minute
```

A metric per host, with the metric name as a parameter:

```sql
SELECT time_bucket(interval '5 minutes', ts) AS bucket, host, avg(value) AS value
FROM metrics
WHERE name = {{metric}}
GROUP BY bucket, host
ORDER BY bucket
```

Error rate by service, with whoever is on call for it right now:

```sql
WITH errors AS (
  SELECT service, count(*) AS logs, count_if(status IN ('error', 'critical')) AS errors
  FROM logs
  GROUP BY service
)
SELECT e.service, e.errors, round(100.0 * e.errors / e.logs, 2) AS error_pct,
       o.user_name AS on_call, o.schedule_name
FROM errors e
LEFT JOIN oncall_now o ON o.service_name = e.service AND o.level = 1
ORDER BY error_pct DESC
```

Time to acknowledge and resolve, per service:

```sql
SELECT service_name, count(*) AS alerts,
       round(median(ack_seconds) / 60, 1) AS mtta_min,
       round(p90(ack_seconds) / 60, 1) AS p90_tta_min,
       round(median(resolve_seconds) / 60, 1) AS mttr_min
FROM alerts
WHERE created_at > now() - interval '30 days'
GROUP BY service_name
ORDER BY alerts DESC
```

On-call hours per person and schedule:

```sql
SELECT user_name, schedule_name, round(sum(hours), 1) AS hours, count(*) AS shifts
FROM oncall_shifts
WHERE start_at >= date_trunc('month', now())
GROUP BY user_name, schedule_name
ORDER BY hours DESC
```

Alerts per day with a 7-day moving average (a window function):

```sql
WITH daily AS (
  SELECT date_trunc('day', created_at) AS day, count(*) AS alerts
  FROM alerts
  WHERE created_at > now() - interval '60 days'
  GROUP BY 1
)
SELECT day, alerts,
       round(avg(alerts) OVER (ORDER BY day ROWS BETWEEN 6 PRECEDING AND CURRENT ROW), 1) AS avg_7d
FROM daily
ORDER BY day
```

Uptime and latency of synthetic monitors:

```sql
SELECT monitor_name, location,
       round(100.0 * count_if(status = 'up') / count(*), 3) AS uptime_pct,
       round(p95(latency_ms)) AS p95_ms
FROM monitor_results
WHERE ts > now() - interval '24 hours'
GROUP BY monitor_name, location
ORDER BY uptime_pct
```

LLM cost per model:

```sql
SELECT coalesce(model, request_model) AS model, provider, count(*) AS calls,
       sum(total_tokens) AS tokens, round(sum(cost_usd), 4) AS cost_usd
FROM llm_spans
WHERE kind = 'llm'
GROUP BY 1, provider
ORDER BY cost_usd DESC NULLS LAST
```

Logs that mention a search term, grouped by message pattern:

```sql
SELECT fingerprint, service, count(*) AS n, min(message) AS example
FROM logs
WHERE message ILIKE '%{{term}}%'
GROUP BY fingerprint, service
ORDER BY n DESC
LIMIT 20
```

## Demo and development

`pnpm demo` runs `scripts/demo.ts`, which seeds every pillar through `scripts/demo-pillars.ts`. The
explorer's seed is in `scripts/demo-sql.ts` and includes:

- API gateway access logs with customer ids and routes, where only the enterprise tier's checkouts
  fail;
- two reference tables, `customers` and `service_owners`;
- the view `gateway_usage_hourly`;
- six saved queries, a weekly report, and a SQL monitor that pages on the enterprise checkout error
  rate.

For working on the explorer pages, run a dev server with an in-memory database:

```bash
PORT=4050 pnpm --filter @opsvorn/server exec tsx scripts/dev-sql.ts
```

It seeds the demo team, services and incidents, plus the explorer demo, then streams demo
telemetry in the background (`OPSVORN_DEV_TELEMETRY=0` skips it). Sign in as `dev@example.com`, or as
`grace@`, `alan@` or `katherine@example.com`, with the password `opsvorn-dev-pass`. Nothing is written
to disk.

## Tests

- `sql-dialect.test.ts`: the dialect, types, functions, time ranges and error messages, compiled and
  run against the database.
- `sql-fuzz.test.ts`: injection and escaping.
  - Hostile literals, `{{params}}` and names come back verbatim and never change the SQL.
  - Disguised statements, system catalogs and unlisted functions are rejected.
  - Random token streams, mutations of valid queries and grammar-built queries either fail with a
    user-facing error or compile into safe SQL. When run on the database, they never write.
  - Depth and size limits hold.
- `sql-api.test.ts`: the HTTP API, RBAC, async jobs and cancellation, saved queries, CSV tables,
  views, reports, monitors (paging, grouping, resolution and manual resolution), and the widget.

```bash
cd apps/server && OPSVORN_TEST_WORKERS=2 pnpm exec vitest run test/sql*.test.ts
```

## Appendix: columns

### logs

| Column | Type | Description |
|---|---|---|
| `ts` | timestamp | When the log was emitted |
| `status` | text | Severity: emergency … debug, error, warn, info |
| `service` | text | Service that emitted the log |
| `host` | text | Host name |
| `source` | text | Integration or log source |
| `env` | text | Environment tag |
| `message` | text | Log message |
| `attributes` | json | Structured attributes: attributes['http.status_code'] |
| `tags` | json | Tags: tags['team'] |
| `trace_id` | text | Trace correlation id |
| `span_id` | text | Span correlation id |
| `fingerprint` | text | Pattern fingerprint |
| `observed_at` | timestamp | When Opsvorn received the log |
| `id` | number | Log id |

### spans

| Column | Type | Description |
|---|---|---|
| `start_time` | timestamp | Span start |
| `end_time` | timestamp | Span end |
| `trace_id` | text | Trace id |
| `span_id` | text | Span id |
| `parent_span_id` | text | Parent span id (empty for roots) |
| `service` | text | Service |
| `name` | text | Operation name |
| `resource` | text | Resource, e.g. GET /users/{id} |
| `kind` | text | internal, server, client, producer or consumer |
| `duration_ms` | number | Duration in milliseconds |
| `status` | text | unset, ok or error |
| `status_message` | text | Error message |
| `is_entry` | bool | Service entry span |
| `env` | text | Environment |
| `host` | text | Host |
| `version` | text | Service version |
| `http_status` | number | HTTP status code |
| `peer_service` | text | Downstream dependency of client spans |
| `error_fingerprint` | text | Error tracking issue fingerprint |
| `attributes` | json | Span attributes: attributes['http.route'] |
| `resource_attributes` | json | Resource attributes |

### traces

| Column | Type | Description |
|---|---|---|
| `trace_id` | text | Trace id |
| `start_time` | timestamp | First span start |
| `end_time` | timestamp | Last span end |
| `duration_ms` | number | Trace duration in milliseconds |
| `span_count` | number | Spans in the trace |
| `error_count` | number | Spans with status error |
| `service` | text | Root service |
| `name` | text | Root operation |
| `resource` | text | Root resource |
| `env` | text | Root environment |
| `http_status` | number | Root HTTP status |
| `services` | json | Services in the trace (array) |

### metrics

| Column | Type | Description |
|---|---|---|
| `name` | text | Metric name |
| `ts` | timestamp | Point time |
| `value` | number | Average value in the point (sum / count) |
| `tags` | json | Series tags: tags['host'] |
| `host` | text | Host of the series |
| `count` | number | Samples in the point |
| `sum` | number | Sum of samples (counters: the delta) |
| `min` | number | Minimum sample |
| `max` | number | Maximum sample |
| `last` | number | Last sample |
| `series_id` | number | Series id |
| `resolution` | text | 'raw' points, or '5m' rollups for older data |

### rum_events

| Column | Type | Description |
|---|---|---|
| `ts` | timestamp | Event time |
| `app_id` | uuid | RUM application id |
| `app_name` | text | RUM application |
| `service` | text | Service of the application |
| `type` | text | view, action, resource, error, long_task or vital |
| `kind` | text | Sub-type |
| `session_id` | text | Session id |
| `view_id` | text | View id |
| `name` | text | Event name |
| `url` | text | URL |
| `host` | text | URL host |
| `path` | text | URL path |
| `route` | text | Route pattern |
| `duration_ms` | number | Duration |
| `status` | number | HTTP status of resources |
| `size_bytes` | number | Resource size |
| `fingerprint` | text | Error fingerprint |
| `trace_id` | text | Linked trace |
| `frustration` | text | Frustration signal |
| `env` | text | Environment |
| `version` | text | Application version |
| `browser` | text | Browser |
| `os` | text | Operating system |
| `device` | text | Device type |
| `country` | text | Country |
| `synthetic` | bool | From a synthetic test |
| `loading_time_ms` | number | View loading time |
| `lcp_ms` | number | Largest contentful paint |
| `fcp_ms` | number | First contentful paint |
| `inp_ms` | number | Interaction to next paint |
| `ttfb_ms` | number | Time to first byte |
| `cls` | number | Cumulative layout shift |
| `attributes` | json | Custom attributes |
| `id` | number | Event id |

### events

| Column | Type | Description |
|---|---|---|
| `ts` | timestamp | Event time |
| `kind` | text | deployment, config, feature_flag, infrastructure, alert or custom |
| `title` | text | Title |
| `text` | text | Body |
| `service` | text | Service |
| `env` | text | Environment |
| `version` | text | Version |
| `source` | text | Source |
| `author` | text | Author |
| `url` | text | Link |
| `alert_type` | text | info, success, warning or error |
| `priority` | text | normal or low |
| `host` | text | Host |
| `tags` | json | Tags |
| `meta` | json | Extra data |
| `id` | uuid | Event id |

### llm_spans

| Column | Type | Description |
|---|---|---|
| `start_time` | timestamp | Call start |
| `trace_id` | text | Trace id |
| `span_id` | text | Span id |
| `parent_span_id` | text | Parent span id |
| `service` | text | Service |
| `ml_app` | text | LLM application |
| `env` | text | Environment |
| `kind` | text | llm, embedding, tool, agent, workflow, retrieval… |
| `operation` | text | Operation |
| `name` | text | Span name |
| `provider` | text | Model provider |
| `model` | text | Model used |
| `request_model` | text | Model requested |
| `response_model` | text | Model reported by the provider |
| `input_tokens` | number | Prompt tokens |
| `output_tokens` | number | Completion tokens |
| `cache_read_tokens` | number | Cached prompt tokens read |
| `cache_write_tokens` | number | Cached prompt tokens written |
| `reasoning_tokens` | number | Reasoning tokens |
| `total_tokens` | number | All tokens |
| `cost_usd` | number | Estimated cost in USD |
| `cost_source` | text | Where the cost came from |
| `duration_ms` | number | Duration |
| `ttft_ms` | number | Time to first token |
| `status` | text | ok or error |
| `error_type` | text | Error type |
| `error_message` | text | Error message |
| `finish_reason` | text | Finish reason |
| `session_id` | text | Conversation or session id |
| `user_id` | text | End-user id |
| `tool_name` | text | Tool name |
| `template_id` | text | Prompt template id |
| `template_name` | text | Prompt template |
| `template_version` | text | Prompt template version |
| `input_preview` | text | Truncated prompt |
| `output_preview` | text | Truncated completion |
| `flags` | json | Quality and safety flags (array) |
| `checks` | json | Evaluation results |
| `params` | json | Request parameters |

### error_issues

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Issue id |
| `fingerprint` | text | Fingerprint |
| `service` | text | Service |
| `env` | text | Environment |
| `error_type` | text | Exception type |
| `message` | text | Message |
| `culprit` | text | Top frame |
| `resource` | text | Resource |
| `status` | text | unresolved, resolved or ignored |
| `count` | number | Occurrences |
| `first_seen_at` | timestamp | First seen |
| `last_seen_at` | timestamp | Last seen |
| `regressed_at` | timestamp | Regression time |
| `resolved_at` | timestamp | Resolution time |
| `assignee_id` | uuid | Assignee |
| `last_trace_id` | text | Latest trace |

### monitors

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Monitor id |
| `name` | text | Name |
| `type` | text | http, tcp, dns, browser, heartbeat… |
| `status` | text | up, down, degraded, pending, paused |
| `enabled` | bool | Enabled |
| `severity` | text | Alert severity |
| `service_id` | uuid | Paged service |
| `description` | text | Description |
| `interval_seconds` | number | Check interval |
| `timeout_ms` | number | Check timeout |
| `failure_threshold` | number | Failures before down |
| `recovery_threshold` | number | Successes before up |
| `runbook_url` | text | Runbook |
| `status_changed_at` | timestamp | Last status change |
| `last_check_at` | timestamp | Last check |
| `last_latency_ms` | number | Last latency |
| `last_message` | text | Last check message |
| `tags` | json | Tags (array) |
| `locations` | json | Probe locations (array) |
| `created_at` | timestamp | Created |
| `updated_at` | timestamp | Updated |

### monitor_results

| Column | Type | Description |
|---|---|---|
| `ts` | timestamp | Check time |
| `monitor_id` | uuid | Monitor |
| `monitor_name` | text | Monitor name |
| `monitor_type` | text | Monitor type |
| `location` | text | Probe location |
| `status` | text | up, down or degraded |
| `latency_ms` | number | Latency |
| `message` | text | Result message |
| `trace_id` | text | Trace of the check |
| `id` | number | Result id |

### monitor_events

| Column | Type | Description |
|---|---|---|
| `created_at` | timestamp | Change time |
| `monitor_id` | uuid | Monitor |
| `monitor_name` | text | Monitor name |
| `from_status` | text | Previous status |
| `to_status` | text | New status |
| `message` | text | Message |
| `id` | uuid | Event id |

### hosts

| Column | Type | Description |
|---|---|---|
| `name` | text | Host name |
| `tags` | json | Host tags |
| `meta` | json | Host metadata (os, cpu, platform…) |
| `sources` | json | Reporting sources (array) |
| `first_seen_at` | timestamp | First seen |
| `last_seen_at` | timestamp | Last seen |
| `last_report_at` | timestamp | Last agent report |
| `muted_until` | timestamp | Muted until |
| `muted_reason` | text | Mute reason |

### alerts

| Column | Type | Description |
|---|---|---|
| `id` | number | Alert number |
| `created_at` | timestamp | When the alert opened |
| `status` | text | triggered, acknowledged or resolved |
| `summary` | text | Summary |
| `details` | text | Details |
| `severity` | text | critical, high, warning or info |
| `source` | text | Origin: monitor, manual, api, an integration, sql_monitor… |
| `service_id` | uuid | Paged service |
| `service_name` | text | Paged service name |
| `monitor_id` | uuid | Monitor that raised it |
| `dedup_key` | text | Deduplication key |
| `dedup_count` | number | Duplicate events folded in |
| `escalation_step` | number | Current escalation step |
| `acknowledged_by` | uuid | User who acknowledged |
| `acknowledged_at` | timestamp | Acknowledgement time |
| `resolved_by` | uuid | User who resolved |
| `resolved_at` | timestamp | Resolution time |
| `last_event_at` | timestamp | Latest event |
| `ack_seconds` | number | Seconds to acknowledge |
| `resolve_seconds` | number | Seconds to resolve |
| `meta` | json | Extra data |

### incidents

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Incident id |
| `number` | number | INC number |
| `title` | text | Title |
| `created_at` | timestamp | Declared at |
| `state` | text | Lifecycle state |
| `status` | text | Status page status |
| `severity` | text | SEV-1 … SEV-5 or unknown |
| `impact` | text | Status page impact |
| `private` | bool | Private incident |
| `summary` | text | Summary |
| `root_cause` | text | Root cause |
| `customer_impact` | bool | Customers were impacted |
| `impact_scope` | text | Impact scope |
| `service_ids` | json | Affected service ids (array) |
| `tags` | json | Tags (array) |
| `roles` | json | Role holders by role |
| `commander_id` | uuid | Incident commander |
| `created_by` | uuid | Declared by |
| `alert_id` | number | Originating alert |
| `detected_at` | timestamp | Detection time |
| `acknowledged_at` | timestamp | Acknowledgement time |
| `stabilized_at` | timestamp | Stabilization time |
| `resolved_at` | timestamp | Resolution time |
| `impact_started_at` | timestamp | Impact start |
| `impact_ended_at` | timestamp | Impact end |
| `duration_seconds` | number | Declared to resolved, in seconds |

### incident_services

| Column | Type | Description |
|---|---|---|
| `incident_id` | uuid | Incident |
| `incident_number` | number | INC number |
| `service_id` | uuid | Service |
| `service_name` | text | Service name |
| `created_at` | timestamp | Incident declared at |

### services

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Service id |
| `name` | text | Name |
| `description` | text | Description |
| `escalation_policy_id` | uuid | Escalation policy |
| `escalation_policy` | text | Escalation policy name |
| `maintenance_until` | timestamp | In maintenance until |
| `created_at` | timestamp | Created |

### service_catalog

| Column | Type | Description |
|---|---|---|
| `service` | text | Service name (as in telemetry) |
| `display_name` | text | Display name |
| `description` | text | Description |
| `team` | text | Owning team |
| `tier` | text | Tier |
| `lifecycle` | text | Lifecycle |
| `oncall_service_id` | uuid | On-call service (services.id) |
| `runbook_url` | text | Runbook |
| `repo_url` | text | Repository |
| `docs_url` | text | Documentation |
| `chat_channel` | text | Chat channel |
| `tags` | json | Tags (array) |
| `created_at` | timestamp | Created |
| `updated_at` | timestamp | Updated |

### users

| Column | Type | Description |
|---|---|---|
| `id` | uuid | User id |
| `name` | text | Name |
| `email` | text | Email |
| `role` | text | owner, admin, responder or viewer |
| `timezone` | text | Time zone |
| `created_at` | timestamp | Created |

### schedules

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Schedule id |
| `name` | text | Name |
| `description` | text | Description |
| `team` | text | Team |
| `timezone` | text | Time zone |
| `layer_count` | number | Rotation layers |
| `layers` | json | Rotation layers |
| `owner_ids` | json | Owners (array) |
| `created_at` | timestamp | Created |
| `updated_at` | timestamp | Updated |

### oncall_shifts

| Column | Type | Description |
|---|---|---|
| `schedule_id` | uuid | Schedule |
| `schedule_name` | text | Schedule name |
| `team` | text | Team of the schedule |
| `user_id` | uuid | On-call user |
| `user_name` | text | On-call user name |
| `user_email` | text | On-call user email |
| `start_at` | timestamp | Shift start (clipped to the range) |
| `end_at` | timestamp | Shift end (clipped to the range) |
| `hours` | number | Hours on call within the range |

### oncall_now

| Column | Type | Description |
|---|---|---|
| `service_id` | uuid | Service |
| `service_name` | text | Service name |
| `policy_id` | uuid | Escalation policy |
| `policy_name` | text | Escalation policy name |
| `level` | number | Escalation level (1 = first paged) |
| `target_type` | text | user, schedule or channel |
| `schedule_id` | uuid | Schedule the user is on call for |
| `schedule_name` | text | Schedule name |
| `user_id` | uuid | User paged at this level now |
| `user_name` | text | User name |
| `user_email` | text | User email |

### escalation_policies

| Column | Type | Description |
|---|---|---|
| `id` | uuid | Policy id |
| `name` | text | Name |
| `description` | text | Description |
| `repeat` | number | Times the policy repeats |
| `created_at` | timestamp | Created |

### escalation_steps

| Column | Type | Description |
|---|---|---|
| `policy_id` | uuid | Policy |
| `policy_name` | text | Policy name |
| `level` | number | Level (1 = first) |
| `delay_minutes` | number | Minutes before escalating |
| `targets` | json | Targets: [{type: 'user'\|'schedule'\|'channel', id}] |

### slos

| Column | Type | Description |
|---|---|---|
| `id` | uuid | SLO id |
| `name` | text | Name |
| `description` | text | Description |
| `target` | number | Target, e.g. 99.9 |
| `window_days` | number | Window in days |
| `service_id` | uuid | Service |
| `monitor_ids` | json | Monitors (array) |
| `burn_alert` | bool | Burn-rate alerting |
| `created_at` | timestamp | Created |

### audit_log

| Column | Type | Description |
|---|---|---|
| `created_at` | timestamp | Time |
| `user_id` | uuid | Actor |
| `action` | text | Action, e.g. monitor.update |
| `entity_type` | text | Entity type |
| `entity_id` | text | Entity id |
| `meta` | json | Details |
| `id` | number | Entry id |
