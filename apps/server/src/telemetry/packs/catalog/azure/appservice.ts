import { board, cloudGuide, definePack, dist, formulaMonitor, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{resource_group:$resource_group,name:$app}';
const BY = 'by {name}';
const M = 'azure.app_services';

export default definePack({
  id: 'azure-appservice',
  name: 'Azure App Service',
  version: '1.0.0',
  category: 'azure',
  description: 'Requests, 5xx rate, response time, health check status, memory, CPU time and request queue for App Service web apps, plus HTTP and application logs.',
  overview: `Every App Service web app on one board: requests by status class, the 5xx error rate, response time, the health check status, memory working set, CPU time, requests waiting in the application queue, connections and bandwidth.

With the diagnostic settings streamed to Opsvorn, the HTTP, console, application and platform logs arrive with source azure.web and the app name as service. HTTP logs carry the standard http.* attributes, so they facet like any web server log.`,
  logo: { monogram: 'APP', color: '#0078D4' },
  keywords: ['azure', 'microsoft', 'app service', 'web apps', 'paas', 'http', 'azure monitor'],
  links: [
    { label: 'Supported metrics for App Service', url: 'https://learn.microsoft.com/azure/azure-monitor/reference/supported-metrics/microsoft-web-sites-metrics' },
    { label: 'App Service diagnostic logs', url: 'https://learn.microsoft.com/azure/app-service/troubleshoot-diagnostic-logs' },
  ],
  metrics: [
    dist(`${M}.requests`, 'request', 'Requests served.', undefined, true),
    dist(`${M}.http2xx`, 'request', 'Requests answered with a 2xx.'),
    dist(`${M}.http4xx`, 'request', 'Requests answered with a 4xx.'),
    dist(`${M}.http5xx`, 'request', 'Requests answered with a 5xx.'),
    dist(`${M}.response_time`, 'second', 'Time to serve requests.'),
    dist(`${M}.health_check_status`, 'percent', 'Share of instances passing the health check.'),
    dist(`${M}.memory_working_set`, 'byte', 'Memory used by the app.'),
    dist(`${M}.cpu_time`, 'second', 'CPU time used by the app.'),
    dist(`${M}.requests_in_application_queue`, 'request', 'Requests waiting in the application queue.'),
    dist(`${M}.connections`, 'connection', 'Sockets open in the sandbox.'),
    dist(`${M}.bytes_received`, 'byte', 'Incoming bandwidth.'),
    dist(`${M}.bytes_sent`, 'byte', 'Outgoing bandwidth.'),
  ],
  sources: [
    cloudGuide({
      provider: 'azure',
      service: 'App Service',
      namespace: 'Microsoft.Web/sites',
      extra: 'Add a diagnostic setting on each app that streams AppServiceHTTPLogs, AppServiceConsoleLogs, AppServiceAppLogs and AppServicePlatformLogs to the Opsvorn Event Hub. Logs arrive with source azure.web and the app name as service. For traces, add the OpenTelemetry SDK to the app.',
    }),
  ],
  dashboards: [
    board({
      title: 'Azure App Service overview',
      description: 'Traffic, errors, latency and resources of App Service web apps.',
      vars: ['resource_group', { name: 'app', tag: 'name' }],
      varMetric: `${M}.requests`,
      rows: [
        row(
          3,
          qv('Requests per second', `sum:${M}.requests${F}.as_rate()`, { unit: 'request/second', sparkline: true }),
          qv('5xx error rate', [`sum:${M}.http5xx${F}`, `sum:${M}.requests${F}`], { formula: 'a / b * 100', unit: 'percent', warn: 1, crit: 5 }),
          qv('Average response time', `avg:${M}.response_time${F}`, { unit: 'second', warn: 1, crit: 3 }),
          qv('Health check', `min:${M}.health_check_status${F}`, { reducer: 'last', unit: 'percent', precision: 0, warn: 100, crit: 50, below: true }),
        ),
        row(
          5,
          ts('Requests by status class', [`sum:${M}.http2xx${F}`, `sum:${M}.http4xx${F}`, `sum:${M}.http5xx${F}`], { display: 'bars', stacked: true }),
          ts('Response time by app', `avg:${M}.response_time${F} ${BY}`, { unit: 'second' }),
        ),
        row(
          5,
          ts('Memory working set by app', `avg:${M}.memory_working_set${F} ${BY}`, { unit: 'byte', w: 4 }),
          ts('CPU (cores used)', `sum:${M}.cpu_time${F} ${BY}.as_rate()`, { unit: 'core', w: 4 }),
          ts('Requests in the application queue', `avg:${M}.requests_in_application_queue${F} ${BY}`, { w: 4 }),
        ),
        row(
          5,
          ts('Bandwidth', [`sum:${M}.bytes_received${F}.as_rate()`, `sum:${M}.bytes_sent${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Connections by app', `avg:${M}.connections${F} ${BY}`, { w: 4 }),
          monitorSummary('azure-appservice', { w: 4 }),
        ),
        row(
          6,
          top('Most 5xx', `sum:${M}.http5xx${F} ${BY}`, { reducer: 'sum' }),
          logStream('source:azure.web service:$app', { title: 'HTTP and application logs', columns: ['service', 'host', 'http.status_code', 'http.url'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('error-rate', 'App Service 5xx error rate is high', [`sum:${M}.http5xx{*} ${BY}`, `sum:${M}.requests{*} ${BY}`], 'a / b * 100', {
      critical: 5,
      warning: 1,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'Share of requests answered with a 5xx over 15 minutes.',
      message: msg('{{value}}% of requests to App Service app {{group.name}} failed with a 5xx.', 'Check the application logs for exceptions and the latest deployment; swap the deployment slot back if the errors started with a release.'),
    }),
    metricMonitor('response-time', 'App Service response time is high', `avg:${M}.response_time{*} ${BY}`, {
      critical: 3,
      warning: 1,
      window: 900,
      multiAlert: true,
      description: 'Average response time over 15 minutes, in seconds.',
      message: msg('App Service app {{group.name}} has averaged {{value}} s per request for 15 minutes.', 'Look for slow dependencies in APM, CPU or memory pressure on the plan, and requests piling up in the application queue.'),
    }),
    metricMonitor('health-check', 'App Service instances fail their health check', `min:${M}.health_check_status{*} ${BY}`, {
      critical: 50,
      warning: 100,
      comparator: '<',
      window: 600,
      aggregation: 'avg',
      recommended: false,
      multiAlert: true,
      description: 'Share of instances passing the health check path. Needs the health check feature turned on for the app.',
      message: msg('Only {{value}}% of the instances of {{group.name}} pass their health check.', 'Unhealthy instances are taken out of the load balancer and replaced after an hour; check the health endpoint and the instance logs.'),
    }),
    metricMonitor('request-queue', 'App Service requests are queueing', `avg:${M}.requests_in_application_queue{*} ${BY}`, {
      critical: 50,
      warning: 10,
      window: 600,
      recommended: false,
      multiAlert: true,
      description: 'Requests waiting for a worker thread; the app is saturated.',
      message: msg('{{value}} requests are waiting in the application queue of {{group.name}}.', 'Scale out the App Service plan, or find what is blocking the worker threads.'),
    }),
  ],
  detection: {
    cloud: 'azure',
    metricPrefixes: { datadog: ['azure.app_services.'] },
    logSources: ['azure.web'],
  },
});
