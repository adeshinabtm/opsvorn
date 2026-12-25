import { board, ctr, definePack, ddGuide, fileLogsGuides, formulaMonitor, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, rate, row, table, top, ts } from '../../build';

const P = '{pool:$pool,host:$host}';

export default definePack({
  id: 'php-fpm',
  name: 'PHP-FPM',
  version: '1.0.0',
  category: 'runtimes',
  description: 'Active, idle and total workers per pool, pm.max_children hits, the listen queue, accepted and slow requests, plus PHP-FPM and PHP error logs with slow scripts, killed children and fatal errors.',
  overview: `When every PHP-FPM worker is busy, requests wait in the listen queue and NGINX starts returning 502 and 504. This pack shows pool saturation (active against total workers), how often pm.max_children was hit, the listen queue, request and slow-request rates per pool, and parses the FPM error log so slow scripts, children killed by signals and PHP fatal errors are searchable and alertable.

It reads the Datadog php_fpm check and hipages' php-fpm_exporter; PHP services traced with OpenTelemetry are detected from their traces.`,
  logo: { monogram: 'PHP', color: '#777BB4' },
  keywords: ['php', 'php-fpm', 'fpm', 'fastcgi', 'laravel', 'symfony', 'wordpress', 'pool', 'max_children', 'runtime'],
  links: [{ label: 'PHP-FPM status page', url: 'https://www.php.net/manual/en/fpm.status.php' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('php_fpm.processes.active', 'process', 'Workers serving a request.', { prometheus: 'phpfpm_active_processes' }, true),
    gauge('php_fpm.processes.idle', 'process', 'Idle workers.', { prometheus: 'phpfpm_idle_processes' }),
    gauge('php_fpm.processes.total', 'process', 'Workers (active + idle).', { prometheus: 'phpfpm_total_processes' }),
    rate('php_fpm.processes.max_reached', 'event/second', 'Times pm.max_children was reached.', { prometheus: ctr('phpfpm_max_children_reached') }),
    gauge('php_fpm.listen_queue.size', 'request', 'Requests waiting in the listen queue.', { prometheus: 'phpfpm_listen_queue' }),
    rate('php_fpm.requests.accepted', 'request/second', 'Requests accepted by the pool.', { prometheus: ctr('phpfpm_accepted_connections') }),
    rate('php_fpm.requests.slow', 'request/second', 'Requests slower than request_slowlog_timeout.', { prometheus: ctr('phpfpm_slow_requests') }),
  ],
  sources: [
    ddGuide({
      check: 'php_fpm',
      config: `init_config:

instances:
  - status_url: http://localhost/status
    ping_url: http://localhost/ping
    use_fastcgi: false`,
      logs: `- type: file
  path: /var/log/php-fpm/error.log
  source: php-fpm
  service: checkout`,
      intro: 'Enable pm.status_path = /status and ping.path = /ping in the pool configuration and expose them through the web server (or set use_fastcgi: true to talk to FPM directly).',
    }),
    promGuide({
      exporter: 'php-fpm_exporter',
      port: 9253,
      job: 'php-fpm',
      run: 'docker run -p 9253:9253 -e PHP_FPM_SCRAPE_URI="tcp://php:9000/status" hipages/php-fpm_exporter',
    }),
    ...fileLogsGuides({ source: 'php-fpm', paths: ['/var/log/php-fpm/error.log', '/var/log/php*-fpm.log'], service: 'checkout' }),
  ],
  logs: [
    {
      source: 'php-fpm',
      title: 'PHP-FPM error log',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: ['\\[%{MONTHDAY}-%{MONTH}-%{YEAR} %{TIME}(?: [A-Za-z/_+-]+)?\\] %{LOGLEVEL:level}: (?:\\[pool %{NOTSPACE:php_fpm.pool}\\] )?%{GREEDYDATA:msg}'],
        },
        {
          type: 'grok',
          name: 'Details',
          source: 'msg',
          partial: true,
          rules: [
            "child %{INT:php_fpm.child_pid:int}, script '%{DATA:php_fpm.script}' \\(request: \"%{DATA:php_fpm.request}\"\\) executing too slow \\(%{NUMBER:duration_s:float} sec\\)",
            'child %{INT:php_fpm.child_pid:int} exited on signal %{INT:php_fpm.signal:int}',
            'PHP (?<php__error_level>Fatal error|Parse error|Warning|Notice|Deprecated):\\s+(?<error__message>[^"\\n]*)',
          ],
        },
        {
          type: 'category',
          name: 'Event',
          target: 'php_fpm.event',
          rules: [
            { query: '"max_children setting"', value: 'max_children' },
            { query: '"executing too slow"', value: 'slow_request' },
            { query: '@php_fpm.signal:*', value: 'child_killed' },
            { query: '"PHP Fatal error"', value: 'fatal_error' },
          ],
        },
        { type: 'category', name: 'Fatal level', target: 'level', filter: '@php_fpm.event:fatal_error', rules: [{ query: '*', value: 'error' }] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '[01-May-2024 12:00:01] WARNING: [pool www] server reached pm.max_children setting (20), consider raising it',
        "[01-May-2024 12:00:02] WARNING: [pool www] child 4211, script '/var/www/html/index.php' (request: \"GET /index.php\") executing too slow (5.123 sec), logging",
        '[01-May-2024 12:00:03] NOTICE: [pool www] child 4212 exited on signal 9 (SIGKILL) after 12.302 seconds from start',
        '[01-May-2024 12:00:04] WARNING: [pool www] child 4213 said into stderr: "PHP Fatal error:  Uncaught RuntimeException: Payment gateway timeout in /var/www/html/src/Charge.php:42"',
        '[01-May-2024 12:00:05] NOTICE: fpm is running, pid 1',
      ],
      expect: {
        '0': { status: 'warn', '@php_fpm.pool': 'www', '@php_fpm.event': 'max_children' },
        '1': { '@php_fpm.event': 'slow_request', '@php_fpm.script': '/var/www/html/index.php', '@duration_s': 5.123 },
        '2': { status: 'info', '@php_fpm.event': 'child_killed', '@php_fpm.signal': 9 },
        '3': { status: 'error', '@php_fpm.event': 'fatal_error', '@error.message': 'Uncaught RuntimeException: Payment gateway timeout in /var/www/html/src/Charge.php:42' },
        '4': { status: 'info', message: 'fpm is running, pid 1' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'PHP-FPM overview',
      description: 'Pool saturation, max_children hits, the listen queue and request rates.',
      vars: ['pool', 'host'],
      varMetric: 'php_fpm.processes.active',
      rows: [
        row(
          3,
          qv('Busy workers', [`sum:php_fpm.processes.active${P}`, `sum:php_fpm.processes.total${P}`], { formula: 'a / b * 100', unit: 'percent', warn: 80, crit: 95 }),
          qv('max_children reached', `sum:php_fpm.processes.max_reached${P}`, { unit: 'event/second', warn: 0.001, crit: 0.1 }),
          qv('Listen queue', `sum:php_fpm.listen_queue.size${P}`, { unit: 'request', warn: 1, crit: 20 }),
          qv('Requests', `sum:php_fpm.requests.accepted${P}`, { unit: 'request/second' }),
        ),
        row(
          5,
          ts('Workers by state', [`sum:php_fpm.processes.active${P}`, `sum:php_fpm.processes.idle${P}`], { unit: 'process', display: 'area', stacked: true }),
          ts('Listen queue by pool', `max:php_fpm.listen_queue.size${P} by {pool}`, { unit: 'request' }),
        ),
        row(
          5,
          ts('Requests by pool', `sum:php_fpm.requests.accepted${P} by {pool}`, { unit: 'request/second', w: 4 }),
          ts('Slow requests by pool', `sum:php_fpm.requests.slow${P} by {pool}`, { unit: 'request/second', display: 'bars', w: 4 }),
          ts('max_children reached', `sum:php_fpm.processes.max_reached${P} by {pool}`, { unit: 'event/second', display: 'bars', w: 4 }),
        ),
        row(
          5,
          table('Pools', [`sum:php_fpm.processes.active${P} by {pool,host}`, `sum:php_fpm.processes.total${P} by {pool,host}`, `max:php_fpm.listen_queue.size${P} by {pool,host}`], { aliases: ['Active', 'Total', 'Queue'], w: 5 }),
          top('Slowest scripts (logs)', lq('source:php-fpm @php_fpm.event:slow_request', { groupBy: ['@php_fpm.script'], limit: 10 }), { reducer: 'sum', w: 4 }),
          monitorSummary('php-fpm', { w: 3 }),
        ),
        row(6, logStream('source:php-fpm (status:error OR @php_fpm.event:*)', { title: 'FPM events', columns: ['host', 'php_fpm.pool', 'php_fpm.event'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('max-children', 'PHP-FPM pool hit pm.max_children', 'max:php_fpm.processes.max_reached{*} by {pool,host}', {
      critical: 0,
      multiAlert: true,
      severity: 'high',
      description: 'Every worker was busy and the pool could not start another, so requests queued.',
      message: msg('Pool {{group.pool}} on {{group.host}} reached pm.max_children.', 'Raise pm.max_children if memory allows, or find the slow scripts in the slow log.'),
    }),
    metricMonitor('listen-queue', 'PHP-FPM listen queue is backing up', 'avg:php_fpm.listen_queue.size{*} by {pool,host}', {
      critical: 50,
      warning: 10,
      multiAlert: true,
      recommended: false,
      description: 'Requests waiting for a worker, averaged over 5 minutes.',
      message: msg('{{value}} requests are queued for pool {{group.pool}} on {{group.host}}.'),
    }),
    formulaMonitor('saturation', 'PHP-FPM pool is saturated', ['avg:php_fpm.processes.active{*} by {pool,host}', 'avg:php_fpm.processes.total{*} by {pool,host}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'Busy workers as a share of all workers over 10 minutes.',
      message: msg('Pool {{group.pool}} on {{group.host}} is {{value}}% busy.'),
    }),
    logMonitor('fatal-errors', 'PHP fatal errors', 'source:php-fpm @php_fpm.event:fatal_error', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'PHP fatal errors written to the FPM log over 5 minutes.',
      message: msg('{{group.host}} logged {{value}} PHP fatal errors.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['php_fpm.'], prometheus: ['phpfpm_'] },
    languages: ['php'],
    logSources: ['php-fpm', 'php'],
  },
});
