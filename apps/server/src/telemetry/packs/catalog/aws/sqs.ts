import { board, cloudGuide, definePack, dist, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,queuename:$queue}';
const BY = 'by {queuename}';
const M = 'aws.sqs';

export default definePack({
  id: 'aws-sqs',
  name: 'Amazon SQS',
  version: '1.0.0',
  category: 'aws',
  description: 'Queue depth, age of the oldest message, in-flight messages, throughput and dead-letter queues for SQS.',
  overview: `Catch stuck consumers before customers do: visible messages and the age of the oldest message per queue, in-flight and delayed messages, messages sent, received and deleted, empty receives and message size.

The recommended monitors page when messages sit unprocessed for too long and when anything lands in a dead-letter queue.`,
  logo: { monogram: 'SQS', color: '#E7157B' },
  keywords: ['aws', 'amazon', 'sqs', 'queue', 'messaging', 'dead letter', 'dlq', 'cloudwatch'],
  links: [{ label: 'SQS CloudWatch metrics', url: 'https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html' }],
  metrics: [
    dist(`${M}.approximate_number_of_messages_visible`, 'message', 'Messages available for retrieval.', undefined, true),
    dist(`${M}.approximate_age_of_oldest_message`, 'second', 'Age of the oldest message not yet deleted.'),
    dist(`${M}.approximate_number_of_messages_not_visible`, 'message', 'Messages received but not yet deleted (in flight).'),
    dist(`${M}.approximate_number_of_messages_delayed`, 'message', 'Messages waiting out a delay.'),
    dist(`${M}.number_of_messages_sent`, 'message', 'Messages added to the queue.'),
    dist(`${M}.number_of_messages_received`, 'message', 'Messages returned by ReceiveMessage.'),
    dist(`${M}.number_of_messages_deleted`, 'message', 'Messages deleted (processed).'),
    dist(`${M}.number_of_empty_receives`, 'request', 'ReceiveMessage calls that returned nothing.'),
    dist(`${M}.sent_message_size`, 'byte', 'Size of messages added to the queue.'),
  ],
  sources: [cloudGuide({ provider: 'aws', service: 'SQS', namespace: 'AWS/SQS' })],
  dashboards: [
    board({
      title: 'Amazon SQS overview',
      description: 'Backlog, age, throughput and dead-letter queues for every SQS queue.',
      vars: ['region', { name: 'queue', tag: 'queuename' }],
      varMetric: `${M}.approximate_number_of_messages_visible`,
      rows: [
        row(
          3,
          qv('Deepest backlog', `max:${M}.approximate_number_of_messages_visible${F}`, { reducer: 'last', unit: 'message', precision: 0 }),
          qv('Oldest message', `max:${M}.approximate_age_of_oldest_message${F}`, { reducer: 'last', unit: 'second', warn: 300, crit: 3600 }),
          qv('Messages sent', `sum:${M}.number_of_messages_sent${F}`, { reducer: 'sum', precision: 0, sparkline: true }),
          qv('Messages in dead-letter queues', `max:${M}.approximate_number_of_messages_visible{region:$region,queuename:*dlq*}`, { reducer: 'last', precision: 0, crit: 1 }),
        ),
        row(
          5,
          ts('Visible messages', `max:${M}.approximate_number_of_messages_visible${F} ${BY}`, { unit: 'message' }),
          ts('Age of the oldest message', `max:${M}.approximate_age_of_oldest_message${F} ${BY}`, { unit: 'second', markers: [{ value: 3600, label: '1 hour', color: 'red' }] }),
        ),
        row(
          5,
          ts('Sent, received and deleted', [`sum:${M}.number_of_messages_sent${F}`, `sum:${M}.number_of_messages_received${F}`, `sum:${M}.number_of_messages_deleted${F}`], { display: 'bars', stacked: false, w: 4 }),
          ts('In flight and delayed', [`max:${M}.approximate_number_of_messages_not_visible${F} ${BY}`, `max:${M}.approximate_number_of_messages_delayed${F} ${BY}`], { unit: 'message', w: 4 }),
          ts('Empty receives', `sum:${M}.number_of_empty_receives${F} ${BY}`, { display: 'bars', w: 4 }),
        ),
        row(
          5,
          top('Deepest queues', `max:${M}.approximate_number_of_messages_visible${F} ${BY}`, { reducer: 'last', unit: 'message' }),
          top('Oldest messages', `max:${M}.approximate_age_of_oldest_message${F} ${BY}`, { reducer: 'last', unit: 'second' }),
          monitorSummary('aws-sqs', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('oldest-message', 'SQS messages are not being processed', `max:${M}.approximate_age_of_oldest_message{*} ${BY}`, {
      critical: 3600,
      warning: 600,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'The oldest message in the queue has waited more than an hour (10 minutes warns).',
      message: msg('The oldest message in {{group.queuename}} is {{value}} seconds old.', 'Consumers are stuck, failing or too few: check their errors and scale them out. Messages are lost when they outlive the retention period.'),
    }),
    metricMonitor('dead-letters', 'Messages in a dead-letter queue', `max:${M}.approximate_number_of_messages_visible{queuename:*dlq*} ${BY}`, {
      critical: 0,
      window: 600,
      aggregation: 'max',
      multiAlert: true,
      description: 'A queue whose name contains "dlq" holds messages: they failed processing too many times.',
      message: msg('Dead-letter queue {{group.queuename}} holds {{value}} messages.', 'Inspect a few, fix the consumer bug, then redrive them to the source queue.'),
    }),
    metricMonitor('backlog', 'SQS backlog is growing', `max:${M}.approximate_number_of_messages_visible{*} ${BY}`, {
      critical: 10000,
      warning: 1000,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'More than 10,000 visible messages on average over 15 minutes.',
      message: msg('{{group.queuename}} has {{value}} messages waiting.', 'Producers are outpacing consumers: scale the consumers or find what slows them down.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: [`${M}.`] },
  },
});
