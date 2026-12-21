# Cloud Cost Management

Opsvorn reads the billing exports of AWS, Azure, Google Cloud and anything else that writes FOCUS, then
answers the questions a FinOps team asks every week:

- What did we spend, where, and how does it compare with last period?
- Which team and which Opsvorn service owns each dollar?
- Will we stay within budget?
- What changed overnight, and who should look at it?
- What does one order or one conversation cost us?
- Where can we save?

Cost lives next to the rest of the telemetry. Budgets and anomalies notify channels and page on-call
services like any other alert. Allocation can split shared costs in proportion to live telemetry.
Unit economics divide cost by any metric, log or span query. Daily cost is also written as the
`cost.amortized` metric, so dashboards, notebooks and metric monitors can use it. Finally, the
observability cost page prices the telemetry Opsvorn receives with Opsvorn's own unit costs and with
Datadog's list prices, next to the actual bill of the machines that run Opsvorn.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/cost/` | Parsing, ingestion, sources, allocation, queries, budgets, anomalies, unit economics, recommendations, the observability bill and background jobs |
| `apps/server/src/api/cost.ts` | REST API under `/api/v1/cost` |
| `apps/server/src/shared/cost.ts` | Types shared with the web app (`@shared/cost`), labels, price books, day and money helpers |
| `apps/server/src/db/schema.ts` | The `cost_*` tables (cost section) |
| `apps/web/src/pages/cost/` | UI under `/cost` |
| `apps/server/test/cost-*.test.ts` | Tests: `cost-unit` for parsers, mappers, statistics and signing; `cost-api` for the HTTP API end to end |
| `apps/server/scripts/demo-cost.ts`, `scripts/dev-cost.ts` | Demo seed (part of `pnpm demo`) and dev server |

```mermaid
flowchart LR
  UP[Upload<br>POST /cost/imports/upload] --> ING
  URL[URL import] --> ING
  SRC[(cost_sources<br>S3 · GCS · Azure Blob · URL)] -->|cost.sources loop| ING
  SMP[Sample bills] --> ING
  ING[decode → CSV → detect format → map rows<br>aggregate per day] --> ST[(cost_items<br>staged import)]
  ST -->|commit: replace same scopes| CI[(cost_items)]
  R[(cost_alloc_rules)] --> AL[Allocation]
  TQ[Telemetry queries] -->|proportional splits| AL
  CI --> AL -->|team, Opsvorn service,<br>cost_alloc_splits| CI
  CI --> EX[Explorer · overview]
  CI --> BU[Budgets] -->|notices, page| N[Channels · alerts]
  CI --> AN[Anomalies] -->|notify, page| N
  CI --> UE[Unit economics]
  TQ --> UE
  CI --> RC[Savings]
  CI --> MT[cost.amortized metric]
  US[(telemetry_usage, logs,<br>spans, hosts)] --> VB[Observability cost]
  CI -->|Opsvorn infra filter| VB
```

The files in `telemetry/cost/`:

| File | Does |
| --- | --- |
| `decode.ts`, `csv.ts` | Streams an export (CSV or gzip, UTF-8 or UTF-16) into a streaming RFC 4180 parser that detects the delimiter. Size limits are enforced without buffering the file |
| `formats.ts` | Header normalization, format detection and the row mappers for FOCUS, AWS CUR, Azure and Google Cloud |
| `ingest.ts` | Imports: stage, ingest files, commit (replacing older rows of the same scopes), URL imports and the cleanup of abandoned uploads |
| `sources.ts`, `sigv4.ts` | Scheduled sources: listing and downloading from S3, GCS and Azure Blob with AWS Signature V4 and Azure Shared Key signing |
| `sample.ts` | 90 days of FOCUS bills for the Acme demo shop |
| `sqlbase.ts`, `data.ts` | Dimension expressions, filters, the allocation-aware `FROM`, data bounds, daily totals and telemetry series per day |
| `allocation.ts` | Allocation rules, splits, previews and the unallocated report |
| `explorer.ts`, `overview.ts` | Cost queries grouped by any dimension, CSV export, filter values, tag keys and the overview |
| `forecast.ts`, `budgets.ts` | Forecasts, robust statistics and budgets with notices and paging |
| `anomalies.ts` | Anomaly detection, contributors, notices, pages and the triage workflow |
| `unit.ts` | Unit economics |
| `recommendations.ts` | Savings recommendations |
| `vigil.ts` | The observability bill |
| `metrics.ts` | The `cost.amortized` metric |
| `settings.ts`, `runtime.ts` | Settings and the background loops |

