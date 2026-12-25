# SLOs

A service level objective says how reliable something must be, for example "99.9% of checkout requests
succeed over 28 days". The 0.1% that may fail is the **error budget**. Opsvorn measures the **SLI**
(service level indicator) from monitors, metrics, traces, logs or RUM. It keeps the SLI as
precomputed points, so long windows and burn rates stay cheap. It **pages** when the budget burns too
fast, and runs **error-budget policies** when the budget runs low, which can freeze releases. It also
sends periodic **reports**.

| Piece | Where |
| --- | --- |
| Types, defaults and state rules shared with the web UI (`@shared/slo`) | `apps/server/src/shared/slo.ts` |
| Minute loop: points, status, alert and budget policies, expired freezes (`sloTick`), legacy `computeSlo` | `apps/server/src/engine/slo.ts` |
| SLI queries per source, grouping | `src/slo/sources.ts` |
| Point storage, backfill, rollup, pruning | `src/slo/points.ts` |
| Refresh of one SLO, previews | `src/slo/refresh.ts` |
| Window sums, burn rates, budget, state, history | `src/slo/status.ts` |
| Rolling and calendar windows | `src/slo/window.ts` |
| Corrections | `src/slo/corrections.ts` |
| Alert policies and error-budget policies | `src/slo/evaluate.ts` |
| Release freezes (`isReleaseFrozen`) | `src/slo/freeze.ts` |
| Reports | `src/slo/reports.ts` |
| OpenSLO and Sloth import, OpenSLO export | `src/slo/openslo.ts` |
| Timeline | `src/slo/events.ts` |
| Request validation | `src/slo/input.ts` |
| Report scheduling and timeline pruning (leader-only `slo-reports` loop, every 5 minutes) | `src/slo/runtime.ts` |
| HTTP API (`/api/v1/slos/*`) | `src/api/slos.ts` |
| Web UI (`/slos/*`) and the dashboard SLO widget | `apps/web/src/pages/slos/` |
| Tests | `apps/server/test/slo-engine.test.ts`, `test/slo-api.test.ts` |
| Demo and dev data | `apps/server/scripts/demo-slo.ts`, `scripts/dev-slo.ts` |

## SLIs

Every SLO has one SLI type. The SLI is a percentage of good events, or of good time slices.

| Type | Good / valid | Example |
| --- | --- | --- |
| `monitor` | Successful checks / all checks of one or more monitors | Storefront checks from every location |
| `monitor_slice` | Minutes (1 or 5) in which the monitors were up / all minutes. `mode: any` counts a slice as bad when any monitor was down, `all` only when every monitor was down. | Uptime of the checkout journey |
| `ratio` | Good events / valid events. `mode: good` counts good events in the numerator; `mode: bad` counts bad ones, and good = valid − bad. | Checkout spans without `status:error` |
| `time_slice` | Slices (1 or 5 minutes) in which a query met a condition / all slices | Minutes in which checkout p95 latency < 300 ms |

Ratio and time-slice queries pick a **source**:

- `metrics`: a metric expression, such as `sum:http.requests{service:checkout,status:5xx}.as_count()`.
- `spans`: a trace search such as `service:checkout env:prod status:error`. Set `entryOnly` to count one span per request.
- `logs`: a log search.
- `rum`: a search over RUM page views, such as `app:storefront @lcp:>2500`.

Time slices also take a `measure`, such as `{ "agg": "p95", "field": "@duration" }`, an operator (`<`,
`<=`, `>` or `>=`) and a threshold. A slice without data is left out by default (`noData: skip`); set
`noData` to `good` or `bad` to count it.

**Grouping.** `groupBy` takes up to 3 keys and `groupLimit` up to 100 groups (default 20). Ratio and
time-slice SLIs group by tags or attributes, such as `resource` or `region`. Monitor SLIs group by
`monitor` or `location`. Each group gets its own SLI, budget and burn rates. Alert policies with
`perGroup` page once per group.

## Windows

- **Rolling** windows are 1 to 90 days. The presets are 7, 28, 30 and 90.
- **Calendar** windows are the current week, month or quarter in the SLO's `timezone`. The budget
  resets when the period starts. The window label is the period itself, for example "December 2026".

The **target** is the objective, for example 99.9. An optional `warningTarget` sits between the target
and 100. The state is one of these:

- **Breached**: the SLI is below the target, or no budget is left.
- **Warning**: the SLI is below the warning target.
- **OK**: otherwise.
- **No data**: there were no valid events in the window.

Slice SLIs are judged against every slice of the whole window, so bad slices early in a calendar
period don't breach it yet.

**Budget.** For event SLIs, the remaining budget is `1 − bad / valid / (1 − target)`. For slice SLIs,
it is measured against the number of slices the whole window may lose. For example, a 28-day window
at 99% may lose 403 one-minute slices, so one bad minute spends 1/403 of the budget. The status also
reports these values:

- burn rates over 5m, 30m, 1h, 2h, 6h, 1d and 3d, plus any policy windows, where 1x spends exactly the budget over the window;
- a projected exhaustion time;
- the time removed by corrections.

