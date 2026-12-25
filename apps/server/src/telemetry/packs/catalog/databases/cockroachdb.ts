import { board, count, definePack, fileLogsGuides, gauge, logStream, metricMonitor, monitorSummary, msg, promGuide, ddGuide, qv, row, shared, top, ts } from '../../build';

const F = '{cluster:$cluster,host:$host}';

export default definePack({
  id: 'cockroachdb',
  name: 'CockroachDB',
  version: '1.0.0',
  category: 'databases',
  description: 'SQL throughput and failures, connections, live nodes, unavailable and under-replicated ranges, capacity, clock offset and transaction restarts for CockroachDB.',
  overview: `Watch a distributed SQL cluster from one place: statements per second by type, SQL failures, open connections, live nodes, unavailable and under-replicated ranges, store capacity, clock offset between nodes and transaction restarts from contention.

Scrape each node's /_status/vars Prometheus endpoint or use the Datadog Agent cockroachdb check. CockroachDB's structured log lines are parsed for severity, goroutine and channel.`,
  logo: { monogram: 'Cr', color: '#6933FF' },
  keywords: ['cockroachdb', 'cockroach', 'distributed sql', 'newsql', 'postgres-compatible'],
  links: [{ label: 'CockroachDB metrics', url: 'https://www.cockroachlabs.com/docs/stable/metrics' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('cockroachdb.sql.conns', 'connection', 'Open SQL connections.', { prometheus: 'sql_conns' }, true),
    count('cockroachdb.sql.select.count', 'query', 'SELECT statements.', { prometheus: 'sql_select_count' }),
    count('cockroachdb.sql.insert.count', 'query', 'INSERT statements.', { prometheus: 'sql_insert_count' }),
    count('cockroachdb.sql.update.count', 'query', 'UPDATE statements.', { prometheus: 'sql_update_count' }),
    count('cockroachdb.sql.delete.count', 'query', 'DELETE statements.', { prometheus: 'sql_delete_count' }),
    count('cockroachdb.sql.failure.count', 'query', 'Statements that returned an error.', { prometheus: 'sql_failure_count' }),
    count('cockroachdb.txn.restarts', 'transaction', 'Transaction restarts (contention and retries).', { prometheus: 'txn_restarts' }),
    gauge('cockroachdb.liveness.livenodes', 'node', 'Live nodes seen by this node.', { prometheus: 'liveness_livenodes' }),
    gauge('cockroachdb.ranges.unavailable', 'range', 'Ranges without a quorum of live replicas.', { prometheus: 'ranges_unavailable' }),
    gauge('cockroachdb.ranges.underreplicated', 'range', 'Ranges with fewer replicas than configured.', { prometheus: 'ranges_underreplicated' }),
    shared(gauge('cockroachdb.capacity.available', 'byte', 'Store capacity still available.', { prometheus: 'capacity_available' })),
    shared(gauge('cockroachdb.capacity.total', 'byte', 'Store capacity.', { prometheus: 'capacity' })),
    gauge('cockroachdb.clock.offset.meannanos', 'nanosecond', 'Mean clock offset against other nodes.', { prometheus: 'clock_offset_meannanos' }),
  ],
  sources: [
    promGuide({ exporter: 'CockroachDB', port: 8080, job: 'cockroachdb', path: '/_status/vars', intro: 'Every node serves Prometheus metrics on its HTTP port at /_status/vars; add one target per node.' }),
    ddGuide({
      check: 'cockroachdb',
      config: `init_config:

instances:
  - openmetrics_endpoint: http://localhost:8080/_status/vars`,
      logs: `- type: file
  path: /cockroach-data/logs/cockroach.log
  source: cockroachdb
  service: cockroachdb`,
    }),
    ...fileLogsGuides({ source: 'cockroachdb', paths: ['/cockroach-data/logs/cockroach.log'], service: 'cockroachdb', multiline: '^[IWEF]\\d{6}' }),
  ],
  logs: [
    {
      source: 'cockroachdb',
      title: 'cockroach.log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{CRDB_SEV:sev_char}%{CRDB_DATE} %{TIME} %{INT:goroutine:int} (?:%{INT:channel_id:int}@)?%{NOTSPACE:file}:%{INT:line:int} %{GREEDYDATA:msg}'], patterns: { CRDB_SEV: '[IWEF]', CRDB_DATE: '\\d{6}' } },
        { type: 'lookup', name: 'Severity', source: 'sev_char', target: 'severity', table: { I: 'info', W: 'warning', E: 'error', F: 'critical' }, defaultValue: 'info' },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
      ],
      samples: [
        'I240501 12:00:01.123456 312 server/server.go:1734 ⋮ [n1] 42 starting cockroach node',
        'W240501 12:00:02.456789 9811 kv/kvserver/replica_range_lease.go:1192 ⋮ [n2,s2,r54/2:‹/Table/5{3-4}›] 77 have been waiting 1.5s attempting to acquire lease',
        'E240501 12:00:03.789012 551 7@util/log/file_sync_buffer.go:238 ⋮ [n3] 12 disk stall detected',
      ],
      expect: {
        '0': { status: 'info', '@goroutine': 312, '@file': 'server/server.go' },
        '1': { status: 'warn' },
        '2': { status: 'error', '@channel_id': 7 },
      },
    },
  ],
  dashboards: [
    board({
      title: 'CockroachDB overview',
      description: 'SQL load, replication health, capacity and clock offset for every node.',
      vars: ['cluster', 'host'],
      varMetric: 'cockroachdb.sql.conns',
      rows: [
        row(
          3,
          qv('Live nodes', `min:cockroachdb.liveness.livenodes${F}`, { unit: 'node', reducer: 'min' }),
          qv('Unavailable ranges', `max:cockroachdb.ranges.unavailable${F}`, { unit: 'range', reducer: 'max', warn: 0.5, crit: 1 }),
          qv('Under-replicated ranges', `max:cockroachdb.ranges.underreplicated${F}`, { unit: 'range', reducer: 'max', warn: 1, crit: 50 }),
          qv('Capacity used', [`sum:cockroachdb.capacity.available${F}`, `sum:cockroachdb.capacity.total${F}`], { formula: '(1 - a / b) * 100', unit: 'percent', warn: 70, crit: 85 }),
        ),
        row(
          5,
          ts('Statements', [`sum:cockroachdb.sql.select.count${F}.as_rate()`, `sum:cockroachdb.sql.insert.count${F}.as_rate()`, `sum:cockroachdb.sql.update.count${F}.as_rate()`, `sum:cockroachdb.sql.delete.count${F}.as_rate()`], { unit: 'query/second', display: 'area' }),
          ts('SQL failures and transaction restarts', [`sum:cockroachdb.sql.failure.count${F}.as_rate()`, `sum:cockroachdb.txn.restarts${F}.as_rate()`], { display: 'bars' }),
        ),
        row(
          5,
          ts('SQL connections', `sum:cockroachdb.sql.conns${F} by {host}`, { unit: 'connection' }),
          ts('Clock offset', `max:cockroachdb.clock.offset.meannanos${F} by {host}`, { formulas: 'a / 1000000', unit: 'millisecond', markers: [{ value: 400, label: '80% of max-offset', color: 'red' }] }),
        ),
        row(
          5,
          top('Capacity available by node', `min:cockroachdb.capacity.available${F} by {host}`, { unit: 'byte', order: 'asc' }),
          top('Under-replicated ranges by node', `max:cockroachdb.ranges.underreplicated${F} by {host}`, { unit: 'range' }),
          monitorSummary('cockroachdb', { w: 4 }),
        ),
        row(6, logStream('source:cockroachdb', { title: 'Node logs', columns: ['host', 'status', 'file'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('unavailable-ranges', 'Ranges are unavailable', 'max:cockroachdb.ranges.unavailable{*} by {cluster}', {
      critical: 0,
      multiAlert: true,
      severity: 'critical',
      description: 'Some ranges have lost quorum: reads and writes to them fail.',
      message: msg('{{value}} ranges are unavailable in {{group.cluster}}.', 'Bring the dead nodes back or check the DB Console Problem Ranges report.'),
    }),
    metricMonitor('underreplicated-ranges', 'Ranges are under-replicated', 'max:cockroachdb.ranges.underreplicated{*} by {cluster}', {
      critical: 0,
      window: 900,
      aggregation: 'min',
      multiAlert: true,
      description: 'Ranges have stayed under-replicated for 15 minutes; one more failure could make them unavailable.',
      message: msg('{{value}} ranges are under-replicated in {{group.cluster}}.'),
    }),
    metricMonitor('clock-offset', 'Clock offset is approaching the maximum', 'max:cockroachdb.clock.offset.meannanos{*} by {host}', {
      critical: 400000000,
      warning: 250000000,
      multiAlert: true,
      severity: 'high',
      recommended: false,
      description: 'Nodes shut down when their clock is more than 80% of --max-offset (500 ms) away from the cluster.',
      message: msg('Clock offset on {{group.host}} is {{value}} ns.', 'Check NTP or chrony on the host.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['cockroachdb.'] },
    logSources: ['cockroachdb', 'cockroach'],
    dbSystems: ['cockroachdb'],
  },
});
