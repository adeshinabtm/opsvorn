import { agentGuide, board, ddGuide, definePack, gauge, gg, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, row, top, ts } from '../../build';

const H = '{host:$host}';
const UNIT = /(?<systemd__unit>[\w@.:\\-]+\.(?:service|socket|timer|mount|target|path|scope|slice|swap|device))/.source;

export default definePack({
  id: 'systemd',
  name: 'systemd',
  version: '1.0.0',
  category: 'os',
  description: 'Failed units, restart loops, start-limit hits and OOM-killed services from systemd metrics and the journal.',
  overview: `systemd restarts crashing services quietly, so a unit can flap for hours before anyone notices. This pack counts units by state per host and parses the journal into events (failed, restart_scheduled, start_limit_hit, oom_killed, exited, started, stopped) with the unit, restart counter and exit status as attributes, then pages on failed units and restart loops.

Metrics come from node_exporter's systemd collector or the Datadog Agent's systemd check; journal entries from the Opsvorn Agent, the Datadog Agent, the OpenTelemetry Collector journald receiver, Fluent Bit or Vector.`,
  logo: { monogram: 'sd', color: '#30D475' },
  keywords: ['systemd', 'journald', 'journal', 'journalctl', 'units', 'services', 'restart loop', 'failed unit', 'systemctl', 'linux services'],
  links: [{ label: 'systemd.service', url: 'https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html' }],
  tagMap: { prometheus: { host: 'instance', unit: 'name' } },
  metrics: [
    gauge('systemd.units_by_state', 'unit', 'Units per state (tag state: active, failed, activating…). Sum it per host.', { prometheus: 'node_systemd_unit_state' }, true),
    gauge('systemd.unit.active', null, '1 while the unit is active.', { prometheus: gg('node_systemd_unit_state', 'state:active') }),
    gauge('systemd.unit.uptime', 'second', 'Time since the unit became active.'),
    gauge('systemd.socket.n_connections', 'connection', 'Connections currently open on socket units.', { prometheus: 'node_systemd_socket_current_connections' }),
  ],
  sources: [
    agentGuide({
      journal: true,
      intro:
        'The agent sends the entries of the journal: what systemd reports about its units, and what the services print. The metrics of the units need one of the other methods.',
    }),
    ddGuide({
      check: 'systemd',
      intro: 'List the units to report per unit; units_by_state covers every unit. The journal is collected as logs with source journald.',
      config: `init_config:

instances:
  - unit_names:
      - nginx.service
      - postgresql.service
      - docker.service`,
      logs: `- type: journald
  source: journald`,
    }),
    promGuide({
      exporter: 'node_exporter',
      port: 9100,
      job: 'node',
      host: 'web-1',
      intro: 'The systemd collector is off by default. Turn it on (it reads systemd over D-Bus) and keep the label set small with --collector.systemd.unit-include.',
      run: `node_exporter --collector.systemd \\
  --collector.systemd.unit-include='(nginx|postgresql|docker|ssh)\\.service'`,
    }),
    otelGuide({
      receiver: 'journald',
      signal: 'logs',
      intro: 'The contrib journald receiver reads the journal (mount /var/log/journal and run as root or in the systemd-journal group). The add operator sets the log source that this pack and its monitors look for.',
      config: `directory: /var/log/journal
priority: info
operators:
  - type: add
    field: attributes.source
    value: journald`,
    }),
  ],
  logs: [
    {
      source: 'journald',
      title: 'systemd journal',
      filter: 'source:journald',
      processors: [
        { type: 'message_remapper', name: 'Message', sources: ['MESSAGE', 'message'] },
        { type: 'remap', name: 'Unit', sources: ['UNIT', 'USER_UNIT', '_SYSTEMD_UNIT', '_SYSTEMD_USER_UNIT'], target: 'systemd.unit', preserveSource: true },
        { type: 'remap', name: 'Identifier', sources: ['SYSLOG_IDENTIFIER'], target: 'syslog.appname' },
        { type: 'remap', name: 'PID', sources: ['_PID'], target: 'process.pid', targetFormat: 'integer' },
        { type: 'remap', name: 'Priority', sources: ['PRIORITY'], target: 'syslog.severity', targetFormat: 'integer' },
        {
          type: 'grok',
          name: 'Unit events',
          partial: true,
          rules: [
            `^${UNIT}: Scheduled restart job, restart counter is at %{INT:systemd.restart_counter:int}`,
            `^${UNIT}: Main process exited, code=%{WORD:systemd.exit_code}, status=%{NOTSPACE:systemd.exit_status}`,
            `^${UNIT}: Failed with result '%{DATA:systemd.result}'`,
            `^Failed to start ${UNIT}`,
            `^${UNIT}: `,
            `^(?:Started|Stopped|Starting|Stopping) ${UNIT}`,
          ],
        },
        {
          type: 'category',
          name: 'Event',
          target: 'systemd.event',
          rules: [
            { query: '"Scheduled restart job"', value: 'restart_scheduled' },
            { query: '"Start request repeated too quickly"', value: 'start_limit_hit' },
            { query: '"killed by the OOM killer"', value: 'oom_killed' },
            { query: '"Failed with result"', value: 'failed' },
            { query: '"Failed to start"', value: 'failed' },
            { query: '"Main process exited"', value: 'exited' },
            { query: '"Deactivated successfully"', value: 'stopped' },
            { query: 'Started', value: 'started' },
            { query: 'Stopped', value: 'stopped' },
          ],
        },
        {
          type: 'category',
          name: 'Severity',
          target: 'level',
          rules: [
            { query: '@systemd.event:(failed OR start_limit_hit OR oom_killed)', value: 'error' },
            { query: '@systemd.event:restart_scheduled', value: 'warn' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level', 'syslog.severity'] },
      ],
      samples: [
        '{"MESSAGE":"nginx.service: Main process exited, code=exited, status=1/FAILURE","PRIORITY":"5","SYSLOG_IDENTIFIER":"systemd","_PID":"1","_SYSTEMD_UNIT":"init.scope","UNIT":"nginx.service","_HOSTNAME":"web-1"}',
        '{"MESSAGE":"nginx.service: Failed with result \'exit-code\'.","PRIORITY":"4","SYSLOG_IDENTIFIER":"systemd","UNIT":"nginx.service","_HOSTNAME":"web-1"}',
        '{"MESSAGE":"nginx.service: Scheduled restart job, restart counter is at 5.","PRIORITY":"6","SYSLOG_IDENTIFIER":"systemd","UNIT":"nginx.service","_HOSTNAME":"web-1"}',
        '{"MESSAGE":"Failed to start nginx.service - A high performance web server and a reverse proxy server.","PRIORITY":"3","SYSLOG_IDENTIFIER":"systemd","UNIT":"nginx.service","_HOSTNAME":"web-1"}',
        '{"MESSAGE":"worker@2.service: A process of this unit has been killed by the OOM killer.","PRIORITY":"4","SYSLOG_IDENTIFIER":"systemd","_SYSTEMD_UNIT":"init.scope","_HOSTNAME":"web-1"}',
        '{"MESSAGE":"Started backup.service - Nightly backup.","PRIORITY":"6","SYSLOG_IDENTIFIER":"systemd","UNIT":"backup.service","_HOSTNAME":"web-1"}',
        'nginx.service: Start request repeated too quickly.',
      ],
      expect: {
        '0': { status: 'info', '@systemd.event': 'exited', '@systemd.unit': 'nginx.service', '@systemd.exit_code': 'exited', '@systemd.exit_status': '1/FAILURE', '@process.pid': 1 },
        '1': { status: 'error', '@systemd.event': 'failed', '@systemd.result': 'exit-code', message: "nginx.service: Failed with result 'exit-code'." },
        '2': { status: 'warn', '@systemd.event': 'restart_scheduled', '@systemd.restart_counter': 5 },
        '3': { status: 'error', '@systemd.event': 'failed', '@systemd.unit': 'nginx.service' },
        '4': { status: 'error', '@systemd.event': 'oom_killed', '@systemd.unit': 'worker@2.service' },
        '5': { status: 'info', '@systemd.event': 'started', '@systemd.unit': 'backup.service' },
        '6': { status: 'error', '@systemd.event': 'start_limit_hit', '@systemd.unit': 'nginx.service' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'systemd units',
      description: 'Failed units per host, restart loops and the journal events behind them.',
      vars: ['host'],
      varMetric: 'systemd.units_by_state',
      rows: [
        row(
          3,
          qv('Failed units', `sum:systemd.units_by_state{host:$host, state:failed}`, { unit: 'unit', crit: 1 }),
          qv('Active units', `sum:systemd.units_by_state{host:$host, state:active}`, { unit: 'unit' }),
          qv('Restarts (journal)', lq('source:journald @systemd.event:restart_scheduled host:$host'), { reducer: 'sum', warn: 1, crit: 10 }),
          qv('Unit failures (journal)', lq('source:journald @systemd.event:(failed OR start_limit_hit OR oom_killed) host:$host'), { reducer: 'sum', crit: 1 }),
        ),
        row(
          5,
          ts('Failed units by host', `sum:systemd.units_by_state${H.replace('}', ', state:failed}')} by {host}`, { display: 'bars' }),
          ts('Journal events', lq('source:journald @systemd.event:(failed OR restart_scheduled OR start_limit_hit OR oom_killed) host:$host', { groupBy: ['@systemd.event'] }), { display: 'bars' }),
        ),
        row(
          5,
          top('Most restarted units (journal)', lq('source:journald @systemd.event:restart_scheduled host:$host', { groupBy: ['@systemd.unit'], limit: 10 }), { reducer: 'sum' }),
          top('Units by state', `sum:systemd.units_by_state${H} by {state}`, { reducer: 'last' }),
          monitorSummary('systemd', { w: 4 }),
        ),
        row(6, logStream('source:journald @systemd.event:(failed OR restart_scheduled OR start_limit_hit OR oom_killed OR exited) host:$host', { title: 'Unit failures and restarts', columns: ['host', 'status', 'systemd.event', 'systemd.unit', 'systemd.exit_status'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('failed-units', 'systemd units are failed', 'sum:systemd.units_by_state{state:failed} by {host}', {
      critical: 0,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      description: 'At least one unit has been in the failed state for 10 minutes.',
      message: msg('{{group.host}} has {{value}} failed unit(s).', 'Run systemctl --failed and journalctl -u <unit> -n 50 on the host.'),
    }),
    logMonitor('restart-loop', 'A service is in a restart loop', 'source:journald @systemd.event:restart_scheduled', {
      critical: 5,
      warning: 3,
      window: 900,
      groupBy: ['host', '@systemd.unit'],
      severity: 'high',
      description: 'systemd restarted the same unit several times in 15 minutes.',
      message: msg('{{group.@systemd.unit}} on {{group.host}} restarted {{value}} times.', 'The journal around the restarts shows the exit status (@systemd.exit_status) and the last lines of the service.'),
    }),
    logMonitor('start-limit', 'A service hit its start limit and stays down', 'source:journald @systemd.event:start_limit_hit', {
      critical: 0,
      groupBy: ['host', '@systemd.unit'],
      severity: 'high',
      description: 'systemd gave up restarting the unit (StartLimitBurst reached): it stays down until someone resets it.',
      message: msg('{{group.@systemd.unit}} on {{group.host}} hit its start limit and is down.', 'Fix the cause, then systemctl reset-failed <unit> && systemctl start <unit>.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['systemd.'], prometheus: ['node_systemd_'] },
    logSources: ['journald'],
  },
});