## Points, backfill and refresh

SLIs are stored in `slo_sli_points` as good/total counts per group:

- **Resolution:** one point per minute for the last 48 hours, and one per hour before that. Minutes are rolled up into hours as they age.
- **Retention:** history is kept for twice the window, between 35 and 400 days.

Status queries add up points and never query the raw telemetry, so a 90-day window costs the same as
a 1-hour one.

The engine's minute `slo` loop does the following for every enabled SLO:

1. Recomputes the last few minutes, and catches up on gaps of up to 6 hours after a restart.
2. Backfills history in steps within a time budget. The backfill cursor survives restarts.
3. Stores the status in `slo_status` and writes state changes to the timeline.
4. Runs the alert and budget policies.

A change to the SLI, its monitors or its grouping resets the points and recomputes the history. A
window change keeps the points and extends the backfill if it needs more history. Other changes,
such as the target, only need the status recomputed.
`POST /slos/:id/refresh` runs a refresh now; with `{ "rebuild": true }` it recomputes the whole
history. `POST /slos/preview` computes an unsaved definition over 30, 7 and 3 days, which the editor
uses to show the SLI before you save.

## Corrections

A correction leaves time out of the SLO, such as planned maintenance, a load test or a known
upstream outage. Points stay raw, and corrections are applied when the status is computed. Adding,
editing or removing a correction therefore only needs a recompute. A point is left out when its
midpoint falls inside a corrected interval, and slice budgets shrink by the corrected time.

| `kind` | Interval |
| --- | --- |
| `once` | `startsAt` to `endsAt` (open-ended: until now) |
| `recurring` | Every match of a 5-field `cron` in `timezone`, lasting `durationMinutes`, optionally only between `startsAt` and `endsAt` (for example `0 2 * * 0`, 120 minutes: Sundays 02:00–04:00) |
| `maintenance` | Every occurrence of a maintenance window (`maintenanceWindowId`) |

Each correction also has a `category`: `scheduled_maintenance`, `outside_business_hours`, `deployment`
or `other`.

## Alert policies

`alertPolicies` hold multi-window, multi-burn-rate rules, as described in the Google SRE workbook.

- **Burn policies** fire while both the long and the short window burn at least `burnRate` times the
  sustainable rate, and they recover as soon as either window drops below it. The short window makes
  alerts resolve quickly once the problem stops.
- **Budget policies** (`kind: budget`) fire while less than `budgetBelow` of the budget is left.

| Default policy | Long / short window | Burn rate | Action |
| --- | --- | --- | --- |
| Fast burn: 2% of budget in 1 hour | 1h / 5m | 14.4x | page |
| Medium burn: 5% of budget in 6 hours | 6h / 30m | 6x | page |
| Slow burn: 10% of budget in 1 day | 1d / 2h | 3x | ticket |
| Steady burn: 10% of budget in 3 days | 3d / 6h | 1x | ticket |
| Less than 25% of the budget left (off by default) | – | – | notify |

There are three actions:

- **`page`** opens a high-urgency alert on the SLO's service, which escalates through its escalation policy.
- **`ticket`** opens a low-urgency (warning) alert.
- **`notify`** only posts to `channelIds`.

Alerts deduplicate on `slo:<sloId>:<policyId>[:<group>]`, and they resolve by themselves when the
policy recovers. Paging and tickets need `burnAlert: true` and a service. An SLO with `burnAlert` and
no policies of its own keeps the pre-v2 behaviour: a 14.4x page over 1 hour and 5 minutes that
resolves once the last 5 minutes burn under 1x.

## Error-budget policies and release freezes

`budgetPolicies` act when the budget runs low (`when: at_risk`, below `threshold`, default 25%) or
runs out (`when: exhausted`). When a policy triggers, it can:

- notify channels;
- declare an incident with a chosen severity;
- **freeze releases** of the SLO's service;
- POST a JSON payload to a webhook (also when the policy clears).

A policy triggers once per episode. When the budget recovers, its freeze is lifted and its webhook
is called again.

A freeze covers several names:

- the on-call service;
- the telemetry services routed to it;
- the SLO's `service:` tags.

You can also start a freeze by hand (`POST /slos/freezes`), with an optional duration. Lifting a
policy's freeze by hand (`POST /slos/freezes/:id/lift`) holds until the policy triggers again. Deploy
tooling asks before it ships:

```sh
# exits non-zero while releases of "checkout" are frozen
curl -fsS -H "Authorization: Bearer $OPSVORN_API_KEY" \
  "https://opsvorn.example.com/api/v1/slos/freeze?service=checkout" \
  | jq -e '.frozen == false' > /dev/null
```

The response lists every active freeze with its reason, SLO and end time. Other features call
`isReleaseFrozen(db, service)`. Freezes and lifts also appear as change events next to deploys.

## Timeline

Every SLO keeps a timeline (`GET /slos/:id/events`, kept for 400 days). It records these events:

- state changes;
- policies firing and recovering, with the burn rates and a link to the alert;
- budget policies;
- corrections;
- freezes;
- definition changes, including who made them.

## Reports

A report covers the SLOs in its `scope`: all of them, or the ones matching a service, team, tags or a
list of ids. It runs `weekly`, `monthly` or `quarterly` in its `timezone`, once each period ends. For
every SLO it shows:

- the SLI for the period and whether the objective was met;
- the budget consumed;
- the worst days;
- the incidents and SLO alerts.

A summary is posted to the report's channels, and the full run is kept. `POST /slos/reports/:id/run`
runs a report now; it defaults to the last full period.

## SLOs as code

`POST /slos/import` takes YAML or JSON (`{ "text": "…", "dryRun": true }` validates without saving).
Imports update SLOs with the same name and create the others. It accepts the following:

- **OpenSLO v1:** `SLO` documents, with inline or referenced `SLI`, `AlertPolicy`, `AlertCondition` and `DataSource` documents;
- **Sloth:** `prometheus/v1` specs and the `PrometheusServiceLevel` CRD.

PromQL is translated to Opsvorn metric queries on a best-effort basis. Every result carries warnings
for anything that could not be carried over, such as unsupported functions.
`GET /slos/export` (all SLOs, or `?ids=a,b`) and `GET /slos/:id/export` return OpenSLO v1 YAML.
Error-budget policies have no OpenSLO equivalent and are not exported.

```yaml
apiVersion: openslo/v1
kind: SLO
metadata: { name: checkout-availability, displayName: Checkout availability }
spec:
  service: checkout
  budgetingMethod: Occurrences
  objectives: [{ target: 0.999 }]
  timeWindow: [{ duration: 28d, isRolling: true }]
  indicator:
    metadata: { name: checkout-errors }
    spec:
      ratioMetric:
        bad: { metricSource: { type: Opsvorn, spec: { source: spans, query: "service:checkout env:prod status:error", entryOnly: true } } }
        total: { metricSource: { type: Opsvorn, spec: { source: spans, query: "service:checkout env:prod", entryOnly: true } } }
```

Opsvorn keeps `type: Opsvorn` for OpenSLO compatibility, with `spec.source` set to `metrics`, `spans`, `logs`, `rum` or
`monitors` (with `monitorIds`). Prometheus-compatible sources (`Prometheus`, `Thanos`, `Cortex`, `Mimir`,
`VictoriaMetrics`) are translated from PromQL.

## API

All routes are under `/api/v1`. Reading needs the viewer role; changing needs the responder role.

| Route | What |
| --- | --- |
| `GET /slos`, `POST /slos`, `GET/PUT/DELETE /slos/:id` | List with status, create, detail (status, series, policies, corrections, freezes, alerts, incidents), partial update, delete |
| `POST /slos/preview` | SLI of an unsaved definition |
| `GET /slos/:id/history?range=window\|6h\|24h\|7d\|30d\|90d&bucket=hour\|day&group=` | SLI, window SLI and budget over time |
| `GET /slos/:id/events` | Timeline |
| `POST /slos/:id/refresh` | Refresh now (`{ "rebuild": true }`: recompute the history) |
| `GET/POST /slos/:id/corrections`, `PUT/DELETE /slos/:id/corrections/:cid` | Corrections |
| `GET /slos/freeze?service=`, `GET/POST /slos/freezes`, `POST /slos/freezes/:id/lift` | Release freezes |
| `GET/POST /slos/reports`, `POST /slos/reports/preview`, `GET/PUT/DELETE /slos/reports/:id`, `POST /slos/reports/:id/run`, `GET /slos/reports/:id/runs/:runId` | Reports |
| `POST /slos/import`, `GET /slos/export`, `GET /slos/:id/export` | OpenSLO and Sloth |
| `GET /slos/:id/widget` | Compact status and daily series for dashboard widgets |

Pre-v2 payloads still work. `{ "name", "monitorIds", "target", "windowDays", "serviceId", "burnAlert" }`
creates a monitor SLO with a rolling window. `PUT` merges partial bodies into the stored definition.
`computeSlo` still returns the earlier status fields (`burnRate1h`, `burnRate6h`, `windowLabel`…) for
other features.

## Trying it

- **`pnpm demo`** seeds five SLOs that follow the demo story:
  - Checkout availability: a request ratio over checkout spans, paging on a fast burn, with a correction for a planned database failover;
  - Checkout latency: a p95 time slice with a ticket open;
  - Search success: a calendar month, out of budget, with releases frozen and an incident declared;
  - Storefront and Payments: monitor SLOs.

  The demo also adds a monthly report. Their history, timelines and past alerts are written as
  precomputed points (`scripts/demo-slo.ts`).
- **`PORT=4044 pnpm --filter @opsvorn/server exec tsx scripts/dev-slo.ts`** runs the same SLOs (except
  Payments) in memory, with synthetic checkout and search spans (grouped by `resource`) and a local
  HTTP target for the monitor SLO. Sign in as `dev@example.com` / `opsvorn-dev-pass`.
