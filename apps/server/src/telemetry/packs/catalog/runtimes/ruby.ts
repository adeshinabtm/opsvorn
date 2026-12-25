import { board, count, definePack, dist, fileLogsGuides, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, table, top, tracerGuide, ts } from '../../build';
import { httpStatus } from '../web/_http';

const J = '{job:$service}';

export default definePack({
  id: 'ruby',
  name: 'Ruby',
  version: '1.0.0',
  category: 'runtimes',
  canonical: 'prometheus',
  description: 'Ruby heap slots, GC and allocations, Puma workers, threads and request backlog, Sidekiq queue latency, backlog and failures, plus Rails request logs with status codes, durations and exceptions.',
  overview: `Ruby apps queue up in front of Puma, fall behind in Sidekiq or bloat the heap. This pack shows live and free heap slots, major and minor GCs and allocations per process type, Puma's request backlog against free thread capacity, Sidekiq queue latency and backlog with job and failure rates, and parses Ruby Logger and Rails request logs into status codes, durations, controllers and exception classes.

It reads the prometheus_exporter gem (the de facto Rails exporter) and Datadog runtime metrics; services traced with OpenTelemetry or ddtrace are detected from their traces.`,
  logo: { monogram: 'Rb', color: '#CC342D' },
  keywords: ['ruby', 'rails', 'ruby on rails', 'puma', 'sidekiq', 'unicorn', 'gc', 'runtime', 'prometheus_exporter'],
  links: [{ label: 'prometheus_exporter', url: 'https://github.com/discourse/prometheus_exporter' }],
  tagMap: { datadog: { job: 'service', instance: 'host' } },
  metrics: [
    gauge('ruby_heap_live_slots', 'slot', 'Live object slots on the Ruby heap.', { datadog: 'runtime.ruby.gc.heap_live_slots' }, true),
    gauge('ruby_heap_free_slots', 'slot', 'Free object slots on the Ruby heap.', { datadog: 'runtime.ruby.gc.heap_free_slots' }),
    gauge('ruby_rss', 'byte', 'Resident memory of the process.', {}),
    count('ruby_major_gc_ops_total', 'collection', 'Major GCs.', {}),
    count('ruby_minor_gc_ops_total', 'collection', 'Minor GCs.', {}),
    count('ruby_allocated_objects_total', 'object', 'Objects allocated.', {}),
    gauge('ruby_puma_request_backlog', 'request', 'Requests waiting for a Puma thread.', {}),
    gauge('ruby_puma_running_threads', 'thread', 'Puma threads spawned.', {}),
    gauge('ruby_puma_thread_pool_capacity', 'thread', 'Puma threads free to take a request.', {}),
    gauge('ruby_puma_max_threads', 'thread', 'Puma max threads.', {}),
    gauge('ruby_puma_workers', 'process', 'Puma workers configured.', {}),
    gauge('ruby_puma_booted_workers', 'process', 'Puma workers booted.', {}),
    gauge('ruby_sidekiq_queue_latency_seconds', 'second', 'Age of the oldest job in each Sidekiq queue.', {}),
    gauge('ruby_sidekiq_queue_backlog', 'job', 'Jobs waiting in each Sidekiq queue.', {}),
    count('ruby_sidekiq_jobs_total', 'job', 'Sidekiq jobs run.', {}),
    count('ruby_sidekiq_failed_jobs_total', 'job', 'Sidekiq jobs that raised.', {}),
    dist('ruby_http_request_duration_seconds', 'second', 'Rails request duration (prometheus_exporter middleware).', {}),
    count('ruby_http_requests_total', 'request', 'Rails requests by controller, action and status.', {}),
  ],
  sources: [
    promGuide({
      exporter: 'prometheus_exporter',
      port: 9394,
      job: 'checkout',
      host: 'checkout',
      run: `bundle add prometheus_exporter
bundle exec prometheus_exporter --bind 0.0.0.0 &
# config/initializers/prometheus.rb
#   require "prometheus_exporter/middleware"
#   Rails.application.middleware.unshift PrometheusExporter::Middleware
#   PrometheusExporter::Instrumentation::Process.start(type: "web")
#   PrometheusExporter::Instrumentation::Puma.start      # in puma.rb after_worker_boot
#   PrometheusExporter::Instrumentation::Sidekiq...      # see the gem's README`,
      intro: "The gem's collector process listens on :9394; the app, Puma and Sidekiq push to it. The scrape job name becomes the pack's service.",
    }),
    tracerGuide({ library: 'ddtrace (datadog gem)', run: 'bundle exec puma -C config/puma.rb' }),
    ...fileLogsGuides({ source: 'ruby', paths: ['/app/log/production.log'], service: 'checkout', multiline: '^[A-Z], \\[' }),
  ],
  logs: [
    {
      source: 'ruby',
      title: 'Ruby Logger and Rails',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: ['[A-Z], \\[%{TIMESTAMP_ISO8601:date} #%{INT:pid:int}\\]\\s+(?<level>[A-Z]+) -- %{DATA:logger.name}: (?:\\[(?<rails__request_id>[0-9a-f-]{8,})\\] )?%{GREEDYDATA:msg}'],
        },
        {
          type: 'grok',
          name: 'Rails request',
          source: 'msg',
          partial: true,
          rules: [
            '^Completed %{INT:http.status_code:int} .*? in %{NUMBER:duration_ms:float}ms',
            '^Started %{WORD:http.method} "%{DATA:http.url}" for %{IPORHOST:network.client.ip}',
            '^Processing by (?<rails__controller>[\\w:]+)#(?<rails__action>\\w+)',
            '^(?<error__kind>(?:[A-Z]\\w*::)*[A-Z]\\w*) \\((?<error__message>[^\\n]*)\\):?\\s*(?:\\n|$)',
          ],
        },
        { type: 'category', name: 'Event', target: 'ruby.event', rules: [{ query: '@error.kind:*', value: 'exception' }] },
        ...httpStatus(),
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        'I, [2024-05-01T12:00:01.123456 #4211]  INFO -- : [8f2c1a90-4b1e-4c3e-9d7a-2f1e0c9b8a77] Started GET "/orders/42" for 10.0.0.7 at 2024-05-01 12:00:01 +0000',
        'I, [2024-05-01T12:00:01.130000 #4211]  INFO -- : [8f2c1a90-4b1e-4c3e-9d7a-2f1e0c9b8a77] Processing by OrdersController#show as JSON',
        'I, [2024-05-01T12:00:01.312000 #4211]  INFO -- : [8f2c1a90-4b1e-4c3e-9d7a-2f1e0c9b8a77] Completed 500 Internal Server Error in 182ms (ActiveRecord: 12.4ms | Allocations: 9120)',
        'F, [2024-05-01T12:00:01.313000 #4211] FATAL -- : [8f2c1a90-4b1e-4c3e-9d7a-2f1e0c9b8a77] ActiveRecord::ConnectionTimeoutError (could not obtain a connection from the pool within 5.000 seconds):\n  app/controllers/orders_controller.rb:12:in `show\'',
        'W, [2024-05-01T12:00:02.000000 #77]  WARN -- sidekiq: Job OrdersSyncJob took 31.2s',
      ],
      expect: {
        '0': { status: 'info', '@http.method': 'GET', '@http.url': '/orders/42', '@rails.request_id': '8f2c1a90-4b1e-4c3e-9d7a-2f1e0c9b8a77', '@pid': 4211 },
        '1': { '@rails.controller': 'OrdersController', '@rails.action': 'show' },
        '2': { status: 'error', '@http.status_code': 500, '@duration_ms': 182 },
        '3': { status: 'critical', '@error.kind': 'ActiveRecord::ConnectionTimeoutError', '@ruby.event': 'exception' },
        '4': { status: 'warn', '@logger.name': 'sidekiq', message: 'Job OrdersSyncJob took 31.2s' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Ruby, Puma and Sidekiq',
      description: 'Heap and GC, Puma capacity and Sidekiq queues per service.',
      vars: [{ name: 'service', tag: 'job' }],
      varMetric: 'ruby_heap_live_slots',
      rows: [
        row(
          3,
          qv('Puma backlog', `sum:ruby_puma_request_backlog${J}`, { unit: 'request', warn: 1, crit: 20 }),
          qv('Free Puma threads', `sum:ruby_puma_thread_pool_capacity${J}`, { unit: 'thread', below: true, warn: 2, crit: 0 }),
          qv('Oldest Sidekiq job', `max:ruby_sidekiq_queue_latency_seconds${J}`, { unit: 'second', warn: 60, crit: 300 }),
          qv('Failed jobs', `sum:ruby_sidekiq_failed_jobs_total${J}.as_count()`, { unit: 'job', reducer: 'sum' }),
        ),
        row(
          5,
          ts('Puma backlog and free threads', [`sum:ruby_puma_request_backlog${J}`, `sum:ruby_puma_thread_pool_capacity${J}`], { unit: 'request' }),
          ts('Sidekiq queue latency', `max:ruby_sidekiq_queue_latency_seconds${J} by {queue}`, { unit: 'second', markers: [{ value: 300, label: '5 min', color: 'red' }] }),
        ),
        row(
          5,
          ts('Heap slots', [`sum:ruby_heap_live_slots${J}`, `sum:ruby_heap_free_slots${J}`], { unit: 'slot', display: 'area', w: 4 }),
          ts('GC runs', [`sum:ruby_major_gc_ops_total${J}.as_rate()`, `sum:ruby_minor_gc_ops_total${J}.as_rate()`], { unit: 'collection/second', display: 'bars', w: 4 }),
          ts('Memory by process type', `max:ruby_rss${J} by {type}`, { unit: 'byte', w: 4 }),
        ),
        row(
          5,
          ts('Sidekiq jobs and failures', [`sum:ruby_sidekiq_jobs_total${J}.as_rate()`, `sum:ruby_sidekiq_failed_jobs_total${J}.as_rate()`], { unit: 'job/second', w: 4 }),
          table('Sidekiq queues', [`max:ruby_sidekiq_queue_backlog${J} by {queue}`, `max:ruby_sidekiq_queue_latency_seconds${J} by {queue}`], { aliases: ['Backlog', 'Latency'], w: 4 }),
          monitorSummary('ruby', { w: 4 }),
        ),
        row(
          6,
          top('Slowest actions (logs)', lq('source:ruby @duration_ms:* service:$service', { groupBy: ['@rails.controller'], agg: 'p95', field: 'duration_ms', limit: 10 }), { unit: 'millisecond', w: 4 }),
          logStream('source:ruby status:(error OR critical) service:$service', { title: 'Rails errors', columns: ['service', 'http.status_code', 'error.kind'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('puma-backlog', 'Puma requests are queuing', 'avg:ruby_puma_request_backlog{*} by {job,instance}', {
      critical: 20,
      warning: 5,
      multiAlert: true,
      severity: 'high',
      description: 'Requests waiting for a free Puma thread, averaged over 5 minutes.',
      message: msg('{{group.job}} on {{group.instance}} has {{value}} requests waiting for a Puma thread.', 'Add workers or threads, or find the slow endpoint holding threads.'),
    }),
    metricMonitor('sidekiq-latency', 'Sidekiq queue is falling behind', 'max:ruby_sidekiq_queue_latency_seconds{*} by {queue}', {
      critical: 300,
      warning: 60,
      multiAlert: true,
      description: 'Age of the oldest job per queue.',
      message: msg('Sidekiq queue {{group.queue}} is {{value}} s behind.', 'Scale the workers for this queue, or look for a job flood or a stuck dependency.'),
    }),
    metricMonitor('sidekiq-failures', 'Sidekiq jobs are failing', 'sum:ruby_sidekiq_failed_jobs_total{*} by {job}.as_count()', {
      critical: 50,
      warning: 10,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Failed Sidekiq jobs per service over 5 minutes.',
      message: msg('{{value}} Sidekiq jobs of {{group.job}} failed in 5 minutes.'),
    }),
    logMonitor('rails-5xx', 'Rails is returning 5xx', 'source:ruby @http.status_code:>=500', {
      critical: 50,
      warning: 10,
      groupBy: ['service'],
      recommended: false,
      description: 'Completed requests with a 5xx status per service over 5 minutes.',
      message: msg('{{group.service}} returned {{value}} 5xx responses.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['ruby_'], datadog: ['runtime.ruby.'] },
    languages: ['ruby'],
    logSources: ['ruby', 'rails'],
  },
});
