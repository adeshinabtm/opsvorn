import { board, definePack, dist, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, rate, row, sdkGuide, table, tracerGuide, ts } from '../../build';
import { exceptionDetails } from './_java';

const S = '{service:$service}';

export default definePack({
  id: 'jvm',
  name: 'Java (JVM)',
  version: '1.0.0',
  category: 'runtimes',
  description: 'Heap and non-heap memory against the maximum, GC pauses and GC time, threads, CPU, loaded classes and direct buffers for every JVM service, plus Java application logs with exceptions.',
  overview: `Memory leaks, GC pressure and thread exhaustion explain most JVM incidents. This pack shows heap use against -Xmx per service, GC pause percentiles by collector, threads, process CPU and direct buffer memory, and parses Spring Boot, Logback and Log4j log lines so exceptions (class and message) and OutOfMemoryErrors are searchable and alertable.

It reads the OpenTelemetry Java agent's runtime metrics, Micrometer's Prometheus registry and Datadog's JMX runtime metrics; services instrumented with OpenTelemetry are detected from their traces.`,
  logo: { monogram: 'J', color: '#E76F00' },
  keywords: ['java', 'jvm', 'kotlin', 'scala', 'spring boot', 'micrometer', 'gc', 'heap', 'runtime'],
  links: [{ label: 'OpenTelemetry JVM metrics', url: 'https://opentelemetry.io/docs/specs/semconv/runtime/jvm-metrics/' }],
  tagMap: { prometheus: { service: 'job', host: 'instance', 'jvm.gc.name': 'gc', 'jvm.gc.action': 'action' } },
  metrics: [
    gauge('jvm.heap_memory', 'byte', 'Heap in use.', { otel: gg('jvm.memory.used', 'jvm.memory.type:heap'), prometheus: gg('jvm_memory_used_bytes', 'area:heap') }, true),
    gauge('jvm.heap_memory_max', 'byte', 'Maximum heap (-Xmx).', { otel: gg('jvm.memory.limit', 'jvm.memory.type:heap'), prometheus: gg('jvm_memory_max_bytes', 'area:heap') }),
    gauge('jvm.non_heap_memory', 'byte', 'Non-heap memory in use (metaspace, code cache).', { otel: gg('jvm.memory.used', 'jvm.memory.type:non_heap'), prometheus: gg('jvm_memory_used_bytes', 'area:nonheap') }),
    gauge('jvm.thread_count', 'thread', 'Live threads.', { otel: 'jvm.thread.count', prometheus: 'jvm_threads_live_threads' }),
    gauge('jvm.cpu_load.process', 'fraction', 'CPU used by the JVM process.', { otel: 'jvm.cpu.recent_utilization', prometheus: 'process_cpu_usage' }),
    gauge('jvm.loaded_classes', 'class', 'Loaded classes.', { otel: 'jvm.class.count', prometheus: 'jvm_classes_loaded_classes' }),
    gauge('jvm.buffer_pool.direct.used', 'byte', 'Direct buffer memory in use.', { otel: gg('jvm.buffer.memory.used', 'jvm.buffer.pool.name:direct'), prometheus: gg('jvm_buffer_memory_used_bytes', 'id:direct') }),
    dist('jvm.gc.duration', 'second', 'GC pauses by collector (OpenTelemetry name, also used by the Datadog Agent for OTLP data).', { otel: 'jvm.gc.duration', prometheus: 'jvm_gc_pause_seconds' }),
    rate('jvm.gc.major_collection_time', 'millisecond/second', 'Time spent in major collections (Datadog JMX).', {}),
    rate('jvm.gc.minor_collection_time', 'millisecond/second', 'Time spent in minor collections (Datadog JMX).', {}),
  ],
  sources: [
    sdkGuide({
      runtime: 'Java',
      install: {
        language: 'bash',
        code: `curl -sLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
export JAVA_TOOL_OPTIONS="-javaagent:$PWD/opentelemetry-javaagent.jar"`,
      },
      intro: 'The Java agent instruments HTTP, JDBC, messaging and logging libraries and reports jvm.* runtime metrics with no code changes.',
      run: { language: 'bash', code: 'java -jar app.jar' },
    }),
    promGuide({
      exporter: "Micrometer's Prometheus registry (Spring Boot Actuator)",
      port: 8080,
      job: 'checkout',
      host: 'checkout',
      path: '/actuator/prometheus',
      intro: 'Add micrometer-registry-prometheus and expose the endpoint with management.endpoints.web.exposure.include=prometheus. The job label becomes the service.',
    }),
    tracerGuide({ library: 'dd-java-agent', run: 'java -javaagent:dd-java-agent.jar -jar app.jar' }),
  ],
  logs: [
    {
      source: 'java',
      title: 'Spring Boot, Logback and Log4j',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{TIMESTAMP_ISO8601:date}\\s+%{LOGLEVEL:level}\\s+%{INT:pid:int}\\s+---\\s+(?:\\[%{DATA:spring.application}\\]\\s+)?\\[\\s*%{DATA:logger.thread_name}\\]\\s+%{NOTSPACE:logger.name}\\s+:\\s+%{GREEDYDATA:msg}',
            '%{TIMESTAMP_ISO8601:date}\\s+\\[%{DATA:logger.thread_name}\\]\\s+%{LOGLEVEL:level}\\s+%{NOTSPACE:logger.name}\\s+-\\s+%{GREEDYDATA:msg}',
          ],
        },
        exceptionDetails(),
        {
          type: 'category',
          name: 'Event',
          target: 'java.event',
          rules: [
            { query: '"OutOfMemoryError"', value: 'out_of_memory' },
            { query: '"StackOverflowError"', value: 'stack_overflow' },
            { query: '@error.kind:*', value: 'exception' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '2024-05-01T12:00:01.123Z ERROR 1 --- [checkout] [nio-8080-exec-3] c.a.checkout.OrderController             : Order 8812 failed',
        '2024-05-01 12:00:02.456  WARN 7 --- [           main] o.s.b.a.orm.jpa.DatabaseLookup           : Unable to determine jdbc url from datasource',
        '2024-05-01 12:00:03,789 [pool-2-thread-1] ERROR com.acme.worker.Indexer - Indexing failed\njava.lang.OutOfMemoryError: Java heap space\n\tat java.base/java.util.Arrays.copyOf(Arrays.java:3512)\n\tat com.acme.worker.Indexer.run(Indexer.java:88)',
        '2024-05-01 12:00:04,001 [http-nio-8080-exec-9] ERROR com.acme.api.Payments - Charge failed\njava.lang.IllegalStateException: Connection pool exhausted\n\tat com.zaxxer.hikari.pool.HikariPool.getConnection(HikariPool.java:181)',
      ],
      expect: {
        '0': { status: 'error', message: 'Order 8812 failed', '@spring.application': 'checkout', '@logger.thread_name': 'nio-8080-exec-3', '@logger.name': 'c.a.checkout.OrderController' },
        '1': { status: 'warn', '@logger.thread_name': 'main' },
        '2': { status: 'error', '@error.kind': 'java.lang.OutOfMemoryError', '@error.message': 'Java heap space', '@java.event': 'out_of_memory' },
        '3': { '@error.kind': 'java.lang.IllegalStateException', '@java.event': 'exception', '@logger.name': 'com.acme.api.Payments' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'JVM runtime',
      description: 'Heap, GC, threads and CPU per service.',
      vars: ['service'],
      varMetric: 'jvm.heap_memory',
      rows: [
        row(
          3,
          qv('Heap used', `sum:jvm.heap_memory${S}`, { unit: 'byte' }),
          qv('Heap used of max', [`sum:jvm.heap_memory${S}`, `sum:jvm.heap_memory_max${S}`], { formula: 'a / b * 100', unit: 'percent', warn: 80, crit: 90 }),
          qv('Live threads', `sum:jvm.thread_count${S}`, { unit: 'thread' }),
          qv('JVM CPU', `avg:jvm.cpu_load.process${S}`, { unit: 'fraction', warn: 0.8, crit: 0.95 }),
        ),
        row(
          5,
          ts('Heap used of max by service', [`max:jvm.heap_memory${S} by {service}`, `max:jvm.heap_memory_max${S} by {service}`], { formulas: 'a / b * 100', unit: 'percent', markers: [{ value: 90, label: '90%', color: 'red' }] }),
          ts('Heap used by service', `max:jvm.heap_memory${S} by {service}`, { unit: 'byte', display: 'area' }),
        ),
        row(
          5,
          ts('GC pause p95 by collector', `p95:jvm.gc.duration${S} by {jvm.gc.name}`, { unit: 'second' }),
          ts('Time in GC (Datadog JMX)', [`avg:jvm.gc.major_collection_time${S}`, `avg:jvm.gc.minor_collection_time${S}`], { unit: 'millisecond/second', display: 'bars' }),
        ),
        row(
          5,
          ts('Threads by service', `max:jvm.thread_count${S} by {service}`, { unit: 'thread', w: 4 }),
          ts('CPU by service', `avg:jvm.cpu_load.process${S} by {service}`, { unit: 'fraction', w: 4 }),
          ts('Non-heap and direct buffers', [`sum:jvm.non_heap_memory${S}`, `sum:jvm.buffer_pool.direct.used${S}`], { unit: 'byte', w: 4 }),
        ),
        row(
          5,
          table('Services', [`max:jvm.heap_memory${S} by {service}`, `max:jvm.thread_count${S} by {service}`, `avg:jvm.cpu_load.process${S} by {service}`], { aliases: ['Heap used', 'Threads', 'CPU'], w: 8 }),
          monitorSummary('jvm', { w: 4 }),
        ),
        row(6, logStream('source:java status:error', { title: 'Java errors', columns: ['service', 'logger.name', 'error.kind'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('heap', 'JVM heap is nearly full', ['max:jvm.heap_memory{*} by {service,host}', 'max:jvm.heap_memory_max{*} by {service,host}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      window: 600,
      multiAlert: true,
      severity: 'high',
      description: 'Heap in use as a share of -Xmx, averaged over 10 minutes so a full young generation before a collection does not page.',
      message: msg('{{group.service}} on {{group.host}} uses {{value}}% of its heap.', 'A steady climb across collections is a leak: take a heap dump (jcmd <pid> GC.heap_dump).'),
    }),
    logMonitor('out-of-memory', 'JVM threw OutOfMemoryError', 'source:java @java.event:out_of_memory', {
      critical: 0,
      groupBy: ['service'],
      severity: 'critical',
      description: 'Any OutOfMemoryError; the JVM is usually unusable afterwards.',
      message: msg('{{group.service}} logged {{value}} OutOfMemoryErrors.', 'Restart the instance and capture a heap dump with -XX:+HeapDumpOnOutOfMemoryError.'),
    }),
    metricMonitor('gc-pause', 'JVM GC pauses are long', 'p95:jvm.gc.duration{*} by {service}', {
      critical: 1,
      warning: 0.5,
      multiAlert: true,
      recommended: false,
      description: 'p95 stop-the-world pause over 5 minutes.',
      message: msg('p95 GC pause of {{group.service}} is {{value}} s.'),
    }),
    logMonitor('exceptions', 'Java exceptions are spiking', 'source:java @java.event:exception', {
      critical: 100,
      warning: 20,
      groupBy: ['service', '@error.kind'],
      recommended: false,
      description: 'Logged exceptions per service and class over 5 minutes.',
      message: msg('{{group.service}} logged {{value}} {{group.@error.kind}} exceptions.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['jvm.'], datadog: ['jvm.'], prometheus: ['jvm_'] },
    languages: ['java'],
    logSources: ['java'],
  },
});
