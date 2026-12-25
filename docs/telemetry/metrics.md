# Metrics

Opsvorn stores numeric time series, such as host gauges, request counters and latency distributions, and queries them with a small expression language. One engine serves the metrics explorer (`/metrics`), the metrics summary (`/metrics/summary`), dashboards and query monitors. Intake adapters (OTLP, Datadog, Prometheus, StatsD…) all write through the same store function.

| Path | Contents |
| --- | --- |
| `apps/server/src/telemetry/metrics/store.ts` | Validation, series identity, 10-second buckets, `writeMetrics` |
| `apps/server/src/telemetry/metrics/sketch.ts` | Distribution sketches for percentiles |
| `apps/server/src/telemetry/metrics/rollups.ts`, `runtime.ts` | 5-minute rollups and retention, and the background loops that run them |
| `apps/server/src/telemetry/metrics/fetch.ts`, `evaluate.ts`, `functions.ts`, `query.ts` | Query engine |
| `apps/server/src/telemetry/metrics/catalog.ts` | Names, tags, catalog, metadata, volume |
| `apps/server/src/shared/metrics-query.ts` | Parser, formatter, function catalog and query-builder model, shared with the web app as `@shared/metrics-query` |
| `apps/server/src/shared/metrics.ts` | API types, limits and unit formatting (`@shared/metrics`) |
| `apps/server/src/api/metrics.ts` | REST API under `/api/v1/metrics` |
| `apps/web/src/pages/metrics/` | Explorer, summary and volume pages |

## Data model

### Series and metadata

A series is a metric name plus a set of tags. Its identity is the SHA-256 hash of the name and the tags sorted by key, so `{env:prod, host:a}` and `{host:a, env:prod}` are the same series. A sample's `host` is stored both as the tag `host`, so it can be filtered and grouped like any other tag, and in the indexed `metric_series.host` column.

Series rows are created on first write (`insert … on conflict do nothing`). Each process caches up to 50,000 hash-to-id entries and updates a series' `last_seen_at` at most once every 5 minutes, so a steady stream of writes doesn't keep rewriting series rows. Queries only read series that were seen during the queried range or up to 15 minutes before it.

`metric_metadata` has one row per metric name with its type, unit and description. The first writer sets the type. Unit and description are filled in by the first writer that sends them. Admins can change all three in the metrics summary or with `PATCH /metrics/:name/metadata`. The query engine uses the stored type to choose default aggregations, and the UI uses the unit to format axes.

### Metric types

| Type | What one sample means | What a bucket keeps | Defaults in queries |
| --- | --- | --- | --- |
| `gauge` | The value at a moment: CPU %, memory used, queue depth | Number of submissions (`count`), `sum`, `min`, `max`, `last` | `avg` over time and across series; gaps of up to 5 minutes are interpolated |
| `count` | The number of events since the previous report (a delta) | The deltas added up in `sum`; `count` is the number of submissions | `sum` over time and across series; gaps between reports read as 0; `.as_rate()` gives a per-second rate |
| `rate` | Events per second, already averaged by the sender | Same as a gauge | `avg`; `.as_count()` multiplies by the step |
| `distribution` | Many observations (latencies, payload sizes), sent one at a time or summarized | `count` = observations, `sum` = their total, `min`, `max`, sketch `bins` | `avg` = Σsum / Σcount (exact); `p50`…`p99` come from the sketch |

### Raw points: 10-second buckets

Raw points are pre-aggregated into 10-second buckets in `metric_points`. The primary key is `(series_id, ts)`, where `ts` is the bucket start. A write first merges its samples per bucket, then upserts them in statements of up to 1,000 rows:

```sql
on conflict (series_id, ts) do update set
  count = count + excluded.count,
  sum   = sum + excluded.sum,
  min   = least(min, excluded.min),
  max   = greatest(max, excluded.max),
  last  = excluded.last,
  bins  = <bin counts added key by key>
```

Within a batch, `last` follows sample timestamps; across batches the newest write wins. Every column is additive or a min/max, so any coarser bucket can be computed exactly from 10-second buckets. The average of a window is Σsum / Σcount, not an average of averages.

### Distributions and percentiles

Percentiles can't be derived from count, sum, min and max, so distribution points also carry a sketch: a JSON map from a logarithmic bin to the number of observations in it.

