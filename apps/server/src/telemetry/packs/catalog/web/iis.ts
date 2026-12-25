import { board, ctr, ddGuide, definePack, fileLogsGuides, gauge, logMonitor, logStream, lq, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';
import { httpDetails, httpStatus } from './_http';

const S = '{site:$site}';

export default definePack({
  id: 'iis',
  name: 'Microsoft IIS',
  version: '1.0.0',
  category: 'web',
  description: 'Connections, requests by method, bytes, not-found errors and uptime per IIS site, with parsed W3C access logs for status codes and time taken.',
  overview: `Monitor Internet Information Services on Windows Server: current connections and connection attempts, GET and POST request rates, bytes sent and received, 404s and uptime per site, plus W3C extended access logs parsed into http.* attributes with sub-status, Win32 status and time-taken.

Metrics come from the Datadog Agent iis check, the OpenTelemetry Collector iis receiver (Windows performance counters) or windows_exporter's iis collector.`,
  logo: { monogram: 'IIS', color: '#5E5E5E' },
  keywords: ['iis', 'microsoft', 'windows server', 'asp.net', 'w3c', 'web server'],
  links: [{ label: 'W3C logging in IIS', url: 'https://learn.microsoft.com/iis/configuration/system.applicationhost/sites/site/logfile/' }],
  tagMap: { otel: { site: 'iis.site' }, prometheus: { host: 'instance' } },
  metrics: [
    gauge('iis.net.num_connections', 'connection', 'Current connections.', { otel: 'iis.connection.active', prometheus: 'windows_iis_current_connections' }, true),
    rate('iis.httpd_request_method.get', 'request/second', 'GET requests.', { otel: ctr('iis.request.count', 'request:get'), prometheus: ctr('windows_iis_requests_total', 'method:GET') }, true),
    rate('iis.httpd_request_method.post', 'request/second', 'POST requests.', { otel: ctr('iis.request.count', 'request:post'), prometheus: ctr('windows_iis_requests_total', 'method:POST') }),
    rate('iis.net.bytes_sent', 'byte/second', 'Bytes sent.', { otel: ctr('iis.network.io', 'direction:sent'), prometheus: ctr('windows_iis_sent_bytes_total') }),
    rate('iis.net.bytes_rcvd', 'byte/second', 'Bytes received.', { otel: ctr('iis.network.io', 'direction:received'), prometheus: ctr('windows_iis_received_bytes_total') }),
    rate('iis.net.connection_attempts', 'connection/second', 'Connection attempts.', { otel: ctr('iis.connection.attempt.count'), prometheus: ctr('windows_iis_connection_attempts_all_instances_total') }),
    rate('iis.errors.not_found', 'error/second', 'Requests for missing resources (404).', { prometheus: ctr('windows_iis_not_found_errors_total') }),
    gauge('iis.uptime', 'second', 'Site uptime.', { otel: 'iis.uptime' }),
  ],
  sources: [
    ddGuide({
      check: 'iis',
      intro: 'The iis check ships with the Windows Agent. Create conf.d\\iis.d\\conf.yaml (sites to watch) and restart the Agent.',
      config: `init_config:

instances:
  - host: .
    sites:
      - Default Web Site`,
      logs: `- type: file
  path: C:\\inetpub\\logs\\LogFiles\\W3SVC1\\u_ex*.log
  source: iis
  service: iis`,
    }),
    otelGuide({ receiver: 'iis', config: 'collection_interval: 30s' }),
    promGuide({ exporter: 'windows_exporter', port: 9182, job: 'iis', run: 'windows_exporter.exe --collectors.enabled "cpu,cs,logical_disk,net,os,iis"' }),
    ...fileLogsGuides({ source: 'iis', paths: ['C:\\inetpub\\logs\\LogFiles\\W3SVC1\\u_ex*.log'], service: 'iis' }),
  ],
  logs: [
    {
      source: 'iis',
      title: 'W3C access log',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{YEAR}-%{MONTHNUM}-%{MONTHDAY} %{TIME} %{IP:network.destination.ip} %{WORD:http.method} %{NOTSPACE:http.url} %{NOTSPACE:http.url_query} %{INT:network.destination.port:int} %{NOTSPACE:http.auth} %{IP:network.client.ip} %{NOTSPACE:http.useragent} %{NOTSPACE:http.referer} %{INT:http.status_code:int} %{INT:iis.substatus:int} %{INT:iis.win32_status:int} %{INT:duration_ms:int}.*',
          ],
        },
        ...httpStatus(),
        ...httpDetails,
      ],
      samples: [
        '2024-05-01 12:00:01 10.0.0.5 GET /default.aspx page=2 443 - 10.0.0.7 Mozilla/5.0+(Windows+NT+10.0;+Win64;+x64) - 200 0 0 46',
        '2024-05-01 12:00:02 10.0.0.5 POST /api/orders - 443 CONTOSO\\alice 10.0.0.8 okhttp/4.12.0 - 503 2 0 15',
        '2024-05-01 12:00:03 10.0.0.5 GET /old-page.aspx - 80 - 10.0.0.9 Googlebot/2.1 - 404 0 2 3',
      ],
      expect: {
        '0': { status: 'info', '@http.status_code': 200, '@duration_ms': 46, '@http.method': 'GET' },
        '1': { status: 'error', '@http.status_code': 503, '@iis.substatus': 2 },
        '2': { status: 'warn', '@iis.win32_status': 2 },
      },
    },
  ],
  dashboards: [
    board({
      title: 'IIS overview',
      description: 'Connections, requests and errors per IIS site.',
      vars: ['site'],
      varMetric: 'iis.net.num_connections',
      rows: [
        row(
          3,
          qv('Connections', `sum:iis.net.num_connections${S}`, { unit: 'connection' }),
          qv('Requests', [`sum:iis.httpd_request_method.get${S}`, `sum:iis.httpd_request_method.post${S}`], { formula: 'a + b', unit: 'request/second' }),
          qv('5xx responses (logs)', lq('source:iis @http.status_code:>=500'), { unit: 'response', reducer: 'sum', warn: 1, crit: 50 }),
          qv('404s', `sum:iis.errors.not_found${S}`, { unit: 'error/second', precision: 2 }),
        ),
        row(
          5,
          ts('Requests by method', [`sum:iis.httpd_request_method.get${S}`, `sum:iis.httpd_request_method.post${S}`], { unit: 'request/second' }),
          ts('Bytes', [`sum:iis.net.bytes_sent${S}`, `sum:iis.net.bytes_rcvd${S}`], { unit: 'byte/second' }),
        ),
        row(
          5,
          ts('Responses by status class (logs)', lq('source:iis @http.status_code:*', { groupBy: ['@http.status_category'] }), { display: 'bars' }),
          ts('Connections by site', `sum:iis.net.num_connections${S} by {site}`, { unit: 'connection' }),
        ),
        row(
          5,
          top('Slowest URLs (logs)', lq('source:iis @duration_ms:*', { groupBy: ['@http.url'], agg: 'p95', field: 'duration_ms', limit: 10 }), { unit: 'millisecond' }),
          top('Sub-status of 5xx (logs)', lq('source:iis @http.status_code:>=500', { groupBy: ['@http.status_code', '@iis.substatus'], limit: 10 }), { reducer: 'sum' }),
          monitorSummary('iis', { w: 4 }),
        ),
        row(6, logStream('source:iis', { title: 'Access log', columns: ['host', 'status', 'http.method', 'http.status_code', 'http.url', 'duration_ms'] })),
      ],
    }),
  ],
  monitors: [
    logMonitor('5xx-errors', 'IIS is returning 5xx errors', 'source:iis @http.status_code:>=500', {
      critical: 50,
      warning: 10,
      groupBy: ['host'],
      severity: 'high',
      description: 'Server errors in the W3C log over 5 minutes.',
      message: msg('{{group.host}} returned {{value}} 5xx responses.', '503.2 means the application pool queue is full; 503.0 that the pool is stopped.'),
    }),
    logMonitor('app-pool-down', 'IIS application pool is unavailable', 'source:iis @http.status_code:503 @iis.substatus:0', {
      critical: 5,
      groupBy: ['host'],
      severity: 'critical',
      recommended: false,
      description: 'HTTP.sys answers 503.0 when the application pool is stopped (rapid-fail protection).',
      message: msg('{{group.host}} answered {{value}} requests with 503.0.', 'Start the application pool and check the Windows event log for the crash.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['iis.'], otel: ['iis.'], prometheus: ['windows_iis_'] },
    logSources: ['iis'],
  },
});
