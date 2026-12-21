import { board, cloudGuide, definePack, dist, formulaMonitor, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,bucketname:$bucket}';
const BY = 'by {bucketname}';

export default definePack({
  id: 'aws-s3',
  name: 'Amazon S3',
  version: '1.0.0',
  category: 'aws',
  description: 'Bucket size and object counts, requests, 4xx and 5xx errors, latency and bytes transferred for S3 buckets.',
  overview: `Storage growth per bucket and storage class, object counts, and, for buckets with request metrics turned on, requests by type, 4xx and 5xx errors, first-byte and total latency and bytes transferred.

Storage metrics are daily, so the dashboard opens on the last 7 days.`,
  logo: { monogram: 'S3', color: '#7AA116' },
  keywords: ['aws', 'amazon', 's3', 'bucket', 'object storage', 'storage', 'cloudwatch'],
  links: [{ label: 'S3 CloudWatch metrics', url: 'https://docs.aws.amazon.com/AmazonS3/latest/userguide/metrics-dimensions.html' }],
  metrics: [
    dist('aws.s3.bucket_size_bytes', 'byte', 'Bytes stored in the bucket, per storage class (daily).', undefined, true),
    dist('aws.s3.number_of_objects', 'object', 'Objects stored in the bucket (daily).'),
    dist('aws.s3.all_requests', 'request', 'Requests of every type.'),
    dist('aws.s3.get_requests', 'request', 'GET requests.'),
    dist('aws.s3.put_requests', 'request', 'PUT requests.'),
    dist('aws.s3.4xx_errors', 'error', 'Requests answered with a 4xx status.'),
    dist('aws.s3.5xx_errors', 'error', 'Requests answered with a 5xx status.'),
    dist('aws.s3.first_byte_latency', 'millisecond', 'Time until S3 sends the first byte of the response.'),
    dist('aws.s3.total_request_latency', 'millisecond', 'Time from the first byte received to the last byte sent.'),
    dist('aws.s3.bytes_downloaded', 'byte', 'Bytes downloaded from the bucket.'),
    dist('aws.s3.bytes_uploaded', 'byte', 'Bytes uploaded to the bucket.'),
  ],
  sources: [
    cloudGuide({
      provider: 'aws',
      service: 'S3',
      namespace: 'AWS/S3',
      extra: 'Storage metrics (size and object count) are free and daily. For request, error and latency metrics, turn on request metrics for the bucket with a filter named EntireBucket.',
    }),
  ],
  dashboards: [
    board({
      title: 'Amazon S3 overview',
      description: 'Storage, requests, errors and latency per S3 bucket.',
      range: '7d',
      vars: ['region', { name: 'bucket', tag: 'bucketname' }],
      varMetric: 'aws.s3.bucket_size_bytes',
      rows: [
        row(
          3,
          qv('Largest bucket', `max:aws.s3.bucket_size_bytes${F}`, { reducer: 'max', unit: 'byte' }),
          qv('Requests', `sum:aws.s3.all_requests${F}`, { reducer: 'sum', precision: 0, sparkline: true }),
          qv('5xx errors', `sum:aws.s3.5xx_errors${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 50 }),
          qv('First-byte latency', `avg:aws.s3.first_byte_latency${F}`, { unit: 'millisecond', warn: 200, crit: 1000 }),
        ),
        row(
          5,
          top('Buckets by size', `max:aws.s3.bucket_size_bytes${F} ${BY}`, { reducer: 'max', unit: 'byte' }),
          top('Buckets by object count', `max:aws.s3.number_of_objects${F} ${BY}`, { reducer: 'max', unit: 'object' }),
          ts('Bucket size', `max:aws.s3.bucket_size_bytes${F} ${BY}`, { unit: 'byte', w: 4 }),
        ),
        row(
          5,
          ts('Requests by type', [`sum:aws.s3.get_requests${F}`, `sum:aws.s3.put_requests${F}`, `sum:aws.s3.all_requests${F}`], { display: 'bars', stacked: false }),
          ts('Errors', [`sum:aws.s3.4xx_errors${F}`, `sum:aws.s3.5xx_errors${F}`], { display: 'bars' }),
        ),
        row(
          5,
          ts('Latency', [`avg:aws.s3.first_byte_latency${F}`, `avg:aws.s3.total_request_latency${F}`], { unit: 'millisecond', w: 4 }),
          ts('Bytes transferred', [`sum:aws.s3.bytes_downloaded${F}.as_rate()`, `sum:aws.s3.bytes_uploaded${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          monitorSummary('aws-s3', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('5xx-errors', 'S3 bucket is returning 5xx errors', `sum:aws.s3.5xx_errors{*} ${BY}`, {
      critical: 50,
      warning: 5,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      description: '5xx responses in 15 minutes, per bucket (needs request metrics).',
      message: msg('S3 bucket {{group.bucketname}} returned {{value}} 5xx errors in 15 minutes.', 'S3 answers 503 Slow Down when a prefix gets too many requests: spread keys across prefixes and retry with backoff.'),
    }),
    formulaMonitor('4xx-rate', 'S3 bucket 4xx rate is high', [`sum:aws.s3.4xx_errors{*} ${BY}`, `sum:aws.s3.all_requests{*} ${BY}`], 'a / b * 100', {
      critical: 25,
      warning: 10,
      window: 1800,
      recommended: false,
      multiAlert: true,
      description: 'Share of requests rejected with a 4xx (missing keys, denied access) over 30 minutes.',
      message: msg('{{value}}% of requests to {{group.bucketname}} got a 4xx.', 'Look for a changed bucket policy, expired credentials or clients asking for keys that do not exist.'),
    }),
    metricMonitor('latency', 'S3 first-byte latency is high', `avg:aws.s3.first_byte_latency{*} ${BY}`, {
      critical: 1000,
      warning: 300,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Average time to first byte over 15 minutes, in milliseconds.',
      message: msg('S3 bucket {{group.bucketname}} takes {{value}} ms to the first byte.', 'Large objects, cross-region access or request throttling slow S3 down.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: ['aws.s3.'] },
  },
});
