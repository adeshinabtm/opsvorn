# Opsvorn

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/opsvorn-dark.svg">
  <img alt="Opsvorn" width="224" src="apps/web/public/opsvorn-light.svg">
</picture>

Opsvorn hosts a dedicated workspace for each organization at `<organization>.opsvorn.com`. Sign up with a work email, monitor your services, page the on-call responder and keep customers informed on a public status page. See the [hosted operator guide](deploy/hosted/README.md) for provisioning and domain setup.

**Private launch:** [HTTP uptime checks](docs/monitor-types.md), [on-call rotations and overrides](docs/on-call.md), [primary and backup escalation, acknowledgment and recovery](docs/paging.md), [incidents](docs/incidents.md) and [public updates](docs/status-pages.md), [multi-step API tests](docs/synthetics.md) with [case routing](docs/cases.md), [TLS expiry and renewal](docs/certificates.md), and [SLO burn alerts](docs/slos.md).

**Cloud monitoring:** [Opsvorn Agent](docs/telemetry/ingest.md#opsvorn-agent) collects host metrics and log lines and forwards OpenTelemetry and events from Azure, AWS, Google Cloud and other hosts. Use [query monitors](docs/telemetry/monitors.md) to trigger paging, email, Slack and Microsoft Teams, and the [Cloud operations dashboard](docs/telemetry/dashboards.md) for a shared view. The broader automation tools are previews. A local provider test does not establish live delivery.

Opsvorn retains the `VIGIL_*` environment variables, `@vigil/*` packages, SDK imports, API and webhook headers, and existing browser storage keys for compatibility. No data or integration migration is needed for the name change.

## Contents

- [Features](#features)
- [How it compares](#how-it-compares)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Concepts](#concepts)
- [Monitor types](#monitor-types)
- [Private locations (runners)](#private-locations-runners)
- [Sending alerts from other tools](#sending-alerts-from-other-tools)
- [Monitors as code](#monitors-as-code)
- [API](#api)
- [Running in production](#running-in-production)
- [Development](#development)
- [Security notes](#security-notes)
- [Known limitations](#known-limitations)
- [Documentation](#documentation)

## Features

**Monitoring**
- **Eight check types:**
  - HTTP(S) with keyword and assertions.
  - TCP, DNS, ICMP ping, and TLS certificate expiry.
  - Heartbeat (cron and job monitoring).
  - Multi-step API tests.
  - Real-browser journeys (Playwright).
- **Assertions** on status, headers, body text, regex, JSON path (`$.items.length gte 2`) and latency.
- **Multi-step API tests** that extract variables from one step (JSON path, header, regex or status) and use them in later steps with `{{var}}`. Built-ins include `{{$uuid}}`, `{{$timestamp}}` and `{{$randomInt}}`.
- **Browser checks:**
  - Steps mode (goto, click, fill, press, select, wait_for, assert_text, assert_url, screenshot and more) or a full Playwright script.
  - Captures screenshots, console errors, failed requests and Core Web Vitals.
- **Multiple locations with quorum:** the server is one location and every private runner is another. A monitor only goes DOWN when at least *N* locations agree, which removes most false pages.
- **Flap protection:** separate failure and recovery thresholds, a faster retry interval while failing, and a "degraded" state when latency crosses a threshold.
- **Trace-linked synthetics:** every HTTP check and API-test request carries a W3C `traceparent`, so a failing check can be found in your tracing backend.
- **Dependencies:** when an upstream monitor is down, its dependants don't page.
- **Maintenance windows:** manual, one-off, or recurring (cron with a time zone). Alerts are suppressed and status pages show the maintenance.
- **SLOs:** availability targets over rolling windows, with error-budget tracking and multi-window burn-rate paging (Google SRE workbook rule: 1h and 5m ≥ 14.4×).

**Incident response**
- **Services** group monitors and own an **escalation policy**.
- **Escalation policies:**
  - Ordered steps that target users, on-call schedules and channels.
  - Each step has a delay before the next one, and the whole policy can repeat.
  - Acknowledging an alert stops escalation.
- **On-call schedules:**
  - [Import from PagerDuty, Datadog, Opsgenie or portable JSON](docs/on-call.md#import-an-on-call-setup) with responder matching and a coverage preview.
  - Layered rotations (hourly, daily or weekly) that respect time zones and DST.
  - Restrictions (for example, weekdays 09:00–17:00).
  - Overrides that add, remove or replace someone.
  - iCal subscription feeds.
- **Personal notification rules:** for example, "push immediately, SMS after 2 minutes, call after 5" for each user.
- **Alerts:** deduplication, notes, a timeline, manual escalation and bulk actions. Alerts auto-resolve when the monitor recovers.
- **Acknowledge from anywhere:**
  - Signed links in notifications (GET shows a confirmation page so email link scanners can't act).
  - Twilio SMS replies such as `42a` / `42c`.
  - ntfy action buttons.
- **[SMS, email and voice](docs/paging.md#choose-how-to-send-notifications):** use SMTP or Twilio for personal paging. Team channels also include Telnyx, Plivo, Resend, Slack, Teams and signed webhooks.
- **[CVE notices](docs/security/appsec.md#cve-notices):** opt in to recent published advisories from the workspace catalog, filtered by severity and keywords. These are notifications, not exposure assessments.

**Communication and integration**
- **Public status pages:**
  - Components backed by monitors, each with daily uptime bars.
  - Incidents with updates, shown with their impact.
  - Maintenance in progress or coming up in the next 14 days, and components show as "under maintenance" during a window.
  - SVG status and uptime badges.
- **Inbound events:**
  - A generic JSON/text/form webhook.
  - Prometheus Alertmanager and Grafana webhooks.
  - A **PagerDuty Events v2-compatible** `POST /v2/enqueue`, so tools that already speak PagerDuty work unchanged.
  - Uptime Kuma push URLs (`/api/push/:token`).
- **Prometheus `/metrics`**, a live server-sent events stream, an audit log, and YAML import and export.

**Platform**
- **One process.** Embedded Postgres ([PGlite](https://pglite.dev)) by default, or real Postgres through `DATABASE_URL`.
- **High availability on Postgres:** run several instances behind a load balancer. An advisory-lock leader election makes sure only one instance schedules, escalates and sends notifications, and every instance serves the UI and API.
- **Roles:** owner, admin, responder and viewer. API keys can be scoped to a lower role than their owner's.

## How it compares

| | Uptime Kuma | GoAlert | Datadog | **Opsvorn** |
|---|:-:|:-:|:-:|:-:|
| Uptime checks (HTTP, TCP, DNS, ping, TLS) | ✅ | – | ✅ | ✅ |
| Heartbeat / cron monitoring | ✅ | ✅ | ✅ | ✅ |
| Multi-step API tests with variables | – | – | ✅ | ✅ |
| Real-browser journeys | partial¹ | – | ✅ | ✅ |
| Multiple locations with quorum | – | – | ✅ | ✅ |
| Private locations | – | – | ✅ | ✅ |
| On-call schedules, rotations, overrides | – | ✅ | ✅² | ✅ |
| Escalation policies and personal notification rules | – | ✅ | ✅² | ✅ |
| SMS and voice paging with reply-to-ack | – | ✅ | ✅² | ✅ |
| Public status pages | ✅ | – | ✅² | ✅ |
| SLOs with burn-rate alerts | – | – | ✅ | ✅ |
| PagerDuty Events v2-compatible intake | – | – | – | ✅ |
| Monitors as code (YAML import and export) | – | – | ✅³ | ✅ |
| Cloud logs, infrastructure metrics, APM and dashboards | – | – | ✅ | ✅ |

¹ Uptime Kuma's "real browser" type loads a page and checks its status; it doesn't run multi-step journeys.  
² Datadog On-Call and Status Pages are separate paid products.  
³ Through Terraform.

The [pricing calculator](https://opsvorn.com/pricing) offers [Free](https://opsvorn.com/pricing?tier=free) (one on-call user, one host and 1 GB of logs per month) and a configurable Team plan. Enter quantities or try the example, share an estimate link, and open each product’s setup tutorial from its row. Signup uses the same plan and rates. This is an estimate, not an invoice. Source rates and operating requirements are in the [hosted operator guide](deploy/hosted/README.md).

## Quick start

For **local development of one workspace** use Node.js 20.19+ and pnpm 10 (`corepack enable`). Do not expose this unclaimed development instance as the registration service.

```bash
pnpm install
pnpm build      # builds the web UI and downloadable Opsvorn Agent
pnpm start      # serves UI + API on http://localhost:3000
```

Open <http://localhost:3000> and choose **Create workspace** to set up the first (owner) account. Data is kept in `apps/server/data/` by default.

Signed-out visitors see the product homepage. Its interactive incident example uses only sample data in the browser: it cannot page anyone or publish a status update. After sign-in, `/` opens the workspace overview; `/welcome` always opens the product page.

For the **public website only**, run `pnpm build:site` and publish just `apps/web/site/dist/` on a static host that serves directory index files. Check the built preview locally with `pnpm --filter @vigil/server exec tsx scripts/qa-site.ts` (requires Playwright Chromium). The [interactive incident demo](https://opsvorn.com/demo) uses sample data only, with a [step-by-step walkthrough](https://opsvorn.com/docs/incident-demo). The static preview supports tutorials, estimates and address previews, not accounts, real checks or notifications. The [managed gateway](deploy/hosted/README.md) enables registration and subdomain routing. Do not deploy the repository root or private app bundle to the static host.

**Appearance:** Light is the default, including on a device set to dark. Select Light, Dark or System on the setup/sign-in screen or in the app header. The choice is saved in this browser and shared across tabs. Published status pages and dashboard links have their own themes.

To develop with hot reload (the API on :3000 and Vite on :5173, which proxies `/api`):

```bash
pnpm dev
```

### Try the demo

To look around with realistic data before setting anything up, start a throwaway demo workspace:

```bash
pnpm install
pnpm build      # optional: without the UI, only the API is available
pnpm demo       # http://localhost:3000, sign in as demo@example.com / vigil-demo
```

The demo starts a small fake shop on a random local port and monitors it with every check type: HTTP, a multi-step API test, a browser sign-in journey, TCP, DNS, TLS, ping and a heartbeat. It also creates four users, two on-call rotations, escalation policies, a public status page (`/status/acme`), a maintenance window, SLOs and 90 days of history.

The shop's payments API fails on purpose. Within about a minute a monitor goes down, an alert pages whoever is on call (through a local webhook) and the Payments SLO starts burning its error budget.

The outage is already a live SEV-2 incident, declared 27 minutes before the demo starts: it has a commander and roles, paged responders who acknowledged, a war room, notes, linked monitors, dashboards and logs, tasks and public status page updates. Its last page, to Alan, rings once the demo starts. Last week's search slowdown is a resolved incident with its root cause, follow-ups and a published postmortem, so the incident analytics (MTTD, MTTA and MTTR) have data.

The shop also has eight backend services (Node.js, Go, Python and Java) that stream traces, logs and metrics the way production does: an OpenTelemetry Collector sends OTLP, a Datadog Agent on every host sends host, Postgres, Redis, Elasticsearch, Kafka and Kubernetes metrics, and the CD pipeline posts deploy events. The last 24 hours are backfilled in about a minute, and the story plays out in them: a card-processor outage, a search latency drift and a memory leak that restarts `order-worker` every two hours. Four AI apps (a support assistant, ticket triage, a sales copilot and a docs indexer) send 6 hours of LLM traces with prompts, token counts, costs in USD and evaluations. On top of that data the demo creates:

- **16 telemetry monitors**: APM error rate and p95 latency, a log monitor, a business metric (`acme.orders.failed` by reason), a composite, error tracking for new issues, a seasonal anomaly on request volume, a disk-fill forecast, a pod restart change alert, JVM heap, Kafka consumer lag, LLM spend and LLM error rate per app. They use Datadog-style message templates and page on-call through the services' escalation policies.
- **Dashboards**: the synthetics, APM, logs, hosts and LLM apps presets, and an "Acme Shop overview" with template variables, orders and revenue, error rates, the slowest endpoints, the monitors that are alerting, the Payments SLO and a live error log stream.

Point your own OpenTelemetry SDK at the demo with the `OTEL_EXPORTER_OTLP_*` lines it prints on startup.

Everything lives in memory and disappears when you stop it. The demo ignores `DATABASE_URL` and `VIGIL_DATA_DIR`, so it never touches real data. Set `PORT` if 3000 is taken. The ping, DNS and TLS checks need internet access.

### Your first paging monitor (about 2 minutes)

1. **Your name (top right) → Contact methods:** add a webhook you control and select it in your notification rules. Verify phone and email contacts before relying on them.
2. **On-call schedules → New schedule:** add a weekly rotation with yourself in it.
3. **Escalation policies → New policy:** step 1 pages the schedule and step 2 pages a backup user after 5 minutes.
4. **Services → New service:** pick the policy.
5. **Monitors → Create monitor:** for example, an HTTP check on `https://example.com` every 60s, attached to the service.

When the check fails it opens an alert on the service, the policy pages whoever is on call, and the alert resolves itself when the check recovers.

For interactive SMS or voice paging, configure a Twilio sender, reachable HTTPS callbacks and a verified responder number. Configure SMTP separately for personal email. For shared SMS, email or voice destinations, see [delivery options](docs/paging.md#choose-how-to-send-notifications). Never commit delivery credentials.

## Configuration

All settings are environment variables. SMTP and Twilio credentials are set in **Settings** in the UI, because they're stored in the database.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `HOST` | `0.0.0.0` | Bind address. |
| `VIGIL_BASE_URL` | `http://localhost:$PORT` | Public URL. Used in notification links, ack links, push URLs, iCal feeds and Twilio signature checks. **Set this in production.** |
| `DATABASE_URL` | – | Postgres connection string. When unset, the embedded PGlite database in `VIGIL_DATA_DIR` is used. |
| `VIGIL_DATA_DIR` | `apps/server/data` | Embedded database and browser-check artifacts (screenshots). `:memory:` keeps everything in memory. |
| `VIGIL_SECRET` | auto-generated | Key for signing sessions and ack links. If unset, a random secret is generated and stored in the database. Set it explicitly when running several instances. |
| `VIGIL_ADMIN_EMAIL` / `VIGIL_ADMIN_PASSWORD` | – | Create the owner account on first start instead of using the setup screen. |
| `VIGIL_ENGINE` | `true` | `false` serves the API and UI only, with no checks, escalation or notifications. |
| `VIGIL_LOCATION_ID` / `VIGIL_LOCATION_NAME` | `local` / `Local (server)` | Identity of the server's built-in location. |
| `VIGIL_MAX_CONCURRENT_CHECKS` | `50` | Checks the server runs in parallel. |
| `VIGIL_MAX_CONCURRENT_BROWSERS` | `2` | Browser checks the server runs in parallel. Each one is a Chromium process. |
| `VIGIL_BROWSER_PATH` | – | Path to a Chrome or Chromium binary. By default, Playwright's downloaded browser is used. |
| `VIGIL_MIN_INTERVAL_SECONDS` | `10` | Lowest check interval users may set. |
| `VIGIL_RETENTION_DAYS` | `90` | How long check results are kept. Artifacts are kept for at most 30 days. |
| `VIGIL_METRICS_TOKEN` | – | When set, `/api/v1/metrics` requires `Authorization: Bearer <token>`. |
| `VIGIL_TRUST_PROXY` | `true` | Proxies whose `X-Forwarded-*` headers are trusted for the client IP, HTTPS and host. `true` trusts every hop, `false` none, a number trusts that many hops, or give comma-separated addresses/CIDRs (e.g. `10.0.0.0/8,127.0.0.1`). Set it when Opsvorn is reachable without a proxy so clients can't spoof their IP. |
| `VIGIL_OUTBOUND_PRIVATE` | `allow` | Whether case connectors (Jira, ServiceNow, Slack, Teams), workflow HTTP steps and RPA HTTP steps may call private networks such as loopback, `10.0.0.0/8` and `192.168.0.0/16`. `deny` (or any value other than `allow`) refuses them unless they're listed in `VIGIL_OUTBOUND_ALLOW`. Cloud metadata and link-local addresses are always refused. |
| `VIGIL_OUTBOUND_ALLOW` | – | With `VIGIL_OUTBOUND_PRIVATE=deny`, comma-separated CIDRs, addresses or host names (`*.corp.example` matches subdomains) that may still be called. |
| `VIGIL_HOST_METRICS` | `true` | `false` stops the server from reporting its own machine (CPU, memory, disk, network) under **Infrastructure**. |
| `VIGIL_HOSTNAME` / `VIGIL_HOST_TAGS` | `os.hostname()` / – | Name and tags (for example `env:prod,role:web`) of the machine the server or a runner reports. |
| `VIGIL_HOST_RETENTION_DAYS` | `7` | Hosts that aren't seen for this many days are removed from the inventory. |
| `VIGIL_WEB_DIST` | `apps/web/dist` | Where the built UI is served from. |
| `VIGIL_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` or `silent`. |

To keep settings in a file, copy [.env.example](.env.example) to `.env`. `pnpm start`, `pnpm dev` and `pnpm runner` read `.env` from the working directory or the repository root, and Docker Compose reads it too. Variables already set in the environment take precedence, and empty values count as unset. Invalid numbers stop the server at startup with a message that names the variable.

### Browser checks

Browser checks use `playwright-core`, which doesn't download a browser. Either install one (`pnpm --filter @vigil/server exec playwright-core install chromium`) or point `VIGIL_BROWSER_PATH` at an existing Chrome or Chromium. The Docker image includes Chromium.

## Concepts

```
Monitor ──(fails)──▶ Alert on a Service ──▶ Escalation policy
   │                                           │ step 1: on-call schedule ─▶ user ─▶ notification rules ─▶ push / SMS / call
   │                                           │ step 2 (after 5 min): backup user
   │                                           └ step 3: #ops Slack channel   (repeat N times)
   ├─▶ Channels (direct, no escalation)
   ├─▶ Status page components
   └─▶ SLOs
```

- **Monitor:** a check plus its schedule, locations, thresholds, severity, tags and runbook link. Its status is one of `pending`, `up`, `degraded`, `down`, `paused` or `maintenance`.
- **Location:** where checks run. `local` is the server itself. Every other location is a [runner](#private-locations-runners).
- **Service:** what gets paged. Monitors, integration keys and SLOs open alerts on a service, and its escalation policy decides who hears about them.
- **Alert:** `triggered` → `acknowledged` → `resolved`. Alerts are deduplicated by key, so a flapping check doesn't open one alert per flap.
- **Escalation policy:** steps that target users, schedules and channels. A step's delay is the time to wait before moving to the next step, and the policy can repeat.
- **Schedule:** layers of rotations. When layers overlap, the top layer wins. Overrides apply on top of the layers.
- **Notification rules:** each user's "contact method X after N minutes" list. Users without rules are notified on all their contact methods immediately.
- **Channel:** a team destination (Slack, Teams, webhook and so on). It can be notified directly by a monitor or used as an escalation target.

## Monitor types

Every monitor shares `name`, `type`, `intervalSeconds`, `timeoutMs`, `locations`, `failureThreshold`, `recoveryThreshold`, `minFailingLocations`, `retryIntervalSeconds`, `degradedThresholdMs`, `serviceId`, `severity`, `channelIds`, `renotifyMinutes`, `dependsOn`, `tags`, `runbookUrl` and `autoResolve`. The type-specific settings go in `config`.

| Type | Key `config` fields |
|---|---|
| `http` | `url`, `method`, `headers`, `body`, `expectedStatus` (`"200-299"`, `"200,301-302"`), `keyword` / `keywordInvert`, `assertions`, `followRedirects`, `ignoreTls`, `basicAuth` |
| `tcp` | `host`, `port` |
| `dns` | `hostname`, `recordType` (A, AAAA, CNAME, MX, TXT, NS, SOA, SRV, CAA), `resolver`, `expected` |
| `ping` | `host`, `count`, `maxPacketLossPercent` |
| `tls` | `host`, `port`, `servername`, `minDaysRemaining` (default 14) |
| `heartbeat` | `graceSeconds`. Opsvorn gives you a URL to call, and the monitor goes down if no ping arrives in time. |
| `api` | `variables`, `steps[]`. Each step has `name`, `method`, `url`, `headers`, `body`, `assertions`, `extract`. |
| `browser` | `steps[]` or `script`, `viewport`, `screenshot` (`always`, `on_failure`, `never`), `variables` |

**Assertions** have the form `{ source, property?, operator, target? }`:
- `source` is one of `status`, `header`, `body`, `json` or `latency`.
- `operator` is one of `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `contains`, `not_contains`, `matches`, `exists` or `not_exists`.

<details>
<summary>Example: multi-step API test (log in, then use the token)</summary>

```json
{
  "name": "Checkout API",
  "type": "api",
  "intervalSeconds": 300,
  "locations": ["local", "eu-west"],
  "minFailingLocations": 2,
  "config": {
    "variables": { "base": "https://api.example.com" },
    "steps": [
      {
        "name": "login",
        "method": "POST",
        "url": "{{base}}/login",
        "headers": { "content-type": "application/json" },
        "body": "{\"user\":\"synthetic\",\"password\":\"{{password}}\"}",
        "assertions": [{ "source": "status", "operator": "eq", "target": 200 }],
        "extract": [{ "name": "token", "source": "json", "path": "$.token" }]
      },
      {
        "name": "cart",
        "method": "GET",
        "url": "{{base}}/cart",
        "headers": { "authorization": "Bearer {{token}}" },
        "assertions": [
          { "source": "json", "property": "$.items.length", "operator": "gte", "target": 1 },
          { "source": "latency", "operator": "lt", "target": 800 }
        ]
      }
    ]
  }
}
```
</details>

<details>
<summary>Example: browser journey (steps mode)</summary>

```json
{
  "name": "Sign-in journey",
  "type": "browser",
  "intervalSeconds": 600,
  "config": {
    "screenshot": "on_failure",
    "steps": [
      { "action": "goto", "value": "https://app.example.com/login" },
      { "action": "fill", "selector": "#email", "value": "synthetic@example.com" },
      { "action": "fill", "selector": "#password", "value": "{{password}}" },
      { "action": "click", "selector": "button[type=submit]" },
      { "action": "assert_url", "value": "/dashboard" },
      { "action": "assert_visible", "selector": "[data-test=welcome]" }
    ]
  }
}
```

In script mode, `config.script` is the body of an async function that receives `page`, `context`, `step(name, fn)`, `assert(cond, msg)` and `vars`. **Only admins can save scripts**, because a script runs arbitrary code on the checking machine.
</details>

`POST /api/v1/monitors/test` runs any configuration once without saving it. `POST /api/v1/monitors/:id/run` runs a saved monitor now from every location.

### Heartbeats (cron jobs)

A heartbeat monitor's detail page shows its push URL:

```bash
# Success:
curl -fsS https://opsvorn.example.com/api/v1/hb/<token>
# Optional: report the start, so Opsvorn can measure run time, and report failures explicitly:
curl -fsS https://opsvorn.example.com/api/v1/hb/<token>/start
backup.sh || curl -fsS --data-urlencode "msg=backup failed" https://opsvorn.example.com/api/v1/hb/<token>/fail
```

Uptime Kuma push URLs also work: `/api/push/<token>?status=up&msg=OK&ping=12`.

## Private locations (runners)

To monitor from other regions or from inside private networks, start a runner there. It long-polls the server for work over HTTPS (outbound only, so no inbound ports are needed), runs the checks, and posts the results back.

1. Go to **Locations → Add a private location** (for example, `eu-west`) and copy its `vgr_…` token. The token is shown once.
2. On the remote machine (using a checkout of this repository):

   ```bash
   VIGIL_URL=https://opsvorn.example.com VIGIL_RUNNER_TOKEN=vgr_... pnpm runner
   ```

   Optional settings: `VIGIL_RUNNER_CONCURRENCY` (default 10), `VIGIL_RUNNER_TASK_CONCURRENCY` (load tests, RPA bots and synthetic test suites run at once; default 2, 0 turns them off) and `VIGIL_BROWSER_PATH`. The runner also reports its machine's CPU, memory, disk and network under **Infrastructure**. Name and tag it with `VIGIL_HOSTNAME` and `VIGIL_HOST_TAGS`, or turn this off with `VIGIL_RUNNER_HOST_METRICS=false` (see [docs/telemetry/infrastructure.md](docs/telemetry/infrastructure.md)).

   Or run the Docker image, which includes Chromium for browser checks:

   ```bash
   docker run -d -e VIGIL_URL=https://opsvorn.example.com -e VIGIL_RUNNER_TOKEN=vgr_... \
     vigil node --import tsx src/runner/agent.ts
   ```

   On the server's own host, `docker compose --profile runner up -d` starts one next to Opsvorn, using `VIGIL_RUNNER_TOKEN` from `.env`.
3. Add the location to a monitor's `locations` and set `minFailingLocations` to control the quorum.

## Sending alerts from other tools

Create an **integration key** on a service (**Services → your service → Add integration**). The key works with every endpoint below.

```bash
# Generic: JSON, form or plain text. Use action trigger/acknowledge/resolve, and a dedup key to correlate.
curl -X POST https://opsvorn.example.com/api/v1/integrations/<key>/events \
  -H 'content-type: application/json' \
  -d '{"action":"trigger","summary":"Disk 95% on db-1","severity":"warning","dedupKey":"disk-db-1"}'

curl -X POST https://opsvorn.example.com/api/v1/integrations/<key>/events \
  -H 'content-type: application/json' -d '{"action":"resolve","dedupKey":"disk-db-1"}'

# PagerDuty Events API v2. Point existing PagerDuty integrations at Opsvorn:
curl -X POST https://opsvorn.example.com/v2/enqueue -H 'content-type: application/json' -d '{
  "routing_key":"<key>","event_action":"trigger","dedup_key":"cpu-web-3",
  "payload":{"summary":"CPU > 90% on web-3","source":"web-3","severity":"critical"}}'
```

- **Prometheus Alertmanager:** add a webhook receiver with `url: https://opsvorn.example.com/api/v1/integrations/<key>/alertmanager`. Firing alerts trigger and resolved alerts resolve, deduplicated by fingerprint.
- **Grafana:** add a webhook contact point that points at `…/integrations/<key>/grafana`.

## Monitors as code

- **Export:** **Monitors → Export** returns YAML; the API equivalent is `GET /api/v1/monitors/export`.
- **Import:** **Monitors → Import**, or `POST /api/v1/monitors/import` with `{ "yaml": "...", "dryRun": true }`.
- Monitors are matched by name, and services and channels are referenced by name. The YAML can live in git and be applied from CI.

## API

Everything the UI does goes through the JSON API under `/api/v1`. To get a key, go to **Profile → API keys → Create API key** and copy the `vgl_…` value:

```bash
curl -H "Authorization: Bearer vgl_..." https://opsvorn.example.com/api/v1/monitors
curl -H "Authorization: Bearer vgl_..." -X POST https://opsvorn.example.com/api/v1/alerts/<id>/ack
```

| Area | Endpoints |
|---|---|
| Monitors | `GET/POST /monitors`, `GET/PATCH/DELETE /monitors/:id`, `/monitors/:id/{pause,resume,run,results,events,timeseries}`, `/monitors/{test,bulk,export,import}` |
| Alerts | `GET/POST /alerts`, `/alerts/:id/{ack,resolve,escalate,note}`, `/alerts/bulk`, `/alerts/stats` |
| On-call | `/services`, `/escalation-policies`, `/schedules`, `/schedules/:id/{shifts,overrides,ical-url}`, `/oncall`, `/oncall/import/{preview,apply}` |
| People | `/users`, `/users/:id/{contact-methods,notification-rules}`, `/api-keys`, `/auth/*` |
| Comms | `/channels`, `/providers`, `/status-pages`, `/incidents`, `/maintenance`, `/slos` |
| System | `/overview`, `/stream` (server-sent events), `/metrics`, `/settings`, `/system`, `/audit`, `/locations` |
| Public | `/public/status-pages/:slug`, `/badge/:monitorId/{status,uptime}.svg`, `/ical/:token`, `/hb/:token`, `/integrations/:key/*`, `/healthz` |

API keys never bypass role checks. A key works with the lower of its own role and its owner's current role.

## Running in production

- **Database:** use Postgres 14+ (`DATABASE_URL=postgres://…`). Migrations run automatically at startup.
- **Several instances:**
  - Point them all at the same Postgres and give them the same `VIGIL_SECRET`.
  - One instance becomes the leader through `pg_try_advisory_lock` and runs the engine. If it stops, another instance takes over within about 15 seconds.
  - Every instance serves the UI and API, but runner traffic (`/api/v1/runner/*`) has to reach the leader, because the runner job queue lives in its memory. Followers answer those requests with 503, and the runner retries every second.
  - For a steady setup, route `/api/v1/runner/` to a backend pool health-checked with `GET /api/v1/health?leader=1`, which returns 200 only on the leader.
  - PGlite is single-process only.
- **Reverse proxy:** terminate TLS in front of Opsvorn and set `VIGIL_BASE_URL` to the public HTTPS URL. CSRF protection compares the `Origin` header with `X-Forwarded-Host` when the proxy sends it, and with `Host` otherwise.
- **Docker:** the image contains the UI, the API, headless Chromium for browser checks and `ping`.

  ```bash
  cp .env.example .env   # set VIGIL_BASE_URL, VIGIL_SECRET and POSTGRES_PASSWORD
  docker compose up -d   # Opsvorn + Postgres 16 on http://localhost:3000
  ```

  Without Postgres, the embedded database lives in the `/data` volume:

  ```bash
  docker build -t vigil .
  docker run -d -p 3000:3000 -v vigil-data:/data -e VIGIL_BASE_URL=https://opsvorn.example.com vigil
  ```

- **Monitoring Opsvorn itself:**
  - Scrape `/api/v1/metrics` for `vigil_monitor_up`, check latency, open alerts and notification failures.
  - Probe `/healthz`.
  - Use a heartbeat monitor on a *second* Opsvorn, or any external cron monitor, as a dead-man's switch.

## Development

```
apps/
  server/            Fastify API, engine, checks, notification providers, runner agent
    src/api/         HTTP routes (one module per area)
    src/engine/      scheduler, evaluator, alerts, escalation, on-call, dispatcher, SLOs, maintenance
    src/checks/      http, tcp, dns, ping, tls, api, browser (Playwright in a child process)
    src/notify/      notification providers and message templates
    src/runner/      remote runner agent + server-side job queue
    drizzle/         SQL migrations
    test/            vitest suites
    scripts/smoke.ts end-to-end smoke test against a live server
    scripts/demo.ts  `pnpm demo`: an in-memory workspace with sample data
  web/               React 19 + Vite + Tailwind UI
docs/                architecture, research notes, roadmap
```

```bash
pnpm typecheck        # all packages
pnpm test             # vitest: unit + API integration tests (in-memory database)
VIGIL_TEST_WORKERS=2 pnpm test   # cap test workers (each boots its own PGlite) on a busy machine
pnpm smoke            # boots a real server and walks the main flows end to end
pnpm demo             # in-memory demo workspace with sample data (see "Try the demo")
DATABASE_URL=postgres://localhost/vigil_smoke pnpm smoke   # same, against Postgres

pnpm --filter @vigil/server db:generate   # after editing src/db/schema.ts
```

Use only a fresh, disposable database for smoke tests; they create an owner account and test resources. With `DATABASE_URL` unset, the smoke test uses in-memory PGlite. For the local launch flows, including simulated Twilio voice delivery:

```sh
cd apps/server
DATABASE_URL='' VIGIL_TEST_WORKERS=2 pnpm exec vitest run test/qa-flows.test.ts test/paging-*.test.ts test/incidents.test.ts test/certs-*.test.ts test/slo-*.test.ts
```

## Security notes

- Passwords are hashed with scrypt.
- Sessions are HMAC-signed, httpOnly, SameSite=Lax cookies. Changing a password signs out every other session.
- Cookie-authenticated writes are checked for cross-site origin (CSRF). API keys aren't, because browsers never send them automatically.
- Roles can't be escalated: nobody can grant a role above their own, only owners can change owners, and the last owner can't be demoted.
- Ack links are signed, expire, and act only on POST.
- Twilio webhooks are verified with Twilio's request signature, which is computed against `VIGIL_BASE_URL`.
- Browser *scripts* are admin-only. Steps-mode browser checks are available to responders.
- Case connectors, workflow HTTP steps and RPA HTTP steps never call cloud metadata or link-local addresses, however the address is spelled or resolved. `VIGIL_OUTBOUND_PRIVATE=deny` keeps them off private networks too. Uptime checks, synthetics and load tests can still target any address, by design.
- Only admins can read channel configuration. Secret fields such as bot tokens, API keys and signing secrets are masked in API responses even for admins. Monitor request headers are hidden from viewers.

## Known limitations

- **SSRF:** HTTP, API and browser checks can reach anything the server can reach, including internal addresses and cloud metadata endpoints. That's useful for internal monitoring, but only give responder access to people you trust, or run checks on a runner in a restricted network.
- **Runner queue:**
  - The queue lives in memory on the leader, so with several instances, runner traffic has to reach the leader (see [Several instances](#running-in-production)).
  - If the leader restarts or fails over, queued runner jobs are dropped and enqueued again at the monitor's next interval.
  - If a runner dies while holding a job, that monitor isn't checked from that location again until the job's lease expires.
- **Runner health:** there's no alert yet when a runner goes offline. Its last-seen time is shown on the Locations page, and monitors that depend on it ignore its stale results.
- **New heartbeats** stay `pending` until their first ping arrives.
- **Email** is the default contact method, so it fails ("SMTP not configured") until you configure SMTP in Settings.
- **Secrets at rest:** channel tokens, monitor credentials and the SMTP and Twilio settings are stored unencrypted in the database. They're masked in the API, but protect database access and backups accordingly.
- **Client and integration scope:** push uses the installed web app, not native mobile apps. [Two-factor sign-in and OIDC SSO](docs/platform.md) and [Slack interactions](docs/paging.md) are available, but external identity and delivery providers require separate configuration and live testing.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): components, engine loops, the alert lifecycle, the runner protocol and the data model.
- [docs/RESEARCH.md](docs/RESEARCH.md): what we learned from the Uptime Kuma and GoAlert sources, and what Opsvorn does differently.
- [docs/ROADMAP.md](docs/ROADMAP.md): original priorities, not a list of supported launch features.

## Acknowledgements

Opsvorn's design was informed by studying [Uptime Kuma](https://github.com/louislam/uptime-kuma) (MIT) and [GoAlert](https://github.com/target/goalert) (Apache-2.0). Opsvorn is an independent implementation and contains no code from either project.
