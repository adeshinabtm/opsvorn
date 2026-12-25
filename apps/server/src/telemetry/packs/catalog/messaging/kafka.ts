import { board, ctr, ddGuide, definePack, fileLogsGuides, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, table, top, ts } from '../../build';

const C = '{kafka_cluster:$kafka_cluster}';
const T = '{kafka_cluster:$kafka_cluster,topic:$topic}';

export default definePack({
  id: 'kafka',
  name: 'Apache Kafka',
  version: '1.0.0',
  category: 'messaging',
  description: 'Consumer lag, message and byte throughput, produce latency, under-replicated and offline partitions and controller health for Kafka, Confluent and MSK.',
  overview: `Know when consumers fall behind and when the cluster is one failure away from data loss: consumer lag by group, topic and partition, messages and bytes in and out, produce request latency, under-replicated and offline partitions, the active controller and failed requests.

Broker metrics come from JMX (Datadog Agent kafka check, OpenTelemetry JMX receiver or the Prometheus JMX exporter); consumer lag comes from the kafka_consumer check, the OpenTelemetry kafkametrics receiver or kafka_exporter. server.log lines are parsed for level, component and logger, and Opsvorn links Kafka spans (messaging.system=kafka) from instrumented producers and consumers.`,
  logo: { monogram: 'Kf', color: '#231F20' },
  keywords: ['kafka', 'confluent', 'msk', 'redpanda', 'streaming', 'consumer lag', 'jmx'],
  links: [
    { label: 'Kafka monitoring', url: 'https://kafka.apache.org/documentation/#monitoring' },
    { label: 'kafka_exporter', url: 'https://github.com/danielqsj/kafka_exporter' },
  ],
  tagMap: {
    otel: { consumer_group: 'group' },
    prometheus: { consumer_group: 'consumergroup', host: 'instance' },
  },
  metrics: [
    gauge('kafka.consumer_lag', 'offset', 'Messages a consumer group still has to read, per partition.', { otel: 'kafka.consumer_group.lag', prometheus: 'kafka_consumergroup_lag' }, true),
    rate('kafka.messages_in.rate', 'message/second', 'Messages written to the brokers.', { otel: ctr('kafka.message.count'), prometheus: ctr('kafka_server_brokertopicmetrics_messagesin_total') }, true),
    rate('kafka.net.bytes_in.rate', 'byte/second', 'Bytes received from producers.', { otel: ctr('kafka.network.io', 'state:in'), prometheus: ctr('kafka_server_brokertopicmetrics_bytesin_total') }),
    rate('kafka.net.bytes_out.rate', 'byte/second', 'Bytes sent to consumers and followers.', { otel: ctr('kafka.network.io', 'state:out'), prometheus: ctr('kafka_server_brokertopicmetrics_bytesout_total') }),
    gauge('kafka.request.produce.time.avg', 'millisecond', 'Average produce request time.', { otel: gg('kafka.request.time.avg', 'type:produce'), prometheus: gg('kafka_network_requestmetrics_totaltimems', 'request:Produce,quantile:0.50') }),
    gauge('kafka.request.fetch_consumer.time.avg', 'millisecond', 'Average consumer fetch request time.', { otel: gg('kafka.request.time.avg', 'type:fetchconsumer'), prometheus: gg('kafka_network_requestmetrics_totaltimems', 'request:FetchConsumer,quantile:0.50') }),
    rate('kafka.request.produce.failed.rate', 'request/second', 'Failed produce requests.', { otel: ctr('kafka.request.failed', 'type:produce'), prometheus: ctr('kafka_server_brokertopicmetrics_failedproducerequests_total') }),
    gauge('kafka.replication.under_replicated_partitions', 'partition', 'Partitions with fewer in-sync replicas than configured.', { otel: 'kafka.partition.under_replicated', prometheus: 'kafka_server_replicamanager_underreplicatedpartitions' }),
    gauge('kafka.replication.offline_partitions_count', 'partition', 'Partitions without an active leader.', { otel: 'kafka.partition.offline', prometheus: 'kafka_controller_kafkacontroller_offlinepartitionscount' }),
    gauge('kafka.replication.active_controller_count', 'broker', 'Brokers acting as controller (should total 1).', { otel: 'kafka.controller.active.count', prometheus: 'kafka_controller_kafkacontroller_activecontrollercount' }),
  ],
  sources: [
    ddGuide({
      check: 'kafka',
      intro: 'Enable JMX on every broker (KAFKA_JMX_PORT=9999), create conf.d/kafka.d/conf.yaml, and conf.d/kafka_consumer.d/conf.yaml for consumer lag, then restart the Agent.',
      config: `init_config:
  is_jmx: true
  collect_default_metrics: true

instances:
  - host: localhost
    port: 9999
    tags: ["kafka_cluster:<CLUSTER>"]

# conf.d/kafka_consumer.d/conf.yaml
# instances:
#   - kafka_connect_str: localhost:9092
#     monitor_unlisted_consumer_groups: true`,
      logs: `- type: file
  path: /var/log/kafka/server.log
  source: kafka
  service: kafka
  log_processing_rules:
    - type: multi_line
      name: log_start_with_date
      pattern: \\[\\d{4}-\\d{2}-\\d{2}`,
    }),
    otelGuide({
      receiver: 'kafkametrics',
      intro: 'The kafkametrics receiver reports consumer lag and partition state; add a jmx receiver with target_system: kafka for broker throughput and latency.',
      config: `brokers: ["localhost:9092"]
protocol_version: 3.6.0
scrapers: [brokers, topics, consumers]
collection_interval: 30s`,
    }),
    promGuide({
      exporter: 'kafka_exporter',
      port: 9308,
      job: 'kafka',
      run: 'docker run -d --name kafka-exporter -p 9308:9308 danielqsj/kafka-exporter --kafka.server=kafka:9092',
      intro: 'kafka_exporter reports consumer lag; run the Prometheus JMX exporter as a broker java agent for throughput and replication metrics.',
    }),
    ...fileLogsGuides({ source: 'kafka', paths: ['/var/log/kafka/server.log', '/var/log/kafka/controller.log'], service: 'kafka', multiline: '^\\[\\d{4}-\\d{2}-\\d{2}' }),
  ],
  logs: [
    {
      source: 'kafka',
      title: 'Broker logs',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '\\[%{TIMESTAMP_ISO8601:timestamp}\\] %{LOGLEVEL:level} \\[%{DATA:kafka.component}\\]:? %{GREEDYDATA:msg} \\(%{NOTSPACE:logger}\\)',
            '\\[%{TIMESTAMP_ISO8601:timestamp}\\] %{LOGLEVEL:level} %{GREEDYDATA:msg} \\(%{NOTSPACE:logger}\\)',
            '\\[%{DATA:kafka.component}\\]: %{GREEDYDATA:msg}',
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '[2024-05-01 12:00:01,123] INFO [GroupCoordinator 1]: Stabilized group order-worker generation 12 (__consumer_offsets-17) with 2 members (kafka.coordinator.group.GroupCoordinator)',
        '[2024-05-01 12:00:02,456] WARN [ReplicaFetcher replicaId=2, leaderId=1, fetcherId=0] Error in response for fetch request (kafka.server.ReplicaFetcherThread)',
        '[2024-05-01 12:00:03,789] ERROR Error while writing to checkpoint file /var/lib/kafka/data/replication-offset-checkpoint (kafka.server.LogDirFailureChannel)',
        '[GroupCoordinator 1]: Member consumer-1-4a1b in group order-worker has failed, removing it from the group',
      ],
      expect: {
        '0': { status: 'info', '@kafka.component': 'GroupCoordinator 1', '@logger': 'kafka.coordinator.group.GroupCoordinator' },
        '1': { status: 'warn', '@kafka.component': 'ReplicaFetcher replicaId=2, leaderId=1, fetcherId=0' },
        '2': { status: 'error', '@logger': 'kafka.server.LogDirFailureChannel' },
        '3': { '@kafka.component': 'GroupCoordinator 1' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Kafka overview',
      description: 'Consumer lag, throughput, produce latency and replication health for each cluster.',
      vars: ['kafka_cluster', 'topic'],
      varMetric: 'kafka.messages_in.rate',
      rows: [
        row(
          3,
          qv('Max consumer lag', `max:kafka.consumer_lag${T}`, { unit: 'offset', reducer: 'max', warn: 1000, crit: 10000 }),
          qv('Messages in', `sum:kafka.messages_in.rate${T}`, { unit: 'message/second' }),
          qv('Under-replicated partitions', `sum:kafka.replication.under_replicated_partitions${C}`, { unit: 'partition', reducer: 'max', warn: 1, crit: 1 }),
          qv('Offline partitions', `sum:kafka.replication.offline_partitions_count${C}`, { unit: 'partition', reducer: 'max', warn: 1, crit: 1 }),
        ),
        row(
          5,
          ts('Consumer lag by group and topic', `sum:kafka.consumer_lag${T} by {consumer_group,topic}`, { unit: 'offset' }),
          ts('Messages in by topic', `sum:kafka.messages_in.rate${T} by {topic}`, { unit: 'message/second', display: 'area' }),
        ),
        row(
          5,
          ts('Network throughput', [`sum:kafka.net.bytes_in.rate${C}`, `sum:kafka.net.bytes_out.rate${C}`], { unit: 'byte/second' }),
          ts('Request time', [`avg:kafka.request.produce.time.avg${C}`, `avg:kafka.request.fetch_consumer.time.avg${C}`], { unit: 'millisecond' }),
        ),
        row(
          5,
          table('Lag by partition', [`max:kafka.consumer_lag${T} by {consumer_group,topic,partition}`], { aliases: ['Lag'], unit: 'offset', w: 4 }),
          ts('Replication health', [`sum:kafka.replication.under_replicated_partitions${C}`, `sum:kafka.replication.offline_partitions_count${C}`, `sum:kafka.replication.active_controller_count${C}`], { w: 4 }),
          monitorSummary('kafka', { w: 4 }),
        ),
        row(
          5,
          top('Failed produce requests by broker', `sum:kafka.request.produce.failed.rate${C} by {host}`, { unit: 'request/second', w: 4 }),
          logStream('source:kafka', { title: 'Broker logs', columns: ['host', 'status', 'kafka.component'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('consumer-lag', 'Consumer group is falling behind', 'max:kafka.consumer_lag{*} by {consumer_group,topic}', {
      critical: 10000,
      warning: 1000,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Lag has stayed high for 10 minutes: consumers are slower than producers or have stopped.',
      message: msg('{{group.consumer_group}} is {{value}} messages behind on {{group.topic}}.', 'Check consumer health, rebalances and processing errors; scale consumers up to the partition count.'),
    }),
    metricMonitor('under-replicated', 'Partitions are under-replicated', 'max:kafka.replication.under_replicated_partitions{*} by {kafka_cluster}', {
      critical: 0,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Some partitions have stayed under-replicated for 10 minutes: one more broker failure can lose data.',
      message: msg('{{value}} partitions are under-replicated in {{group.kafka_cluster}}.', 'Look for a down or slow broker and disk or network saturation.'),
    }),
    metricMonitor('offline-partitions', 'Partitions are offline', 'max:kafka.replication.offline_partitions_count{*} by {kafka_cluster}', {
      critical: 0,
      multiAlert: true,
      severity: 'critical',
      description: 'Partitions have no leader: producers and consumers of those partitions fail.',
      message: msg('{{value}} partitions are offline in {{group.kafka_cluster}}.'),
    }),
    logMonitor('errors', 'Kafka broker errors', 'source:kafka status:error', {
      critical: 20,
      warning: 5,
      groupBy: ['host'],
      recommended: false,
      description: 'ERROR lines in the broker logs over 5 minutes.',
      message: msg('{{value}} errors from Kafka on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['kafka.'], otel: ['kafka.'], prometheus: ['kafka_'] },
    logSources: ['kafka'],
    messagingSystems: ['kafka'],
  },
});
