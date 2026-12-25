import { board, count, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const F = '{db:$db,host:$host}';
const H = '{host:$host}';

export default definePack({
  id: 'postgresql',
  name: 'PostgreSQL',
  version: '1.2.0',
  category: 'databases',
  description: 'Connections, transactions, cache hit ratio, replication lag, locks and table bloat for PostgreSQL.',
  overview: `Watch every PostgreSQL server and database: connection saturation, transaction throughput, buffer cache efficiency, replication lag, deadlocks and dead-tuple bloat.

Works with the Datadog Agent postgres check, the OpenTelemetry Collector postgresql receiver and the Prometheus postgres_exporter. Opsvorn detects which one sends data and renders the dashboards and monitors with that source's metric names.

Server logs parsed by the pipeline carry the process id, user, database and severity, so slow-statement and FATAL lines are searchable and alertable.`,
  logo: { monogram: 'Pg', color: '#336791' },
  keywords: ['postgres', 'sql', 'rds', 'aurora', 'database'],
  links: [
    { label: 'PostgreSQL statistics collector', url: 'https://www.postgresql.org/docs/current/monitoring-stats.html' },
    { label: 'postgres_exporter', url: 'https://github.com/prometheus-community/postgres_exporter' },
  ],
  tagMap: {
    otel: { db: 'postgresql.database.name', table: 'postgresql.table.name', lock_mode: 'mode' },
    prometheus: { db: 'datname', host: 'instance', table: 'relname', lock_mode: 'mode' },
  },
  metrics: [
    gauge('postgresql.connections', 'connection', 'Active backend connections, per database.', { otel: 'postgresql.backends', prometheus: 'pg_stat_database_numbackends' }, true),
    gauge('postgresql.max_connections', 'connection', 'The max_connections setting.', { otel: 'postgresql.connection.max', prometheus: 'pg_settings_max_connections' }),
    rate('postgresql.commits', 'transaction/second', 'Committed transactions.', { otel: ctr('postgresql.commits'), prometheus: ctr('pg_stat_database_xact_commit') }, true),
    rate('postgresql.rollbacks', 'transaction/second', 'Rolled back transactions.', { otel: ctr('postgresql.rollbacks'), prometheus: ctr('pg_stat_database_xact_rollback') }),
    rate('postgresql.deadlocks', 'lock/second', 'Deadlocks detected.', { otel: ctr('postgresql.deadlocks'), prometheus: ctr('pg_stat_database_deadlocks') }),
    rate('postgresql.buffer_hit', 'hit/second', 'Disk blocks found in the buffer cache.', { otel: ctr('postgresql.blks_hit'), prometheus: ctr('pg_stat_database_blks_hit') }),
    rate('postgresql.disk_read', 'block/second', 'Disk blocks read from disk.', { otel: ctr('postgresql.blks_read'), prometheus: ctr('pg_stat_database_blks_read') }),
    rate('postgresql.rows_fetched', 'row/second', 'Rows fetched by queries.', { otel: ctr('postgresql.tup_fetched'), prometheus: ctr('pg_stat_database_tup_fetched') }),
    rate('postgresql.rows_returned', 'row/second', 'Rows returned by queries.', { otel: ctr('postgresql.tup_returned'), prometheus: ctr('pg_stat_database_tup_returned') }),
    rate('postgresql.rows_inserted', 'row/second', 'Rows inserted.', { otel: ctr('postgresql.tup_inserted'), prometheus: ctr('pg_stat_database_tup_inserted') }),
    rate('postgresql.rows_updated', 'row/second', 'Rows updated.', { otel: ctr('postgresql.tup_updated'), prometheus: ctr('pg_stat_database_tup_updated') }),
    rate('postgresql.rows_deleted', 'row/second', 'Rows deleted.', { otel: ctr('postgresql.tup_deleted'), prometheus: ctr('pg_stat_database_tup_deleted') }),
    rate('postgresql.temp_bytes', 'byte/second', 'Bytes written to temporary files by queries.', { prometheus: ctr('pg_stat_database_temp_bytes') }),
    gauge('postgresql.database_size', 'byte', 'Disk space used by the database.', { otel: 'postgresql.db_size', prometheus: 'pg_database_size_bytes' }),
    gauge('postgresql.replication_delay', 'second', 'Replication lag of a standby behind the primary.', { otel: gg('postgresql.wal.lag', 'operation:replay'), prometheus: 'pg_replication_lag_seconds' }),
    gauge('postgresql.locks', 'lock', 'Locks held, by lock mode.', { otel: 'postgresql.database.locks', prometheus: 'pg_locks_count' }),
    gauge('postgresql.dead_rows', 'row', 'Dead tuples waiting for VACUUM, per table.', { otel: gg('postgresql.rows', 'state:dead'), prometheus: 'pg_stat_user_tables_n_dead_tup' }),
    gauge('postgresql.live_rows', 'row', 'Live tuples, per table.', { otel: gg('postgresql.rows', 'state:live'), prometheus: 'pg_stat_user_tables_n_live_tup' }),
    rate('postgresql.seq_scans', 'scan/second', 'Sequential scans, per table.', { otel: ctr('postgresql.sequential_scans'), prometheus: ctr('pg_stat_user_tables_seq_scan') }),
    rate('postgresql.index_scans', 'scan/second', 'Index scans, per table.', { otel: ctr('postgresql.index.scans'), prometheus: ctr('pg_stat_user_tables_idx_scan') }),
    count('postgresql.bgwriter.checkpoints_timed', 'checkpoint', 'Scheduled checkpoints.', { otel: ctr('postgresql.bgwriter.checkpoint.count', 'type:scheduled'), prometheus: ctr('pg_stat_bgwriter_checkpoints_timed_total') }),
    count('postgresql.bgwriter.checkpoints_requested', 'checkpoint', 'Requested checkpoints (WAL pressure).', { otel: ctr('postgresql.bgwriter.checkpoint.count', 'type:requested'), prometheus: ctr('pg_stat_bgwriter_checkpoints_req_total') }),
  ],
  sources: [
    ddGuide({
      check: 'postgres',
      config: `init_config:

instances:
  - host: localhost
    port: 5432
    username: datadog
    password: <PASSWORD>
    dbname: postgres
    collect_activity_metrics: true
    relations:
      - relation_regex: .*`,
      logs: `- type: file
  path: /var/log/postgresql/*.log
  source: postgresql
  service: postgresql`,
    }),
    otelGuide({
      receiver: 'postgresql',
      config: `endpoint: localhost:5432
transport: tcp
username: otel
password: \${env:POSTGRES_PASSWORD}
collection_interval: 30s
tls:
  insecure: true
metrics:
  postgresql.blks_hit: { enabled: true }
  postgresql.blks_read: { enabled: true }
  postgresql.tup_fetched: { enabled: true }
  postgresql.tup_returned: { enabled: true }
  postgresql.tup_inserted: { enabled: true }
  postgresql.tup_updated: { enabled: true }
  postgresql.tup_deleted: { enabled: true }
  postgresql.deadlocks: { enabled: true }
  postgresql.database.locks: { enabled: true }
  postgresql.sequential_scans: { enabled: true }`,
      extra: 'Grant the monitoring user pg_monitor: GRANT pg_monitor TO otel;',
    }),
    promGuide({
      exporter: 'postgres_exporter',
      port: 9187,
      job: 'postgres',
      run: `docker run -d --name postgres-exporter -p 9187:9187 \\
  -e DATA_SOURCE_NAME="postgresql://exporter:<PASSWORD>@db:5432/postgres?sslmode=disable" \\
  quay.io/prometheuscommunity/postgres-exporter`,
    }),
    ...fileLogsGuides({ source: 'postgresql', paths: ['/var/log/postgresql/*.log'], service: 'postgresql', multiline: '^\\d{4}-\\d{2}-\\d{2}' }),
  ],
  logs: [
    {
      source: 'postgresql',
      title: 'Server logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse log_line_prefix',
          rules: [
            '%{TIMESTAMP_ISO8601:timestamp} %{WORD:timezone} \\[%{INT:pid:int}\\] (?:%{USER:db.user}@%{NOTSPACE:db.name} )?%{WORD:level}:\\s+(?:duration: %{NUMBER:duration_ms:float} ms\\s+(?:statement|execute [^:]*): %{GREEDYDATA:db.statement}|%{GREEDYDATA:msg})',
          ],
        },
        { type: 'status_remapper', name: 'Severity', sources: ['level'] },
        { type: 'arithmetic', name: 'Duration (ns)', target: 'duration', expression: 'round(@duration_ms * 1000000)' },
      ],
      samples: [
        '2024-05-01 12:00:01.123 UTC [4211] app@orders ERROR:  duplicate key value violates unique constraint "orders_pkey"',
        '2024-05-01 12:00:02.456 UTC [4212] app@orders LOG:  duration: 1532.118 ms  statement: SELECT * FROM orders WHERE customer_id = 42',
        '2024-05-01 12:00:03.789 UTC [1] LOG:  checkpoint starting: time',
        '2024-05-01 12:00:04.001 UTC [4213] app@orders FATAL:  remaining connection slots are reserved for non-replication superuser connections',
      ],
      expect: {
        '0': { status: 'error', '@db.user': 'app', '@db.name': 'orders', '@pid': 4211 },
        '1': { status: 'info', '@duration_ms': 1532.118, '@duration': 1532118000 },
        '2': { status: 'info', '@msg': 'checkpoint starting: time' },
        '3': { status: 'critical' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'PostgreSQL overview',
      description: 'Connections, throughput, cache efficiency, replication and table health for every PostgreSQL server.',
      vars: ['db', 'host'],
      varMetric: 'postgresql.connections',
      rows: [
        row(
          3,
          qv('Connections', `sum:postgresql.connections${F}`, { unit: 'connection' }),
          qv('Connection usage', [`sum:postgresql.connections${H}`, `sum:postgresql.max_connections${H}`], { formula: 'a / b * 100', unit: 'percent', warn: 70, crit: 90 }),
          qv('Commits', `sum:postgresql.commits${F}`, { unit: 'transaction/second', precision: 1 }),
          qv('Cache hit ratio', [`sum:postgresql.buffer_hit${F}`, `sum:postgresql.disk_read${F}`], { formula: 'a / (a + b) * 100', unit: 'percent', warn: 95, crit: 90, below: true }),
        ),
        row(
          5,
          ts('Connections by database', `sum:postgresql.connections${F} by {db}`, { unit: 'connection', display: 'area' }),
          ts('Transactions', [`sum:postgresql.commits${F}`, `sum:postgresql.rollbacks${F}`], { unit: 'transaction/second' }),
        ),
        row(
          5,
          ts('Row operations', [`sum:postgresql.rows_fetched${F}`, `sum:postgresql.rows_inserted${F}`, `sum:postgresql.rows_updated${F}`, `sum:postgresql.rows_deleted${F}`], { unit: 'row/second' }),
          ts('Cache hit ratio by database', [`sum:postgresql.buffer_hit${F} by {db}`, `sum:postgresql.disk_read${F} by {db}`], { formulas: 'a / (a + b) * 100', unit: 'percent' }),
        ),
        row(
          5,
          ts('Database size', `avg:postgresql.database_size${F} by {db}`, { unit: 'byte' }),
          ts('Replication delay', `max:postgresql.replication_delay${H} by {host}`, { unit: 'second', markers: [{ value: 30, label: 'warn', color: 'amber' }] }),
        ),
        row(
          5,
          ts('Deadlocks', `sum:postgresql.deadlocks${F} by {db}`, { display: 'bars' }),
          ts('Locks by mode', `sum:postgresql.locks${F} by {lock_mode}`, { display: 'area' }),
        ),
        row(
          5,
          top('Dead rows by table', `max:postgresql.dead_rows${F} by {table}`, { unit: 'row' }),
          top('Sequential scans by table', `sum:postgresql.seq_scans${F} by {table}`, { unit: 'scan/second' }),
          monitorSummary('postgresql', { w: 4 }),
        ),
        row(6, logStream('source:postgresql', { title: 'Server logs', columns: ['host', 'status'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('connection-saturation', 'Connection usage is high', ['sum:postgresql.connections{*} by {host}', 'sum:postgresql.max_connections{*} by {host}'], 'a / b * 100', {
      critical: 90,
      warning: 75,
      multiAlert: true,
      severity: 'high',
      description: 'Percent of max_connections in use. New clients are refused at 100%.',
      message: msg('PostgreSQL on {{group.host}} is using {{value}}% of max_connections.', 'Look for connection leaks or add a pooler such as PgBouncer.'),
    }),
    metricMonitor('replication-lag', 'Replication lag is high', 'max:postgresql.replication_delay{*} by {host}', {
      critical: 300,
      warning: 60,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'A standby is more than 5 minutes behind the primary for the whole window.',
      message: msg('Standby {{group.host}} is {{value}}s behind the primary.', 'Check network throughput and long-running queries on the standby.'),
    }),
    metricMonitor('deadlocks', 'Deadlocks detected', 'sum:postgresql.deadlocks{*} by {db}.as_count()', {
      critical: 5,
      warning: 1,
      aggregation: 'sum',
      window: 600,
      multiAlert: true,
      description: 'Deadlocks in the last 10 minutes, per database.',
      message: msg('{{value}} deadlocks in database {{group.db}}.'),
    }),
    formulaMonitor('cache-hit-ratio', 'Cache hit ratio is low', ['sum:postgresql.buffer_hit{*} by {db}', 'sum:postgresql.disk_read{*} by {db}'], 'a / (a + b) * 100', {
      critical: 80,
      warning: 90,
      comparator: '<',
      window: 900,
      multiAlert: true,
      recommended: false,
      description: 'Less than 80% of block reads are served from shared buffers.',
      message: msg('Cache hit ratio of {{group.db}} dropped to {{value}}%.', 'Consider raising shared_buffers or adding indexes for sequential-scan heavy tables.'),
    }),
    logMonitor('fatal-errors', 'FATAL or PANIC errors', 'source:postgresql status:critical', {
      critical: 0,
      groupBy: ['host'],
      severity: 'high',
      description: 'Any FATAL or PANIC line in the server log.',
      message: msg('{{value}} FATAL/PANIC lines from PostgreSQL on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['postgresql.'], otel: ['postgresql.'], prometheus: ['pg_stat_', 'pg_settings_'] },
    logSources: ['postgresql', 'postgres'],
    dbSystems: ['postgresql'],
  },
});
