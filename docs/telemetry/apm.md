# APM: traces, service analytics and error tracking

Opsvorn stores distributed traces and turns them into service analytics: a service catalog with RED
metrics (requests, errors, duration), service and resource pages, a trace explorer with span
analytics, a trace waterfall, a service map, and error tracking that groups exceptions into issues.
Its own synthetic HTTP and API checks write spans too, so a failed check links to the backend trace
it caused.

Everything runs in the Opsvorn server on the same database as the rest of the product: embedded PGlite
by default, or Postgres 16. No extensions are needed.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/traces/` | Span store, derivations, trace metrics, queries, background jobs |
| `apps/server/src/api/apm.ts` | REST API under `/api/v1/apm` |
| `apps/server/src/shared/apm.ts` | API types shared with the web app (`@shared/apm`) and the service-map layout |
| `apps/web/src/pages/apm/` | UI under `/apm` |
| `apps/server/src/telemetry/wire/sampling*.ts`, `weights.ts`, `apps/server/src/api/sampling.ts` | Sampling weights, rules, adaptive rates and Ingestion control (see [Sampling](#sampling)) |
| `apps/server/test/apm-*.test.ts` | Tests |

```mermaid
flowchart LR
  intake[OTLP / Zipkin intake] --> W[writeSpans]
  syn[Synthetic HTTP/API checks] -->|recordSyntheticTrace| W
  W --> N[normalize + derive<br>derive.ts]
  N --> S[(spans)]
  N --> P[(apm_pending_links)]
  N --> ST[(apm_stats<br>trace metrics)]
  N --> D[(apm_deps<br>dependency stats)]
  N --> C[(apm_services<br>apm_versions)]
  N --> E[(error_issues<br>error_stats)]
  L[apm-links loop] --> P
  L --> D
  R[apm-retention loop] --> S
  R --> ST
  R --> D
  API["/api/v1/apm"] --> S
  API --> ST
  API --> D
  API --> E
