# Generated metrics

Generated metrics turn logs, spans and RUM events into metrics. You give a filter, a measure (a
count or the distribution of a numeric field) and up to ten group-by fields. Opsvorn then writes a
metric point for each group every 10 seconds. The points go into the metric store, where dashboards,
monitors, SLOs and the metrics explorer query them like any other metric.

Generated metrics count **100% of ingested events**. The ingest taps see every log before exclusion
filters drop it from the index, and every span before trace sampling decides whether to keep it.
That makes the metric exact even when most of the raw data is never stored. Before you save a
definition, a preview runs it on retained data. A cardinality guard caps the number of series, and a
backfill can recompute up to 15 days of history from retained data.

| Where | What |
| --- | --- |
| `apps/server/src/shared/genmetrics.ts` | Types, sources, measures, limits, `genMetricQuery` (the metric query for a definition) |
| `apps/server/src/telemetry/genmetrics/fields.ts` | Field readers and filter matchers per source, group values, the RUM record, query compilation |
| `apps/server/src/telemetry/genmetrics/aggregator.ts` | In-memory aggregation per group and 10-second bucket, the `other` fold, samples for the metric store |
| `apps/server/src/telemetry/genmetrics/live.ts` | The ingest taps, the cluster-wide cardinality guard, RUM claims and the flush |
| `apps/server/src/telemetry/genmetrics/scan.ts` | Keyset scans of retained logs, spans and RUM events, shared by previews and backfills |
| `apps/server/src/telemetry/genmetrics/preview.ts` | Previews on retained data (nothing is written) |
| `apps/server/src/telemetry/genmetrics/backfill.ts` | Resumable backfills, plus maintenance (pruning the registry, claims and usage) |
| `apps/server/src/telemetry/genmetrics/definitions.ts` | Definition CRUD, validation, name checks and the metric catalog entry |
| `apps/server/src/telemetry/genmetrics/suggest.ts` | Field suggestions for the editor, sampled from recent data |
| `apps/server/src/telemetry/genmetrics/usage.ts` | Hourly usage, the list's sparkline, and the usage sources for metering |
| `apps/server/src/telemetry/genmetrics/runtime.ts` | The taps service and the background loops |
| `apps/server/src/api/genmetrics.ts` | The HTTP API |
| `apps/server/src/db/schema.ts` (`// ---- genmetrics`) | `genmetric_definitions`, `genmetric_series`, `genmetric_usage`, `genmetric_rum_claims` |
| `apps/web/src/pages/generated-metrics/` | The UI: list, editor with preview, detail; `links.tsx` holds the explorer buttons and the catalog badge |
| `apps/server/scripts/demo-genmetrics.ts`, `dev-genmetrics.ts`, `bench-genmetrics.ts` | Demo data, the dev server and the ingest benchmark |
| `apps/server/test/genmetrics-*.test.ts` | Live, backfill, API and demo tests |

```mermaid
flowchart LR
  I[Log, span and RUM intake] -- every event --> T[Taps]
  I --> X[Exclusion filters and sampling] --> S[(Stored logs, spans, RUM)]
  T --> A[In-memory aggregates per group and 10 s]
  A -- flush every 10 s --> G[Cardinality guard]
  G --> M[(Metric store)]
  S -- preview --> P[Preview chart]
  S -- backfill, before liveFrom --> G
  M --> Q[Dashboards, monitors, SLOs, explorer]
```

## Definitions

A definition has:

- a **name**: a dotted metric name such as `shop.checkout.errors`, matching
  `^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$`. The name must be unused: a live generated metric or
  an ingested metric with the same name gets a 409 ("… is already the name of an ingested metric").
  The name of a deleted generated metric can be reused, but only with the same kind (count or
  distribution), because its old points are still in the store.
- a **source**: `logs`, `spans` or `rum`. The name and the source can't change after creation.
- a **filter**: a query in the source's explorer syntax (for example
  `service:checkout status:error @http.status_code:>=500`), up to 2,000 characters. An empty filter
  matches everything. Errors carry the position of the problem, and the editor shows a caret under
  it.
