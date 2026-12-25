import { board, ctr, ddGuide, definePack, fileLogsGuides, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, qv, rate, row, top, ts } from '../../build';

const F = '{cassandra_cluster:$cassandra_cluster,host:$host}';

export default definePack({
  id: 'cassandra',
  name: 'Apache Cassandra',
  version: '1.0.0',
  category: 'databases',
  description: 'Client request throughput and latency, timeouts, unavailables, dropped messages, compactions and storage load for Apache Cassandra.',
  overview: `Track coordinator-level health of Cassandra and DataStax clusters: reads and writes per second, p95 and p99 client latency, timeouts and unavailable errors, dropped messages, blocked thread-pool tasks, pending compactions and on-disk load per node.

Metrics come from JMX through the Datadog Agent cassandra check or the OpenTelemetry Collector JMX receiver (target system cassandra). system.log lines are parsed for level, thread and logger.`,
  logo: { monogram: 'Ca', color: '#1287B1' },
  keywords: ['cassandra', 'datastax', 'scylla', 'nosql', 'wide-column', 'jmx'],
  links: [{ label: 'Cassandra metrics', url: 'https://cassandra.apache.org/doc/latest/cassandra/managing/operating/metrics.html' }],
  tagMap: { otel: { scope: 'operation' } },
  metrics: [
    rate('cassandra.latency.one_minute_rate', 'request/second', 'Client requests (scope:Read, Write, RangeSlice).', { otel: ctr('cassandra.client.request.count') }, true),
    gauge('cassandra.latency.95th_percentile', 'microsecond', 'p95 client request latency.', {}),
    gauge('cassandra.latency.99th_percentile', 'microsecond', 'p99 client request latency.', {}),
    rate('cassandra.timeouts.one_minute_rate', 'error/second', 'Requests that timed out.', { otel: ctr('cassandra.client.request.error.count', 'status:Timeout') }),
    rate('cassandra.unavailables.one_minute_rate', 'error/second', 'Requests that failed because too few replicas were alive.', { otel: ctr('cassandra.client.request.error.count', 'status:Unavailable') }),
    rate('cassandra.dropped.one_minute_rate', 'message/second', 'Messages dropped by the node.', {}),
    gauge('cassandra.pending_compactions', 'task', 'Compactions waiting to run.', { otel: 'cassandra.compaction.tasks.pending' }),
    gauge('cassandra.currently_blocked_tasks.count', 'task', 'Thread-pool tasks currently blocked.', {}),
    gauge('cassandra.load.count', 'byte', 'Data stored on disk by the node.', { otel: 'cassandra.storage.load.count' }),
    gauge('cassandra.key_cache_hit_rate', 'fraction', 'Key cache hit rate.', {}),
  ],
  sources: [
    ddGuide({
      check: 'cassandra',
      intro: 'Enable remote JMX on Cassandra (port 7199), create conf.d/cassandra.d/conf.yaml and restart the Agent.',
      config: `init_config:
  is_jmx: true
  collect_default_metrics: true

instances:
  - host: localhost
    port: 7199
    cassandra_cluster: <CLUSTER_NAME>`,
      logs: `- type: file
  path: /var/log/cassandra/system.log
  source: cassandra
  service: cassandra
  log_processing_rules:
    - type: multi_line
      name: log_start_with_level
      pattern: '[A-Z]+\\s+\\['`,
    }),
    otelGuide({
      receiver: 'jmx',
      config: `jar_path: /opt/opentelemetry-jmx-metrics.jar
endpoint: localhost:7199
target_system: cassandra
collection_interval: 30s
resource_attributes:
  cassandra_cluster: <CLUSTER_NAME>`,
    }),
    ...fileLogsGuides({ source: 'cassandra', paths: ['/var/log/cassandra/system.log'], service: 'cassandra', multiline: '^[A-Z]+\\s+\\[' }),
  ],
  logs: [
    {
      source: 'cassandra',
      title: 'system.log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{LOGLEVEL:level}\\s+\\[%{DATA:thread}\\] %{TIMESTAMP_ISO8601:timestamp} %{NOTSPACE:logger}:%{INT:line:int} - %{GREEDYDATA:msg}'] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        'INFO  [main] 2024-05-01 12:00:01,123 StorageService.java:2885 - Node /10.0.0.11 state jump to NORMAL',
        'WARN  [ScheduledTasks:1] 2024-05-01 12:00:02,456 NoSpamLogger.java:95 - Some operations were slow, details available at debug level (debug.log)',
        'ERROR [ReadStage-2] 2024-05-01 12:00:03,789 JVMStabilityInspector.java:111 - Exception in thread Thread[ReadStage-2,5,main]',
      ],
      expect: {
        '0': { status: 'info', '@thread': 'main', '@logger': 'StorageService.java' },
        '1': { status: 'warn' },
        '2': { status: 'error', '@thread': 'ReadStage-2' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Cassandra overview',
      description: 'Client throughput, latency and errors, plus compactions and load for every node.',
      vars: ['cassandra_cluster', 'host'],
      varMetric: 'cassandra.latency.one_minute_rate',
      rows: [
        row(
          3,
          qv('Reads', `sum:cassandra.latency.one_minute_rate{scope:Read,cassandra_cluster:$cassandra_cluster,host:$host}`, { unit: 'request/second' }),
          qv('Writes', `sum:cassandra.latency.one_minute_rate{scope:Write,cassandra_cluster:$cassandra_cluster,host:$host}`, { unit: 'request/second' }),
          qv('Timeouts + unavailables', [`sum:cassandra.timeouts.one_minute_rate${F}`, `sum:cassandra.unavailables.one_minute_rate${F}`], { formula: 'a + b', unit: 'error/second', precision: 2, warn: 0.1, crit: 1 }),
          qv('Pending compactions', `sum:cassandra.pending_compactions${F}`, { unit: 'task', warn: 50, crit: 200 }),
        ),
        row(
          5,
          ts('Client requests', `sum:cassandra.latency.one_minute_rate${F} by {scope}`, { unit: 'request/second', display: 'area' }),
          ts('p99 latency', `max:cassandra.latency.99th_percentile${F} by {scope}`, { unit: 'microsecond' }),
        ),
        row(
          5,
          ts('Errors', [`sum:cassandra.timeouts.one_minute_rate${F} by {scope}`, `sum:cassandra.unavailables.one_minute_rate${F} by {scope}`], { unit: 'error/second', display: 'bars' }),
          ts('Dropped messages and blocked tasks', [`sum:cassandra.dropped.one_minute_rate${F}`, `sum:cassandra.currently_blocked_tasks.count${F}`]),
        ),
        row(
          5,
          top('Load by node', `max:cassandra.load.count${F} by {host}`, { unit: 'byte' }),
          top('Pending compactions by node', `max:cassandra.pending_compactions${F} by {host}`, { unit: 'task' }),
          monitorSummary('cassandra', { w: 4 }),
        ),
        row(6, logStream('source:cassandra', { title: 'system.log', columns: ['host', 'status', 'thread', 'logger'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('unavailables', 'Requests fail because replicas are down', 'sum:cassandra.unavailables.one_minute_rate{*} by {cassandra_cluster}', {
      critical: 1,
      warning: 0,
      multiAlert: true,
      severity: 'high',
      description: 'Coordinators cannot find enough live replicas for the requested consistency level.',
      message: msg('{{group.cassandra_cluster}} reports {{value}} unavailable errors per second.', 'Check nodetool status for DOWN nodes and the keyspace replication factor.'),
    }),
    metricMonitor('timeouts', 'Client requests are timing out', 'sum:cassandra.timeouts.one_minute_rate{*} by {cassandra_cluster}', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      description: 'Reads or writes exceed the coordinator timeout.',
      message: msg('{{group.cassandra_cluster}} reports {{value}} timeouts per second.', 'Look for overloaded nodes, large partitions and GC pauses.'),
    }),
    metricMonitor('pending-compactions', 'Compactions are falling behind', 'max:cassandra.pending_compactions{*} by {host}', {
      critical: 200,
      warning: 50,
      window: 1800,
      aggregation: 'min',
      multiAlert: true,
      recommended: false,
      description: 'Pending compactions have stayed high for 30 minutes, so reads touch more SSTables.',
      message: msg('{{group.host}} has {{value}} compactions pending.'),
    }),
    logMonitor('errors', 'Cassandra errors', 'source:cassandra status:error', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'ERROR lines in system.log over 5 minutes.',
      message: msg('{{value}} errors from Cassandra on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['cassandra.'], otel: ['cassandra.'] },
    logSources: ['cassandra'],
    dbSystems: ['cassandra'],
  },
});