## Data model

Days are UTC `date` values and billing periods are `YYYY-MM`. Money is a `float8` in the billing
currency.

| Table | Holds |
| --- | --- |
| `cost_items` | One row per day and distinct charge: provider, billing account, sub-account (AWS account, Azure subscription, GCP project), cloud service and category, region, resource, usage type, charge category (`Usage`, `Purchase`, `Tax`, `Credit`, `Adjustment`), pricing category (`Standard`, `Committed`, `Dynamic`, `Other`), tags, currency, billed, amortized (`effective_cost`) and list cost, usage quantity and unit. Allocation writes `team`, `service_id` and the rule that set each one |
| `cost_imports` | One upload, URL fetch or source run: status (`staged`, `ok`, `error`, `superseded`), format, files, bytes, rows read and skipped, the scopes covered (provider, billing account, period, first and last day), total, warnings |
| `cost_sources` | Scheduled sources: kind, format, config, credentials sealed with the instance secret (never returned), schedule, the last run and the ETag of every file already imported |
| `cost_alloc_rules`, `cost_alloc_splits` | Ordered rules (match and action) with the stats of the last run; the per-day fractions of split rules |
| `cost_budgets` | Filter, period, amount, metric, thresholds, channels, the page service and the notices already sent in the current period |
| `cost_anomalies` | One row per anomalous run of days and scope (provider, account, cloud service): actual, expected, spread, score, contributors, attribution, status, the paged alert |
| `cost_unit_metrics` | Name, telemetry query, unit, cost filter, metric and optional target |
| `cost_metric_days` | What was written to `cost.amortized` per day, so later syncs write only the difference |

Settings are stored under the `cost.settings` key of the `settings` table.

## Getting billing data in

### Formats

The format is detected from the header row. Header spellings are normalized first: `lineItem/UnblendedCost`,
`line_item_unblended_cost` and `LineItemUnblendedCost` are the same column.

| Format | Detected by | Notes |
| --- | --- | --- |
| FOCUS 1.x | `BilledCost` and `ChargePeriodStart` | AWS Data Exports (FOCUS), Azure FOCUS exports, Google Cloud FOCUS views, Oracle and any FinOps tool. `EffectiveCost`, `ListCost`, `ChargeCategory`, `PricingCategory` and `Tags` are used when present |
| AWS CUR (legacy and 2.0) | `lineItem/UnblendedCost` or `line_item_line_item_type` | Savings Plan and reservation fees are amortized from `savingsPlan/*` and `reservation/*` columns. Tags come from `resourceTags/user:*` columns or the CUR 2.0 `resource_tags` map. Product codes become readable names (`AmazonEC2` → EC2) |
| Azure cost details | `MeterCategory` / `ConsumedService` and a cost column | Actual and amortized exports (EA and MCA column sets). Tags may be JSON or Azure's brace-less `"k": "v"` list |
| Google Cloud billing | `service.description` / `sku.description`, a cost column and `usage_start_time` | Credits are subtracted; committed use discounts mark the row as committed |

Every format lands in the same FOCUS-like row. The mappers handle:

- **Numbers:** `1,234.5`, `(12.30)`, `12,5` and `1.2E-5`.
- **Dates:** ISO dates and times, `MM/DD/YYYY` and intervals like `2026-12-01T00:00:00Z/2026-12-02T00:00:00Z`.
- **Tags:** keys are normalized (`user:team`, `tags.team` and `resourceTags/user:team` are all `team`), at most 50 per row.

Rows that can't be parsed are skipped and counted; the first 20 problems are kept as warnings on the
import. Rows with the same day and attributes are summed, so a CUR with hourly line items becomes
one row per resource and day.

### Imports replace earlier data

An import is staged until it's committed, and staged rows count nowhere. Committing it deletes, in
the same transaction, the rows that earlier imports had for the same provider, billing account and
billing period within the days the new import covers. Imports left without rows become
`superseded`. Re-importing a month-to-date export every day is therefore idempotent, and a corrected
export replaces what it corrects. After a commit, allocation, anomaly detection and budgets catch
up on the new days.

### Upload a file

