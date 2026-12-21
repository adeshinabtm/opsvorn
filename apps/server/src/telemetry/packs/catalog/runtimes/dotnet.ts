import { board, count, definePack, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, sdkGuide, shared, table, top, tracerGuide, ts } from '../../build';
import { exceptionDetails } from './_java';

const S = '{service:$service}';

export default definePack({
  id: 'dotnet',
  name: '.NET',
  version: '1.0.0',
  category: 'runtimes',
  canonical: 'otel',
  description: 'GC collections and pause time by generation, heap sizes, thread-pool threads and queue, lock contention, exceptions and CPU for every .NET service, plus ASP.NET Core, Serilog and NLog logs with exception classes.',
  overview: `Thread-pool starvation, gen-2 GC storms and exception floods are the usual suspects when a .NET service slows down. This pack charts collections and time paused in GC by generation, heap size per generation (including the large object heap), thread-pool threads against the queued work items, lock contention, exceptions and CPU per service, and parses the default ASP.NET Core console format, Serilog and NLog so exceptions are searchable by class.

It reads the built-in System.Runtime meter (.NET 9+), prometheus-net and Datadog runtime metrics; services instrumented with OpenTelemetry are detected from their traces.`,
  logo: { monogram: '.N', color: '#512BD4' },
  keywords: ['.net', 'dotnet', 'c#', 'csharp', 'asp.net core', 'kestrel', 'clr', 'gc', 'thread pool', 'serilog', 'nlog', 'runtime'],
  links: [{ label: 'OpenTelemetry .NET runtime metrics', url: 'https://opentelemetry.io/docs/specs/semconv/runtime/dotnet-metrics/' }],
  tagMap: { prometheus: { service: 'job', host: 'instance', 'dotnet.gc.heap.generation': 'generation' } },
  metrics: [
    count('dotnet.gc.collections', 'collection', 'Garbage collections, by generation.', { prometheus: 'dotnet_collection_count_total' }, true),
    count('dotnet.gc.pause.time', 'second', 'Time the application was paused for GC.', {}),
    gauge('dotnet.gc.last_collection.heap.size', 'byte', 'Heap size per generation after the last GC (gen0, gen1, gen2, loh, poh).', {}),
    count('dotnet.gc.heap.total_allocated', 'byte', 'Bytes allocated on the managed heap.', {}),
    gauge('dotnet.process.memory.working_set', 'byte', 'Working set of the process.', { datadog: 'runtime.dotnet.mem.committed', prometheus: 'process_working_set_bytes' }),
    gauge('dotnet.thread_pool.thread.count', 'thread', 'Thread-pool threads.', { datadog: 'runtime.dotnet.threads.workers_count', prometheus: 'dotnet_threadpool_num_threads' }),
    gauge('dotnet.thread_pool.queue.length', 'item', 'Work items queued to the thread pool.', {}),
    count('dotnet.exceptions', 'exception', 'Exceptions thrown (first chance), by error.type.', { datadog: 'runtime.dotnet.exceptions.count', prometheus: 'dotnet_exceptions_total' }),
    count('dotnet.monitor.lock_contentions', 'contention', 'Contended lock acquisitions.', { datadog: 'runtime.dotnet.threads.contention_count' }),
    shared(count('dotnet.process.cpu.time', 'second', 'CPU time used by the process.', { prometheus: 'process_cpu_seconds_total' })),
  ],
  sources: [
    sdkGuide({
      runtime: '.NET',
      install: {
        language: 'bash',
        code: `dotnet add package OpenTelemetry.Extensions.Hosting
dotnet add package OpenTelemetry.Exporter.OpenTelemetryProtocol
dotnet add package OpenTelemetry.Instrumentation.AspNetCore

# Program.cs
builder.Services.AddOpenTelemetry()
    .WithMetrics(m => m.AddMeter("System.Runtime").AddAspNetCoreInstrumentation().AddOtlpExporter())
    .WithTracing(t => t.AddAspNetCoreInstrumentation().AddOtlpExporter());`,
      },
      intro: 'On .NET 9 and later the runtime publishes the System.Runtime meter itself; on .NET 8 add OpenTelemetry.Instrumentation.Runtime and .AddRuntimeInstrumentation() instead (process.runtime.dotnet.* names).',
    }),
    promGuide({
      exporter: 'prometheus-net',
      port: 8080,
      job: 'checkout',
      host: 'checkout',
      intro: 'Add prometheus-net.AspNetCore and call app.MapMetrics(); prometheus-net.DotNetRuntime adds thread-pool and exception metrics.',
    }),
    tracerGuide({ library: 'dd-trace-dotnet', run: 'dotnet Checkout.dll', intro: 'With the .NET tracer installed (CORECLR_ENABLE_PROFILING=1), DD_RUNTIME_METRICS_ENABLED=true sends runtime.dotnet.* metrics to the Agent on :8125.' }),
  ],
  logs: [
    {
      source: 'dotnet',
      title: 'ASP.NET Core console, Serilog and NLog',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '(?<dotnet__level>trce|dbug|info|warn|fail|crit): %{NOTSPACE:logger.name}\\[%{INT:dotnet.event_id:int}\\]\\r?\\n\\s*%{GREEDYDATA:msg}',
            '(?:%{TIMESTAMP_ISO8601:date}(?: [+-]\\d{2}:\\d{2})? )?\\[(?:%{TIME} )?(?<dotnet__level>VRB|DBG|INF|WRN|ERR|FTL)\\] %{GREEDYDATA:msg}',
            '%{TIMESTAMP_ISO8601:date}\\|%{LOGLEVEL:level}\\|%{NOTSPACE:logger.name}\\|%{GREEDYDATA:msg}',
          ],
        },
        {
          type: 'lookup',
          name: 'Level',
          source: 'dotnet.level',
          target: 'level',
          caseInsensitive: true,
          table: { trce: 'trace', dbug: 'debug', info: 'info', warn: 'warn', fail: 'error', crit: 'critical', vrb: 'trace', dbg: 'debug', inf: 'info', wrn: 'warn', err: 'error', ftl: 'critical' },
        },
        exceptionDetails(),
        { type: 'category', name: 'Event', target: 'dotnet.event', rules: [{ query: '@error.kind:*', value: 'exception' }] },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        'info: Microsoft.Hosting.Lifetime[14]\n      Now listening on: http://[::]:8080',
        'fail: Microsoft.AspNetCore.Server.Kestrel[13]\n      Connection id "0HN3", Request id "0HN3:00000002": An unhandled exception was thrown by the application.\n      System.InvalidOperationException: Sequence contains no elements\n         at System.Linq.ThrowHelper.ThrowNoElementsException()\n         at Checkout.Api.OrdersController.Get(Int32 id)',
        '2024-05-01 12:00:01.123 +00:00 [WRN] Payment provider slow: 2300 ms',
        '2024-05-01 12:00:02.4567|ERROR|Acme.Payments.Charger|Charge failed',
      ],
      expect: {
        '0': { status: 'info', message: 'Now listening on: http://[::]:8080', '@logger.name': 'Microsoft.Hosting.Lifetime', '@dotnet.event_id': 14 },
        '1': { status: 'error', '@error.kind': 'System.InvalidOperationException', '@error.message': 'Sequence contains no elements', '@dotnet.event': 'exception' },
        '2': { status: 'warn', message: 'Payment provider slow: 2300 ms' },
        '3': { status: 'error', '@logger.name': 'Acme.Payments.Charger' },
      },
    },
  ],
  dashboards: [
    board({
      title: '.NET runtime',
      description: 'GC, heap, thread pool, contention and exceptions per service.',
      vars: ['service'],
      varMetric: 'dotnet.gc.collections',
      rows: [
        row(
          3,
          qv('GC collections', `sum:dotnet.gc.collections${S}.as_count()`, { unit: 'collection', reducer: 'sum' }),
          qv('Time paused in GC', `sum:dotnet.gc.pause.time${S}.as_rate()`, { unit: 'fraction', warn: 0.05, crit: 0.15 }),
          qv('Thread-pool queue', `sum:dotnet.thread_pool.queue.length${S}`, { unit: 'item', warn: 100, crit: 1000 }),
          qv('Exceptions', `sum:dotnet.exceptions${S}.as_count()`, { unit: 'exception', reducer: 'sum' }),
        ),
        row(
          5,
          ts('Collections by generation', `sum:dotnet.gc.collections${S} by {dotnet.gc.heap.generation}.as_rate()`, { unit: 'collection/second', display: 'bars', stacked: true }),
          ts('Heap size by generation', `sum:dotnet.gc.last_collection.heap.size${S} by {dotnet.gc.heap.generation}`, { unit: 'byte', display: 'area', stacked: true }),
        ),
        row(
          5,
          ts('Thread-pool threads and queue', [`sum:dotnet.thread_pool.thread.count${S}`, `sum:dotnet.thread_pool.queue.length${S}`], { w: 4 }),
          ts('Lock contention', `sum:dotnet.monitor.lock_contentions${S} by {service}.as_rate()`, { unit: 'contention/second', w: 4 }),
          ts('CPU (cores) by service', `sum:dotnet.process.cpu.time${S} by {service}.as_rate()`, { w: 4 }),
        ),
        row(
          5,
          top('Exceptions by type', `sum:dotnet.exceptions${S} by {error.type}.as_count()`, { reducer: 'sum', limit: 10, w: 4 }),
          table('Services', [`max:dotnet.process.memory.working_set${S} by {service}`, `max:dotnet.thread_pool.thread.count${S} by {service}`, `sum:dotnet.exceptions${S} by {service}.as_count()`], { aliases: ['Working set', 'Pool threads', 'Exceptions'], w: 5 }),
          monitorSummary('dotnet', { w: 3 }),
        ),
        row(
          6,
          top('Logged exceptions (logs)', lq('source:dotnet @dotnet.event:exception service:$service', { groupBy: ['@error.kind'], limit: 10 }), { reducer: 'sum', w: 4 }),
          logStream('source:dotnet status:(error OR critical) service:$service', { title: '.NET errors', columns: ['service', 'logger.name', 'error.kind'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('thread-pool-starvation', '.NET thread pool is starving', 'avg:dotnet.thread_pool.queue.length{*} by {service,host}', {
      critical: 1000,
      warning: 100,
      multiAlert: true,
      severity: 'high',
      description: 'Work items waiting for a thread-pool thread, averaged over 5 minutes. A growing queue with flat thread count is sync-over-async blocking.',
      message: msg('{{group.service}} on {{group.host}} has {{value}} queued work items.', 'Take a dump (dotnet-dump collect) and look for threads blocked in .Result or .Wait().'),
    }),
    metricMonitor('gc-pause', '.NET spends too long in GC', 'sum:dotnet.gc.pause.time{*} by {service,host}.as_rate()', {
      critical: 0.25,
      warning: 0.1,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'Share of wall time paused for garbage collection over 10 minutes.',
      message: msg('{{group.service}} on {{group.host}} is paused for GC {{value}} of the time.'),
    }),
    logMonitor('unhandled-exceptions', '.NET unhandled exceptions are spiking', 'source:dotnet @dotnet.event:exception status:(error OR critical)', {
      critical: 50,
      warning: 10,
      groupBy: ['service'],
      recommended: false,
      description: 'Exceptions logged at error level or above per service over 5 minutes.',
      message: msg('{{group.service}} logged {{value}} exceptions.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['dotnet.', 'process.runtime.dotnet.'], datadog: ['runtime.dotnet.'], prometheus: ['dotnet_'] },
    languages: ['dotnet'],
    logSources: ['dotnet'],
  },
});
