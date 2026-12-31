import { AZURE_GUIDES } from './cloud/azure/guides';
import { GCP_GUIDES } from './cloud/gcp/guides';
import type { IntakeSetup, IntakeSource } from '@shared/intake';
import type { TelemetrySignal } from '@shared/telemetry';
import { Boxes, Cpu, Dog, Flame, FlameKindling, Gauge, Radar, ScrollText, SquareTerminal, Telescope, Waypoints } from 'lucide-react';
import { Syringe } from 'lucide-react';
import * as k8sInstall from '../infrastructure/kubernetes/install';
import { Container, Lambda, ShipWheel } from 'lucide-react';
import type { ReactNode } from 'react';
import { linuxCommandWith } from '../agent/install';
import { otelLogs, SHIPPERS_GUIDES } from './guides-shippers';
import { DEVTOOLS_GUIDES } from './devtools/guides';

export const KEY_PLACEHOLDER = '<YOUR_INGEST_KEY>';

export interface Snippet {
  /** Short tab label. */
  label: string;
  hint?: string;
  code: string;
}

export interface GuideContext {
  /** Public base URL without a trailing slash. */
  base: string;
  /** Ingest key (a freshly created token, or KEY_PLACEHOLDER). */
  key: string;
  setup: IntakeSetup;
}

/** Sections of the source picker on the Get started page, in display order. */
export const GUIDE_GROUPS = [
  { id: 'apps', label: 'Applications and SDKs' },
  { id: 'collectors', label: 'Agents and collectors' },
  { id: 'metrics', label: 'Metrics protocols' },
  { id: 'logs', label: 'Log shippers' },
  { id: 'api', label: 'APIs and webhooks' },
  { id: 'compatibility', label: 'Already using another tool?' },
] as const;
export type GuideGroup = Exclude<(typeof GUIDE_GROUPS)[number]['id'], 'compatibility'>;

export interface SourceGuide {
  id: string;
  group: GuideGroup;
  /** Existing tools are shown after the recommended setup choices. */
  compatibility?: boolean;
  label: string;
  tagline: string;
  icon: ReactNode;
  signals: TelemetrySignal[];
  /** Usage source this integration reports as. */
  source: IntakeSource;
  /** False when the integration does not authenticate with an ingest key. */
  usesIngestKey: boolean;
  /** Set when the source sends to the Opsvorn Agent: the agent settings (NAME=value) it needs. */
  agent?: string[];
  /** Another page where the setup starts. */
  start?: { title: string; label: string; to: string; hint: string; /** Shown instead to people who cannot do it. */ askAdmin?: string };
  intro: string;
  notes?: (c: GuideContext) => string[];
  endpoints: (c: GuideContext) => Array<{ label: string; url: string }>;
  snippets: (c: GuideContext) => Snippet[];
}

export function sourceGuideGroups(guides: SourceGuide[]) {
  return GUIDE_GROUPS.map((group) => ({
    ...group,
    items: guides.filter((guide) => group.id === 'compatibility' ? guide.compatibility : !guide.compatibility && guide.group === group.id),
  })).filter((group) => group.items.length);
}

const url = (c: GuideContext, path: string) => `${c.base}${path}`;

function hostPort(base: string): { host: string; port: number; tls: boolean } {
  try {
    const u = new URL(base);
    const tls = u.protocol === 'https:';
    return {
      host: u.hostname,
      port: u.port ? Number(u.port) : tls ? 443 : 80,
      tls,
    };
  } catch {
    return { host: 'opsvorn.example.com', port: 443, tls: true };
  }
}

const pipeline = (name: string) => `    ${name}:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp/opsvorn]`;

const otelService = (c: GuideContext): Snippet => ({
  label: 'OpenTelemetry SDK',
  code: `export OTEL_SERVICE_NAME="checkout"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.0.0"
export OTEL_EXPORTER_OTLP_ENDPOINT="${c.base}"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="x-opsvorn-key=${c.key}"
export OTEL_TRACES_EXPORTER="otlp"
export OTEL_METRICS_EXPORTER="otlp"
export OTEL_LOGS_EXPORTER="otlp"`,
});

const nativeProfile = (c: GuideContext): Snippet => ({
  label: 'Opsvorn profile API',
  hint: 'For native pprof uploads; OpenTelemetry traces link to profiles by span id.',
  code: `curl -X POST "${url(c, '/v1/profiles')}?service=checkout&env=production&version=1.0.0" \\
  -H "Authorization: Bearer ${c.key}" \\
  --data-binary @cpu.pb.gz`,
});

