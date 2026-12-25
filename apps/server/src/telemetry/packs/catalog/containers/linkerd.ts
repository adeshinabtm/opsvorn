import { board, count, ddGuide, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, row, shared, table, ts } from '../../build';

const D = '{direction:inbound,namespace:$namespace}';

export default definePack({
  id: 'linkerd',
  name: 'Linkerd',
  version: '1.0.0',
  category: 'containers',
  canonical: 'prometheus',
  description: 'Success rate, request rate and latency per deployment from Linkerd proxies, TCP connections, and proxy and control-plane logs.',
  overview: `Every Linkerd proxy reports golden metrics for the traffic it carries. This pack turns them into success rate, request rate and latency percentiles per deployment (inbound, as seen by the server side), lists the routes failing most and tracks open TCP connections.

Proxy logs (\`linkerd-proxy\`) are parsed for level and component so connection resets and TLS failures are searchable.`,
  logo: { monogram: 'L5d', color: '#2BEDA7' },
  keywords: ['linkerd', 'service mesh', 'linkerd2-proxy', 'sidecar', 'mtls', 'cncf'],
  links: [{ label: 'Linkerd proxy metrics', url: 'https://linkerd.io/2/reference/proxy-metrics/' }],
  tagMap: { datadog: { deployment: 'deployment', namespace: 'namespace' } },
  metrics: [
    dist('response_latency_ms', 'millisecond', 'Time from request headers received to response stream completed, per proxy.', { datadog: 'linkerd.response_latency' }, true),
    shared(count('request_total', 'request', 'Requests seen by the proxy.', { datadog: 'linkerd.request_total.count' })),
    shared(count('response_total', 'response', 'Responses, labelled classification="success|failure".', { datadog: 'linkerd.response_total.count' })),
    shared(gauge('tcp_open_connections', 'connection', 'Open TCP connections.', { datadog: 'linkerd.tcp_open_connections' })),
    count('tcp_read_bytes_total', 'byte', 'Bytes read from peers.', { datadog: 'linkerd.tcp_read_bytes_total.count' }),
    count('tcp_write_bytes_total', 'byte', 'Bytes written to peers.', { datadog: 'linkerd.tcp_write_bytes_total.count' }),
  ],
  sources: [
    promGuide({
      exporter: 'the Linkerd proxy',
      port: 4191,
      job: 'linkerd-proxy',
      intro: "Every meshed pod's proxy serves metrics on its admin port 4191. Scrape pods with a linkerd-admin container port through kubernetes_sd_configs, or federate from Linkerd Viz's Prometheus.",
    }),
    ddGuide({
      check: 'linkerd',
      config: `init_config:

instances:
  - openmetrics_endpoint: http://%%host%%:4191/metrics`,
    }),
    ...fileLogsGuides({ source: 'linkerd', paths: ['/var/log/containers/*linkerd-proxy*.log'], service: 'linkerd-proxy' }),
  ],
  logs: [
    {
      source: 'linkerd',
      title: 'Proxy log',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '\\[\\s*%{NUMBER:linkerd.uptime:float}s\\]\\s+%{LOGLEVEL:level}\\s+%{NOTSPACE:linkerd.thread}\\s+(?:%{NOTSPACE:linkerd.span}:\\s+)?%{NOTSPACE:linkerd.module}:\\s+%{GREEDYDATA:msg}',
            '\\[\\s*%{NUMBER:linkerd.uptime:float}s\\]\\s+%{LOGLEVEL:level}\\s+%{NOTSPACE:linkerd.thread}\\s+%{DATA:linkerd.span}:\\s+%{NOTSPACE:linkerd.module}:\\s+%{GREEDYDATA:msg}',
            '\\[\\s*%{NUMBER:linkerd.uptime:float}s\\]\\s+%{LOGLEVEL:level}\\s+%{GREEDYDATA:msg}',
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '[  2045.112346s]  WARN ThreadId(01) inbound:server{port=8080}: linkerd_app_core::serve: Connection closed error=connection reset by peer',
        '[     0.002175s]  INFO ThreadId(01) linkerd2_proxy: release 2.210.4 (5a910be) by linkerd on 2024-05-01T00:00:00Z',
      ],
      expect: {
        '0': { status: 'warn', message: 'Connection closed error=connection reset by peer', '@linkerd.span': 'inbound:server{port=8080}', '@linkerd.module': 'linkerd_app_core::serve' },
        '1': { status: 'info', '@linkerd.module': 'linkerd2_proxy' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Linkerd overview',
      description: 'Golden metrics per deployment, from the server-side proxy.',
      vars: ['namespace'],
      varMetric: 'response_latency_ms',
      rows: [
        row(
          3,
          qv('Success rate', [`sum:response_total{classification:success,direction:inbound,namespace:$namespace}.as_count()`, `sum:response_total${D}.as_count()`], { formula: 'a / b * 100', unit: 'percent', warn: 99, crit: 95, below: true }),
          qv('Requests', `sum:request_total${D}.as_rate()`, { unit: 'request/second' }),
          qv('p99 latency', `p99:response_latency_ms${D}`, { unit: 'millisecond' }),
          qv('Open TCP connections', `sum:tcp_open_connections${D}`, { unit: 'connection' }),
        ),
        row(
          5,
          ts('Requests by deployment', `sum:request_total${D} by {deployment}.as_rate()`, { unit: 'request/second' }),
          ts('p95 latency by deployment', `p95:response_latency_ms${D} by {deployment}`, { unit: 'millisecond' }),
        ),
        row(
          5,
          table('Deployments', [`sum:response_total${D} by {deployment}.as_count()`, `sum:response_total{classification:failure,direction:inbound,namespace:$namespace} by {deployment}.as_count()`], { aliases: ['Responses', 'Failures'], reducer: 'sum', w: 8 }),
          monitorSummary('linkerd', { w: 4 }),
        ),
        row(
          4,
          ts('TCP bytes', [`sum:tcp_read_bytes_total${D}.as_rate()`, `sum:tcp_write_bytes_total${D}.as_rate()`], { unit: 'byte/second' }),
          ts('Open connections by deployment', `sum:tcp_open_connections${D} by {deployment}`, { unit: 'connection' }),
        ),
        row(6, logStream('source:linkerd', { title: 'Proxy log', columns: ['host', 'status', 'linkerd.module'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('success-rate', 'Linkerd deployment success rate is low', ['sum:response_total{classification:success,direction:inbound} by {namespace,deployment}.as_count()', 'sum:response_total{direction:inbound} by {namespace,deployment}.as_count()'], 'a / b * 100', {
      critical: 95,
      warning: 99,
      comparator: '<',
      multiAlert: true,
      severity: 'high',
      description: 'Share of inbound responses classified as success, from the server-side proxy.',
      message: msg('Success rate of {{group.deployment}} ({{group.namespace}}) is {{value}}%.'),
    }),
    metricMonitor('latency', 'Linkerd deployment latency is high', 'p99:response_latency_ms{direction:inbound} by {namespace,deployment}', {
      critical: 2000,
      warning: 1000,
      multiAlert: true,
      recommended: false,
      description: 'p99 inbound latency.',
      message: msg('p99 latency of {{group.deployment}} is {{value}} ms.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['linkerd.'] },
    logSources: ['linkerd', 'linkerd-proxy'],
  },
});
