<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/web/public/opsvorn-dark.svg">
  <img alt="Opsvorn" width="224" src="apps/web/public/opsvorn-light.svg">
</picture>

# Open-source observability and incident response

Opsvorn shows you what your systems are doing, tells the right person when they break, and helps them fix it. Metrics, logs, traces, uptime checks, on-call, incidents and status pages are in one place, on your own servers.

Everything is free under the [Apache License 2.0](LICENSE). There are no paid editions and no limits, and Opsvorn sends nothing home.

[Try the demo](https://opsvorn.com/demo) · [Install](docs/self-hosting.md) · [Guides](https://opsvorn.com/docs) · [Documentation](docs/README.md) · [Get help](#help)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img alt="The Opsvorn overview with open alerts, monitors and who is on call" src="docs/images/overview-light.png">
</picture>

## Start

With Docker, on your own server:

```bash
mkdir opsvorn && cd opsvorn
curl -fsSLO https://github.com/adeshinabtm/opsvorn/releases/latest/download/docker-compose.yml
cat > .env <<EOT
OPSVORN_BASE_URL=http://localhost:3000
OPSVORN_SECRET=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
EOT
docker compose up -d
```

Open http://localhost:3000 and create the first account. The [installation guide](docs/self-hosting.md) covers Kubernetes, HTTPS, email, backups and upgrades.

To look around first, run a workspace full of sample data from the source code. You need Node.js 20.19 or later and pnpm 10:

```bash
git clone https://github.com/adeshinabtm/opsvorn.git && cd opsvorn
pnpm install && pnpm build && pnpm demo   # sign in as demo@example.com / opsvorn-demo
```

Then follow [First steps](docs/getting-started.md): a check that pages you, and telemetry from your first host.

## What it does

| | |
|---|---|
| **Collect** | [Opsvorn Agent](docs/telemetry/ingest.md#opsvorn-agent) for hosts and containers, [Kubernetes](docs/ingest/kubernetes.md), [AWS](docs/ingest/aws.md), [Azure](docs/ingest/azure.md), [Google Cloud](docs/ingest/gcp.md), OpenTelemetry, Prometheus, and SDKs for [Node.js](docs/ingest/sdk-node.md) and [Python](docs/ingest/sdk-python.md) |
| **Observe** | [Metrics](docs/telemetry/metrics.md), [logs](docs/telemetry/logs.md), [events](docs/telemetry/events.md), [dashboards](docs/telemetry/dashboards.md), [notebooks](docs/notebooks.md) and [SQL over your telemetry](docs/data-explorer.md) |
| **Trace** | [APM](docs/telemetry/apm.md), [error tracking](docs/error-tracking.md), [profiling](docs/telemetry/profiling.md), [live debugger](docs/live-debugger.md), [databases](docs/telemetry/dbm.md), [real users](docs/telemetry/rum.md) with [session replay](docs/telemetry/replay.md), [mobile apps](docs/mobile.md) and [LLM apps](docs/telemetry/llm.md) |
| **Check** | [Uptime checks](docs/monitor-types.md) for HTTP, DNS, TLS, databases and more, [API, browser and mobile app tests](docs/synthetics.md), [certificates](docs/certificates.md), [load tests](docs/load-testing.md) and heartbeats for cron jobs, from [your own locations](docs/runners.md) too |
| **Alert** | [Monitors on metrics, logs, events, traces and more](docs/telemetry/monitors.md), [SLOs with burn-rate alerts](docs/slos.md), [anomalies and root causes](docs/telemetry/insights.md) |
| **Respond** | [On-call schedules](docs/on-call.md), [escalation and paging](docs/paging.md) by push, SMS, voice and email, [Slack, Teams and other channels](docs/notification-channels.md), [incidents](docs/incidents.md), [cases](docs/cases.md) and [status pages](docs/status-pages.md) |
| **Secure** | [SIEM](docs/security/siem.md), [programs and files of your machines](docs/security/workload.md), [app and API security](docs/security/appsec.md), [cloud configuration](docs/cloud-security.md), [code scanning](docs/code-security.md) and [sensitive data](docs/telemetry/pipelines.md) |
| **Automate** | [Workflows](docs/workflows.md), [apps](docs/app-builder.md), [bots](docs/rpa.md), [configuration as code](docs/config-as-code.md), [an assistant](docs/assistant.md) that uses your own model key, and [plugins](docs/plugins.md) |
| **Plan** | [Cloud cost](docs/telemetry/cost.md), [rightsizing](docs/optimization.md), [CI](docs/telemetry/ci.md), [quality gates](docs/quality-gates.md), [delivery metrics](docs/telemetry/delivery.md), [feature flags](docs/feature-flags.md) and [chaos experiments](docs/chaos.md) |

## Coming from another tool

Keep the agents, SDKs and integrations you have and point them at Opsvorn while you compare.

| You use | Opsvorn takes |
|---|---|
| Datadog | [The Agent, tracing libraries, StatsD and the metrics, logs and events APIs](docs/ingest/datadog-apm.md), [dashboards, monitors and synthetic tests](docs/migrating.md#datadog), on-call setup |
| Dynatrace | The [OpenTelemetry](docs/telemetry/ingest.md) data you send there, [alerts, dashboards and synthetic monitors](docs/migrating.md#dynatrace) |
| New Relic | The [OpenTelemetry](docs/telemetry/ingest.md) data you send there, [alert conditions, dashboards and synthetic monitors](docs/migrating.md#new-relic) |
| Splunk | [HTTP Event Collector](docs/ingest/splunk-hec.md) and [syslog](docs/ingest/syslog.md), [alerts and dashboards](docs/migrating.md#splunk) |
| Prometheus, Grafana, Loki | [Remote write, scraping, Loki push](docs/telemetry/ingest.md#prometheus-remote-write), Alertmanager and Grafana webhooks, [dashboards and alert rules](docs/migrating.md) |
| Elastic, InfluxDB, Graphite | [Bulk API](docs/ingest/elasticsearch.md), [line protocol](docs/ingest/influxdb.md) and [plaintext](docs/ingest/graphite.md) |
| PagerDuty, Opsgenie | [Schedules, escalation and teams](docs/on-call.md#import-an-on-call-setup), and the Events API v2, so tools that send to PagerDuty need only a new address |
| Uptime Kuma | [Monitors](docs/monitor-types.md#importing-from-uptime-kuma) |

**Migrate to Opsvorn** in the app walks through a move with a preview before anything is saved. [Moving from another tool](docs/migrating.md) lists what is converted.

## Good to know

- Opsvorn is one server and one PostgreSQL database. That is simple to run, and it suits teams that send up to about a hundred gigabytes a month ([measurements](docs/self-hosting.md#sizing-and-retention)). For petabytes, use a tool built for that.
- SMS and phone calls go through your own Twilio account, and email through your own SMTP server.
- Opsvorn is young. Read [known limitations](docs/self-hosting.md#known-limitations) before you rely on it alone.

## Help

Search or open an [issue](https://github.com/adeshinabtm/opsvorn/issues) for bugs and ideas. Report security problems [privately](SECURITY.md).

Opsvorn is made by **[Cloudvorn](https://www.cloudvorn.com)**, a site reliability, DevOps and cloud platform consultancy. If you want experienced engineers to install it, move you from another tool, or improve your on-call and reliability, [book a free 30-minute call](https://www.cloudvorn.com/book) or [send a message](https://www.cloudvorn.com/contact).

## Contribute

Fixes, integrations and better docs are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup and [ARCHITECTURE.md](docs/ARCHITECTURE.md) how the parts fit together.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Cloudvorn. The Opsvorn name and logo are trademarks of Cloudvorn; see [NOTICE](NOTICE). Every build lists the software it includes in `apps/web/dist/third-party-notices.txt`, which your server also shows at `/third-party-notices.txt`.

The design learned from [Uptime Kuma](https://github.com/louislam/uptime-kuma) and [GoAlert](https://github.com/target/goalert). Opsvorn contains no code from either.