```

## Data model

All times are stored as `timestamptz`. Span start times keep microsecond precision; durations are
`float8` milliseconds with microsecond fractions.

### `spans`

One row per span, primary key `(trace_id, span_id)`.

| Column | Notes |
| --- | --- |
| `trace_id`, `span_id`, `parent_span_id` | Lowercase hex (32 / 16 / 16 characters) |
| `service`, `name`, `resource`, `kind` | `kind` is server, client, producer, consumer or internal; `resource` is always set (see [Resource names](#resource-names)) |
| `start_time`, `duration_ms` | Microsecond precision |
| `status`, `status_message` | unset, ok or error (after [error inference](#errors)) |
| `is_entry` | Top-level span of its service (see [Entry spans](#entry-spans)) |
| `env`, `host`, `version` | From the span input's `env`, `host` and `version` fields |
| `http_status`, `peer_service` | Derived |
| `attributes`, `resource_attributes`, `events`, `links` | `jsonb` |
| `error_fingerprint` | The error issue this span was grouped into |
| `weight` | Adjusted count: how many spans this one stands for after upstream sampling (1–10,000; 1 when it wasn't sampled). See [Sampling](#sampling) |
| `ingested_at` | Write time |

Indexes: `start_time`; `(service, start_time)`; `(service, start_time) where is_entry`;
`(service, resource, start_time, duration_ms) where is_entry`, which serves resource pages and the
slowest-request lists; `start_time where status = 'error'`; and
`(error_fingerprint, start_time)` for spans with a fingerprint.

### Trace metrics: `apm_stats`

Span retention is short, and sampling or retention must not change RED numbers. So every entry span
is also counted, at write time, into per-minute and per-hour buckets:

| Key | Values |
| --- | --- |
| `res` (60 or 3600 seconds), `ts`, `service`, `env`, `version`, `resource` | `hits`, `errors`, `dur_sum`, `dur_min`, `dur_max`, `http_2xx` … `http_5xx`, `hist` |

- `env` and `version` are `''` when the span has none.
- `resource = ''` is the service rollup, the row the service-level charts read. Other rows are per
  resource.
- Only entry spans are counted, so a service's requests are the requests it served, not every span
  it produced.
- Rows are merged on write: a batch is first aggregated in memory, then upserted with
  `hits = hits + excluded.hits`. Min and max are merged the same way, and sketches by adding bins.

**Latency sketch.** `hist` is a sparse log-linear histogram over microseconds, stored as a `jsonb`
object mapping bin to count. Every power of two is split into 16 linear sub-buckets, so a bin spans
at most 1/16 of its lower bound. Reporting a bin's midpoint bounds the relative error of any
quantile by 1/32 = **3.125 %**, and results are also clamped to the exact min/max. Quantiles use
nearest rank.

Sketches merge by adding counts. That is how a write batch is merged into stored rows, and how
queries combine the rows of a range. Minute and hour rows are both written at ingest. A typical row
holds 10–15 bins.

Apdex uses the same sketch: satisfied ≤ T, tolerating ≤ 4T, with T = 500 ms by default (`apdexT`).
The sketch lives in `sketch.ts`.

### Dependency stats: `apm_deps`

Calls between services, per minute and per hour. Key: `(res, ts, caller, env, callee, kind, peer)`.
Values: `callee_type`, `calls`, `errors`, `dur_sum`. Rows are recorded as follows:

| `kind` | Recorded for | Measured by |
| --- | --- | --- |
| `peer` | Every client/producer span with a derived peer (database, cache, queue, external host) | That span |
| `call` | A client span whose child is another service's entry span | The client span (latency as seen by the caller) |
| `async` | A producer span whose child is a consumer in another service | The consumer span |
| `direct` | Any other parent/child pair across services | The child span |

Parent/child pairs are found within a write batch. A server or consumer span whose parent is not in
its batch gets a row in `apm_pending_links` (trace id, span id, parent id and the child's dependency
fields). The `apm-links` job joins pending links to stored parents every 15 s. It claims each link by
deleting it in the same transaction as the dependency upsert, so concurrent or repeated runs never
double count. Links whose parent has not arrived within 10 minutes are dropped.

The service map reads these rows:

- A `call` row names the instrumented service behind a client span's peer. That peer's own `peer`
  rows are then not drawn as a separate external node.
- Producers publish to a queue node, and `async` rows link the queue to the consumer.

### Catalog: `apm_services`, `apm_versions`

- `apm_services` holds `(service, env)` with the service type, language and first/last seen.
  - The type is web, rpc, queue or custom. It comes from entry spans: a server span with HTTP
    attributes is web, with `rpc.system` it is rpc, a consumer is queue, and other roots are custom.
    The highest type seen wins (web > rpc > queue > custom).
  - The language comes from the resource attributes `telemetry.sdk.language`,
    `process.runtime.name` or `language`.
- `apm_versions` holds `(service, env, version)` with first/last seen. These rows become deploy
  markers on charts.
- Inferred services are databases, caches, queues and external APIs seen only through client spans.
  They come from the dependency stats.

### Error tracking: `error_issues`, `error_stats`

- `error_issues` has one row per fingerprint with:
  - service, env, error type, message, culprit (the top in-app frame, or the resource) and resource;
  - status (`open`, `resolved` or `ignored`), `count` and first/last seen;
  - `last_trace_id`, `assignee_id`, `resolved_at` and `regressed_at`;
  - a `sample` with the latest occurrence's stack, attributes and span summary.
- `error_stats` holds occurrences per `(fingerprint, minute, env)` for sparklines and charts.

## Writing spans

```ts
writeSpans(ctx: Ctx, spans: SpanInput[], opts?: { keep?: boolean; weight?: number }): Promise<WriteResult> // telemetry/traces/store.ts
```

`SpanInput` and `WriteResult` are defined in `telemetry/types.ts`. Times are epoch microseconds.

**Options**

- `keep: false` updates the trace metrics, dependencies, service catalog and error tracking without
  storing the spans, as for traces dropped by ingestion sampling. Parents must be in the same batch,
  and re-sending such spans counts them again.
- `weight` is an adjusted count: each span stands for that many spans (an integer from 1 to
  10,000), as for spans sampled 1-in-N upstream. Hits, errors, HTTP status classes, duration sums
  and latency sketches, dependency calls and error counts are scaled. Minimums and maximums are not,
  stored spans are kept once with the weight in `spans.weight`, and dependency edges resolved later
  from pending links count once. The demo uses it to seed a day of trace metrics from a reduced-rate
  simulation.

**Per-span overrides.** `SpanInput.weight` and `SpanInput.keep` win over the options, span by span,
so one batch can mix sampled and unsampled traces, or stored and counted-only ones. The intake sets
them from the sampling information each span carries (see [Sampling](#sampling)).
`SpanInput.sampling` names the mechanism the weight came from (`opsvorn`, `otel`, `jaeger`, `datadog`
or `none`) and only feeds the Ingestion control statistics.

**Validation**

Spans are rejected and counted in `rejected`, with a few reasons in `errors`, when:

- the trace id is not 32 hex characters, the span id is not 16, or either is all zeros;
- the start is missing, before 2000 or more than 24 h in the future;
- the duration is invalid or longer than 30 days.

Negative durations become 0. An invalid parent id, or one equal to the span id, is dropped. Unknown
kinds become `internal`. A missing service becomes `unknown_service`, and a missing name `span`.

**Limits** (`SPAN_LIMITS` in `derive.ts`). Long strings are cut and end with `…[truncated]`, and a
truncated attribute map gets `_opsvorn.truncated: true`.

| Limit | Value |
| --- | --- |
| Events, links per span | 128 each (extra counts in `_opsvorn.dropped_events` / `_opsvorn.dropped_links`) |
| Attribute keys per map | 256 |
| Attribute map size | 64 KB (the largest values are cut to 256 characters or dropped until the map fits; every key is kept) |
| Nesting depth / array items | 6 / 128 |
| String values | 4 KB; 32 KB for stack traces and SQL |
| Name / resource / service / tag values / status message | 300 / 500 / 100 / 200 / 2000 characters |

**Idempotency.** Spans are inserted with `on conflict (trace_id, span_id) do nothing`. Only rows
that were actually inserted update the trace metrics, dependency stats, catalog and issues, all in
the same transaction. A retried batch therefore never double counts. Each statement writes at most
500 spans, or 1000 rows of the other tables.

**Precision.** JavaScript dates drop microseconds, so start times are bound as ISO strings with six
fractional digits. A test checks the round trip on PGlite and Postgres.

## Sampling

Tracers often keep only a share of their traces. The intake reads the rate that kept each span and
stores the span with a weight, the number of spans it stands for: 1 / rate, rounded to a whole number
from 1 to 10,000. The rate comes from the Opsvorn SDKs' `opsvorn.sample_rate`, the OpenTelemetry
`tracestate`, Jaeger sampler tags or Datadog's sampling tags. See
[Sampling and ingestion control](../ingest/sampling.md#weights) for the exact sources.

- Trace metrics, dependency stats and error counts add each span's weight. Requests, errors,
  throughput, average latency and latency percentiles therefore estimate the traffic before
  sampling. Minimums and maximums are not scaled.
- Span analytics weigh counts, error rates and averages by `spans.weight`. Percentiles, minimums
  and maximums are taken over the stored spans.
- The trace explorer lists the stored traces.

Datadog tracers also send the traces their sampler drops. Those spans are written with
`keep: false`, so they count without being stored.

**Ingestion control** (`/apm/ingestion`) decides the rates Opsvorn serves back to tracers, as Datadog
`rate_by_service` and Jaeger remote sampling strategies. It is described in
[Sampling and ingestion control](../ingest/sampling.md). Its tables:

| Table | Holds |
| --- | --- |
| `sampling_rules` | Rules: service, environment and operation patterns, a fixed rate or an adaptive target, priority |
| `sampling_settings` | The default adaptive target, in one row (`id = 'global'`) |
| `sampling_rates` | Adaptive rates per service and environment, recomputed by the leader every 30 seconds |
| `sampling_stats` | Spans and root spans received, stored and estimated, and bytes, per minute, service, environment and mechanism (30 days) |

## Derivation rules

All rules are in `derive.ts` and are covered by `test/apm-derive.test.ts`. Attribute lookups accept
both the current OpenTelemetry semantic-convention names and the older ones, for example
`http.request.method` or `http.method`.

### Resource names

An explicit `resource` on the input wins. Otherwise the first matching rule applies:

| Span | Resource |
| --- | --- |
| Database (`db.system`) | Redis-like systems: the command (`GET`, `HSET`). Others: the operation and table from `db.operation` / `db.sql.table`, or parsed from the statement, as `SELECT users` |
| Messaging (`messaging.system`) | `<operation> <destination>`, for example `publish orders` (operation defaults to publish for producers and process for consumers) |
| RPC (`rpc.service`) | `<rpc.service>/<rpc.method>` |
| GraphQL | `<operation type> <operation name>` |
| HTTP client | `<METHOD> <host><normalized path>`, or `<METHOD> <host>` |
| HTTP server | `<METHOD> <http.route>`, or `<METHOD> <normalized path>` |
| Anything else | The span name |

Path normalization drops the query and fragment and replaces id-like segments with `?`:
`/users/42/orders/9f8e…` becomes `/users/?/orders/?`. Id-like segments are numbers, UUIDs, long hex
strings, prefixed ids such as `ord_123` or `usr-8f2k1`, and long tokens that mix letters and
digits.

### Statement obfuscation

Before anything is stored, `db.statement` and `db.query.text` are rewritten:

- **SQL:** string, number, hex and dollar-quoted literals become `?`. `IN (?, ?, ?)` lists and
  multi-row `VALUES` collapse. Identifiers, keywords and bind placeholders (`$1`, `:name`, `?`) are
  kept.
- **Redis-style commands:** the command and key are kept and values are hidden, as in
  `SET user:42 ?`.

### Peer service

Applies to client and producer spans only. The first match wins:

1. `peer.service`;
2. `db.system`, plus `db.name` when present (as in `postgresql:shop`);
3. `messaging.system`, plus the destination (as in `kafka:orders`);
4. `rpc.service`;
5. the server host from `server.address`, `net.peer.name`, `http.host` or the URL. The host is
   lowercased and `:80` and `:443` are stripped.

The peer type is db, cache, queue, rpc or http. It sets the icon on inferred services.

### Entry spans

A span is an entry span (top-level in its service) when it:

- has no parent; or
- is a server or consumer span; or
- has a parent in the same batch that belongs to another service.

Only entry spans feed the trace metrics. Search them with `entry:true` (or `top_level:true`).

### HTTP status

The HTTP status comes from `http.response.status_code` or `http.status_code`.

### Errors

A span becomes an error when:

- its status is error; or
- it has an `exception` event; or
- it has an error type or stack attribute (`exception.type`, `error.type`, `error.kind`,
  `exception.stacktrace`, `error.stack`); or
- it is a server span with HTTP status ≥ 500.

A missing status message is taken from the exception message, or set to `HTTP <code>`. When
`error.type` and `error.message` are missing, they are filled in. That makes them searchable and
usable for grouping.

## Error tracking

Not every error span becomes an issue occurrence:

- The span must be an error.
- The span must not come from `opsvorn-synthetics`. Synthetic failures belong to the monitor's own
  alerting.
- The span must carry an exception (a type or a stack trace), or be an entry span. This keeps one
  failure from being counted again by every client span that saw it.

**Fingerprint.** The fingerprint covers the service, the error type and the top five in-app stack
frames:

- Frames are normalized: line and column numbers, memory addresses, ids and hashes are stripped.
- Frames under `node_modules`, `site-packages`, the Go module cache, JDK and framework packages and
  similar paths are treated as library code.
- When no frame is in-app, the top three frames are used.
- Without a stack, the fingerprint is the service, the type, a normalized message pattern and the
  resource. The pattern replaces numbers, UUIDs, hex ids, IP addresses, URLs, e-mail addresses and
  long quoted strings.

Stack traces from V8, Java, Python, Ruby, Go, .NET and PHP are parsed.

**Lifecycle**

- A new fingerprint opens an issue.
- Every occurrence increments `count`, moves `last_seen_at` and `last_trace_id`, and replaces the
  sample.
- A **resolved** issue that occurs again after `resolved_at` is reopened, and `regressed_at` is set.
  The UI shows a *Regression* badge.
- An **ignored** issue keeps counting but stays ignored.
- Error spans store the issue fingerprint, so `error_fingerprint:<fp>` lists the traces of an
  issue.

**Alerting.** Error tracking monitors page on new issues, regressions and high-impact issues. They
read these issues directly; see [Query monitors](monitors.md#error-tracking-monitors).

## Searching spans

Span search uses the shared Opsvorn search syntax (`shared/search.ts`):

- implicit AND, `OR`, `NOT` or `-`, parentheses;
- `field:value` with `*` globs;
- comparisons (`@duration:>500ms`), ranges (`@duration:[100 TO 250]`) and `field:*` for existence;
- free text.

| Field | Meaning |
| --- | --- |
| `service`, `env`, `host`, `version` | Span tags |
| `status` | `ok`, `error`, `unset` |
| `kind` | `server`, `client`, `producer`, `consumer`, `internal` |
| `resource` / `resource_name` | Resource name |
| `name` / `operation_name` | Span name |
| `trace_id`, `span_id`, `parent_id` | Ids |
| `peer_service` / `@peer.service` | Derived peer |
| `entry` / `top_level`, `root` | Booleans |
| `error_fingerprint` | Issue fingerprint |
| `duration` / `@duration` | Milliseconds; units such as `ms`, `s`, `us` are accepted |
| `http.status_code` / `@http.status_code` / `@http.response.status_code` | Derived HTTP status |
| `timestamp` | Span start |
| Anything else, with or without `@` | Looked up in the span attributes, then the resource attributes |
| Free text | Matches resource and span name |

Examples:

- `service:checkout status:error @duration:>500ms`
- `resource:"GET /users/?" -env:staging`
- `@db.system:postgresql peer_service:postgresql*`

## Span analytics and trace metrics

```ts
aggregateSpans(ctx, {
  query: string, from: number, to: number,        // epoch ms
  step?: number,                                   // ms; omitted → one value per group (top list / query value)
  groupBy?: string[],                              // ≤ 4 search fields: service, resource, @http.method, …
  measure?: { agg: 'count' | 'error_rate' | 'avg' | 'min' | 'max' | 'p50' | 'p75' | 'p90' | 'p95' | 'p99', field?: string },
  entryOnly?: boolean,
  limit?: number,                                  // top groups by the measure (default 10, max 100)
  source?: 'auto' | 'spans' | 'metrics',           // default 'auto'
}): Promise<{ series: { group: Record<string, string>, points: [number, number | null][] }[], source: 'spans' | 'metrics' }>
```

The function lives in `telemetry/traces/query.ts`.

- With a `step`, the result is a timeseries. Empty buckets are 0 for `count` and `null` otherwise.
- Without a `step`, each group has a single point at `from`.
- Groups are the top `limit` by the measure over the whole range, in descending order. Missing
  group values are `N/A`.
- `error_rate` is a percentage. Durations are milliseconds.
- `field` defaults to `@duration`. Any numeric attribute works on the span path.

There are two ways to answer:

- **Span rows** (`source: 'spans'`). This path is exact and supports the full query language. It is
  limited to span retention and grows with span volume. Percentiles use `percentile_cont`. Counts,
  error rates and averages weigh each span by its `weight` (see [Sampling](#sampling)).
- **Trace metrics** (`source: 'metrics'`). This path reads `apm_stats` and covers 100 % of entry
  spans over the stats retention. It is used when the request:
  - has `entryOnly: true`;
  - measures `@duration` (or only counts or rates);
  - groups by and filters on nothing but `service`, `env`, `version` and `resource`, using terms,
    `OR`, `NOT` and `field:*`.

  Counts, error rates, averages, minimums and maximums match the span path, up to the partial
  minutes at the range edges. Percentiles come from the sketches (±3.125 %). The step is rounded up
  to whole minutes, or to whole hours from one hour up, and to whole hours when the range reaches
  past the minute-stats retention.

`auto` uses the trace metrics when the request qualifies and either:

- the range is at least 3 hours (`METRICS_MIN_RANGE`); or
- the range starts before span retention.

`metrics` uses them whenever the request qualifies, and otherwise falls back to spans. The response
says which source answered, and the trace explorer's Analytics tab shows it.

## Exports for monitors and dashboards

These functions are stable. They are exported from `apps/server/src/telemetry/traces/query.ts`.
`Point` is `[epochMs, number | null]`, the same shape metrics and logs use.

```ts
aggregateSpans(ctx, opts: AggregateSpansOptions): Promise<SpanAggregateResponse> // see above
METRICS_MIN_RANGE: number // 3 h

