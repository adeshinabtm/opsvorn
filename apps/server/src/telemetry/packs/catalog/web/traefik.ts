import { board, count, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';
import { httpDetails, httpStatus } from './_http';

const S = '{service:$service}';

export default definePack({
  id: 'traefik',
  name: 'Traefik',
  version: '1.0.0',
  category: 'web',
  canonical: 'prometheus',
  description: 'Requests, error ratio and latency per entrypoint and service, open connections, server health, retries and config reloads for Traefik Proxy.',
  overview: `Traefik exposes Prometheus metrics for entrypoints, routers and services. This pack charts requests by status code, p95 latency, open connections, unhealthy servers and retries, and flags failed configuration reloads (pair it with an Opsvorn certificate monitor for the TLS certificates Traefik serves).

Access logs in Common Log Format or JSON are parsed into http.* attributes with the router, service and duration.`,
  logo: { monogram: 'Tr', color: '#24A1C1' },
  keywords: ['traefik', 'ingress', 'reverse proxy', 'kubernetes ingress', 'load balancer', 'lets encrypt'],
  links: [{ label: 'Traefik Prometheus metrics', url: 'https://doc.traefik.io/traefik/observability/metrics/prometheus/' }],
  metrics: [
    count('traefik_service_requests_total', 'request', 'Requests per service, by code and method.', {}, true),
    dist('traefik_service_request_duration_seconds', 'second', 'Request duration per service.', {}),
    count('traefik_entrypoint_requests_total', 'request', 'Requests per entrypoint, by code.', {}, true),
    dist('traefik_entrypoint_request_duration_seconds', 'second', 'Request duration per entrypoint.', {}),
    gauge('traefik_open_connections', 'connection', 'Open connections per entrypoint.', {}),
    gauge('traefik_service_server_up', null, '1 when a server passes health checks.', {}),
    count('traefik_service_retries_total', 'request', 'Request retries per service.', {}),
    gauge('traefik_config_last_reload_success', null, 'Timestamp of the last successful configuration reload.', {}),
    count('traefik_config_reloads_failure_total', 'reload', 'Failed configuration reloads.', {}),
    gauge('traefik_tls_certs_not_after', 'second', 'Certificate expiry as a Unix timestamp.', {}),
  ],
  sources: [
    promGuide({
      exporter: "Traefik's built-in metrics",
      port: 8080,
      job: 'traefik',
      intro: 'Enable metrics with --metrics.prometheus=true (and --metrics.prometheus.addServicesLabels=true). They are served on the traefik entrypoint at /metrics.',
    }),
    ...fileLogsGuides({ source: 'traefik', paths: ['/var/log/traefik/access.log', '/var/log/traefik/traefik.log'], service: 'traefik' }),
  ],
  logs: [
    {
      source: 'traefik',
      title: 'Access and server logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{HTTP_ACCESS_COMBINED} %{INT:traefik.request_count:int} "%{DATA:traefik.router}" "%{DATA:traefik.server_url}" %{INT:duration_ms:int}ms.*',
            '%{HTTP_ACCESS_COMBINED}.*',
            'time="%{DATA:date}" level=%{WORD:level} msg="%{DATA:msg}"%{GREEDYDATA:traefik.fields}',
          ],
        },
        { type: 'remap', name: 'JSON status', sources: ['DownstreamStatus'], target: 'http.status_code', targetFormat: 'integer' },
        { type: 'remap', name: 'JSON method', sources: ['RequestMethod'], target: 'http.method' },
        { type: 'remap', name: 'JSON path', sources: ['RequestPath'], target: 'http.url' },
        { type: 'remap', name: 'JSON router', sources: ['RouterName'], target: 'traefik.router' },
        { type: 'remap', name: 'JSON service', sources: ['ServiceName'], target: 'traefik.service' },
        { type: 'remap', name: 'JSON client', sources: ['ClientHost'], target: 'network.client.ip' },
        { type: 'arithmetic', name: 'JSON duration', target: 'duration_ms', expression: '@Duration / 1000000' },
        ...httpStatus(),
        ...httpDetails,
      ],
      samples: [
        '10.0.0.7 - - [01/May/2024:12:00:01 +0000] "GET /api/orders HTTP/1.1" 200 1534 "-" "Mozilla/5.0 (X11; Linux x86_64) Firefox/125.0" 1042 "orders@docker" "http://172.18.0.5:8080" 12ms',
        '{"ClientHost":"10.0.0.8","DownstreamStatus":502,"Duration":31000000,"RequestMethod":"POST","RequestPath":"/api/checkout","RouterName":"checkout@kubernetescrd","ServiceName":"checkout@kubernetescrd","level":"info","msg":"","time":"2024-05-01T12:00:02Z"}',
        'time="2024-05-01T12:00:03Z" level=error msg="Cannot create service" error="service not found" providerName=kubernetescrd',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@traefik.router': 'orders@docker', '@duration_ms': 12 },
        '1': { status: 'error', '@http.status_code': 502, '@traefik.service': 'checkout@kubernetescrd', '@duration_ms': 31 },
        '2': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Traefik overview',
      description: 'Traffic, errors and latency per service and entrypoint, with server health and certificates.',
      vars: ['service'],
      varMetric: 'traefik_service_requests_total',
      rows: [
        row(
          3,
          qv('Requests', `sum:traefik_service_requests_total${S}.as_rate()`, { unit: 'request/second' }),
          qv('5xx ratio', [`sum:traefik_service_requests_total{code:5*,service:$service}.as_count()`, `sum:traefik_service_requests_total${S}.as_count()`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('p95 latency', `p95:traefik_service_request_duration_seconds${S}`, { unit: 'second' }),
          qv('Healthy servers', `sum:traefik_service_server_up${S}`, { unit: 'server', below: true, crit: 1 }),
        ),
        row(
          5,
          ts('Requests by service', `sum:traefik_service_requests_total${S} by {service}.as_rate()`, { unit: 'request/second' }),
          ts('Responses by code', `sum:traefik_service_requests_total${S} by {code}.as_count()`, { display: 'bars', stacked: true }),
        ),
        row(
          5,
          ts('p95 latency by service', `p95:traefik_service_request_duration_seconds${S} by {service}`, { unit: 'second' }),
          ts('Open connections by entrypoint', `sum:traefik_open_connections{*} by {entrypoint}`, { unit: 'connection' }),
        ),
        row(
          5,
          top('Slowest services', `p95:traefik_service_request_duration_seconds${S} by {service}`, { unit: 'second' }),
          top('Retries by service', `sum:traefik_service_retries_total${S} by {service}.as_count()`, { reducer: 'sum' }),
          monitorSummary('traefik', { w: 4 }),
        ),
        row(6, logStream('source:traefik', { title: 'Access log', columns: ['host', 'status', 'http.method', 'http.status_code', 'traefik.router', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('service-5xx', 'Traefik service 5xx ratio is high', ['sum:traefik_service_requests_total{code:5*} by {service}.as_count()', 'sum:traefik_service_requests_total{*} by {service}.as_count()'], 'a / b * 100', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      severity: 'high',
      description: 'Share of requests to the service answered with 5xx over 5 minutes.',
      message: msg('{{value}}% of requests to {{group.service}} fail with 5xx.'),
    }),
    metricMonitor('config-reload-failures', 'Traefik failed to reload its configuration', 'sum:traefik_config_reloads_failure_total{*}.as_count()', {
      critical: 0,
      aggregation: 'sum',
      description: 'A provider produced a configuration Traefik rejected; routes may be stale.',
      message: msg('{{value}} configuration reloads failed.', 'Read the Traefik server log for the provider error.'),
    }),
    metricMonitor('latency', 'Traefik service latency is high', 'p95:traefik_service_request_duration_seconds{*} by {service}', {
      critical: 2,
      warning: 1,
      multiAlert: true,
      recommended: false,
      description: 'p95 request duration over 5 minutes.',
      message: msg('p95 latency of {{group.service}} is {{value}}s.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['traefik_'] },
    logSources: ['traefik'],
  },
});
