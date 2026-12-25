# Insights: anomaly detection, root cause analysis, faulty deployments and ownership

Opsvorn watches APM, error tracking and logs without any setup and reports what is unusual: error-rate,
latency and traffic anomalies, new or spiking error issues, error log spikes, new error log patterns
and faulty deployments. Related anomalies are grouped into **stories** along the service graph with
the most likely root cause first. Each insight explains itself: what differs about the failing
requests (version, host, endpoint, error type, attributes…), which downstream calls fail, and which
changes (deployments, config, flags…) happened just before. Rules page the team that owns the service
through the on-call engine, using **service definitions** that link telemetry services to on-call
services.

It is the equivalent of Datadog Watchdog (+ Watchdog RCA), Faulty Deployment Detection, the Events
API and the Service Catalog's ownership, built into the on-call product so an insight can page the
right person directly.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/insights/detectors.ts` | Detectors and their thresholds |
| `apps/server/src/telemetry/insights/baseline.ts` | Robust statistics (median, MAD, z-tests, overdispersion) |
| `apps/server/src/telemetry/insights/engine.ts` | Detection runs, insight lifecycle, stories, RCA scheduling, paging, retention |
| `apps/server/src/telemetry/insights/rootcause.ts` | Dimension analysis, downstream failures, story building, change correlation |
| `apps/server/src/telemetry/insights/deployments.ts` | Versions, verdicts, rollout and two-version comparison |
| `apps/server/src/telemetry/insights/analyze.ts` | Ad-hoc span comparison (trace explorer **Analyze**) |
| `apps/server/src/telemetry/insights/paging.ts` | Rules, mutes and insight alerts |
| `apps/server/src/telemetry/insights/ownership.ts` | Service definitions, Datadog import, who is on call |
| `apps/server/src/telemetry/insights/events.ts` | Change events (see [events](events.md)) |
| `apps/server/src/api/insights.ts` | `/api/v1/insights`, `/service-definitions`, `/service-ownership` |
| `apps/server/src/shared/insights.ts` | API types shared with the web app (`@shared/insights`) |
| `apps/web/src/pages/insights/` | `/insights` pages and the cards, strips and drawers used elsewhere |
| `apps/server/test/insights-*.test.ts` | Tests (`insights-fixtures.ts` writes synthetic traffic) |

```mermaid
flowchart LR
  ST[(apm_stats<br>trace metrics)] --> D[detectors]
  EI[(error_issues<br>error_stats)] --> D
  LG[(logs)] --> D
  V[(apm_versions)] --> D
  D --> I[(insights)]
  I --> S[stories<br>service graph]
  DEP[(apm_deps)] --> S
  S --> RCA[root cause<br>spans · logs · changes]
  SP[(spans)] --> RCA
  CE[(change_events)] --> RCA
  S --> P[rules → alert]
  SD[(service_definitions)] --> P
  P --> OC[on-call engine<br>escalation, notifications]