On **Cloud cost → Billing data**, drop one or more exports (`.csv` or `.csv.gz`, up to 512 MiB each and
4 GiB uncompressed). From a script, send the file as the request body:

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/imports/upload?fileName=cur-2026-12.csv.gz" \
  -H "Authorization: Bearer $VIGIL_API_KEY" \
  --data-binary @cur-2026-12.csv.gz
```

The response is the committed import. Use `format=focus|aws_cur|azure|gcp` to skip detection, and
`commit=false` to stage it. A multi-part export is one import: create it with `POST /cost/imports`,
add each part with `POST /cost/imports/:id/files`, then `POST /cost/imports/:id/commit`.

### Import from a URL

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/imports/url" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"url": "https://finops.example.com/exports/focus-latest.csv.gz", "authorization": "Bearer …"}'
```

### Scheduled sources

A source checks a bucket or URL on a schedule (every 15 minutes to 7 days, daily by default) and
imports what changed:

1. It lists the files under the prefix that changed in the last `lookbackDays` (62 by default).
2. It groups the files by folder. One export run is one folder, so the parts of a multi-part export
   replace their days together, and a newer run of the same period replaces the older one.
3. It imports the folders whose ETags changed in name order, so date-named runs go oldest first (at
   most 24 folders and 500 files per folder in a run).

Parquet files are skipped with a warning: configure the export to write CSV (gzip is fine). "Test"
lists the folder and shows what a run would import without importing anything.

| Kind | Config | Credentials |
| --- | --- | --- |
| Amazon S3 | `bucket`, `prefix`, `region`; `endpoint` and `pathStyle` for S3-compatible stores | `accessKeyId`, `secretAccessKey`, `sessionToken`, or a connected AWS cloud account (`cloudAccountId`) whose keys are reused |
| Google Cloud Storage | `bucket`, `prefix` | HMAC keys (`accessKeyId`, `secretAccessKey`) of a service account, through the S3-compatible XML API |
| Azure Blob Storage | `account`, `container`, `prefix` | `sasToken` (read and list) or `accountKey` |
| HTTPS URL | `url` | `authorization` header |

Setting up the export on each cloud:

- **AWS:** in Billing → Data Exports, create a CUR 2.0 or FOCUS 1.0 export with CSV and gzip
  compression into a bucket. Point the source at the bucket and the export's prefix. The IAM user
  needs `s3:ListBucket` and `s3:GetObject` on it.
- **Azure:** in Cost Management → Exports, create a daily "Cost and usage details (FOCUS)" or
  "Amortized cost" export to a storage account. Give the source a SAS token with read and list
  permissions on the container.
- **Google Cloud:** the billing export goes to BigQuery. Schedule a query that writes the period
  as CSV to a bucket, then point a GCS source at that folder:

  ```sql
  EXPORT DATA OPTIONS (uri = 'gs://acme-billing/vigil/*.csv', format = 'CSV', header = true, overwrite = true) AS
  SELECT billing_account_id, service.description AS service_description, sku.description AS sku_description,
    usage_start_time, invoice.month AS invoice_month, project.id AS project_id, project.name AS project_name,
    location.region AS location_region, resource.global_name AS resource_global_name, cost_type, cost, currency,
    cost_at_list, usage.amount_in_pricing_units AS usage_amount_in_pricing_units,
    usage.pricing_unit AS usage_pricing_unit, TO_JSON_STRING(credits) AS credits,
    TO_JSON_STRING(labels) AS labels, TO_JSON_STRING(project.labels) AS project_labels
  FROM `billing.gcp_billing_export_resource_v1_XXXXXX`
  WHERE invoice.month = FORMAT_DATE('%Y%m', CURRENT_DATE())
  ```

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/sources" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"kind": "s3", "name": "AWS CUR 2.0", "format": "auto",
       "config": {"bucket": "acme-billing", "prefix": "cur2/acme/data/", "region": "us-east-1"},
       "secrets": {"accessKeyId": "AKIA…", "secretAccessKey": "…"}}'
