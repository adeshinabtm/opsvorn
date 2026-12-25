import { board, count, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';
import { httpDetails, httpStatus } from './_http';

const S = '{server:$server}';

export default definePack({
  id: 'caddy',
  name: 'Caddy',
  version: '1.0.0',
  category: 'web',
  canonical: 'prometheus',
  description: 'Requests in flight, request rate, errors and latency per Caddy server and handler, reverse-proxy upstream health and structured access logs.',
  overview: `Caddy serves Prometheus metrics from its admin endpoint: requests and errors per server and handler, request duration and response sizes, requests in flight and the health of reverse_proxy upstreams. Its structured JSON access logs are mapped to http.* attributes (method, URL, status, client IP, duration) so they line up with every other web server.`,
  logo: { monogram: 'Ca', color: '#1F88C0' },
  keywords: ['caddy', 'web server', 'reverse proxy', 'automatic https', 'golang'],
  links: [{ label: 'Caddy metrics', url: 'https://caddyserver.com/docs/metrics' }],
  metrics: [
    count('caddy_http_requests_total', 'request', 'Requests per server and handler.', {}, true),
    dist('caddy_http_request_duration_seconds', 'second', 'Round-trip request duration.', {}),
    gauge('caddy_http_requests_in_flight', 'request', 'Requests currently being handled.', {}),
    count('caddy_http_request_errors_total', 'error', 'Requests that errored in a handler.', {}),
    dist('caddy_http_response_size_bytes', 'byte', 'Response body size.', {}),
    gauge('caddy_reverse_proxy_upstreams_healthy', null, '1 when the reverse_proxy upstream is healthy.', {}),
    gauge('caddy_config_last_reload_successful', null, '1 when the last config reload succeeded.', {}),
  ],
  sources: [
    promGuide({
      exporter: "Caddy's admin endpoint",
      port: 2019,
      job: 'caddy',
      intro: 'Turn on per-server metrics with the global option { servers { metrics } } (Caddy 2.6+). Metrics are served on the admin listener at /metrics.',
    }),
    ...fileLogsGuides({ source: 'caddy', paths: ['/var/log/caddy/access.log'], service: 'caddy' }),
  ],
  logs: [
    {
      source: 'caddy',
      title: 'Structured access log',
      processors: [
        { type: 'remap', name: 'Status code', sources: ['status'], target: 'http.status_code', targetFormat: 'integer' },
        { type: 'remap', name: 'Method', sources: ['request.method'], target: 'http.method' },
        { type: 'remap', name: 'URL', sources: ['request.uri'], target: 'http.url' },
        { type: 'remap', name: 'Host', sources: ['request.host'], target: 'http.host' },
        { type: 'remap', name: 'Client', sources: ['request.client_ip', 'request.remote_ip'], target: 'network.client.ip' },
        { type: 'remap', name: 'Bytes', sources: ['size'], target: 'network.bytes_written' },
        { type: 'arithmetic', name: 'Duration', target: 'duration_ms', expression: '@duration * 1000' },
        ...httpStatus(),
        { type: 'url_parser', name: 'URL details' },
      ],
      samples: [
        '{"level":"info","ts":1714564801.12,"logger":"http.log.access.log0","msg":"handled request","request":{"remote_ip":"10.0.0.7","client_ip":"10.0.0.7","proto":"HTTP/2.0","method":"GET","host":"shop.example.com","uri":"/api/orders?page=2"},"bytes_read":0,"duration":0.0123,"size":1534,"status":200}',
        '{"level":"error","ts":1714564802.5,"logger":"http.log.access.log0","msg":"handled request","request":{"remote_ip":"10.0.0.8","method":"POST","host":"shop.example.com","uri":"/api/checkout"},"duration":3.2,"size":0,"status":502}',
        '{"level":"warn","ts":1714564803.0,"logger":"tls","msg":"stapling OCSP","error":"no OCSP stapling for [shop.example.com]: no OCSP server specified in certificate"}',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@http.method': 'GET', '@duration_ms': 12.3, '@http.url_details.path': '/api/orders' },
        '1': { status: 'error', '@http.status_code': 502 },
        '2': { status: 'warn' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Caddy overview',
      description: 'Traffic, errors and latency per server, plus upstream health.',
      vars: ['server'],
      varMetric: 'caddy_http_requests_total',
      rows: [
        row(
          3,
          qv('Requests', `sum:caddy_http_requests_total${S}.as_rate()`, { unit: 'request/second' }),
          qv('In flight', `sum:caddy_http_requests_in_flight${S}`, { unit: 'request' }),
          qv('Handler errors', `sum:caddy_http_request_errors_total${S}.as_count()`, { unit: 'error', reducer: 'sum', warn: 1, crit: 50 }),
          qv('p95 latency', `p95:caddy_http_request_duration_seconds${S}`, { unit: 'second' }),
        ),
        row(
          5,
          ts('Requests by handler', `sum:caddy_http_requests_total${S} by {handler}.as_rate()`, { unit: 'request/second' }),
          ts('Responses by status class (logs)', lq('source:caddy @http.status_code:*', { groupBy: ['@http.status_category'] }), { display: 'bars' }),
        ),
        row(
          5,
          ts('Latency', [`p50:caddy_http_request_duration_seconds${S}`, `p95:caddy_http_request_duration_seconds${S}`, `p99:caddy_http_request_duration_seconds${S}`], { unit: 'second' }),
          ts('Upstream health', `min:caddy_reverse_proxy_upstreams_healthy{*} by {upstream}`, { display: 'line' }),
        ),
        row(
          5,
          top('URLs returning 5xx (logs)', lq('source:caddy @http.status_code:>=500', { groupBy: ['@http.url_details.path'], limit: 10 }), { reducer: 'sum' }),
          top('Slowest hosts (logs)', lq('source:caddy @duration_ms:*', { groupBy: ['@http.host'], agg: 'p95', field: 'duration_ms', limit: 10 }), { unit: 'millisecond' }),
          monitorSummary('caddy', { w: 4 }),
        ),
        row(6, logStream('source:caddy', { title: 'Access log', columns: ['host', 'status', 'http.method', 'http.status_code', 'http.url', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('error-ratio', 'Caddy handler error ratio is high', ['sum:caddy_http_request_errors_total{*} by {server}.as_count()', 'sum:caddy_http_requests_total{*} by {server}.as_count()'], 'a / b * 100', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      severity: 'high',
      description: 'Share of requests that errored inside a handler over 5 minutes.',
      message: msg('{{value}}% of requests on {{group.server}} errored.'),
    }),
    metricMonitor('upstream-down', 'Caddy reverse_proxy upstream is unhealthy', 'min:caddy_reverse_proxy_upstreams_healthy{*} by {upstream}', {
      critical: 0,
      comparator: '<=',
      aggregation: 'max',
      multiAlert: true,
      recommended: false,
      description: 'An upstream failed its active or passive health checks for 5 minutes.',
      message: msg('Upstream {{group.upstream}} is unhealthy.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['caddy_'] },
    logSources: ['caddy'],
  },
});
