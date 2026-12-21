import { board, count, definePack, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'fluent-bit',
  name: 'Fluent Bit',
  version: '1.0.0',
  category: 'observability',
  canonical: 'prometheus',
  description: 'Records and bytes read per input and delivered per output, output errors, retries and failed retries, dropped records, and flush failures in the Fluent Bit log.',
  overview: `Fluent Bit is often the only thing between your containers and your logs: when an output keeps failing, chunks pile up, retries run out and records are dropped. This pack charts every input and output by plugin instance (tail.0, opentelemetry.0…), alerts when records are dropped or retries are exhausted, and parses Fluent Bit's own log so "failed to flush chunk" stands out.

The setup guide sends logs to Opsvorn with the opentelemetry output (OTLP over HTTP); the es, loki, http and datadog outputs work too, since Opsvorn accepts those protocols. Fluent Bit's metrics are scraped from its built-in HTTP server.`,
  logo: { monogram: 'FB', color: '#49BDA5' },
  keywords: ['fluent bit', 'fluentbit', 'fluentd', 'log shipper', 'log forwarding', 'tail', 'kubernetes logs', 'daemonset'],
  links: [
    { label: 'Fluent Bit monitoring', url: 'https://docs.fluentbit.io/manual/administration/monitoring' },
    { label: 'OpenTelemetry output', url: 'https://docs.fluentbit.io/manual/pipeline/outputs/opentelemetry' },
  ],
  metrics: [
    count('fluentbit_input_records_total', 'record', 'Records read, by input plugin instance (name).', undefined, true),
    count('fluentbit_input_bytes_total', 'byte', 'Bytes read, by input plugin instance.'),
    count('fluentbit_output_proc_records_total', 'record', 'Records delivered, by output plugin instance.'),
    count('fluentbit_output_proc_bytes_total', 'byte', 'Bytes delivered, by output plugin instance.'),
    count('fluentbit_output_errors_total', 'error', 'Flushes that failed, by output.'),
    count('fluentbit_output_retries_total', 'retry', 'Chunk retries, by output.'),
    count('fluentbit_output_retries_failed_total', 'retry', 'Chunks whose retries ran out, by output.'),
    count('fluentbit_output_dropped_records_total', 'record', 'Records dropped, by output.'),
    count('fluentbit_output_retried_records_total', 'record', 'Records retried, by output.'),
    gauge('fluentbit_uptime', 'second', 'Seconds since Fluent Bit started.'),
  ],
  sources: [
    {
      kind: 'logs',
      title: 'Send logs with the opentelemetry output',
      steps: [
        {
          title: 'Add the output',
          body: 'Fluent Bit 2.1+ ships OTLP over HTTP. Set tls to on when Opsvorn is served over HTTPS. Records keep their fields as attributes; set source per input so the right pack pipeline parses them.',
          snippet: {
            language: 'yaml',
            code: `service:
  http_server: on
  http_listen: 0.0.0.0
  http_port: 2020

pipeline:
  inputs:
    - name: tail
      path: /var/log/nginx/access.log
      tag: nginx
      processors:
        logs:
          - name: content_modifier
            action: insert
            key: source
            value: nginx   # the pack whose pipeline parses these lines
  outputs:
    - name: opentelemetry
      match: '*'
      host: {{intakeHost}}
      port: {{intakePort}}
      logs_uri: /v1/logs
      header:
        - Authorization Bearer {{ingestKey}}
      tls: off`,
          },
        },
      ],
    },
    promGuide({
      exporter: "Fluent Bit's HTTP server",
      port: 2020,
      job: 'fluent-bit',
      host: 'fluent-bit',
      path: '/api/v1/metrics/prometheus',
      intro: 'With http_server on, Fluent Bit serves fluentbit_* metrics on :2020/api/v1/metrics/prometheus. Each input and output carries its instance name (tail.0, opentelemetry.0) in the name label.',
    }),
  ],
  logs: [
    {
      source: 'fluent-bit',
      title: 'Fluent Bit log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['\\[%{DATA:date}\\] \\[\\s*%{WORD:level}\\] \\[%{DATA:fluentbit.component}\\] %{GREEDYDATA:msg}'] },
        { type: 'regex', name: 'Route', source: 'msg', pattern: 'input=(?<fluentbit__input>\\S+) > output=(?<fluentbit__output>\\S+)' },
        {
          type: 'category',
          name: 'Event',
          target: 'fluentbit.event',
          rules: [
            { query: '"cannot be retried"', value: 'retries_exhausted' },
            { query: '"failed to flush chunk"', value: 'flush_failed' },
            { query: '"mem buf overlimit"', value: 'paused' },
            { query: '@fluentbit.component:"fluent bit"', value: 'started' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        "[2024/05/01 12:00:01] [ warn] [engine] failed to flush chunk '1-1714564801.123456789.flb', retry in 10 seconds: task_id=3, input=tail.0 > output=opentelemetry.0 (out_id=0)",
        "[2024/05/01 12:00:42] [error] [engine] chunk '1-1714564801.123456789.flb' cannot be retried: task_id=3, input=tail.0 > output=opentelemetry.0",
        '[2024/05/01 12:00:00] [ info] [fluent bit] version=3.1.4, commit=, pid=1',
      ],
      expect: {
        '0': { status: 'warn', '@fluentbit.component': 'engine', '@fluentbit.event': 'flush_failed', '@fluentbit.output': 'opentelemetry.0' },
        '1': { status: 'error', '@fluentbit.event': 'retries_exhausted', '@fluentbit.input': 'tail.0' },
        '2': { status: 'info', '@fluentbit.component': 'fluent bit', '@fluentbit.event': 'started' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Fluent Bit overview',
      description: 'Throughput per input and output, errors, retries and dropped records per Fluent Bit instance.',
      vars: ['instance'],
      varMetric: 'fluentbit_input_records_total',
      rows: [
        row(
          3,
          qv('Records in/s', `sum:fluentbit_input_records_total${I}.as_rate()`, { precision: 0 }),
          qv('Records out/s', `sum:fluentbit_output_proc_records_total${I}.as_rate()`, { precision: 0 }),
          qv('Records dropped', `sum:fluentbit_output_dropped_records_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 1000 }),
          qv('Retries exhausted', `sum:fluentbit_output_retries_failed_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 10 }),
        ),
        row(
          5,
          ts('Records read by input', `sum:fluentbit_input_records_total${I} by {name}.as_rate()`, { stacked: true }),
          ts('Records delivered by output', `sum:fluentbit_output_proc_records_total${I} by {name}.as_rate()`, { stacked: true }),
        ),
        row(
          5,
          ts('Output errors and retries', [`sum:fluentbit_output_errors_total${I} by {name}.as_count()`, `sum:fluentbit_output_retries_total${I} by {name}.as_count()`], { display: 'bars' }),
          ts('Dropped and failed records', [`sum:fluentbit_output_dropped_records_total${I} by {name}.as_count()`, `sum:fluentbit_output_retries_failed_total${I} by {name}.as_count()`], { display: 'bars' }),
        ),
        row(
          5,
          ts('Bytes in and out', [`sum:fluentbit_input_bytes_total${I}.as_rate()`, `sum:fluentbit_output_proc_bytes_total${I}.as_rate()`], { unit: 'byte' }),
          top('Instances by records read', `sum:fluentbit_input_records_total${I} by {instance}.as_count()`, { reducer: 'sum', w: 6 }),
        ),
        row(
          5,
          top('Log events', lq('source:fluent-bit', { groupBy: ['@fluentbit.event'] }), { reducer: 'sum', w: 4 }),
          monitorSummary('fluent-bit', { w: 8 }),
        ),
        row(6, logStream('source:fluent-bit status:(error OR warn)', { title: 'Warnings and errors', columns: ['host', 'status', 'fluentbit.event', 'fluentbit.output'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('dropped-records', 'Fluent Bit drops records', 'sum:fluentbit_output_dropped_records_total{*} by {instance,name}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Records an output dropped in 10 minutes: those logs are gone.',
      message: msg('Output {{group.name}} on {{group.instance}} dropped {{value}} records.', 'Check the destination and the "failed to flush chunk" lines; raise Retry_Limit or storage.total_limit_size.'),
    }),
    metricMonitor('retries-failed', 'Fluent Bit retries run out', 'sum:fluentbit_output_retries_failed_total{*} by {instance,name}.as_count()', {
      critical: 10,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Chunks discarded after their last retry in 10 minutes.',
      message: msg('Output {{group.name}} on {{group.instance}} gave up on {{value}} chunks.', 'The destination has been failing for a while: check credentials, TLS and network.'),
    }),
    metricMonitor('output-errors', 'Fluent Bit output errors', 'sum:fluentbit_output_errors_total{*} by {instance,name}.as_count()', {
      critical: 100,
      warning: 10,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Failed flushes in 10 minutes; Fluent Bit retries them.',
      message: msg('Output {{group.name}} on {{group.instance}} failed {{value}} flushes.'),
    }),
    logMonitor('paused', 'Fluent Bit inputs are paused', 'source:fluent-bit @fluentbit.event:paused', {
      critical: 5,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'Inputs paused because the memory buffer is over its limit; tail inputs fall behind.',
      message: msg('Inputs paused {{value}} times on {{group.host}} in 5 minutes.', 'Raise mem_buf_limit or enable filesystem buffering.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['fluentbit_'] },
    logSources: ['fluent-bit'],
  },
});