curl -X POST "https://opsvorn.example.com/api/v1/cost/sources/$SOURCE_ID/run" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" -d '{"force": true}'
```

A failed run is retried after its schedule or an hour, whichever is sooner. A run that is still
marked running after 2 hours is considered dead and started again.

### Sample data

**Load sample data** on the Billing data page (or `POST /cost/sample`) imports 90 days of FOCUS bills
for the Acme demo shop and adds a "team and service from tags" rule if there are no rules. The
sample covers AWS (prod, staging and shared accounts), Google Cloud (two projects) and an LLM API.
It has weekly patterns, growth, a savings plan, a reserved instance bought upfront, spot capacity,
untagged shared costs and one anomaly.

## Allocation

Rules run in order. Each one matches bill rows and sets their **team**, their **Opsvorn service** or
both. The first rule that sets a dimension wins; later rules can still set the other one.

- **Match** on providers, accounts, cloud services, categories, regions, charge categories, tags
  (key, optionally values) and resource or usage type globs (`*` and `?`). An empty match is every
  row.
- **Actions:**
  - `assign`: a team and/or an Opsvorn service.
  - `from_tag`: read the team and/or the service from tags (for example `team` and `service`). A
    service tag matches an Opsvorn service by name or slug.
  - `split`: share each row between several teams or services:
    - `even`;
    - `fixed` percentages;
    - `proportional_cost`: in proportion to the cost each target already owns that day;
    - `proportional_metric`: in proportion to a telemetry query per day, for example
      `sum:trace.http.request.hits{*} by {service}` or a log count by team. The series are matched
      to the targets by name.

    A split that has nothing to split by falls back to even and says so on the rule.

Splits are stored as per-day fractions in `cost_alloc_splits`. Queries that group or filter by team
or service fan a split row out into one row per target, with its cost multiplied by the fraction.
Fractions sum to 1, so totals never change.

Rule changes re-allocate all the data at once. The `cost.allocation` job re-allocates the last 3 days
every hour, so metric-proportional splits follow late telemetry. Each rule shows the cost and rows it
claimed in the last 30 days.

The **unallocated report** (Allocation page) lists the cost without a team or service by account
and service, with the tag keys present on that cost, so you know what rule to write next.
`POST /cost/rules/preview` shows what a match would claim before you save it.

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/rules" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Shared NAT by traffic", "match": {"services": ["VPC"], "usageType": "*NatGateway*"},
       "action": {"type": "split", "dimension": "team", "mode": "fixed",
                  "targets": ["web", "payments", "search"], "weights": [50, 30, 20]}}'
```

## Explorer

The explorer charts cost per day or month for any range, grouped by one dimension: provider,
billing account, account, cloud service, category, region, resource, usage type, charge type,
pricing, team, Opsvorn service or any tag (`tag:<key>`). It shows the top N groups (5 to 50) and
folds the rest into "Other". Totals are compared with the previous range of the same length.

There are three cost metrics:

- **Amortized** (default): commitment fees (Savings Plans, reservations, CUDs) spread over the usage
  they cover, so an upfront purchase isn't a spike.
- **Billed:** what the invoice says, on the day it was charged.
- **List price:** the public on-demand price of the same usage, before any discount.

Filters take several values per dimension. An empty value matches rows where the dimension is
empty, for example cost with no team. The whole view lives in the URL, so any view can be linked
or bookmarked:

| Parameter | Meaning |
| --- | --- |
| `range` | `7d`, `30d`, `mtd`, `lm` (last month), `90d`, `6m`, `12m`, `ytd`, or `custom` with `from` and `to` (`YYYY-MM-DD`). Ranges end at the last day with data |
| `group` | A dimension, or `none` |
| `f.<dimension>` | Filter values, repeated: `f.team=search&f.team=web`, `f.tag:env=prod` |
| `metric` | `effective`, `billed`, `list` |
| `gran`, `chart`, `top` | `day` or `month`; `bars`, `area` or `line`; 5, 10, 20 or 50 groups |

"Export CSV" downloads the table (`POST /cost/export`). Every number on the other pages links into
the explorer with the matching filter, for example `/cost/explorer?group=resource&f.team=search`.

## Budgets

A budget is a filter, a period (monthly, quarterly or yearly), an amount and a metric. Its page
shows spend to date, the forecast for the end of the period with an 80% band, last period, the
daily burn and the notices sent.

The forecast is a least-squares line over the last 8 weeks of daily cost, multiplied by weekday
factors when that fits much better (for example weekend dips in dev accounts). Under 10 days of
history it's the mean, projected flat.

Thresholds (50%, 80% and 100% by default, up to 10, above 100% allowed) send notices to the
chosen channels:

- **Actual:** when spend reaches the threshold.
- **Forecast:** when the forecast reaches it first. A forecast notice is not repeated as an actual
  notice later.

