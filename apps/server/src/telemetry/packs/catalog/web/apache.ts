import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, lq, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';
import { httpDetails, httpStatus } from './_http';

const H = '{host:$host}';

export default definePack({
  id: 'apache',
  name: 'Apache HTTP Server',
  version: '1.0.0',
  category: 'web',
  description: 'Requests and bytes per second, busy and idle workers, connections, CPU load and access-log status codes for Apache httpd.',
  overview: `Know when Apache runs out of workers: requests and bytes per second, busy versus idle workers, async connections (writing, keep-alive, closing), CPU load, plus responses by status class, failing URLs and module errors from the access and error logs.

Metrics come from mod_status (ExtendedStatus On) through the Datadog Agent apache check, the OpenTelemetry Collector apache receiver or apache_exporter.`,
  logo: { monogram: 'Ap', color: '#D22128' },
  keywords: ['apache', 'httpd', 'web server', 'mod_status', 'access log'],
  links: [{ label: 'mod_status', url: 'https://httpd.apache.org/docs/2.4/mod/mod_status.html' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('apache.performance.busy_workers', 'worker', 'Workers serving requests.', { otel: gg('apache.workers', 'state:busy'), prometheus: gg('apache_workers', 'state:busy') }, true),
    gauge('apache.performance.idle_workers', 'worker', 'Idle workers.', { otel: gg('apache.workers', 'state:idle'), prometheus: gg('apache_workers', 'state:idle') }),
    rate('apache.net.request_per_s', 'request/second', 'Requests served.', { otel: ctr('apache.requests'), prometheus: ctr('apache_accesses_total') }, true),
    rate('apache.net.bytes_per_s', 'byte/second', 'Bytes served.', { otel: ctr('apache.traffic'), prometheus: ctr('apache_sent_kilobytes_total', undefined, 1024) }),
    gauge('apache.conns_total', 'connection', 'Open connections.', { otel: 'apache.current_connections', prometheus: gg('apache_connections', 'state:total') }),
    gauge('apache.conns_async_keep_alive', 'connection', 'Async keep-alive connections.', { prometheus: gg('apache_connections', 'state:keepalive') }),
    gauge('apache.conns_async_writing', 'connection', 'Async connections writing.', { prometheus: gg('apache_connections', 'state:writing') }),
    gauge('apache.performance.cpu_load', 'percent', 'CPU load of httpd.', { otel: 'apache.cpu.load', prometheus: 'apache_cpuload' }),
  ],
  sources: [
    ddGuide({
      check: 'apache',
      intro: 'Enable mod_status with ExtendedStatus On, create conf.d/apache.d/conf.yaml and restart the Agent.',
      config: `init_config:

instances:
  - apache_status_url: http://localhost/server-status?auto`,
      logs: `- type: file
  path: /var/log/apache2/access.log
  source: apache
  service: apache
- type: file
  path: /var/log/apache2/error.log
  source: apache
  service: apache`,
    }),
    otelGuide({ receiver: 'apache', config: `endpoint: http://localhost/server-status?auto
collection_interval: 15s` }),
    promGuide({ exporter: 'apache_exporter', port: 9117, job: 'apache', run: 'docker run -d --name apache-exporter -p 9117:9117 lusitaniae/apache_exporter --scrape_uri=http://apache/server-status?auto' }),
    ...fileLogsGuides({ source: 'apache', paths: ['/var/log/apache2/access.log', '/var/log/apache2/error.log'], service: 'apache' }),
  ],
  logs: [
    {
      source: 'apache',
      title: 'Access and error logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{HTTP_ACCESS_COMBINED}.*',
            '%{HTTP_ACCESS_COMMON}.*',
            '\\[%{DATA:date}\\] \\[(?:%{WORD:apache.module})?:%{WORD:level}\\] \\[pid %{INT:pid:int}(?::tid %{INT:tid:int})?\\] (?:\\[client %{DATA:network.client.address}\\] )?%{GREEDYDATA:msg}',
          ],
        },
        ...httpStatus(),
        ...httpDetails,
      ],
      samples: [
        '10.0.0.7 - - [01/May/2024:12:00:01 +0000] "GET /index.html HTTP/1.1" 200 5120 "-" "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"',
        '10.0.0.8 - - [01/May/2024:12:00:02 +0000] "POST /cgi-bin/order HTTP/1.1" 500 612 "-" "python-requests/2.31"',
        '[Wed May 01 12:00:03.123456 2024] [proxy_http:error] [pid 1234:tid 140211] [client 10.0.0.8:51234] AH01114: HTTP: failed to make connection to backend: 127.0.0.1',
        '[Wed May 01 12:00:04.000001 2024] [mpm_event:warn] [pid 1001:tid 140001] AH00484: server reached MaxRequestWorkers setting, consider raising the MaxRequestWorkers setting',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@http.url_details.path': '/index.html' },
        '1': { status: 'error', '@http.method': 'POST' },
        '2': { status: 'error', '@apache.module': 'proxy_http', '@pid': 1234 },
        '3': { status: 'warn', '@apache.module': 'mpm_event' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Apache overview',
      description: 'Worker saturation, throughput and status codes for every httpd server.',
      vars: ['host'],
      varMetric: 'apache.performance.busy_workers',
      rows: [
        row(
          3,
          qv('Requests', `sum:apache.net.request_per_s${H}`, { unit: 'request/second' }),
          qv('Worker utilization', [`sum:apache.performance.busy_workers${H}`, `sum:apache.performance.idle_workers${H}`], { formula: 'a / (a + b) * 100', unit: 'percent', warn: 80, crit: 95 }),
          qv('5xx responses (logs)', lq('source:apache @http.status_code:>=500'), { unit: 'response', reducer: 'sum', warn: 1, crit: 50 }),
          qv('CPU load', `avg:apache.performance.cpu_load${H}`, { unit: 'percent' }),
        ),
        row(
          5,
          ts('Workers', [`sum:apache.performance.busy_workers${H}`, `sum:apache.performance.idle_workers${H}`], { unit: 'worker', display: 'area' }),
          ts('Throughput', [`sum:apache.net.request_per_s${H}`], { unit: 'request/second' }),
        ),
        row(
          5,
          ts('Responses by status class (logs)', lq('source:apache @http.status_code:*', { groupBy: ['@http.status_category'] }), { display: 'bars' }),
          ts('Connections', [`sum:apache.conns_total${H}`, `sum:apache.conns_async_keep_alive${H}`, `sum:apache.conns_async_writing${H}`], { unit: 'connection' }),
        ),
        row(
          5,
          top('URLs returning 5xx (logs)', lq('source:apache @http.status_code:>=500', { groupBy: ['@http.url_details.path'], limit: 10 }), { reducer: 'sum' }),
          top('Bytes served by host', `sum:apache.net.bytes_per_s${H} by {host}`, { unit: 'byte/second' }),
          monitorSummary('apache', { w: 4 }),
        ),
        row(6, logStream('source:apache', { title: 'Access and error logs', columns: ['host', 'status', 'http.method', 'http.status_code', 'http.url'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('worker-saturation', 'Apache is running out of workers', ['sum:apache.performance.busy_workers{*} by {host}', 'sum:apache.performance.idle_workers{*} by {host}'], 'a / (a + b) * 100', {
      critical: 95,
      warning: 80,
      multiAlert: true,
      severity: 'high',
      description: 'Busy workers as a share of all workers; at 100% new requests queue.',
      message: msg('{{value}}% of workers are busy on {{group.host}}.', 'Raise MaxRequestWorkers or find slow requests holding workers.'),
    }),
    logMonitor('5xx-errors', 'Apache is returning 5xx errors', 'source:apache @http.status_code:>=500', {
      critical: 50,
      warning: 10,
      groupBy: ['host'],
      description: 'Server errors in the access log over 5 minutes.',
      message: msg('{{group.host}} returned {{value}} 5xx responses.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['apache.'], otel: ['apache.'], prometheus: ['apache_'] },
    logSources: ['apache', 'httpd'],
  },
});