apmStats(ctx, {
  service: string, env?: string | null, resource?: string | null, version?: string | null,
  from: number, to: number, step?: number, apdexT?: number,
}): Promise<{
  step: number,
  requests: Point[], errors: Point[], errorRate: Point[],                  // errorRate in %
  p50: Point[], p75: Point[], p90: Point[], p95: Point[], p99: Point[], avg: Point[], max: Point[],
  totals: RedTotals, // requests, rps, errors, errorRate, avgMs, minMs, maxMs, p50…p99, apdex, totalMs
}>

listServices(ctx, { from: number, to: number, env?: string | null }): Promise<ApmServiceSummary[]>
// instrumented services active in the range: service, type, language, envs, RED totals, sparkline, lastSeen
```

- `apmStats` and `listServices` read the trace metrics only, so they are cheap for any range.
- `step` omitted picks about 120 buckets. Steps are whole minutes, at most 1500 buckets.

## HTTP API

All routes are under `/api/v1/apm`.

- Reads need the `viewer` role. Changing an issue needs `responder`, and the change is audited as
  `error_issue.update`.
- Times are epoch milliseconds. `to` defaults to now and `from` to one hour before (one day for
  errors).
- Ranges that are too long are shortened, keeping their end. The services, service, stats, service
  map, errors and aggregate endpoints allow 400 days. Span search, facets, hosts and resource pages
  allow 31 days.

| Method and path | Parameters | Returns |
| --- | --- | --- |
| `GET /envs` | | Environments with service counts, most recently active first |
| `GET /services` | `from`, `to`, `env`, `apdexT`, `inferred=false` to hide inferred services | Catalog: type, language, envs, requests, rps, errors, error rate, avg/p50/p75/p90/p95/p99, apdex, sparkline, last seen |
| `GET /services/:service` | `from`, `to`, `env`, `version`, `apdexT`, `step` | RED series (requests by status class, errors, error rate, p50/p95/p99), totals, versions (deploy markers), resources with RED and sparklines, downstream dependencies and upstream callers, top error issues |
| `GET /services/:service/hosts` | `from`, `to`, `env` | Hosts with RED (reads spans) |
| `GET /services/:service/resources` | `resource` (required), `from`, `to`, `env`, `apdexT`, `step` | RED series, totals, latency distribution, span summary (downstream service and operation: average spans per trace, share of execution time), slowest and error samples |
| `GET /stats` | `service` (required), `resource`, `version`, `env`, `from`, `to`, `step`, `apdexT` | `apmStats` |
| `POST /spans/search` | `{ query, from, to, entryOnly, limit ≤ 1000, cursor, sort: 'time' \| 'duration' }` | `{ spans, nextCursor }` (keyset cursor) |
| `POST /spans/facets` | `{ query, from, to, entryOnly, size ≤ 50 }` | Top values of service, resource, status, env, http.status_code, version, host and kind, plus a duration summary over the newest 50,000 matches (`sampled` says when that limit applied) |
| `POST /spans/aggregate` | `{ query, from, to, entryOnly, step, groupBy ≤ 4, measure, limit ≤ 100, source }` | `aggregateSpans` |
| `GET /traces/:traceId` | 32 hex characters (16-character ids are left-padded) | The trace tree (below), or 404 |
| `GET /service-map` | `from`, `to`, `env` | Nodes (services and inferred databases, caches, queues and hosts) with RED; edges with calls, rps, errors, error rate, avg latency and mode (sync or async) |
| `GET /errors` | `status` (open, resolved, ignored or all), `service`, `env`, `q`, `sort` (count, last_seen or first_seen), `from`, `to`, `limit ≤ 500` | Issues with occurrences in the range and sparklines, plus counts per status |
| `GET /errors/:id` | `from`, `to` | The issue with its latest sample, parsed frames (in-app flagged), occurrences, version/host/env/resource breakdowns and recent error spans |
| `PATCH /errors/:id` | `{ status?, assigneeId? \| null }` | The updated issue |

### Trace response

`GET /traces/:traceId` returns at most 10,000 spans, sets `truncated`, and reports `totalSpans`.
It also returns:

- `spans` in depth-first order, each with:
  - `depth` and `offsetMs`;
  - `selfMs`, the time not covered by its children;
  - `childCount`;
  - `critical`, the critical-path flag. Walking back from the end of a span, the child that finished
    last is the one the span waited for. That child is critical, and the walk continues from its
    start.
  - `orphan`, set when the span's parent is missing. Orphans are attached to the root.
- the root span and the trace start and duration;
- the error and orphan counts;
- per-service span count, errors, self time and share of execution time;
- `issues`, the error issues of the trace's error spans, keyed by fingerprint;
- `synthetic`, with the monitor id, name and location, when the root is an Opsvorn synthetic span.

The root is the earliest span without a parent. If there is none, it is the earliest span whose
parent is missing. Parent cycles in malformed data are cut.

## Synthetic ↔ trace correlation

HTTP checks, multi-step API checks and browser tests send a W3C `traceparent` header. Its parent id
is the span id of a synthetic client span recorded for the check, so the backend's server span
becomes a child of the check. Browser tests tag first-party page requests only.

1. `lib/crypto.ts` `newTraceparent(traceId?)` returns the header, the trace id and the span id.
2. `checks/http.ts`, `checks/api.ts` and `checks/browser.ts` record each request's start,
   duration, method, URL and status in `CheckOutcome.details.trace`. Steps share one trace id, and
   each step or traced request gets its own span id.
3. After the check result is committed, `engine/ingest.ts` calls
   `recordSyntheticTrace(ctx, monitor, locationId, outcome)` (`telemetry/traces/synthetic.ts`). The
   call is fire-and-forget, and errors are swallowed. Remote runners post results through the same
   ingest path, so their checks are traced too.
4. The spans written use service `opsvorn-synthetics`:
   - an HTTP check writes `synthetics.http`, a client span;
   - an API check writes a root `synthetics.api` span with one `synthetics.api.step` client span per
     step;
   - a browser test writes a root `synthetics.browser` span with one `synthetics.browser.step`
     client span per traced request or API step.
5. Client spans use the resource `<METHOD> <host><normalized path>`. Network steps (TCP, TLS, DNS,
   ping) use `<PROTOCOL> <host[:port]>` instead. Root spans use the monitor name. Attributes are:
   - `opsvorn.monitor.id`, `opsvorn.monitor.name`, `opsvorn.monitor.type`, `opsvorn.location`,
     `opsvorn.check.status`;
   - `http.method`, `http.url` without the query string or credentials, `server.address`,
     `http.status_code`;
   - for network steps, `network.protocol.name`, `opsvorn.step.target` and `server.address` in place
     of the `http.*` attributes;
   - `opsvorn.assertions` ("2/3 passed");
   - for API checks and browser tests, `opsvorn.steps` on the root and `opsvorn.step.name` and
     `opsvorn.step.index` on each step;
   - `synthetic: true`.

   A failed check produces error spans.

`check_results.trace_id` holds the trace id. The monitor's result drawer has a **View trace** button
that opens `/apm/traces/<traceId>`, and result rows with a trace show a trace icon. The trace view
shows a *Synthetic test* badge that links back to the monitor.

Browser checks do not send `traceparent` yet.

## UI

| Route | Page |
| --- | --- |
| `/apm` | Service catalog. Filters: env (`?env=`), instrumented or inferred (`?show=`), search. Sortable RED table with sparklines and service-type icons. Traces that Opsvorn writes about its own checks, CI pipeline runs and robots are listed separately under **Checks & automation** and don't count in the totals |
| `/apm/services/:service` | Service page (`?env=`, `?version=`, `?tab=resources\|dependencies\|errors\|traces\|hosts`). Synced RED charts with deploy markers and drag-zoom; links to logs and traces |
| `/apm/services/:service/resource?name=<resource>` | Resource page: RED charts, a latency histogram (drag a band to open those traces), span summary, slowest and error requests |
| `/apm/traces` | Trace explorer (`?q=`, `?spans=entry\|all`, `?view=list\|analytics`): facets with include/exclude, status histogram, results, and analytics (timeseries, top list or table of a measure grouped by up to two fields) |
| `/apm/traces/:traceId` | Trace view (`?span=<spanId>` selects and scrolls to a span; `?tab=waterfall\|flame\|spans\|services\|logs\|json`) |
| `/apm/map` | Service map (`?env=`, `?service=` selects a node) |
| `/apm/errors`, `/apm/errors/:id` | Error tracking (`?status=`, `?service=`, `?env=`, `?sort=`, `?q=`) and the issue page |
| `/apm/ingestion` | Ingestion control (`?tab=services\|rules\|how`; `?service=` opens a service's details): sampling per service, rules with a preview, and how sampling works (see [Sampling and ingestion control](../ingest/sampling.md#the-ingestion-control-page)) |

The trace view has:

- a waterfall with:
  - a time axis;
  - collapsible subtrees;
  - critical-path highlighting;
  - error markers;
  - a filter box;
  - a minimap with a draggable window;
  - keyboard navigation: `↑ ↓` or `j k` move; `→` or `l` expands or steps into the children; `←` or
    `h` collapses or jumps to the parent; Enter or Space toggles a subtree; Home, End, Page Up and
    Page Down jump; Escape clears the selection;
- a flame graph, a span list and a per-service breakdown;
- a JSON view;
- a span panel with:
  - attributes as a tree with copy buttons;
  - events, with exception stack traces rendered;
  - links to linked traces.

The Logs tab calls `POST /api/v1/logs/search` with `trace_id:<id>`. It shows "Logs are not
available" when that endpoint is missing, and links to `/logs?q=trace_id:<id>`.

Service colors come from a stable hash of the service name, so a service has the same color on
every page.

The service map uses its own layered layout (`layoutGraph` in `shared/apm.ts`):

1. Cycles are broken by depth-first search.
2. Layers are assigned by longest path in call direction.
3. Long edges get virtual nodes.
4. Node order comes from a few barycenter sweeps.

The map has pan and zoom with the wheel and drag. Clicking a node highlights its neighbors and opens
a side panel.

## Retention and background jobs

| Data | Kept |
| --- | --- |
| `spans` | `spansDays` from the telemetry retention settings |
| `apm_stats` / `apm_deps` minute rows | max(`spansDays`, 7) days |
| `apm_stats` / `apm_deps` hourly rows, `error_stats` | max(`metricsRollupDays`, 30) days |
| `apm_pending_links` | 10 minutes |
| `error_issues` | Forever (not affected by span retention) |

Trace metrics outlive spans on purpose. The service catalog, service pages and monitors keep working
over 30 days even when spans are kept for 3.

All three jobs run on the leader only:

| Job | Every | Does |
| --- | --- | --- |
| `apm-links` | 15 s | Resolves pending cross-batch parent links in batches of 2000, within a 5 s budget per run, and drops expired links |
| `apm-retention` | 10 min | Deletes expired rows in batches of 5000 |
| `apm-maintenance` | 5 min (PGlite only) | VACUUM and ANALYZE for the APM tables |

### PGlite maintenance

PGlite has no autovacuum, so tables are never analyzed. The planner then works from default guesses
(`reltuples = -1`) and can choose very slow plans on large tables. Dead rows from upserts and
retention are also never reclaimed.

`maintainTraceTables` in `maintenance.ts` applies autovacuum-like thresholds to the APM tables.
`maintainTables(ctx, tables)` does the same for any list of tables, so other modules can reuse it.
The thresholds are:

- VACUUM when there are more than 50 + 20 % dead rows, or more than 1000 + 20 % rows inserted since
  the last vacuum;
- ANALYZE when a table has pages but no statistics, or more than 50 + 10 % rows changed.

It uses a statistics target of 20. Activity counters are only flushed after
`pg_stat_force_next_flush()`. On Postgres, autovacuum does this job and the loop is not registered.

## Performance

Measured on PGlite, on a MacBook Pro (Apple M1 Pro, 16 GB) with a warm cache. The data was 24
hours of a simulated shop with 14 services: 91,000 traces, 893,000 spans and 651,000 entry spans.
Ingest ran at about 5,500 spans/s through `writeSpans`, in batches of about 1000 spans.

| Request (24 h unless noted) | Warm |
| --- | --- |
| `GET /services` | 37 ms |
| `GET /services/checkout` | 50 ms |
| `GET /services/checkout/resources` | 40 ms |
| `GET /service-map` | 17 ms |
| `GET /errors` | 5 ms |
| `POST /spans/search` (50 newest; `service:checkout status:error @duration:>500ms`) | 2–3 ms |
| `POST /spans/search` sorted by duration (1 h) | 61 ms |
| `POST /spans/facets` (1 h / 24 h) | 59 / 266 ms |
| `aggregateSpans` count by service, 5 min buckets: metrics / spans | 66 / 527 ms |
| `aggregateSpans` p95 by service, 5 min buckets: metrics / spans | 224 / 696 ms |
| `aggregateSpans` p95 by resource, top list: metrics / spans | 22 / 390 ms |
| `aggregateSpans` count by `@http.method` (attribute, spans only) | 2.0 s |
| `GET /traces/:id` | 1 ms |

## Limits and known gaps

- **Entry spans.** A non-server child whose cross-service parent arrives in a later batch is not an
  entry span. Its dependency is still recorded by `apm-links` if it is a server or consumer span.
- **Inferred services** have counts, errors and average latency from their callers, but no
  percentiles or Apdex.
- **Sketch approximations.**
  - Trace-metric percentiles are approximate (±3.125 %).
  - Trace-metric aggregates count whole minutes, so they include partial minutes at the range
    edges.
- **Path normalization.** Hashed asset names in paths are treated as ids and become `?`.
- **Peer hosts.** Only ports 80 and 443 are stripped from host names, so `api:8080` and `api:8081`
  are different peers.
- **Search.** Nested attribute objects match by flat dotted key or by path. Some deeply nested
  shapes may not match.
- **In-app detection.** It is heuristic. For example, `io.grpc` frames count as in-app.
- **Browser checks** don't propagate `traceparent` yet.
- **PGlite maintenance.** VACUUM and ANALYZE block PGlite briefly, from tens of milliseconds to a few
  seconds on very large tables.
- **Large spans.** Attribute values over the size limits are truncated, and maps over 64 KB lose
  their largest values.
- **Sampled spans.** Span-query percentiles, minimums and maximums are taken over the stored spans,
  without weights. Spans whose sampler doesn't record its rate weigh 1 (see
  [Sampling](../ingest/sampling.md#limitations)).