Each notice is sent once per period. Notices carry the period, spend, forecast and budget, and link
to the budget page. With a **page service**, reaching 100% also opens an alert on that service, which
pages through its escalation policy. The alert resolves when the period ends. Editing the filter,
period, amount, metric or thresholds starts the notices over.

The `cost.budgets` job evaluates every enabled budget every 15 minutes. `POST /cost/budgets/preview`
returns the status of a budget that isn't saved yet, which the form uses to suggest an amount.

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/budgets" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Search team", "filter": {"team": ["search"]}, "period": "monthly", "amount": 9000,
       "thresholds": [80, 100], "channelIds": ["<channel id>"], "pageServiceId": "<service id>"}'
```

## Anomalies

Every hour, the `cost.anomalies` job compares the daily usage cost of each provider, account and
cloud service with its baseline:

- **Baseline:** the median and the median absolute deviation of the previous 28 days (at least 14
  days are needed).
- **Score:** the increase divided by the robust spread (1.4826 × MAD, at least 3% of the median and
  0.5).
- **Flagged:** a day is anomalous when its score, its increase in money and its increase in percent
  all pass the thresholds in settings. The defaults are a score of 4, $25 a day and 20%.

Consecutive anomalous days form one anomaly. It stays open while the cost stays high and resolves
itself when the cost is back to normal, or when the new level has become the baseline. Each anomaly
records:

- the resources and usage types that grew the most (contributors);
- the team and Opsvorn service the extra cost is allocated to.

A new anomaly is announced only if it started within 2 days of the latest data and that data is at
most 4 days old, so importing old bills doesn't wake anyone. Announcing means:

- **Notify** the channels in settings.
- **Page** when the increase is at least `pageAbove` a day ($250 by default, 0 disables). The alert
  goes to the anomaly's Opsvorn service, or to the fallback page service in settings. It is deduped
  per scope and day and links to `/cost/anomalies/<id>`.

The anomaly page shows the daily cost against the expected band, the contributors and links to the
explorer. Its status can be `open`, `acknowledged`, `resolved` or `dismissed`, with a note.
Acknowledging or resolving it also acknowledges or resolves its alert.

```sh
curl "https://opsvorn.example.com/api/v1/cost/anomalies?status=active" -H "Authorization: Bearer $VIGIL_API_KEY"
curl -X POST "https://opsvorn.example.com/api/v1/cost/anomalies/$ID/status" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"status": "acknowledged", "note": "Reindex fleet left running; stopping it"}'
```

## Unit economics

A unit metric divides the cost of a filter by a telemetry query per UTC day. Examples are cloud cost
per order (`sum:acme.finance.orders{env:prod}.as_count()`), AI cost per conversation, cost per
1,000 requests from spans, or cost per active user from logs. Any metrics, logs or spans query
works. The page shows:

- cost per unit over the range, against an optional target;
- cost and volume on the same chart;
- the previous period, for comparison.

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/unit-metrics" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Cloud cost per order", "unit": "order", "filter": {}, "target": 0.4,
       "query": {"source": "metrics", "query": "sum:acme.finance.orders{env:prod}.as_count()"}}'
```

## Savings

The Savings page lists recommendations with an estimated monthly saving where one can be estimated:

- **Idle hosts:** compute bill rows are matched to infrastructure hosts by instance id, `Name` tag or
  host name, then priced against their CPU (`system.cpu.user + system`) over the last 7 days.
  - Under 5% average CPU: stop or remove the host.
  - Under 20% average with no day above 40%: downsize it one size (`c6i.4xlarge` → `c6i.2xlarge`),
    saving half its cost.
  - Kubernetes nodes (by node name or the instance id in `spec.providerID`) are skipped: stopping a
    node behind a node group or autoscaler only replaces it. Kubernetes rightsizing covers them.
- **Kubernetes rightsizing:** the latest [Optimization](../optimization.md) run, summarised and linked:
  over-provisioned and idle workloads (the workload savings), node pools that fit on fewer nodes (the
  node savings) and under-provisioned workloads (a risk, with no saving). They're under the
  Kubernetes tab.
- **Commitments:** when commitments cover less than 60% of compute and on-demand compute costs at
  least $1,000 a month, Opsvorn proposes a 1-year commitment sized to the 10th-percentile day of
  on-demand compute, so it's always fully used. The saving assumes a 28% discount.
