import { board, count, definePack, fileLogsGuides, gauge, logMonitor, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'clickhouse',
  name: 'ClickHouse',
  version: '1.0.0',
  category: 'databases',
  canonical: 'prometheus',
  description: 'Queries, failures, inserted rows, connections, merges, memory, replica delay and parts per partition for ClickHouse.',
  overview: `Monitor ClickHouse straight from its built-in Prometheus endpoint: running queries, query and failure rates, selects versus inserts, rows inserted, delayed and rejected inserts, TCP and HTTP connections, background merges, tracked memory, read-only replicas, replication delay and the largest parts count per partition ("too many parts").

Dashboards are authored against ClickHouse's native Prometheus names; installing against the Datadog Agent clickhouse check maps the same widgets to its metric names. Server logs are parsed for level, thread and query id.`,
  logo: { monogram: 'CH', color: '#FAFF69', fg: '#161616' },
  keywords: ['clickhouse', 'olap', 'columnar', 'analytics', 'mergetree'],
  links: [{ label: 'ClickHouse Prometheus endpoint', url: 'https://clickhouse.com/docs/en/operations/server-configuration-parameters/settings#prometheus' }],
  tagMap: { datadog: { instance: 'host' } },
  metrics: [
    gauge('ClickHouseMetrics_Query', 'query', 'Queries currently executing.', { datadog: 'clickhouse.query.active' }, true),
    count('ClickHouseProfileEvents_Query', 'query', 'Queries started.', { datadog: 'clickhouse.query.count' }),
    count('ClickHouseProfileEvents_FailedQuery', 'query', 'Queries that failed.', { datadog: 'clickhouse.query.failed.count' }),
    count('ClickHouseProfileEvents_SelectQuery', 'query', 'SELECT queries started.', { datadog: 'clickhouse.query.select.count' }),
    count('ClickHouseProfileEvents_InsertQuery', 'query', 'INSERT queries started.', { datadog: 'clickhouse.query.insert.count' }),
    count('ClickHouseProfileEvents_InsertedRows', 'row', 'Rows inserted.', { datadog: 'clickhouse.table.insert.row.count' }),
    count('ClickHouseProfileEvents_DelayedInserts', 'query', 'INSERTs throttled because a partition has too many parts.', { datadog: 'clickhouse.table.insert.delayed.count' }),
    count('ClickHouseProfileEvents_RejectedInserts', 'query', 'INSERTs rejected with TOO_MANY_PARTS.', { datadog: 'clickhouse.table.insert.rejected.count' }),
    gauge('ClickHouseMetrics_TCPConnection', 'connection', 'Native-protocol connections.', { datadog: 'clickhouse.connection.tcp' }),
    gauge('ClickHouseMetrics_HTTPConnection', 'connection', 'HTTP connections.', { datadog: 'clickhouse.connection.http' }),
    gauge('ClickHouseMetrics_Merge', 'merge', 'Background merges running.', { datadog: 'clickhouse.merge.active' }),
    gauge('ClickHouseMetrics_MemoryTracking', 'byte', 'Memory tracked by the server.', { datadog: 'clickhouse.query.memory' }),
    gauge('ClickHouseMetrics_ReadonlyReplica', 'table', 'Replicated tables in read-only mode.', { datadog: 'clickhouse.table.replicated.readonly' }),
    gauge('ClickHouseAsyncMetrics_ReplicasMaxAbsoluteDelay', 'second', 'Largest replication delay of any replicated table.', { datadog: 'clickhouse.replica.delay.absolute' }),
    gauge('ClickHouseAsyncMetrics_MaxPartCountForPartition', 'part', 'Largest number of active parts in one partition.', { datadog: 'clickhouse.part.max_count' }),
  ],
  sources: [
    promGuide({
      exporter: 'ClickHouse',
      port: 9363,
      job: 'clickhouse',
      intro: 'Enable the built-in endpoint in config.d/prometheus.xml: <prometheus><endpoint>/metrics</endpoint><port>9363</port><metrics>true</metrics><events>true</events><asynchronous_metrics>true</asynchronous_metrics></prometheus>, then restart ClickHouse.',
    }),
    ...fileLogsGuides({ source: 'clickhouse', paths: ['/var/log/clickhouse-server/clickhouse-server.log'], service: 'clickhouse', multiline: '^\\d{4}\\.\\d{2}\\.\\d{2}' }),
  ],
  logs: [
    {
      source: 'clickhouse',
      title: 'Server log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{YEAR}\\.%{MONTHNUM}\\.%{MONTHDAY} %{TIME} \\[ %{INT:thread_id:int} \\] \\{%{DATA:query_id}\\} <%{WORD:level}> %{DATA:logger}: %{GREEDYDATA:msg}'] },
        { type: 'lookup', name: 'Level', source: 'level', target: 'severity', table: { Fatal: 'critical', Critical: 'critical', Error: 'error', Warning: 'warning', Notice: 'notice', Information: 'info', Debug: 'debug', Trace: 'debug', Test: 'debug' }, defaultValue: 'info' },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
      ],
      samples: [
        '2024.05.01 12:00:01.123456 [ 512 ] {} <Information> Application: Ready for connections.',
        '2024.05.01 12:00:02.456789 [ 733 ] {8f1c0b9e-2a6d-4a55-9a8e-4f0e1d2c3b4a} <Error> executeQuery: Code: 252. DB::Exception: Too many parts (300). (TOO_MANY_PARTS)',
        '2024.05.01 12:00:03.000001 [ 801 ] {} <Warning> default.events (ReplicatedMergeTreeRestartingThread): Table is in readonly mode',
      ],
      expect: {
        '0': { status: 'info', '@thread_id': 512, '@logger': 'Application' },
        '1': { status: 'error', '@query_id': '8f1c0b9e-2a6d-4a55-9a8e-4f0e1d2c3b4a', '@logger': 'executeQuery' },
        '2': { status: 'warn' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'ClickHouse overview',
      description: 'Query load and failures, ingestion, connections, merges, memory and replication for every server.',
      vars: ['instance'],
      varMetric: 'ClickHouseMetrics_Query',
      rows: [
        row(
          3,
          qv('Running queries', `sum:ClickHouseMetrics_Query${I}`, { unit: 'query' }),
          qv('Failed queries', `sum:ClickHouseProfileEvents_FailedQuery${I}.as_rate()`, { unit: 'query/second', precision: 2, warn: 0.1, crit: 1 }),
          qv('Rows inserted', `sum:ClickHouseProfileEvents_InsertedRows${I}.as_rate()`, { unit: 'row/second' }),
          qv('Max parts per partition', `max:ClickHouseAsyncMetrics_MaxPartCountForPartition${I}`, { unit: 'part', reducer: 'max', warn: 150, crit: 250 }),
        ),
        row(
          5,
          ts('Queries', [`sum:ClickHouseProfileEvents_SelectQuery${I}.as_rate()`, `sum:ClickHouseProfileEvents_InsertQuery${I}.as_rate()`, `sum:ClickHouseProfileEvents_FailedQuery${I}.as_rate()`], { unit: 'query/second' }),
          ts('Connections', [`sum:ClickHouseMetrics_TCPConnection${I}`, `sum:ClickHouseMetrics_HTTPConnection${I}`], { unit: 'connection', display: 'area' }),
        ),
        row(
          5,
          ts('Inserted rows', `sum:ClickHouseProfileEvents_InsertedRows${I} by {instance}.as_rate()`, { unit: 'row/second', display: 'bars' }),
          ts('Delayed and rejected inserts', [`sum:ClickHouseProfileEvents_DelayedInserts${I}.as_count()`, `sum:ClickHouseProfileEvents_RejectedInserts${I}.as_count()`], { unit: 'query', display: 'bars' }),
        ),
        row(
          5,
          ts('Tracked memory', `max:ClickHouseMetrics_MemoryTracking${I} by {instance}`, { unit: 'byte' }),
          ts('Merges running', `sum:ClickHouseMetrics_Merge${I} by {instance}`, { unit: 'merge' }),
        ),
        row(
          5,
          top('Replica delay', `max:ClickHouseAsyncMetrics_ReplicasMaxAbsoluteDelay${I} by {instance}`, { unit: 'second' }),
          top('Read-only replicas', `max:ClickHouseMetrics_ReadonlyReplica${I} by {instance}`, { unit: 'table' }),
          monitorSummary('clickhouse', { w: 4 }),
        ),
        row(6, logStream('source:clickhouse', { title: 'Server log', columns: ['host', 'status', 'logger', 'query_id'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('too-many-parts', 'A partition is approaching too many parts', 'max:ClickHouseAsyncMetrics_MaxPartCountForPartition{*} by {instance}', {
      critical: 250,
      warning: 150,
      multiAlert: true,
      severity: 'high',
      description: 'INSERTs are throttled at parts_to_delay_insert (150) and rejected at parts_to_throw_insert (300).',
      message: msg('{{group.instance}} has a partition with {{value}} parts.', 'Batch inserts into fewer, larger blocks or use async_insert.'),
    }),
    metricMonitor('readonly-replica', 'Replicated tables are read-only', 'max:ClickHouseMetrics_ReadonlyReplica{*} by {instance}', {
      critical: 0,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Tables switch to read-only when the replica loses its ZooKeeper / Keeper session.',
      message: msg('{{value}} tables on {{group.instance}} are read-only.', 'Check Keeper connectivity and system.replicas.'),
    }),
    metricMonitor('failed-queries', 'Query failures are elevated', 'sum:ClickHouseProfileEvents_FailedQuery{*} by {instance}.as_count()', {
      critical: 100,
      warning: 20,
      multiAlert: true,
      recommended: false,
      description: 'Failed queries over 5 minutes.',
      message: msg('{{value}} queries failed on {{group.instance}}.'),
    }),
    logMonitor('errors', 'ClickHouse errors', 'source:clickhouse status:(error OR critical)', {
      critical: 20,
      warning: 5,
      groupBy: ['host'],
      recommended: false,
      description: 'Error and fatal lines in the server log over 5 minutes.',
      message: msg('{{value}} errors from ClickHouse on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['ClickHouse'], datadog: ['clickhouse.'] },
    logSources: ['clickhouse'],
    dbSystems: ['clickhouse'],
  },
});
