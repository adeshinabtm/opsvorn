import { board, cloudGuide, definePack, dist, formulaMonitor, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,tablename:$table}';
const BY = 'by {tablename}';
const M = 'aws.dynamodb';

export default definePack({
  id: 'aws-dynamodb',
  name: 'Amazon DynamoDB',
  version: '1.0.0',
  category: 'aws',
  description: 'Consumed against provisioned capacity, throttles, request latency and errors for DynamoDB tables.',
  overview: `See how close each table runs to its capacity: consumed read and write units against provisioned ones, read and write throttle events, successful request latency by operation, system and user errors and conditional check failures.

On-demand tables report consumption without a provisioned line; the throttle monitor still covers them.`,
  logo: { monogram: 'DDB', color: '#3B48CC' },
  keywords: ['aws', 'amazon', 'dynamodb', 'dynamo', 'nosql', 'database', 'capacity', 'cloudwatch'],
  links: [{ label: 'DynamoDB CloudWatch metrics', url: 'https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/metrics-dimensions.html' }],
  metrics: [
    dist(`${M}.consumed_read_capacity_units`, 'unit', 'Read capacity units consumed in the period.', undefined, true),
    dist(`${M}.consumed_write_capacity_units`, 'unit', 'Write capacity units consumed in the period.'),
    dist(`${M}.provisioned_read_capacity_units`, 'unit/second', 'Provisioned read capacity.'),
    dist(`${M}.provisioned_write_capacity_units`, 'unit/second', 'Provisioned write capacity.'),
    dist(`${M}.read_throttle_events`, 'event', 'Reads that exceeded the provisioned capacity.'),
    dist(`${M}.write_throttle_events`, 'event', 'Writes that exceeded the provisioned capacity.'),
    dist(`${M}.throttled_requests`, 'request', 'Requests throttled by DynamoDB.'),
    dist(`${M}.successful_request_latency`, 'millisecond', 'Latency of successful requests.'),
    dist(`${M}.system_errors`, 'error', 'Requests that failed with a 500 (DynamoDB side).'),
    dist(`${M}.user_errors`, 'error', 'Requests that failed with a 400 (client side), across the region.'),
    dist(`${M}.returned_item_count`, 'item', 'Items returned by Query, Scan and ExecuteStatement.'),
    dist(`${M}.conditional_check_failed_requests`, 'request', 'Conditional writes whose condition was false.'),
  ],
  sources: [cloudGuide({ provider: 'aws', service: 'DynamoDB', namespace: 'AWS/DynamoDB' })],
  dashboards: [
    board({
      title: 'Amazon DynamoDB overview',
      description: 'Capacity, throttling, latency and errors per DynamoDB table.',
      vars: ['region', { name: 'table', tag: 'tablename' }],
      varMetric: `${M}.consumed_read_capacity_units`,
      rows: [
        row(
          3,
          qv('Read units per second', `sum:${M}.consumed_read_capacity_units${F}.as_rate()`, { unit: 'unit/second', sparkline: true }),
          qv('Write units per second', `sum:${M}.consumed_write_capacity_units${F}.as_rate()`, { unit: 'unit/second', sparkline: true }),
          qv('Throttled requests', `sum:${M}.throttled_requests${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 100 }),
          qv('System errors', `sum:${M}.system_errors${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 10 }),
        ),
        row(
          5,
          ts('Reads: consumed vs provisioned', [`sum:${M}.consumed_read_capacity_units${F} ${BY}.as_rate()`, `avg:${M}.provisioned_read_capacity_units${F} ${BY}`], { unit: 'unit/second' }),
          ts('Writes: consumed vs provisioned', [`sum:${M}.consumed_write_capacity_units${F} ${BY}.as_rate()`, `avg:${M}.provisioned_write_capacity_units${F} ${BY}`], { unit: 'unit/second' }),
        ),
        row(
          5,
          ts('Throttle events', [`sum:${M}.read_throttle_events${F}`, `sum:${M}.write_throttle_events${F}`], { display: 'bars', w: 4 }),
          ts('Request latency by operation', `avg:${M}.successful_request_latency${F} by {operation}`, { unit: 'millisecond', w: 4 }),
          ts('Errors', [`sum:${M}.system_errors${F}`, `sum:${M}.user_errors{region:$region}`, `sum:${M}.conditional_check_failed_requests${F}`], { display: 'bars', w: 4 }),
        ),
        row(
          5,
          top('Hottest tables (reads)', `sum:${M}.consumed_read_capacity_units${F} ${BY}.as_rate()`, { unit: 'unit/second' }),
          top('Most throttled tables', `sum:${M}.throttled_requests${F} ${BY}`, { reducer: 'sum' }),
          monitorSummary('aws-dynamodb', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('throttles', 'DynamoDB requests are throttled', `sum:${M}.throttled_requests{*} ${BY}`, {
      critical: 100,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Throttled requests in 15 minutes, per table.',
      message: msg('{{value}} requests to {{group.tablename}} were throttled in 15 minutes.', 'Raise the provisioned capacity or the auto scaling maximum, switch to on-demand, or spread a hot partition key.'),
    }),
    metricMonitor('system-errors', 'DynamoDB system errors', `sum:${M}.system_errors{*} ${BY}`, {
      critical: 10,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: 'Requests that failed on the DynamoDB side in 15 minutes.',
      message: msg('{{group.tablename}} returned {{value}} internal server errors in 15 minutes.', 'Retry with exponential backoff and check the AWS Health Dashboard for the region.'),
    }),
    formulaMonitor('read-capacity', 'DynamoDB read capacity is nearly used up', [`sum:${M}.consumed_read_capacity_units{*} ${BY}.as_rate()`, `avg:${M}.provisioned_read_capacity_units{*} ${BY}`], 'a / b * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Consumed read units as a share of provisioned ones (provisioned tables only).',
      message: msg('{{group.tablename}} is using {{value}}% of its provisioned read capacity.', 'Raise the provisioned capacity or the auto scaling target before reads get throttled.'),
    }),
    formulaMonitor('write-capacity', 'DynamoDB write capacity is nearly used up', [`sum:${M}.consumed_write_capacity_units{*} ${BY}.as_rate()`, `avg:${M}.provisioned_write_capacity_units{*} ${BY}`], 'a / b * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Consumed write units as a share of provisioned ones (provisioned tables only).',
      message: msg('{{group.tablename}} is using {{value}}% of its provisioned write capacity.', 'Raise the provisioned capacity or the auto scaling target before writes get throttled.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: [`${M}.`] },
  },
});
