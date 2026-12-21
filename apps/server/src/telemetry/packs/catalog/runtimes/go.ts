import { board, count, definePack, dist, formulaMonitor, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, sdkGuide, table, tracerGuide, ts } from '../../build';

const S = '{service:$service}';

export default definePack({
  id: 'go',
  name: 'Go',
  version: '1.0.0',
  category: 'runtimes',
  canonical: 'otel',
  description: 'Goroutines, heap and GC goal against GOMEMLIMIT, allocation rate, GC pauses and scheduler latency for every Go service, plus standard library, slog, logrus and zap logs with panics flagged.',
  overview: `A goroutine leak or a heap racing towards GOMEMLIMIT shows up in the runtime long before the OOM kill. This pack charts goroutines, runtime memory against the soft memory limit, the next-GC goal, allocation rate, GC pauses and scheduler latency per service, and parses the standard library logger, slog and logrus key-value output and zap's console format, marking panics and fatal errors.

It reads the OpenTelemetry contrib runtime instrumentation, client_golang's default Go collector and Datadog runtime metrics; services instrumented with OpenTelemetry are detected from their traces.`,
  logo: { monogram: 'Go', color: '#00ADD8' },
  keywords: ['go', 'golang', 'goroutine', 'gc', 'gomemlimit', 'slog', 'zap', 'logrus', 'runtime', 'panic'],
  links: [{ label: 'OpenTelemetry Go runtime metrics', url: 'https://opentelemetry.io/docs/specs/semconv/runtime/go-metrics/' }],
  tagMap: { prometheus: { service: 'job', host: 'instance' } },
  metrics: [
    gauge('go.goroutine.count', 'goroutine', 'Live goroutines.', { datadog: 'runtime.go.num_goroutine', prometheus: 'go_goroutines' }, true),
    gauge('go.memory.used', 'byte', 'Memory obtained from the OS by the Go runtime.', { datadog: 'runtime.go.mem_stats.sys', prometheus: 'go_memstats_sys_bytes' }),
    gauge('go.memory.gc.goal', 'byte', 'Heap size at which the next GC starts.', { datadog: 'runtime.go.mem_stats.next_gc', prometheus: 'go_memstats_next_gc_bytes' }),
    gauge('go.memory.limit', 'byte', 'Soft memory limit (GOMEMLIMIT).', { prometheus: 'go_gc_gomemlimit_bytes' }),
    count('go.memory.allocated', 'byte', 'Bytes allocated on the heap.', { prometheus: 'go_memstats_alloc_bytes_total' }),
    count('go.memory.allocations', 'allocation', 'Heap objects allocated.', { prometheus: 'go_memstats_mallocs_total' }),
    gauge('go.processor.limit', 'thread', 'GOMAXPROCS.', { prometheus: 'go_sched_gomaxprocs_threads' }),
    dist('go.schedule.duration', 'second', 'Time goroutines wait runnable before running.', { prometheus: 'go_sched_latencies_seconds' }),
    dist('process.runtime.go.gc.pause_ns', 'nanosecond', 'Stop-the-world GC pauses (from the older OpenTelemetry runtime instrumentation).', { prometheus: { name: 'go_gc_duration_seconds', scale: 1e9 } }),
  ],
  sources: [
    sdkGuide({
      runtime: 'Go',
      install: {
        language: 'go',
        code: `// go get go.opentelemetry.io/contrib/instrumentation/runtime go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp
exp, _ := otlpmetrichttp.New(ctx)
mp := metric.NewMeterProvider(metric.WithReader(metric.NewPeriodicReader(exp)))
otel.SetMeterProvider(mp)
_ = runtime.Start(runtime.WithMinimumReadMemStatsInterval(15 * time.Second))`,
      },
      intro: 'Go has no agent: register a meter provider with the OTLP exporter and start the runtime instrumentation in main(). Wrap handlers with otelhttp for traces.',
    }),
    promGuide({
      exporter: 'client_golang',
      port: 2112,
      job: 'checkout',
      host: 'checkout',
      intro: 'Serve promhttp.Handler() on /metrics; the default registry already includes the Go and process collectors.',
    }),
    tracerGuide({ library: 'dd-trace-go', run: './checkout', intro: 'Start the tracer with tracer.Start(tracer.WithRuntimeMetrics()) (or set DD_RUNTIME_METRICS_ENABLED); it sends runtime.go.* metrics to the Agent on :8125.' }),
  ],
  logs: [
    {
      source: 'go',
      title: 'Standard library, slog, logrus and zap',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{YEAR}/%{MONTHNUM}/%{MONTHDAY} %{TIME} %{GREEDYDATA:msg}',
            '%{TIMESTAMP_ISO8601:date}\\t%{LOGLEVEL:level}\\t(?:(?<logger__caller>[^\\s:]+\\.go:\\d+)\\t)?%{DATA:msg}(?:\\t%{GREEDYDATA:fields:json})?',
            '(?:panic|fatal error): (?<error__message>[^\\n]*)\\n.*',
          ],
        },
        { type: 'kv', name: 'Key-value fields (slog, logrus)', filter: 'level msg', override: false },
        {
          type: 'category',
          name: 'Event',
          target: 'go.event',
          rules: [{ query: '@error.message:* goroutine', value: 'panic' }],
        },
        { type: 'category', name: 'Panic level', target: 'level', filter: '@go.event:panic', rules: [{ query: '*', value: 'critical' }] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        'time=2024-05-01T12:00:01.123Z level=WARN msg="slow query" db=orders duration=1.24',
        '2024/05/01 12:00:02 listening on :8080',
        '2024-05-01T12:00:03.000Z\tERROR\tpayments/charge.go:88\tcharge failed\t{"order": 8812, "error": "context deadline exceeded"}',
        'panic: runtime error: invalid memory address or nil pointer dereference\n[signal SIGSEGV: segmentation violation code=0x1 addr=0x0 pc=0x6f2c1a]\n\ngoroutine 42 [running]:\nmain.(*Server).charge(0x0)\n\t/app/server.go:88 +0x1a',
      ],
      expect: {
        '0': { status: 'warn', message: 'slow query', '@db': 'orders', '@duration': 1.24 },
        '1': { status: 'info', message: 'listening on :8080' },
        '2': { status: 'error', message: 'charge failed', '@logger.caller': 'payments/charge.go:88', '@fields.order': 8812 },
        '3': { status: 'critical', '@go.event': 'panic', '@error.message': 'runtime error: invalid memory address or nil pointer dereference' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Go runtime',
      description: 'Goroutines, memory, GC and scheduling per service.',
      vars: ['service'],
      varMetric: 'go.goroutine.count',
      rows: [
        row(
          3,
          qv('Goroutines', `sum:go.goroutine.count${S}`, { unit: 'goroutine', warn: 2000, crit: 10000 }),
          qv('Runtime memory', `sum:go.memory.used${S}`, { unit: 'byte' }),
          qv('Allocation rate', `sum:go.memory.allocated${S}.as_rate()`, { unit: 'byte/second' }),
          qv('Panics (logs)', lq('source:go @go.event:panic service:$service'), { reducer: 'sum', warn: 1, crit: 1 }),
        ),
        row(
          5,
          ts('Goroutines by service', `max:go.goroutine.count${S} by {service}`, { unit: 'goroutine', markers: [{ value: 10000, label: 'leak?', color: 'red' }] }),
          ts('Memory, GC goal and limit', [`max:go.memory.used${S}`, `max:go.memory.gc.goal${S}`, `max:go.memory.limit${S}`], { unit: 'byte' }),
        ),
        row(
          5,
          ts('Allocation rate by service', `sum:go.memory.allocated${S} by {service}.as_rate()`, { unit: 'byte/second', w: 4 }),
          ts('GC pause p95', `p95:process.runtime.go.gc.pause_ns${S} by {service}`, { unit: 'nanosecond', w: 4 }),
          ts('Scheduler latency p99', `p99:go.schedule.duration${S} by {service}`, { unit: 'second', w: 4 }),
        ),
        row(
          5,
          table('Services', [`max:go.goroutine.count${S} by {service}`, `max:go.memory.used${S} by {service}`, `max:go.processor.limit${S} by {service}`], { aliases: ['Goroutines', 'Memory', 'GOMAXPROCS'], w: 8 }),
          monitorSummary('go', { w: 4 }),
        ),
        row(6, logStream('source:go status:(error OR critical) service:$service', { title: 'Go errors and panics', columns: ['service', 'logger.caller', 'error.message'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('goroutines', 'Goroutine count is leaking', 'max:go.goroutine.count{*} by {service}', {
      critical: 10000,
      warning: 2000,
      multiAlert: true,
      description: 'Goroutines per service; a count that only grows is a leak (blocked sends, missing context cancellation).',
      message: msg('{{group.service}} has {{value}} goroutines.', 'Grab /debug/pprof/goroutine?debug=1 to see where they are parked.'),
    }),
    logMonitor('panic', 'Go service panicked', 'source:go @go.event:panic', {
      critical: 0,
      groupBy: ['service'],
      severity: 'critical',
      description: 'Any panic or fatal error with a goroutine dump.',
      message: msg('{{group.service}} logged {{value}} panics.', 'The goroutine dump in the log names the crashing frame.'),
    }),
    formulaMonitor('memory-limit', 'Go memory is near GOMEMLIMIT', ['max:go.memory.used{*} by {service,host}', 'max:go.memory.limit{*} by {service,host}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'Runtime memory as a share of the soft limit; near it the GC runs continuously and CPU climbs.',
      message: msg('{{group.service}} on {{group.host}} uses {{value}}% of GOMEMLIMIT.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['go.', 'process.runtime.go.'], datadog: ['runtime.go.'], prometheus: ['go_'] },
    languages: ['go'],
    logSources: ['go'],
  },
});