export const GUIDES: SourceGuide[] = [
  {
    id: 'otel-collector',
    group: 'collectors',
    label: 'OpenTelemetry Collector',
    tagline: 'Forward OTLP from any collector',
    icon: <Telescope />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Point an otlphttp exporter at Opsvorn. Applications keep sending OTLP to the collector on :4317/:4318; the collector batches, compresses and forwards metrics, logs and traces.',
    notes: () => [
      'Cumulative counters and histograms are converted to deltas per series, so no extra processors are needed.',
      'Resource attributes map to Opsvorn fields: service.name → service, host.name → host, deployment.environment.name → env.',
    ],
    endpoints: (c) => [
      { label: 'Exporter endpoint', url: c.base },
      { label: 'Traces', url: url(c, c.setup.endpoints.otlpTraces) },
      { label: 'Metrics', url: url(c, c.setup.endpoints.otlpMetrics) },
      { label: 'Logs', url: url(c, c.setup.endpoints.otlpLogs) },
    ],
    snippets: (c) => [
      {
        label: 'otel-collector.yaml',
        code: `receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318

processors:
  batch: {}

exporters:
  otlphttp/opsvorn:
    endpoint: ${c.base}
    headers:
      Authorization: "Bearer ${c.key}"
    compression: gzip

service:
  pipelines:
${pipeline('traces')}
${pipeline('metrics')}
${pipeline('logs')}`,
      },
      {
        label: 'Docker',
        code: `docker run -d --name otelcol -p 4317:4317 -p 4318:4318 \\
  -v "$(pwd)/otel-collector.yaml:/etc/otelcol-contrib/config.yaml" \\
  otel/opentelemetry-collector-contrib:latest`,
      },
      {
        label: 'Host metrics',
        hint: 'Optional: add hostmetrics to the receivers of the metrics pipeline and resourcedetection to its processors.',
        code: `receivers:
  hostmetrics:
    collection_interval: 30s
    scrapers:
      cpu: {}
      memory: {}
      load: {}
      disk: {}
      filesystem: {}
      network: {}

processors:
  resourcedetection:
    detectors: [env, system]`,
      },
    ],
  },
  {
    id: 'otel-sdk',
    group: 'apps',
    label: 'OpenTelemetry SDK',
    tagline: 'Send straight from your services',
    icon: <Boxes />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Every OpenTelemetry SDK reads the standard OTEL_* environment variables. Set them on your service and run it with auto-instrumentation — no code changes needed.',
    notes: (c) => [
      'Both http/protobuf and http/json are accepted, with or without gzip.',
      c.setup.corsOrigins.length
        ? `Browser SDKs may send directly from: ${c.setup.corsOrigins.join(', ')}.`
        : 'To send from an OpenTelemetry SDK in the browser, an admin first adds your site under Browser origins on the Ingest keys page.',
    ],
    endpoints: (c) => [
      { label: 'OTLP endpoint', url: c.base },
      { label: 'Traces', url: url(c, c.setup.endpoints.otlpTraces) },
      { label: 'Metrics', url: url(c, c.setup.endpoints.otlpMetrics) },
      { label: 'Logs', url: url(c, c.setup.endpoints.otlpLogs) },
    ],
    snippets: (c) => [
      { ...otelService(c), label: 'Environment' },
      {
        label: 'Auto-instrumentation',
        code: `# Node.js
npm install --save @opentelemetry/api @opentelemetry/auto-instrumentations-node
node --require @opentelemetry/auto-instrumentations-node/register app.js

# Python
pip install opentelemetry-distro opentelemetry-exporter-otlp
opentelemetry-bootstrap -a install
opentelemetry-instrument python app.py

# Java (opentelemetry-javaagent.jar from the OpenTelemetry Java releases)
java -javaagent:./opentelemetry-javaagent.jar -jar app.jar`,
      },
    ],
  },
  {
    id: 'datadog-agent',
    group: 'collectors',
    compatibility: true,
    label: 'Datadog Agent',
    tagline: 'Reuse existing Agents and DogStatsD',
    icon: <Dog />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'datadog',
    usesIngestKey: true,
    intro:
      'Use the Opsvorn Agent or OpenTelemetry for new hosts. Opsvorn also speaks the Datadog intake APIs, so existing Agents and integrations can report to it: set the API key to an Opsvorn ingest key and point the intake URLs at Opsvorn.',
    notes: () => [
      'Metrics, service checks, logs and traces are stored, and the host appears under Infrastructure after the Agent’s first metadata report.',
      'To keep reporting to Datadog at the same time, use the “Datadog dual shipping” guide.',
      'Keep the compression settings of the configuration as they are shown.',
    ],
    endpoints: (c) => [
      { label: 'Metrics (dd_url)', url: c.base },
      { label: 'Series v2', url: url(c, c.setup.endpoints.datadogSeriesV2) },
      { label: 'Logs', url: url(c, c.setup.endpoints.datadogLogs) },
      {
        label: 'Key validation',
        url: url(c, c.setup.endpoints.datadogValidate),
      },
    ],
    snippets: (c) => {
      const { host, port, tls } = hostPort(c.base);
      return [
        { label: 'Opsvorn Agent', hint: 'Recommended for new Linux hosts.', code: linuxCommandWith(c.base, c.key, []) },
        {
          label: 'datadog.yaml',
          hint: 'Usually /etc/datadog-agent/datadog.yaml; restart the Agent afterwards.',
          code: `api_key: ${c.key}
dd_url: ${c.base}
serializer_compressor_kind: zlib

logs_enabled: true
logs_config:
  force_use_http: true
  logs_dd_url: ${host}:${port}
  logs_no_ssl: ${tls ? 'false' : 'true'}
  compression_kind: gzip

apm_config:
  enabled: true
  apm_dd_url: ${c.base}`,
        },
        {
          label: 'Docker',
          code: `docker run -d --name datadog-agent \\
  -e DD_API_KEY="${c.key}" \\
  -e DD_DD_URL="${c.base}" \\
  -e DD_SERIALIZER_COMPRESSOR_KIND=zlib \\
  -e DD_LOGS_ENABLED=true \\
  -e DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL=true \\
  -e DD_LOGS_CONFIG_FORCE_USE_HTTP=true \\
  -e DD_LOGS_CONFIG_LOGS_DD_URL="${host}:${port}" \\
  -e DD_LOGS_CONFIG_LOGS_NO_SSL=${tls ? 'false' : 'true'} \\
  -e DD_LOGS_CONFIG_COMPRESSION_KIND=gzip \\
  -e DD_APM_ENABLED=true \\
  -e DD_APM_DD_URL="${c.base}" \\
  -v /var/run/docker.sock:/var/run/docker.sock:ro \\
  -v /proc/:/host/proc/:ro \\
  -v /sys/fs/cgroup/:/host/sys/fs/cgroup:ro \\
  gcr.io/datadoghq/agent:7`,
        },
      ];
    },
  },
  {
    id: 'prometheus-remote-write',
    group: 'metrics',
    label: 'Prometheus remote_write',
    tagline: 'Stream from Prometheus or Alloy',
    icon: <Flame />,
    signals: ['metrics'],
    source: 'prometheus',
    usesIngestKey: true,
    intro:
      'Use the Opsvorn Agent for private scrape targets or OpenTelemetry for new instrumentation. To keep an existing Prometheus server, add Opsvorn as a remote_write destination: Prometheus keeps scraping and streams every sample (snappy-compressed protobuf, remote write 1.0).',
    notes: () => [
      'Counters (from metadata, or names ending in _total, _count, _sum and _bucket) are stored as per-interval deltas; everything else as gauges. Native histograms become distributions.',
      'Series labels (job, instance…) become tags. Remote write 2.0 is not supported yet: Prometheus falls back to 1.0 automatically.',
    ],
    endpoints: (c) => [
      {
        label: 'Remote write URL',
        url: url(c, c.setup.endpoints.prometheusRemoteWrite),
      },
    ],
    snippets: (c) => [
      {
        label: 'prometheus.yml',
        code: `remote_write:
  - url: ${url(c, c.setup.endpoints.prometheusRemoteWrite)}
    authorization:
      credentials: ${c.key}`,
      },
      {
        label: 'Grafana Alloy',
        code: `prometheus.remote_write "opsvorn" {
  endpoint {
    url = "${url(c, c.setup.endpoints.prometheusRemoteWrite)}"

    basic_auth {
      username = "opsvorn"
      password = "${c.key}"
    }
  }
}`,
      },
    ],
  },
  {
    id: 'prometheus-scrape',
    group: 'metrics',
    label: 'Prometheus scrape',
    tagline: 'Collect from /metrics endpoints',
    icon: <Radar />,
    signals: ['metrics'],
    source: 'scrape',
    usesIngestKey: true,
    agent: ['OPSVORN_SCRAPE=node=http://127.0.0.1:9100/metrics'],
    start: {
      title: 'Public endpoints: add a scrape target',
      label: 'Open scrape targets',
      to: '/data-sources/scrape',
      hint: 'Only for endpoints reachable from the internet. Opsvorn reads them itself, without an agent.',
      askAdmin: 'Endpoints reachable from the internet need no agent. Ask an administrator to add them as scrape targets.',
    },
    intro:
      'Collect metrics from exporters and /metrics routes in the Prometheus text format. The Opsvorn Agent reads the endpoints in your own network every 30 seconds.',
    notes: () => [
      'OPSVORN_SCRAPE lists up to 50 endpoints, separated by commas: node=http://127.0.0.1:9100/metrics,db=http://10.0.0.12:9187/metrics. The name before the address becomes the job label.',
      'Each endpoint also records up, scrape_duration_seconds and scrape_samples_scraped, so you can alert when it stops answering.',
      'Counters and histograms are stored as the change since the previous reading.',
    ],
    endpoints: (c) => [{ label: 'Scrape targets API', url: `${c.base}/api/v1/telemetry/scrape-targets` }],
    snippets: (c) => [
      {
        label: 'API',
        hint: 'Adds a public endpoint. Uses a personal API key (vgl_…) of an administrator, created under Profile → API keys.',
        code: `curl -X POST "${c.base}/api/v1/telemetry/scrape-targets" \\
  -H "Authorization: Bearer <OPSVORN_API_KEY>" \\
  -H "content-type: application/json" \\
  -d '{
    "name": "status-exporter",
    "url": "https://metrics.example.com/metrics",
    "intervalSeconds": 30,
    "tags": { "env": "production" }
  }'`,
      },
    ],
  },
  {
    id: 'loki',
    group: 'logs',
    compatibility: true,
    label: 'Grafana Alloy / Promtail',
    tagline: 'Ship logs over the Loki push API',
    icon: <ScrollText />,
    signals: ['logs'],
    source: 'loki',
    usesIngestKey: true,
    intro:
      'Use the Opsvorn Agent or OpenTelemetry for new log pipelines. For existing senders, Opsvorn implements the Loki push API (JSON and snappy protobuf), so Alloy, Promtail, Fluent Bit and Vector Loki outputs work unchanged. Authenticate with basic auth: any username, the ingest key as password.',
    notes: () => [
      'Stream labels map to fields: service_name/service/app/job → service, host/hostname/instance/node → host, level/severity/detected_level → status, env/environment → env, source/filename → source; other labels become tags.',
      'Structured metadata and the fields of JSON lines become attributes. Without a level label, the level is detected from the line (level=…, [warn], ERROR…).',
    ],
    endpoints: (c) => [{ label: 'Push URL', url: url(c, c.setup.endpoints.loki) }],
    snippets: (c) => [
      otelLogs(c),
      {
        label: 'Grafana Alloy',
        code: `local.file_match "app" {
  path_targets = [{
    "__path__"     = "/var/log/app/*.log",
    "service_name" = "checkout",
    "env"          = "production",
  }]
}

loki.source.file "app" {
  targets    = local.file_match.app.targets
  forward_to = [loki.write.opsvorn.receiver]
}

loki.write "opsvorn" {
  endpoint {
    url = "${url(c, c.setup.endpoints.loki)}"

    basic_auth {
      username = "opsvorn"
      password = "${c.key}"
    }
  }
}`,
      },
      {
        label: 'promtail.yaml',
        code: `clients:
  - url: ${url(c, c.setup.endpoints.loki)}
    basic_auth:
      username: opsvorn
      password: ${c.key}

scrape_configs:
  - job_name: app
    static_configs:
      - targets: [localhost]
        labels:
          service_name: checkout
          env: production
          __path__: /var/log/app/*.log`,
      },
    ],
  },
  {
    id: 'zipkin',
    group: 'apps',
    compatibility: true,
    label: 'Zipkin',
    tagline: 'Zipkin v2 spans, JSON or protobuf',
    icon: <Waypoints />,
    signals: ['spans'],
    source: 'zipkin',
    usesIngestKey: true,
    intro:
      'Use OpenTelemetry for new applications. For existing Zipkin reporters (Brave, Spring Boot, zipkin-go, Envoy…), point them at Opsvorn’s Zipkin v2 endpoint (JSON or proto3). 64-bit trace ids are widened to 128 bits; the error tag marks the span as failed.',
    notes: (c) => [
      'The server half of a shared span (B3 single-span RPCs) gets its own id, parented to the client half, so both appear in the trace.',
      `Reporters that cannot set headers may pass the key in the URL (${url(c, c.setup.endpoints.zipkin)}?api-key=…); prefer a header where possible — URLs end up in proxy logs.`,
    ],
    endpoints: (c) => [
      { label: 'Spans', url: url(c, c.setup.endpoints.zipkin) },
      { label: 'Alternative path', url: `${c.base}/zipkin/api/v2/spans` },
    ],
    snippets: (c) => [
      otelService(c),
      {
        label: 'Spring Boot',
        hint: 'application.properties',
        code: `management.tracing.sampling.probability=1.0
management.zipkin.tracing.endpoint=${url(c, c.setup.endpoints.zipkin)}?api-key=${c.key}`,
      },
      {
        label: 'curl',
        code: `curl -X POST "${url(c, c.setup.endpoints.zipkin)}" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: application/json" \\
  -d '[{
    "traceId": "5af7183fb1d4cf5f",
    "id": "6b221d5bc9e6496c",
    "name": "get /api/orders",
    "kind": "SERVER",
    "timestamp": '"$(date +%s)"'000000,
    "duration": 21000,
    "localEndpoint": {"serviceName": "frontend"},
    "tags": {"http.method": "GET", "http.status_code": "200"}
  }]'`,
      },
    ],
  },
  {
    id: 'statsd',
    group: 'metrics',
    label: 'StatsD / DogStatsD',
    tagline: 'Fire-and-forget UDP metrics',
    icon: <Gauge />,
    signals: ['metrics'],
    source: 'statsd',
    usesIngestKey: true,
    agent: [],
    intro:
      'Applications send counters, gauges and timers to the Opsvorn Agent on the same machine. It understands DogStatsD tags, sample rates, sets and distributions, adds the host name and forwards everything to your workspace every 10 seconds.',
    notes: () => [
      'StatsD has no authentication, so the agent only accepts packets from its own machine. In a Docker container send to host.docker.internal, and turn on “Receive telemetry from Docker containers” when you install the agent.',
      'If a Datadog Agent or another StatsD server already uses port 8125, install the agent with OPSVORN_STATSD_PORT=8135 and send there.',
      'Events (_e) appear under Events. Service checks (_sc) become <name>.status gauges.',
    ],
    endpoints: () => [{ label: 'UDP address', url: '127.0.0.1:8125' }],
    snippets: () => [
      {
        label: 'Shell',
        code: `echo "checkout.orders:1|c|#env:production,region:eu-west" | nc -u -w1 127.0.0.1 8125
echo "checkout.latency:42|ms|#env:production" | nc -u -w1 127.0.0.1 8125
echo "checkout.queue_depth:17|g" | nc -u -w1 127.0.0.1 8125`,
      },
      {
        label: 'Node.js',
        hint: 'Using the hot-shots client; any StatsD or DogStatsD library works.',
        code: `import StatsD from 'hot-shots';

const statsd = new StatsD({ host: '127.0.0.1', port: 8125, globalTags: ['env:production'] });
statsd.increment('checkout.orders');
statsd.distribution('checkout.latency', 42);`,
      },
      {
        label: 'Python',
        hint: 'Using the datadog package; any StatsD or DogStatsD library works.',
        code: `from datadog import initialize, statsd

initialize(statsd_host='127.0.0.1', statsd_port=8125, statsd_constant_tags=['env:production'])
statsd.increment('checkout.orders')
statsd.distribution('checkout.latency', 42)`,
      },
    ],
  },
  {
    id: 'http',
    group: 'api',
    label: 'HTTP / curl',
    tagline: 'Post JSON from scripts and jobs',
    icon: <SquareTerminal />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Anything that can make an HTTP request can send OpenTelemetry JSON. Pass the ingest key in X-Opsvorn-Key or Authorization: Bearer. The compatible JSON examples are available below for existing scripts.',
    notes: () => [
      'Requests may be gzip- or deflate-compressed (Content-Encoding). OpenTelemetry timestamps are nanoseconds; compatible JSON examples accept seconds, milliseconds or ISO 8601.',
      'Compatible JSON reports under its own import source in usage, not OpenTelemetry.',
    ],
    endpoints: (c) => [
      { label: 'OpenTelemetry logs', url: url(c, c.setup.endpoints.otlpLogs) },
      { label: 'OpenTelemetry metrics', url: url(c, c.setup.endpoints.otlpMetrics) },
      { label: 'OpenTelemetry traces', url: url(c, c.setup.endpoints.otlpTraces) },
      { label: 'Compatible JSON logs', url: url(c, c.setup.endpoints.datadogLogs) },
      { label: 'Compatible JSON metrics', url: url(c, c.setup.endpoints.datadogSeriesV1) },
    ],
    snippets: (c) => [
      {
        label: 'Logs',
        code: `curl -X POST "${url(c, c.setup.endpoints.otlpLogs)}" \\
  -H "X-Opsvorn-Key: ${c.key}" \\
  -H "content-type: application/json" \\
  -d '{"resourceLogs":[{
    "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"checkout"}},{"key":"host.name","value":{"stringValue":"web-1"}}]},
    "scopeLogs":[{"logRecords":[{
      "timeUnixNano":"'"$(date +%s)000000000"'","severityText":"INFO","body":{"stringValue":"Order 1042 shipped"}
    }]}]
  }]}'`,
      },
      {
        label: 'Metrics',
        code: `curl -X POST "${url(c, c.setup.endpoints.otlpMetrics)}" \\
  -H "X-Opsvorn-Key: ${c.key}" \\
  -H "content-type: application/json" \\
  -d '{"resourceMetrics":[{
    "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"checkout"}}]},
    "scopeMetrics":[{"metrics":[{
      "name":"checkout.orders","gauge":{"dataPoints":[{"timeUnixNano":"'"$(date +%s)000000000"'","asInt":"3"}]}
    }]}]
  }]}'`,
      },
      {
        label: 'Compatible logs',
        code: `curl -X POST "${url(c, c.setup.endpoints.datadogLogs)}" \\
  -H "DD-API-KEY: ${c.key}" \\
  -H "content-type: application/json" \\
  -d '[{
    "message": "Order 1042 shipped",
    "status": "info",
    "service": "checkout",
    "hostname": "web-1",
    "ddtags": "env:production,team:payments"
  }]'`,
      },
      {
        label: 'Compatible plain-text logs',
        hint: 'One event per line; service, ddsource, ddtags and hostname may be passed as query parameters.',
        code: `printf 'deploy started\\ndeploy finished\\n' | curl -X POST "${url(c, c.setup.endpoints.datadogLogs)}?service=deployer&ddsource=shell" \\
  -H "DD-API-KEY: ${c.key}" \\
  -H "content-type: text/plain" \\
  --data-binary @-`,
      },
      {
        label: 'Compatible metrics',
        code: `curl -X POST "${url(c, c.setup.endpoints.datadogSeriesV1)}" \\
  -H "DD-API-KEY: ${c.key}" \\
  -H "content-type: application/json" \\
  -d '{"series": [{
    "metric": "checkout.orders",
    "type": "count",
    "interval": 10,
    "points": [['"$(date +%s)"', 3]],
    "host": "web-1",
    "tags": ["env:production"]
  }]}'`,
      },
      {
        label: 'Traces',
        hint: 'OTLP/JSON: ids are hex strings, timestamps nanoseconds as strings.',
        code: `start="$(date +%s)000000000"; end="$(( $(date +%s) + 1 ))000000000"
curl -X POST "${url(c, c.setup.endpoints.otlpTraces)}" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: application/json" \\
  -d '{"resourceSpans": [{
    "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "checkout"}}]},
    "scopeSpans": [{"spans": [{
      "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
      "spanId": "00f067aa0ba902b7",
      "name": "POST /orders",
      "kind": 2,
      "startTimeUnixNano": "'"$start"'",
      "endTimeUnixNano": "'"$end"'",
      "status": {"code": 1}
    }]}]
  }]}'`,
      },
    ],
  },

  // ---- profiling guides
  {
    id: 'pyroscope',
    group: 'apps',
    compatibility: true,
    label: 'Pyroscope SDKs',
    tagline: 'Continuous profiling for Go, Python, Ruby and Node.js',
    icon: <FlameKindling />,
    signals: ['profiles'],
    source: 'pyroscope',
    usesIngestKey: true,
    intro:
      'Send native pprof files directly to Opsvorn, or keep an existing Pyroscope SDK: set its server address to Opsvorn and use an ingest key as the basic-auth password. CPU, memory, lock and goroutine profiles show up under Profiler about a minute after the app starts.',
    notes: () => [
      'The basic-auth user name is ignored; only the password (the ingest key) is checked.',
      'The env, version and host tags (or environment, service_version and hostname) become the profile’s environment, version and host, so you can compare releases and hosts. Other tags are kept for filtering.',
      'The .NET and Rust SDKs take the same server address and basic-auth settings.',
      'Java: the Pyroscope Java agent uploads JFR recordings, which Opsvorn doesn’t decode yet. Profile Java services with async-profiler and the “Profile upload API” guide instead.',
    ],
    endpoints: (c) => [
      { label: 'Server address', url: c.base },
      { label: 'Ingest', url: url(c, '/ingest') },
    ],
    snippets: (c) => [
      nativeProfile(c),
      {
        label: 'Go',
        hint: 'Start the profiler at the top of main().',
        code: `// go get github.com/grafana/pyroscope-go
// export OPSVORN_INGEST_KEY="${c.key}"
import (
	"os"
	"runtime"

	"github.com/grafana/pyroscope-go"
)

func main() {
	// Mutex and block profiles need sampling turned on.
	runtime.SetMutexProfileFraction(5)
	runtime.SetBlockProfileRate(5)

	pyroscope.Start(pyroscope.Config{
		ApplicationName:   "checkout",
		ServerAddress:     "${c.base}",
		BasicAuthUser:     "opsvorn",
		BasicAuthPassword: os.Getenv("OPSVORN_INGEST_KEY"),
		Tags:              map[string]string{"env": "production", "version": "1.0.0"},
		ProfileTypes: []pyroscope.ProfileType{
			pyroscope.ProfileCPU,
			pyroscope.ProfileAllocObjects,
			pyroscope.ProfileAllocSpace,
			pyroscope.ProfileInuseObjects,
			pyroscope.ProfileInuseSpace,
			pyroscope.ProfileGoroutines,
			pyroscope.ProfileMutexCount,
			pyroscope.ProfileMutexDuration,
			pyroscope.ProfileBlockCount,
			pyroscope.ProfileBlockDuration,
		},
	})

	// ... the rest of your program
}`,
      },
      {
        label: 'Python',
        code: `# pip install pyroscope-io
# export OPSVORN_INGEST_KEY="${c.key}"
import os
import pyroscope

pyroscope.configure(
    application_name="search",
    server_address="${c.base}",
    basic_auth_username="opsvorn",
    basic_auth_password=os.environ["OPSVORN_INGEST_KEY"],
    tags={"env": "production", "version": "1.0.0"},
)`,
      },
      {
        label: 'Node.js',
        hint: 'Load this before the rest of your app.',
        code: `// npm install @pyroscope/nodejs
// export OPSVORN_INGEST_KEY="${c.key}"
const Pyroscope = require('@pyroscope/nodejs');

Pyroscope.init({
  serverAddress: '${c.base}',
  appName: 'frontend',
  basicAuthUser: 'opsvorn',
  basicAuthPassword: process.env.OPSVORN_INGEST_KEY,
  tags: { env: 'production', version: '1.0.0' },
});
Pyroscope.start();`,
      },
      {
        label: 'Ruby',
        hint: 'In Rails, put this in config/initializers/pyroscope.rb.',
        code: `# Gemfile: gem "pyroscope"
# export OPSVORN_INGEST_KEY="${c.key}"
require "pyroscope"

Pyroscope.configure do |config|
  config.application_name = "billing"
  config.server_address = "${c.base}"
  config.basic_auth_username = "opsvorn"
  config.basic_auth_password = ENV.fetch("OPSVORN_INGEST_KEY")
  config.tags = { "env" => "production", "version" => "1.0.0" }
end`,
      },
    ],
  },
  {
    id: 'datadog-profiler',
    group: 'collectors',
    compatibility: true,
    label: 'Datadog profilers',
    tagline: 'Continuous profiles from dd-trace, through the Agent',
    icon: <Dog />,
    signals: ['profiles'],
    source: 'datadog',
    usesIngestKey: true,
    intro:
      'Send native pprof profiles directly to Opsvorn, or keep an existing Datadog tracing library: it uploads profiles to the local Datadog Agent, which forwards them to its profiling URL. Point that URL at Opsvorn and the Go, Python, Node.js, Ruby, .NET and PHP profilers report here, including code hotspots for each span and endpoint.',
    notes: () => [
      'The Agent forwards profiles from its trace-agent, so apm_config.enabled must be true. The Agent then also sends traces to apm_config.apm_dd_url (Datadog by default). For code hotspots, set it to Opsvorn’s address as well.',
      'profiling_dd_url is used as is, so include the /api/v2/profile path.',
      'DD_SERVICE, DD_ENV and DD_VERSION become the profile’s service, environment and version, and the Agent’s host tags are added to every profile.',
      'dd-trace-java uploads JFR recordings, which Opsvorn doesn’t decode yet; they are skipped with a warning. For Java, use async-profiler with the “Profile upload API” guide.',
    ],
    endpoints: (c) => [{ label: 'profiling_dd_url', url: url(c, '/api/v2/profile') }],
    snippets: (c) => [
      nativeProfile(c),
      {
        label: 'datadog.yaml',
        hint: 'Usually /etc/datadog-agent/datadog.yaml; restart the Agent afterwards.',
        code: `api_key: ${c.key}
apm_config:
  enabled: true
  profiling_dd_url: ${url(c, '/api/v2/profile')}`,
      },
      {
        label: 'Keep Datadog too',
        hint: 'For a migration: the Agent keeps its Datadog API key and sends Opsvorn a copy of every profile.',
        code: `apm_config:
  enabled: true
  profiling_additional_endpoints:
    "${url(c, '/api/v2/profile')}":
      - ${c.key}

# or, as an environment variable:
# DD_APM_PROFILING_ADDITIONAL_ENDPOINTS='{"${url(c, '/api/v2/profile')}": ["${c.key}"]}'`,
      },
      {
        label: 'Environment variables',
        hint: 'For a containerized Agent, plus the settings that turn the profiler on in your app.',
        code: `# Datadog Agent container
DD_API_KEY=${c.key}
DD_APM_ENABLED=true
DD_APM_PROFILING_DD_URL=${url(c, '/api/v2/profile')}

# Your application
DD_PROFILING_ENABLED=true
DD_SERVICE=checkout
DD_ENV=production
DD_VERSION=1.0.0`,
      },
    ],
  },
  {
    id: 'profile-upload',
    group: 'api',
    label: 'Profile upload API',
    tagline: 'Post pprof, folded stacks or V8 CPU profiles',
    icon: <Cpu />,
    signals: ['profiles'],
    source: 'pprof',
    usesIngestKey: true,
    intro:
      'Post one profile file per request: pprof (gzipped or raw) from Go and most profilers, folded stacks from async-profiler, py-spy or the stackcollapse scripts, or a .cpuprofile from Node.js or Chrome DevTools. Query parameters say which service it belongs to.',
    notes: () => [
      'service is required. env, version, host, runtime and tags (key:value,key:value) are optional. start defaults to the time recorded in the profile and duration (milliseconds) to the profile’s own length.',
      'For folded stacks, sampleRate (default 100 Hz) turns sample counts into CPU time, and type sets the profile type (default cpu).',
      'The 202 reply lists what was stored: each profile type with its total, stack and sample counts, plus any warnings.',
    ],
    endpoints: (c) => [{ label: 'Upload', url: url(c, '/v1/profiles') }],
    snippets: (c) => [
      {
        label: 'Go',
        hint: 'From a service that serves net/http/pprof.',
        code: `curl -s "http://localhost:6060/debug/pprof/profile?seconds=30" -o cpu.pb.gz
curl -X POST "${url(c, '/v1/profiles')}?service=checkout&env=production&version=1.0.0&host=$(hostname)" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: application/octet-stream" \\
  --data-binary @cpu.pb.gz`,
      },
      {
        label: 'Java',
        hint: 'async-profiler sampling every 10 ms (100 Hz) for 60 seconds, as folded stacks.',
        code: `asprof -d 60 -e cpu -i 10ms -o collapsed -f cpu.folded <pid>
curl -X POST "${url(c, '/v1/profiles')}?service=order-worker&runtime=java&type=cpu&sampleRate=100&duration=60000" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: text/plain" \\
  --data-binary @cpu.folded`,
      },
      {
        label: 'Python',
        hint: 'py-spy sampling at 100 Hz for 60 seconds, as folded stacks.',
        code: `py-spy record --format raw --rate 100 --duration 60 -o cpu.folded --pid <pid>
curl -X POST "${url(c, '/v1/profiles')}?service=search&runtime=python&type=cpu&sampleRate=100&duration=60000" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: text/plain" \\
  --data-binary @cpu.folded`,
      },
      {
        label: 'Node.js',
        hint: 'Node.js writes the .cpuprofile file when the process exits.',
        code: `node --cpu-prof --cpu-prof-dir=prof app.js
f="$(ls -t prof/*.cpuprofile | head -1)"
curl -X POST "${url(c, '/v1/profiles')}?service=frontend&runtime=node" \\
  -H "Authorization: Bearer ${c.key}" \\
  -H "content-type: application/json" \\
  --data-binary @"$f"`,
      },
    ],
  },

  // Ingestion teams: add your guides directly below your own marker line (keeps merges clean).
  // ---- agent guides
  // ---- gpu guides
  {
    id: 'nvidia-gpus',
    group: 'collectors',
    label: 'NVIDIA GPUs',
    tagline: 'DCGM exporter or nvidia-smi',
    icon: <Cpu />,
    signals: ['metrics'],
    source: 'scrape',
    usesIngestKey: true,
    agent: ['OPSVORN_SCRAPE=dcgm=http://127.0.0.1:9400/metrics'],
    intro:
      'Run NVIDIA’s DCGM exporter on each GPU node and let the Opsvorn Agent read it, or send nvidia-smi output from hosts without DCGM. Either way Opsvorn records gpu.* metrics and keeps a GPU inventory: XID and ECC errors page the on-call, each GPU is attributed to its pod, namespace and team, and idle capacity is priced. It all shows up under GPU monitoring.',
    notes: () => [
      'Install the agent on every GPU node, or on one machine that reaches them all: OPSVORN_SCRAPE=gpu-1=http://10.0.0.21:9400/metrics,gpu-2=http://10.0.0.22:9400/metrics.',
      'The nvidia-smi and opsvorn-gpu tabs need no agent. They send with the ingest key, and the host appears under GPU monitoring after its first sample.',
      'Already running Prometheus with the chart’s ServiceMonitor? Remote-write the DCGM_FI_* series to Opsvorn instead; they are recognized the same way.',
      'A GPU’s team comes from a team or owner pod label, the x-opsvorn-tags header, or the namespace → team map in GPU settings.',
    ],
    endpoints: (c) => [
      { label: 'nvidia-smi intake', url: `${c.base}/api/v1/gpu/intake/nvidia-smi` },
      { label: 'Processes intake', url: `${c.base}/api/v1/gpu/intake/nvidia-smi-apps` },
      { label: 'Kernel log intake', url: `${c.base}/api/v1/gpu/intake/kernel-log` },
    ],
    snippets: (c) => [
      {
        label: 'Kubernetes',
        hint: 'values.yaml for NVIDIA’s dcgm-exporter Helm chart. Then list http://<node-ip>:9400/metrics of each GPU node in OPSVORN_SCRAPE.',
        code: `# helm repo add gpu-helm-charts https://nvidia.github.io/dcgm-exporter/helm-charts
# helm install dcgm-exporter gpu-helm-charts/dcgm-exporter -n gpu-monitoring --create-namespace -f values.yaml
# Profiling counters (SM, tensor and DRAM activity) feed the underused-GPU and straggler views.
arguments: ["-f", "/etc/dcgm-exporter/dcp-metrics-included.csv"]
# Serve :9400 on every node's IP, so each node is one target.
hostNetwork: true
service:
  port: 9400
serviceMonitor:
  enabled: false
kubernetes:
  # Copy pod labels (team, job…) onto GPU metrics; pod, namespace and container are added anyway.
  enablePodLabels: true`,
      },
      {
        label: 'Docker',
        hint: 'One exporter per GPU host. Pick a current image tag from NVIDIA NGC (nvcr.io/nvidia/k8s/dcgm-exporter).',
        code: `docker run -d --name dcgm-exporter --restart unless-stopped \\
  --gpus all --cap-add SYS_ADMIN -p 9400:9400 \\
  nvcr.io/nvidia/k8s/dcgm-exporter:<tag> \\
  -f /etc/dcgm-exporter/dcp-metrics-included.csv

# Every GPU should be listed:
curl -s localhost:9400/metrics | grep DCGM_FI_DEV_GPU_UTIL`,
      },
      {
        label: 'nvidia-smi',
        hint: 'For hosts and VMs without DCGM. Post the output of exactly these two queries every 30 seconds; x-opsvorn-tags (optional) attributes the GPUs to a team or training job.',
        code: `#!/bin/sh
OPSVORN_URL="${c.base}"
OPSVORN_KEY="${c.key}"
while true; do
  nvidia-smi --query-gpu=timestamp,uuid,index,name,pci.bus_id,driver_version,utilization.gpu,utilization.memory,memory.total,memory.used,temperature.gpu,power.draw,power.limit,clocks.sm,clocks.mem,pstate,clocks_throttle_reasons.active,ecc.errors.uncorrected.volatile.total --format=csv,noheader,nounits \\
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi" \\
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" \\
        -H "x-opsvorn-tags: team=research,job=ft-llama-8b" --data-binary @- >/dev/null
  nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits \\
    | curl -sS -X POST "$OPSVORN_URL/api/v1/gpu/intake/nvidia-smi-apps" \\
        -H "authorization: Bearer $OPSVORN_KEY" -H "x-opsvorn-host: $(hostname)" --data-binary @- >/dev/null
  sleep 30
done`,
      },
      {
        label: 'opsvorn-gpu',
        hint: 'A small reporter that does the same with retries, and with --kernel-log also forwards NVRM XID lines from the kernel log (run it as root or in the systemd-journal group). It needs Node.js 18 or later and nothing else.',
        code: `sudo mkdir -p /opt/opsvorn
sudo curl -fsSL ${c.base}/install/opsvorn-gpu.mjs -o /opt/opsvorn/opsvorn-gpu.mjs

export OPSVORN_URL="${c.base}"
export OPSVORN_INGEST_KEY="${c.key}"
node /opt/opsvorn/opsvorn-gpu.mjs --tags team=research,cluster=on-prem --kernel-log

# /etc/systemd/system/opsvorn-gpu.service
[Unit]
Description=Opsvorn GPU reporter
After=network-online.target

[Service]
Environment=OPSVORN_URL=${c.base}
Environment=OPSVORN_INGEST_KEY=${c.key}
ExecStart=/usr/bin/node /opt/opsvorn/opsvorn-gpu.mjs --kernel-log
Restart=always

[Install]
WantedBy=multi-user.target`,
      },
    ],
  },
  {
    id: 'model-servers',
    group: 'apps',
    label: 'vLLM, TGI and Triton',
    tagline: 'LLM serving latency, queueing and KV cache',
    icon: <Gauge />,
    signals: ['metrics'],
    source: 'scrape',
    usesIngestKey: true,
    agent: ['OPSVORN_SCRAPE=llama-3.1-8b=http://127.0.0.1:8000/metrics'],
    intro:
      'Model servers already export Prometheus metrics, so the Opsvorn Agent only needs their addresses. Opsvorn recognizes vLLM, Text Generation Inference and Triton and shows, per model, request rate, time to first token, time per output token, queueing, KV-cache use and token throughput under GPU monitoring → Model serving.',
    notes: () => [
      'OPSVORN_SCRAPE lists every replica, separated by commas: chat-1=http://10.0.0.31:8000/metrics,chat-2=http://10.0.0.32:8000/metrics. The first rates appear after the second reading, 30 seconds later.',
      'TGI metrics carry no model name, so name the address after the model. vLLM and Triton name their models themselves.',
      'With the agent on the GPU host itself, each model links to the GPUs underneath.',
      'The time-to-first-token target in GPU settings flags slow models. The GPU monitor templates alert on it, on KV-cache use and on a growing queue.',
    ],
    endpoints: () => [],
    snippets: () => [
      {
        label: 'vLLM',
        hint: 'vLLM serves /metrics on its API port.',
        code: `vllm serve meta-llama/Llama-3.1-8B-Instruct --port 8000

# Its metrics should answer on the machine that runs the agent:
curl -s http://127.0.0.1:8000/metrics | grep vllm:time_to_first_token

# Agent setting
OPSVORN_SCRAPE=llama-3.1-8b=http://127.0.0.1:8000/metrics`,
      },
      {
        label: 'TGI',
        hint: 'TGI serves /metrics on its HTTP port.',
        code: `docker run --gpus all -p 8080:80 -v "$PWD/data:/data" \\
  ghcr.io/huggingface/text-generation-inference:<tag> --model-id mistralai/Mistral-7B-Instruct-v0.3

# Its metrics should answer on the machine that runs the agent:
curl -s http://127.0.0.1:8080/metrics | grep tgi_request_count

# Agent setting. The name before the address is the model.
OPSVORN_SCRAPE=mistral-7b-instruct=http://127.0.0.1:8080/metrics`,
      },
      {
        label: 'Triton',
        hint: 'Triton serves metrics on port 8002 by default.',
        code: `tritonserver --model-repository=/models

# Its metrics should answer on the machine that runs the agent:
curl -s http://127.0.0.1:8002/metrics | grep nv_inference_request_success

# Agent setting
OPSVORN_SCRAPE=triton=http://127.0.0.1:8002/metrics`,
      },
      {
        label: 'Kubernetes',
        hint: 'Run the agent on a machine that reaches the pod network, such as a VM in the same cloud network, and list the address of each replica.',
        code: `kubectl get pods -n inference -l app=llama-70b -o wide

# Agent setting
OPSVORN_SCRAPE=llama-70b-1=http://10.4.2.17:8000/metrics,llama-70b-2=http://10.4.2.18:8000/metrics`,
      },
    ],
  },
  // ---- wire guides
  {
    id: 'otlp-grpc',
    group: 'collectors',
    label: 'OTLP over gRPC',
    tagline: 'SDKs that send to port 4317',
    icon: <Telescope />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    agent: [],
    intro:
      'OpenTelemetry SDKs that speak gRPC send to the Opsvorn Agent on the same machine. It forwards traces, metrics and logs to your workspace over HTTPS and adds the key, so your applications need none.',
    notes: () => [
      'In a Docker container the address is http://host.docker.internal:4317. Turn on “Receive telemetry from Docker containers” when you install the agent.',
      'An OpenTelemetry Collector needs no agent: its otlphttp exporter sends straight to Opsvorn. See “OpenTelemetry Collector”.',
    ],
    endpoints: (c) => [
      { label: 'Agent on the same machine', url: 'http://127.0.0.1:4317' },
      { label: 'Without an agent (OTLP/HTTP)', url: c.base },
    ],
    snippets: (c) => [
      {
        label: 'Through the agent',
        hint: 'Environment of your application. Every OpenTelemetry SDK reads these variables.',
        code: `export OTEL_SERVICE_NAME="checkout"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.0.0"
export OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:4317"
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"`,
      },
      {
        label: 'Without an agent',
        hint: 'Most SDKs can also send OTLP over HTTP. They then report straight to your workspace.',
        code: `export OTEL_SERVICE_NAME="checkout"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.0.0"
export OTEL_EXPORTER_OTLP_ENDPOINT="${c.base}"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="x-opsvorn-key=${c.key}"
export OTEL_EXPORTER_OTLP_COMPRESSION="gzip"`,
      },
    ],
  },
  {
    id: 'datadog-tracers',
    group: 'apps',
    compatibility: true,
    label: 'Datadog tracing libraries',
    tagline: 'Keep dd-trace, send traces to Opsvorn',
    icon: <Dog />,
    signals: ['spans', 'metrics'],
    source: 'datadog',
    usesIngestKey: true,
    agent: [],
    intro:
      'Use OpenTelemetry for new instrumentation, or keep your dd-trace libraries. The Opsvorn Agent answers on the ports the tracing libraries already use, so most applications need no change. It honors sampling priorities and rates, so request counts stay accurate.',
    notes: () => [
      'Stop a Datadog Agent on the same machine first: both use ports 8126 and 8125. To keep it running, see “Datadog Agent”.',
      'In a Docker container set DD_AGENT_HOST=host.docker.internal, and turn on “Receive telemetry from Docker containers” when you install the agent.',
      'DD_LOGS_INJECTION and DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED put the full trace id in your logs, which links each log to its trace.',
      'Runtime metrics (DD_RUNTIME_METRICS_ENABLED=true) and your own DogStatsD metrics arrive through the same agent.',
      'Sampling rules and per-service rates are under APM → Ingestion control. The libraries pick them up from every upload.',
    ],
    endpoints: (c) => [
      { label: 'Agent on the same machine', url: 'http://127.0.0.1:8126' },
      { label: 'Without an agent (Python)', url: url(c, `/datadog/${c.key}`) },
    ],
    snippets: (c) => [
      otelService(c),
      {
        label: 'Environment',
        hint: 'Environment of your application. Every Datadog tracing library reads these variables.',
        code: `export DD_AGENT_HOST="127.0.0.1"
export DD_SERVICE="checkout"
export DD_ENV="production"
export DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true"
export DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED="true"
export DD_RUNTIME_METRICS_ENABLED="true"`,
      },
      {
        label: 'Node.js',
        code: `npm install dd-trace

export DD_SERVICE="checkout" DD_ENV="production" DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true" DD_RUNTIME_METRICS_ENABLED="true"
node --require dd-trace/init app.js`,
      },
      {
        label: 'Python',
        code: `pip install ddtrace

export DD_SERVICE="checkout" DD_ENV="production" DD_VERSION="1.0.0"
export DD_LOGS_INJECTION="true" DD_RUNTIME_METRICS_ENABLED="true"
export DD_TRACE_128_BIT_TRACEID_LOGGING_ENABLED="true"
ddtrace-run python app.py

# Without an agent, Python can send its traces straight to Opsvorn:
# export DD_TRACE_AGENT_URL="${url(c, `/datadog/${c.key}`)}"`,
      },
      {
        label: 'Java',
        code: `curl -Lo dd-java-agent.jar https://dtdg.co/latest-java-tracer

java -javaagent:./dd-java-agent.jar \\
  -Ddd.service=checkout -Ddd.env=production -Ddd.version=1.0.0 \\
  -Ddd.logs.injection=true \\
  -jar app.jar`,
      },
    ],
  },
  {
    id: 'datadog-dual-shipping',
    group: 'collectors',
    compatibility: true,
    label: 'Datadog dual shipping',
    tagline: 'Keep Datadog, mirror data to Opsvorn',
    icon: <Dog />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'datadog',
    usesIngestKey: true,
    intro:
      'Use the Opsvorn Agent for new hosts. For a migration, add Opsvorn as an additional endpoint of your Datadog Agents: they keep reporting to Datadog and send the same metrics, service checks, logs, traces and host metadata to Opsvorn.',
    notes: () => [
      'Keep the compression settings of the configuration as they are shown.',
      'The Agent forwards only the traces it keeps; Opsvorn weights them by the Agent’s sampling rates so APM request and error counts stay accurate.',
      'Hosts appear under Infrastructure with their OS, CPU, memory, host tags and Agent version. The Agent’s service checks keep them up between its 30-minute metadata reports.',
    ],
    endpoints: (c) => {
      const { host, port } = hostPort(c.base);
      return [
        { label: 'Metrics and traces', url: c.base },
        { label: 'Logs (Host:Port)', url: `${host}:${port}` },
      ];
    },
    snippets: (c) => {
      const { host, port, tls } = hostPort(c.base);
      const endpoints = `'{"${c.base}": ["${c.key}"]}'`;
      const logs = `'[{"api_key": "${c.key}", "Host": "${host}", "Port": ${port}, "use_ssl": ${tls}, "is_reliable": true}]'`;
      return [
        { label: 'Opsvorn Agent', hint: 'For new hosts; keep the existing agent on hosts that are still dual shipping.', code: linuxCommandWith(c.base, c.key, []) },
        {
          label: 'datadog.yaml',
          hint: 'Keep your Datadog api_key and site: these settings add Opsvorn as a second destination. Restart the Agent afterwards.',
          code: `additional_endpoints:
  "${c.base}":
    - ${c.key}
serializer_compressor_kind: zlib

apm_config:
  enabled: true
  additional_endpoints:
    "${c.base}":
      - ${c.key}

logs_enabled: true
logs_config:
  force_use_http: true
  compression_kind: gzip
  additional_endpoints:
    - api_key: ${c.key}
      Host: ${host}
      Port: ${port}
      use_ssl: ${tls}
      is_reliable: true`,
        },
        {
          label: 'Docker',
          code: `docker run -d --name datadog-agent \\
  -e DD_API_KEY="<DATADOG_API_KEY>" \\
  -e DD_SITE="datadoghq.com" \\
  -e DD_ADDITIONAL_ENDPOINTS=${endpoints} \\
  -e DD_SERIALIZER_COMPRESSOR_KIND=zlib \\
  -e DD_APM_ENABLED=true \\
  -e DD_APM_ADDITIONAL_ENDPOINTS=${endpoints} \\
  -e DD_LOGS_ENABLED=true \\
  -e DD_LOGS_CONFIG_CONTAINER_COLLECT_ALL=true \\
  -e DD_LOGS_CONFIG_FORCE_USE_HTTP=true \\
  -e DD_LOGS_CONFIG_COMPRESSION_KIND=gzip \\
  -e DD_LOGS_CONFIG_ADDITIONAL_ENDPOINTS=${logs} \\
  -v /var/run/docker.sock:/var/run/docker.sock:ro \\
  -v /proc/:/host/proc/:ro \\
  -v /sys/fs/cgroup/:/host/sys/fs/cgroup:ro \\
  gcr.io/datadoghq/agent:7`,
        },
        {
          label: 'Helm',
          hint: 'values.yaml for the datadog/datadog chart. In production, read the keys from Kubernetes Secrets.',
          code: `datadog:
  apiKeyExistingSecret: datadog-secret
  site: datadoghq.com
  logs:
    enabled: true
    containerCollectAll: true
  apm:
    portEnabled: true
  env:
    - name: DD_ADDITIONAL_ENDPOINTS
      value: ${endpoints}
    - name: DD_APM_ADDITIONAL_ENDPOINTS
      value: ${endpoints}
    - name: DD_SERIALIZER_COMPRESSOR_KIND
      value: zlib
    - name: DD_LOGS_CONFIG_FORCE_USE_HTTP
      value: "true"
    - name: DD_LOGS_CONFIG_COMPRESSION_KIND
      value: gzip
    - name: DD_LOGS_CONFIG_ADDITIONAL_ENDPOINTS
      value: ${logs}`,
        },
      ];
    },
  },
  {
    id: 'fluent-forward',
    group: 'logs',
    label: 'Fluent Bit and Fluentd',
    tagline: 'Add an output to your log shipper',
    icon: <ScrollText />,
    signals: ['logs'],
    // Their HTTP outputs send to the same endpoint as the HTTP API guide.
    source: 'datadog',
    usesIngestKey: true,
    intro:
      'Already shipping logs with Fluent Bit or Fluentd? Add an HTTP output and they send the same records to Opsvorn, compressed and with retries. Your inputs, parsers and other outputs stay as they are.',
    notes: () => [
      'log, message or msg becomes the message, and level, status or severity the status. A message in JSON is split into fields. Everything else is kept as searchable attributes.',
      'service, env and host in a record label the log. To label everything one shipper sends, add them to the address: /api/v2/logs?ddtags=env:production,team:shop.',
      'Not using a shipper yet? The Opsvorn Agent collects log files and the system journal, and the Opsvorn Helm chart collects the output of all containers in a cluster.',
    ],
    endpoints: (c) => [{ label: 'Logs endpoint', url: url(c, '/api/v2/logs') }],
    snippets: (c) => {
      const { host, port, tls } = hostPort(c.base);
      return [
        {
          label: 'Fluent Bit',
          hint: 'An output in fluent-bit.conf. Restart Fluent Bit afterwards.',
          code: `[OUTPUT]
    Name         http
    Match        *
    Host         ${host}
    Port         ${port}
    URI          /api/v2/logs
    Format       json
    Compress     gzip
    Header       x-opsvorn-key ${c.key}
    Tls          ${tls ? 'On' : 'Off'}
    Retry_Limit  False`,
        },
        {
          label: 'Fluent Bit (YAML)',
          hint: 'An entry under pipeline → outputs in fluent-bit.yaml. Restart Fluent Bit afterwards.',
          code: `pipeline:
  outputs:
    - name: http
      match: '*'
      host: ${host}
      port: ${port}
      uri: /api/v2/logs
      format: json
      compress: gzip
      header: x-opsvorn-key ${c.key}
      tls: ${tls ? 'on' : 'off'}
      retry_limit: no_limits`,
        },
        {
          label: 'Fluentd',
          hint: 'Goes at the end of fluent.conf. The filter keeps the time of each record. Restart Fluentd afterwards.',
          code: `<filter **>
  @type record_transformer
  enable_ruby true
  <record>
    timestamp \${time.strftime('%Y-%m-%dT%H:%M:%S.%L%:z')}
  </record>
</filter>

<match **>
  @type http
  endpoint ${url(c, '/api/v2/logs')}
  headers {"x-opsvorn-key":"${c.key}"}
  content_type application/json
  json_array true
  compress gzip
  <format>
    @type json
  </format>
  <buffer>
    flush_interval 5s
    retry_forever true
  </buffer>
</match>`,
        },
      ];
    },
  },

  // ---- shippers guides
  ...SHIPPERS_GUIDES,

  // ---- aws guides
  {
    id: 'aws-ecs',
    group: 'collectors',
    label: 'Amazon ECS and Fargate',
    tagline: 'FireLens logs and an OpenTelemetry sidecar',
    icon: <Container />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Add two containers to the task: a FireLens log router (AWS for Fluent Bit) that ships container logs to Opsvorn’s compatible logs endpoint with the ECS task as tags, and an OpenTelemetry Collector sidecar that forwards OTLP from your app and adds task and container metrics. Works on Fargate and on EC2 tasks in awsvpc network mode.',
    notes: (c) => [
      'Log mapping: dd_service → service, dd_source → source, env in dd_tags → env; the cluster, task family, revision and ARN, container name and ID become tags. JSON log lines are parsed: level → status, msg/message → message, other fields → attributes.',
      'The app reaches the collector on localhost:4318 (OTLP/HTTP) or localhost:4317 (gRPC), because containers of an awsvpc task share the network. The collector adds task and container CPU, memory, network and storage metrics every 30 seconds.',
      'The ingest key and the collector configuration live in SSM Parameter Store, so the task definition holds no secret: the task execution role needs ssm:GetParameters on both parameters (and kms:Decrypt when the SecureString uses your own KMS key).',
      ...(/^[a-z]+:\/\/[^/]+\/./i.test(c.base)
        ? ['Fluent Bit’s datadog output always posts to /api/v2/logs at the root of the host, so FireLens needs Opsvorn served at the root of a host name rather than under a path.']
        : []),
    ],
    endpoints: (c) => [
      { label: 'Logs (FireLens)', url: url(c, c.setup.endpoints.datadogLogs) },
      { label: 'OTLP (collector exporter)', url: c.base },
    ],
    snippets: (c) => {
      const { host, port, tls } = hostPort(c.base);
      const firelens = (service: string) => ({
        logDriver: 'awsfirelens',
        options: {
          Name: 'datadog',
          Host: host,
          Port: String(port),
          TLS: tls ? 'on' : 'off',
          compress: 'gzip',
          dd_service: service,
          dd_source: 'ecs',
          dd_tags: 'env:production',
          provider: 'ecs',
        },
        secretOptions: [{ name: 'apikey', valueFrom: 'opsvorn-ingest-key' }],
      });
      const taskDefinition = {
        family: 'checkout',
        requiresCompatibilities: ['FARGATE'],
        networkMode: 'awsvpc',
        cpu: '512',
        memory: '1024',
        executionRoleArn: 'arn:aws:iam::123456789012:role/ecsTaskExecutionRole',
        containerDefinitions: [
          {
            name: 'checkout',
            image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/checkout:latest',
            essential: true,
            portMappings: [{ containerPort: 8080 }],
            environment: [
              { name: 'OTEL_SERVICE_NAME', value: 'checkout' },
              { name: 'OTEL_RESOURCE_ATTRIBUTES', value: 'deployment.environment.name=production' },
              { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: 'http://localhost:4318' },
              { name: 'OTEL_EXPORTER_OTLP_PROTOCOL', value: 'http/protobuf' },
            ],
            dependsOn: [{ containerName: 'otel-collector', condition: 'START' }],
            logConfiguration: firelens('checkout'),
          },
          {
            name: 'otel-collector',
            image: 'otel/opentelemetry-collector-contrib:0.167.0',
            essential: true,
            command: ['--config=env:OPSVORN_OTEL_CONFIG'],
            secrets: [
              { name: 'OPSVORN_OTEL_CONFIG', valueFrom: 'opsvorn-otel-collector' },
              { name: 'OPSVORN_INGEST_KEY', valueFrom: 'opsvorn-ingest-key' },
            ],
            logConfiguration: firelens('otel-collector'),
          },
          {
            name: 'log-router',
            image: 'public.ecr.aws/aws-observability/aws-for-fluent-bit:stable',
            essential: true,
            memoryReservation: 50,
            firelensConfiguration: { type: 'fluentbit', options: { 'enable-ecs-log-metadata': 'true' } },
          },
        ],
      };
      return [
        {
          label: 'otel-collector.yaml',
          hint: 'The sidecar’s configuration. Save it next to the commands of the next tab, which store it in SSM Parameter Store.',
          code: `receivers:
  otlp:
    protocols:
      grpc:
        endpoint: localhost:4317
      http:
        endpoint: localhost:4318
  awsecscontainermetrics:
    collection_interval: 30s

processors:
  resource_detection:
    detectors: [env, ecs]
  # Drops the timestamps and status flags of the task metrics, so that a
  # container keeps one series per metric when it changes state
  # ("know_status" is how the receiver spells it).
  resource/ecs:
    attributes:
      - pattern: ^aws\\.ecs\\.(task\\.(known_status|pull_\\w+)|container\\.(know_status|exit_code|\\w+_at))$
        action: delete

exporters:
  otlp_http/opsvorn:
    endpoint: ${c.base}
    headers:
      Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
    compression: gzip
    sending_queue:
      batch:
        enabled: true

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [resource_detection]
      exporters: [otlp_http/opsvorn]
    metrics:
      receivers: [otlp, awsecscontainermetrics]
      processors: [resource_detection, resource/ecs]
      exporters: [otlp_http/opsvorn]
    logs:
      receivers: [otlp]
      processors: [resource_detection]
      exporters: [otlp_http/opsvorn]`,
        },
        {
          label: 'SSM parameters',
          hint: 'Run once per region with the AWS CLI. To change the collector later, overwrite the parameter (--overwrite) and start new tasks.',
          code: `aws ssm put-parameter --name opsvorn-ingest-key --type SecureString \\
  --value "${c.key}"
aws ssm put-parameter --name opsvorn-otel-collector --type String \\
  --value file://otel-collector.yaml`,
        },
        {
          label: 'task-definition.json',
          hint: 'Replace the checkout container (image, port, service name) with your app and 123456789012 with your account ID, then register it: aws ecs register-task-definition --cli-input-json file://task-definition.json',
          code: JSON.stringify(taskDefinition, null, 2),
        },
      ];
    },
  },
  {
    id: 'aws-eks',
    group: 'collectors',
    label: 'Amazon EKS',
    tagline: 'OpenTelemetry Collector Helm chart',
    icon: <ShipWheel />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Install the OpenTelemetry Collector Helm chart twice: as a DaemonSet agent on every node (pod logs, kubelet and host metrics, and OTLP from your pods, all with Kubernetes metadata) and as a single-replica Deployment for cluster metrics and Kubernetes events.',
    notes: () => [
      'Set k8s.cluster.name in both values files to the name of the EKS cluster; node metrics carry the node name as host.',
      'Pods send OTLP to the agent on their own node through its host ports 4317 and 4318 (see the App env tab), so traces get pod, namespace and deployment attributes.',
      'Pods on EKS Fargate have no DaemonSets: run the collector as a sidecar as in the Amazon ECS guide, or send OTLP straight to Opsvorn.',
    ],
    endpoints: (c) => [{ label: 'Exporter endpoint', url: c.base }],
    snippets: (c) => {
      // Resource processors that add one attribute each, by processor name.
      type Insert = Record<string, { key: string; value: string; action: 'insert' | 'upsert' }>;
      const values = (processors: Insert, signals: string[]) => `extraEnvs:
  - name: OPSVORN_INGEST_KEY
    valueFrom:
      secretKeyRef:
        name: opsvorn
        key: ingest-key

config:
  processors:
${Object.entries(processors)
  .map(
    ([name, a]) => `    ${name}:
      attributes:
        - key: ${a.key}
          value: ${a.value}
          action: ${a.action}`,
  )
  .join('\n')}
  exporters:
    otlp_http/opsvorn:
      endpoint: ${c.base}
      headers:
        Authorization: "Bearer \${env:OPSVORN_INGEST_KEY}"
      compression: gzip
  service:
    pipelines:
${signals
  .map(
    (s) => `      ${s}:
        processors: [memory_limiter, ${Object.keys(processors).join(', ')}, batch]
        exporters: [otlp_http/opsvorn]`,
  )
  .join('\n')}`;
      const cluster = { 'resource/cluster': { key: 'k8s.cluster.name', value: 'production', action: 'upsert' } } as const;
      const node = { 'resource/node': { key: 'host.name', value: '\${env:K8S_NODE_NAME}', action: 'insert' } } as const;
      return [
        {
          label: 'Install',
          hint: 'Save the two values files of the next tabs first. Upgrade later with helm upgrade and the same arguments.',
          code: `helm repo add open-telemetry https://open-telemetry.github.io/opentelemetry-helm-charts
helm repo update
kubectl create namespace opsvorn
kubectl -n opsvorn create secret generic opsvorn --from-literal=ingest-key="${c.key}"
helm install opsvorn-agent open-telemetry/opentelemetry-collector -n opsvorn -f values-agent.yaml
helm install opsvorn-cluster open-telemetry/opentelemetry-collector -n opsvorn -f values-cluster.yaml`,
        },
        {
          label: 'values-agent.yaml',
          code: `mode: daemonset
image:
  repository: otel/opentelemetry-collector-k8s

presets:
  kubernetesAttributes:
    enabled: true
  kubeletMetrics:
    enabled: true
  hostMetrics:
    enabled: true
  logsCollection:
    enabled: true

${values({ ...cluster, ...node }, ['traces', 'metrics', 'logs'])}`,
        },
        {
          label: 'values-cluster.yaml',
          code: `mode: deployment
replicaCount: 1
image:
  repository: otel/opentelemetry-collector-k8s

presets:
  clusterMetrics:
    enabled: true
  kubernetesEvents:
    enabled: true

${values(cluster, ['metrics', 'logs'])}`,
        },
        {
          label: 'App env',
          hint: 'Add to the container spec of your Deployments.',
          code: `env:
  - name: HOST_IP
    valueFrom:
      fieldRef:
        fieldPath: status.hostIP
  - name: OTEL_EXPORTER_OTLP_ENDPOINT
    value: http://$(HOST_IP):4318
  - name: OTEL_EXPORTER_OTLP_PROTOCOL
    value: http/protobuf
  - name: OTEL_SERVICE_NAME
    value: checkout
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: deployment.environment.name=production`,
        },
      ];
    },
  },
  {
    id: 'aws-lambda',
    group: 'apps',
    label: 'AWS Lambda',
    tagline: 'Logs, enhanced metrics and ADOT traces',
    icon: <Lambda />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Subscribe the function’s log group to the Opsvorn Data Firehose stream: you get its logs and, from the REPORT lines, enhanced metrics (invocations, errors, timeouts, duration, memory, cold starts and estimated cost) without code changes. Add the AWS Distro for OpenTelemetry (ADOT) layer to trace invocations and their AWS SDK and HTTP calls.',
    notes: () => [
      'The Firehose stream comes from the Opsvorn AWS stack (the AWS setup wizard, CloudFormation or Terraform) with CloudWatch Logs on. List the function’s log group there, subscribe every log group, or add a subscription filter as in the Logs tab, which reads the outputs of a stack named opsvorn.',
      'A log group takes at most two subscription filters. Text and JSON Lambda log formats both work.',
      'The verification below follows OTLP data from the ADOT layer. For the logs, open the Lambda tab of the AWS page (the Lambda functions address above): the function appears there after its next invocation, once Firehose delivers (it buffers up to 60 seconds).',
      'ADOT layer ARNs for each region and runtime (AWSOpenTelemetryDistroJs, …Python, …Java, …DotNet) are listed at aws-otel.github.io/docs/getting-started/lambda. With OTEL_EXPORTER_OTLP_ENDPOINT set, the layer exports spans to Opsvorn instead of X-Ray; OTEL_METRICS_EXPORTER=otlp also sends OpenTelemetry metrics.',
      'update-function-configuration replaces the function’s environment variables and layers: add the ones it already has to opsvorn-env.json and --layers.',
      'Using the Opsvorn Node.js or Python SDK instead of the layer works too (see their guides): flush before the handler returns, because Lambda freezes the function between invocations.',
    ],
    endpoints: (c) => [
      { label: 'OTEL_EXPORTER_OTLP_ENDPOINT', url: c.base },
      { label: 'AWS setup', url: url(c, '/data-sources/cloud/aws/setup') },
      { label: 'Lambda functions', url: url(c, '/data-sources/cloud/aws/lambda') },
    ],
    snippets: (c) => [
      {
        label: 'Logs',
        hint: 'Run with the AWS CLI in the region of the function and of the Opsvorn stack.',
        code: `out() {
  aws cloudformation describe-stacks --stack-name opsvorn \\
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
aws logs put-subscription-filter \\
  --log-group-name /aws/lambda/checkout \\
  --filter-name opsvorn \\
  --filter-pattern "" \\
  --destination-arn "$(out LogsDeliveryStreamArn)" \\
  --role-arn "$(out LogsSubscriptionRoleArn)"`,
      },
      {
        label: 'ADOT layer',
        hint: 'Set ADOT_LAYER_ARN to the layer for your region and runtime.',
        code: `cat > opsvorn-env.json <<'EOF'
${JSON.stringify(
  {
    Variables: {
      AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-instrument',
      OTEL_AWS_APPLICATION_SIGNALS_ENABLED: 'false',
      OTEL_EXPORTER_OTLP_ENDPOINT: c.base,
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_HEADERS: `x-opsvorn-key=${c.key}`,
      OTEL_SERVICE_NAME: 'checkout',
      OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=production',
    },
  },
  null,
  2,
)}
EOF
aws lambda update-function-configuration --function-name checkout \\
  --layers "$ADOT_LAYER_ARN" \\
  --environment file://opsvorn-env.json`,
      },
    ],
  },

  // ---- gcp-azure guides
  ...GCP_GUIDES,
  ...AZURE_GUIDES,

  // ---- sdk-node guides
  {
    id: 'sdk-node',
    group: 'apps',
    label: 'Node.js SDK',
    tagline: 'Traces, logs, errors and runtime metrics',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
        <path d="M9.5 15.5v-7l5 7v-7" />
      </svg>
    ),
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'The Opsvorn Node.js SDK instruments your service when it starts: HTTP and fetch, Express, Fastify, Koa, PostgreSQL, MySQL and Redis spans, pino, winston and bunyan logs linked to their traces, errors with code locations, custom metrics and Node.js runtime metrics. It has no dependencies and is available from this workspace.',
    notes: () => [
      'Node.js 18.19 or newer. Load the SDK before your app (--import or -r): libraries loaded earlier are not instrumented.',
      'Look for the SDK startup message on stderr. It lists the service, endpoint and integrations, and reports rejected ingest keys. Send your app a request, then open APM → Services.',
      'For pinned installs, use the versioned tarball URL from /sdk/node instead of latest.tgz.',
      'Already on OpenTelemetry? Point it at Opsvorn with the “OpenTelemetry SDK” guide, or switch: this SDK reads the OTEL_* settings and joins spans made with @opentelemetry/api.',
      'Already on dd-trace? Swap -r dd-trace/init for -r @opsvorn/sdk-node/register: DD_SERVICE, DD_ENV, DD_VERSION and DD_TAGS keep working; compatible trace headers keep traces connected across services. Existing agents can keep shipping host metrics and logs with the compatible agent guide.',
    ],
    endpoints: (c) => [
      { label: 'SDK tarball', url: url(c, '/sdk/node/latest.tgz') },
      { label: 'Version info', url: url(c, '/sdk/node') },
      { label: 'OPSVORN_ENDPOINT', url: c.base },
    ],
    snippets: (c) => [
      {
        label: 'Quick start',
        hint: 'Install the SDK from your Opsvorn address, configure it with environment variables and start your app with it loaded first.',
        code: `# Install (once it is published to npm: npm install @opsvorn/sdk-node)
npm install ${url(c, '/sdk/node/latest.tgz')}

export OPSVORN_ENDPOINT="${c.base}"
export OPSVORN_INGEST_KEY="${c.key}"
export OPSVORN_SERVICE="checkout"
export OPSVORN_ENV="production"
export OPSVORN_VERSION="1.0.0"

# ES modules or CommonJS
node --import @opsvorn/sdk-node/register server.mjs

# CommonJS only
node -r @opsvorn/sdk-node/register server.js`,
      },
      {
        label: 'From code',
        hint: 'When you cannot change the start command, initialize the SDK in a module that loads before everything else.',
        code: `// instrument.mjs: node --import ./instrument.mjs server.mjs
import opsvorn from '@opsvorn/sdk-node';

opsvorn.init({
  endpoint: '${c.base}',
  ingestKey: process.env.OPSVORN_INGEST_KEY,
  service: 'checkout',
  env: 'production',
  version: '1.0.0',
});

// CommonJS: the same options in instrument.cjs, loaded with
//   node -r ./instrument.cjs server.js
// or on the first line of your entry point:
//   require('@opsvorn/sdk-node').init({ ... });

// On SIGTERM, send what is buffered before the server exits:
//   await opsvorn.shutdown();`,
      },
      {
        label: 'Docker',
        hint: 'Add the SDK to package.json with the install command first, so npm ci installs it in the image.',
        code: `FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV OPSVORN_ENDPOINT="${c.base}" \\
    OPSVORN_SERVICE="checkout"
CMD ["node", "--import", "@opsvorn/sdk-node/register", "server.js"]

# docker run -e OPSVORN_INGEST_KEY="${c.key}" \\
#   -e OPSVORN_ENV=production -e OPSVORN_VERSION=1.0.0 checkout`,
      },
      {
        label: 'Kubernetes',
        hint: 'NODE_OPTIONS loads the SDK without changing the image. It applies to every Node.js process in the container, so start the app with node rather than npm start.',
        code: `apiVersion: v1
kind: Secret
metadata:
  name: opsvorn
stringData:
  ingest-key: "${c.key}"
---
# In the Deployment's container spec:
env:
  - name: NODE_OPTIONS
    value: "--import @opsvorn/sdk-node/register"
  - name: OPSVORN_ENDPOINT
    value: "${c.base}"
  - name: OPSVORN_INGEST_KEY
    valueFrom:
      secretKeyRef:
        name: opsvorn
        key: ingest-key
  - name: OPSVORN_SERVICE
    value: "checkout"
  - name: OPSVORN_ENV
    value: "production"
  - name: OPSVORN_VERSION
    value: "1.0.0"`,
      },
    ],
  },

  // ---- sdk-python guides
  {
    id: 'sdk-python',
    group: 'apps',
    label: 'Python SDK',
    tagline: 'Traces, logs, errors with locals, runtime metrics',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 8V5.5A2.5 2.5 0 0 1 10.5 3h3A2.5 2.5 0 0 1 16 5.5V10a2 2 0 0 1-2 2h-4a2 2 0 0 0-2 2v4.5a2.5 2.5 0 0 0 2.5 2.5h3a2.5 2.5 0 0 0 2.5-2.5V16" />
        <path d="M8 8H5.5A2.5 2.5 0 0 0 3 10.5v3A2.5 2.5 0 0 0 5.5 16H8" />
        <path d="M16 16h2.5a2.5 2.5 0 0 0 2.5-2.5v-3A2.5 2.5 0 0 0 18.5 8H16" />
        <path d="M10.5 6h.01" />
        <path d="M13.5 18h.01" />
      </svg>
    ),
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'The Opsvorn Python SDK instruments your app when it starts: Flask, Django, FastAPI and Starlette requests, requests, httpx, urllib3 and http.client calls, PostgreSQL, SQLite and Redis queries, logging records linked to their traces, errors with source code and local variables, custom metrics and Python runtime metrics. It has no dependencies, runs on Python 3.9 or newer, and is available from this workspace.',
    notes: () => [
      'opsvorn-run starts the SDK in every Python process the command launches, before your code is imported: gunicorn and uvicorn workers included. Forked workers (gunicorn --preload, multiprocessing) restart the exporter on their own.',
      'To verify, run opsvorn-run --check: it sends a test span, log and metric and prints whether Opsvorn accepted them. Each process also prints “[opsvorn] opsvorn-sdk … service=… ingest_key=set” on stderr when it starts. Then send your app a request: the service shows up on the APM page within seconds.',
      'pip install --index-url looks only at your Opsvorn address, so a look-alike package on PyPI cannot stand in for the SDK. For pinned installs (requirements.txt, lock files), use the versioned wheel URL from /sdk/python: opsvorn-sdk @ <wheel URL>.',
      'Set OPSVORN_GIT_REPOSITORY_URL and OPSVORN_GIT_COMMIT_SHA where the app has no .git directory (Docker images) to link stack traces to your repository at the deployed commit.',
      'Already on ddtrace? Swap ddtrace-run for opsvorn-run (or import ddtrace.auto for import opsvorn_sdk.auto): DD_SERVICE, DD_ENV, DD_VERSION, DD_TAGS and DD_TRACE_SAMPLE_RATE keep working; compatible trace headers keep traces connected across services, and opsvorn_sdk.metrics takes the same calls as DogStatsd (increment, gauge, histogram, distribution, timed).',
      'Already on OpenTelemetry? Point it at Opsvorn with the “OpenTelemetry SDK” guide, or switch: the SDK reads OTEL_SERVICE_NAME, OTEL_RESOURCE_ATTRIBUTES, OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS and OTEL_TRACES_SAMPLER, and W3C trace context keeps traces connected with services that stay on OpenTelemetry.',
    ],
    endpoints: (c) => [
      { label: 'Package index', url: url(c, '/sdk/python/simple/') },
      { label: 'Wheel info', url: url(c, '/sdk/python') },
      { label: 'OPSVORN_ENDPOINT', url: c.base },
    ],
    snippets: (c) => {
      // pip ignores plain-http indexes on other hosts unless they are trusted explicitly.
      const { host, tls } = hostPort(c.base);
      const local = tls || host === 'localhost' || host === '[::1]' || /^127\./.test(host);
      const install = `pip install --index-url ${url(c, '/sdk/python/simple/')}${local ? '' : ` --trusted-host ${host}`} opsvorn-sdk`;
      return [
        {
          label: 'Quick start',
          hint: 'Install the SDK from your Opsvorn address, configure it with environment variables and start your app under opsvorn-run: no code changes.',
          code: `# Install (once it is published to PyPI: pip install opsvorn-sdk)
${install}

export OPSVORN_ENDPOINT="${c.base}"
export OPSVORN_INGEST_KEY="${c.key}"
export OPSVORN_SERVICE="checkout"
export OPSVORN_ENV="production"
export OPSVORN_VERSION="1.0.0"

# Check the connection: sends a test span, log and metric
opsvorn-run --check

# Start your app with the SDK loaded
opsvorn-run python app.py`,
        },
        {
          label: 'Servers',
          hint: 'Put opsvorn-run in front of the server command. Workers, threads and --preload are fine; each worker reports on its own.',
          code: `# Flask or any WSGI app with gunicorn
opsvorn-run gunicorn --workers 4 --bind 0.0.0.0:8000 app:app

# FastAPI or Starlette with uvicorn (or gunicorn -k uvicorn.workers.UvicornWorker)
opsvorn-run uvicorn main:app --host 0.0.0.0 --port 8000 --workers 4

# Django: spans are named after your URL patterns (GET /orders/<int:pk>/)
opsvorn-run gunicorn mysite.wsgi --bind 0.0.0.0:8000
opsvorn-run uvicorn mysite.asgi:application
opsvorn-run python manage.py runserver`,
        },
        {
          label: 'From code',
          hint: 'When you cannot change the start command, start the SDK on the first line of your entry point, before your framework is imported.',
          code: `# app.py, wsgi.py, asgi.py or manage.py: reads the same OPSVORN_* variables
import opsvorn_sdk.auto  # noqa: F401

# Or configure it in code instead:
import os
import opsvorn_sdk

opsvorn_sdk.init(
    endpoint="${c.base}",
    ingest_key=os.environ["OPSVORN_INGEST_KEY"],
    service="checkout",
    env="production",
    version="1.0.0",
)

# Custom spans and DogStatsd-style metrics
with opsvorn_sdk.tracer.start_as_current_span("charge-card") as span:
    span.set_attribute("order.id", order_id)
    opsvorn_sdk.metrics.increment("checkout.orders", tags=["plan:pro"])`,
        },
        {
          label: 'Docker',
          hint: 'Install the SDK in the image and start the server through opsvorn-run. The build argument links stack traces to the deployed commit.',
          code: `FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt \\
 && pip install --no-cache-dir ${install.slice('pip install '.length)}
COPY . .
ARG GIT_COMMIT_SHA
ENV OPSVORN_ENDPOINT="${c.base}" \\
    OPSVORN_SERVICE="checkout" \\
    OPSVORN_GIT_REPOSITORY_URL="https://github.com/acme/checkout" \\
    OPSVORN_GIT_COMMIT_SHA="$GIT_COMMIT_SHA"
CMD ["opsvorn-run", "gunicorn", "--bind", "0.0.0.0:8000", "app:app"]

# docker build --build-arg GIT_COMMIT_SHA="$(git rev-parse HEAD)" -t checkout .
# docker run -e OPSVORN_INGEST_KEY="${c.key}" \\
#   -e OPSVORN_ENV=production -e OPSVORN_VERSION=1.0.0 checkout`,
        },
        {
          label: 'Kubernetes',
          hint: 'With the SDK installed in the image, start the container through opsvorn-run and pass the key from a Secret. The pod attributes tag every span, log and metric.',
          code: `apiVersion: v1
kind: Secret
metadata:
  name: opsvorn
stringData:
  ingest-key: "${c.key}"
---
# In the Deployment's container spec:
command: ["opsvorn-run"]
args: ["gunicorn", "--bind", "0.0.0.0:8000", "app:app"]
env:
  - name: OPSVORN_ENDPOINT
    value: "${c.base}"
  - name: OPSVORN_INGEST_KEY
    valueFrom:
      secretKeyRef:
        name: opsvorn
        key: ingest-key
  - name: OPSVORN_SERVICE
    value: "checkout"
  - name: OPSVORN_ENV
    value: "production"
  - name: OPSVORN_VERSION
    value: "1.0.0"
  - name: POD_NAME
    valueFrom:
      fieldRef:
        fieldPath: metadata.name
  - name: POD_NAMESPACE
    valueFrom:
      fieldRef:
        fieldPath: metadata.namespace
  - name: OTEL_RESOURCE_ATTRIBUTES
    value: "k8s.pod.name=$(POD_NAME),k8s.namespace.name=$(POD_NAMESPACE)"`,
        },
      ];
    },
  },

  // ---- kubernetes guides
  {
    id: 'kubernetes-helm',
    group: 'collectors',
    label: 'Kubernetes (Helm)',
    tagline: 'Nodes, workloads, pods, logs and traces in one install',
    icon: <ShipWheel />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'One helm install runs two OpenTelemetry Collectors: a DaemonSet on every node (kubelet stats, container logs, host metrics, OTLP from your pods) and one cluster collector (cluster metrics, object state and Kubernetes events). Clusters appear under Infrastructure → Kubernetes within a minute.',
    notes: () => [
      'Helm downloads the chart from your workspace; it runs the upstream otel/opentelemetry-collector-contrib image.',
      'cluster.name is how Opsvorn tells clusters apart: use one name per cluster.',
      'Logs, traces and metrics from the cluster carry pod, workload, namespace and node attributes, so every pod page links to its logs, traces and metrics.',
      'kubeletstats.insecureSkipVerify is true by default because kubelets with self-signed serving certificates (kind, minikube, most on-prem clusters) need it; set it to false where the cluster CA signs them.',
    ],
    endpoints: (c) => [
      { label: 'opsvorn.endpoint', url: c.base },
      { label: 'Kubernetes objects and events', url: url(c, `${k8sInstall.K8S_OBJECTS_PATH}/v1/logs`) },
      { label: 'Metrics', url: url(c, c.setup.endpoints.otlpMetrics) },
      { label: 'Logs', url: url(c, c.setup.endpoints.otlpLogs) },
      { label: 'Traces', url: url(c, c.setup.endpoints.otlpTraces) },
    ],
    snippets: (c) => [
      { label: 'helm', code: k8sInstall.helmInstallCommand(c) },
      { label: 'values.yaml', hint: 'Every setting, if you prefer a values file.', code: k8sInstall.helmValuesFile(c) },
      {
        label: 'App OTLP',
        hint: 'Point instrumented pods at the node collector so their traces and logs carry Kubernetes metadata.',
        code: k8sInstall.appOtlpEnv(),
      },
      { label: 'Verify', code: k8sInstall.verifyCommands() },
    ],
  },
  {
    id: 'kubernetes-kubectl',
    group: 'collectors',
    label: 'Kubernetes (kubectl)',
    tagline: 'The same collectors as plain manifests',
    icon: <ShipWheel />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'The manifest is the Helm chart rendered with its defaults (namespace opsvorn). Apply it, then create the Secret with the ingest key and the settings ConfigMap; the collectors start once both exist.',
    notes: () => [
      'To change what is collected, download the manifest and edit the opsvorn-k8s-node and opsvorn-k8s-cluster ConfigMaps, or use the Helm chart.',
      'Remove everything with kubectl delete namespace opsvorn and kubectl delete clusterrole,clusterrolebinding -l app.kubernetes.io/instance=opsvorn-k8s.',
    ],
    endpoints: (c) => [
      { label: 'endpoint', url: c.base },
      { label: 'Kubernetes objects and events', url: url(c, `${k8sInstall.K8S_OBJECTS_PATH}/v1/logs`) },
    ],
    snippets: (c) => [
      { label: 'kubectl', code: k8sInstall.kubectlInstallCommand(c) },
      { label: 'App OTLP', code: k8sInstall.appOtlpEnv() },
      { label: 'Verify', code: k8sInstall.verifyCommands() },
    ],
  },
  {
    id: 'kubernetes-otel-collector',
    group: 'collectors',
    label: 'Existing OpenTelemetry Collector on Kubernetes',
    tagline: 'Add Kubernetes metadata, objects and events',
    icon: <Telescope />,
    signals: ['metrics', 'logs', 'spans'],
    source: 'otlp',
    usesIngestKey: true,
    intro:
      'Already running collectors in the cluster? Add the k8sattributes processor and a cluster name to your pipelines, run k8s_cluster and k8sobjects in one replica, and send objects and events to Opsvorn’s /k8s/otlp endpoint.',
    notes: () => [
      'Run k8s_cluster and k8sobjects in exactly one replica (a Deployment with replicas: 1); in a DaemonSet every node would report the whole cluster.',
      'Without k8sobjects the explorer is built from metrics alone: objects still appear, but without owners, conditions, events or scheduler messages.',
      'Both collectors need the read-only ClusterRole from the RBAC tab bound to their ServiceAccount.',
    ],
    endpoints: (c) => [
      { label: 'otlphttp/opsvorn endpoint', url: c.base },
      { label: 'otlphttp/opsvorn-k8s endpoint', url: url(c, k8sInstall.K8S_OBJECTS_PATH) },
    ],
    snippets: (c) => [
      { label: 'Cluster collector', hint: 'One replica: cluster metrics, objects and events.', code: k8sInstall.existingCollectorConfig(c) },
      { label: 'Node collector', hint: 'The DaemonSet: kubelet stats, container logs and pod metadata.', code: k8sInstall.existingNodeCollectorConfig(c) },
      { label: 'RBAC', code: k8sInstall.existingCollectorRbac() },
    ],
  },
  {
    id: 'kubernetes-datadog-agent',
    group: 'collectors',
    compatibility: true,
    label: 'Existing Datadog Agent on Kubernetes',
    tagline: 'Keep the Datadog Helm chart, report to Opsvorn',
    icon: <Dog />,
    signals: ['metrics', 'logs'],
    source: 'datadog',
    usesIngestKey: true,
    intro:
      'Use the Opsvorn Helm chart for new clusters. To keep an existing Datadog Agent and Cluster Agent, point them at Opsvorn: the Kubernetes explorer is built from the kubernetes.* and kubernetes_state.* metrics they already send, so nodes, workloads and pods appear without any other collector.',
    notes: () => [
      'Use an Opsvorn ingest key as the API key. Set clusterName: it becomes the cluster in Opsvorn (kube_cluster_name).',
      'The kube-state-metrics core check runs in the Cluster Agent; without it only nodes, pods and containers appear.',
      'Kubernetes events, Services and Ingresses need object state: add the cluster collector from the Helm chart without its node collector and metrics (the “Objects and events only” tab). Use the same cluster name as clusterName.',
      'Send traces with OpenTelemetry (the node collector from the Helm chart, or the OTLP endpoint).',
    ],
    endpoints: (c) => [
      { label: 'dd_url', url: c.base },
      { label: 'Series v2', url: url(c, c.setup.endpoints.datadogSeriesV2) },
      { label: 'Logs', url: url(c, c.setup.endpoints.datadogLogs) },
    ],
    snippets: (c) => [
      { label: 'Opsvorn Helm', hint: 'Recommended for new clusters; keep the existing agent for a migration.', code: k8sInstall.helmInstallCommand(c) },
      { label: 'datadog-values.yaml', code: k8sInstall.datadogAgentValues(c) },
      {
        label: 'Objects and events only',
        hint: 'Optional: adds Kubernetes events and object details next to the Datadog Agent.',
        code: k8sInstall.helmObjectsOnlyCommand(c),
      },
    ],
  },
  {
    id: 'kubernetes-operator',
    group: 'apps',
    label: 'Auto-instrument workloads (OpenTelemetry Operator)',
    tagline: 'Traces from Kubernetes workloads without code changes',
    icon: <Syringe />,
    signals: ['spans', 'metrics', 'logs'],
    source: 'otlp',
    usesIngestKey: false,
    start: {
      title: 'Install the Opsvorn Helm chart',
      label: 'Set up the cluster',
      to: '/data-sources?source=kubernetes-helm',
      hint: 'Its node collector receives what the instrumented pods send. Skip this if the cluster already reports.',
    },
    intro:
      'The OpenTelemetry Operator injects auto-instrumentation into pods annotated for Java, Node.js, Python, .NET or Go. The injected SDKs send to the Opsvorn node collector from the Helm chart, which adds Kubernetes metadata and forwards to Opsvorn, so no key is needed in the pods.',
    notes: () => [
      'Annotated pods pick up instrumentation when they are recreated: restart the Deployment after annotating it.',
      'The operator sets service.name from the workload name and adds k8s.* resource attributes, so traces link to their pods.',
    ],
    endpoints: () => [
      { label: 'Node collector (OTLP/HTTP)', url: `http://${k8sInstall.K8S_NODE_SERVICE}:4318` },
      { label: 'Node collector (OTLP/gRPC)', url: `http://${k8sInstall.K8S_NODE_SERVICE}:4317` },
    ],
    snippets: () => [
      { label: '1. Operator', code: k8sInstall.operatorInstall() },
      { label: '2. Instrumentation', hint: 'kubectl apply -f instrumentation.yaml', code: k8sInstall.operatorInstrumentation() },
      { label: '3. Annotate', code: k8sInstall.operatorAnnotations() },
    ],
  },

  // ---- devtools guides
  ...DEVTOOLS_GUIDES.map((guide): SourceGuide =>
    guide.usesIngestKey
      ? guide
      : {
          ...guide,
          start: {
            title: `Connect ${guide.label}`,
            label: `Connect ${guide.label}`,
            to: `/data-sources/devtools/${guide.id}/connect`,
            hint: 'Opsvorn creates the webhook address and its secret for you.',
            askAdmin: `Ask an administrator to connect ${guide.label}.`,
          },
        },
  ),
];
