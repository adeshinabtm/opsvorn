import { OTLP_EXPORTER, board, count, definePack, fileLogsGuides, formulaMonitor, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const H = '{host:$host}';
// The Prometheus endpoint (:8888) keeps the OTLP names: no _total or unit suffixes by default.
const P = (name: string) => ({ prometheus: name });

export default definePack({
  id: 'opentelemetry',
  name: 'OpenTelemetry Collector',
  version: '1.0.0',
  category: 'observability',
  canonical: 'otel',
  description: 'Accepted and refused spans, metric points and log records per receiver, sent and failed items per exporter, sending queue fill, and Collector memory and CPU, with alerts before telemetry is dropped.',
  overview: `The Collector is the pipe every other pack's data flows through: when an exporter fails or its sending queue fills, traces, metrics and logs are dropped silently. This pack charts what each receiver accepts and refuses (refusals mean the memory_limiter is pushing back), what each exporter sends and fails to send, and how full the sending queues are, per Collector.

It reads the Collector's own telemetry, exported over OTLP from service::telemetry or scraped from its :8888 endpoint, and parses the Collector's console log so "Exporting failed" and "Dropping data" lines stand out. The setup guide also shows how to point the Collector's pipelines at Opsvorn.`,
  logo: { monogram: 'OT', color: '#425CC7' },
  keywords: ['opentelemetry', 'otel', 'otlp', 'collector', 'otelcol', 'pipeline', 'telemetry', 'exporter', 'receiver'],
  links: [
    { label: 'Collector internal telemetry', url: 'https://opentelemetry.io/docs/collector/internal-telemetry/' },
    { label: 'OpenTelemetry Collector', url: 'https://opentelemetry.io/docs/collector/' },
  ],
  tagMap: { prometheus: { service: 'job', host: 'instance' } },
  metrics: [
    gauge('otelcol_process_memory_rss', 'byte', 'Resident memory of the Collector process.', P('otelcol_process_memory_rss'), true),
    count('otelcol_process_cpu_seconds', 'second', 'CPU time used by the Collector.', P('otelcol_process_cpu_seconds')),
    gauge('otelcol_process_runtime_heap_alloc_bytes', 'byte', 'Go heap in use.', P('otelcol_process_runtime_heap_alloc_bytes')),
    count('otelcol_receiver_accepted_spans', 'span', 'Spans receivers pushed into the pipeline.', P('otelcol_receiver_accepted_spans')),
    count('otelcol_receiver_refused_spans', 'span', 'Spans receivers could not push into the pipeline.', P('otelcol_receiver_refused_spans')),
    count('otelcol_receiver_accepted_metric_points', 'point', 'Metric points receivers pushed into the pipeline.', P('otelcol_receiver_accepted_metric_points')),
    count('otelcol_receiver_refused_metric_points', 'point', 'Metric points receivers could not push into the pipeline.', P('otelcol_receiver_refused_metric_points')),
    count('otelcol_receiver_accepted_log_records', 'record', 'Log records receivers pushed into the pipeline.', P('otelcol_receiver_accepted_log_records')),
    count('otelcol_receiver_refused_log_records', 'record', 'Log records receivers could not push into the pipeline.', P('otelcol_receiver_refused_log_records')),
    count('otelcol_exporter_sent_spans', 'span', 'Spans exporters delivered.', P('otelcol_exporter_sent_spans')),
    count('otelcol_exporter_send_failed_spans', 'span', 'Spans exporters failed to deliver.', P('otelcol_exporter_send_failed_spans')),
    count('otelcol_exporter_sent_metric_points', 'point', 'Metric points exporters delivered.', P('otelcol_exporter_sent_metric_points')),
    count('otelcol_exporter_send_failed_metric_points', 'point', 'Metric points exporters failed to deliver.', P('otelcol_exporter_send_failed_metric_points')),
    count('otelcol_exporter_sent_log_records', 'record', 'Log records exporters delivered.', P('otelcol_exporter_sent_log_records')),
    count('otelcol_exporter_send_failed_log_records', 'record', 'Log records exporters failed to deliver.', P('otelcol_exporter_send_failed_log_records')),
    count('otelcol_exporter_enqueue_failed_spans', 'span', 'Spans dropped because the sending queue was full.', P('otelcol_exporter_enqueue_failed_spans')),
    count('otelcol_exporter_enqueue_failed_metric_points', 'point', 'Metric points dropped because the sending queue was full.', P('otelcol_exporter_enqueue_failed_metric_points')),
    count('otelcol_exporter_enqueue_failed_log_records', 'record', 'Log records dropped because the sending queue was full.', P('otelcol_exporter_enqueue_failed_log_records')),
    gauge('otelcol_exporter_queue_size', 'batch', 'Batches waiting in the sending queue.', P('otelcol_exporter_queue_size')),
    gauge('otelcol_exporter_queue_capacity', 'batch', 'Capacity of the sending queue.', P('otelcol_exporter_queue_capacity')),
  ],
  sources: [
    {
      kind: 'otel-collector',
      title: 'Collector pipelines and self-monitoring (OTLP)',
      scheme: 'otel',
      steps: [
        {
          title: 'Send your pipelines to Opsvorn',
          body: 'Add the otlphttp/opsvorn exporter to every pipeline. Opsvorn accepts OTLP over HTTP (protobuf or JSON) for traces, metrics and logs.',
          snippet: {
            language: 'yaml',
            code: `receivers:
  otlp:
    protocols:
      grpc: {}
      http: {}

processors:
  memory_limiter:
    check_interval: 1s
    limit_percentage: 80
  batch: {}

${OTLP_EXPORTER}

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlphttp/opsvorn]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlphttp/opsvorn]
    logs:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlphttp/opsvorn]`,
          },
        },
        {
          title: "Export the Collector's own metrics",
          body: 'service::telemetry reports the Collector\'s pipeline metrics. A periodic OTLP reader sends them straight to Opsvorn; host.name lets the pack chart each Collector separately.',
          snippet: {
            language: 'yaml',
            code: `service:
  telemetry:
    resource:
      host.name: \${env:HOSTNAME}
    metrics:
      level: normal
      readers:
        - periodic:
            interval: 15000
            exporter:
              otlp:
                protocol: http/protobuf
                endpoint: {{baseUrl}}/v1/metrics
                headers:
                  - name: Authorization
                    value: "Bearer {{ingestKey}}"`,
          },
        },
      ],
    },
    promGuide({
      exporter: "the Collector's metrics endpoint",
      port: 8888,
      job: 'otel-collector',
      host: 'otel-collector',
      intro: 'The Collector serves its own metrics on :8888/metrics. Keep the default names (without_type_suffix and without_units on): the pack reads otelcol_exporter_sent_spans, not otelcol_exporter_sent_spans_total.',
    }),
    ...fileLogsGuides({ source: 'otelcol', paths: ['/var/log/otelcol/*.log', '/var/log/pods/*_otel-collector-*/*/*.log'], service: 'otel-collector' }),
  ],
  logs: [
    {
      source: 'otelcol',
      title: 'Collector log (console encoding)',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: ['%{TIMESTAMP_ISO8601:date}\\t%{WORD:level}\\t%{NOTSPACE:caller}\\t%{DATA:msg}\\t%{GREEDYDATA:otelcol.fields}', '%{TIMESTAMP_ISO8601:date}\\t%{WORD:level}\\t%{NOTSPACE:caller}\\t%{GREEDYDATA:msg}'],
        },
        { type: 'json', name: 'Fields', source: 'otelcol.fields', override: false },
        {
          type: 'category',
          name: 'Event',
          target: 'otelcol.event',
          rules: [
            { query: '"Dropping data"', value: 'dropped' },
            { query: '"sending queue is full"', value: 'queue_full' },
            { query: '"Exporting failed"', value: 'export_failed' },
            { query: '"memory usage is above"', value: 'memory_limited' },
            { query: '"Everything is ready"', value: 'started' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '2024-05-01T12:00:01.123Z\terror\tinternal/queue_sender.go:128\tExporting failed. Dropping data.\t{"otelcol.component.id": "otlphttp/opsvorn", "otelcol.component.kind": "exporter", "otelcol.signal": "traces", "error": "not retryable error: Permanent error: rpc error: code = Unauthenticated", "dropped_items": 512}',
        '2024-05-01T12:00:02.456Z\tinfo\tservice@v0.115.0/service.go:261\tEverything is ready. Begin running and processing data.',
      ],
      expect: {
        '0': { status: 'error', message: 'Exporting failed. Dropping data.', '@otelcol.event': 'dropped', '@otelcol.component.id': 'otlphttp/opsvorn', '@dropped_items': 512 },
        '1': { status: 'info', '@otelcol.event': 'started' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'OpenTelemetry Collector overview',
      description: 'Receiver intake, exporter delivery and failures, sending queues and Collector resources.',
      vars: ['host'],
      varMetric: 'otelcol_process_memory_rss',
      rows: [
        row(
          3,
          qv('Spans accepted/s', `sum:otelcol_receiver_accepted_spans${H}.as_rate()`, { precision: 0 }),
          qv('Metric points accepted/s', `sum:otelcol_receiver_accepted_metric_points${H}.as_rate()`, { precision: 0 }),
          qv('Log records accepted/s', `sum:otelcol_receiver_accepted_log_records${H}.as_rate()`, { precision: 0 }),
          qv('Spans failed to send', `sum:otelcol_exporter_send_failed_spans${H}.as_count()`, { reducer: 'sum', warn: 1, crit: 100 }),
        ),
        row(
          5,
          ts('Spans accepted and refused by receiver', [`sum:otelcol_receiver_accepted_spans${H} by {receiver}.as_rate()`, `sum:otelcol_receiver_refused_spans${H} by {receiver}.as_rate()`]),
          ts('Spans sent and failed by exporter', [`sum:otelcol_exporter_sent_spans${H} by {exporter}.as_rate()`, `sum:otelcol_exporter_send_failed_spans${H} by {exporter}.as_rate()`]),
        ),
        row(
          5,
          ts('Metric points sent and failed', [`sum:otelcol_exporter_sent_metric_points${H} by {exporter}.as_rate()`, `sum:otelcol_exporter_send_failed_metric_points${H} by {exporter}.as_rate()`]),
          ts('Log records sent and failed', [`sum:otelcol_exporter_sent_log_records${H} by {exporter}.as_rate()`, `sum:otelcol_exporter_send_failed_log_records${H} by {exporter}.as_rate()`]),
        ),
        row(
          5,
          ts('Sending queue fill', [`max:otelcol_exporter_queue_size${H} by {exporter}`, `max:otelcol_exporter_queue_capacity${H} by {exporter}`], {
            formulas: 'a / b * 100',
            unit: 'percent',
            markers: [{ value: 80, label: 'nearly full', color: 'amber' }],
          }),
          ts('Dropped because the queue was full', [
            `sum:otelcol_exporter_enqueue_failed_spans${H} by {exporter}.as_count()`,
            `sum:otelcol_exporter_enqueue_failed_metric_points${H} by {exporter}.as_count()`,
            `sum:otelcol_exporter_enqueue_failed_log_records${H} by {exporter}.as_count()`,
          ], { display: 'bars' }),
        ),
        row(
          5,
          ts('Memory by Collector', [`max:otelcol_process_memory_rss${H} by {host}`, `max:otelcol_process_runtime_heap_alloc_bytes${H} by {host}`], { unit: 'byte' }),
          ts('CPU by Collector (cores)', `sum:otelcol_process_cpu_seconds${H} by {host}.as_rate()`),
        ),
        row(
          5,
          top('Exporters failing to send spans', `sum:otelcol_exporter_send_failed_spans${H} by {exporter}.as_count()`, { reducer: 'sum', w: 6 }),
          monitorSummary('opentelemetry', { w: 6 }),
        ),
        row(
          5,
          top('Collector log events', lq('source:otelcol', { groupBy: ['@otelcol.event'] }), { reducer: 'sum', w: 4 }),
          logStream('source:otelcol status:(error OR warn)', { title: 'Collector errors and warnings', columns: ['host', 'status', 'otelcol.event', 'otelcol.component.id'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('queue-full', 'Collector sending queue is filling up', ['max:otelcol_exporter_queue_size{*} by {host,exporter}', 'max:otelcol_exporter_queue_capacity{*} by {host,exporter}'], 'a / b * 100', {
      critical: 90,
      warning: 70,
      multiAlert: true,
      severity: 'high',
      description: 'Queue fill per exporter. A full queue drops new data: the destination is slow or unreachable.',
      message: msg('The {{group.exporter}} queue on {{group.host}} is {{value}}% full.', 'Check the destination and the exporter errors in the Collector log; raise sending_queue.queue_size or num_consumers if the destination is healthy.'),
    }),
    metricMonitor('span-export-failures', 'Collector fails to export spans', 'sum:otelcol_exporter_send_failed_spans{*} by {host,exporter}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Spans an exporter gave up on in 10 minutes (after retries).',
      message: msg('{{group.exporter}} on {{group.host}} failed to send {{value}} spans in 10 minutes.', 'Look for "Exporting failed" in the Collector log: authentication, payload size or an unreachable endpoint.'),
    }),
    metricMonitor('metric-export-failures', 'Collector fails to export metrics', 'sum:otelcol_exporter_send_failed_metric_points{*} by {host,exporter}.as_count()', {
      critical: 10000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Metric points an exporter gave up on in 10 minutes.',
      message: msg('{{group.exporter}} on {{group.host}} failed to send {{value}} metric points in 10 minutes.', 'Look for "Exporting failed" in the Collector log.'),
    }),
    metricMonitor('log-export-failures', 'Collector fails to export logs', 'sum:otelcol_exporter_send_failed_log_records{*} by {host,exporter}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Log records an exporter gave up on in 10 minutes.',
      message: msg('{{group.exporter}} on {{group.host}} failed to send {{value}} log records in 10 minutes.', 'Look for "Exporting failed" in the Collector log.'),
    }),
    metricMonitor('spans-refused', 'Collector refuses spans', 'sum:otelcol_receiver_refused_spans{*} by {host,receiver}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Spans receivers refused in 10 minutes, usually because the memory_limiter is pushing back.',
      message: msg('{{group.receiver}} on {{group.host}} refused {{value}} spans in 10 minutes.', 'The Collector is short of memory: scale it out or raise its memory limit.'),
    }),
    metricMonitor('memory', 'Collector memory is high', 'max:otelcol_process_memory_rss{*} by {host}', {
      critical: 4 * 1024 ** 3,
      warning: 2 * 1024 ** 3,
      multiAlert: true,
      recommended: false,
      description: 'Resident memory per Collector. Adjust the thresholds to the container limit.',
      message: msg('The Collector on {{group.host}} uses {{value}} bytes.', 'Check the memory_limiter settings and the batch sizes.'),
    }),
    logMonitor('dropping', 'Collector is dropping data', 'source:otelcol @otelcol.event:(dropped OR queue_full)', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: '"Dropping data" and "sending queue is full" lines in 5 minutes.',
      message: msg('{{value}} dropped-data messages from the Collector on {{group.host}} in 5 minutes.'),
    }),
  ],
  detection: {
    metricPrefixes: { otel: ['otelcol_'], prometheus: ['otelcol_'] },
    logSources: ['otelcol'],
  },
});
