# Documentation

New here? Start with [First steps](getting-started.md), then [Self-hosting](self-hosting.md) before you put Opsvorn into production. You can also look around in the [live demo](https://opsvorn.com/demo) without installing anything.

## Install and run

- [First steps](getting-started.md): from an empty workspace to a check that pages you
- [Self-hosting](self-hosting.md): Docker, Kubernetes, HTTPS, backups, upgrades, sizing and all settings
- [Private locations and runners](runners.md): checks from other regions and private networks
- [Identity, access and audit](platform.md): roles, teams, single sign-on, SCIM, two-factor sign-in and the audit trail
- [Several organizations on one server](../deploy/hosted/README.md): for hosting Opsvorn for others
- [Usage and metering](usage-and-metering.md): how much each source sends, budgets and quotas

## Collect telemetry

- [Telemetry intake](telemetry/ingest.md): the Opsvorn Agent, OpenTelemetry, Prometheus and every other format
- **Cloud and platforms:** [AWS](ingest/aws.md), [Azure](ingest/azure.md), [Google Cloud](ingest/gcp.md), [Kubernetes](ingest/kubernetes.md), [Heroku, Vercel, Netlify and Cloudflare](ingest/platforms.md)
- **Libraries:** [Node.js SDK](ingest/sdk-node.md), [Python SDK](ingest/sdk-python.md), [Datadog tracing libraries](ingest/datadog-apm.md), [OTLP over gRPC](ingest/otlp-grpc.md), [mobile apps](mobile.md)
- **Log and metric shippers:** [Fluent Bit and Fluentd](ingest/fluent.md), [syslog](ingest/syslog.md), [Elasticsearch bulk API](ingest/elasticsearch.md), [Splunk HTTP Event Collector](ingest/splunk-hec.md), [InfluxDB and Telegraf](ingest/influxdb.md), [Graphite](ingest/graphite.md)
- **Dev tools:** [source control, CI and feature flags](ingest/devtools.md)
- **Control the volume:** [sampling](ingest/sampling.md), [pipelines, archives and sensitive data](telemetry/pipelines.md), [generated metrics](generated-metrics.md), [fleet automation](fleet.md)
- [Integrations catalog](integrations.md)

## See what is going on

- [Dashboards](telemetry/dashboards.md), [sharing them](dashboard-sharing.md) and [notebooks](notebooks.md)
- [Metrics](telemetry/metrics.md), [logs](telemetry/logs.md), [traces and services](telemetry/apm.md), [change events](telemetry/events.md) and [SQL over all of it](data-explorer.md)
- [Error tracking](error-tracking.md), [continuous profiler](telemetry/profiling.md), [live debugger](live-debugger.md) and [insights](telemetry/insights.md)
- **Infrastructure:** [hosts and containers](telemetry/infrastructure.md), [network](telemetry/network.md), [databases](telemetry/dbm.md), [data streams](data-streams.md), [data pipelines](data-observability.md), [GPUs](gpu-monitoring.md), [cloud map](cloud-map.md)
- **Users:** [real user monitoring](telemetry/rum.md), [session replay](telemetry/replay.md), [product analytics](product-analytics.md)
- **Cost:** [cloud cost](telemetry/cost.md), [rightsizing](optimization.md)
- [Software catalog and scorecards](telemetry/catalog.md)
- [LLM observability](telemetry/llm.md)

## Test and check

- [Monitor types](monitor-types.md): websites, APIs, databases, certificates, scheduled jobs and more
- [Query monitors](telemetry/monitors.md): alerts on metrics, logs, events, traces and errors
- [Synthetic testing](synthetics.md) (API, browser and [mobile app tests](synthetics.md#mobile-app-tests)), [load testing](load-testing.md) and [chaos engineering](chaos.md)
- [Certificates and domains](certificates.md)
- [SLOs](slos.md)

## Respond

- [On-call](on-call.md), [routing and paging](paging.md) and [notification channels](notification-channels.md)
- [Event correlation](event-correlation.md): one page for one problem, across services
- [Incidents](incidents.md), [status pages](status-pages.md) and [cases](cases.md)
- [Workflows](workflows.md), [App Builder](app-builder.md) and [bots](rpa.md)
- [AI assistant](assistant.md) and [Autofix](autofix.md)

## Ship safely

- [CI visibility](telemetry/ci.md), [quality gates and code coverage](quality-gates.md), [deployments and DORA metrics](telemetry/delivery.md), [feature flags](feature-flags.md)
- [Code security](code-security.md), [application security](security/appsec.md), [cloud security](cloud-security.md), [Cloud SIEM](security/siem.md), [workload protection](security/workload.md)

## Automate and extend

- [API](api.md): keys, reference, and alerts from other tools
- [Configuration as code](config-as-code.md)
- [Moving from another tool](migrating.md): dashboards, alert rules, monitors and on-call setups
- [Plugins](plugins.md)
- [Search and navigation](search-and-navigation.md)

## Work on Opsvorn

- [Architecture](ARCHITECTURE.md)
- [Contributing](../CONTRIBUTING.md)
- [The web demo](web-demo.md)
- [Quality checks](qa.md)