- **Untagged spend:** at least 5% of usage has no tags.
- **Unallocated spend:** at least 10% has no team.
- **Open anomalies:** what they add per month if they continue.

The page also shows the commitment coverage of compute and what discounts saved against list price
over the last 30 days.

## Observability cost

`/cost/observability` answers "what does our observability cost, and what would Datadog charge for
the same volume?". It reads the volumes Opsvorn received over the window (7 to 90 days):

- **Logs and spans:** ingested bytes and events from the intake usage meter.
- **Custom metrics:** series seen in the window, excluding integration and system metrics.
- **Hosts:** infrastructure hosts and APM hosts seen in the last 7 days.
- **RUM sessions.**
- **Synthetic runs:** API and uptime check runs, and browser check runs.

Each volume is extrapolated to a month (flows such as GB and events scale by 30 / observed days;
hosts and series are already monthly). It's then priced with two price books, both editable in
settings:

- **Opsvorn unit costs:** rough self-hosted compute and storage per unit.
- **Datadog list prices:** annual billing, US site, as published in 2025. Real contracts differ
  (commitments, allotments per host, retention tiers), so treat them as an estimate.

[Usage & metering](../usage-and-metering.md) (`/usage`) is the other half: it meters the same intake per product
and charges it back to teams, budgets and API keys at your own prices. The two pages link to each other.

When **Opsvorn infrastructure** is configured in settings (a cost filter, for example `tag:app=vigil`),
the page uses the actual bill of those machines instead of the price-book estimate:

- **Monthly run rate:** the bill of the last 30 billed days (or fewer, if there are fewer), scaled to
  30 days. The savings figure compares it with the Datadog estimate.
- **Products and services:** the bill is split in proportion to the price-book estimate (or to the
  Datadog estimate when every Opsvorn unit cost is zero), so the column still adds up to the bill.
- **Daily chart:** each day's bill. Days outside the imported bills (not billed yet, or before the
  first bill) use the run rate.

The page shows:

- the monthly run rate of both, and the difference;
- a line per product;
- a daily chart;
- the share of each service and each intake source.

The service split applies each service's share of the stored logs and spans to the metered volume.

## Cost as a metric

The `cost.metrics` job writes daily amortized cost as the `cost.amortized` metric (kind count, one
point per UTC day) with the tags `provider`, `account`, `cloud_service`, `region`, `team` and
`service`. Days have at most 2,000 series; smaller ones are folded into `cloud_service:other`. Bills
are restated after the fact, so each sync writes only the difference with what it wrote before. A
metric monitor such as `sum:cost.amortized{team:search}.rollup(sum, 86400) > 3000` therefore works
like any other.

## Settings

`/cost/settings` (admin):

| Setting | Default |
| --- | --- |
| Anomaly thresholds: minimum score, increase per day, increase in percent | 4, $25, 20% |
| Page above (increase per day), fallback page service, notified channels | $250, none, none |
| Opsvorn infrastructure filter | Not configured |
| Opsvorn unit costs | Compute and storage estimates, for example $0.02 per GB of logs |
| Datadog list prices | $0.10 per GB ingested and $1.70 per million indexed logs, $31 per APM host, $15 per infrastructure host, $0.05 per custom metric, $1.50 per 1,000 RUM sessions, $5 per 10,000 API test runs, $12 per 1,000 browser test runs |

Notification channels are managed on `/channels`, and on-call services in the service catalog.

## HTTP API

All routes are under `/api/v1/cost`.

- **Roles:** viewers read. Responders manage rules, budgets, anomalies and unit metrics. Admins
  manage billing data (uploads, URL imports, sources, sample data) and settings. Every change is
  audited.
- **Ranges:** days are `YYYY-MM-DD`, inclusive.
- **Filters:** `{"<dimension>": ["value", …]}`; `""` matches an empty value.

