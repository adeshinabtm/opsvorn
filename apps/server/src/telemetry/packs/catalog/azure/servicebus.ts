import { board, cloudGuide, definePack, dist, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{resource_group:$resource_group,name:$namespace}';
const BY = 'by {name}';
const M = 'azure.servicebus_namespaces';

export default definePack({
  id: 'azure-servicebus',
  name: 'Azure Service Bus',
  version: '1.0.0',
  category: 'azure',
  description: 'Message throughput, active, dead-lettered and scheduled messages, request errors, throttling, send latency and Premium CPU and memory for Service Bus namespaces.',
  overview: `Queues and topics per namespace: incoming, outgoing, completed and abandoned messages, the active backlog, dead-lettered and scheduled messages, successful, failed and throttled requests, server send latency, connections, size, and CPU and memory on Premium namespaces.

Operational and runtime audit logs streamed to Opsvorn arrive with source azure.servicebus.`,
  logo: { monogram: 'SB', color: '#0078D4' },
  keywords: ['azure', 'microsoft', 'service bus', 'queue', 'topic', 'messaging', 'dead letter', 'azure monitor'],
  links: [
    { label: 'Supported metrics for Service Bus', url: 'https://learn.microsoft.com/azure/azure-monitor/reference/supported-metrics/microsoft-servicebus-namespaces-metrics' },
    { label: 'Monitoring Service Bus', url: 'https://learn.microsoft.com/azure/service-bus-messaging/monitor-service-bus' },
  ],
  metrics: [
    dist(`${M}.incoming_messages`, 'message', 'Messages sent to the namespace.', undefined, true),
    dist(`${M}.outgoing_messages`, 'message', 'Messages received from the namespace.'),
    dist(`${M}.completed_messages`, 'message', 'Messages completed by receivers.'),
    dist(`${M}.abandoned_messages`, 'message', 'Messages abandoned by receivers.'),
    dist(`${M}.count_of_active_messages_in_a_queue_topic`, 'message', 'Messages waiting to be received.'),
    dist(`${M}.count_of_dead_lettered_messages_in_a_queue_topic`, 'message', 'Messages in the dead-letter queues.'),
    dist(`${M}.count_of_scheduled_messages_in_a_queue_topic`, 'message', 'Messages scheduled for later delivery.'),
    dist(`${M}.incoming_requests`, 'request', 'Requests made to the namespace.'),
    dist(`${M}.successful_requests`, 'request', 'Requests that succeeded.'),
    dist(`${M}.server_errors`, 'request', 'Requests that failed with a service error.'),
    dist(`${M}.user_errors`, 'request', 'Requests that failed with a client error.'),
    dist(`${M}.throttled_requests`, 'request', 'Requests throttled for going over the namespace capacity.'),
    dist(`${M}.server_send_latency`, 'millisecond', 'Time the service takes to accept a sent message.'),
    dist(`${M}.active_connections`, 'connection', 'Open AMQP and HTTP connections.'),
    dist(`${M}.size`, 'byte', 'Size of the queues and topics.'),
    dist(`${M}.cpu`, 'percent', 'CPU use of a Premium namespace.'),
    dist(`${M}.memory_usage`, 'percent', 'Memory use of a Premium namespace.'),
  ],
  sources: [
    cloudGuide({
      provider: 'azure',
      service: 'Service Bus',
      namespace: 'Microsoft.ServiceBus/namespaces',
      extra: 'Add a diagnostic setting on the namespace that streams OperationalLogs and RuntimeAuditLogs to the Opsvorn Event Hub. Logs arrive with source azure.servicebus.',
    }),
  ],
  dashboards: [
    board({
      title: 'Azure Service Bus overview',
      description: 'Throughput, backlog, dead letters and errors of Service Bus namespaces.',
      vars: ['resource_group', { name: 'namespace', tag: 'name' }],
      varMetric: `${M}.incoming_messages`,
      rows: [
        row(
          3,
          qv('Incoming messages', `sum:${M}.incoming_messages${F}.as_rate()`, { unit: 'message/second', sparkline: true }),
          qv('Largest backlog', `max:${M}.count_of_active_messages_in_a_queue_topic${F}`, { reducer: 'last', precision: 0, sparkline: true }),
          qv('Dead-lettered messages', `max:${M}.count_of_dead_lettered_messages_in_a_queue_topic${F}`, { reducer: 'last', precision: 0, warn: 1, crit: 100 }),
          qv('Server errors', `sum:${M}.server_errors${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 50 }),
        ),
        row(
          5,
          ts('Messages in and out', [`sum:${M}.incoming_messages${F}.as_rate()`, `sum:${M}.outgoing_messages${F}.as_rate()`], { unit: 'message/second' }),
          ts('Active messages by namespace', `avg:${M}.count_of_active_messages_in_a_queue_topic${F} ${BY}`),
        ),
        row(
          5,
          ts('Dead-lettered messages', `avg:${M}.count_of_dead_lettered_messages_in_a_queue_topic${F} ${BY}`, { w: 4 }),
          ts('Requests and errors', [`sum:${M}.successful_requests${F}`, `sum:${M}.server_errors${F}`, `sum:${M}.user_errors${F}`, `sum:${M}.throttled_requests${F}`], { display: 'bars', w: 4 }),
          ts('Server send latency', `avg:${M}.server_send_latency${F} ${BY}`, { unit: 'millisecond', w: 4 }),
        ),
        row(
          5,
          ts('Completed and abandoned', [`sum:${M}.completed_messages${F}.as_rate()`, `sum:${M}.abandoned_messages${F}.as_rate()`], { unit: 'message/second', w: 4 }),
          ts('CPU and memory (Premium)', [`max:${M}.cpu${F}`, `max:${M}.memory_usage${F}`], { unit: 'percent', w: 4 }),
          monitorSummary('azure-servicebus', { w: 4 }),
        ),
        row(
          5,
          top('Largest backlogs', `avg:${M}.count_of_active_messages_in_a_queue_topic${F} ${BY}`, { reducer: 'last' }),
          top('Most dead letters', `avg:${M}.count_of_dead_lettered_messages_in_a_queue_topic${F} ${BY}`, { reducer: 'last' }),
          logStream('source:azure.servicebus', { title: 'Namespace logs', columns: ['service', 'azure.operation_name'], w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('dead-letters', 'Service Bus messages are being dead-lettered', `max:${M}.count_of_dead_lettered_messages_in_a_queue_topic{*} ${BY}`, {
      critical: 100,
      warning: 1,
      window: 900,
      aggregation: 'avg',
      multiAlert: true,
      description: 'Messages sit in a dead-letter queue: they expired or failed delivery too many times, and nothing processes them.',
      message: msg('Namespace {{group.name}} holds {{value}} dead-lettered messages.', 'Read the DeadLetterReason of the messages, fix the consumer, then resubmit or purge them.'),
    }),
    metricMonitor('server-errors', 'Service Bus server errors', `sum:${M}.server_errors{*} ${BY}`, {
      critical: 50,
      warning: 10,
      window: 900,
      aggregation: 'sum',
      severity: 'high',
      multiAlert: true,
      description: 'Requests that failed on the service side over 15 minutes.',
      message: msg('{{value}} requests to Service Bus namespace {{group.name}} failed with a server error in 15 minutes.', 'Check Azure Service Health for the region; clients should retry with backoff.'),
    }),
    metricMonitor('backlog', 'Service Bus backlog is growing', `avg:${M}.count_of_active_messages_in_a_queue_topic{*} ${BY}`, {
      critical: 10000,
      warning: 1000,
      window: 900,
      aggregation: 'min',
      recommended: false,
      multiAlert: true,
      description: 'Active messages stayed above the threshold for 15 minutes: receivers are not keeping up.',
      message: msg('Namespace {{group.name}} has had at least {{value}} active messages for 15 minutes.', 'Scale out the receivers, raise their prefetch and concurrency, or look for a stuck consumer.'),
    }),
    metricMonitor('throttled', 'Service Bus requests are throttled', `sum:${M}.throttled_requests{*} ${BY}`, {
      critical: 100,
      warning: 10,
      window: 900,
      aggregation: 'sum',
      recommended: false,
      multiAlert: true,
      description: 'Requests throttled for going over the namespace capacity.',
      message: msg('{{value}} requests to {{group.name}} were throttled in 15 minutes.', 'Add messaging units (Premium) or spread the load over more namespaces.'),
    }),
  ],
  detection: {
    cloud: 'azure',
    metricPrefixes: { datadog: ['azure.servicebus_namespaces.'] },
    logSources: ['azure.servicebus'],
  },
});
