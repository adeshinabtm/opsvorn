import { board, count, ctr, ddGuide, definePack, fileLogsGuides, gauge, gg, logStream, metricMonitor, monitorSummary, msg, otelGuide, qv, row, top, ts } from '../../build';

const Q = '{host:$host,queue:$queue}';
const B = '{host:$host}';

export default definePack({
  id: 'activemq',
  name: 'Apache ActiveMQ',
  version: '1.0.0',
  category: 'messaging',
  description: 'Queue size, producers, consumers, enqueue and dequeue rates, expired messages and broker memory, store and temp usage for ActiveMQ Classic and Artemis.',
  overview: `Watch ActiveMQ brokers over JMX: messages waiting per queue, producers and consumers, enqueue, dequeue and expiry rates, average enqueue time and the broker's memory, persistent store and temp store usage (producer flow control kicks in at 100%).

Works with the Datadog Agent activemq check and the OpenTelemetry Collector JMX receiver (target system activemq). activemq.log lines are parsed for level, logger and thread.`,
  logo: { monogram: 'AMQ', color: '#B7193F' },
  keywords: ['activemq', 'artemis', 'jms', 'amqp', 'stomp', 'broker'],
  links: [{ label: 'ActiveMQ JMX', url: 'https://activemq.apache.org/components/classic/documentation/jmx' }],
  tagMap: { otel: { queue: 'destination' } },
  metrics: [
    gauge('activemq.queue.size', 'message', 'Messages waiting in the queue.', { otel: 'activemq.message.current' }, true),
    gauge('activemq.queue.producer_count', 'producer', 'Producers attached.', { otel: 'activemq.producer.count' }),
    gauge('activemq.queue.consumer_count', 'consumer', 'Consumers attached.', { otel: 'activemq.consumer.count' }),
    count('activemq.queue.enqueue_count', 'message', 'Messages sent to the queue.', { otel: ctr('activemq.message.enqueued') }),
    count('activemq.queue.dequeue_count', 'message', 'Messages acknowledged by consumers.', { otel: ctr('activemq.message.dequeued') }),
    count('activemq.queue.expired_count', 'message', 'Messages that expired.', { otel: ctr('activemq.message.expired') }),
    gauge('activemq.queue.avg_enqueue_time', 'millisecond', 'Average time messages stay in the queue.', { otel: 'activemq.message.wait_time.avg' }),
    gauge('activemq.broker.memory_pct', 'percent', 'Broker memory limit used.', { otel: 'activemq.memory.usage' }),
    gauge('activemq.broker.store_pct', 'percent', 'Persistent store used.', { otel: 'activemq.disk.store_usage' }),
    gauge('activemq.broker.temp_pct', 'percent', 'Temp store used.', { otel: 'activemq.disk.temp_usage' }),
  ],
  sources: [
    ddGuide({
      check: 'activemq',
      intro: 'Enable JMX on the broker (useJmx="true" with a connector on port 1099), create conf.d/activemq.d/conf.yaml and restart the Agent.',
      config: `init_config:
  is_jmx: true
  collect_default_metrics: true

instances:
  - host: localhost
    port: 1099`,
      logs: `- type: file
  path: /opt/activemq/data/activemq.log
  source: activemq
  service: activemq`,
    }),
    otelGuide({
      receiver: 'jmx',
      config: `jar_path: /opt/opentelemetry-jmx-metrics.jar
endpoint: localhost:1099
target_system: activemq
collection_interval: 30s`,
    }),
    ...fileLogsGuides({ source: 'activemq', paths: ['/opt/activemq/data/activemq.log'], service: 'activemq', multiline: '^\\d{4}-\\d{2}-\\d{2}' }),
  ],
  logs: [
    {
      source: 'activemq',
      title: 'activemq.log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{TIMESTAMP_ISO8601:timestamp} \\| %{LOGLEVEL:level}\\s*\\| %{DATA:msg} \\| %{NOTSPACE:logger} \\| %{GREEDYDATA:thread}'] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '2024-05-01 12:00:01,123 | INFO  | Apache ActiveMQ 5.18.3 (localhost, ID:mq-1-41234-1714564801000-0:1) started | org.apache.activemq.broker.BrokerService | main',
        '2024-05-01 12:00:02,456 | WARN  | Usage(default:memory:queue://orders:memory) percentUsage=100%, usage=1048576, limit=1048576: Usage Manager Memory Limit reached. Producer flow control applies. | org.apache.activemq.broker.region.Queue | ActiveMQ Transport: tcp:///10.0.0.4:51234',
        '2024-05-01 12:00:03,789 | ERROR | Could not accept connection from tcp://10.0.0.5:40112: java.io.IOException: Frame size too large | org.apache.activemq.broker.TransportConnector | ActiveMQ BrokerService[localhost] Task-7',
      ],
      expect: {
        '0': { status: 'info', '@logger': 'org.apache.activemq.broker.BrokerService', '@thread': 'main' },
        '1': { status: 'warn', '@logger': 'org.apache.activemq.broker.region.Queue' },
        '2': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'ActiveMQ overview',
      description: 'Queue backlogs, message flow and broker resource usage.',
      vars: ['host', 'queue'],
      varMetric: 'activemq.queue.size',
      rows: [
        row(
          3,
          qv('Messages waiting', `sum:activemq.queue.size${Q}`, { unit: 'message', warn: 1000, crit: 10000 }),
          qv('Enqueued', `sum:activemq.queue.enqueue_count${Q}.as_rate()`, { unit: 'message/second' }),
          qv('Memory used', `max:activemq.broker.memory_pct${B}`, { unit: 'percent', reducer: 'max', warn: 70, crit: 90 }),
          qv('Store used', `max:activemq.broker.store_pct${B}`, { unit: 'percent', reducer: 'max', warn: 70, crit: 90 }),
        ),
        row(
          5,
          ts('Message flow', [`sum:activemq.queue.enqueue_count${Q}.as_rate()`, `sum:activemq.queue.dequeue_count${Q}.as_rate()`, `sum:activemq.queue.expired_count${Q}.as_rate()`], { unit: 'message/second' }),
          ts('Queue size', `sum:activemq.queue.size${Q} by {queue}`, { unit: 'message', display: 'area' }),
        ),
        row(
          5,
          ts('Broker usage', [`max:activemq.broker.memory_pct${B}`, `max:activemq.broker.store_pct${B}`, `max:activemq.broker.temp_pct${B}`], { unit: 'percent', markers: [{ value: 100, label: 'flow control', color: 'red' }] }),
          ts('Average enqueue time', `avg:activemq.queue.avg_enqueue_time${Q} by {queue}`, { unit: 'millisecond' }),
        ),
        row(
          5,
          top('Consumers by queue', `min:activemq.queue.consumer_count${Q} by {queue}`, { unit: 'consumer', order: 'asc' }),
          top('Producers by queue', `max:activemq.queue.producer_count${Q} by {queue}`, { unit: 'producer' }),
          monitorSummary('activemq', { w: 4 }),
        ),
        row(6, logStream('source:activemq', { title: 'activemq.log', columns: ['host', 'status', 'logger'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('memory-usage', 'Broker memory is nearly full', 'max:activemq.broker.memory_pct{*} by {host}', {
      critical: 90,
      warning: 70,
      multiAlert: true,
      severity: 'high',
      description: 'At 100% producer flow control blocks every producer.',
      message: msg('ActiveMQ on {{group.host}} is using {{value}}% of its memory limit.', 'Check for queues without consumers and slow consumers.'),
    }),
    metricMonitor('store-usage', 'Persistent store is nearly full', 'max:activemq.broker.store_pct{*} by {host}', {
      critical: 90,
      warning: 75,
      multiAlert: true,
      description: 'Persistent messages are blocked once the store is full.',
      message: msg('The persistent store on {{group.host}} is {{value}}% full.'),
    }),
    metricMonitor('queue-backlog', 'Queue backlog is growing', 'max:activemq.queue.size{*} by {queue}', {
      critical: 10000,
      warning: 1000,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      recommended: false,
      description: 'Messages have stayed queued above the threshold for 10 minutes.',
      message: msg('{{group.queue}} has {{value}} messages waiting.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['activemq.'], otel: ['activemq.'] },
    logSources: ['activemq', 'artemis'],
    messagingSystems: ['activemq', 'artemis', 'jms'],
  },
});