| Method and path | Parameters | Returns |
| --- | --- | --- |
| `GET /overview` | | Month to date against the same days last month, last month, month-end forecast with band, last 30 days against the 30 before, allocated share, 90-day trend, top services, teams, Opsvorn services, accounts and providers, open anomalies and budgets at risk |
| `GET /bounds` | | `{first, last}`: the first and last day of committed data |
| `POST /query` | `{from, to, groupBy?, filter?, metric?, granularity?, limit?}` | `{from, to, granularity, metric, groupBy, currency, buckets, series: [{key, label, values, total, previous}], total, previousTotal, otherGroups}` |
| `POST /export` | Same as `/query` | CSV |
| `POST /values` | `{from, to, dimension, search?, filter?, limit?}` | `{values: [{value, label, cost}]}` for filter pickers |
| `GET /tag-keys` | `from?`, `to?` | `{keys}` |
| `GET /imports`, `GET /imports/:id` | `limit?` | Imports, newest first |
| `POST /imports` | `{name}` | A staged import |
| `POST /imports/upload` | Raw body; `fileName?`, `format?`, `name?`, `commit?` in the query | `201` and the import |
| `POST /imports/:id/files` | Raw body; `fileName?`, `format?` | `{file, import}` |
| `POST /imports/:id/commit` | | The import |
| `POST /imports/url` | `{url, name?, format?, authorization?, commit?}` | `201` and the import |
| `DELETE /imports/:id` | | `204`; its rows are deleted |
| `POST /sample` | `{days?}` (7–400) | `201` and the import |
| `GET /sources`, `GET /sources/:id` | | Sources, credentials reported as set or not |
| `POST /sources`, `PUT /sources/:id`, `DELETE /sources/:id` | `{kind, name, format, config, secrets, scheduleMinutes, enabled}`. A secret set to `null` is removed, an omitted one is kept | The source, or `204` |
| `POST /sources/:id/test` | | What a run would import |
| `POST /sources/:id/run` | `{force?}` (re-import unchanged files) | `{imports, skipped, errors, warnings}` |
| `GET /rules`, `GET /rules/:id` | | Rules in order, with stats |
| `POST /rules`, `PUT /rules/:id`, `DELETE /rules/:id` | `{name, enabled, match, action}` | The rule, or `204`. All data is re-allocated |
| `POST /rules/reorder` | `{ids}` | `{rules}` |
| `POST /rules/preview` | `{match}` | `{rows, cost, from, to}`: what the match covers over the last 30 days of data |
| `GET /allocation/unallocated` | `from?`, `to?` | The unallocated report |
| `POST /allocation/run` | | `{from, rules, splitRows, ms}` |
| `GET /budgets`, `GET /budgets/:id` | | Budgets with their status |
| `POST /budgets/preview` | A budget | Its status |
| `POST /budgets`, `PUT /budgets/:id`, `DELETE /budgets/:id` | `{name, filter, period, amount, metric, thresholds, forecastAlerts, channelIds, pageServiceId, enabled}` | The budget with status, or `204` |
| `POST /budgets/evaluate` | | `{evaluated, notices, pages}` |
| `GET /anomalies` | `status?` (a status or `active`), `from?`, `to?`, `limit?` | `{anomalies}` |
| `GET /anomalies/:id` | | The anomaly with daily history and contributors |
| `POST /anomalies/:id/status` | `{status, note?}` | The anomaly |
| `POST /anomalies/detect` | | `{scopes, flagged, created, resolved, notified, paged}` |
| `GET /unit-metrics`, `GET /unit-metrics/:id` | | Unit metrics |
| `GET /unit-metrics/:id/series` | `from?`, `to?` (default the last 30 days of data) | Daily cost, volume and cost per unit, totals and the previous period |
| `POST /unit-metrics/preview` | `{query, filter?, metric?, from?, to?}` | The same, unsaved |
| `POST /unit-metrics`, `PUT /unit-metrics/:id`, `DELETE /unit-metrics/:id` | `{name, query, unit, filter, metric, target}` | The unit metric, or `204` |
| `GET /vigil` | `days?` (1–90, default 30) | The observability bill |
| `GET /recommendations` | | `{recommendations, coverage}` |
| `GET /settings`, `PUT /settings` | Partial settings; price books are merged key by key | The settings |
| `POST /metrics/sync` | | What the `cost.amortized` sync wrote |

A query by team over the last 30 days of December:

```sh
curl -X POST "https://opsvorn.example.com/api/v1/cost/query" \
  -H "Authorization: Bearer $VIGIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"from": "2026-11-12", "to": "2026-12-11", "groupBy": "team", "filter": {"provider": ["aws"]}, "metric": "effective"}'
```

## UI

**Cloud cost** is in the Observe section of the navigation.

