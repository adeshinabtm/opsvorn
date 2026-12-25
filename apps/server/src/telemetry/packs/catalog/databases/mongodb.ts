import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'mongodb',
  name: 'MongoDB',
  version: '1.0.0',
  category: 'databases',
  description: 'Operations, connections, queued readers and writers, WiredTiger cache, replication lag and asserts for MongoDB.',
  overview: `Watch MongoDB replica sets and sharded clusters: operations per second by type, connections against the limit, readers and writers queued on the global lock, WiredTiger cache usage, resident memory, network traffic, asserts and replica set lag.

Works with the Datadog Agent mongo check, the OpenTelemetry Collector mongodb receiver and the Percona mongodb_exporter. MongoDB 4.4+ structured JSON logs are parsed so slow operations and errors carry their component, context and duration.`,
  logo: { monogram: 'Mg', color: '#13AA52' },
  keywords: ['mongodb', 'mongo', 'nosql', 'document', 'atlas', 'wiredtiger'],
  links: [
    { label: 'serverStatus reference', url: 'https://www.mongodb.com/docs/manual/reference/command/serverStatus/' },
    { label: 'mongodb_exporter', url: 'https://github.com/percona/mongodb_exporter' },
  ],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('mongodb.connections.current', 'connection', 'Open client connections.', { otel: gg('mongodb.connection.count', 'type:current'), prometheus: gg('mongodb_ss_connections', 'conn_type:current') }, true),
    gauge('mongodb.connections.available', 'connection', 'Connections still available.', { otel: gg('mongodb.connection.count', 'type:available'), prometheus: gg('mongodb_ss_connections', 'conn_type:available') }),
    rate('mongodb.opcounters.queryps', 'operation/second', 'Queries.', { otel: ctr('mongodb.operation.count', 'operation:query'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:query') }, true),
    rate('mongodb.opcounters.insertps', 'operation/second', 'Inserts.', { otel: ctr('mongodb.operation.count', 'operation:insert'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:insert') }),
    rate('mongodb.opcounters.updateps', 'operation/second', 'Updates.', { otel: ctr('mongodb.operation.count', 'operation:update'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:update') }),
    rate('mongodb.opcounters.deleteps', 'operation/second', 'Deletes.', { otel: ctr('mongodb.operation.count', 'operation:delete'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:delete') }),
    rate('mongodb.opcounters.getmoreps', 'operation/second', 'getMore operations (cursor batches).', { otel: ctr('mongodb.operation.count', 'operation:getmore'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:getmore') }),
    rate('mongodb.opcounters.commandps', 'operation/second', 'Other commands.', { otel: ctr('mongodb.operation.count', 'operation:command'), prometheus: ctr('mongodb_ss_opcounters', 'legacy_op_type:command') }),
    gauge('mongodb.globallock.currentqueue.readers', 'operation', 'Operations queued waiting for a read lock.', { prometheus: gg('mongodb_ss_globalLock_currentQueue', 'count_type:readers') }),
    gauge('mongodb.globallock.currentqueue.writers', 'operation', 'Operations queued waiting for a write lock.', { prometheus: gg('mongodb_ss_globalLock_currentQueue', 'count_type:writers') }),
    gauge('mongodb.mem.resident', 'mebibyte', 'Resident memory of mongod.', { otel: gg('mongodb.memory.usage', 'type:resident', 1 / 1048576), prometheus: 'mongodb_ss_mem_resident' }),
    gauge('mongodb.wiredtiger.cache.bytes_currently_in_cache', 'byte', 'Bytes in the WiredTiger cache.', { prometheus: 'mongodb_ss_wt_cache_bytes_currently_in_the_cache' }),
    gauge('mongodb.wiredtiger.cache.maximum_bytes_configured', 'byte', 'WiredTiger cache size.', { prometheus: 'mongodb_ss_wt_cache_maximum_bytes_configured' }),
    rate('mongodb.network.bytesinps', 'byte/second', 'Network bytes received.', { otel: ctr('mongodb.network.io.receive'), prometheus: ctr('mongodb_ss_network_bytesIn') }),
    rate('mongodb.network.bytesoutps', 'byte/second', 'Network bytes sent.', { otel: ctr('mongodb.network.io.transmit'), prometheus: ctr('mongodb_ss_network_bytesOut') }),
    rate('mongodb.asserts.regularps', 'assert/second', 'Regular asserts raised.', { prometheus: ctr('mongodb_ss_asserts', 'assert_type:regular') }),
    gauge('mongodb.replset.replicationlag', 'second', 'Replica set member lag behind the primary.', { prometheus: 'mongodb_mongod_replset_member_replication_lag' }),
  ],
  sources: [
    ddGuide({
      check: 'mongo',
      config: `init_config:

instances:
  - hosts:
      - localhost:27017
    username: datadog
    password: <PASSWORD>
    database: admin
    options:
      authSource: admin`,
      logs: `- type: file
  path: /var/log/mongodb/mongod.log
  source: mongodb
  service: mongodb`,
    }),
    otelGuide({
      receiver: 'mongodb',
      config: `hosts:
  - endpoint: localhost:27017
username: otel
password: \${env:MONGODB_PASSWORD}
collection_interval: 30s
tls:
  insecure: true`,
    }),
    promGuide({
      exporter: 'mongodb_exporter',
      port: 9216,
      job: 'mongodb',
      run: `docker run -d --name mongodb-exporter -p 9216:9216 \\
  percona/mongodb_exporter:0.40 --mongodb.uri=mongodb://exporter:<PASSWORD>@mongo:27017/admin --collect-all`,
    }),
    ...fileLogsGuides({ source: 'mongodb', paths: ['/var/log/mongodb/mongod.log'], service: 'mongodb' }),
  ],
  logs: [
    {
      source: 'mongodb',
      title: 'mongod structured logs',
      processors: [
        { type: 'json', name: 'Parse JSON (when not parsed at intake)', source: 'message', override: false },
        { type: 'lookup', name: 'Severity', source: 's', target: 'severity', table: { F: 'critical', E: 'error', W: 'warning', I: 'info', D1: 'debug', D2: 'debug', D3: 'debug', D4: 'debug', D5: 'debug' }, defaultValue: 'info' },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
        { type: 'remap', name: 'Component', sources: ['c'], target: 'mongodb.component' },
        { type: 'remap', name: 'Duration', sources: ['attr.durationMillis'], target: 'duration_ms' },
      ],
      samples: [
        '{"t":{"$date":"2024-05-01T12:00:01.123+00:00"},"s":"I","c":"NETWORK","id":22943,"ctx":"listener","msg":"Connection accepted","attr":{"remote":"10.0.0.7:51234","connectionCount":42}}',
        '{"t":{"$date":"2024-05-01T12:00:02.456+00:00"},"s":"I","c":"COMMAND","id":51803,"ctx":"conn42","msg":"Slow query","attr":{"type":"command","ns":"shop.orders","durationMillis":1834,"planSummary":"COLLSCAN"}}',
        '{"t":{"$date":"2024-05-01T12:00:03.789+00:00"},"s":"W","c":"REPL","id":21402,"ctx":"ReplCoord-1","msg":"Replica set member is now in RECOVERING state"}',
        '{"t":{"$date":"2024-05-01T12:00:04.000+00:00"},"s":"E","c":"STORAGE","id":22435,"ctx":"conn7","msg":"WiredTiger error","attr":{"error":28}}',
      ],
      expect: {
        '0': { status: 'info', '@mongodb.component': 'NETWORK', message: 'Connection accepted' },
        '1': { '@duration_ms': 1834, '@mongodb.component': 'COMMAND' },
        '2': { status: 'warn' },
        '3': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'MongoDB overview',
      description: 'Operations, connections, lock queues, cache and replication for every mongod.',
      vars: ['host'],
      varMetric: 'mongodb.connections.current',
      rows: [
        row(
          3,
          qv('Connections', `sum:mongodb.connections.current${H}`, { unit: 'connection' }),
          qv('Queries', `sum:mongodb.opcounters.queryps${H}`, { unit: 'operation/second' }),
          qv('Queued operations', [`sum:mongodb.globallock.currentqueue.readers${H}`, `sum:mongodb.globallock.currentqueue.writers${H}`], { formula: 'a + b', unit: 'operation', warn: 10, crit: 50 }),
          qv('Replication lag', `max:mongodb.replset.replicationlag${H}`, { unit: 'second', reducer: 'max', warn: 10, crit: 60 }),
        ),
        row(
          5,
          ts('Operations by type', [`sum:mongodb.opcounters.queryps${H}`, `sum:mongodb.opcounters.insertps${H}`, `sum:mongodb.opcounters.updateps${H}`, `sum:mongodb.opcounters.deleteps${H}`, `sum:mongodb.opcounters.getmoreps${H}`, `sum:mongodb.opcounters.commandps${H}`], { unit: 'operation/second', display: 'area' }),
          ts('Connections', [`sum:mongodb.connections.current${H} by {host}`, `sum:mongodb.connections.available${H} by {host}`], { unit: 'connection' }),
        ),
        row(
          5,
          ts('Global lock queue', [`sum:mongodb.globallock.currentqueue.readers${H}`, `sum:mongodb.globallock.currentqueue.writers${H}`], { unit: 'operation', display: 'bars' }),
          ts('WiredTiger cache', [`max:mongodb.wiredtiger.cache.bytes_currently_in_cache${H} by {host}`, `max:mongodb.wiredtiger.cache.maximum_bytes_configured${H} by {host}`], { unit: 'byte' }),
        ),
        row(
          5,
          ts('Network', [`sum:mongodb.network.bytesinps${H}`, `sum:mongodb.network.bytesoutps${H}`], { unit: 'byte/second' }),
          ts('Replication lag', `max:mongodb.replset.replicationlag${H} by {host}`, { unit: 'second', markers: [{ value: 60, label: 'alert', color: 'red' }] }),
        ),
        row(
          5,
          top('Resident memory by host', `max:mongodb.mem.resident${H} by {host}`, { unit: 'mebibyte' }),
          top('Asserts by host', `sum:mongodb.asserts.regularps${H} by {host}`, { unit: 'assert/second' }),
          monitorSummary('mongodb', { w: 4 }),
        ),
        row(6, logStream('source:mongodb', { title: 'mongod logs', columns: ['host', 'status', 'mongodb.component'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('connection-saturation', 'Connections are running out', ['max:mongodb.connections.current{*} by {host}', 'max:mongodb.connections.available{*} by {host}'], 'a / (a + b) * 100', {
      critical: 90,
      warning: 75,
      multiAlert: true,
      severity: 'high',
      description: 'Current connections as a percentage of all connections the server accepts.',
      message: msg('mongod on {{group.host}} is using {{value}}% of its connections.', 'Check driver pool sizes (maxPoolSize) across application instances.'),
    }),
    metricMonitor('replication-lag', 'Replica set member is lagging', 'max:mongodb.replset.replicationlag{*} by {host}', {
      critical: 60,
      warning: 10,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'A secondary has been more than a minute behind the primary for the whole window.',
      message: msg('{{group.host}} is {{value}}s behind the primary.', 'Look for heavy writes on the primary, slow disks on the secondary or a long-running index build.'),
    }),
    formulaMonitor('lock-queue', 'Operations are queuing on locks', ['max:mongodb.globallock.currentqueue.readers{*} by {host}', 'max:mongodb.globallock.currentqueue.writers{*} by {host}'], 'a + b', {
      critical: 50,
      warning: 10,
      multiAlert: true,
      recommended: false,
      description: 'Readers and writers waiting for a lock.',
      message: msg('{{value}} operations are queued on {{group.host}}.', 'Find long-running operations with db.currentOp().'),
    }),
    logMonitor('errors', 'MongoDB errors', 'source:mongodb status:(error OR critical)', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'Error and fatal lines in the mongod log over 5 minutes.',
      message: msg('{{value}} errors from mongod on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['mongodb.'], otel: ['mongodb.'], prometheus: ['mongodb_ss_', 'mongodb_mongod_'] },
    logSources: ['mongodb', 'mongo'],
    dbSystems: ['mongodb'],
  },
});
