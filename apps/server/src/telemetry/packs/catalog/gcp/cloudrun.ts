import { board, cloudGuide, count, definePack, dist, formulaMonitor, gauge, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{project_id:$project,location:$location,service_name:$service}';
const BY = 'by {service_name}';
const M = 'gcp.run';

export default definePack({
  id: 'gcp-cloudrun',
  name: 'Google Cloud Run',
  version: '1.0.0',
  category: 'gcp',
  description: 'Requests, 5xx rate, latency percentiles, container CPU and memory, instances and startup latency for Cloud Run services.',
  overview: `Serverless containers at a glance: requests per second by response class, the 5xx error rate, latency percentiles, container CPU and memory utilization, active and idle instances, startup latency and billable instance time.

Cloud Run request and container logs arrive with the service name as the Opsvorn service, so the log stream and the APM views line up with the metrics.`,
  logo: { monogram: 'RUN', color: '#4285F4' },
  keywords: ['gcp', 'google cloud', 'cloud run', 'serverless', 'container', 'knative', 'cloud monitoring'],
  links: [{ label: 'Cloud Run metrics', url: 'https://cloud.google.com/run/docs/monitoring' }],
  metrics: [
    count(`${M}.request_count`, 'request', 'Requests served, by response code and class.', undefined, true),
    dist(`${M}.request_latencies`, 'millisecond', 'Time to serve requests.'),
    dist(`${M}.container.cpu.utilizations`, 'fraction', 'Container CPU utilization (0 to 1).'),
    dist(`${M}.container.memory.utilizations`, 'fraction', 'Container memory utilization against the limit (0 to 1).'),
    dist(`${M}.container.startup_latencies`, 'millisecond', 'Time to start a new container instance.'),
    gauge(`${M}.container.instance_count`, 'instance', 'Container instances, by state (active, idle).'),
    count(`${M}.container.billable_instance_time`, 'second', 'Billable time of the container instances.'),
  ],
  sources: [
    cloudGuide({
      provider: 'gcp',
      service: 'Cloud Run',
      namespace: 'run.googleapis.com',
      extra: 'Route the Cloud Run logs to the Pub/Sub log sink; request and container logs arrive with source gcp.cloud_run_revision and the Cloud Run service as service.',
    }),
  ],
  dashboards: [
    board({
      title: 'Google Cloud Run overview',
      description: 'Traffic, errors, latency and instances for Cloud Run services.',
      vars: [{ name: 'project', tag: 'project_id' }, 'location', { name: 'service', tag: 'service_name' }],
      varMetric: `${M}.request_count`,
      rows: [
        row(
          3,
          qv('Requests per second', `sum:${M}.request_count${F}.as_rate()`, { unit: 'request/second', sparkline: true }),
          qv('5xx error rate', [`sum:${M}.request_count{project_id:$project,location:$location,service_name:$service,response_code_class:5xx}`, `sum:${M}.request_count${F}`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('p95 latency', `p95:${M}.request_latencies${F}`, { unit: 'millisecond', warn: 1000, crit: 2000 }),
          qv('Instances', `sum:${M}.container.instance_count${F}`, { reducer: 'last', precision: 0, sparkline: true }),
        ),
        row(
          5,
          ts('Requests by response class', `sum:${M}.request_count${F} by {response_code_class}`, { display: 'bars', stacked: true }),
          ts('Latency percentiles', [`p50:${M}.request_latencies${F}`, `p95:${M}.request_latencies${F}`, `p99:${M}.request_latencies${F}`], { unit: 'millisecond' }),
        ),
        row(
          5,
          ts('Container CPU', [`p50:${M}.container.cpu.utilizations${F}`, `p99:${M}.container.cpu.utilizations${F}`], { unit: 'fraction', w: 4 }),
          ts('Container memory', [`p50:${M}.container.memory.utilizations${F}`, `p99:${M}.container.memory.utilizations${F}`], { unit: 'fraction', w: 4 }),
          ts('Instances by state', `sum:${M}.container.instance_count${F} by {state}`, { stacked: true, w: 4 }),
        ),
        row(
          5,
          top('Busiest services', `sum:${M}.request_count${F} ${BY}.as_rate()`, { unit: 'request/second' }),
          top('Slowest services (p95)', `p95:${M}.request_latencies${F} ${BY}`, { unit: 'millisecond' }),
          monitorSummary('gcp-cloudrun', { w: 4 }),
        ),
        row(
          6,
          ts('Startup latency (p95)', `p95:${M}.container.startup_latencies${F} ${BY}`, { unit: 'millisecond', w: 4 }),
          logStream('source:gcp.cloud_run_revision service:$service', { title: 'Service logs', columns: ['service', '@http.status_code', '@http.url'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('error-rate', 'Cloud Run 5xx error rate is high', [`sum:${M}.request_count{response_code_class:5xx} ${BY}`, `sum:${M}.request_count{*} ${BY}`], 'a / b * 100', {
      critical: 5,
      warning: 1,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'Share of requests answered with a 5xx over 15 minutes.',
      message: msg('{{value}}% of requests to Cloud Run service {{group.service_name}} failed with a 5xx.', 'Check the service logs for crashes and the latest revision; roll traffic back to the previous revision if the errors started with a deploy.'),
    }),
    formulaMonitor('memory', 'Cloud Run containers are close to their memory limit', [`p99:${M}.container.memory.utilizations{*} ${BY}`], 'a * 100', {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'p99 container memory against the limit. Instances over the limit are shut down mid-request.',
      message: msg('Containers of {{group.service_name}} reach {{value}}% of their memory limit.', 'Raise the memory limit, lower the concurrency, or find the leak.'),
    }),
    metricMonitor('latency', 'Cloud Run latency is high', `p95:${M}.request_latencies{*} ${BY}`, {
      critical: 2000,
      warning: 1000,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'p95 request latency over 15 minutes.',
      message: msg('p95 latency of Cloud Run service {{group.service_name}} is {{value}} ms.', 'Check cold starts (startup latency), the CPU allocation and slow downstream calls in APM.'),
    }),
  ],
  detection: {
    cloud: 'gcp',
    metricPrefixes: { datadog: ['gcp.run.'] },
    logSources: ['gcp.cloud_run_revision'],
  },
});
