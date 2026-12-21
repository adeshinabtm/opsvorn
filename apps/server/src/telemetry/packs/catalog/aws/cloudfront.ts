import { board, cloudGuide, definePack, dist, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{distributionid:$distribution}';
const BY = 'by {distributionid}';
const M = 'aws.cloudfront';

export default definePack({
  id: 'aws-cloudfront',
  name: 'Amazon CloudFront',
  version: '1.0.0',
  category: 'aws',
  description: 'Requests, error rates, cache hit rate, origin latency and bytes served for CloudFront distributions.',
  overview: `Edge traffic for every distribution: requests, bytes downloaded and uploaded, total, 4xx and 5xx error rates, plus the cache hit rate and origin latency once additional metrics are turned on.

CloudFront reports its metrics in us-east-1 whatever the distribution's audience.`,
  logo: { monogram: 'CF', color: '#8C4FFF' },
  keywords: ['aws', 'amazon', 'cloudfront', 'cdn', 'edge', 'cache', 'cloudwatch'],
  links: [{ label: 'CloudFront CloudWatch metrics', url: 'https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/viewing-cloudfront-metrics.html' }],
  metrics: [
    dist(`${M}.requests`, 'request', 'Viewer requests for all HTTP methods.', undefined, true),
    dist(`${M}.bytes_downloaded`, 'byte', 'Bytes downloaded by viewers.'),
    dist(`${M}.bytes_uploaded`, 'byte', 'Bytes uploaded by viewers (POST, PUT).'),
    dist(`${M}.total_error_rate`, 'percent', 'Requests answered with a 4xx or 5xx.'),
    dist(`${M}.4xx_error_rate`, 'percent', 'Requests answered with a 4xx.'),
    dist(`${M}.5xx_error_rate`, 'percent', 'Requests answered with a 5xx.'),
    dist(`${M}.cache_hit_rate`, 'percent', 'Requests served from the cache (additional metrics).'),
    dist(`${M}.origin_latency`, 'millisecond', 'Time to the first byte from the origin on cache misses (additional metrics).'),
  ],
  sources: [
    cloudGuide({
      provider: 'aws',
      service: 'CloudFront',
      namespace: 'AWS/CloudFront',
      extra: 'Stream or poll us-east-1: CloudFront publishes its metrics there. Turn on additional metrics on a distribution to get the cache hit rate and origin latency.',
    }),
  ],
  dashboards: [
    board({
      title: 'Amazon CloudFront overview',
      description: 'Traffic, errors and caching for every CloudFront distribution.',
      vars: [{ name: 'distribution', tag: 'distributionid' }],
      varMetric: `${M}.requests`,
      rows: [
        row(
          3,
          qv('Requests', `sum:${M}.requests${F}`, { reducer: 'sum', precision: 0, sparkline: true }),
          qv('Error rate', `avg:${M}.total_error_rate${F}`, { unit: 'percent', warn: 1, crit: 5 }),
          qv('5xx error rate', `avg:${M}.5xx_error_rate${F}`, { unit: 'percent', warn: 0.5, crit: 2 }),
          qv('Cache hit rate', `avg:${M}.cache_hit_rate${F}`, { unit: 'percent', warn: 80, crit: 50, below: true }),
        ),
        row(
          5,
          ts('Requests by distribution', `sum:${M}.requests${F} ${BY}`, { display: 'bars' }),
          ts('Error rates', [`avg:${M}.4xx_error_rate${F}`, `avg:${M}.5xx_error_rate${F}`], { unit: 'percent' }),
        ),
        row(
          5,
          ts('Bytes served', [`sum:${M}.bytes_downloaded${F}.as_rate()`, `sum:${M}.bytes_uploaded${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Cache hit rate', `avg:${M}.cache_hit_rate${F} ${BY}`, { unit: 'percent', w: 4 }),
          ts('Origin latency', [`avg:${M}.origin_latency${F}`, `max:${M}.origin_latency${F}`], { unit: 'millisecond', w: 4 }),
        ),
        row(
          5,
          top('Busiest distributions', `sum:${M}.requests${F} ${BY}`, { reducer: 'sum' }),
          top('Highest 5xx rate', `avg:${M}.5xx_error_rate${F} ${BY}`, { unit: 'percent' }),
          monitorSummary('aws-cloudfront', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('5xx-rate', 'CloudFront 5xx error rate is high', `avg:${M}.5xx_error_rate{*} ${BY}`, {
      critical: 5,
      warning: 1,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'Share of requests answered with a 5xx over 15 minutes.',
      message: msg('{{value}}% of requests to distribution {{group.distributionid}} got a 5xx.', 'CloudFront returns 502 and 504 when the origin is down, slow or rejects the TLS handshake: check the origin first.'),
    }),
    metricMonitor('cache-hit-rate', 'CloudFront cache hit rate dropped', `avg:${M}.cache_hit_rate{*} ${BY}`, {
      critical: 50,
      warning: 70,
      comparator: '<',
      window: 1800,
      recommended: false,
      multiAlert: true,
      description: 'Less than half of requests served from the cache over 30 minutes (needs additional metrics).',
      message: msg('Distribution {{group.distributionid}} serves only {{value}}% of requests from cache.', 'A cache policy change, new query strings or cookies in the cache key, or a cache invalidation send more traffic to the origin.'),
    }),
    metricMonitor('origin-latency', 'CloudFront origin is slow', `avg:${M}.origin_latency{*} ${BY}`, {
      critical: 2000,
      warning: 1000,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Average origin first-byte latency on cache misses over 15 minutes (needs additional metrics).',
      message: msg('The origin of distribution {{group.distributionid}} takes {{value}} ms to answer.', 'Check the origin service latency and capacity.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: [`${M}.`] },
  },
});
