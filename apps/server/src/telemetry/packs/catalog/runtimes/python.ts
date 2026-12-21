import { board, count, definePack, gauge, gg, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, sdkGuide, shared, top, tracerGuide, ts } from '../../build';
import { httpStatus } from '../web/_http';

const S = '{service:$service}';

export default definePack({
  id: 'python',
  name: 'Python',
  version: '1.0.0',
  category: 'runtimes',
  canonical: 'otel',
  description: 'Garbage collections, threads, memory and CPU for every Python service, plus Python, Gunicorn and Uvicorn logs with tracebacks turned into searchable exception classes.',
  overview: `Python services fail in recognisable ways: a traceback storm after a deploy, Gunicorn killing workers that hit the timeout, or memory that only grows. This pack charts GC activity by generation, threads, resident memory and CPU per service, and parses standard logging output, Gunicorn and Uvicorn so every traceback is tagged with its exception class and message.

It reads OpenTelemetry's system-metrics instrumentation, prometheus_client's default collectors and Datadog runtime metrics; services instrumented with OpenTelemetry are detected from their traces.`,
  logo: { monogram: 'Py', color: '#3776AB' },
  keywords: ['python', 'django', 'flask', 'fastapi', 'gunicorn', 'uvicorn', 'celery', 'runtime', 'traceback'],
  links: [{ label: 'OpenTelemetry Python', url: 'https://opentelemetry.io/docs/languages/python/' }],
  tagMap: { prometheus: { service: 'job', host: 'instance', count: 'generation' } },
  metrics: [
    count('process.runtime.cpython.gc_count', 'collection', 'Garbage collections, by generation (tag count).', { prometheus: 'python_gc_collections_total' }, true),
    gauge('process.runtime.cpython.thread_count', 'thread', 'Active threads.', { datadog: 'runtime.python.thread_count' }),
    gauge('process.runtime.cpython.cpu.utilization', 'fraction', 'CPU used by the interpreter.', { datadog: gg('runtime.python.cpu.percent', undefined, 0.01) }),
    gauge('process.runtime.cpython.memory', 'byte', 'Interpreter memory, by type (rss or vms).', {}),
    shared(gauge('process.memory.usage', 'byte', 'Resident memory of the process.', { datadog: 'runtime.python.mem.rss', prometheus: 'process_resident_memory_bytes' })),
    shared(gauge('process.cpu.utilization', 'fraction', 'CPU used by the process.', {})),
    shared(gauge('process.open_file_descriptor.count', 'file', 'Open file descriptors.', { prometheus: 'process_open_fds' })),
  ],
  sources: [
    sdkGuide({
      runtime: 'Python',
      install: {
        language: 'bash',
        code: `pip install opentelemetry-distro opentelemetry-exporter-otlp opentelemetry-instrumentation-system-metrics
opentelemetry-bootstrap -a install`,
      },
      intro: 'opentelemetry-instrument patches Django, Flask, FastAPI, requests, SQLAlchemy, Celery and more at start-up; the system-metrics instrumentation adds the runtime metrics.',
      run: { language: 'bash', code: 'OTEL_PYTHON_LOGGING_AUTO_INSTRUMENTATION_ENABLED=true opentelemetry-instrument gunicorn app.wsgi -w 4' },
    }),
    promGuide({
      exporter: 'prometheus_client',
      port: 8000,
      job: 'checkout',
      host: 'checkout',
      intro: "Call prometheus_client.start_http_server(8000) at start-up (or mount make_wsgi_app / make_asgi_app); the default collectors export GC and process metrics. Under Gunicorn, use the client's multiprocess mode.",
    }),
    tracerGuide({ library: 'ddtrace', run: 'ddtrace-run gunicorn app.wsgi -w 4' }),
  ],
  logs: [
    {
      source: 'python',
      title: 'Python logging, Gunicorn and Uvicorn',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{TIMESTAMP_ISO8601:date} - (?<logger__name>[^\\s]+) - %{LOGLEVEL:level} - %{GREEDYDATA:msg}',
            '%{TIMESTAMP_ISO8601:date}\\s+\\[?%{LOGLEVEL:level}\\]?\\s+(?<logger__name>[^:\\s]+):\\s+%{GREEDYDATA:msg}',
            '\\[%{TIMESTAMP_ISO8601:date}(?: [+-]\\d{4})?\\] \\[%{INT:pid:int}\\] \\[%{LOGLEVEL:level}\\] %{GREEDYDATA:msg}',
            '%{LOGLEVEL:level}:\\s+%{IPORHOST:network.client.ip}:%{INT:network.client.port:int} - "%{WORD:http.method} %{NOTSPACE:http.url} HTTP/%{NUMBER:http.version}" %{INT:http.status_code:int}(?: .*)?',
            '%{LOGLEVEL:level}:(?<logger__name>[^:\\s]+):%{GREEDYDATA:msg}',
            '%{LOGLEVEL:level}:\\s+%{GREEDYDATA:msg}',
          ],
        },
        {
          type: 'grok',
          name: 'Traceback',
          source: 'msg',
          partial: true,
          rules: ['Traceback \\(most recent call last\\):.*\\n(?<error__kind>[A-Za-z_][\\w.]*)(?::[ ]?(?<error__message>[^\\n]*))?\\s*$'],
        },
        {
          type: 'category',
          name: 'Event',
          target: 'python.event',
          rules: [
            { query: '"WORKER TIMEOUT"', value: 'worker_timeout' },
            { query: '@error.kind:MemoryError', value: 'out_of_memory' },
            { query: '@error.kind:*', value: 'exception' },
          ],
        },
        ...httpStatus(),
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '2024-05-01 12:00:01,123 - payments - ERROR - Charge failed\nTraceback (most recent call last):\n  File "/app/payments/charge.py", line 41, in charge\n    resp = client.post(url, json=body, timeout=5)\nrequests.exceptions.ConnectTimeout: HTTPSConnectionPool(host=\'api.stripe.com\', port=443): Max retries exceeded',
        '[2024-05-01 12:00:02 +0000] [1] [CRITICAL] WORKER TIMEOUT (pid:42)',
        'INFO:     10.0.0.7:52546 - "GET /api/items?page=2 HTTP/1.1" 503 Service Unavailable',
        'WARNING:django.request:Not Found: /favicon.ico',
        '2024-05-01 12:00:03,456 INFO celery.worker: Task orders.sync succeeded in 0.42s',
        'ERROR:    Exception in ASGI application\nTraceback (most recent call last):\n  File "/app/main.py", line 12, in read\n    return items[k]\nKeyError: \'sku-9\'',
      ],
      expect: {
        '0': { status: 'error', message: 'Charge failed\nTraceback (most recent call last):\n  File "/app/payments/charge.py", line 41, in charge\n    resp = client.post(url, json=body, timeout=5)\nrequests.exceptions.ConnectTimeout: HTTPSConnectionPool(host=\'api.stripe.com\', port=443): Max retries exceeded', '@logger.name': 'payments', '@error.kind': 'requests.exceptions.ConnectTimeout', '@python.event': 'exception' },
        '1': { status: 'critical', '@pid': 1, '@python.event': 'worker_timeout' },
        '2': { status: 'error', '@http.status_code': 503, '@http.method': 'GET', '@network.client.ip': '10.0.0.7' },
        '3': { status: 'warn', '@logger.name': 'django.request', message: 'Not Found: /favicon.ico' },
        '4': { status: 'info', '@logger.name': 'celery.worker' },
        '5': { status: 'error', '@error.kind': 'KeyError', '@error.message': "'sku-9'", '@python.event': 'exception' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Python runtime',
      description: 'GC, threads, memory and CPU per service, and exceptions from the logs.',
      vars: ['service'],
      varMetric: 'process.runtime.cpython.gc_count',
      rows: [
        row(
          3,
          qv('GC collections', `sum:process.runtime.cpython.gc_count${S}.as_rate()`, { unit: 'collection/second' }),
          qv('Threads', `sum:process.runtime.cpython.thread_count${S}`, { unit: 'thread' }),
          qv('Resident memory', `sum:process.memory.usage${S}`, { unit: 'byte' }),
          qv('Exceptions (logs)', lq('source:python @python.event:exception service:$service'), { reducer: 'sum', warn: 1, crit: 50 }),
        ),
        row(
          5,
          ts('GC collections by generation', `sum:process.runtime.cpython.gc_count${S} by {count}.as_rate()`, { unit: 'collection/second', display: 'bars', stacked: true }),
          ts('Resident memory by service', `max:process.memory.usage${S} by {service}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('CPU by service', `avg:process.runtime.cpython.cpu.utilization${S} by {service}`, { unit: 'fraction', w: 4 }),
          ts('Threads by service', `max:process.runtime.cpython.thread_count${S} by {service}`, { unit: 'thread', w: 4 }),
          ts('Open file descriptors', `max:process.open_file_descriptor.count${S} by {service}`, { unit: 'file', w: 4 }),
        ),
        row(
          5,
          top('Top exceptions (logs)', lq('source:python @python.event:exception service:$service', { groupBy: ['@error.kind'], limit: 10 }), { reducer: 'sum', w: 4 }),
          ts('Exceptions by service (logs)', lq('source:python @python.event:exception service:$service', { groupBy: ['service'] }), { display: 'bars', w: 4 }),
          monitorSummary('python', { w: 4 }),
        ),
        row(6, logStream('source:python status:error service:$service', { title: 'Python errors', columns: ['service', 'logger.name', 'error.kind'] })),
      ],
    }),
  ],
  monitors: [
    logMonitor('exceptions', 'Python exceptions are spiking', 'source:python @python.event:exception', {
      critical: 50,
      warning: 10,
      groupBy: ['service'],
      severity: 'high',
      description: 'Logged tracebacks per service over 5 minutes.',
      message: msg('{{group.service}} logged {{value}} tracebacks.', 'Search source:python @python.event:exception to see the exception classes; a burst right after a deploy points at the release.'),
    }),
    logMonitor('worker-timeout', 'Gunicorn is killing workers that time out', 'source:python @python.event:worker_timeout', {
      critical: 0,
      groupBy: ['service'],
      severity: 'high',
      description: 'Any WORKER TIMEOUT: a request took longer than --timeout and its worker was killed mid-request.',
      message: msg('Gunicorn killed {{value}} workers of {{group.service}}.', 'Find the slow endpoint in the traces, or raise --timeout for long requests.'),
    }),
    metricMonitor('cpu', 'Python process CPU is saturated', 'avg:process.runtime.cpython.cpu.utilization{*} by {service,host}', {
      critical: 0.95,
      warning: 0.85,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'One interpreter is CPU-bound for 10 minutes; with the GIL that usually means queued requests.',
      message: msg('{{group.service}} on {{group.host}} is using {{value}} of a CPU.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['process.runtime.cpython.', 'cpython.'], datadog: ['runtime.python.'], prometheus: ['python_'] },
    languages: ['python'],
    logSources: ['python'],
  },
});
