import { board, cloudGuide, definePack, dist, formulaMonitor, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,topicname:$topic}';
const BY = 'by {topicname}';
const M = 'aws.sns';

export default definePack({
  id: 'aws-sns',
  name: 'Amazon SNS',
  version: '1.0.0',
  category: 'aws',
  description: 'Messages published, notifications delivered, failed and filtered, and SMS success for SNS topics.',
  overview: `Follow every topic from publish to delivery: messages published, notifications delivered, failed and filtered out by subscription filter policies, message size and SMS delivery success.

A failed notification means a subscriber (a queue, a function, an HTTP endpoint) did not get the message, so the failure monitor is on by default.`,
  logo: { monogram: 'SNS', color: '#E7157B' },
  keywords: ['aws', 'amazon', 'sns', 'pub/sub', 'topic', 'notification', 'messaging', 'cloudwatch'],
  links: [{ label: 'SNS CloudWatch metrics', url: 'https://docs.aws.amazon.com/sns/latest/dg/sns-monitoring-using-cloudwatch.html' }],
  metrics: [
    dist(`${M}.number_of_messages_published`, 'message', 'Messages published to the topic.', undefined, true),
    dist(`${M}.number_of_notifications_delivered`, 'message', 'Notifications delivered to subscribers.'),
    dist(`${M}.number_of_notifications_failed`, 'message', 'Notifications that could not be delivered after retries.'),
    dist(`${M}.number_of_notifications_filtered_out`, 'message', 'Notifications rejected by subscription filter policies.'),
    dist(`${M}.publish_size`, 'byte', 'Size of published messages.'),
    dist(`${M}.smssuccess_rate`, 'fraction', 'Share of SMS messages delivered.'),
  ],
  sources: [cloudGuide({ provider: 'aws', service: 'SNS', namespace: 'AWS/SNS' })],
  dashboards: [
    board({
      title: 'Amazon SNS overview',
      description: 'Publishing, delivery and failures for every SNS topic.',
      vars: ['region', { name: 'topic', tag: 'topicname' }],
      varMetric: `${M}.number_of_messages_published`,
      rows: [
        row(
          3,
          qv('Published', `sum:${M}.number_of_messages_published${F}`, { reducer: 'sum', precision: 0, sparkline: true }),
          qv('Delivered', `sum:${M}.number_of_notifications_delivered${F}`, { reducer: 'sum', precision: 0 }),
          qv('Failed', `sum:${M}.number_of_notifications_failed${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 100 }),
          qv('Delivery success', [`sum:${M}.number_of_notifications_delivered${F}`, `sum:${M}.number_of_notifications_failed${F}`], { formula: 'a / (a + b) * 100', unit: 'percent', warn: 99, crit: 95, below: true }),
        ),
        row(
          5,
          ts('Published and delivered', [`sum:${M}.number_of_messages_published${F}`, `sum:${M}.number_of_notifications_delivered${F}`], { display: 'bars', stacked: false }),
          ts('Failed notifications by topic', `sum:${M}.number_of_notifications_failed${F} ${BY}`, { display: 'bars' }),
        ),
        row(
          5,
          ts('Filtered out by subscription policies', `sum:${M}.number_of_notifications_filtered_out${F} ${BY}`, { display: 'bars', w: 4 }),
          ts('Message size', [`avg:${M}.publish_size${F}`, `max:${M}.publish_size${F}`], { unit: 'byte', w: 4 }),
          monitorSummary('aws-sns', { w: 4 }),
        ),
        row(
          5,
          top('Busiest topics', `sum:${M}.number_of_messages_published${F} ${BY}`, { reducer: 'sum', w: 6 }),
          top('Most failed deliveries', `sum:${M}.number_of_notifications_failed${F} ${BY}`, { reducer: 'sum', w: 6 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('failed', 'SNS notifications are failing', `sum:${M}.number_of_notifications_failed{*} ${BY}`, {
      critical: 50,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Notifications SNS gave up delivering in 15 minutes, per topic.',
      message: msg('{{value}} notifications from {{group.topicname}} failed in 15 minutes.', 'A subscriber endpoint is down, a queue or function policy denies SNS, or a KMS key is missing. Attach a dead-letter queue to the subscription to keep the messages.'),
    }),
    formulaMonitor('failure-rate', 'SNS delivery failure rate is high', [`sum:${M}.number_of_notifications_failed{*} ${BY}`, `sum:${M}.number_of_messages_published{*} ${BY}`], 'a / b * 100', {
      critical: 10,
      warning: 2,
      window: 1800,
      recommended: false,
      multiAlert: true,
      description: 'Failed notifications as a share of published messages over 30 minutes.',
      message: msg('{{value}}% of messages on {{group.topicname}} failed to reach a subscriber.', 'Find the failing subscription in the delivery status logs.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: [`${M}.`] },
  },
});
