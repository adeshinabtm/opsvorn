import { board, count, definePack, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';
const F = (extra: string) => `{instance:$instance, ${extra}}`;

export default definePack({
  id: 'vector',
  name: 'Vector',
  version: '1.0.0',
  category: 'observability',
  canonical: 'prometheus',
  description: 'Events received and sent per component, component errors by type and stage, discarded events, buffer depth, component utilization, and retries and drops in the Vector log.',
  overview: `Vector pipelines fail quietly: a sink that keeps retrying backs up its buffer, a transform that errors discards events, and a saturated component slows everything upstream. This pack charts every source, transform and sink by component_id: events in and out, errors by error_type and stage, events discarded unintentionally, buffer depth, and how busy each component is.

The setup guide sends logs and metrics to Opsvorn with Vector's datadog_logs and datadog_metrics sinks (Opsvorn accepts the Datadog intake protocols), and exposes Vector's internal metrics with the prometheus_exporter sink. The loki and prometheus_remote_write sinks work too.`,
  logo: { monogram: 'Ve', color: '#1E9A8B' },
  keywords: ['vector', 'datadog vector', 'observability pipeline', 'log shipper', 'vrl', 'sinks', 'transforms', 'routing'],
  links: [
    { label: 'Vector internal metrics', url: 'https://vector.dev/docs/reference/configuration/sources/internal_metrics/' },
    { label: 'Monitoring Vector', url: 'https://vector.dev/docs/administration/monitoring/' },
  ],
  metrics: [
    count('vector_component_received_events_total', 'event', 'Events received, by component_id, component_kind and component_type.', undefined, true),
    count('vector_component_sent_events_total', 'event', 'Events sent downstream, by component.'),
    count('vector_component_received_bytes_total', 'byte', 'Raw bytes sources received.'),
    count('vector_component_sent_bytes_total', 'byte', 'Raw bytes sinks sent.'),
    count('vector_component_errors_total', 'error', 'Component errors, by error_type and stage.'),
    count('vector_component_discarded_events_total', 'event', 'Events discarded, by intentional (true for filters and samplers).'),
    gauge('vector_buffer_events', 'event', 'Events waiting in sink buffers.'),
    gauge('vector_buffer_byte_size', 'byte', 'Bytes waiting in sink buffers.'),
    gauge('vector_utilization', 'fraction', 'Share of time each component is busy (0 to 1).'),
    gauge('vector_uptime_seconds', 'second', 'Seconds since Vector started.'),
  ],
  sources: [
    {
      kind: 'logs',
      title: 'Send logs and metrics to Opsvorn',
      steps: [
        {
          title: 'Add sinks for Opsvorn',
          body: 'Opsvorn speaks the Datadog intake protocols, so the datadog_logs and datadog_metrics sinks work unchanged with an ingest key. Set a source field on log events so the matching pack pipeline parses them. The loki and prometheus_remote_write sinks work too.',
          snippet: {
            language: 'yaml',
            code: `transforms:
  tag_nginx:
    type: remap
    inputs: [nginx_logs]
    source: '.ddsource = "nginx"'

sinks:
  opsvorn_logs:
    type: datadog_logs
    inputs: [tag_nginx]
    endpoint: {{baseUrl}}
    default_api_key: {{ingestKey}}
    compression: gzip
  opsvorn_metrics:
    type: datadog_metrics
    inputs: [host_metrics]
    endpoint: {{baseUrl}}
    default_api_key: {{ingestKey}}`,
          },
        },
      ],
    },
    {
      kind: 'prometheus',
      title: "Vector's internal metrics",
      scheme: 'prometheus',
      steps: [
        {
          title: 'Expose the internal metrics',
          body: 'Route internal_metrics to a prometheus_exporter sink (default :9598). Every series carries component_id, component_kind and component_type.',
          snippet: {
            language: 'yaml',
            code: `sources:
  vector_metrics:
    type: internal_metrics

sinks:
  vector_prometheus:
    type: prometheus_exporter
    inputs: [vector_metrics]
    address: 0.0.0.0:9598`,
          },
        },
        ...promGuide({ exporter: 'prometheus_exporter', port: 9598, job: 'vector', host: 'vector' }).steps.slice(1),
      ],
    },
  ],
  logs: [
    {
      source: 'vector',
      title: 'Vector log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{TIMESTAMP_ISO8601:date}\\s+%{LOGLEVEL:level} %{GREEDYDATA:msg}'] },
        { type: 'regex', name: 'Component', source: 'msg', pattern: 'component_id=(?<vector__component_id>[^\\s}]+)' },
        {
          type: 'category',
          name: 'Event',
          target: 'vector.event',
          rules: [
            { query: '"Events dropped"', value: 'dropped' },
            { query: '"Retrying after error"', value: 'retry' },
            { query: '"Service call failed"', value: 'request_failed' },
            { query: '"Vector has started"', value: 'started' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
      ],
      samples: [
        '2024-05-01T12:00:01.123456Z  WARN sink{component_kind="sink" component_id=opsvorn_logs component_type=opentelemetry}:request{request_id=42}: vector::sinks::util::retries: Retrying after error. error=Server responded with an error: 503 Service Unavailable',
        '2024-05-01T12:00:02.000000Z ERROR sink{component_kind="sink" component_id=opsvorn_logs component_type=opentelemetry}: vector_common::internal_event::component_events_dropped: Events dropped intentional=false count=500 reason="Service call failed. No retries or retries exhausted."',
        '2024-05-01T12:00:00.000000Z  INFO vector: Vector has started. debug="false" version="0.39.0"',
      ],
      expect: {
        '0': { status: 'warn', '@vector.component_id': 'opsvorn_logs', '@vector.event': 'retry' },
        '1': { status: 'error', '@vector.component_id': 'opsvorn_logs', '@vector.event': 'dropped' },
        '2': { status: 'info', '@vector.event': 'started' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Vector overview',
      description: 'Throughput, errors, discarded events, buffers and utilization per component.',
      vars: ['instance'],
      varMetric: 'vector_component_received_events_total',
      rows: [
        row(
          3,
          qv('Events in/s', `sum:vector_component_received_events_total${F('component_kind:source')}.as_rate()`, { precision: 0 }),
          qv('Events out/s', `sum:vector_component_sent_events_total${F('component_kind:sink')}.as_rate()`, { precision: 0 }),
          qv('Component errors', `sum:vector_component_errors_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 100 }),
          qv('Events discarded', `sum:vector_component_discarded_events_total${F('intentional:false')}.as_count()`, { reducer: 'sum', warn: 1, crit: 1000 }),
        ),
        row(
          5,
          ts('Events received by source', `sum:vector_component_received_events_total${F('component_kind:source')} by {component_id}.as_rate()`, { stacked: true }),
          ts('Events sent by sink', `sum:vector_component_sent_events_total${F('component_kind:sink')} by {component_id}.as_rate()`, { stacked: true }),
        ),
        row(
          5,
          ts('Errors by component and type', `sum:vector_component_errors_total${I} by {component_id,error_type}.as_count()`, { display: 'bars' }),
          ts('Unintentionally discarded events', `sum:vector_component_discarded_events_total${F('intentional:false')} by {component_id}.as_count()`, { display: 'bars' }),
        ),
        row(
          5,
          ts('Buffered events by sink', `max:vector_buffer_events${I} by {component_id}`),
          ts('Component utilization', `max:vector_utilization${I} by {component_id}`, { formulas: 'a * 100', unit: 'percent', markers: [{ value: 90, label: 'saturated', color: 'red' }] }),
        ),
        row(
          5,
          top('Busiest components', `max:vector_utilization${I} by {component_id}`, { reducer: 'avg', formula: 'a * 100', unit: 'percent', w: 4 }),
          top('Log events', lq('source:vector', { groupBy: ['@vector.event'] }), { reducer: 'sum', w: 4 }),
          monitorSummary('vector', { w: 4 }),
        ),
        row(6, logStream('source:vector status:(error OR warn)', { title: 'Warnings and errors', columns: ['host', 'status', 'vector.component_id', 'vector.event'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('discarded', 'Vector discards events', 'sum:vector_component_discarded_events_total{intentional:false} by {instance,component_id}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Events a component dropped because of an error (not filters or samplers) in 10 minutes.',
      message: msg('{{group.component_id}} on {{group.instance}} discarded {{value}} events.', 'Look for "Events dropped" in the Vector log and check the sink destination.'),
    }),
    metricMonitor('errors', 'Vector component errors', 'sum:vector_component_errors_total{*} by {instance,component_id}.as_count()', {
      critical: 500,
      warning: 10,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'warning',
      description: 'Errors per component in 10 minutes (parse failures, request errors, encoding).',
      message: msg('{{group.component_id}} on {{group.instance}} logged {{value}} errors.', 'Break the errors down by error_type and stage on the dashboard.'),
    }),
    metricMonitor('saturated', 'Vector component is saturated', 'max:vector_utilization{*} by {instance,component_id}', {
      critical: 0.95,
      warning: 0.85,
      window: 900,
      multiAlert: true,
      recommended: false,
      description: 'A component busy more than 85% of the time slows everything upstream.',
      message: msg('{{group.component_id}} on {{group.instance}} is busy {{value}} of the time.', 'Add concurrency to the sink or simplify the transform.'),
    }),
    logMonitor('retries', 'Vector keeps retrying', 'source:vector @vector.event:retry', {
      critical: 100,
      warning: 10,
      groupBy: ['host'],
      recommended: false,
      description: 'Retries logged in 5 minutes: a sink destination is failing.',
      message: msg('{{value}} retries logged by Vector on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['vector_component_', 'vector_buffer_'] },
    logSources: ['vector'],
  },
});
