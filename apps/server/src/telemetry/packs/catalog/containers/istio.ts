import { board, count, ddGuide, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, row, table, top, ts } from '../../build';
import { ENVOY_ACCESS_RULE, httpStatus } from '../web/_http';

const W = '{destination_workload_namespace:$namespace,reporter:destination}';

export default definePack({
  id: 'istio',
  name: 'Istio',
  version: '1.0.0',
  category: 'containers',
  canonical: 'prometheus',
  description: 'Golden signals for every workload in the mesh (requests, errors, latency), TCP traffic, istiod config pushes and sidecar access logs.',
  overview: `Istio's standard metrics give request rate, error ratio and latency between every pair of workloads without touching application code. This pack charts them per destination workload and service, shows which callers see the errors, tracks TCP connections and bytes, and watches the control plane: xDS pushes, rejected configs and proxy convergence time.

Sidecar and gateway access logs use Envoy's format and are parsed with response flags and upstream hosts.`,
  logo: { monogram: 'Is', color: '#466BB0' },
  keywords: ['istio', 'service mesh', 'envoy', 'sidecar', 'istiod', 'mtls', 'cncf'],
  links: [{ label: 'Istio standard metrics', url: 'https://istio.io/latest/docs/reference/config/metrics/' }],
  tagMap: { datadog: { destination_workload_namespace: 'destination_workload_namespace' } },
  metrics: [
    count('istio_requests_total', 'request', 'Requests between workloads (by reporter, source, destination and response code).', { datadog: 'istio.mesh.request.count' }, true),
    dist('istio_request_duration_milliseconds', 'millisecond', 'Request duration.', { datadog: 'istio.mesh.request.duration.milliseconds' }),
    count('istio_tcp_connections_opened_total', 'connection', 'TCP connections opened.', { datadog: 'istio.mesh.tcp.connections_opened.total' }),
    count('istio_tcp_sent_bytes_total', 'byte', 'TCP bytes sent.', { datadog: 'istio.mesh.tcp.send_bytes.total' }),
    count('istio_tcp_received_bytes_total', 'byte', 'TCP bytes received.', { datadog: 'istio.mesh.tcp.received_bytes.total' }),
    count('pilot_xds_pushes', 'push', 'xDS pushes from istiod, by type.', { datadog: 'istio.pilot.xds.pushes.count' }),
    gauge('pilot_xds', 'proxy', 'Proxies connected to istiod.', { datadog: 'istio.pilot.xds' }),
    count('pilot_total_xds_rejects', 'config', 'Configurations rejected by proxies.', { datadog: 'istio.pilot.total_xds_rejects.count' }),
    dist('pilot_proxy_convergence_time', 'second', 'Delay between a config change and all proxies receiving it.', { datadog: 'istio.pilot.proxy_convergence_time' }),
  ],
  sources: [
    promGuide({
      exporter: 'Istio (sidecars and istiod)',
      port: 15020,
      job: 'istio-mesh',
      path: '/stats/prometheus',
      intro: 'Sidecars merge application and Envoy metrics on port 15020; istiod serves control-plane metrics on 15014. Scrape both with kubernetes_sd_configs (pod annotations prometheus.io/scrape are set by Istio).',
    }),
    ddGuide({
      check: 'istio',
      config: `init_config:

instances:
  - use_openmetrics: true
    istio_mesh_endpoint: http://istio-proxy.<namespace>:15020/stats/prometheus
    istiod_endpoint: http://istiod.istio-system:15014/metrics`,
    }),
    ...fileLogsGuides({ source: 'istio', paths: ['/var/log/containers/*istio-proxy*.log'], service: 'istio-proxy' }),
  ],
  logs: [
    {
      source: 'istio',
      title: 'Sidecar access log and istiod',
      processors: [
        { type: 'grok', name: 'Parse', rules: [ENVOY_ACCESS_RULE, '%{TIMESTAMP_ISO8601:date}\\s+%{WORD:level}\\s+%{NOTSPACE:istio.scope}\\s+%{GREEDYDATA:msg}'] },
        ...httpStatus(),
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '[2024-05-01T12:00:01.310Z] "GET /api/orders HTTP/1.1" 200 - via_upstream - "-" 0 1534 23 21 "-" "Go-http-client/1.1" "cc21d9b0-cf5c-432b-8c7e-98aeb7988cd2" "orders.shop.svc.cluster.local:8080" "10.0.2.1:8080"',
        '[2024-05-01T12:00:02.001Z] "POST /api/checkout HTTP/1.1" 503 UF upstream_reset_before_response_started{connection_failure} - "-" 0 91 5 - "-" "Go-http-client/1.1" "1f0d2c4e-1111-4b3e-9d7a-5f6a7b8c9d0e" "checkout.shop.svc.cluster.local:8080" "10.0.2.9:8080"',
        '2024-05-01T12:00:03.123456Z\twarn\tads\tADS:CDS: ACK ERROR sidecar~10.0.2.9~checkout-1.shop: Internal:Proto constraint validation failed',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@envoy.response_code_details': 'via_upstream' },
        '1': { status: 'error', '@envoy.response_flags': 'UF' },
        '2': { status: 'warn', '@istio.scope': 'ads' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Istio mesh overview',
      description: 'Requests, errors and latency per destination workload, plus the control plane.',
      vars: [{ name: 'namespace', tag: 'destination_workload_namespace' }],
      varMetric: 'istio_requests_total',
      rows: [
        row(
          3,
          qv('Mesh requests', `sum:istio_requests_total${W}.as_rate()`, { unit: 'request/second' }),
          qv('5xx ratio', [`sum:istio_requests_total{response_code:5*,destination_workload_namespace:$namespace,reporter:destination}.as_count()`, `sum:istio_requests_total${W}.as_count()`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('p95 latency', `p95:istio_request_duration_milliseconds${W}`, { unit: 'millisecond' }),
          qv('Connected proxies', 'sum:pilot_xds{*}', { unit: 'proxy' }),
        ),
        row(
          5,
          ts('Requests by destination workload', `sum:istio_requests_total${W} by {destination_workload}.as_rate()`, { unit: 'request/second' }),
          ts('p95 latency by destination workload', `p95:istio_request_duration_milliseconds${W} by {destination_workload}`, { unit: 'millisecond' }),
        ),
        row(
          5,
          table('Workloads', [`sum:istio_requests_total${W} by {destination_workload}.as_count()`, `sum:istio_requests_total{response_code:5*,destination_workload_namespace:$namespace,reporter:destination} by {destination_workload}.as_count()`], { aliases: ['Requests', '5xx'], reducer: 'sum' }),
          top('Callers seeing 5xx', `sum:istio_requests_total{response_code:5*,destination_workload_namespace:$namespace,reporter:source} by {source_workload,destination_workload}.as_count()`, { reducer: 'sum', w: 3 }),
          monitorSummary('istio', { w: 3 }),
        ),
        row(
          4,
          ts('xDS pushes by type', 'sum:pilot_xds_pushes{*} by {type}.as_count()', { display: 'bars', stacked: true }),
          ts('Proxy convergence (p99)', 'p99:pilot_proxy_convergence_time{*}', { unit: 'second', w: 3 }),
          ts('TCP traffic', [`sum:istio_tcp_sent_bytes_total{*}.as_rate()`, `sum:istio_tcp_received_bytes_total{*}.as_rate()`], { unit: 'byte/second', w: 3 }),
        ),
        row(6, logStream('source:istio', { title: 'Sidecar access log', columns: ['host', 'status', 'http.method', 'http.status_code', 'envoy.response_flags', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('workload-5xx', 'Mesh workload 5xx ratio is high', ['sum:istio_requests_total{response_code:5*,reporter:destination} by {destination_workload_namespace,destination_workload}.as_count()', 'sum:istio_requests_total{reporter:destination} by {destination_workload_namespace,destination_workload}.as_count()'], 'a / b * 100', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      severity: 'high',
      description: 'Share of requests to the workload answered with 5xx, as reported by its sidecar.',
      message: msg('{{value}}% of requests to {{group.destination_workload}} ({{group.destination_workload_namespace}}) fail.'),
    }),
    metricMonitor('xds-rejects', 'Proxies are rejecting Istio configuration', 'sum:pilot_total_xds_rejects{*}.as_count()', {
      critical: 0,
      aggregation: 'sum',
      description: 'A sidecar refused the configuration istiod pushed; its routes are stale.',
      message: msg('{{value}} xDS configs were rejected.', 'Run istioctl analyze and check the istiod log.'),
    }),
    metricMonitor('latency', 'Mesh workload latency is high', 'p95:istio_request_duration_milliseconds{reporter:destination} by {destination_workload}', {
      critical: 2000,
      warning: 1000,
      multiAlert: true,
      recommended: false,
      description: 'p95 server-side request duration over 5 minutes.',
      message: msg('p95 latency of {{group.destination_workload}} is {{value}} ms.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['istio_', 'pilot_'], datadog: ['istio.'] },
    logSources: ['istio', 'istio-proxy', 'istiod'],
  },
});