```

## Detection

The leader-only `insights-detect` loop runs every minute (first run 20 s after boot). Every run is
pure SQL over the telemetry tables with explicit time ranges, so detection can be replayed over
historical data (`runDetection(ctx, { now })`, used by the tests and the dev script).

- **Window and baseline.** The window **W** is the last 10 minutes, ending at the last complete
  2-minute bucket (15 s grace for late data). The baseline **B** is the twelve 10-minute blocks (2 h)
  before it. Expected values are the **median** of the baseline blocks, so a past incident in the
  baseline does not raise the bar, and the spread is their **MAD**.
- **Significance.** Error rates use a binomial z-score discounted by how much more than a binomial
  the baseline blocks vary (overdispersion), and never expect less than the baseline's pooled rate
  without its two worst blocks (sampled or bursty errors would otherwise read as 0% expected). Counts
  use Poisson z-scores. Every anomaly must also clear an absolute floor (requests, errors, ms, rps).
- **Seasonality.** Throughput, error-rate and latency anomalies are dropped when the same 10 minutes
  yesterday **and** last week looked comparable (daily or weekly patterns such as nightly batches).
- **Scope.** The 30 busiest service/env groups per run, each with its 5 busiest endpoints. When the
  service-level metric is anomalous, its endpoints are listed in the insight (**Top endpoints**)
  instead of opening one insight each.
- **Frozen expectation.** While an insight is open, its expected value is frozen at the opening value
  and a relaxed **hold** threshold keeps it open, so it neither flaps nor absorbs the anomaly into the
  baseline.
- **Start.** An insight's start is the change point of its 2-minute series: walking back from the
  window end (at most an hour, until two normal points in a row), the point where the cumulative excess
  over a threshold between expected and observed peaks, so noisy blips just before a sustained
  increase don't pull it earlier. Stories rely on starts lining up.

### Detectors

| Kind | Opens when (10-minute window vs baseline) | Severity |
| --- | --- | --- |
| `error_rate` (service or endpoint) | ≥ 100 requests, ≥ 10 errors, +2 pp, ≥ 2× expected, z ≥ 4, above expected + 3 MAD | +25 pp critical; +10 pp (or +5 pp and 10×) high; +3 pp warning; else info |
| `latency` (service p95, or p99; endpoint p95) | p95 ≥ 1.5× and +50 ms with ≥ 100 requests; p99 ≥ 2× and +100 ms with ≥ 500 requests; above expected + 3 MAD | ≥ 4× high, ≥ 2× warning, else info |
| `throughput` (service) | Drop to ≤ 40% of expected, or surge ≥ 2.5× and +2 rps; expected ≥ 1 rps | Drop ≤ 10% high, else warning; surge ≥ 5× warning, else info |
| `error_issue` | **New** issue with ≥ 20 events in W (first seen < 30 min ago); **regression** ≥ 5 events after a resolved issue came back; **spike** ≥ 20 events, ≥ 5× the baseline and Poisson z ≥ 4 | ≥ 100 events (spike: 20× and ≥ 100) high, else warning |
| `log_errors` (service) | ≥ 50 error/critical logs, ≥ 3× the 1-hour baseline (six blocks), z ≥ 5 | ≥ 10× and ≥ 500 high; ≥ 5× warning; else info |
| `log_pattern` | An error log pattern (fingerprint) with ≥ 20 logs in W that did not occur in the previous 24 h | ≥ 200 logs or critical status high, else warning |
| `deployment` | A version first seen in the last 6 h does worse than the version it replaced (see [faulty deployments](#faulty-deployments)) | +5 pp errors or p95 ≥ 2× high, else warning |

Each finding has a stable key (`error_rate:checkout:prod`, `error_issue:new:<fingerprint>`,
`deployment:checkout:prod:2.16.0`…). The `insights` table holds at most one **active** row per key.

### Lifecycle

| Field | Meaning |
| --- | --- |
| `active` | The detector still sees the anomaly (or has not yet seen it end) |
| `status` | What people see: `open`, `resolved` or `dismissed` |
| `startedAt` | Estimated start, from the evidence series (not when it was detected) |
| `observed`, `expected`, `peak`, `unit` | Current value, frozen expectation, worst value (`percent`, `ms`, `rps`, `count`) |
| `evidence` | 2-minute series with the expected band (and the seasonal values) for the charts |
| `causes` | Root cause analysis (below) |
| `activity` | Opened, escalated, paged, muted, resolved, feedback… (last 60 entries) |

- A run that still sees the anomaly updates the values; a worse severity is an **escalation**. A
  deployment insight keeps the unit it shows (error rate or p95 latency) while that regression lasts
  at the relaxed hold thresholds; latency gives way to errors only once they clearly regress at the
  service level. When the unit does change, `unit`, `expected` and `peak` start over in the new unit
  and the root cause analysis runs again right away.
- An insight **resolves** once its metric has been normal for `resolveAfterMinutes` (default 10), or
  after an hour without being evaluated at all (the service stopped reporting); its alert resolves too.
- An anomaly that **flaps back** with a start less than `resolveAfterMinutes` after the last
  anomalous point of its previous episode reopens that insight (activity "Anomalous again"; a
  dismissed one stays dismissed) instead of opening a duplicate.
- People can resolve, dismiss or reopen an insight (responder+), rate it useful or not, mute its
  service, or page about it. A resolved or dismissed insight keeps that status while the detector
  still sees the anomaly (it does not open again), and can be reopened until the anomaly ends.

## Stories

Insights that are part of the same problem form a story. Each insight's parent is the most direct
likely cause among the active (and recently resolved, 30 min) insights in the same env:

- in the **same service**: an earlier detector kind in the order deployment → error issue → error
  rate → log errors / log pattern → latency → throughput (or the service-level insight for an
  endpoint insight), started up to 30 minutes before (60 for a deployment) or 30 minutes after;
- in a **service it calls**, directly or transitively (up to 4 hops along the APM dependency graph of
  the last hour, synchronous calls only), started up to 30 minutes before or 10 minutes after (the
  starts of low-volume series are only accurate to a few 2-minute points).

The closest candidate wins, then the earliest kind, then the earliest start. The root of the chain
leads the story; the feed shows one card per story with the other insights listed under it. An
anomaly that resolved and came back later in the same story is listed once, with a ×2 marker whose
tooltip lists its episodes.

## Root cause analysis

New insights are analyzed in the run that opens them, then every 10 minutes while they last; up to
10 analyses per run (story roots and the most severe first). The result is stored in `causes`:

- **What is different.** The anomalous records are compared with a baseline: failed requests vs the
  errors before the anomaly (or all requests in the window when there were none), slow requests (above
  the expected p95) vs requests before, error logs vs error logs before, a log pattern vs all logs.
  Fields: version, host, endpoint, HTTP status, error type and status for spans, plus every discovered
  span attribute present on ≥ 30% of records with ≤ 25 distinct values (IDs, statements, URLs and
  secrets are skipped, and so are fields the search already fixes); host, source, status and pattern
  for logs. A value is reported when it is ≥ 20%
  of either side and its share differs by ≥ 10 points. Up to 3,000 of the newest records per side are
  analyzed. A discovered attribute that splits the records exactly like a dimension listed before it
  (`http.route` and `url.path` next to Endpoint) is folded into it and shown as "same as …"; built-in
  dimensions are never folded, so a canary host still shows next to its version.
- **Failing downstream calls** of the failed requests (error-rate insights), by peer service, with
  the call path. A failed client call is named after the instrumented service that served it (its
  child span), falling back to the client's `peer.service`, so a gRPC peer name such as
  `payments.v1.PaymentService` is not listed next to `payments`.
- **Headline**: when ≥ 50% of the failed requests made a failing call to one service, "Calls to
  payments failed in 92% of failed requests (via checkout → payments)"; otherwise the strongest
  difference of ≥ 20 points, "94% of failed requests have Error type PaymentTimeout (vs 2% of errors
  before)". It is the one-line cause shown on cards, strips and alerts; a story member's one-liner
  names the story's root cause instead ("Likely caused by faulty deployment: checkout 2.15.0").
- **Story chain** from the root cause to this insight.
- **Changes around the start**: change events from 30 minutes before the start (5 minutes for a
  deployment insight) to 2 minutes after, in the insight's env (or without an env), for the story's
  services plus global events. The 5 most relevant are kept: same-service deployments, other
  same-service changes, changes in other story services, then global changes, closest first; each
  gets a reason ("same service, 4 min before").

Throughput insights compare requests per minute by endpoint and by version from trace metrics
instead of sampling spans ("Endpoint GET /search: 2 req/min now vs 40 before").

## Faulty deployments

APM records the first and last time each `service`/`env`/`version` was seen (`apm_versions`). The
`deployment` detector compares every version first seen in the last 6 hours with the one it replaced:
the new version over (at most) its last two hours vs the previous version from an hour before the
rollout, at service level and per endpoint. It opens when both sides have ≥ 100 requests and the error
rate rose by ≥ 2 pp, ≥ 1.5× and z ≥ 4 (two-proportion test), or p95 rose ≥ 1.5× and +50 ms; and only
while both versions still serve traffic (a canary) or within an hour of the rollout. The insight lists
the reasons ("Error rate 6.1% vs 0.4%", "POST /charge: p95 840 ms vs 210 ms"), the new error issues
since the rollout, and links to the version comparison. Its root cause compares the new version's
failed (or slow) requests over its first two hours with the previous version's, so an unrelated
incident later on doesn't take over the explanation; its sample traces (errors, or the slowest requests
for a latency regression) come from the same two hours.

The **Deployments** tab of an APM service page (`/apm/services/:service?tab=deployments`):

- one row per version with requests, error rate and p95 over the selected range (with the previous
  version's values before it), its share of traffic, when it was first and last seen, the deployment
  event (who deployed it), new error issues, the faulty-deployment insight if any, and a **verdict**
  against the previous version over its first two hours, labelled "· first 2 h" since a later
  incident can move the range numbers: `regressed` (+1 pp, ≥ 1.5×, z ≥ 3 and ≥ 5 errors; or p95 ≥ 1.3×
  and +30 ms, at service level or any endpoint), `healthy`, or `insufficient data` (< 100 requests on
  either side). The oldest known version shows "No earlier version";
- a **rollout** chart: share of requests per version over time;
- **Compare** any two versions (`&a=<version>&b=<version>`, shareable): over the time they served
  traffic together when that is ≥ 10 minutes with ≥ 100 requests each (canary), otherwise the end of
  A's life vs the start of B's (two hours each); the windows compared are printed under the stats.
  Shows the verdict and deltas, per-endpoint changes, both latency distributions, and the error
  issues that appeared (or disappeared) with B.

## Analyze (trace explorer)

**Analyze** in the trace explorer (`/apm/traces?…&analyze=1`) runs the same dimension analysis on any
search: "what is different about these spans?". Without an explicit baseline, the problem conditions
(`status`, `duration`, `http.status_code`, `error.fingerprint`) are removed from the query and the
rest over the same range is the baseline (e.g. `service:checkout status:error` vs the checkout spans
without errors); a query without them is compared with the preceding window. Ranges up to 7 days.
Each value links to a search that adds it to the query.

## Paging

### Rules

| Field | Meaning |
| --- | --- |
| `service` | Service glob (`*`, `checkout`, `payments-*`) |
| `env` | One env, or every env |
| `kinds` | Insight kinds, or every kind |
| `minSeverity` | `critical`, `high`, `warning` or `info` |
| `target` | `owner`: the on-call service linked in the service definition (falling back to the rule's on-call service); `service`: always the rule's on-call service |

After each run, every open story whose members match an enabled rule pages **once**: the most severe
matching member decides the rule and the severity. The alert is created on the on-call service with
`source: insights` and `dedupKey: insight:<root key>`, so the usual escalation policies, schedules,
notifications and alert pages apply. It links back to the insight, explains the cause and resolves
automatically when the root insight resolves. When a rule matches but nobody owns the service, the
insight's activity says so (once) instead.

No rule exists by default: insights are listed but nobody is paged until an admin enables one. The
Rules page offers **Enable the default rule** ("Page the owning team on critical insights": every
service, owner, critical).

People can also page from an insight (**Page**, choosing the on-call service) or the owner of any
service (**Page owner** on the APM service page).

### Mutes

A mute hides a service's insights (optionally one env and some kinds) until a time or until it is
removed: they are still recorded (the feed's **Show muted** toggle lists them) but never page. Mute
from an insight (1 hour, 4 hours, 1 day, 1 week or until unmuted) or from the Rules page.

## Service ownership

A **service definition** describes a telemetry service (the `service` seen in traces, logs and
metrics): display name, description, team, tier (`critical`/`high`/`medium`/`low`), lifecycle,
runbook, repository, docs, chat channel, links, contacts, tags, and the **on-call service** to page.

- **Who is on call now**: the first step of the on-call service's escalation policy, resolved through
  its schedules exactly like paging does, plus its open alerts.
- **Where it shows**: an ownership strip with **Page owner** on APM service pages (edit the
  definition from there), an **Owner** column in the APM service catalog, and a "Telemetry services"
  card on the on-call service page listing the telemetry services it owns.
- **Import** Datadog service definitions (schema v2, v2.1 and v2.2) as JSON or multi-document YAML:
  `dd-service`, `display-name`, `description`, `team`/`dd-team`, `tier` (also `0`–`3`, `tier0`…),
  `lifecycle`, `contacts`, `links`, `repos`, `docs`, `tags`. Link the on-call service with
  `extensions: { opsvorn/oncall-service: <name or id> }`. Unused fields (integrations, languages, other
  extensions…) are reported, not rejected.

```bash
curl -X POST https://opsvorn.example.com/api/v1/service-definitions/import \
  -H "Authorization: Bearer $OPSVORN_TOKEN" -H "Content-Type: application/json" \
  -d '{"yaml": "schema-version: v2.2\ndd-service: checkout\nteam: payments\ntier: critical\nextensions:\n  opsvorn/oncall-service: Payments\n"}'
