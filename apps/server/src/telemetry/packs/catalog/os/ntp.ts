import { board, ddGuide, definePack, formulaMonitor, gauge, gg, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'ntp',
  name: 'NTP clock sync',
  version: '1.0.0',
  category: 'os',
  canonical: 'prometheus',
  description: 'Clock offset, synchronisation status and error bounds for every host, so drifting clocks are caught before they break TLS, Kerberos, distributed locks and log ordering.',
  overview: `Clocks drift quietly until certificates look expired, Kerberos tickets are rejected, distributed databases refuse writes or traces show children starting before their parents. This pack charts each host's offset from its time source and pages when it drifts past 100 ms or stops synchronising.

Works with node_exporter's timex collector (on by default, reads the kernel's view of chrony, ntpd or systemd-timesyncd), the Datadog Agent's NTP check and the OpenTelemetry Collector NTP receiver.`,
  logo: { monogram: 'NTP', color: '#3B7C8C' },
  keywords: ['ntp', 'time', 'clock', 'clock drift', 'clock skew', 'chrony', 'chronyd', 'ntpd', 'timesyncd', 'timex', 'sync'],
  links: [{ label: 'node_exporter timex collector', url: 'https://github.com/prometheus/node_exporter#enabled-by-default' }],
  tagMap: { datadog: { instance: 'host' }, otel: { instance: 'host' } },
  metrics: [
    gauge('node_timex_offset_seconds', 'second', 'Offset between the local clock and the time source.', { datadog: 'ntp.offset', otel: gg('ntp.offset', undefined, 1e-9) }, true),
    gauge('node_timex_sync_status', null, '1 while the kernel clock is synchronised, 0 otherwise.'),
    gauge('node_timex_maxerror_seconds', 'second', 'Maximum error bound of the clock.'),
    gauge('node_timex_estimated_error_seconds', 'second', 'Estimated error of the clock.'),
  ],
  sources: [
    promGuide({ exporter: 'node_exporter', port: 9100, job: 'node', host: 'web-1', intro: 'The timex collector is on by default: node_exporter exposes the kernel clock state that chrony, ntpd or systemd-timesyncd maintain, on :9100/metrics.' }),
    ddGuide({
      check: 'ntp',
      intro: 'The NTP check is on by default and compares the host clock with a pool server. Point it at your own time source if hosts cannot reach the internet.',
      config: `init_config:

instances:
  - host: pool.ntp.org
    offset_threshold: 60`,
    }),
    otelGuide({
      receiver: 'ntp',
      intro: 'The contrib NTP receiver queries a time server and reports the offset (in nanoseconds; Opsvorn converts it to seconds). It runs at most every 30 minutes.',
      config: `endpoint: pool.ntp.org:123
collection_interval: 30m`,
    }),
  ],
  logs: [],
  dashboards: [
    board({
      title: 'NTP clock sync',
      description: 'Clock offset and synchronisation per host.',
      vars: ['instance'],
      varMetric: 'node_timex_offset_seconds',
      rows: [
        row(
          3,
          qv('Hosts', `count:node_timex_offset_seconds${I}`, { unit: 'host' }),
          qv('Largest offset', [`max:node_timex_offset_seconds${I}`, `min:node_timex_offset_seconds${I}`], { formula: 'max(abs(a), abs(b))', unit: 'second', precision: 3, warn: 0.1, crit: 0.5 }),
          qv('Not synchronised', [`count:node_timex_sync_status${I}`, `sum:node_timex_sync_status${I}`], { formula: 'a - b', unit: 'host', crit: 1 }),
          qv('Worst error bound', `max:node_timex_maxerror_seconds${I}`, { unit: 'second', precision: 3 }),
        ),
        row(5, ts('Clock offset by host', `avg:node_timex_offset_seconds${I} by {instance}`, { unit: 'second', markers: [{ value: 0.1, label: '+100 ms', color: 'amber' }, { value: -0.1, label: '-100 ms', color: 'amber' }] }), ts('Estimated error by host', `max:node_timex_estimated_error_seconds${I} by {instance}`, { unit: 'second' })),
        row(5, top('Largest offsets', `avg:node_timex_offset_seconds${I} by {instance}`, { formula: 'abs(a)', unit: 'second', limit: 10 }), top('Synchronisation (1 = synced)', `min:node_timex_sync_status${I} by {instance}`, { reducer: 'min', limit: 10, order: 'asc' }), monitorSummary('ntp', { w: 4 })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('offset', 'Host clock is drifting', ['avg:node_timex_offset_seconds{*} by {instance}'], 'abs(a)', {
      critical: 0.5,
      warning: 0.1,
      window: 600,
      multiAlert: true,
      description: 'Absolute offset from the time source, averaged over 10 minutes.',
      message: msg('The clock of {{group.instance}} is {{value}}s off.', 'Check chronyc tracking (or timedatectl status) and that UDP 123 to the time source is open.'),
    }),
    metricMonitor('unsynced', 'Host clock is not synchronised', 'max:node_timex_sync_status{*} by {instance}', {
      critical: 1,
      comparator: '<',
      window: 900,
      aggregation: 'max',
      multiAlert: true,
      description: 'The kernel has reported the clock as unsynchronised for 15 minutes: the time daemon is stopped or cannot reach any source.',
      message: msg('{{group.instance}} has not been synchronised for 15 minutes.', 'Restart chronyd / systemd-timesyncd and check its sources.'),
    }),
  ],
  detection: { metricPrefixes: { prometheus: ['node_timex_'] } },
});