- a **measure**:

  | Source | Count | Distribution |
  | --- | --- | --- |
  | Logs | Matching logs | A numeric attribute (`@duration`, `@order.total`) |
  | Spans | Matching spans, weighted by their sampling weight; optionally entry spans only (`entryOnly`). `errors` counts error spans. | `duration` (milliseconds) or a numeric attribute, with each span weighted |
  | RUM | Sessions, views, actions, errors, resources or long tasks (`rumEvent`) | Views: `lcp`, `inp`, `cls`, `fcp`, `ttfb` or `loading_time`. Actions, resources and long tasks: `duration`. |

  A distribution stores an exact count, sum, min and max for each point. With `percentiles` (the
  default), it also stores a sketch, so p50, p75, p90, p95 and p99 can be queried. RUM sessions
  marked synthetic (bots, browser tests) are left out unless `includeSynthetic` is set.
- **group-by**: up to ten fields, which may be reserved fields (`service`, `status`, `env`,
  `resource_name`, `view.name`, `country`…), tags or `@attributes`. Each becomes a tag on the
  metric, with any leading `@` stripped, so `@exception.type` becomes `exception.type`. An event
  that lacks a field is grouped under `n/a`. A session-count metric can only filter and group on
  what is known when a session starts (app, service, env, version, browser, os, device, country,
  synthetic).
- a **cardinality limit** (default 2,000, at most 20,000), plus an optional **unit**, a
  **description** (up to 500 characters) and an **owner**.

Saving also writes the metric catalog entry (type, unit and description). The metrics summary shows
generated metrics with a "generated from logs/spans/RUM" badge that links to the definition. The
detail page offers "Open in metrics explorer", "Create monitor" and "Add to dashboard", all on the
query that `genMetricQuery` builds: `sum:<name>{*} by {…}.as_count()` for counts and
`p95:<name>{*} by {…}` for distributions (`avg:` when percentiles are off).

Each explorer has a "Generate metric" button for the current search. The log explorer, the trace
explorer and the RUM explorer each open `/generated-metrics/new?source=…&query=…`.

## The cardinality guard

Each definition may write at most `cardinalityLimit` distinct groups per event-time hour. The first
groups of each hour get their own series. Groups that arrive after the limit is reached are folded
into a single series tagged `other` for every group-by field, so the totals stay exact. The limit
is cluster-wide. Every group of each hour is registered in `genmetric_series`, keyed by definition,
version, hour and group hash and ordered by a sequence. A group is admitted if its sequence is among
the first `limit` of that hour, whichever instance (live or backfill) registered it first.

The taps admit new groups optimistically in memory. Each flush confirms them against the registry,
and any group that lost the race is folded into `other` before its points are written. A
definition that folded groups within the last 2 hours shows the status **Over limit**. Its detail
page charts the events folded into `other` each hour. The preview estimates the series in the
busiest hour before you save, and warns when the estimate is over the limit.

## Live counting

`registerIngestTap` (from `telemetry/taps.ts`) gives the taps every batch of logs, spans and RUM
events that is written. Logs arrive after the log pipelines' processors, including the logs that
exclusion filters then drop. Spans arrive with their adjusted count (each stands for `weight`
spans), including the spans that ingestion sampling drops. The tap callbacks are synchronous and do
no I/O. For each enabled definition of the source, they match the event, read the group values and
add it to an in-memory aggregate keyed by group and 10-second bucket. Each event counts on the
instance that ingested it.

Every 10 seconds, on every instance, the flush loop (`genmetrics.flush`) does three things:

1. It resolves the cardinality guard for any new groups.
2. It claims RUM views, sessions and vitals in `genmetric_rum_claims`, where the first insert wins.
   A view is re-sent many times as it updates, and a session spans many batches and instances, but
   each counts once. A vital counts the first value seen.
3. It writes the points through `ingestMetrics` and adds hourly usage to `genmetric_usage`.

The live window has these limits:

- Live counting starts at the definition's `liveFrom` (the creation time). Events with an earlier
  event time are left to the backfill, so nothing is counted twice.
- Events more than 1 hour late, or more than 10 minutes in the future, are not counted.
- The instance that serves a create, update or delete reloads its definitions at once. Other
  instances reload at least every 30 seconds.

Each database (and so each test) has its own taps and aggregates, so two databases never mix.

### What the taps cost

`scripts/bench-genmetrics.ts` writes batches through the real `writeLogs` and `writeSpans` paths on
in-memory PGlite. It alternates rounds with no definitions (no taps registered) and with 20
definitions (10 on logs and 10 on spans, including distributions with percentiles, free-text and
attribute filters, three group-bys, and one definition over its limit). In one run:

| Path | No taps | With taps (20 definitions) | Overhead |
| --- | --- | --- | --- |
| `writeLogs` | 10,970 logs/s | 10,940 logs/s | 0.3% |
| `writeSpans` | 6,273 spans/s | 6,027 spans/s | 4.1% (partly run-to-run noise) |

Timed on their own, the taps cost about 2.5 µs per event for 10 definitions, or about 250 ns per
definition per event. A flush of 1,114 samples took 114 ms, outside the ingest path. Run
`pnpm --filter @opsvorn/server exec tsx scripts/bench-genmetrics.ts` with `BENCH_ROUNDS`,
`BENCH_BATCHES` and `BENCH_BATCH` to reproduce it.

## Preview

`POST /api/v1/generated-metrics/preview` runs an unsaved definition over retained data. The default
window is the last 15 minutes and the maximum is 24 hours. It returns:

- a chart of up to 60 points: the count, or the distribution's p95 (its average without
  percentiles);
- the 20 largest groups, each with its tags, value and events;
- the matching events and the rows read;
- the estimated series in the busiest hour, and whether that is over the limit;
- for distributions, a summary over the window: count, sum, min, max, p50, p95 and p99.

The scan reads newest first in chunks of 5,000 rows. After 200,000 rows or 8 seconds it stops,
marks the result partial and narrows the window to the part it read. Previews use the same
matchers, readers and aggregator as the live taps, so they match the live result on the same data,
and the tests check this. The editor re-runs the preview 600 ms after each change. The filter and
group-by boxes suggest fields sampled from the 500 most recent events of the last hour, or of the
last 24 hours if the hour is empty.

## Backfill