```

## Settings and retention

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `retentionDays` | 30 | 1–365 | Resolved and dismissed insights are deleted after this many days |
| `eventsRetentionDays` | 90 | 1–730 | Change events are deleted after this many days |
| `resolveAfterMinutes` | 10 | 2–240 | An insight resolves after its metric has been normal this long |
| `autoDeployEvents` | true | | Record a deployment event when APM sees a new version |

Change them in **Insights › Rules › Settings** (retention also on **Data sources › Retention**). The
hourly `insights-retention` loop applies them.

## HTTP API

All under `/api/v1`. Reads need the viewer role; changes, including service definitions and their
import (the same role as the catalog, which edits the same definitions), the responder role;
settings, rules and running detection the admin role.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/insights?from&to&status&severity&kind&service&env&q&muted&limit` | Feed: stories with counts. `status`, `severity` and `kind` take comma-separated lists (empty: all). Default range: the last day (max 90 days) |
| `GET` | `/insights/summary` | Open counts by severity, the open stories and the last run (sidebar badge, Overview card) |
| `POST` | `/insights/run` | Run detection now (admin) |
| `POST` | `/insights/analyze` | `{ selection: { query, from, to, entryOnly? }, baseline?: { query?, from?, to? } }` → dimensions |
| `GET`/`PUT` | `/insights/settings` | Settings (PUT admin) |
| `GET`/`POST` | `/insights/rules` | Rules (POST admin) |
| `POST` | `/insights/rules/default` | Create or re-enable the default rule (admin) |
| `GET`/`PUT`/`DELETE` | `/insights/rules/:id` | One rule (admin to change) |
| `GET`/`POST` | `/insights/mutes[?all=true]` | Active mutes (or all); POST responder |
| `DELETE` | `/insights/mutes/:id` | Unmute (responder) |
| `GET` | `/insights/deployments?service&env&from&to` | Versions with verdicts and the rollout series |
| `GET` | `/insights/deployments/compare?service&env&a&b` | Two-version comparison |
| `GET` | `/insights/:id` | Insight with causes, the rest of its story, sample traces, logs and issues, activity and its alert |
| `GET` | `/insights/:id/series` | Live series around the insight for the detail chart |
| `POST` | `/insights/:id/resolve`, `/dismiss`, `/reopen` | Responder |
| `POST` | `/insights/:id/feedback` | `{ value: 'useful' \| 'not_useful' \| null }` |
| `POST` | `/insights/:id/page` | `{ oncallServiceId?, message? }` (defaults to the owning on-call service) |
| `GET`/`POST` | `/service-definitions` | List / create (responder) |
| `GET`/`PUT`/`DELETE` | `/service-definitions/:service` | One definition (responder to change) |
| `POST` | `/service-definitions/import` | Datadog v2 definitions as JSON, an array, `{ definitions }` or `{ yaml }` (responder) |
| `GET` | `/service-ownership[?oncallServiceId]` | Owner, tier and who is on call per telemetry service |
| `GET` | `/service-ownership/:service` | Definition plus who is on call now |
| `POST` | `/service-ownership/:service/page` | `{ summary?, details?, severity? }` → alert on the owning on-call service |

