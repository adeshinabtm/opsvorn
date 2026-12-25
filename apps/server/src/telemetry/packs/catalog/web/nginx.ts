import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, lq, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';
import { httpDetails, httpStatus } from './_http';

const H = '{host:$host}';

export default definePack({
  id: 'nginx',
  name: 'NGINX',
  version: '1.0.0',
  category: 'web',
  description: 'Connections by state, requests per second, dropped connections and access-log status codes, URLs and latency for NGINX and NGINX Plus.',
  overview: `Combine stub_status metrics with parsed access and error logs: active, reading, writing and waiting connections, requests per second, accepted versus handled (dropped) connections, responses by status class, the URLs returning 5xx and upstream errors from the error log.

Metrics come from the Datadog Agent nginx check, the OpenTelemetry Collector nginx receiver or nginx-prometheus-exporter, all reading the stub_status endpoint. Access logs in the combined format (optionally followed by $request_time) are parsed into http.* attributes with URL and user-agent details.`,
  logo: { monogram: 'N', color: '#009639' },
  keywords: ['nginx', 'web server', 'reverse proxy', 'load balancer', 'stub_status', 'access log'],
  links: [
    { label: 'ngx_http_stub_status_module', url: 'https://nginx.org/en/docs/http/ngx_http_stub_status_module.html' },
    { label: 'nginx-prometheus-exporter', url: 'https://github.com/nginx/nginx-prometheus-exporter' },
  ],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('nginx.net.connections', 'connection', 'Active client connections.', { otel: gg('nginx.connections_current', 'state:active'), prometheus: 'nginx_connections_active' }, true),
    gauge('nginx.net.reading', 'connection', 'Connections reading the request header.', { otel: gg('nginx.connections_current', 'state:reading'), prometheus: 'nginx_connections_reading' }),
    gauge('nginx.net.writing', 'connection', 'Connections writing a response.', { otel: gg('nginx.connections_current', 'state:writing'), prometheus: 'nginx_connections_writing' }),
    gauge('nginx.net.waiting', 'connection', 'Idle keep-alive connections.', { otel: gg('nginx.connections_current', 'state:waiting'), prometheus: 'nginx_connections_waiting' }),
    rate('nginx.net.request_per_s', 'request/second', 'Requests handled.', { otel: ctr('nginx.requests'), prometheus: ctr('nginx_http_requests_total') }, true),
    rate('nginx.net.conn_opened_per_s', 'connection/second', 'Connections accepted.', { otel: ctr('nginx.connections_accepted'), prometheus: ctr('nginx_connections_accepted') }),
    rate('nginx.net.conn_handled_per_s', 'connection/second', 'Connections handled.', { otel: ctr('nginx.connections_handled'), prometheus: ctr('nginx_connections_handled') }),
    rate('nginx.net.conn_dropped_per_s', 'connection/second', 'Connections dropped (accepted but not handled).', {}),
  ],
  sources: [
    ddGuide({
      check: 'nginx',
      intro: 'Expose stub_status (location /nginx_status { stub_status; allow 127.0.0.1; deny all; }), create conf.d/nginx.d/conf.yaml and restart the Agent.',
      config: `init_config:

instances:
  - nginx_status_url: http://localhost:81/nginx_status/`,
      logs: `- type: file
  path: /var/log/nginx/access.log
  source: nginx
  service: nginx
- type: file
  path: /var/log/nginx/error.log
  source: nginx
  service: nginx`,
    }),
    otelGuide({ receiver: 'nginx', config: `endpoint: http://localhost:81/nginx_status
collection_interval: 15s` }),
    promGuide({
      exporter: 'nginx-prometheus-exporter',
      port: 9113,
      job: 'nginx',
      run: 'docker run -d --name nginx-exporter -p 9113:9113 nginx/nginx-prometheus-exporter --nginx.scrape-uri=http://nginx:81/nginx_status',
    }),
    ...fileLogsGuides({ source: 'nginx', paths: ['/var/log/nginx/access.log', '/var/log/nginx/error.log'], service: 'nginx' }),
  ],
  logs: [
    {
      source: 'nginx',
      title: 'Access and error logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{HTTP_ACCESS_COMBINED}(?: %{NUMBER:http.request_time:float})?.*',
            '%{HTTP_ACCESS_COMMON}.*',
            '%{NGINX_DATE} %{TIME} \\[%{LOGLEVEL:level}\\] %{INT:pid:int}#%{INT:tid:int}: (?:\\*%{INT:connection_id:int} )?%{GREEDYDATA:msg}',
          ],
          patterns: { NGINX_DATE: '\\d{4}/\\d{2}/\\d{2}' },
        },
        ...httpStatus(),
        ...httpDetails,
      ],
      samples: [
        '10.0.0.7 - - [01/May/2024:12:00:01 +0000] "GET /api/orders?page=2 HTTP/1.1" 200 1534 "https://shop.example.com/" "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15" 0.023',
        '10.0.0.8 - alice [01/May/2024:12:00:02 +0000] "POST /api/checkout HTTP/1.1" 502 157 "-" "curl/8.4.0"',
        '10.0.0.9 - - [01/May/2024:12:00:03 +0000] "GET /missing HTTP/1.1" 404 153 "-" "Googlebot/2.1"',
        '2024/05/01 12:00:04 [error] 31#31: *42 connect() failed (111: Connection refused) while connecting to upstream, client: 10.0.0.8, server: shop, request: "POST /api/checkout HTTP/1.1", upstream: "http://10.0.1.5:8080/api/checkout"',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@http.method': 'GET', '@http.request_time': 0.023, '@http.url_details.path': '/api/orders' },
        '1': { status: 'error', '@http.status_code': 502, '@http.auth': 'alice' },
        '2': { status: 'warn', '@http.status_code': 404 },
        '3': { status: 'error', '@connection_id': 42 },
      },
    },
  ],
  dashboards: [
    board({
      title: 'NGINX overview',
      description: 'Connections and throughput from stub_status, status codes and failing URLs from the access log.',
      vars: ['host'],
      varMetric: 'nginx.net.connections',
      rows: [
        row(
          3,
          qv('Requests', `sum:nginx.net.request_per_s${H}`, { unit: 'request/second' }),
          qv('Active connections', `sum:nginx.net.connections${H}`, { unit: 'connection' }),
          qv('Dropped connections', [`sum:nginx.net.conn_opened_per_s${H}`, `sum:nginx.net.conn_handled_per_s${H}`], { formula: 'a - b', unit: 'connection/second', precision: 2, warn: 0.01, crit: 1 }),
          qv('5xx responses (logs)', lq('source:nginx @http.status_code:>=500'), { unit: 'response', reducer: 'sum', warn: 1, crit: 50 }),
        ),
        row(
          5,
          ts('Requests per second', `sum:nginx.net.request_per_s${H} by {host}`, { unit: 'request/second' }),
          ts('Connections by state', [`sum:nginx.net.reading${H}`, `sum:nginx.net.writing${H}`, `sum:nginx.net.waiting${H}`], { unit: 'connection', display: 'area' }),
        ),
        row(
          5,
          ts('Responses by status class (logs)', lq('source:nginx @http.status_code:*', { groupBy: ['@http.status_category'] }), { display: 'bars' }),
          ts('Accepted vs handled', [`sum:nginx.net.conn_opened_per_s${H}`, `sum:nginx.net.conn_handled_per_s${H}`], { unit: 'connection/second' }),
        ),
        row(
          5,
          top('URLs returning 5xx (logs)', lq('source:nginx @http.status_code:>=500', { groupBy: ['@http.url_details.path'], limit: 10 }), { reducer: 'sum' }),
          top('Busiest clients (logs)', lq('source:nginx @http.status_code:*', { groupBy: ['@network.client.ip'], limit: 10 }), { reducer: 'sum' }),
          monitorSummary('nginx', { w: 4 }),
        ),
        row(6, logStream('source:nginx', { title: 'Access and error logs', columns: ['host', 'status', 'http.method', 'http.status_code', 'http.url'] })),
      ],
    }),
  ],
  monitors: [
    logMonitor('5xx-errors', 'NGINX is returning 5xx errors', 'source:nginx @http.status_code:>=500', {
      critical: 50,
      warning: 10,
      groupBy: ['host'],
      severity: 'high',
      description: 'Server errors in the access log over 5 minutes.',
      message: msg('{{group.host}} returned {{value}} 5xx responses.', 'Check the error log for upstream failures (connect() failed, upstream timed out).'),
    }),
    formulaMonitor('dropped-connections', 'NGINX is dropping connections', ['sum:nginx.net.conn_opened_per_s{*} by {host}', 'sum:nginx.net.conn_handled_per_s{*} by {host}'], 'a - b', {
      critical: 1,
      warning: 0,
      multiAlert: true,
      description: 'Accepted connections are not handled: worker_connections or file descriptor limits are reached.',
      message: msg('{{group.host}} is dropping {{value}} connections per second.', 'Raise worker_connections and worker_rlimit_nofile.'),
    }),
    logMonitor('upstream-errors', 'Upstream connection errors', 'source:nginx "upstream" status:error -@http.status_code:*', {
      critical: 20,
      warning: 5,
      groupBy: ['host'],
      recommended: false,
      description: 'Error-log lines about failing upstreams.',
      message: msg('{{value}} upstream errors on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['nginx.'], otel: ['nginx.'], prometheus: ['nginx_', 'nginxplus_'] },
    logSources: ['nginx', 'nginx-ingress'],
  },
});
