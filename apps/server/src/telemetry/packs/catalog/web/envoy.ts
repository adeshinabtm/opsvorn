import { board, count, ddGuide, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';
import { ENVOY_ACCESS_RULE, httpDetails, httpStatus } from './_http';

const C = '{envoy_cluster_name:$cluster}';

export default definePack({
  id: 'envoy',
  name: 'Envoy Proxy',
  version: '1.0.0',
  category: 'web',
  canonical: 'prometheus',
  description: 'Upstream request rates, 5xx ratio, latency, connection failures, retries and healthy hosts per Envoy cluster, plus downstream traffic and access logs.',
  overview: `Envoy's admin endpoint exposes thousands of stats; this pack picks the ones that matter for every upstream cluster: requests and responses by code class, request time percentiles, active connections, connect failures, timeouts and retries, outlier ejections and healthy versus total members, plus downstream HTTP traffic per listener.

Access logs in Envoy's default format are parsed for response flags (UH, UF, UT, NR…), upstream host, bytes and duration.`,
  logo: { monogram: 'E', color: '#AC6199' },
  keywords: ['envoy', 'proxy', 'service mesh', 'sidecar', 'cncf', 'gateway', 'xds'],
  links: [{ label: 'Envoy statistics', url: 'https://www.envoyproxy.io/docs/envoy/latest/configuration/upstream/cluster_manager/cluster_stats' }],
  tagMap: { datadog: { envoy_cluster_name: 'envoy_cluster', envoy_response_code_class: 'code_class' } },
  metrics: [
    count('envoy_cluster_upstream_rq_total', 'request', 'Upstream requests per cluster.', { datadog: 'envoy.cluster.upstream_rq.count' }, true),
    count('envoy_cluster_upstream_rq_xx', 'response', 'Upstream responses by code class (envoy_response_code_class).', { datadog: 'envoy.cluster.upstream_rq_xx.count' }),
    dist('envoy_cluster_upstream_rq_time', 'millisecond', 'Upstream request time.', { datadog: 'envoy.cluster.upstream_rq_time' }),
    gauge('envoy_cluster_upstream_cx_active', 'connection', 'Active upstream connections.', { datadog: 'envoy.cluster.upstream_cx_active' }),
    count('envoy_cluster_upstream_cx_connect_fail', 'connection', 'Upstream connection failures.', { datadog: 'envoy.cluster.upstream_cx_connect_fail.count' }),
    count('envoy_cluster_upstream_rq_timeout', 'request', 'Upstream requests that timed out.', { datadog: 'envoy.cluster.upstream_rq_timeout.count' }),
    count('envoy_cluster_upstream_rq_retry', 'request', 'Upstream request retries.', { datadog: 'envoy.cluster.upstream_rq_retry.count' }),
    gauge('envoy_cluster_membership_healthy', 'host', 'Healthy hosts in the cluster.', { datadog: 'envoy.cluster.membership_healthy' }),
    gauge('envoy_cluster_membership_total', 'host', 'Hosts in the cluster.', { datadog: 'envoy.cluster.membership_total' }),
    gauge('envoy_cluster_outlier_detection_ejections_active', 'host', 'Hosts currently ejected by outlier detection.', { datadog: 'envoy.cluster.outlier_detection.ejections_active' }),
    count('envoy_http_downstream_rq_total', 'request', 'Downstream requests per HTTP connection manager.', { datadog: 'envoy.http.downstream_rq.count' }),
    gauge('envoy_http_downstream_cx_active', 'connection', 'Active downstream connections.', { datadog: 'envoy.http.downstream_cx_active' }),
    gauge('envoy_server_live', null, '1 while the server is live (not draining).', { datadog: 'envoy.server.live' }),
  ],
  sources: [
    promGuide({
      exporter: 'the Envoy admin endpoint',
      port: 9901,
      job: 'envoy',
      path: '/stats/prometheus',
      intro: 'Envoy serves Prometheus stats on its admin listener; no exporter is needed. Keep the admin port private.',
    }),
    ddGuide({
      check: 'envoy',
      config: `init_config:

instances:
  - openmetrics_endpoint: http://localhost:9901/stats/prometheus`,
      logs: `- type: file
  path: /var/log/envoy/access.log
  source: envoy
  service: envoy`,
    }),
    ...fileLogsGuides({ source: 'envoy', paths: ['/var/log/envoy/access.log'], service: 'envoy' }),
  ],
  logs: [
    {
      source: 'envoy',
      title: 'Access log',
      processors: [
        { type: 'grok', name: 'Parse', rules: [ENVOY_ACCESS_RULE, '\\[%{TIMESTAMP_ISO8601:date}\\]\\[%{INT}\\]\\[%{WORD:level}\\]\\[%{WORD:envoy.component}\\] %{GREEDYDATA:msg}'] },
        ...httpStatus(),
        ...httpDetails,
      ],
      samples: [
        '[2024-05-01T12:00:01.310Z] "GET /api/orders HTTP/1.1" 200 - 0 1534 23 21 "10.0.35.28" "Mozilla/5.0 (X11; Linux x86_64) Firefox/125.0" "cc21d9b0-cf5c-432b-8c7e-98aeb7988cd2" "shop.example.com" "10.0.2.1:8080"',
        '[2024-05-01T12:00:02.001Z] "POST /api/checkout HTTP/2" 503 UF upstream_reset_before_response_started{connection_failure} - "delayed_connect_error:_111" 0 91 5 - "-" "curl/8.4.0" "1f0d2c4e-1111-4b3e-9d7a-5f6a7b8c9d0e" "shop.example.com" "10.0.2.9:8080"',
        '[2024-05-01 12:00:03.456][14][warning][config] [source/common/config/grpc_stream.h:191] StreamAggregatedResources gRPC config stream closed: 14, upstream connect error',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@duration_ms': 23, '@envoy.upstream_host': '10.0.2.1:8080' },
        '1': { status: 'error', '@envoy.response_flags': 'UF', '@http.status_code': 503 },
        '2': { status: 'warn', '@envoy.component': 'config' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Envoy overview',
      description: 'Upstream cluster health and downstream traffic.',
      vars: [{ name: 'cluster', tag: 'envoy_cluster_name' }],
      varMetric: 'envoy_cluster_upstream_rq_total',
      rows: [
        row(
          3,
          qv('Upstream requests', `sum:envoy_cluster_upstream_rq_total${C}.as_rate()`, { unit: 'request/second' }),
          qv('Upstream 5xx ratio', [`sum:envoy_cluster_upstream_rq_xx{envoy_response_code_class:5,envoy_cluster_name:$cluster}.as_count()`, `sum:envoy_cluster_upstream_rq_total${C}.as_count()`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('p99 upstream time', `p99:envoy_cluster_upstream_rq_time${C}`, { unit: 'millisecond' }),
          qv('Healthy hosts', [`sum:envoy_cluster_membership_healthy${C}`, `sum:envoy_cluster_membership_total${C}`], { formula: 'a / b * 100', unit: 'percent', below: true, warn: 90, crit: 50 }),
        ),
        row(
          5,
          ts('Upstream requests by cluster', `sum:envoy_cluster_upstream_rq_total${C} by {envoy_cluster_name}.as_rate()`, { unit: 'request/second' }),
          ts('Responses by code class', `sum:envoy_cluster_upstream_rq_xx${C} by {envoy_response_code_class}.as_count()`, { display: 'bars', stacked: true }),
        ),
        row(
          5,
          ts('Upstream time', [`p50:envoy_cluster_upstream_rq_time${C}`, `p95:envoy_cluster_upstream_rq_time${C}`, `p99:envoy_cluster_upstream_rq_time${C}`], { unit: 'millisecond' }),
          ts('Failures', [`sum:envoy_cluster_upstream_cx_connect_fail${C}.as_count()`, `sum:envoy_cluster_upstream_rq_timeout${C}.as_count()`, `sum:envoy_cluster_upstream_rq_retry${C}.as_count()`], { display: 'bars' }),
        ),
        row(
          5,
          top('Ejected hosts by cluster', `max:envoy_cluster_outlier_detection_ejections_active${C} by {envoy_cluster_name}`, { unit: 'host' }),
          top('Response flags (logs)', lq('source:envoy @envoy.response_flags:* -@envoy.response_flags:"-"', { groupBy: ['@envoy.response_flags'], limit: 10 }), { reducer: 'sum' }),
          monitorSummary('envoy', { w: 4 }),
        ),
        row(
          5,
          ts('Downstream requests', `sum:envoy_http_downstream_rq_total{*} by {envoy_http_conn_manager_prefix}.as_rate()`, { unit: 'request/second' }),
          ts('Active connections', [`sum:envoy_http_downstream_cx_active{*}`, `sum:envoy_cluster_upstream_cx_active${C}`], { unit: 'connection' }),
        ),
        row(6, logStream('source:envoy', { title: 'Access log', columns: ['host', 'status', 'http.method', 'http.status_code', 'envoy.response_flags', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('upstream-5xx', 'Envoy upstream 5xx ratio is high', ['sum:envoy_cluster_upstream_rq_xx{envoy_response_code_class:5} by {envoy_cluster_name}.as_count()', 'sum:envoy_cluster_upstream_rq_total{*} by {envoy_cluster_name}.as_count()'], 'a / b * 100', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      severity: 'high',
      description: 'Share of upstream responses that are 5xx over 5 minutes.',
      message: msg('{{value}}% of requests to {{group.envoy_cluster_name}} fail with 5xx.', 'Check response flags in the access log (UF = connect failure, UO = overflow, UT = timeout).'),
    }),
    formulaMonitor('healthy-hosts', 'Envoy cluster lost healthy hosts', ['min:envoy_cluster_membership_healthy{*} by {envoy_cluster_name}', 'max:envoy_cluster_membership_total{*} by {envoy_cluster_name}'], 'a / b * 100', {
      critical: 50,
      warning: 90,
      comparator: '<',
      multiAlert: true,
      description: 'Share of cluster members passing health checks.',
      message: msg('Only {{value}}% of hosts in {{group.envoy_cluster_name}} are healthy.'),
    }),
    metricMonitor('connect-failures', 'Envoy cannot connect upstream', 'sum:envoy_cluster_upstream_cx_connect_fail{*} by {envoy_cluster_name}.as_count()', {
      critical: 50,
      warning: 5,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Connection failures to upstream hosts over 5 minutes.',
      message: msg('{{value}} connect failures to {{group.envoy_cluster_name}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['envoy_'], datadog: ['envoy.'] },
    logSources: ['envoy'],
  },
});