## UI

- **Insights** (`/insights`, sidebar badge with the open critical + high count): story cards with
  the probable cause, the other insights of the story and a sparkline with the expected band; filters for status, severity, kind, service, env
  and text (all in the URL); **Show muted**; **Run analysis** for admins.
- **Insight** (`/insights/:id`): evidence chart with the expected band, seasonal comparison and change
  markers; **Probable cause**, **Story**, **Changes around the start**, **Failing downstream calls**, **What
  is different** (span values link to the matching traces); details (top endpoints, issue, pattern,
  versions); activity; resolve, dismiss, mute (1 hour to until unmuted), page and feedback actions.
- **Rules & mutes** (`/insights/rules`): paging rules, mutes and settings tabs.
- **Overview**: an Insights card with the open stories.
- **APM service page**: an ownership strip, the service's open insights, change markers on the charts,
  and the **Deployments** tab. **Service catalog**: Owner column. **Trace explorer**: **Analyze**.
- **On-call service page**: the telemetry services it owns.
- **Events** (`/events`): see [events](events.md).

## Performance

One detection pass over 30 services × 3 endpoints with 2.5 hours of history (54,000 spans plus logs)
takes about 0.3 s on embedded PGlite (`insights-perf.test.ts` asserts < 5 s). Detection reads the
pre-aggregated trace metrics; only root cause analysis samples spans and logs, at most 10 insights per
run and 3,000 records per side.

## Limits and known gaps

- Only the 30 busiest service/env groups and their 5 busiest endpoints are evaluated per run.
- Custom metrics, infrastructure metrics and RUM are not analyzed yet (Watchdog covers them).
- Seasonality compares with the same window yesterday and last week only (no learned weekly model).
- A new service needs history first: latency needs four baseline blocks with ≥ 50 requests each
  (40 minutes), error rates ≥ 50 baseline requests.
- Feedback is recorded but does not tune the thresholds.