When you create a definition, you can recompute history (24 hours by default, at most 15 days, and
never beyond the source's retention). `POST /generated-metrics/:id/backfill` starts one later. The
leader's `genmetrics.backfill` loop reads retained data oldest first, in chunks of 10,000 rows. Each
chunk's points, usage, registry entries and cursor commit in one transaction, so a restart resumes
from the cursor without counting anything twice. A tick spends at most 1.5 seconds (and 20 chunks),
which keeps the leader responsive. After three failed attempts the backfill stops as `failed`, with
the error.

A backfill covers only the time before the metric was created, which is when live counting
started, so the boundary is counted exactly once.
Backfills read stored data, not 100% of ingest: logs that exclusion filters kept out of the index
and spans removed by sampling can't be recovered. A backfill can be cancelled with
`POST /generated-metrics/:id/backfill/cancel`. Its progress, rows read and state are shown on the
list and the detail page.

## Editing, disabling and deleting

- A change to the filter, measure or group-by is a **shape change**. The points written from then
  on follow the new definition, while earlier points keep the previous one and are not recomputed.
  The editor warns about this before you save. A running backfill is cancelled; if you restart it,
  it resumes from its cursor with the new definition. Switching between a count and a distribution
  isn't allowed; create a new metric instead.
- Changes to the unit, description, owner or limit apply at once. Unit and description also update
  the catalog. Every update increments the definition's `version`, which the taps, the guard
  registry and backfill chunks use to notice the change.
- **Disabling** stops counting and cancels a running backfill. Re-enabling sets `liveFrom` to the
  current time, so the disabled period stays empty.
- **Deleting** stops counting. The points already written stay in the metric store until retention
  removes them, and the name can be reused with the same kind.
- A **backfill** covers the time before the metric was created. Once one finishes, the next one
  extends further back, so a backfill never writes over points that already exist.

The status shown on the list is one of **Disabled**, **Backfilling**, **Over limit** or
**Active**.

## HTTP API

All routes are under `/api/v1`. Reads and previews need the viewer role; changes need responder.
Changes are audited on the `generated_metric` entity as `create`, `update`, `delete`, `backfill`
and `backfill_cancel`. A database holds at most 1,000 definitions.

| Method and path | What |
| --- | --- |
| `GET /generated-metrics` | Definitions, each with its status, series in the last hour, events over 24 hours and an hourly sparkline |
| `GET /generated-metrics/fields?source=&rumEvent=` | Field suggestions from recent events: field, kind, presence, whether it is numeric, and top values |
| `POST /generated-metrics/preview` | `{source, query, measure, groupBy, cardinalityLimit?, from?, to?}` returns the preview described above |
| `POST /generated-metrics` | Create; `backfill: {hours}` optionally starts a backfill. Returns 201. |
| `GET /generated-metrics/:id` | `{metric, usage}`: the definition, plus hourly events, samples, series and folded events over 7 days |
| `PATCH /generated-metrics/:id` | Update; returns `shapeChanged` |
| `DELETE /generated-metrics/:id` | Delete |
| `POST /generated-metrics/:id/backfill` | `{hours?}` starts a backfill |
| `POST /generated-metrics/:id/backfill/cancel` | Cancel the running backfill |

Validation errors return 400 with a message, and name conflicts return 409.

## Usage and metering

`genmetric_usage` keeps hourly events, samples, series and folded groups for each definition, for
35 days. `usage.ts` exposes them for metering:

- `generatedMetricsUsageSources` defines two products. `generated_metrics_series` averages the
  series per hour, billed per 100. `generated_metrics_samples` sums the points written, billed per
  million. Each source satisfies metering's `UsageSource` interface. The `genmetrics.taps`
  service registers them with metering when it starts and removes them when it stops.
- `generatedMetricsUsageByDay(ctx, from, to)` returns one row per day and metric, with the
  definition id, source, series, samples and events.

Both products are priced at 0, because generated series already count as `custom_metrics` in the
metric store.

## Generated metrics and pipeline processors

The ingest pipelines' `generate_metrics` processor (see [Pipelines](telemetry/pipelines.md)) turns
the logs and spans that reach a pipeline step into a count, sum or distribution, inline. It has no
preview on stored data, no backfill, no cluster-wide cardinality guard and no RUM source. Use
generated metrics for metrics you want to manage. Use the processor for quick metrics tied to a
pipeline.

The edge pipelines run first. Their sensitive data scanner, filters, quotas and routing act on
logs and spans before the taps see them. A log or span that an edge pipeline drops was never
ingested, so generated metrics don't count it. A span that a pipeline drops is still written for
trace metrics, so the taps receive it as not kept. Redaction also happens before the taps, so masked
values never become metric tags.

## Background loops

| Loop | Where | Every | What |
| --- | --- | --- | --- |
| `genmetrics.taps` (service) | All instances | n/a | Registers the taps and reloads definitions |
| `genmetrics.flush` | All instances | 10 s | Guard, RUM claims, points and usage |
| `genmetrics.backfill` | Leader | 5 s (first run after 20 s) | Runs pending backfills within the tick budget |
| `genmetrics.maintenance` | Leader | 10 min (first run after 5 min) | Prunes registry hours older than 3 hours, claims older than 2 days and usage older than 35 days, in batches of 5,000 |

## Demo and dev server

The demo seed (`scripts/demo-genmetrics.ts`) creates five metrics on the Acme Shop's telemetry. Each
has 24 hours of history, written directly:

- `shop.checkout.errors`: logs, failed checkouts by `@exception.type`. The monitor "Checkout errors
  (generated metric)" pages on it.
- `shop.payment.latency`: spans, Stripe and PayPal latency by `@peer.service`, with percentiles.
- `shop.orders.value`: spans, placed order value by `@country`.
- `shop.rum.lcp`: RUM, largest contentful paint by page.
- `shop.checkout.by_order`: logs, grouped by order id, which runs over its cardinality limit.

`PORT=4064 pnpm --filter @opsvorn/server exec tsx scripts/dev-genmetrics.ts` starts an in-memory
Opsvorn with the shop's traces, logs, metrics and RUM traffic plus these metrics. Sign in as
`dev@example.com` / `opsvorn-dev-pass`.

## Limits and known gaps

- Exclusion filters and sampling apply to stored data only, so previews and backfills see what was
  stored, while live counting sees everything.
- Events that arrive more than an hour late are not counted live. Events stamped after the
  creation time but ingested before it (clock skew of up to 10 minutes) are counted by neither the
  taps nor the backfill.
- A live RUM vital counts the first value seen for a view. The RUM store keeps the largest value.
- The disabled period of a re-enabled definition is not backfilled.
- Every update starts a new version with an empty guard registry, so the hour of an update can
  hold up to twice the limit of series. So can the hour a cancelled or failed backfill stopped in,
  if it is resumed after maintenance has pruned that hour's registry (about 4 hours).
- A backfill started before a shape change and resumed after it can mix the two definitions for
  the time it covers.
- Percentiles use the metric store's sketch (lower rank), so a small preview group can show p95
  equal to its maximum or minimum.
