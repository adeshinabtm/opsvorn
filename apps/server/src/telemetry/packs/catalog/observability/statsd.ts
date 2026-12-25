import { board, count, definePack, gauge, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'statsd',
  name: 'StatsD and DogStatsD',
  version: '1.0.0',
  category: 'observability',
  canonical: 'prometheus',
  description: "Send StatsD and DogStatsD to the Opsvorn Agent, or bridge them through statsd_exporter: events by type, unmapped and conflicting names, UDP drops, parse errors and mapping reloads.",
  overview: `StatsD is the oldest way to get custom metrics out of an application: fire-and-forget UDP lines such as checkout.latency:42|ms|#env:prod. The Opsvorn Agent listens for StatsD and DogStatsD itself, with sample rates, sets, timers, distributions, service checks and events, so existing clients only need a new host and port.

Teams that bridged StatsD into Prometheus with statsd_exporter get a pack for the bridge: events received by type, events no mapping matched, names that clash with an existing metric type, UDP packets dropped because the socket buffer overflowed, parse and tag errors, and whether the mapping file reloaded.`,
  logo: { monogram: 'Sd', color: '#5B6770' },
  keywords: ['statsd', 'dogstatsd', 'statsd_exporter', 'udp', 'custom metrics', 'counters', 'timers', 'graphite'],
  links: [
    { label: 'statsd_exporter', url: 'https://github.com/prometheus/statsd_exporter' },
    { label: 'StatsD metric types', url: 'https://github.com/statsd/statsd/blob/master/docs/metric_types.md' },
  ],
  metrics: [
    count('statsd_exporter_events_total', 'event', 'StatsD events received, by type.', undefined, true),
    count('statsd_exporter_events_unmapped_total', 'event', 'Events no mapping rule matched.'),
    count('statsd_exporter_events_conflict_total', 'event', 'Events whose name clashes with a metric of another type, by type.'),
    count('statsd_exporter_events_error_total', 'event', 'Events discarded because of errors, by reason.'),
    count('statsd_exporter_lines_total', 'line', 'StatsD lines received.'),
    count('statsd_exporter_samples_total', 'sample', 'StatsD samples received.'),
    count('statsd_exporter_sample_errors_total', 'sample', 'Samples that failed to parse, by reason.'),
    count('statsd_exporter_tag_errors_total', 'tag', 'DogStatsD tags that failed to parse.'),
    count('statsd_exporter_udp_packets_total', 'packet', 'UDP packets received.'),
    count('statsd_exporter_udp_packet_drops_total', 'packet', 'UDP packets dropped before they were read.'),
    count('statsd_exporter_config_reloads_total', 'reload', 'Mapping file reloads, by outcome.'),
    gauge('statsd_exporter_loaded_mappings', 'mapping', 'Mapping rules loaded.'),
    gauge('statsd_exporter_metrics_total', 'metric', 'Metrics the exporter holds, by type.'),
  ],
  sources: [
    {
      kind: 'statsd',
      title: 'StatsD through the Opsvorn Agent',
      steps: [
        {
          title: 'Install the agent where your application runs',
          body: 'The agent receives StatsD and DogStatsD on UDP port 8125 of the machine, adds the metrics up every 10 seconds and sends them over HTTPS. Skip this step where the agent already runs. The [Opsvorn Agent page](/agent) covers Windows, macOS, containers and Kubernetes.',
          snippet: {
            language: 'bash',
            code: `curl -fsSL {{baseUrl}}/install/agent.sh | sudo env \\
  OPSVORN_URL={{baseUrl}} \\
  OPSVORN_INGEST_KEY={{ingestKey}} \\
  sh`,
          },
        },
        {
          title: 'Point your StatsD client at the agent',
          body: 'Most clients use this address already. Etsy-style clients read STATSD_HOST and STATSD_PORT; Datadog clients read DD_AGENT_HOST and DD_DOGSTATSD_PORT. DogStatsD tags (|#env:prod,service:api) become series tags.',
          snippet: {
            language: 'bash',
            code: `export STATSD_HOST=127.0.0.1 STATSD_PORT=8125
export DD_AGENT_HOST=127.0.0.1 DD_DOGSTATSD_PORT=8125`,
          },
        },
        {
          title: 'Send a test metric',
          body: 'Counts, gauges, timers, histograms, distributions and sets are aggregated per flush window. Service checks (_sc) become <name>.status gauges and events (_e) appear on the Events timeline.',
          snippet: {
            language: 'bash',
            code: `echo "checkout.orders:1|c|#env:prod,service:checkout" | nc -u -w0 127.0.0.1 8125
echo "checkout.latency:42|ms|#env:prod,service:checkout" | nc -u -w0 127.0.0.1 8125`,
          },
        },
      ],
    },
    promGuide({
      exporter: 'statsd_exporter',
      port: 9102,
      job: 'statsd',
      host: 'statsd-exporter',
      run: `docker run -d --name statsd-exporter -p 9102:9102 -p 9125:9125/udp \\
  -v $PWD/mapping.yml:/etc/statsd/mapping.yml \\
  prom/statsd-exporter --statsd.mapping-config=/etc/statsd/mapping.yml`,
      intro: 'statsd_exporter turns StatsD lines received on :9125 into Prometheus metrics on :9102/metrics, together with its own statsd_exporter_* metrics.',
    }),
  ],
  dashboards: [
    board({
      title: 'StatsD exporter overview',
      description: 'Events by type, unmapped and conflicting names, UDP drops and parse errors per exporter.',
      vars: ['instance'],
      varMetric: 'statsd_exporter_events_total',
      rows: [
        row(
          3,
          qv('Events/s', `sum:statsd_exporter_events_total${I}.as_rate()`, { precision: 0 }),
          qv('UDP packets dropped', `sum:statsd_exporter_udp_packet_drops_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 100 }),
          qv('Conflicting events', `sum:statsd_exporter_events_conflict_total${I}.as_count()`, { reducer: 'sum', warn: 1 }),
          qv('Mappings loaded', `max:statsd_exporter_loaded_mappings${I}`, { reducer: 'last' }),
        ),
        row(
          5,
          ts('Events by type', `sum:statsd_exporter_events_total${I} by {type}.as_rate()`, { stacked: true }),
          ts('UDP packets received and dropped', [`sum:statsd_exporter_udp_packets_total${I} by {instance}.as_rate()`, `sum:statsd_exporter_udp_packet_drops_total${I} by {instance}.as_rate()`]),
        ),
        row(
          5,
          ts('Unmapped events', `sum:statsd_exporter_events_unmapped_total${I} by {instance}.as_rate()`),
          ts('Errors', [`sum:statsd_exporter_events_error_total${I} by {reason}.as_count()`, `sum:statsd_exporter_sample_errors_total${I} by {reason}.as_count()`, `sum:statsd_exporter_tag_errors_total${I}.as_count()`], { display: 'bars' }),
        ),
        row(
          5,
          top('Conflicts by type', `sum:statsd_exporter_events_conflict_total${I} by {type}.as_count()`, { reducer: 'sum', w: 4 }),
          ts('Metrics held by type', `max:statsd_exporter_metrics_total${I} by {type}`, { w: 4 }),
          monitorSummary('statsd', { w: 4 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('udp-drops', 'StatsD exporter drops UDP packets', 'sum:statsd_exporter_udp_packet_drops_total{*} by {instance}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'high',
      description: 'Packets lost in 10 minutes because the socket buffer overflowed: metrics are under-counted.',
      message: msg('{{group.instance}} dropped {{value}} UDP packets in 10 minutes.', 'Raise --statsd.read-buffer and the kernel net.core.rmem_max, or run more exporters.'),
    }),
    metricMonitor('conflicts', 'StatsD metric names conflict', 'sum:statsd_exporter_events_conflict_total{*} by {instance}.as_count()', {
      critical: 100,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'warning',
      description: 'Events dropped because the same name is used as two metric types (a counter and a timer, say).',
      message: msg('{{value}} conflicting events on {{group.instance}} in 15 minutes.', 'Find the clashing names in the exporter log and map one of them to another name.'),
    }),
    metricMonitor('unmapped', 'StatsD events are unmapped', 'sum:statsd_exporter_events_unmapped_total{*} by {instance}.as_count()', {
      critical: 10000,
      warning: 100,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Events no mapping rule matched; they keep their raw names and their tags in the name.',
      message: msg('{{value}} unmapped events on {{group.instance}} in 15 minutes.', 'Add mapping rules for the new metric names.'),
    }),
    metricMonitor('reload-failures', 'StatsD mapping reload failed', "sum:statsd_exporter_config_reloads_total{outcome:failure} by {instance}.as_count()", {
      critical: 1,
      window: 900,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'The mapping file did not reload; the exporter keeps the previous mappings.',
      message: msg('The mapping file on {{group.instance}} failed to reload.', 'Validate the YAML and the match patterns.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['statsd_exporter_'] },
  },
});
