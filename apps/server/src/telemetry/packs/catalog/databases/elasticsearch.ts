import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, shared, top, ts } from '../../build';

const F = '{elastic_cluster:$elastic_cluster,node_name:$node_name}';

export default definePack({
  id: 'elasticsearch',
  name: 'Elasticsearch & OpenSearch',
  version: '1.0.0',
  category: 'databases',
  description: 'Search and indexing throughput, query latency, thread pool queues and rejections, JVM heap, GC and shard health for Elasticsearch and OpenSearch.',
  overview: `Keep search fast and the cluster green: queries and indexing operations per second, average query latency, search thread pool queues and rejections, JVM heap pressure, old-generation GC time, documents and unassigned shards.

Works with the Datadog Agent elastic check, the OpenTelemetry Collector elasticsearch receiver and the Prometheus elasticsearch_exporter, for Elasticsearch 7+, Elastic Cloud and OpenSearch.`,
  logo: { monogram: 'Es', color: '#00BFB3', fg: '#0B1F33' },
  keywords: ['elasticsearch', 'opensearch', 'elastic', 'search', 'lucene', 'elk'],
  links: [
    { label: 'Node stats API', url: 'https://www.elastic.co/guide/en/elasticsearch/reference/current/cluster-nodes-stats.html' },
    { label: 'elasticsearch_exporter', url: 'https://github.com/prometheus-community/elasticsearch_exporter' },
  ],
  tagMap: {
    otel: { elastic_cluster: 'elasticsearch.cluster.name', node_name: 'elasticsearch.node.name' },
    prometheus: { elastic_cluster: 'cluster', node_name: 'name' },
  },
  metrics: [
    rate('elasticsearch.search.query.total', 'query/second', 'Search queries executed.', { otel: ctr('elasticsearch.node.operations.completed', 'operation:query'), prometheus: ctr('elasticsearch_indices_search_query_total') }, true),
    rate('elasticsearch.search.query.time', 'second/second', 'Time spent in search queries.', { otel: ctr('elasticsearch.node.operations.time', 'operation:query', 0.001), prometheus: ctr('elasticsearch_indices_search_query_time_seconds') }),
    rate('elasticsearch.indexing.index.total', 'document/second', 'Documents indexed.', { otel: ctr('elasticsearch.node.operations.completed', 'operation:index'), prometheus: ctr('elasticsearch_indices_indexing_index_total') }),
    gauge('elasticsearch.thread_pool.search.queue', 'task', 'Tasks queued in the search thread pool.', { otel: gg('elasticsearch.node.thread_pool.tasks.queued', 'thread_pool_name:search'), prometheus: gg('elasticsearch_thread_pool_queue_count', 'type:search') }),
    gauge('elasticsearch.thread_pool.search.active', 'thread', 'Busy search threads.', { otel: gg('elasticsearch.node.thread_pool.threads', 'thread_pool_name:search,state:active'), prometheus: gg('elasticsearch_thread_pool_active_count', 'type:search') }),
    rate('elasticsearch.thread_pool.search.rejected', 'task/second', 'Search tasks rejected because the queue was full.', { otel: ctr('elasticsearch.node.thread_pool.tasks.finished', 'thread_pool_name:search,state:rejected'), prometheus: ctr('elasticsearch_thread_pool_rejected_count', 'type:search') }),
    gauge('elasticsearch.jvm.mem.heap_in_use', 'percent', 'JVM heap in use.', {}),
    shared(gauge('elasticsearch.jvm.mem.heap_used', 'byte', 'JVM heap used.', { otel: 'jvm.memory.heap.used', prometheus: gg('elasticsearch_jvm_memory_used_bytes', 'area:heap') })),
    shared(gauge('elasticsearch.jvm.mem.heap_max', 'byte', 'JVM heap maximum.', { otel: 'jvm.memory.heap.max', prometheus: gg('elasticsearch_jvm_memory_max_bytes', 'area:heap') })),
    rate('elasticsearch.jvm.gc.collectors.old.collection_time', 'second/second', 'Time spent in old-generation GC.', { prometheus: ctr('elasticsearch_jvm_gc_collection_seconds_sum', 'gc:old') }),
    gauge('elasticsearch.docs.count', 'document', 'Documents stored.', { otel: gg('elasticsearch.node.documents', 'state:active'), prometheus: 'elasticsearch_indices_docs' }),
    gauge('elasticsearch.unassigned_shards', 'shard', 'Shards not allocated to any node.', { otel: gg('elasticsearch.cluster.shards', 'state:unassigned'), prometheus: 'elasticsearch_cluster_health_unassigned_shards' }),
    gauge('elasticsearch.number_of_nodes', 'node', 'Nodes in the cluster.', { otel: 'elasticsearch.cluster.nodes', prometheus: 'elasticsearch_cluster_health_number_of_nodes' }),
  ],
  sources: [
    ddGuide({
      check: 'elastic',
      config: `init_config:

instances:
  - url: http://localhost:9200
    username: datadog
    password: <PASSWORD>
    cluster_stats: true
    pshard_stats: true`,
      logs: `- type: file
  path: /var/log/elasticsearch/*.log
  source: elasticsearch
  service: elasticsearch`,
    }),
    otelGuide({
      receiver: 'elasticsearch',
      config: `endpoint: http://localhost:9200
username: otel
password: \${env:ELASTICSEARCH_PASSWORD}
collection_interval: 30s
nodes: ["_local"]`,
    }),
    promGuide({
      exporter: 'elasticsearch_exporter',
      port: 9114,
      job: 'elasticsearch',
      run: `docker run -d --name es-exporter -p 9114:9114 \\
  quay.io/prometheuscommunity/elasticsearch-exporter --es.uri=http://exporter:<PASSWORD>@es:9200 --es.all`,
    }),
    ...fileLogsGuides({ source: 'elasticsearch', paths: ['/var/log/elasticsearch/*.log'], service: 'elasticsearch', multiline: '^\\[\\d{4}-' }),
  ],
  logs: [
    {
      source: 'elasticsearch',
      title: 'Server logs',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['\\[%{TIMESTAMP_ISO8601:timestamp}\\]\\[%{LOGLEVEL:level}\\s*\\]\\[%{NOTSPACE:logger}\\s*\\] \\[%{NOTSPACE:node_name}\\] %{GREEDYDATA:msg}'] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '[2024-05-01T12:00:01,123][INFO ][o.e.c.r.a.AllocationService] [es-search-1] current.health="GREEN" message="Cluster health status changed from [YELLOW] to [GREEN]"',
        '[2024-05-01T12:00:02,456][WARN ][o.e.m.j.JvmGcMonitorService] [es-search-1] [gc][99001] overhead, spent [1.2s] collecting in the last [1.5s]',
        '[2024-05-01T12:00:03,789][ERROR][o.e.b.ElasticsearchUncaughtExceptionHandler] [es-search-2] fatal error in thread [main], exiting',
      ],
      expect: {
        '0': { status: 'info', '@node_name': 'es-search-1', '@logger': 'o.e.c.r.a.AllocationService' },
        '1': { status: 'warn' },
        '2': { status: 'error', '@node_name': 'es-search-2' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Elasticsearch overview',
      description: 'Search and indexing load, latency, thread pools, JVM health and shards per cluster and node.',
      vars: ['elastic_cluster', 'node_name'],
      varMetric: 'elasticsearch.search.query.total',
      rows: [
        row(
          3,
          qv('Queries', `sum:elasticsearch.search.query.total${F}`, { unit: 'query/second' }),
          qv('Avg query latency', [`sum:elasticsearch.search.query.time${F}`, `sum:elasticsearch.search.query.total${F}`], { formula: 'a / b * 1000', unit: 'millisecond', warn: 200, crit: 1000 }),
          qv('Search rejections', `sum:elasticsearch.thread_pool.search.rejected${F}`, { unit: 'task/second', precision: 2, warn: 0.01, crit: 1 }),
          qv('Unassigned shards', `max:elasticsearch.unassigned_shards${F}`, { unit: 'shard', reducer: 'last', warn: 1, crit: 5 }),
        ),
        row(
          5,
          ts('Queries and indexing', [`sum:elasticsearch.search.query.total${F}`, `sum:elasticsearch.indexing.index.total${F}`]),
          ts('Average query latency by node', [`sum:elasticsearch.search.query.time${F} by {node_name}`, `sum:elasticsearch.search.query.total${F} by {node_name}`], { formulas: 'a / b * 1000', unit: 'millisecond' }),
        ),
        row(
          5,
          ts('Search thread pool', [`sum:elasticsearch.thread_pool.search.active${F}`, `sum:elasticsearch.thread_pool.search.queue${F}`], { display: 'area' }),
          ts('Search rejections', `sum:elasticsearch.thread_pool.search.rejected${F} by {node_name}`, { unit: 'task/second', display: 'bars' }),
        ),
        row(
          5,
          ts('JVM heap used vs max', [`max:elasticsearch.jvm.mem.heap_used${F} by {node_name}`, `max:elasticsearch.jvm.mem.heap_max${F} by {node_name}`], { unit: 'byte' }),
          ts('Old-generation GC time', `sum:elasticsearch.jvm.gc.collectors.old.collection_time${F} by {node_name}`, { unit: 'second/second' }),
        ),
        row(
          5,
          top('Documents by node', `max:elasticsearch.docs.count${F} by {node_name}`, { unit: 'document' }),
          top('Heap in use by node', `max:elasticsearch.jvm.mem.heap_in_use${F} by {node_name}`, { unit: 'percent' }),
          monitorSummary('elasticsearch', { w: 4 }),
        ),
        row(6, logStream('source:elasticsearch', { title: 'Server logs', columns: ['host', 'status', 'logger'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('heap-pressure', 'JVM heap pressure is high', ['max:elasticsearch.jvm.mem.heap_used{*} by {node_name}', 'max:elasticsearch.jvm.mem.heap_max{*} by {node_name}'], 'a / b * 100', {
      critical: 90,
      warning: 80,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Heap stays above 90% even after collections: the node is close to circuit breakers and long GC pauses.',
      message: msg('Heap on {{group.node_name}} has stayed above {{value}}%.', 'Reduce fielddata and aggregation sizes, shrink shard counts or add data nodes.'),
    }),
    metricMonitor('search-rejections', 'Search requests are rejected', 'sum:elasticsearch.thread_pool.search.rejected{*} by {node_name}', {
      critical: 1,
      warning: 0,
      multiAlert: true,
      severity: 'high',
      description: 'The search thread pool queue is full and new searches fail with 429.',
      message: msg('{{group.node_name}} is rejecting {{value}} searches per second.', 'Spread load across replicas or reduce expensive queries.'),
    }),
    metricMonitor('unassigned-shards', 'Shards are unassigned', 'max:elasticsearch.unassigned_shards{*} by {elastic_cluster}', {
      critical: 0,
      window: 900,
      aggregation: 'min',
      multiAlert: true,
      description: 'Shards have stayed unassigned for 15 minutes (cluster yellow or red).',
      message: msg('{{value}} shards are unassigned in {{group.elastic_cluster}}.', 'Run GET _cluster/allocation/explain to see why.'),
    }),
    formulaMonitor('query-latency', 'Search latency is high', ['sum:elasticsearch.search.query.time{*} by {elastic_cluster}', 'sum:elasticsearch.search.query.total{*} by {elastic_cluster}'], 'a / b * 1000', {
      critical: 1000,
      warning: 300,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'Average query time in milliseconds over 10 minutes.',
      message: msg('Average search latency in {{group.elastic_cluster}} is {{value}} ms.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['elasticsearch.'], otel: ['elasticsearch.'], prometheus: ['elasticsearch_'] },
    logSources: ['elasticsearch', 'opensearch'],
    dbSystems: ['elasticsearch', 'opensearch'],
  },
});
