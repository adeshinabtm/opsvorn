import { board, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'sqlserver',
  name: 'Microsoft SQL Server',
  version: '1.0.0',
  category: 'databases',
  description: 'Batch requests, compilations, connections, buffer cache hit ratio, page life expectancy, lock waits and blocked processes for SQL Server and Azure SQL Managed Instance.',
  overview: `Spot memory pressure and blocking in SQL Server before users do: batch requests per second, SQL compilations and recompilations, user connections, buffer cache hit ratio, page life expectancy, lock waits, page splits and blocked processes.

Works with the Datadog Agent sqlserver check, the OpenTelemetry Collector sqlserver receiver (Windows performance counters or direct connection) and the Prometheus sql_exporter. ERRORLOG lines are parsed so login failures and severity 16+ errors stand out.`,
  logo: { monogram: 'SQL', color: '#CC2927' },
  keywords: ['sqlserver', 'sql server', 'mssql', 'microsoft', 'tsql', 'azure sql'],
  links: [{ label: 'SQL Server performance objects', url: 'https://learn.microsoft.com/sql/relational-databases/performance-monitor/use-sql-server-objects' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('sqlserver.stats.connections', 'connection', 'User connections.', { otel: 'sqlserver.user.connection.count', prometheus: 'mssql_connections' }, true),
    gauge('sqlserver.stats.batch_requests', 'request/second', 'Batch requests per second.', { otel: 'sqlserver.batch.request.rate', prometheus: 'mssql_batch_requests' }),
    gauge('sqlserver.stats.sql_compilations', 'compilation/second', 'SQL compilations per second.', { otel: 'sqlserver.batch.sql_compilation.rate' }),
    gauge('sqlserver.stats.sql_recompilations', 'compilation/second', 'SQL recompilations per second.', { otel: 'sqlserver.batch.sql_recompilation.rate' }),
    gauge('sqlserver.buffer.cache_hit_ratio', 'fraction', 'Buffer cache hit ratio.', { otel: gg('sqlserver.page.buffer_cache.hit_ratio', undefined, 0.01), prometheus: gg('mssql_buffer_cache_hit_ratio', undefined, 0.01) }),
    gauge('sqlserver.buffer.page_life_expectancy', 'second', 'Seconds a page stays in the buffer pool.', { otel: 'sqlserver.page.life_expectancy', prometheus: 'mssql_page_life_expectancy' }),
    gauge('sqlserver.stats.lock_waits', 'wait/second', 'Lock requests that had to wait.', { otel: 'sqlserver.lock.wait.rate', prometheus: 'mssql_lock_waits' }),
    gauge('sqlserver.stats.procs_blocked', 'process', 'Processes currently blocked.', { otel: 'sqlserver.processes.blocked', prometheus: 'mssql_processes_blocked' }),
    gauge('sqlserver.access.page_splits', 'split/second', 'Page splits per second.', { otel: 'sqlserver.page.split.rate', prometheus: 'mssql_page_splits' }),
    rate('sqlserver.stats.deadlocks', 'deadlock/second', 'Deadlocks.', { prometheus: 'mssql_deadlocks' }),
  ],
  sources: [
    ddGuide({
      check: 'sqlserver',
      config: `init_config:

instances:
  - host: localhost,1433
    username: datadog
    password: <PASSWORD>
    connector: odbc
    driver: ODBC Driver 18 for SQL Server`,
      logs: `- type: file
  path: "C:\\\\Program Files\\\\Microsoft SQL Server\\\\MSSQL16.MSSQLSERVER\\\\MSSQL\\\\Log\\\\ERRORLOG"
  source: sqlserver
  service: sqlserver
  encoding: utf-16-le`,
    }),
    otelGuide({
      receiver: 'sqlserver',
      config: `collection_interval: 30s
# Direct connection (Linux or Windows):
server: localhost
port: 1433
username: otel
password: \${env:MSSQL_PASSWORD}`,
    }),
    promGuide({ exporter: 'sql_exporter', port: 9399, job: 'sqlserver', intro: 'Run burningalchemist/sql_exporter with the mssql collector (or the awaragi mssql_exporter) and point it at the instance.' }),
    ...fileLogsGuides({ source: 'sqlserver', paths: ['/var/opt/mssql/log/errorlog'], service: 'sqlserver' }),
  ],
  logs: [
    {
      source: 'sqlserver',
      title: 'ERRORLOG',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{TIMESTAMP_ISO8601:timestamp} %{NOTSPACE:mssql.process}\\s+%{GREEDYDATA:msg}'] },
        { type: 'grok', name: 'Error number', source: 'msg', rules: ['Error: %{INT:mssql.error:int}, Severity: %{INT:mssql.severity:int}, State: %{INT:mssql.state:int}.*'] },
        {
          type: 'category',
          name: 'Severity',
          target: 'severity',
          rules: [
            { query: '@mssql.severity:>=17', value: 'critical' },
            { query: '@mssql.severity:>=11', value: 'error' },
            { query: '"Login failed"', value: 'warning' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
      ],
      samples: [
        '2024-05-01 12:00:01.12 Server      SQL Server is now ready for client connections. This is an informational message; no user action is required.',
        "2024-05-01 12:00:02.45 Logon       Login failed for user 'sa'. Reason: Password did not match that for the login provided. [CLIENT: 10.0.0.9]",
        '2024-05-01 12:00:03.78 spid51      Error: 1205, Severity: 13, State: 51.',
        '2024-05-01 12:00:04.01 spid23s     Error: 823, Severity: 24, State: 2.',
      ],
      expect: {
        '0': { status: 'info', '@mssql.process': 'Server' },
        '1': { status: 'warn', '@mssql.process': 'Logon' },
        '2': { status: 'error', '@mssql.error': 1205 },
        '3': { status: 'critical', '@mssql.severity': 24 },
      },
    },
  ],
  dashboards: [
    board({
      title: 'SQL Server overview',
      description: 'Workload, memory pressure and blocking for every SQL Server instance.',
      vars: ['host'],
      varMetric: 'sqlserver.stats.connections',
      rows: [
        row(
          3,
          qv('Batch requests', `sum:sqlserver.stats.batch_requests${H}`, { unit: 'request/second' }),
          qv('Buffer cache hit ratio', `avg:sqlserver.buffer.cache_hit_ratio${H}`, { formula: 'a * 100', unit: 'percent', warn: 95, crit: 90, below: true }),
          qv('Page life expectancy', `min:sqlserver.buffer.page_life_expectancy${H}`, { unit: 'second', reducer: 'min', warn: 600, crit: 300, below: true }),
          qv('Blocked processes', `sum:sqlserver.stats.procs_blocked${H}`, { unit: 'process', reducer: 'max', warn: 1, crit: 10 }),
        ),
        row(
          5,
          ts('Batch requests and compilations', [`sum:sqlserver.stats.batch_requests${H}`, `sum:sqlserver.stats.sql_compilations${H}`, `sum:sqlserver.stats.sql_recompilations${H}`]),
          ts('User connections', `sum:sqlserver.stats.connections${H} by {host}`, { unit: 'connection' }),
        ),
        row(
          5,
          ts('Page life expectancy', `min:sqlserver.buffer.page_life_expectancy${H} by {host}`, { unit: 'second', markers: [{ value: 300, label: 'low', color: 'amber' }] }),
          ts('Lock waits, deadlocks and blocked processes', [`sum:sqlserver.stats.lock_waits${H}`, `sum:sqlserver.stats.deadlocks${H}`, `sum:sqlserver.stats.procs_blocked${H}`], { display: 'bars' }),
        ),
        row(
          5,
          top('Page splits by host', `sum:sqlserver.access.page_splits${H} by {host}`, { unit: 'split/second' }),
          top('Compilations by host', `sum:sqlserver.stats.sql_compilations${H} by {host}`, { unit: 'compilation/second' }),
          monitorSummary('sqlserver', { w: 4 }),
        ),
        row(6, logStream('source:sqlserver', { title: 'ERRORLOG', columns: ['host', 'status', 'mssql.process', 'mssql.error'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('blocked-processes', 'Processes are blocked', 'max:sqlserver.stats.procs_blocked{*} by {host}', {
      critical: 10,
      warning: 1,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Sessions have been blocked for the whole window.',
      message: msg('{{value}} processes are blocked on {{group.host}}.', 'Find the head blocker in sys.dm_exec_requests (blocking_session_id).'),
    }),
    metricMonitor('page-life-expectancy', 'Buffer pool is under memory pressure', 'min:sqlserver.buffer.page_life_expectancy{*} by {host}', {
      critical: 300,
      warning: 600,
      comparator: '<',
      window: 900,
      aggregation: 'max',
      multiAlert: true,
      description: 'Pages are evicted from the buffer pool within minutes.',
      message: msg('Page life expectancy on {{group.host}} is {{value}}s.', 'Look for large scans and consider more memory or better indexes.'),
    }),
    formulaMonitor('cache-hit-ratio', 'Buffer cache hit ratio is low', ['avg:sqlserver.buffer.cache_hit_ratio{*} by {host}'], 'a * 100', {
      critical: 90,
      warning: 95,
      comparator: '<',
      window: 900,
      multiAlert: true,
      recommended: false,
      description: 'Too many page reads go to disk.',
      message: msg('Buffer cache hit ratio on {{group.host}} is {{value}}%.'),
    }),
    logMonitor('severe-errors', 'SQL Server severe errors', 'source:sqlserver status:critical', {
      critical: 0,
      groupBy: ['host'],
      severity: 'high',
      description: 'Errors with severity 17 or higher (resource, hardware or corruption problems).',
      message: msg('{{value}} severe errors in the ERRORLOG on {{group.host}}.', 'Run DBCC CHECKDB if the error is 823, 824 or 825.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['sqlserver.'], otel: ['sqlserver.'], prometheus: ['mssql_'] },
    logSources: ['sqlserver', 'mssql'],
    dbSystems: ['mssql', 'sqlserver'],
  },
});
