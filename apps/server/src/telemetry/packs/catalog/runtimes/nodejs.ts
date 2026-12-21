import { board, definePack, dist, formulaMonitor, gauge, gg, metricMonitor, monitorSummary, msg, promGuide, qv, row, sdkGuide, shared, table, tracerGuide, ts } from '../../build';

const S = '{service:$service}';

export default definePack({
  id: 'nodejs',
  name: 'Node.js',
  version: '1.0.0',
  category: 'runtimes',
  canonical: 'otel',
  description: 'Event-loop delay and utilization, V8 heap against its limit, garbage-collection pauses, CPU and memory for every Node.js service.',
  overview: `A blocked event loop is the most common reason a Node.js service turns slow without using much CPU. This pack charts event-loop delay (p99) and utilization per service next to the V8 heap and its limit, GC pause times by kind, process CPU and resident memory, so a slow endpoint can be traced to a synchronous hot path, a leak or GC pressure.

Services instrumented with OpenTelemetry are detected from their traces; metrics also map from prom-client's default metrics and Datadog's runtime metrics.`,
  logo: { monogram: 'N', color: '#5FA04E' },
  keywords: ['nodejs', 'node', 'javascript', 'typescript', 'v8', 'event loop', 'express', 'nestjs', 'runtime'],
  links: [{ label: 'OpenTelemetry Node.js runtime metrics', url: 'https://opentelemetry.io/docs/specs/semconv/runtime/v8js-metrics/' }],
  tagMap: { prometheus: { service: 'job', host: 'instance', 'v8js.gc.type': 'kind' } },
  metrics: [
    gauge('nodejs.eventloop.delay.p99', 'second', 'Event-loop delay, 99th percentile.', { prometheus: 'nodejs_eventloop_lag_p99_seconds', datadog: gg('runtime.node.event_loop.delay.95percentile', undefined, 1e-9) }, true),
    gauge('nodejs.eventloop.utilization', 'fraction', 'Share of time the event loop was busy.', { datadog: 'runtime.node.event_loop.utilization' }),
    gauge('v8js.memory.heap.used', 'byte', 'V8 heap in use (per heap space).', { prometheus: 'nodejs_heap_size_used_bytes', datadog: 'runtime.node.heap.used_heap_size' }),
    gauge('v8js.memory.heap.limit', 'byte', 'V8 heap limit (per heap space).', { datadog: 'runtime.node.heap.heap_size_limit' }),
    dist('v8js.gc.duration', 'second', 'Garbage-collection pauses, by kind (major, minor, incremental, weakcb).', { prometheus: 'nodejs_gc_duration_seconds' }),
    shared(gauge('process.memory.usage', 'byte', 'Resident memory of the process.', { prometheus: 'process_resident_memory_bytes', datadog: 'runtime.node.mem.rss' })),
    shared(gauge('process.cpu.utilization', 'fraction', 'CPU used by the process.', { datadog: gg('runtime.node.cpu.total', undefined, 0.01) })),
  ],
  sources: [
    sdkGuide({
      runtime: 'Node.js',
      install: {
        language: 'bash',
        code: `npm install @opentelemetry/auto-instrumentations-node @opentelemetry/instrumentation-runtime-node
export NODE_OPTIONS="--require @opentelemetry/auto-instrumentations-node/register"
export OTEL_NODE_ENABLED_INSTRUMENTATIONS="http,express,pg,redis,runtime-node"`,
      },
      intro: 'The auto-instrumentation package registers tracing, logs and, with runtime-node enabled, event-loop, heap and GC metrics.',
    }),
    promGuide({
      exporter: 'prom-client',
      port: 9464,
      job: 'web',
      host: 'web',
      intro: "Call collectDefaultMetrics() from prom-client and serve register.metrics() on /metrics; the job label becomes the pack's service.",
    }),
    tracerGuide({ library: 'dd-trace-js', run: 'node --require dd-trace/init server.js' }),
  ],
  dashboards: [
    board({
      title: 'Node.js runtime',
      description: 'Event loop, heap, GC and process resources per service.',
      vars: ['service'],
      varMetric: 'nodejs.eventloop.delay.p99',
      rows: [
        row(
          3,
          qv('Event-loop delay p99', `max:nodejs.eventloop.delay.p99${S}`, { unit: 'second', precision: 3, warn: 0.1, crit: 0.5 }),
          qv('Event-loop utilization', `avg:nodejs.eventloop.utilization${S}`, { unit: 'fraction', warn: 0.7, crit: 0.9 }),
          qv('Heap used', `sum:v8js.memory.heap.used${S}`, { unit: 'byte' }),
          qv('Resident memory', `sum:process.memory.usage${S}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('Event-loop delay p99 by service', `max:nodejs.eventloop.delay.p99${S} by {service}`, { unit: 'second', markers: [{ value: 0.1, label: '100 ms', color: 'amber' }] }),
          ts('Heap used by service', `sum:v8js.memory.heap.used${S} by {service}`, { unit: 'byte', display: 'area' }),
        ),
        row(
          5,
          ts('GC pause p95 by kind', `p95:v8js.gc.duration${S} by {v8js.gc.type}`, { unit: 'second' }),
          ts('Process CPU by service', `avg:process.cpu.utilization${S} by {service}`, { unit: 'fraction' }),
        ),
        row(
          5,
          table('Services', [`max:nodejs.eventloop.delay.p99${S} by {service}`, `sum:v8js.memory.heap.used${S} by {service}`, `sum:process.memory.usage${S} by {service}`], { aliases: ['Loop delay p99', 'Heap used', 'RSS'], w: 8 }),
          monitorSummary('nodejs', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('event-loop-delay', 'Node.js event loop is blocked', 'max:nodejs.eventloop.delay.p99{*} by {service}', {
      critical: 0.5,
      warning: 0.1,
      multiAlert: true,
      severity: 'high',
      description: 'p99 event-loop delay. Every request waits this long before its callbacks run.',
      message: msg('Event-loop delay p99 of {{group.service}} is {{value}} s.', 'Look for synchronous work (JSON on large payloads, crypto, regex) in a CPU profile.'),
    }),
    formulaMonitor('heap-limit', 'Node.js heap is close to its limit', ['sum:v8js.memory.heap.used{*} by {service,host}', 'sum:v8js.memory.heap.limit{*} by {service,host}'], 'a / b * 100', {
      critical: 90,
      warning: 80,
      multiAlert: true,
      recommended: false,
      description: 'V8 aborts with "JavaScript heap out of memory" at the limit.',
      message: msg('{{group.service}} on {{group.host}} uses {{value}}% of its heap limit.', 'Take a heap snapshot or raise --max-old-space-size.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['nodejs.', 'v8js.'], datadog: ['runtime.node.'], prometheus: ['nodejs_'] },
    languages: ['nodejs'],
  },
});
