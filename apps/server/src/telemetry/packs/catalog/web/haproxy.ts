import { board, count, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logStream, lq, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, row, top, ts } from '../../build';
import { httpStatus } from './_http';

const P = '{proxy:$proxy}';

export default definePack({
  id: 'haproxy',
  name: 'HAProxy',
  version: '1.0.0',
  category: 'web',
  canonical: 'prometheus',
  description: 'Sessions, request rates, 5xx responses, queues, response times and server health for HAProxy frontends and backends.',
  overview: `Watch every frontend and backend: current sessions, HTTP requests and responses by status class, backend queues and average response time, connection errors and the number of active servers, plus parsed HTTP logs with HAProxy timers (Tq/Tw/Tc/Tr/Tt), termination state and the frontend/backend/server that handled each request.

Metrics come from HAProxy's built-in Prometheus exporter (http-request use-service prometheus-exporter), the Datadog Agent haproxy check (OpenMetrics mode) or the OpenTelemetry Collector haproxy receiver.`,
  logo: { monogram: 'HA', color: '#106DA9' },
  keywords: ['haproxy', 'load balancer', 'reverse proxy', 'tcp', 'http', 'backend'],
  links: [{ label: 'HAProxy Prometheus exporter', url: 'https://www.haproxy.com/documentation/haproxy-configuration-tutorials/alerts-and-monitoring/prometheus/' }],
  tagMap: { otel: { proxy: 'haproxy.proxy_name' } },
  metrics: [
    gauge('haproxy_frontend_current_sessions', 'session', 'Current sessions per frontend.', { datadog: 'haproxy.frontend.current_sessions', otel: gg('haproxy.sessions.count', 'haproxy.service_name:FRONTEND') }, true),
    count('haproxy_frontend_http_requests_total', 'request', 'HTTP requests per frontend.', { datadog: 'haproxy.frontend.http_requests.count', otel: 'haproxy.requests.total' }, true),
    count('haproxy_frontend_http_responses_total', 'response', 'HTTP responses per frontend, by code class.', { datadog: 'haproxy.frontend.http_responses.count' }),
    count('haproxy_backend_http_responses_total', 'response', 'HTTP responses per backend, by code class.', { datadog: 'haproxy.backend.http_responses.count' }),
    gauge('haproxy_backend_current_queue', 'request', 'Requests queued waiting for a server.', { datadog: 'haproxy.backend.current_queue', otel: 'haproxy.requests.queued' }),
    gauge('haproxy_backend_response_time_average_seconds', 'second', 'Average response time over the last 1024 requests.', { datadog: 'haproxy.backend.response_time_average_seconds' }),
    gauge('haproxy_backend_active_servers', 'server', 'Active servers in the backend.', { datadog: 'haproxy.backend.active_servers' }),
    count('haproxy_backend_connection_errors_total', 'error', 'Failed connections to servers.', { datadog: 'haproxy.backend.connection_errors.count', otel: 'haproxy.connections.errors' }),
    count('haproxy_frontend_bytes_in_total', 'byte', 'Bytes received by frontends.', { datadog: 'haproxy.frontend.bytes_in.count', otel: 'haproxy.bytes.input' }),
    count('haproxy_frontend_bytes_out_total', 'byte', 'Bytes sent by frontends.', { datadog: 'haproxy.frontend.bytes_out.count', otel: 'haproxy.bytes.output' }),
  ],
  sources: [
    promGuide({
      exporter: "HAProxy's built-in exporter",
      port: 8405,
      job: 'haproxy',
      intro: 'Add a frontend that serves metrics (HAProxy 2.4+ ships the exporter): frontend prometheus / bind :8405 / http-request use-service prometheus-exporter if { path /metrics }.',
    }),
    ddGuide({
      check: 'haproxy',
      intro: 'Expose the built-in Prometheus endpoint, then point the Agent haproxy check at it in OpenMetrics mode.',
      config: `init_config:

instances:
  - use_openmetrics: true
    openmetrics_endpoint: http://localhost:8405/metrics`,
      logs: `- type: udp
  port: 10518
  source: haproxy
  service: haproxy`,
    }),
    otelGuide({ receiver: 'haproxy', config: `endpoint: http://localhost:8404/stats
collection_interval: 15s` }),
    ...fileLogsGuides({ source: 'haproxy', paths: ['/var/log/haproxy.log'], service: 'haproxy' }),
  ],
  logs: [
    {
      source: 'haproxy',
      title: 'HTTP and TCP logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '(?:%{SYSLOGTIMESTAMP} %{NOTSPACE} %{NOTSPACE}: )?%{IP:network.client.ip}:%{INT:network.client.port:int} \\[%{DATA:date_access}\\] %{NOTSPACE:haproxy.frontend} %{NOTSPACE:haproxy.backend}/%{NOTSPACE:haproxy.server} %{INT:haproxy.tq:int}/%{INT:haproxy.tw:int}/%{INT:haproxy.tc:int}/%{INT:haproxy.tr:int}/%{INT:duration_ms:int} %{INT:http.status_code:int} %{INT:network.bytes_written:int} %{NOTSPACE} %{NOTSPACE} %{NOTSPACE:haproxy.termination_state} %{NOTSPACE:haproxy.conn_counts} %{NOTSPACE:haproxy.queues}(?: \\{[^}]*\\})* "%{WORD:http.method} %{NOTSPACE:http.url}(?: HTTP/%{NUMBER:http.version})?"',
            '(?:%{SYSLOGTIMESTAMP} %{NOTSPACE} %{NOTSPACE}: )?%{IP:network.client.ip}:%{INT:network.client.port:int} \\[%{DATA:date_access}\\] %{NOTSPACE:haproxy.frontend} %{NOTSPACE:haproxy.backend}/%{NOTSPACE:haproxy.server} %{INT:haproxy.tw:int}/%{INT:haproxy.tc:int}/%{INT:duration_ms:int} %{INT:network.bytes_written:int} %{NOTSPACE:haproxy.termination_state} .*',
            '(?:%{SYSLOGTIMESTAMP} %{NOTSPACE} %{NOTSPACE}: )?%{GREEDYDATA:msg}',
          ],
        },
        {
          type: 'category',
          name: 'Server events',
          target: 'level',
          rules: [
            { query: '"has no server available"', value: 'critical' },
            { query: '"is DOWN"', value: 'error' },
            { query: '"is UP"', value: 'info' },
          ],
        },
        ...httpStatus(),
      ],
      samples: [
        '10.0.1.2:33317 [01/May/2024:12:00:01.655] http-in api/srv1 10/0/30/69/109 200 2750 - - ---- 1/1/1/1/0 0/0 "GET /api/orders HTTP/1.1"',
        'May  1 12:00:02 lb1 haproxy[14389]: 10.0.1.3:33318 [01/May/2024:12:00:02.101] http-in api/srv2 0/0/-1/-1/3001 503 212 - - SC-- 4/4/3/0/3 0/0 {shop.example.com} "POST /api/checkout HTTP/1.1"',
        '10.0.1.4:51234 [01/May/2024:12:00:03.000] pg-in pg/db1 1/0/5003 1200 sD 2/2/2/1/0 0/0',
        'Server api/srv2 is DOWN, reason: Layer4 connection problem, info: "Connection refused", check duration: 0ms. 1 active and 0 backup servers left.',
        'backend api has no server available!',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@haproxy.backend': 'api', '@haproxy.server': 'srv1', '@duration_ms': 109 },
        '1': { status: 'error', '@http.status_code': 503, '@haproxy.termination_state': 'SC--', '@haproxy.tc': -1 },
        '2': { '@haproxy.backend': 'pg', '@duration_ms': 5003, '@haproxy.termination_state': 'sD' },
        '3': { status: 'error' },
        '4': { status: 'critical' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'HAProxy overview',
      description: 'Traffic, errors, queues and server health per frontend and backend.',
      vars: ['proxy'],
      varMetric: 'haproxy_frontend_current_sessions',
      rows: [
        row(
          3,
          qv('Requests', `sum:haproxy_frontend_http_requests_total${P}.as_rate()`, { unit: 'request/second' }),
          qv('5xx ratio', [`sum:haproxy_backend_http_responses_total{code:5xx,proxy:$proxy}.as_count()`, `sum:haproxy_backend_http_responses_total${P}.as_count()`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('Queued requests', `sum:haproxy_backend_current_queue${P}`, { unit: 'request', warn: 1, crit: 50 }),
          qv('Current sessions', `sum:haproxy_frontend_current_sessions${P}`, { unit: 'session' }),
        ),
        row(
          5,
          ts('Requests by frontend', `sum:haproxy_frontend_http_requests_total${P} by {proxy}.as_rate()`, { unit: 'request/second' }),
          ts('Backend responses by code', `sum:haproxy_backend_http_responses_total${P} by {code}.as_count()`, { display: 'bars', stacked: true }),
        ),
        row(
          5,
          ts('Average response time by backend', `avg:haproxy_backend_response_time_average_seconds${P} by {proxy}`, { unit: 'second' }),
          ts('Queue by backend', `sum:haproxy_backend_current_queue${P} by {proxy}`, { unit: 'request' }),
        ),
        row(
          5,
          top('Active servers by backend', `min:haproxy_backend_active_servers${P} by {proxy}`, { unit: 'server', order: 'asc' }),
          top('Connection errors by backend', `sum:haproxy_backend_connection_errors_total${P} by {proxy}.as_count()`, { reducer: 'sum' }),
          monitorSummary('haproxy', { w: 4 }),
        ),
        row(
          5,
          ts('Traffic', [`sum:haproxy_frontend_bytes_in_total${P}.as_rate()`, `sum:haproxy_frontend_bytes_out_total${P}.as_rate()`], { unit: 'byte/second', w: 6 }),
          top('Slowest requests by server (logs)', lq('source:haproxy @duration_ms:*', { groupBy: ['@haproxy.server'], agg: 'p95', field: 'duration_ms', limit: 10 }), { unit: 'millisecond', w: 6 }),
        ),
        row(6, logStream('source:haproxy', { title: 'HAProxy logs', columns: ['host', 'status', 'haproxy.backend', 'haproxy.server', 'http.status_code', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('backend-5xx', 'HAProxy backend 5xx ratio is high', ['sum:haproxy_backend_http_responses_total{code:5xx} by {proxy}.as_count()', 'sum:haproxy_backend_http_responses_total{*} by {proxy}.as_count()'], 'a / b * 100', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      severity: 'high',
      description: 'Share of backend responses that are 5xx over 5 minutes.',
      message: msg('{{value}}% of responses from backend {{group.proxy}} are 5xx.', 'Check server health and the termination states in the HAProxy log.'),
    }),
    metricMonitor('no-servers', 'HAProxy backend has no active servers', 'min:haproxy_backend_active_servers{*} by {proxy}', {
      critical: 0,
      comparator: '<=',
      aggregation: 'max',
      multiAlert: true,
      severity: 'critical',
      description: 'Every server in the backend failed its health check.',
      message: msg('Backend {{group.proxy}} has no servers available.'),
    }),
    metricMonitor('queue', 'Requests are queuing in HAProxy', 'sum:haproxy_backend_current_queue{*} by {proxy}', {
      critical: 50,
      warning: 1,
      aggregation: 'min',
      multiAlert: true,
      recommended: false,
      description: 'Requests wait for a free server slot (maxconn reached).',
      message: msg('{{value}} requests are queued for backend {{group.proxy}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['haproxy_'], datadog: ['haproxy.'], otel: ['haproxy.'] },
    logSources: ['haproxy'],
  },
});
