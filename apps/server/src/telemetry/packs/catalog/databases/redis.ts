import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'redis',
  name: 'Redis',
  version: '1.0.0',
  category: 'databases',
  description: 'Clients, throughput, memory, evictions, keyspace hit ratio and replication for Redis and Valkey.',
  overview: `Track every Redis or Valkey server: connected and blocked clients, commands per second, memory against maxmemory, fragmentation, evictions and the keyspace hit ratio that tells you whether the cache is doing its job.

Replication health shows connected replicas and how long a replica's link to its primary has been down. Works with the Datadog Agent redisdb check, the OpenTelemetry Collector redis receiver and the Prometheus redis_exporter.`,
  logo: { monogram: 'Rd', color: '#DC382D' },
  keywords: ['redis', 'valkey', 'cache', 'elasticache', 'memorystore', 'key-value'],
  links: [
    { label: 'Redis INFO reference', url: 'https://redis.io/docs/latest/commands/info/' },
    { label: 'redis_exporter', url: 'https://github.com/oliver006/redis_exporter' },
  ],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('redis.net.clients', 'connection', 'Connected clients.', { otel: 'redis.clients.connected', prometheus: 'redis_connected_clients' }, true),
    gauge('redis.clients.blocked', 'connection', 'Clients blocked on BLPOP, BRPOP and similar.', { otel: 'redis.clients.blocked', prometheus: 'redis_blocked_clients' }),
    rate('redis.net.rejected', 'connection/second', 'Connections rejected because of maxclients.', { otel: ctr('redis.connections.rejected'), prometheus: ctr('redis_rejected_connections_total') }),
    rate('redis.net.commands', 'command/second', 'Commands processed.', { otel: ctr('redis.commands.processed'), prometheus: ctr('redis_commands_processed_total') }, true),
    gauge('redis.mem.used', 'byte', 'Memory allocated by Redis.', { otel: 'redis.memory.used', prometheus: 'redis_memory_used_bytes' }, true),
    gauge('redis.mem.maxmemory', 'byte', 'The maxmemory setting (0 = unlimited).', { otel: 'redis.maxmemory', prometheus: 'redis_memory_max_bytes' }),
    gauge('redis.mem.rss', 'byte', 'Resident memory as seen by the operating system.', { otel: 'redis.memory.rss', prometheus: 'redis_memory_used_rss_bytes' }),
    gauge('redis.mem.fragmentation_ratio', null, 'RSS divided by used memory.', { otel: 'redis.memory.fragmentation_ratio', prometheus: 'redis_mem_fragmentation_ratio' }),
    rate('redis.keys.evicted', 'key/second', 'Keys evicted because of maxmemory.', { otel: ctr('redis.keys.evicted'), prometheus: ctr('redis_evicted_keys_total') }),
    rate('redis.keys.expired', 'key/second', 'Keys removed by expiry.', { otel: ctr('redis.keys.expired'), prometheus: ctr('redis_expired_keys_total') }),
    rate('redis.stats.keyspace_hits', 'hit/second', 'Successful key lookups.', { otel: ctr('redis.keyspace.hits'), prometheus: ctr('redis_keyspace_hits_total') }),
    rate('redis.stats.keyspace_misses', 'miss/second', 'Failed key lookups.', { otel: ctr('redis.keyspace.misses'), prometheus: ctr('redis_keyspace_misses_total') }),
    gauge('redis.keys', 'key', 'Keys per database.', { otel: 'redis.db.keys', prometheus: 'redis_db_keys' }),
    gauge('redis.net.slaves', 'instance', 'Connected replicas.', { otel: 'redis.slaves.connected', prometheus: 'redis_connected_slaves' }),
    gauge('redis.replication.master_link_down_since_seconds', 'second', 'Seconds since the link to the primary went down (replicas).', {}),
    gauge('redis.rdb.changes_since_last', 'change', 'Writes since the last RDB save.', { otel: 'redis.rdb.changes_since_last_save', prometheus: 'redis_rdb_changes_since_last_save' }),
  ],
  sources: [
    ddGuide({
      check: 'redisdb',
      config: `init_config:

instances:
  - host: localhost
    port: 6379
    password: <PASSWORD>`,
      logs: `- type: file
  path: /var/log/redis/redis-server.log
  source: redis
  service: redis`,
    }),
    otelGuide({
      receiver: 'redis',
      config: `endpoint: localhost:6379
password: \${env:REDIS_PASSWORD}
collection_interval: 15s
metrics:
  redis.maxmemory: { enabled: true }`,
    }),
    promGuide({
      exporter: 'redis_exporter',
      port: 9121,
      job: 'redis',
      run: `docker run -d --name redis-exporter -p 9121:9121 \\
  -e REDIS_ADDR=redis://redis:6379 -e REDIS_PASSWORD=<PASSWORD> \\
  oliver006/redis_exporter`,
    }),
    ...fileLogsGuides({ source: 'redis', paths: ['/var/log/redis/*.log'], service: 'redis' }),
  ],
  logs: [
    {
      source: 'redis',
      title: 'Server logs',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{INT:pid:int}:%{WORD:role} %{MONTHDAY} %{MONTH} %{YEAR} %{TIME} %{NOTSPACE:level_char} %{GREEDYDATA:msg}'] },
        { type: 'lookup', name: 'Role', source: 'role', target: 'redis.role', table: { M: 'primary', S: 'replica', C: 'child', X: 'sentinel' } },
        { type: 'lookup', name: 'Severity', source: 'level_char', target: 'level', table: { '.': 'debug', '-': 'debug', '*': 'info', '#': 'warning' } },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '1:M 01 May 2024 12:00:01.123 * Ready to accept connections tcp',
        '1:M 01 May 2024 12:00:02.456 # WARNING Memory overcommit must be enabled! Without it, a background save or replication may fail under low memory condition.',
        '7:S 01 May 2024 12:00:03.789 * MASTER <-> REPLICA sync: Finished with success',
      ],
      expect: {
        '0': { status: 'info', '@redis.role': 'primary', '@pid': 1 },
        '1': { status: 'warn' },
        '2': { '@redis.role': 'replica' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Redis overview',
      description: 'Clients, throughput, memory, evictions and cache efficiency for every Redis server.',
      vars: ['host'],
      varMetric: 'redis.net.clients',
      rows: [
        row(
          3,
          qv('Connected clients', `sum:redis.net.clients${H}`, { unit: 'connection' }),
          qv('Commands', `sum:redis.net.commands${H}`, { unit: 'command/second' }),
          qv('Hit ratio', [`sum:redis.stats.keyspace_hits${H}`, `sum:redis.stats.keyspace_misses${H}`], { formula: 'a / (a + b) * 100', unit: 'percent', warn: 90, crit: 80, below: true }),
          qv('Memory used', `sum:redis.mem.used${H}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('Commands per second', `sum:redis.net.commands${H} by {host}`, { unit: 'command/second' }),
          ts('Clients', [`sum:redis.net.clients${H}`, `sum:redis.clients.blocked${H}`], { unit: 'connection' }),
        ),
        row(
          5,
          ts('Memory vs maxmemory', [`max:redis.mem.used${H} by {host}`, `max:redis.mem.maxmemory${H} by {host}`], { unit: 'byte' }),
          ts('Keyspace hits and misses', [`sum:redis.stats.keyspace_hits${H}`, `sum:redis.stats.keyspace_misses${H}`], { display: 'area' }),
        ),
        row(
          5,
          ts('Evicted and expired keys', [`sum:redis.keys.evicted${H}`, `sum:redis.keys.expired${H}`], { display: 'bars', unit: 'key/second' }),
          ts('Fragmentation ratio', `avg:redis.mem.fragmentation_ratio${H} by {host}`, { markers: [{ value: 1.5, label: 'fragmented', color: 'amber' }] }),
        ),
        row(
          5,
          top('Keys by database', `sum:redis.keys${H} by {db}`, { unit: 'key' }),
          top('Connected replicas', `max:redis.net.slaves${H} by {host}`, { unit: 'instance' }),
          monitorSummary('redis', { w: 4 }),
        ),
        row(6, logStream('source:redis', { title: 'Server logs', columns: ['host', 'status'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('memory-saturation', 'Memory is close to maxmemory', ['max:redis.mem.used{*} by {host}', 'max:redis.mem.maxmemory{*} by {host}'], 'a / b * 100', {
      critical: 90,
      warning: 80,
      multiAlert: true,
      severity: 'high',
      description: 'Used memory as a percentage of maxmemory. At 100% Redis evicts keys or rejects writes, depending on the policy.',
      message: msg('Redis on {{group.host}} is using {{value}}% of maxmemory.', 'Check the biggest keys (redis-cli --bigkeys), TTLs and the eviction policy, or raise maxmemory.'),
    }),
    metricMonitor('evictions', 'Keys are being evicted', 'sum:redis.keys.evicted{*} by {host}', {
      critical: 100,
      warning: 10,
      window: 600,
      multiAlert: true,
      description: 'Keys evicted per second, averaged over 10 minutes.',
      message: msg('Redis on {{group.host}} is evicting {{value}} keys per second.', 'The dataset no longer fits: raise maxmemory or shorten TTLs.'),
    }),
    metricMonitor('rejected-connections', 'Connections are being rejected', 'sum:redis.net.rejected{*} by {host}', {
      critical: 0,
      multiAlert: true,
      severity: 'high',
      description: 'Any connection refused because maxclients was reached.',
      message: msg('Redis on {{group.host}} is rejecting connections.', 'Look for connection leaks in clients or raise maxclients.'),
    }),
    formulaMonitor('hit-ratio', 'Cache hit ratio is low', ['sum:redis.stats.keyspace_hits{*} by {host}', 'sum:redis.stats.keyspace_misses{*} by {host}'], 'a / (a + b) * 100', {
      critical: 50,
      warning: 80,
      comparator: '<',
      window: 900,
      multiAlert: true,
      recommended: false,
      description: 'Less than half of key lookups find a key.',
      message: msg('The keyspace hit ratio on {{group.host}} is {{value}}%.'),
    }),
    metricMonitor('replica-link-down', 'Replica lost its primary', 'max:redis.replication.master_link_down_since_seconds{*} by {host}', {
      critical: 60,
      multiAlert: true,
      severity: 'high',
      description: 'A replica has been disconnected from its primary for over a minute.',
      message: msg('The replica {{group.host}} has been cut off from its primary for {{value}}s.', "Check the network path and the primary's replication buffer."),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['redis.'], otel: ['redis.'], prometheus: ['redis_'] },
    logSources: ['redis', 'valkey'],
    dbSystems: ['redis', 'valkey'],
  },
});
