import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'mysql',
  name: 'MySQL & MariaDB',
  version: '1.0.0',
  category: 'databases',
  description: 'Connections, query throughput, slow queries, InnoDB buffer pool efficiency, row locks and replication lag for MySQL, MariaDB and Percona Server.',
  overview: `Follow every MySQL-compatible server: threads connected against max_connections, queries per second split by statement type, slow queries, InnoDB buffer pool hit ratio, row lock waits, temporary tables spilling to disk and replica lag.

Works with the Datadog Agent mysql check, the OpenTelemetry Collector mysql receiver and the Prometheus mysqld_exporter, on self-managed servers as well as Amazon RDS, Aurora MySQL, Cloud SQL and Azure Database for MySQL.

The error log pipeline extracts the thread, severity, error code and subsystem, so replication errors and crash recovery messages are searchable and alertable.`,
  logo: { monogram: 'My', color: '#00758F' },
  keywords: ['mysql', 'mariadb', 'percona', 'innodb', 'sql', 'aurora'],
  links: [
    { label: 'MySQL server status variables', url: 'https://dev.mysql.com/doc/refman/8.0/en/server-status-variables.html' },
    { label: 'mysqld_exporter', url: 'https://github.com/prometheus/mysqld_exporter' },
  ],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('mysql.performance.threads_connected', 'connection', 'Open connections.', { otel: gg('mysql.threads', 'kind:connected'), prometheus: 'mysql_global_status_threads_connected' }, true),
    gauge('mysql.performance.threads_running', 'thread', 'Threads that are not sleeping.', { otel: gg('mysql.threads', 'kind:running'), prometheus: 'mysql_global_status_threads_running' }),
    gauge('mysql.net.max_connections_available', 'connection', 'The max_connections setting.', { prometheus: 'mysql_global_variables_max_connections' }),
    rate('mysql.net.connections', 'connection/second', 'Connection attempts.', { otel: ctr('mysql.connection.count'), prometheus: ctr('mysql_global_status_connections') }),
    rate('mysql.net.aborted_connects', 'connection/second', 'Failed connection attempts.', { otel: ctr('mysql.connection.errors', 'error:aborted'), prometheus: ctr('mysql_global_status_aborted_connects') }),
    rate('mysql.performance.questions', 'query/second', 'Statements sent by clients.', { otel: ctr('mysql.query.client.count'), prometheus: ctr('mysql_global_status_questions') }, true),
    rate('mysql.performance.slow_queries', 'query/second', 'Queries slower than long_query_time.', { otel: ctr('mysql.query.slow.count'), prometheus: ctr('mysql_global_status_slow_queries') }),
    rate('mysql.performance.com_select', 'query/second', 'SELECT statements.', { otel: ctr('mysql.commands', 'command:select'), prometheus: ctr('mysql_global_status_commands_total', 'command:select') }),
    rate('mysql.performance.com_insert', 'query/second', 'INSERT statements.', { otel: ctr('mysql.commands', 'command:insert'), prometheus: ctr('mysql_global_status_commands_total', 'command:insert') }),
    rate('mysql.performance.com_update', 'query/second', 'UPDATE statements.', { otel: ctr('mysql.commands', 'command:update'), prometheus: ctr('mysql_global_status_commands_total', 'command:update') }),
    rate('mysql.performance.com_delete', 'query/second', 'DELETE statements.', { otel: ctr('mysql.commands', 'command:delete'), prometheus: ctr('mysql_global_status_commands_total', 'command:delete') }),
    rate('mysql.innodb.buffer_pool_read_requests', 'read/second', 'Logical reads from the InnoDB buffer pool.', { otel: ctr('mysql.buffer_pool.operations', 'operation:read_requests'), prometheus: ctr('mysql_global_status_innodb_buffer_pool_read_requests') }),
    rate('mysql.innodb.buffer_pool_reads', 'read/second', 'Reads that missed the buffer pool and went to disk.', { otel: ctr('mysql.buffer_pool.operations', 'operation:reads'), prometheus: ctr('mysql_global_status_innodb_buffer_pool_reads') }),
    rate('mysql.innodb.row_lock_waits', 'wait/second', 'Row lock waits.', { otel: ctr('mysql.row_locks', 'kind:waits'), prometheus: ctr('mysql_global_status_innodb_row_lock_waits') }),
    rate('mysql.performance.created_tmp_disk_tables', 'table/second', 'Internal temporary tables written to disk.', { otel: ctr('mysql.tmp_resources', 'resource:disk_tables'), prometheus: ctr('mysql_global_status_created_tmp_disk_tables') }),
    gauge('mysql.replication.seconds_behind_master', 'second', 'Replica lag behind its source.', { otel: 'mysql.replica.time_behind_source', prometheus: 'mysql_slave_status_seconds_behind_master' }),
  ],
  sources: [
    ddGuide({
      check: 'mysql',
      config: `init_config:

instances:
  - host: 127.0.0.1
    port: 3306
    username: datadog
    password: <PASSWORD>
    options:
      replication: true
      extra_innodb_metrics: true`,
      logs: `- type: file
  path: /var/log/mysql/error.log
  source: mysql
  service: mysql`,
      intro: "Create a monitoring user first: CREATE USER 'datadog'@'%' IDENTIFIED BY '<PASSWORD>'; GRANT REPLICATION CLIENT, PROCESS ON *.* TO 'datadog'@'%'; GRANT SELECT ON performance_schema.* TO 'datadog'@'%';",
    }),
    otelGuide({
      receiver: 'mysql',
      config: `endpoint: localhost:3306
username: otel
password: \${env:MYSQL_PASSWORD}
collection_interval: 30s
metrics:
  mysql.query.client.count: { enabled: true }
  mysql.query.slow.count: { enabled: true }
  mysql.connection.count: { enabled: true }
  mysql.connection.errors: { enabled: true }
  mysql.replica.time_behind_source: { enabled: true }`,
    }),
    promGuide({
      exporter: 'mysqld_exporter',
      port: 9104,
      job: 'mysql',
      run: `docker run -d --name mysqld-exporter -p 9104:9104 \\
  -e MYSQLD_EXPORTER_PASSWORD=<PASSWORD> \\
  prom/mysqld-exporter --mysqld.username=exporter --mysqld.address=db:3306`,
    }),
    ...fileLogsGuides({ source: 'mysql', paths: ['/var/log/mysql/error.log'], service: 'mysql' }),
  ],
  logs: [
    {
      source: 'mysql',
      title: 'Error log',
      processors: [
        {
          type: 'grok',
          name: 'Parse error log',
          rules: ['%{TIMESTAMP_ISO8601:timestamp} %{INT:thread:int} \\[%{WORD:level}\\] (?:\\[%{NOTSPACE:mysql.error_code}\\] \\[%{WORD:mysql.subsystem}\\] )?%{GREEDYDATA:msg}'],
        },
        { type: 'lookup', name: 'Severity', source: 'level', target: 'severity', table: { note: 'info', system: 'info', warning: 'warn', error: 'error' }, caseInsensitive: true, defaultValue: 'info' },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
      ],
      samples: [
        '2024-05-01T12:00:01.123456Z 0 [System] [MY-010931] [Server] /usr/sbin/mysqld: ready for connections. Version: \'8.0.36\'  socket: \'/var/run/mysqld/mysqld.sock\'  port: 3306  MySQL Community Server - GPL.',
        "2024-05-01T12:00:02.000000Z 12 [ERROR] [MY-010584] [Repl] Replica SQL for channel '': Worker 1 failed executing transaction; Error 'Duplicate entry '42' for key 'orders.PRIMARY'' on query.",
        '2024-05-01T12:00:03.500000Z 0 [Warning] [MY-010068] [Server] CA certificate ca.pem is self signed.',
        '2024-05-01 12:00:04 0 [Note] InnoDB: Buffer pool(s) load completed at 240501 12:00:04',
      ],
      expect: {
        '0': { status: 'info', '@mysql.subsystem': 'Server', '@mysql.error_code': 'MY-010931' },
        '1': { status: 'error', '@thread': 12, '@mysql.subsystem': 'Repl' },
        '2': { status: 'warn' },
        '3': { status: 'info', '@level': 'Note' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'MySQL overview',
      description: 'Connections, throughput by statement type, InnoDB efficiency and replication for every MySQL server.',
      vars: ['host'],
      varMetric: 'mysql.performance.threads_connected',
      rows: [
        row(
          3,
          qv('Connections', `sum:mysql.performance.threads_connected${H}`, { unit: 'connection' }),
          qv('Queries', `sum:mysql.performance.questions${H}`, { unit: 'query/second' }),
          qv('Slow queries', `sum:mysql.performance.slow_queries${H}`, { unit: 'query/second', precision: 2, warn: 0.1, crit: 1 }),
          qv('Buffer pool hit ratio', [`sum:mysql.innodb.buffer_pool_reads${H}`, `sum:mysql.innodb.buffer_pool_read_requests${H}`], { formula: '(1 - a / b) * 100', unit: 'percent', warn: 99, crit: 95, below: true }),
        ),
        row(
          5,
          ts('Statements by type', [`sum:mysql.performance.com_select${H}`, `sum:mysql.performance.com_insert${H}`, `sum:mysql.performance.com_update${H}`, `sum:mysql.performance.com_delete${H}`], { unit: 'query/second', display: 'area' }),
          ts('Threads connected and running', [`sum:mysql.performance.threads_connected${H} by {host}`, `sum:mysql.performance.threads_running${H} by {host}`], { unit: 'connection' }),
        ),
        row(
          5,
          ts('Slow queries', `sum:mysql.performance.slow_queries${H} by {host}`, { unit: 'query/second', display: 'bars' }),
          ts('Replication lag', `max:mysql.replication.seconds_behind_master${H} by {host}`, { unit: 'second', markers: [{ value: 60, label: 'warn', color: 'amber' }] }),
        ),
        row(
          5,
          ts('InnoDB reads: logical vs disk', [`sum:mysql.innodb.buffer_pool_read_requests${H}`, `sum:mysql.innodb.buffer_pool_reads${H}`], { unit: 'read/second' }),
          ts('Row lock waits and disk temp tables', [`sum:mysql.innodb.row_lock_waits${H}`, `sum:mysql.performance.created_tmp_disk_tables${H}`]),
        ),
        row(
          5,
          top('Connections by host', `max:mysql.performance.threads_connected${H} by {host}`, { unit: 'connection' }),
          top('Aborted connects by host', `sum:mysql.net.aborted_connects${H} by {host}`, { unit: 'connection/second' }),
          monitorSummary('mysql', { w: 4 }),
        ),
        row(6, logStream('source:mysql', { title: 'Error log', columns: ['host', 'status'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('connection-saturation', 'Connection usage is high', ['max:mysql.performance.threads_connected{*} by {host}', 'max:mysql.net.max_connections_available{*} by {host}'], 'a / b * 100', {
      critical: 90,
      warning: 75,
      multiAlert: true,
      severity: 'high',
      description: 'Open connections as a percentage of max_connections. New clients get "Too many connections" at 100%.',
      message: msg('MySQL on {{group.host}} is using {{value}}% of max_connections.', 'Look for connection leaks or put a pool such as ProxySQL in front.'),
    }),
    metricMonitor('replication-lag', 'Replica is lagging', 'max:mysql.replication.seconds_behind_master{*} by {host}', {
      critical: 300,
      warning: 60,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'A replica is more than 5 minutes behind its source for the whole window.',
      message: msg('Replica {{group.host}} is {{value}}s behind its source.', 'Check long transactions on the source and the replica SQL thread state.'),
    }),
    metricMonitor('slow-queries', 'Slow queries are piling up', 'sum:mysql.performance.slow_queries{*} by {host}.as_count()', {
      critical: 100,
      warning: 20,
      aggregation: 'sum',
      window: 600,
      multiAlert: true,
      description: 'Queries slower than long_query_time in the last 10 minutes.',
      message: msg('{{value}} slow queries on {{group.host}} in 10 minutes.', 'Open the slow query log or Database Monitoring to find the statements.'),
    }),
    logMonitor('errors', 'Errors in the MySQL error log', 'source:mysql status:error', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'ERROR lines in the error log over 5 minutes.',
      message: msg('{{value}} errors from MySQL on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['mysql.'], otel: ['mysql.'], prometheus: ['mysql_global_status_', 'mysql_global_variables_'] },
    logSources: ['mysql', 'mariadb'],
    dbSystems: ['mysql', 'mariadb'],
  },
});
