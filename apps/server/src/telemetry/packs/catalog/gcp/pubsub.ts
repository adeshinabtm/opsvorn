import { board, cloudGuide, count, definePack, gauge, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{project_id:$project,subscription_id:$subscription}';
const P = '{project_id:$project}';
const BY = 'by {subscription_id}';
const M = 'gcp.pubsub';

export default definePack({
  id: 'gcp-pubsub',
  name: 'Google Cloud Pub/Sub',
  version: '1.0.0',
  category: 'gcp',
  description: 'Backlog, age of the oldest unacked message, acks, dead letters and expired deadlines for Pub/Sub topics and subscriptions.',
  overview: `Know when subscribers fall behind: undelivered messages and the age of the oldest unacknowledged message per subscription, messages published, sent and acknowledged, dead-lettered messages, expired ack deadlines and push responses.

The recommended monitors page when messages wait too long and when anything is dead-lettered.`,
  logo: { monogram: 'PS', color: '#4285F4' },
  keywords: ['gcp', 'google cloud', 'pubsub', 'pub/sub', 'messaging', 'queue', 'subscription', 'topic', 'cloud monitoring'],
  links: [{ label: 'Pub/Sub metrics', url: 'https://cloud.google.com/pubsub/docs/monitoring' }],
  metrics: [
    gauge(`${M}.subscription.num_undelivered_messages`, 'message', 'Messages not yet acknowledged (the backlog).', undefined, true),
    gauge(`${M}.subscription.oldest_unacked_message_age`, 'second', 'Age of the oldest message not yet acknowledged.'),
    count(`${M}.subscription.ack_message_count`, 'message', 'Messages acknowledged.'),
    count(`${M}.subscription.sent_message_count`, 'message', 'Messages sent to subscribers.'),
    count(`${M}.subscription.dead_letter_message_count`, 'message', 'Messages forwarded to the dead-letter topic.'),
    count(`${M}.subscription.push_request_count`, 'request', 'Push requests, by response class.'),
    count(`${M}.subscription.expired_ack_deadlines_count`, 'message', 'Messages whose ack deadline expired.'),
    count(`${M}.topic.send_message_operation_count`, 'operation', 'Publish operations on the topic.'),
  ],
  sources: [cloudGuide({ provider: 'gcp', service: 'Pub/Sub', namespace: 'pubsub.googleapis.com' })],
  dashboards: [
    board({
      title: 'Google Cloud Pub/Sub overview',
      description: 'Backlog, latency and throughput for Pub/Sub subscriptions and topics.',
      vars: [{ name: 'project', tag: 'project_id' }, { name: 'subscription', tag: 'subscription_id' }],
      varMetric: `${M}.subscription.num_undelivered_messages`,
      rows: [
        row(
          3,
          qv('Undelivered messages', `sum:${M}.subscription.num_undelivered_messages${F}`, { reducer: 'last', unit: 'message', precision: 0 }),
          qv('Oldest unacked message', `max:${M}.subscription.oldest_unacked_message_age${F}`, { reducer: 'last', unit: 'second', warn: 600, crit: 3600 }),
          qv('Acknowledged', `sum:${M}.subscription.ack_message_count${F}.as_rate()`, { unit: 'message/second', sparkline: true }),
          qv('Dead-lettered', `sum:${M}.subscription.dead_letter_message_count${F}`, { reducer: 'sum', precision: 0, crit: 1 }),
        ),
        row(
          5,
          ts('Backlog by subscription', `max:${M}.subscription.num_undelivered_messages${F} ${BY}`, { unit: 'message' }),
          ts('Oldest unacked message', `max:${M}.subscription.oldest_unacked_message_age${F} ${BY}`, { unit: 'second', markers: [{ value: 3600, label: '1 hour', color: 'red' }] }),
        ),
        row(
          5,
          ts('Published, sent and acknowledged', [`sum:${M}.topic.send_message_operation_count${P}.as_rate()`, `sum:${M}.subscription.sent_message_count${F}.as_rate()`, `sum:${M}.subscription.ack_message_count${F}.as_rate()`], { w: 4 }),
          ts('Expired ack deadlines', `sum:${M}.subscription.expired_ack_deadlines_count${F} ${BY}`, { display: 'bars', w: 4 }),
          ts('Push requests by response', `sum:${M}.subscription.push_request_count${F} by {response_class}`, { display: 'bars', w: 4 }),
        ),
        row(
          5,
          top('Largest backlogs', `max:${M}.subscription.num_undelivered_messages${F} ${BY}`, { reducer: 'last', unit: 'message' }),
          top('Busiest topics', `sum:${M}.topic.send_message_operation_count${P} by {topic_id}`, { reducer: 'sum' }),
          monitorSummary('gcp-pubsub', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('oldest-unacked', 'Pub/Sub messages are not being acknowledged', `max:${M}.subscription.oldest_unacked_message_age{*} ${BY}`, {
      critical: 3600,
      warning: 600,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'The oldest unacknowledged message has waited more than an hour (10 minutes warns).',
      message: msg('The oldest message on {{group.subscription_id}} has waited {{value}} seconds.', 'Subscribers are down, failing or too slow: check their errors and scale them out. Messages are dropped when they outlive the retention period.'),
    }),
    metricMonitor('dead-letters', 'Pub/Sub messages are dead-lettered', `sum:${M}.subscription.dead_letter_message_count{*} ${BY}`, {
      critical: 0,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Messages exceeded their delivery attempts and went to the dead-letter topic.',
      message: msg('{{value}} messages from {{group.subscription_id}} went to the dead-letter topic.', 'Inspect them on the dead-letter subscription, fix the subscriber, then replay them.'),
    }),
    metricMonitor('backlog', 'Pub/Sub backlog is growing', `max:${M}.subscription.num_undelivered_messages{*} ${BY}`, {
      critical: 100000,
      warning: 10000,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'More than 100,000 undelivered messages on average over 15 minutes.',
      message: msg('{{group.subscription_id}} has {{value}} undelivered messages.', 'Publishers are outpacing subscribers: scale the subscribers or raise their flow control limits.'),
    }),
  ],
  detection: {
    cloud: 'gcp',
    metricPrefixes: { datadog: ['gcp.pubsub.'] },
    logSources: ['gcp.pubsub_subscription', 'gcp.pubsub_topic'],
  },
});
