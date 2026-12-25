import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';

const Q = '{rabbitmq_vhost:$rabbitmq_vhost,rabbitmq_queue:$rabbitmq_queue}';
const N = '{host:$host}';

export default definePack({
  id: 'rabbitmq',
  name: 'RabbitMQ',
  version: '1.0.0',
  category: 'messaging',
  description: 'Queue depth, ready and unacknowledged messages, publish, deliver and ack rates, consumers, memory and disk alarms for RabbitMQ.',
  overview: `Catch stuck consumers and growing backlogs: messages ready and unacknowledged per queue, publish, deliver and ack rates, consumers per queue, node memory against the high watermark, free disk and open connections.

Works with the Datadog Agent rabbitmq check, the OpenTelemetry Collector rabbitmq receiver (management API) and the built-in rabbitmq_prometheus plugin. Node logs are parsed for level and Erlang process.`,
  logo: { monogram: 'Rb', color: '#FF6600' },
  keywords: ['rabbitmq', 'amqp', 'queue', 'broker', 'mqtt', 'erlang'],
  links: [{ label: 'RabbitMQ monitoring', url: 'https://www.rabbitmq.com/docs/monitoring' }],
  tagMap: {
    otel: { rabbitmq_queue: 'rabbitmq.queue.name', rabbitmq_vhost: 'rabbitmq.vhost.name', host: 'rabbitmq.node.name' },
    prometheus: { rabbitmq_queue: 'queue', rabbitmq_vhost: 'vhost', host: 'instance' },
  },
  metrics: [
    gauge('rabbitmq.queue.messages', 'message', 'Messages in the queue (ready + unacknowledged).', { otel: 'rabbitmq.message.current', prometheus: 'rabbitmq_queue_messages' }, true),
    gauge('rabbitmq.queue.messages_ready', 'message', 'Messages ready for delivery.', { otel: gg('rabbitmq.message.current', 'message.state:ready'), prometheus: 'rabbitmq_queue_messages_ready' }),
    gauge('rabbitmq.queue.messages_unacknowledged', 'message', 'Messages delivered but not yet acknowledged.', { otel: gg('rabbitmq.message.current', 'message.state:unacknowledged'), prometheus: 'rabbitmq_queue_messages_unacked' }),
    gauge('rabbitmq.queue.consumers', 'consumer', 'Consumers attached to the queue.', { otel: 'rabbitmq.consumer.count', prometheus: 'rabbitmq_queue_consumers' }),
    rate('rabbitmq.queue.messages.publish.rate', 'message/second', 'Messages published to the queue.', { otel: ctr('rabbitmq.message.published'), prometheus: ctr('rabbitmq_global_messages_received_total') }),
    rate('rabbitmq.queue.messages.deliver_get.rate', 'message/second', 'Messages delivered to consumers.', { otel: ctr('rabbitmq.message.delivered'), prometheus: ctr('rabbitmq_global_messages_delivered_total') }),
    rate('rabbitmq.queue.messages.ack.rate', 'message/second', 'Messages acknowledged.', { otel: ctr('rabbitmq.message.acknowledged'), prometheus: ctr('rabbitmq_global_messages_acknowledged_total') }),
    gauge('rabbitmq.node.mem_used', 'byte', 'Memory used by the node.', { prometheus: 'rabbitmq_process_resident_memory_bytes' }),
    gauge('rabbitmq.node.mem_limit', 'byte', 'Memory high watermark.', { prometheus: 'rabbitmq_resident_memory_limit_bytes' }),
    gauge('rabbitmq.node.disk_free', 'byte', 'Free disk space.', { prometheus: 'rabbitmq_disk_space_available_bytes' }),
    gauge('rabbitmq.node.mem_alarm', null, '1 while the memory alarm blocks publishers.', { prometheus: 'rabbitmq_alarms_memory_used_watermark' }),
    gauge('rabbitmq.node.disk_alarm', null, '1 while the disk alarm blocks publishers.', { prometheus: 'rabbitmq_alarms_free_disk_space_watermark' }),
    gauge('rabbitmq.connections', 'connection', 'Client connections.', { prometheus: 'rabbitmq_connections' }),
  ],
  sources: [
    ddGuide({
      check: 'rabbitmq',
      config: `init_config:

instances:
  - prometheus_plugin:
      url: http://localhost:15692`,
      logs: `- type: file
  path: /var/log/rabbitmq/*.log
  source: rabbitmq
  service: rabbitmq`,
    }),
    otelGuide({
      receiver: 'rabbitmq',
      config: `endpoint: http://localhost:15672
username: otel
password: \${env:RABBITMQ_PASSWORD}
collection_interval: 30s`,
    }),
    promGuide({ exporter: 'rabbitmq_prometheus', port: 15692, job: 'rabbitmq', intro: 'Enable the built-in plugin with rabbitmq-plugins enable rabbitmq_prometheus. Per-queue metrics are on /metrics/per-object.', path: '/metrics/per-object' }),
    ...fileLogsGuides({ source: 'rabbitmq', paths: ['/var/log/rabbitmq/*.log'], service: 'rabbitmq', multiline: '^\\d{4}-\\d{2}-\\d{2}' }),
  ],
  logs: [
    {
      source: 'rabbitmq',
      title: 'Node logs',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{TIMESTAMP_ISO8601:timestamp} \\[%{LOGLEVEL:level}\\] <%{DATA:erlang_pid}> %{GREEDYDATA:msg}'] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '2024-05-01 12:00:01.123456+00:00 [info] <0.1234.0> accepting AMQP connection <0.1234.0> (10.0.0.5:51234 -> 10.0.0.2:5672)',
        '2024-05-01 12:00:02.456789+00:00 [warning] <0.2345.0> closing AMQP connection <0.2345.0> (10.0.0.6:40112 -> 10.0.0.2:5672): client unexpectedly closed TCP connection',
        '2024-05-01 12:00:03.000001+00:00 [error] <0.512.0> memory resource limit alarm set on node rabbit@mq-1.',
      ],
      expect: {
        '0': { status: 'info', '@erlang_pid': '0.1234.0' },
        '1': { status: 'warn' },
        '2': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'RabbitMQ overview',
      description: 'Backlogs, message rates and node resources across vhosts and queues.',
      vars: ['rabbitmq_vhost', 'rabbitmq_queue', 'host'],
      varMetric: 'rabbitmq.queue.messages',
      rows: [
        row(
          3,
          qv('Messages ready', `sum:rabbitmq.queue.messages_ready${Q}`, { unit: 'message', warn: 1000, crit: 10000 }),
          qv('Unacknowledged', `sum:rabbitmq.queue.messages_unacknowledged${Q}`, { unit: 'message' }),
          qv('Publish rate', `sum:rabbitmq.queue.messages.publish.rate${Q}`, { unit: 'message/second' }),
          qv('Memory alarm', `max:rabbitmq.node.mem_alarm${N}`, { reducer: 'max', warn: 1, crit: 1 }),
        ),
        row(
          5,
          ts('Queue depth', [`sum:rabbitmq.queue.messages_ready${Q}`, `sum:rabbitmq.queue.messages_unacknowledged${Q}`], { unit: 'message', display: 'area' }),
          ts('Message rates', [`sum:rabbitmq.queue.messages.publish.rate${Q}`, `sum:rabbitmq.queue.messages.deliver_get.rate${Q}`, `sum:rabbitmq.queue.messages.ack.rate${Q}`], { unit: 'message/second' }),
        ),
        row(
          5,
          top('Deepest queues', `max:rabbitmq.queue.messages${Q} by {rabbitmq_queue}`, { unit: 'message' }),
          top('Consumers by queue', `min:rabbitmq.queue.consumers${Q} by {rabbitmq_queue}`, { unit: 'consumer', order: 'asc' }),
          monitorSummary('rabbitmq', { w: 4 }),
        ),
        row(
          5,
          ts('Node memory vs watermark', [`max:rabbitmq.node.mem_used${N} by {host}`, `max:rabbitmq.node.mem_limit${N} by {host}`], { unit: 'byte' }),
          ts('Free disk', `min:rabbitmq.node.disk_free${N} by {host}`, { unit: 'byte' }),
        ),
        row(6, logStream('source:rabbitmq', { title: 'Node logs', columns: ['host', 'status', 'erlang_pid'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('queue-backlog', 'Queue backlog is growing', 'max:rabbitmq.queue.messages_ready{*} by {rabbitmq_vhost,rabbitmq_queue}', {
      critical: 10000,
      warning: 1000,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Ready messages have stayed above the threshold for 10 minutes.',
      message: msg('{{group.rabbitmq_queue}} ({{group.rabbitmq_vhost}}) has {{value}} messages waiting.', 'Check consumer count and throughput; add consumers or prefetch.'),
    }),
    metricMonitor('no-consumers', 'Queue has no consumers', 'min:rabbitmq.queue.consumers{*} by {rabbitmq_vhost,rabbitmq_queue}', {
      critical: 1,
      comparator: '<',
      window: 600,
      aggregation: 'max',
      multiAlert: true,
      recommended: false,
      description: 'Nothing has consumed from the queue for 10 minutes.',
      message: msg('{{group.rabbitmq_queue}} has no consumers.'),
    }),
    formulaMonitor('resource-alarm', 'Publishers are blocked by a resource alarm', ['max:rabbitmq.node.mem_alarm{*} by {host}', 'max:rabbitmq.node.disk_alarm{*} by {host}'], 'a + b', {
      critical: 0,
      multiAlert: true,
      severity: 'critical',
      description: 'A memory or disk alarm blocks every publishing connection in the cluster.',
      message: msg('A resource alarm is active on {{group.host}}.', 'Drain queues, add consumers or raise vm_memory_high_watermark / disk_free_limit.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['rabbitmq.'], otel: ['rabbitmq.'], prometheus: ['rabbitmq_'] },
    logSources: ['rabbitmq'],
    messagingSystems: ['rabbitmq'],
  },
});
