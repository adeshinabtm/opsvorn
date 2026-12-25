# Usage & metering

Usage & metering is cost governance for Opsvorn itself. Every hour Opsvorn counts how much of each
product it was used for, such as hosts, custom metric series, indexed log events, spans, RUM
sessions and synthetic runs. It attributes that usage to teams, services, environments, ingest keys
and cost-center tags, and forecasts it to the end of the month. Opsvorn itself is free, so usage has
no cost until you enter your own prices, for example to charge teams for what they send. Budgets warn
before a limit is reached and page when one is exceeded or when usage suddenly spikes. To compare
what you spend on running Opsvorn with a commercial product, see
[Observability cost](telemetry/cost.md#observability-cost) (`/cost/observability`); the two pages link
to each other.

Usage & metering also includes Metrics without Limits:
- per-metric tag allowlists and blocklists that re-aggregate series as they're written;
- series caps per metric or ingest key;
- a cardinality explorer with spike alerts;
- a tag recommender driven by what queries, dashboards and monitors actually use;
- unused-metric detection with one-click "stop indexing".

This page covers Opsvorn's own usage. Cloud provider bills (AWS CUR and similar) are covered by
[cloud cost management](telemetry/cost.md).

| Where | What |
| --- | --- |
| `apps/server/src/shared/metering.ts` | Product catalog, billing math (commitments, on-demand, p99 host billing), forecast, spike detection, DTOs and settings defaults |
| `apps/server/src/telemetry/metering/collect.ts` | Usage collectors, cursors, `writeUsage`, the monthly rollup and retention |
| `apps/server/src/telemetry/metering/billing.ts` | Month models (month to date, forecast), attribution, top movers, hourly queries, CSV |
| `apps/server/src/telemetry/metering/budgets.ts` | Budget evaluation, usage anomalies, events, notifications and pages |
| `apps/server/src/telemetry/metering/cardinality.ts` | Cardinality explorer, metric detail, snapshots and spikes, recommender, unused metrics, tag configuration previews |
| `apps/server/src/telemetry/metering/hooks.ts` | The two hot-path hooks: metric writes and metric queries |
| `apps/server/src/telemetry/metering/flush.ts` | Writes the hooks' in-memory counters (points per key, key → metric, query usage, cap hits) |
| `apps/server/src/telemetry/metering/config.ts` | Settings, the price list and the write rules handed to the hooks |
| `apps/server/src/telemetry/metering/sources.ts` | `registerUsageSource` and `registerTeamResolver` for other modules |
| `apps/server/src/telemetry/metering/runtime.ts` | The background loops |
| `apps/server/src/api/usage.ts` | The HTTP API |
| `apps/web/src/pages/usage/` | The UI: overview, attribution, metrics, metric detail, budgets, prices and settings |
| `apps/server/scripts/demo-metering.ts`, `dev-metering.ts` | Demo data and the dev server |
| `apps/server/test/metering-*.test.ts` | Unit, API and benchmark tests |

```mermaid
flowchart LR
  subgraph hot[Hot paths]
    W[writeMetrics] -- hook 1 --> HW[meterMetricWrite]
    Q[Metric queries] -- hook 2 --> HQ[noteMetricQuery]
  end
  HW -- tag rules and caps --> W
  HW & HQ -- counters --> F[Flush every minute]
  F --> KU[(Key and query usage, cap hits)]
  S[(Hosts, series, logs, spans, RUM, LLM, profiles, check results)] --> C[Collectors every 5 min]
  RS[registerUsageSource] --> C
  F -- metric points --> UH
  C --> UH[(usage_hourly)]
  UH --> UM[(usage_monthly)]
  UH & UM --> B[Bill and forecast]
  P[(Price list)] --> B
  B --> BU[Budgets every 15 min]
  BU -- soft and forecast --> N[Notification channels]
  BU -- hard and anomaly --> A[Alert on the service]
  KU & MS[(metric_series)] --> CE[Cardinality, recommender, unused]
  CE -- spike --> A
```

## Concepts

### Products and billable quantities

A product is one metered thing with a unit, a billing block and an aggregation that turns a month
of hourly quantities into a billable quantity:

- **sum** adds the hours up (log events, spans, runs).
- **average** divides the sum by the hours in the month, so 100 series for half a month bill as 50.
- **peak** discards the top 1% of hours and bills the highest remaining hour. Over a 730-hour month,
  the 7 busiest hours are free; this is the p99 host billing used by public observability pricing.

| Product | Unit | Block | Aggregation |
| --- | --- | --- | --- |
| `seats` | users | 1 | peak |
| `infra_hosts` | hosts | 1 | peak |
| `apm_hosts` | hosts | 1 | peak |
| `custom_metrics` | series | 100 | average |
| `metric_points` | points | 1M | sum |
| `logs_ingested` | bytes | 1 GB | sum |
| `logs_indexed` | events | 1M | sum |
| `spans_ingested` | bytes | 1 GB | sum |
| `spans_indexed` | spans | 1M | sum |
| `traces` | traces | 1M | sum |
| `rum_sessions` | sessions | 1k | sum |
| `llm_spans` | requests (LLM spans) | 10k | sum |
| `profiles` | profiles | 1k | sum |
| `check_runs` | runs | 10k | sum |
| `synthetics_api` | runs | 10k | sum |
| `synthetics_browser` | runs | 1k | sum |
| `loadtest_vu_minutes` | VU-minutes | 1k | sum |
| `e2e_runs` | runs | 1k | sum |
| `rpa_runs` | runs | 1k | sum |

The last three products are external: the catalog knows them, but their usage only appears once
the owning module reports it through [`registerUsageSource`](#reporting-usage-from-another-module).
Products are grouped as on-call and incidents, infrastructure, metrics, logs, APM, RUM, synthetics, testing and other.

Metrics whose names start with a standard prefix aren't custom metrics and aren't billed as
`custom_metrics`. The standard prefixes are `system.`, `process.`, `docker.`, `container.`,
`containerd.`, `kubernetes.`, `kubernetes_state.`, `kube_`, `ntp.`, `datadog.`, `trace.`, `opsvorn.`,
`cost.`, `synthetics.`, `aws.`, `gcp.` and `azure.`.

### Price list, commitments and on-demand rates

Every product starts without a price: it's metered, but costs nothing. To show teams what their
usage costs you, an admin sets a price from **Usage → Prices** or `PUT /usage/prices/:product`. A price
can also carry:

- **a commitment:** a number of blocks bought up front at the unit price. The commitment is billed in
  full even when usage is lower, and month to date bills the elapsed share of it.
- **an on-demand price:** the rate for blocks above the commitment. Without one, overage is billed at
  the unit price.

So 14 blocks with a 10-block commitment at $5 and on-demand at $7 cost 10 × $5 + 4 × $7 = $78.
Removing a price stops billing the product. Today's price list also applies to past months.

### Month to date and forecast

The month model of each product holds the billable quantity and cost so far, plus a forecast of the
whole month:

- The daily trend is a least-squares line through the last 28 days, after removing weekday
  seasonality.
- Weekday factors scale the trend back up. They need at least 14 days of history; until then there's
  no weekday adjustment, only the trend.
- The remaining hours of the month are filled with each day's prediction: the day's total spread over
  24 hours for sum products, the mean hour for average products and the busiest hour for peak
  products. The actual and predicted hours are then billed together like a finished month, and the
  forecast is never lower than what has already accrued.

The overview compares the forecast with the previous month and lists the biggest movers: for each
product, the teams, services and ingest keys whose cost changed most over the last 7 days against the
7 days before (top 10).

### Attribution

Each hourly usage row carries a product, an ingest key, a service, an env, a team and the values of
the attribution tags. The attribution tags default to `cost-center` and are configured in
**Usage → Settings**. Attribution splits each product's bill by its hourly usage: a team that used 30%
of a product's event volume, host-hours or series-hours this month is attributed 30% of that product's
bill, commitment included. You can pivot by up to four dimensions at once: `team`, `service`, `env`,
`ingest_key`, `product` and `tag:<key>`.

The team of a row comes from, in order:
1. its `team` tag;
2. the service definition of its service;
3. the owner of the service in the software catalog;
4. any team resolver another module registered with `registerTeamResolver`.

## Collection

### Collectors

The leader runs the collectors every five minutes, first 45 seconds after startup. Each collector is
independent, so one failing never stops the others, and `POST /usage/refresh` runs them on demand.

| Product | Source | How |
| --- | --- | --- |
| `seats` | `users` | People who can respond (no viewers, service accounts or deactivated users) in each hour, for the whole workspace |
| `infra_hosts` | `hosts` | Distinct hosts seen in each hour (a high-water mark: an hour's count never drops) |
| `custom_metrics` | `metric_series` | Distinct custom series active in each hour, split across the ingest keys that send each metric |
| `metric_points` | Write hook | Points per ingest key, counted in memory and flushed every minute |
| `logs_indexed` | `logs` | New rows since a cursor, by the hour they were received |
| `logs_ingested`, `spans_ingested` | Intake byte accounting | Bytes per hour, split like the indexed volume of the same hour |
| `spans_indexed`, `traces`, `apm_hosts` | `spans` | Recounted per hour. Traces are root spans; an APM host counts once, under its busiest service |
| `rum_sessions`, `llm_spans`, `profiles` | Their tables | Recounted per hour, service and env. Synthetic RUM sessions are excluded |
| `check_runs`, `synthetics_api`, `synthetics_browser` | `check_results` | New results since a cursor, by monitor type, with the monitor's `team`, `service`, `env` and attribution tags |
| Registered products | `registerUsageSource` | The current and previous hour, replaced on each run |

There are three ways to write usage rows:

- **Recounts** replace whole hours: the hours since the last run and the hour before. They are
  idempotent, so a recount after a restart never double-counts.
- **Cursors** count rows whose ids are above the last counted id, within the last 24 hours. The
  cursor lags behind ids that may still be committed out of order, so rows inserted late are still
  counted once.
- **Counters** from the write hook are added to the current hour.

The first run, or a run after a long pause, backfills the last 24 hours.

### Rollups and retention

Every collection also rolls the current month up into `usage_monthly`, with the total, the peak hour
and the number of active hours per row. During the first two days of a month, the previous month is
rolled up as well. A daily prune keeps:

| Data | Retention |
| --- | --- |
| Hourly usage | `hourlyRetentionDays` (100 days by default, 35 to 400) |
| Monthly rollups | 13 months |
| Usage events | 180 days |
| Query usage and cardinality snapshots | 100 days |
| Key usage and cap hits | 35 days |

## Budgets and usage events

A budget is a monthly limit on the cost of every product (`*`), or on the cost or quantity of one
product. It can be scoped to one value of a dimension, such as `team = payments` or
`tag:cost-center = cc-1002`. Quantity budgets are expressed in billing blocks. Each budget has:

- **a soft limit**, which notifies the budget's channels;
- **a hard limit**, which pages the budget's service through a regular Opsvorn alert, with escalation,
  acknowledgement and the dedup key `metering:<budget id>`;
- **a forecast warning** (on by default): when the month's forecast will cross the lowest limit, the
  channels are told the day it's projected to happen, for example "projected to exceed $2,900 by
  the 23rd";
- **anomaly detection** (on by default): when the last complete hour is at least `anomalyFactor` times
  (3 by default) the median hour of the previous week, the budget's service is paged. A spike must
  also be worth at least half an average hour of the lowest limit, so a quiet product going from 2 to
  10 events an hour doesn't page.

Limits never block ingestion. The leader evaluates budgets every 15 minutes, after a refresh and when a
budget is created or edited. Each evaluation records the status (`ok`, `forecast`, `soft` or `hard`), month to
date, forecast and projected day: the day the forecast crosses the next limit not reached yet, so a
budget past its soft limit shows when it will hit the hard one. An alert raised by a budget resolves on
its own once the budget is back under its hard limit and the anomaly is over.

Events are recorded in `usage_events` and listed under **Usage → Budgets** and on the overview. Each
one fires once per budget and month (anomalies once per hour), so a long overage doesn't repeat itself.

| Kind | Raised by | Delivery |
| --- | --- | --- |
| `budget_soft` | Soft limit passed | Budget channels |
| `budget_forecast` | Forecast crosses the lowest limit | Budget channels |
| `budget_hard` | Hard limit passed | Page on the budget's service and its channels |
| `usage_anomaly` | Hourly spike | Page on the budget's service and its channels |
| `cardinality_spike` | A metric's daily series jumped | Page on `cardinalityPageServiceId` and the `cardinalityChannelIds` channels, if set |
| `cap_hit` | A series cap refused or folded series | Recorded only |

## Metrics without Limits

### Tag configurations

A tag configuration decides which tag keys of one metric stay indexed:

- **allow** mode indexes only the listed tags; **block** mode indexes everything except them;
- the host counts as the tag `host`, so an allowlist without `host` also drops the host;
- **percentiles** can be turned off for distributions, which keeps count, sum, min and max but drops
  the sketch.

The write hook applies a configuration as points arrive: it removes the tags that aren't indexed, so
samples that differed only by those tags land in the same series. The metrics store then merges them
like any points of one series in the same 10-second bucket: counts and sums add up, gauges keep
the last value along with min, max and average, and distributions merge their observations.

Configurations only change new writes. Series stored earlier keep their tags until they expire, and
removing a configuration indexes every tag again from the next write. A query that filters or groups
by a tag that is no longer indexed, or asks for a percentile that's turned off, returns a warning such
as `app.checkout.latency: user_id is no longer indexed`.

### Preview and safe apply

Before a configuration is saved, `POST /usage/metrics/tag-configs/preview` and the **Indexed tags**
editor on the metric's detail page show:

- the active series now and after the change, with the estimated monthly saving;
- the tags that would stop being indexed;
- the dashboards and monitors that filter or group by one of those tags, and how many recent queries
  did so.

Saving stores the before and after series counts with the configuration. Every instance reloads its
rules within 30 seconds; the instance that saved the change reloads immediately.

### Tag recommender

`GET /usage/metrics/recommendations` looks at custom metrics with at least 100 active series that
have no configuration. For each one, it keeps:

- the tags queries used in the last 30 days, recorded by the query hook;
- the tags dashboards and monitors filter or group by;
- `service`, `env`, `team`, the attribution tags and the `overflow` marker of capped series.

It proposes dropping everything else, largest tags first. The saving is the active series minus the
distinct combinations of the kept tags, priced at the custom metrics rate per series. Applying a
recommendation goes through the same preview.

### Unused metrics

A metric is unused when it was sent in the last 24 hours but no metric query has read it in the last
30 or 90 days. Dashboards, query monitors, the metrics explorer and the API all read through the same
query path, so each of them counts as a use. The list also shows how many dashboards and monitors
refer to the metric, such as a dashboard nobody has opened, so you can check them first.
**Stop indexing** applies an empty allowlist with percentiles off, which folds the metric into a
single series without deleting anything. Queries keep working on totals, and the configuration can be
removed at any time.

### Series caps

A series cap limits the distinct series of one metric (`scope: metric`) or one ingest key
(`scope: key`; the target `*` sets a default for every key) within an hour-long window. Once the cap is
full, series it has already admitted keep flowing. New series are handled by the cap's policy:

- **drop** refuses their points;
- **aggregate** folds them into one overflow series per metric, tagged `overflow:true`. The series
  keeps only its `service` and `env` and loses its host, so totals stay right.

Caps are enforced in memory, separately on each instance. Every minute, the flush records the number
of points dropped and folded, the series blocked and the metrics affected. The first cap hit of an
hour also records a `cap_hit` event titled with the metric or the ingest key's name. **Usage → Metrics
→ Caps** shows the live series per cap and the hits of the last 24 hours.

### Cardinality explorer and spikes

The explorer lists metrics by active series (seen in the last 24 hours) and by new series. For each
metric, the detail page shows:

- the cardinality of each tag key and its top values;
- daily series over time;
- the ingest keys and services the metric comes from;
- the dashboards, monitors and recent queries that use it;
- its configuration, if it has one.

Every hour the leader snapshots each metric's daily cardinality. A metric spikes when today's series
are at least `cardinalitySpikeFactor` (3 by default) times the median of the previous week's days,
and at least `cardinalitySpikeMinSeries` (1,000 by default) more than it. It needs 3 or more days of
history. A spike records one `cardinality_spike` event per metric and day, naming the tag with the
most values. It notifies the configured channels and pages the configured service, and the page resolves
once the spike is over.

## The hot-path hooks

Metering adds exactly two calls to the metrics hot paths. Neither one touches the database: they read
an in-memory snapshot of the rules, which every instance reloads every 30 seconds, and update
in-memory counters that are flushed once a minute.

1. **`meterMetricWrite`**, the first line of `ingestMetrics` (`telemetry/metrics/store.ts`):
   - counts points per ingest key;
   - samples every 32nd point to learn which key sends which metric;
   - applies tag configurations and series caps.

   Without rules it returns the same array without looking at individual samples. With rules it
   returns a new array and never mutates the caller's objects.
2. **`noteMetricQuery`**, in `runMetricQuery` (`telemetry/metrics/query.ts`): records the metrics,
   tags and aggregations each query uses, which feeds the recommender and unused-metric detection. It
   also adds the warnings about tags that are no longer indexed.

Both hooks fail open: an error is counted (`meteringHookStats()`) and the batch or query goes through
unchanged. The tests inject a fault with `injectMeteringFault` to check this.

The cost of the write hook on a 10,000-point batch, measured by `test/metering-bench.test.ts` with
`OPSVORN_BENCH=1` on a developer laptop:

| Rules | Hook time | Share of a PGlite write of 10,000 points (about 0.5 s) |
| --- | --- | --- |
| None | about 0.02 ms | under 0.01% |
| Tag allowlist on the metric | about 1.7 ms | about 0.4% |
| Tag allowlist and series cap on the metric | about 3.7 ms | about 0.8% |

On a heavily loaded machine, the same runs took about 0.2 ms, 11 ms and 54 ms against a write of
about 2 s, which is still under 3% of the write.

Ingest keys are attributed through `withIngestKey(keyId, fn)`. Metric writes made synchronously inside
`fn` count against that key; `writeMetrics` reads the key before its first `await`. An intake route
wraps its delivery, for example `await withIngestKey(principal.keyId, () => deliver(ctx, 'metrics', …))`,
because `deliver` calls `writeMetrics` before it awaits anything.

## Background loops

| Loop | Every | Runs on |
| --- | --- | --- |
| `metering.collect`: collectors and the monthly rollup | 5 minutes, first after 45 seconds | Leader |
| `metering.budgets`: budget evaluation | 15 minutes | Leader |
| `metering.cardinality`: snapshots and spikes | 60 minutes | Leader |
| `metering.prune`: retention | Daily | Leader |
| `metering.rules`: reload tag configurations and caps | 30 seconds | Every instance |
| `metering.flush`: write the hook counters | 1 minute | Every instance |

The `metering.hooks` service loads the rules at startup and flushes the counters one last time at
shutdown. A failed flush puts the counters back for the next one.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `attributionTags` | `["cost-center"]` | Tag keys stored on usage rows and offered as `tag:<key>` dimensions (up to 10) |
| `currency` | `USD` | Currency shown with prices and costs. No conversion is done |
| `cardinalitySpikeFactor` | 3 | How many times its usual series a metric needs to spike |
| `cardinalitySpikeMinSeries` | 1000 | The minimum increase in series for a spike |
| `cardinalityChannelIds` | none | Channels notified of cardinality spikes |
| `cardinalityPageServiceId` | none | The service paged for cardinality spikes |
| `hourlyRetentionDays` | 100 | How long hourly usage is kept |

## Roles

- **Viewers** see everything and can preview tag configurations.
- **Responders** also manage budgets.
- **Admins** also manage prices, settings, tag configurations and series caps, and can trigger a
  refresh. These change what's indexed or billed for everyone.

## API reference

Every route is under `/api/v1` and needs a session or an API key. Routes marked CSV take
`format=csv` and return a file download.

| Method and path | Role | Purpose |
| --- | --- | --- |
| `GET /usage/summary?month=YYYY-MM` | viewer | Month to date, forecast and the previous month per product; daily cost; teams; movers; budgets; recent events |
| `GET /usage/estimated-cost?month=` | viewer | The bill per product: quantity, blocks, committed and on-demand cost, and forecast (CSV) |
| `GET /usage/attribution?month=&by=team,tag:cost-center&product=` | viewer | Cost and quantity per combination of up to four dimensions (CSV) |
| `GET /usage/hourly?from=&to=&product=&by=` | viewer | Hourly usage (epoch milliseconds, up to 62 days and 20,000 rows) (CSV) |
| `POST /usage/refresh` | admin | Flush the hooks, collect, roll up and evaluate budgets now |
| `GET /usage/prices` | viewer | The price list |
| `PUT /usage/prices/:product` | admin | `{unitPrice, onDemandPrice?, committed?}` |
| `DELETE /usage/prices/:product` | admin | Removes the price |
| `GET /usage/budgets` | viewer | Budgets with their status |
| `POST /usage/budgets` | responder | Create a budget. `name` is required. The other fields are `product` (`*`), `measure` (`cost` or `quantity`), `dimension` and `dimensionValue`, `softLimit`, `hardLimit`, `forecastWarning`, `anomalyDetection`, `anomalyFactor`, `channelIds`, `pageServiceId` and `enabled` |
| `PATCH /usage/budgets/:id`, `DELETE /usage/budgets/:id` | responder | Edit or delete a budget |
| `POST /usage/budgets/:id/evaluate` | responder | Evaluate one budget now |
| `GET /usage/events?kind=&budgetId=&days=&limit=` | viewer | Usage events |
| `GET /usage/settings`, `PUT /usage/settings` | viewer, admin | Settings |
| `GET /usage/metrics/cardinality?window=&search=&custom=&sort=series\|new\|name&limit=` | viewer | The cardinality explorer |
| `GET /usage/metrics/detail?metric=` | viewer | One metric in detail |
| `GET /usage/metrics/recommendations?metric=&limit=&minSeries=` | viewer | Tag recommendations with savings |
| `GET /usage/metrics/unused?days=30\|90&custom=&limit=` | viewer | Unused metrics |
| `GET /usage/metrics/tag-configs` | viewer | Tag configurations |
| `POST /usage/metrics/tag-configs/preview` | viewer | `{metric, mode, tags, percentiles}` → series before and after, dropped tags, affected dashboards, monitors and queries |
| `PUT /usage/metrics/tag-configs` | admin | Save a configuration (the response includes its preview) |
| `DELETE /usage/metrics/tag-configs?metric=` | admin | Remove a configuration |
| `POST /usage/metrics/tag-configs/stop-indexing` | admin | `{metrics: [...]}`: stop indexing the tags of up to 500 metrics |
| `GET /usage/metrics/caps` | viewer | Series caps with live series and the hits of the last 24 hours |
| `POST /usage/metrics/caps` | admin | `{scope: "metric"\|"key", target, maxSeries, policy?: "drop"\|"aggregate", enabled?}` |
| `PATCH /usage/metrics/caps/:id`, `DELETE /usage/metrics/caps/:id` | admin | Edit or delete a cap |

For example, a FinOps job can pull last month's cost by cost center:

```bash
curl -H "Authorization: Bearer $OPSVORN_API_KEY" \
  "https://opsvorn.example.com/api/v1/usage/attribution?month=2026-11&by=tag:cost-center&format=csv"
```

## Reporting usage from another module

A module whose product isn't one of the built-in collectors reports its usage with
`registerUsageSource` from `telemetry/metering/sources.ts`, usually when its runtime starts:

```ts
import { registerUsageSource } from '../telemetry/metering/sources';

const unregister = registerUsageSource({
  product: 'loadtest_vu_minutes', // ^[a-z][a-z0-9_]{1,63}$
  unit: 'VU-minutes',
  // Usage of [hourStart, hourEnd): a number, or rows with optional attribution.
  collect: async (ctx, hourStart, hourEnd) => {
    const rows = await countVuMinutes(ctx, hourStart, hourEnd);
    return rows.map((r) => ({ quantity: r.vuMinutes, service: r.service, env: r.env, team: r.team, tags: r.tags }));
  },
  // Only needed for products missing from the catalog:
  label: 'Load test VU-minutes',
  group: 'testing',
  aggregation: 'sum',
  blockSize: 1000,
  blockLabel: '1k VU-minutes',
});
```

- `collect` is called every five minutes for the current and the previous hour. Its answer replaces
  what was stored for that hour, so it must count, not increment.
- Rows may carry `service`, `env`, `team`, `ingestKey` and `tags`. Attribution tags are picked out of
  `tags`, and a missing team is resolved from the service.
- A source that throws is reported as a failed collector and retried on the next run. It never stops
  the other collectors.
- Products missing from the catalog are added as external products with the metadata given.
  `loadtest_vu_minutes`, `e2e_runs` and `rpa_runs` are already in the catalog.

A module that knows which team owns a service can register a resolver. Resolvers are consulted after
team tags, service definitions and catalog owners:

```ts
registerTeamResolver((ctx, service) => ownersFromMyRegistry.get(service) ?? null);
```

## UI

**Usage & metering** in the sidebar (`/usage`) has these pages:

- **Overview:** month to date, the forecast against the previous month, daily cost, product cards with
  a sparkline and their product family, cost by team, the biggest movers, budget status and recent
  events.
- **Attribution:** a pivot by up to four dimensions with cost and quantity, filtered by product, with a
  CSV download.
- **Metrics:** the cardinality explorer, recommendations, unused metrics, series caps and tag
  configurations, each on its own tab. Opening a metric shows its detail page: tag keys, series
  growth, the keys and services that send it, what uses it, and the **Indexed tags** editor with its
  live preview.
- **Budgets:** budgets with their progress, forecast and projected day, and the event history.
- **Prices:** the price list with commitments and on-demand rates.
- **Settings:** attribution tags, currency, cardinality spike thresholds and routing, and retention.

## Demo and local development

`pnpm --filter @opsvorn/server exec tsx scripts/dev-metering.ts` starts an in-memory server on
`PORT` (default 4046), with the metering demo loaded. It's also part of the full demo (`pnpm demo`).
The seed takes about 3 seconds and adds:

- 30 days of hourly usage across every product, for the teams payments, checkout, search and platform,
  each with its own cost center;
- a log indexing budget whose forecast goes over its limit, a team budget past its soft limit, and a
  healthy whole-bill budget;
- `http.request.duration`, whose `user_id` tag grows it from 2,000 to 48,000 series over six days,
  with daily cardinality spikes. The top recommendation is to drop `user_id`, which saves about 46,000
  series;
- 120 custom metrics nobody queries;
- an `edge-collector` ingest key over its 1,000-series cap, with its excess folded into overflow
  series and cap-hit events;
- a live feed that keeps adding usage every 20 minutes.

## Limits

- Series caps and their counts are per instance. With several instances, each one admits up to the
  cap, and the live series shown are those of the instance that answered.
- Ingest key attribution of metric points depends on intake paths calling `withIngestKey`. Points
  written outside one count against no key.
- Prices are today's price list, also for past months. Peak quantities of months whose hourly rows
  have expired come from the rollup's peak hour, an upper bound of the p99.
- Hosts and custom series are high-water counts per hour from first- and last-seen times, not exact
  per-hour activity.
- The currency is a label. There's no exchange rate conversion.
- Budgets don't block ingestion. Use series caps to stop a flood of new series.
- Billing exports to object storage, chargeback reports by email and a usage dashboard pack aren't
  built yet.
