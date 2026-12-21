import { board, count, definePack, formulaMonitor, gauge, logMonitor, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';
import { logfmt } from '../containers/_logfmt';

const I = '{instance:$instance}';

export default definePack({
  id: 'prometheus',
  name: 'Prometheus',
  version: '1.0.0',
  category: 'observability',
  canonical: 'prometheus',
  description: 'Head series and ingestion rate, rule evaluation failures and missed iterations, Alertmanager notification errors and drops, remote-write lag and failures, TSDB compaction and config reload health.',
  overview: `A Prometheus server that silently stops evaluating rules or delivering notifications is worse than no monitoring at all. This pack watches the watcher: active head series and samples ingested per second (cardinality growth shows up here first), rule groups that fail or miss iterations, notifications that fail or are dropped on the way to Alertmanager, how far remote write lags behind, and TSDB compactions and configuration reloads.

Opsvorn also speaks Prometheus: it can scrape exporters itself (Data sources → Prometheus) and accepts remote_write 1.0 at /api/v1/prom/write, so an existing Prometheus can forward everything it collects while you migrate. Prometheus' logfmt and slog output is parsed with rule and notification problems categorised.`,
  logo: { monogram: 'Pr', color: '#E6522C' },
  keywords: ['prometheus', 'promql', 'remote write', 'tsdb', 'scrape', 'recording rules', 'alerting rules', 'cardinality'],
  links: [
    { label: 'Prometheus configuration', url: 'https://prometheus.io/docs/prometheus/latest/configuration/configuration/' },
    { label: 'Remote write tuning', url: 'https://prometheus.io/docs/practices/remote_write/' },
  ],
  metrics: [
    gauge('prometheus_tsdb_head_series', 'series', 'Series in the head block.', undefined, true),
    count('prometheus_tsdb_head_samples_appended_total', 'sample', 'Samples appended to the head block.'),
    count('prometheus_tsdb_compactions_failed_total', 'compaction', 'Failed compactions.'),
    count('prometheus_tsdb_reloads_failures_total', 'reload', 'Failed reloads of the block directory.'),
    count('prometheus_tsdb_wal_corruptions_total', 'corruption', 'WAL corruptions detected.'),
    gauge('prometheus_config_last_reload_successful', null, '1 when the last configuration reload succeeded.'),
    count('prometheus_rule_evaluation_failures_total', 'evaluation', 'Failed rule evaluations, by rule_group.'),
    count('prometheus_rule_group_iterations_missed_total', 'iteration', 'Rule group iterations skipped because the previous one ran long.'),
    gauge('prometheus_rule_group_last_duration_seconds', 'second', 'Duration of the last evaluation of each rule group.'),
    gauge('prometheus_rule_group_interval_seconds', 'second', 'Evaluation interval of each rule group.'),
    count('prometheus_notifications_sent_total', 'notification', 'Alerts sent to Alertmanager.'),
    count('prometheus_notifications_errors_total', 'notification', 'Alerts that failed to reach an Alertmanager.'),
    count('prometheus_notifications_dropped_total', 'notification', 'Alerts dropped (queue full or no Alertmanager).'),
    gauge('prometheus_notifications_alertmanagers_discovered', 'alertmanager', 'Alertmanagers Prometheus can notify.'),
    count('prometheus_remote_storage_samples_failed_total', 'sample', 'Samples remote write failed to send (non-recoverable).'),
    count('prometheus_remote_storage_samples_retried_total', 'sample', 'Samples remote write retried.'),
    gauge('prometheus_remote_storage_highest_timestamp_in_seconds', 'second', 'Newest sample timestamp appended to the WAL.'),
    gauge('prometheus_remote_storage_queue_highest_sent_timestamp_seconds', 'second', 'Newest sample timestamp each remote-write queue has sent.'),
    gauge('prometheus_remote_storage_shards', 'shard', 'Remote-write shards running.'),
    gauge('prometheus_remote_storage_shards_desired', 'shard', 'Remote-write shards wanted to keep up.'),
    count('prometheus_http_requests_total', 'request', 'HTTP API requests, by handler and code.'),
  ],
  sources: [
    promGuide({
      exporter: "Prometheus' own metrics endpoint",
      port: 9090,
      job: 'prometheus',
      host: 'prometheus',
      intro: 'Prometheus serves its own metrics on :9090/metrics; Opsvorn scrapes it like any exporter.',
    }),
    {
      kind: 'prometheus',
      title: 'Forward everything with remote_write',
      scheme: 'prometheus',
      steps: [
        {
          title: 'Add Opsvorn as a remote_write target',
          body: "Opsvorn accepts Prometheus remote write 1.0 (snappy-compressed protobuf). Prometheus keeps its local storage; every scraped series is also forwarded, including Prometheus' own metrics when it scrapes itself.",
          snippet: {
            language: 'yaml',
            code: `remote_write:
  - url: {{baseUrl}}/api/v1/prom/write
    authorization:
      credentials: {{ingestKey}}
    queue_config:
      max_samples_per_send: 2000
    metadata_config:
      send: true

scrape_configs:
  - job_name: prometheus
    static_configs:
      - targets: ['localhost:9090']`,
          },
        },
      ],
    },
    {
      kind: 'logs',
      title: 'Prometheus log (journald or container)',
      steps: [
        {
          title: 'Ship the server log with source: prometheus',
          body: 'The OpenTelemetry Collector filelog or journald receiver, the Datadog Agent or Fluent Bit all work: set the source attribute to prometheus so the logfmt pipeline parses the lines.',
          snippet: {
            language: 'yaml',
            code: `receivers:
  journald/prometheus:
    units: [prometheus.service]
    operators:
      - type: add
        field: attributes.source
        value: prometheus`,
          },
        },
      ],
    },
  ],
  logs: [
    {
      source: 'prometheus',
      title: 'Server log (logfmt and slog)',
      processors: [
        ...logfmt('prom'),
        {
          type: 'category',
          name: 'Event',
          target: 'prom.event',
          rules: [
            { query: '"Evaluating rule failed"', value: 'rule_failed' },
            { query: '"Error sending alert"', value: 'notify_failed' },
            { query: '"Alert notification queue full"', value: 'notify_dropped' },
            { query: '"Failed to send batch"', value: 'remote_write_failed' },
            { query: '"Error loading config"', value: 'config_failed' },
            { query: '"compaction failed"', value: 'compaction_failed' },
            { query: '"Server is ready"', value: 'started' },
          ],
        },
      ],
      samples: [
        'time=2024-05-01T12:00:01.123Z level=WARN source=group.go:599 msg="Evaluating rule failed" component="rule manager" file=/etc/prometheus/rules.yml group=api rule=HighErrorRate err="vector contains metrics with the same labelset after applying alert labels"',
        'ts=2024-05-01T12:00:02.456Z caller=main.go:1146 level=info msg="Server is ready to receive web requests."',
      ],
      expect: {
        '0': { status: 'warn', message: 'Evaluating rule failed', '@prom.event': 'rule_failed', '@prom.group': 'api' },
        '1': { status: 'info', '@prom.event': 'started' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Prometheus overview',
      description: 'Ingestion, rule evaluation, notifications and remote write per Prometheus server.',
      vars: ['instance'],
      varMetric: 'prometheus_tsdb_head_series',
      rows: [
        row(
          3,
          qv('Head series', `sum:prometheus_tsdb_head_series${I}`, { precision: 0 }),
          qv('Samples ingested/s', `sum:prometheus_tsdb_head_samples_appended_total${I}.as_rate()`, { precision: 0 }),
          qv('Rule evaluation failures', `sum:prometheus_rule_evaluation_failures_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 10 }),
          qv('Config reload', `min:prometheus_config_last_reload_successful${I}`, { reducer: 'min', below: true, crit: 1 }),
        ),
        row(
          5,
          ts('Head series by server', `max:prometheus_tsdb_head_series${I} by {instance}`),
          ts('Samples ingested/s', `sum:prometheus_tsdb_head_samples_appended_total${I} by {instance}.as_rate()`),
        ),
        row(
          5,
          ts('Rule evaluation failures by group', `sum:prometheus_rule_evaluation_failures_total${I} by {rule_group}.as_count()`, { display: 'bars' }),
          ts('Rule group duration against interval', [`max:prometheus_rule_group_last_duration_seconds${I} by {rule_group}`, `max:prometheus_rule_group_interval_seconds${I} by {rule_group}`], {
            formulas: 'a / b * 100',
            unit: 'percent',
            markers: [{ value: 100, label: 'misses iterations', color: 'red' }],
          }),
        ),
        row(
          5,
          ts('Notifications', [`sum:prometheus_notifications_sent_total${I}.as_count()`, `sum:prometheus_notifications_errors_total${I}.as_count()`, `sum:prometheus_notifications_dropped_total${I}.as_count()`], { display: 'bars' }),
          ts('Remote write lag', [`max:prometheus_remote_storage_highest_timestamp_in_seconds${I} by {instance}`, `max:prometheus_remote_storage_queue_highest_sent_timestamp_seconds${I} by {instance}`], {
            formulas: 'a - b',
            unit: 'second',
            markers: [{ value: 120, label: 'falling behind', color: 'amber' }],
          }),
        ),
        row(
          5,
          ts('Remote write shards', [`max:prometheus_remote_storage_shards${I} by {remote_name}`, `max:prometheus_remote_storage_shards_desired${I} by {remote_name}`]),
          ts('Remote write failures and retries', [`sum:prometheus_remote_storage_samples_failed_total${I} by {remote_name}.as_count()`, `sum:prometheus_remote_storage_samples_retried_total${I} by {remote_name}.as_count()`], { display: 'bars' }),
        ),
        row(
          5,
          top('API requests by handler', `sum:prometheus_http_requests_total${I} by {handler}.as_count()`, { reducer: 'sum', w: 6 }),
          monitorSummary('prometheus', { w: 6 }),
        ),
        row(6, logStream('source:prometheus status:(error OR warn)', { title: 'Warnings and errors', columns: ['host', 'status', 'prom.event', 'prom.group', 'prom.err'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('config-reload', 'Prometheus configuration reload failed', 'min:prometheus_config_last_reload_successful{*} by {instance}', {
      critical: 1,
      comparator: '<',
      aggregation: 'last',
      multiAlert: true,
      severity: 'high',
      description: 'The last reload failed: Prometheus keeps running the previous configuration.',
      message: msg('Prometheus {{group.instance}} could not load its configuration.', 'Run promtool check config and look for "Error loading config" in the log.'),
    }),
    metricMonitor('rule-failures', 'Prometheus rules fail to evaluate', 'sum:prometheus_rule_evaluation_failures_total{*} by {instance,rule_group}.as_count()', {
      critical: 10,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Failed evaluations per rule group in 15 minutes: those alerts and recording rules are not running.',
      message: msg('{{value}} evaluations of {{group.rule_group}} failed on {{group.instance}}.', 'Look for "Evaluating rule failed" in the log for the error.'),
    }),
    metricMonitor('notifications-failing', 'Prometheus cannot reach Alertmanager', 'sum:prometheus_notifications_errors_total{*} by {instance}.as_count()', {
      critical: 10,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'critical',
      description: 'Alerts that failed to reach Alertmanager in 15 minutes: pages may not be going out.',
      message: msg('{{value}} alerts from {{group.instance}} failed to reach Alertmanager.', 'Check the alertmanagers discovered and the network path.'),
    }),
    formulaMonitor('remote-write-lag', 'Prometheus remote write is falling behind', ['max:prometheus_remote_storage_highest_timestamp_in_seconds{*} by {instance}', 'max:prometheus_remote_storage_queue_highest_sent_timestamp_seconds{*} by {instance}'], 'a - b', {
      critical: 300,
      warning: 120,
      window: 600,
      multiAlert: true,
      severity: 'high',
      description: 'Seconds between the newest sample in the WAL and the newest sample sent.',
      message: msg('Remote write on {{group.instance}} is {{value}} s behind.', 'Raise max_shards or capacity, and check the remote-write failures.'),
    }),
    metricMonitor('missed-iterations', 'Prometheus rule groups miss iterations', 'sum:prometheus_rule_group_iterations_missed_total{*} by {instance,rule_group}.as_count()', {
      critical: 5,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Rule groups that take longer than their interval skip evaluations.',
      message: msg('{{group.rule_group}} on {{group.instance}} missed {{value}} iterations.', 'Split the group or simplify its queries.'),
    }),
    metricMonitor('compactions', 'Prometheus compactions fail', 'sum:prometheus_tsdb_compactions_failed_total{*} by {instance}.as_count()', {
      critical: 1,
      window: 3600,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Failed TSDB compactions in an hour; disk usage grows until they succeed.',
      message: msg('{{value}} compactions failed on {{group.instance}}.', 'Check disk space and the "compaction failed" log lines.'),
    }),
    logMonitor('log-errors', 'Prometheus logs errors', 'source:prometheus status:error', {
      critical: 50,
      warning: 10,
      groupBy: ['host'],
      recommended: false,
      description: 'Error lines in the Prometheus log over 5 minutes.',
      message: msg('{{value}} errors logged by Prometheus on {{group.host}}.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['prometheus_tsdb_', 'prometheus_rule_', 'prometheus_notifications_', 'prometheus_remote_storage_'] },
    logSources: ['prometheus'],
  },
});