| Page | Shows |
| --- | --- |
| Overview (`/cost`) | Month to date, forecast, last 30 days and allocated share. The 90-day trend, top cloud services, teams, Opsvorn services, accounts and providers. Open anomalies and budgets at risk. Without data, how to connect bills or load the sample |
| Explorer (`/cost/explorer`) | The cost explorer, with a stacked chart, a table with the change against the previous range, and CSV export |
| Allocation (`/cost/allocation`) | Rules (move up and down to reorder, preview while editing, stats per rule) and the unallocated report |
| Budgets (`/cost/budgets`, `/cost/budgets/<id>`) | Budgets with spend, forecast and status. The detail shows the burn chart against the budget, the forecast band and the notices |
| Anomalies (`/cost/anomalies`, `/cost/anomalies/<id>`) | Anomalies by status. The detail shows the cost against the expected band, what changed, the paged alert and triage |
| Unit economics (`/cost/unit`) | Cost per unit against target, with a query preview in the editor |
| Savings (`/cost/recommendations`) | Recommendations, commitment coverage and discounts |
| Observability cost (`/cost/observability`) | Opsvorn against the Datadog list price, per product, service and intake source |
| Billing data (`/cost/imports`) | Uploads, URL imports, sources and sample data |
| Settings (`/cost/settings`) | Anomaly thresholds and paging, Opsvorn infrastructure and the two price books |

## Dev data

```sh
pnpm build
PORT=4027 pnpm --filter @vigil/server exec tsx scripts/dev-cost.ts
```

This starts Opsvorn in memory with the cost demo from `scripts/demo-cost.ts`:

- **Bills:** 90 days of Acme bills from AWS, Google Cloud and OpenAI.
- **Allocation rules:** team and service from tags, and staging on Infrastructure. The shared NAT and
  VPC are split 50/30/20 between web, payments and search, and CloudWatch in proportion to each
  team's spend. GuardDuty, KMS and prod data transfer stay unallocated on purpose.
- **Budgets** around each team's forecast. Search heads over budget because of the anomaly.
- **The anomaly:** 12 `c6i.12xlarge` search-reindex instances left running for 5 days, about $590 a
  day.
- **Unit metrics:** cloud cost per order and AI cost per conversation, from daily business counts
  written as metrics.
- **Observability:** 30 days of intake usage, a fleet of 19 hosts and a sample of stored spans and
  logs, so the observability bill has numbers. Opsvorn's own servers are tagged `app:vigil`.

Budget and anomaly notices go to a local webhook that prints what it receives. The history itself
notifies and pages nobody. Sign in as `dev@example.com` / `vigil-dev-pass`. `pnpm demo` includes the
same cost data.

## Background jobs

All run on the leader only.

| Job | Every | First run after | Does |
| --- | --- | --- | --- |
| `cost.sources` | 1 min | 30 s | Runs the sources that are due |
| `cost.budgets` | 15 min | 60 s | Evaluates budgets, sends notices and pages |
| `cost.anomalies` | 1 h | 90 s | Detects, updates and resolves anomalies, notifies and pages |
| `cost.allocation` | 1 h | 2 min | Re-allocates the last 3 days with data |
| `cost.metrics` | 10 min | 150 s | Syncs `cost.amortized` |
| `cost.cleanup` | 1 h | 3 min | Deletes staged imports abandoned for more than 24 h |

## Limits and known gaps

- **Formats:** CSV only. Parquet exports are skipped with a warning.
- **Currency:** each row keeps its currency, but there is no exchange-rate conversion. Totals assume one
  billing currency, and the budget form assumes dollars.
- **Synchronous runs:** a source run or URL import happens inside the request that starts it. Very
  large exports should use a scheduled source, which runs in the background.
- **URL imports** can reach any address the server can, including internal ones. They're
  admin-only for that reason.
- **Unverified credential paths:** GCS HMAC signing is tested against a local fake, not Google Cloud.
  The key names read from connected AWS cloud accounts (`accessKeyId`/`secretAccessKey` and common
  variants) are assumptions about that store.
- **Observability cost:**
  - Session replays aren't metered yet, so they're priced at zero.
  - The usage meter is keyed by ingestion time. Run rates are extrapolated from at least one day of
    data, so a brand-new install reads high or low until a few days have passed.
  - Datadog prices are list prices, not your contract.
- **Resource names:** short names drop the ARN prefix (`function:checkout:live` shows `live`).
  The full id is in the tooltip.
- **Recommendations** know AWS-style instance sizes only and need host CPU metrics for idle and
  oversized hosts.