- A positive value `v` falls into bin `i = ceil(log(v) / log(γ))`, where `γ = (1 + α) / (1 − α)` and `α = 0.02`. Bin `i` covers `(γ^(i−1), γ^i]`.
- A quantile reports its bin's representative value `2·γ^i / (γ + 1)`, which is within 2% of every value in the bin. Percentiles therefore have a relative error of at most 2%. They're also clamped to the observed min and max.
- Negative values use mirrored bins (`n<i>`). Values closer to zero than 1e-9 share the bin `z`.
- Sketches merge by adding counts, so they combine exactly across samples, buckets, series and rollups. A stored sketch keeps at most 512 bins. Beyond that, the lowest bins are folded together, which keeps high percentiles accurate.

Writers fill the sketch from one of these sources (see [Writing metrics](#writing-metrics)):

- `observations: number[]`: individual values, such as StatsD timers or Datadog distribution points. This input is exact.
- `histogram: { bounds, counts }`: explicit buckets, as in OTLP or Prometheus. Each bucket's observations are placed at the bucket midpoint, clamped to the sample's min and max, so accuracy depends on the bucket layout.
- A plain `value`, which counts as one observation.

A distribution sample with only a `summary` counts towards `avg`, `sum`, `min`, `max` and `count`, but not towards percentiles. When a percentile query covers only some of the observations, it returns a warning that says so.

### Rollups

Raw points are kept for days, and 5-minute rollups in `metric_rollups` (same columns) are kept for months.

1. Every write records the 5-minute windows it touched in `metric_rollup_queue`.
2. The `metrics.rollups` loop runs on the leader every 60 seconds. It takes queued windows oldest first, up to 2,000 per run, and rebuilds each one from its raw points. The rebuild writes the recomputed aggregates with `on conflict do update`, using one statement for up to 12 contiguous windows. Sketch bins are merged in a second statement.
3. A queue row is deleted only if it wasn't marked again after the run started. A point that arrives late therefore causes its window to be rebuilt, and re-running a rollup always gives the same result.

Queries read rollups only for completed windows. The last 10 minutes, and any window still waiting in the queue, are read from raw points.

### Retention

The `metrics.retention` loop runs on the leader every 10 minutes and deletes data according to the telemetry retention setting:

| Setting | Default | Allowed | Applies to |
| --- | --- | --- | --- |
| `metricsRawDays` | 3 | 1–30 | `metric_points` and the rollup queue |
| `metricsRollupDays` | 90 | 1–800 | `metric_rollups` |
| (both) | The larger of the two | | Series not seen for that long; their points and rollups are deleted with them |

Deletes run in batches of 5,000 rows (1,000 for series), with at most 40 batches per table per run. A large backlog is spread over several runs instead of locking the tables.

### Tables

| Table | Key | Purpose |
| --- | --- | --- |
| `metric_metadata` | `name` | Type, unit and description |
| `metric_series` | `id` (`hash` is unique) | Name, tags (jsonb), host, created and last seen times. Indexed on `(name, last_seen_at)`, `host` and `last_seen_at` |
| `metric_points` | `(series_id, ts)` | 10-second buckets: `count` (bigint), `sum`, `min`, `max`, `last`, `bins` (jsonb) |
| `metric_rollups` | `(series_id, ts)` | 5-minute buckets with the same columns |
| `metric_rollup_queue` | `bucket` | 5-minute windows waiting for a rollup |

Everything is plain SQL that runs on embedded PGlite and on Postgres 16. No extensions are needed.

## Writing metrics

```ts
// apps/server/src/telemetry/metrics/store.ts
writeMetrics(ctx: Ctx, samples: MetricSample[]): Promise<WriteResult>
ingestMetrics(
  ctx: Ctx,
  samples: MetricSampleInput[],
  opts?: { maxPastMs?: number; maxFutureMs?: number; now?: number },
): Promise<WriteResult>
```

`writeMetrics` is the entry point for intake adapters. `ingestMetrics` takes the same samples plus options, such as a larger `maxPastMs` for backfills. A sample (`MetricSample` in `telemetry/types.ts`) looks like this:

```ts
{
  name: 'http.server.duration',
  kind: 'distribution',            // gauge | count | rate | distribution
  timestamp: 1765450000000,        // epoch ms
  value: 0.18,
  summary: { count: 120, sum: 21.6, min: 0.004, max: 1.9 }, // distributions that summarize many observations
  tags: { service: 'checkout', env: 'prod' },
  host: 'web-1',
  unit: 'second',
  description: 'Server-side request latency',
}
```

`MetricSampleInput` adds the optional distribution detail used for percentiles: `observations?: number[]` or `histogram?: { bounds: number[]; counts: number[] }`. In a histogram, `counts[i]` observations fell in `(bounds[i−1], bounds[i]]`, and `counts` has one more entry than `bounds`.

Each kind contributes to its bucket as follows:

| Kind | `count` | `sum` | `min` / `max` / `last` |
| --- | --- | --- | --- |
| gauge, rate | 1 | The value | The value |
| count | 1 | The value (the delta) | The value |
| distribution with `summary` | `summary.count` | `summary.sum` | `summary.min` / `summary.max`; `last` = sum / count |
| distribution with `observations` | Number of observations | Their total | From the observations |
| distribution with only a `value` | 1 | The value | The value |

Validation never throws. Bad samples are skipped and counted, and the result is `{ accepted, rejected, errors? }`, with up to 10 distinct messages such as `"cpu: timestamp is too old"`. Only database failures throw.

| Field | Rule |
| --- | --- |
| Name | Starts with a letter and contains letters, digits, `_` and `.`, up to 200 characters. Other characters are replaced by `_` (`http-requests/total` becomes `http_requests_total`) |
| Kind | `gauge`, `count`, `rate` or `distribution` |
| Value, summary, observations | Finite numbers. A summary needs `count ≥ 0` and `min ≤ max`. Up to 10,000 observations per sample |
| Timestamp | From 1 hour in the past to 10 minutes in the future. `ingestMetrics` can change both limits |
| Tags | Up to 50, including `host`. Keys up to 100 characters; characters other than letters, digits and `_ . - / @` become `_`. Values are trimmed to 200 characters |
| Unit, description | Trimmed to 50 and 500 characters |

A summary with `count: 0` is accepted but stores nothing.

## Query language

The explorer's code mode, the API, dashboards and query monitors all use the same language. The parser in `shared/metrics-query.ts` also runs in the browser, so editors validate expressions without a round trip.

### Metric queries

```text
avg:system.cpu.user{env:prod} by {host}
sum:http.server.requests{service:checkout, !status:2*}.as_rate()
p95:http.server.duration{env:prod} by {service}
max:system.mem.used{*}.rollup(max, 300)
```

A metric query has the form `[aggregator:]metric{filter} [by {tag, …}]`, followed by optional modifiers.

**Space aggregators** combine the series of a group at each point:

| Aggregator | Result |
| --- | --- |
| `avg` | Mean of the series. This is the default. For distributions, Σsum / Σcount over all observations |
| `sum` | Sum of the series. This is the default for counts. For distributions, the total of all observations |
| `min`, `max` | Smallest or largest value |
| `count` | Number of series reporting. For distributions, the number of observations |
| `p50`, `p75`, `p90`, `p95`, `p99`, `p99.9`, … | Percentile of all observations in the group (distributions only) |

**Tag filters** go inside `{…}`:

| Filter | Matches |
| --- | --- |
| `*` | Every series |
| `env:prod` | Tag `env` equal to `prod` |
| `host:web-*`, `host:web-?` | Globs: `*` matches any run of characters, `?` one character |
| `!env:dev` | Series without `env:dev`, including series without an `env` tag |
| `env` | Series that have the tag `env` |
| `env IN (prod, staging)`, `env NOT IN (dev, test)` | Any of the values, or none of them |
| `a:1, b:2` | Both (a comma means AND) |
| `(env:prod OR env:staging) AND NOT service:batch` | `AND`, `OR` and `NOT`, with parentheses |

Values that contain spaces or punctuation can be quoted: `{path:"/api/v1/orders"}`.

**Grouping**: `by {host}` or `by {service, env}` returns one series per distinct combination of values. A series without one of the tags falls into the group `N/A`.

**Modifiers** follow the query in any order:

| Modifier | Effect |
| --- | --- |
| `.rollup(method, seconds?)` | Time aggregation inside each step: `avg`, `sum`, `min`, `max`, `count` or `last`. The optional seconds set a minimum step |
| `.as_count()` | For counts, events per step (the default). For rates, the value × the step in seconds |
| `.as_rate()` | For counts, and for `sum` or `count` of distributions, the value per second (the value ÷ the step in seconds) |
| `.fill(mode, limitSeconds?)` | How missing points are filled: `null`, `zero`, `last` or `linear`. The limit caps the length of the gaps that get filled |

### Defaults and edge behavior

- **Time aggregation** is `sum` for counts and `avg` for everything else.
- **Gaps** in gauges, rates and distribution averages and percentiles are interpolated linearly when they're 5 minutes or shorter (or 2 steps, if that's longer). Counts, and the `count:` and `sum:` of distributions, read 0 between two reports but stay empty before the first and after the last report in the range, so a series that started an hour ago doesn't show a flat zero before it existed, and a histogram exported every 60 seconds doesn't count each export three times on a 20-second graph. `.fill(…)` overrides both defaults, and `.fill(null)` turns filling off.
- **The newest interval** of a live range is still filling up. Without a correction, sums and counts would dip at the right edge of the chart and could trigger "too low" alerts. For queries that add values up, the last point is computed over the most recent complete one-step window instead. That window ends at the newest finished 10-second bucket, or 5-minute bucket when the step is served by rollups. This applies to counts, `.rollup(sum)`, `.rollup(count)`, `.as_count()`, `.as_rate()`, and `sum` or `count` of distributions. Averages, gauges and percentiles keep the partial interval.

### Arithmetic and formulas

Expressions combine queries, numbers and functions with `+ - * /`, unary minus and parentheses:

```text
sum:http.server.errors{*}.as_count() / sum:http.server.requests{*}.as_count() * 100
avg:system.mem.used{*} by {host} / 1073741824
-sum:queue.depth{*} + 100
```

In the API and the explorer, queries can be named (`a`, `b`, `c`…) and combined by formulas that refer to them:

```text
a / b * 100
a - day_before(a)
(a + b) / 2
```

Binary operations match groups as follows:

- A number applies to every series (`a * 100`, `100 - a`).
- A single ungrouped series applies to every series on the other side, such as a per-host query divided by a total.
- Otherwise, series pair up when they agree on the tags both sides share. `a by {host}` / `b by {host}` divides per host, and `a by {host, env}` / `b by {env}` divides each host by its environment's total. Series without a match are dropped, and a warning appears when nothing matches. At most 1,000 pairs are produced.
- A missing point on either side, or a division by zero, gives a missing point.
- The unit is kept by `+` and `-` between series of the same unit, and by multiplying or dividing by a number. Other operations drop it.

### Functions

A function takes an expression as its first argument, followed by its parameters. Durations are seconds or strings such as `'30s'`, `'5m'`, `'1h'`, `'-1d'` and `'1w'`.

| Category | Functions |
| --- | --- |
| Arithmetic | `abs`, `log2`, `log10`, `sqrt` (missing where undefined), `cumsum` (running total), `integral` (running total of value × seconds) |
| Rate | `diff`, `monotonic_diff` (a counter reset counts as the new value), `derivative` (change per second), `per_second`, `per_minute`, `per_hour` (value per unit of time over the step) |
| Exclusion | `clamp_min(q, min)`, `clamp_max(q, max)`, `cutoff_min(q, threshold)`, `cutoff_max(q, threshold)` |
| Interpolation | `default_zero` |
| Smoothing | `moving_rollup(q, window, avg\|sum\|min\|max\|count\|median)`, `ewma_3`, `ewma_5`, `ewma_10`, `ewma_20`, `median_3`, `median_5`, `median_7`, `median_9` |
| Rank | `top(q, n=10, mean\|max\|min\|last\|area\|norm, desc\|asc)`, `bottom(q, n, by)`, `top5`, `top10`, `top15`, `top20`, `bottom5`, `bottom10`, `bottom15`, `bottom20` |
| Timeshift | `timeshift(q, '-1d')`, `hour_before`, `day_before`, `week_before`, `month_before` (28 days) |
| Algorithms | `anomalies(q, 'basic', bounds=2)`, `forecast(q, 'linear', deviations=1)`, `outliers(q, 'mad', tolerance=3, pct=20)`, `histogram_quantile(q, quantile)`, `age(q)` |
| Across series | `combine(q, sum\|avg\|min\|max\|count\|median, tags)`; `count_nonzero`, `count_not_null`: the number of series with a non-zero value, or with any value, at each point |

```text
top(avg:system.load.1{*} by {host}, 5, 'max')
moving_rollup(avg:system.cpu.user{env:prod}, '15m', 'max')
timeshift(sum:http.server.requests{*}.as_count(), '-1w')
anomalies(avg:queue.depth{*}, 'basic', 3)
forecast(avg:system.disk.used{host:db-1}, 'linear', 2)
outliers(avg:system.cpu.user{*} by {host}, 'mad', 3, 20)
histogram_quantile(sum:http_request_duration_seconds_bucket{*} by {le,service}.as_rate(), 0.95)
age(max:backup_last_success_timestamp_seconds{*} by {database})
combine(max:queue.depth{*} by {queue,region} / max:queue.limit{*} by {queue,region}, 'max', 'region')
```

`anomalies` and `forecast` add extra series, marked with `band` in API results:

- `anomalies` adds `upper` and `lower` bounds: the mean ± `bounds` × the standard deviation of the preceding points. The trailing window is about a twelfth of the range, between 5 and 60 points.
- `forecast` fits a least-squares line through the newest third of the points (at least 10) and projects it past `to` by a quarter of the range. It returns a `forecast` series with `upper` and `lower` bands at ± `deviations` × the prediction error. Its points continue past `to`, and its stats summarize the projection.

`outliers` keeps only the series that are more than `tolerance` median absolute deviations from the group's median at more than `pct` percent of their points. It needs at least 3 series.

`histogram_quantile` reads a quantile from the buckets of a Prometheus histogram that arrives through remote write. Group its query by `le` and by every tag you want to keep. Histograms that Opsvorn scrapes itself are stored as distributions, so ask those for `p95:` directly.

`combine` works on the result of an expression, so it can add up ratios or take the average of sums. Its tags are a quoted list such as `'region,env'`, and each combination of values becomes one series. Without tags, all series become one.

`age` turns a metric that reports a Unix time, in seconds or milliseconds, into the seconds since then: the age of the last backup, or the uptime of a host from its boot time. It is negative for times to come, so `-1 * age(q)` counts down to the expiry of a certificate.

Ranking functions rank the measured series, and each kept series keeps its bands. Most other functions, and arithmetic with a number, apply to the bands too. Arithmetic between two series drops bands.

### Errors

`tryParseMetricExpression(text, opts?)` returns `{ ok: true, expr }` or `{ ok: false, error, position }`, where `position` is a character offset into the text:

```ts
tryParseMetricExpression('avg:system.cpu.user{env:prod')
// { ok: false, error: 'Expected "}" to close the tag filter opened at character 19', position: 28 }
```

The API returns the same information with HTTP 400 as `{ error, position, query }`. `query` names the failing query or formula: `a`, `f1`, or `q` for an inline expression.

### Language limits

| Limit | Value |
| --- | --- |
| Expression length | 4,000 characters |
| Nesting depth and nodes | 32 levels and 300 nodes |
| Named queries and formulas per request | 10 each |
| Metric queries per request | 30 |
| Query names | A lowercase letter followed by up to 20 letters, digits or `_`. `q` and `f1`, `f2`… are reserved |
| Windows, time shifts and rollup seconds | Up to 400 days |

## How a query runs

1. **Step.** Without an explicit step, the engine picks a round step that gives about 300 points: 20 seconds for 1 hour, 1 minute for 4 hours, 5 minutes for a day and 1 hour for a week. An explicit step is rounded up to a multiple of 10 seconds. It's widened to cover `.rollup(…, seconds)`, to stay under 1,500 points per series, and to whole 5-minute rollups when the step is 5 minutes or more or the range starts before raw retention. Each widening adds a warning.
2. **Source.** Steps under 5 minutes within raw retention read `metric_points`. Coarser steps, and ranges that reach past raw retention, read `metric_rollups` for completed windows and raw points for the rest. The result's `resolution` is `raw`, `rollup` or `mixed`.
3. **Series.** Matching series are found by name through the `(name, last_seen_at)` index, and the tag filter is applied in SQL to the jsonb tags. Each metric query reads at most 5,000 series (the most recently active, with a warning) in at most 1,000 groups.
4. **Aggregation.** One SQL statement buckets the points with `floor((epoch_ms − start) / step)`, applies the time aggregation per series and bucket, then the space aggregation per group. Distributions aggregate observations directly: Σsum / Σcount for averages, and merged sketches for percentiles.
5. **Evaluation.** Modifiers, fills, functions and arithmetic run in memory over aligned arrays. A query used several times, such as `a` in two formulas, is fetched once.
6. **Output.** Each visible query or formula returns up to `maxSeries` series: 100 by default, and at most 500 per request, shared between the outputs. When there are more, the series with the largest average magnitude are kept and a warning is added. Each series has stats: min, max, avg, last, sum and the number of present points.

A 24-hour query over 200 series takes about 300–400 ms on PGlite and about 170 ms on Postgres (`apps/server/test/metrics-perf.test.ts`).

## API

All routes are under `/api/v1/metrics`. They need the viewer role, except metadata edits, which need the admin role.

### `POST /metrics/query`

```json
{
  "queries": {
    "a": "sum:http.server.requests{status:5*}.as_count()",
    "b": "sum:http.server.requests{*}.as_count()"
  },
  "formulas": [{ "expression": "a / b * 100", "alias": "Error rate" }],
  "hidden": ["a", "b"],
  "from": 1765400000000,
  "to": 1765486400000
}
```

| Field | Meaning |
| --- | --- |
| `query` | One inline expression, named `q` in results and errors |
| `queries` | Named queries, as `{ name: expression }` |
| `formulas` | Expressions over the named queries, as strings or `{ expression, alias }`. They're named `f1`, `f2`… |
| `hidden` | Named queries to evaluate for formulas but not return |
| `from`, `to` | Epoch milliseconds or ISO timestamps. The default is the last hour; the longest range is 800 days |
| `step` | Bucket width in milliseconds (optional) |
| `maxSeries` | Series per output, from 1 to 500 (default 100) |

The response looks like this:

```json
{
  "from": 1765400000000,
  "to": 1765486400000,
  "step": 300000,
  "resolution": "mixed",
  "tookMs": 42,
  "warnings": [],
  "series": [
    {
      "id": "f1:",
      "query": "f1",
      "expression": "a / b * 100",
      "group": {},
      "label": "Error rate",
      "points": [[1765400100000, 0.42], [1765400400000, null]],
      "unit": null,
      "band": null,
      "stats": { "min": 0.1, "max": 2.3, "avg": 0.4, "last": 0.38, "sum": 115.2, "count": 287 }
    }
  ]
}
```

Point timestamps are bucket starts. Invalid expressions return 400 with `{ error, position, query }`.

`GET /metrics/query?q=…&from=…&to=…&step=…&maxSeries=…` runs a single expression and returns the same response.

### Catalog and metadata

| Route | Returns |
| --- | --- |
| `GET /metrics/names?q=&limit=&hours=` | Metrics with series seen in the last `hours` (default 24, up to 720), prefix matches first, as `[{ name, type, unit }]`. `q` is a substring or a glob; `limit` is up to 100 |
| `GET /metrics/names?exact=queue.depth` | Exact metadata lookup for the query builder, independent of recent activity. Returns one matching name, type and unit or `[]` before metadata arrives. The full detail route still returns 404 for an unknown metric. |
| `GET /metrics/catalog?q=&tag=&limit=&cursor=` | `{ metrics: [{ name, type, unit, description, series, hosts, lastSeen, tagKeys }], nextCursor }`, ordered by name. `tag` is a tag filter such as `env:prod, service:web*`; `limit` is up to 200 |
| `GET /metrics/tags?metric=&q=&limit=` | Tag keys, for one metric or for all, as `{ keys: [{ key, values, series }] }` |
| `GET /metrics/tags?metric=&key=&q=&limit=` | Values of one key, most common first, as `{ values: [{ value, series }] }` |
| `GET /metrics/volume?limit=` | `{ totalSeries, activeSeries, metrics, top: [{ name, type, series, activeSeries, hosts, topTag }] }`: the metrics with the most series and the tag that drives their cardinality |
| `GET /metrics/:name` | Metadata; series, active series and host counts; first and last seen; each tag key with its distinct count and top values; samples and points per minute over the last 10 minutes. Returns 404 for unknown metrics |
| `PATCH /metrics/:name/metadata` | Admin only. The body is `{ type?, unit?, description? }`; `null` or `""` clears the unit or description. Audited as `metric.metadata.update`. Returns the updated detail |

## Using metrics from other features

Dashboards and query monitors evaluate expressions on the server with `telemetry/metrics/query.ts`:

```ts
queryMetricSeries(ctx, { query: string, from: number, to: number, step?: number, maxSeries?: number }): Promise<MetricQueryResult>
runMetricQuery(ctx, request: MetricQueryRequest, opts?: { now?: number }): Promise<MetricQueryResult>
```

`queryMetricSeries` evaluates one complete expression, which can contain several metric queries, arithmetic and functions. `runMetricQuery` takes the full API request with named queries and formulas. Both throw `MetricRequestError` (with `message`, `position` and `query`) for invalid input; database errors propagate. Every series has the shape `{ group, label, points: [ms, number | null][], unit, … }`. Logs and APM aggregations use the same shape, so charts and monitors can treat them alike.

To validate an expression without running it, use `tryParseMetricExpression(text, { refs?, formula? })` from `@shared/metrics-query`. `formatMetricExpr(expr)` prints the canonical form, and `METRIC_FUNCTIONS` describes every function and its parameters. For display, `formatMetricValue(value, unit)`, `unitLabel(unit)` and `metricChartScale(unit, maxAbs)` from `@shared/metrics` format values and pick one display unit per chart.

### Linking to the explorer

`/metrics?q=<url-encoded expression>` opens the explorer with that query. The time range uses the shared parameters: `t` (for example `t=4h`) or `from` and `to`. The rest of the explorer state is also kept in the URL:

| Parameter | Meaning |
| --- | --- |
| `q` (repeatable) | Queries in order (`a`, `b`, …). `name=expression` sets an explicit name |
| `f` (repeatable) and `fa` | Formulas and their aliases |
| `hide` | Comma-separated queries and formulas hidden from the chart |
| `viz` | `area` or `bars` (the default is a line chart) |
| `stack` | `1` to stack areas or bars |

## The explorer, summary and volume pages

- **Explorer (`/metrics`).** Each query row (`a`, `b`, `c`…) switches between a builder and a code editor. The builder has metric autocomplete, tag filter chips with value suggestions, the aggregator, group-by tags and a function pipeline with parameters. The code editor marks the position of errors. Formula rows combine the queries, and any row can be hidden. The chart can be a line, area or bar chart, optionally stacked, and dragging across it zooms in. Values are scaled into one unit per chart from the metric metadata, for example GiB, ms or request/s. The legend table lists each series' avg, min, max, last and sum; click a row to isolate the series, or a column header to sort. Warnings such as truncated series or widened steps appear above the chart. The copy menu copies each output as a single expression or the request as JSON, and the share menu copies a link with a relative or a fixed time range.
- **Summary (`/metrics/summary`).** A searchable table of metrics with type, unit, series, hosts and last seen. A drawer shows a sparkline, tag keys with their top values, the metadata editor (for admins) and links into the explorer.
- **Volume (`/metrics/volume`).** Series counts per metric and the tag that drives each metric's cardinality.

## Known limitations

- Percentiles need observations or histogram buckets. Summary-only distributions support `avg`, `sum`, `min`, `max` and `count`.
- A count series that stops reporting in the middle of a range, for example during an agent outage, reads as 0 for the gap rather than as missing data. Use `.fill(null)` to see the gap.
- The newest-interval correction assumes reports at least every 10 seconds. With less frequent exporters, the last point can still be off by up to one report.
- `forecast` only projects a linear trend, and `anomalies` uses a rolling mean and standard deviation without seasonality.
- There's no per-metric cardinality limit beyond the scan cap of 5,000 series per query. The volume page shows where cardinality comes from.
