import { board, ctr, ddGuide, definePack, formulaMonitor, gauge, gg, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'memcached',
  name: 'Memcached',
  version: '1.0.0',
  category: 'databases',
  description: 'Hit ratio, gets and sets, evictions, memory against the limit and connections for Memcached.',
  overview: `See whether your Memcached tier is earning its keep: get hit ratio, gets and sets per second, evictions, bytes stored against limit_maxbytes, items and connections.

Works with the Datadog Agent mcache check, the OpenTelemetry Collector memcached receiver and the Prometheus memcached_exporter.`,
  logo: { monogram: 'Mc', color: '#2F8F7F' },
  keywords: ['memcached', 'memcache', 'cache', 'elasticache'],
  links: [{ label: 'Memcached protocol: stats', url: 'https://github.com/memcached/memcached/wiki/Commands#statistics' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('memcache.curr_connections', 'connection', 'Open connections.', { otel: 'memcached.connections.current', prometheus: 'memcached_current_connections' }, true),
    rate('memcache.cmd_get_rate', 'command/second', 'GET commands.', { otel: ctr('memcached.commands', 'command:get'), prometheus: ctr('memcached_commands_total', 'command:get') }, true),
    rate('memcache.cmd_set_rate', 'command/second', 'SET commands.', { otel: ctr('memcached.commands', 'command:set'), prometheus: ctr('memcached_commands_total', 'command:set') }),
    rate('memcache.get_hits_rate', 'hit/second', 'GETs that found the key.', { otel: ctr('memcached.operations', 'operation:get,type:hit'), prometheus: ctr('memcached_commands_total', 'command:get,status:hit') }),
    rate('memcache.get_misses_rate', 'miss/second', 'GETs that missed.', { otel: ctr('memcached.operations', 'operation:get,type:miss'), prometheus: ctr('memcached_commands_total', 'command:get,status:miss') }),
    rate('memcache.evictions_rate', 'item/second', 'Items evicted to make room.', { otel: ctr('memcached.evictions'), prometheus: ctr('memcached_items_evicted_total') }),
    gauge('memcache.bytes', 'byte', 'Bytes stored.', { otel: 'memcached.bytes', prometheus: 'memcached_current_bytes' }),
    gauge('memcache.limit_maxbytes', 'byte', 'Memory limit (-m).', { prometheus: 'memcached_limit_bytes' }),
    gauge('memcache.curr_items', 'item', 'Items stored.', { otel: 'memcached.current_items', prometheus: 'memcached_current_items' }),
    rate('memcache.bytes_read_rate', 'byte/second', 'Bytes read from the network.', { otel: ctr('memcached.network', 'direction:received'), prometheus: ctr('memcached_read_bytes_total') }),
    rate('memcache.bytes_written_rate', 'byte/second', 'Bytes written to the network.', { otel: ctr('memcached.network', 'direction:sent'), prometheus: ctr('memcached_written_bytes_total') }),
  ],
  sources: [
    ddGuide({
      check: 'mcache',
      config: `init_config:

instances:
  - url: localhost
    port: 11211`,
    }),
    otelGuide({ receiver: 'memcached', config: `endpoint: localhost:11211
collection_interval: 15s` }),
    promGuide({
      exporter: 'memcached_exporter',
      port: 9150,
      job: 'memcached',
      run: 'docker run -d --name memcached-exporter -p 9150:9150 quay.io/prometheus/memcached-exporter --memcached.address=memcached:11211',
    }),
  ],
  dashboards: [
    board({
      title: 'Memcached overview',
      description: 'Hit ratio, command throughput, evictions and memory for every Memcached server.',
      vars: ['host'],
      varMetric: 'memcache.curr_connections',
      rows: [
        row(
          3,
          qv('Hit ratio', [`sum:memcache.get_hits_rate${H}`, `sum:memcache.get_misses_rate${H}`], { formula: 'a / (a + b) * 100', unit: 'percent', warn: 90, crit: 80, below: true }),
          qv('Gets', `sum:memcache.cmd_get_rate${H}`, { unit: 'command/second' }),
          qv('Evictions', `sum:memcache.evictions_rate${H}`, { unit: 'item/second', warn: 1, crit: 50 }),
          qv('Connections', `sum:memcache.curr_connections${H}`, { unit: 'connection' }),
        ),
        row(
          5,
          ts('Gets and sets', [`sum:memcache.cmd_get_rate${H}`, `sum:memcache.cmd_set_rate${H}`], { unit: 'command/second' }),
          ts('Hits and misses', [`sum:memcache.get_hits_rate${H}`, `sum:memcache.get_misses_rate${H}`], { display: 'area' }),
        ),
        row(
          5,
          ts('Memory used vs limit', [`max:memcache.bytes${H} by {host}`, `max:memcache.limit_maxbytes${H} by {host}`], { unit: 'byte' }),
          ts('Evictions', `sum:memcache.evictions_rate${H} by {host}`, { unit: 'item/second', display: 'bars' }),
        ),
        row(
          5,
          ts('Network', [`sum:memcache.bytes_read_rate${H}`, `sum:memcache.bytes_written_rate${H}`], { unit: 'byte/second' }),
          top('Items by host', `max:memcache.curr_items${H} by {host}`, { unit: 'item', w: 3 }),
          monitorSummary('memcached', { w: 3 }),
        ),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('hit-ratio', 'Cache hit ratio is low', ['sum:memcache.get_hits_rate{*} by {host}', 'sum:memcache.get_misses_rate{*} by {host}'], 'a / (a + b) * 100', {
      critical: 50,
      warning: 80,
      comparator: '<',
      window: 900,
      multiAlert: true,
      description: 'Less than half of GETs find their key.',
      message: msg('The Memcached hit ratio on {{group.host}} is {{value}}%.', 'A cold cache after a restart, a key naming change or too little memory are the usual causes.'),
    }),
    metricMonitor('evictions', 'Items are being evicted', 'sum:memcache.evictions_rate{*} by {host}', {
      critical: 100,
      warning: 10,
      window: 600,
      multiAlert: true,
      description: 'Evictions per second averaged over 10 minutes: the cache is too small for its working set.',
      message: msg('Memcached on {{group.host}} is evicting {{value}} items per second.', 'Give it more memory (-m) or add nodes.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['memcache.'], otel: ['memcached.'], prometheus: ['memcached_'] },
    dbSystems: ['memcached'],
  },
});
