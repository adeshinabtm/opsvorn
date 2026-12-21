import { board, ctr, ddGuide, definePack, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, shared, top, ts } from '../../build';

const H = '{host:$host}';
const cpuTime = (state: string, mode = state) => ({ otel: ctr('system.cpu.time', `state:${state}`, 100), prometheus: ctr('windows_cpu_time_total', `mode:${mode}`, 100) });
const EVENTS = 'source:windows.events';

export default definePack({
  id: 'windows',
  name: 'Windows Server',
  version: '1.0.0',
  category: 'os',
  description: 'CPU, memory, commit charge, processor queue, volumes, disk and network for Windows hosts, plus the Windows Event Log: service crashes, unexpected reboots, application crashes and failed logons.',
  overview: `Every Windows host on one page: CPU split by user, privileged and interrupt time, memory and commit charge, the non-paged pool, processor queue length, the fullest volumes, disk operations and network throughput. Windows Event Log records are mapped from their event IDs to readable events (service_crashed, unexpected_reboot, app_crash, logon_failed, account_locked…) with a proper status, so a crashing service pages instead of hiding in Event Viewer.

The pack is detected from hosts that report a Windows platform (Opsvorn agent or Datadog Agent), windows_exporter metrics or windows.events logs. The Datadog Agent uses the same system.* names on Windows and Linux: in a mixed fleet, tag Windows hosts (os:windows) and install with that tag filter.`,
  logo: { monogram: 'Wi', color: '#0078D4' },
  keywords: ['windows', 'windows server', 'host', 'server', 'vm', 'event log', 'eventlog', 'windows_exporter', 'wmi', 'perfmon', 'services', 'iis host', 'active directory'],
  links: [
    { label: 'windows_exporter', url: 'https://github.com/prometheus-community/windows_exporter' },
    { label: 'Event IDs reference', url: 'https://learn.microsoft.com/en-us/windows/security/threat-protection/auditing/advanced-security-audit-policy-settings' },
  ],
  tagMap: { prometheus: { host: 'instance', device: 'volume' }, otel: { device: 'mountpoint' } },
  metrics: [
    shared(gauge('system.cpu.user', 'percent', 'CPU time in user mode.', cpuTime('user'), true)),
    shared(gauge('system.cpu.system', 'percent', 'CPU time in privileged (kernel) mode.', cpuTime('system', 'privileged'))),
    shared(gauge('system.cpu.interrupt', 'percent', 'CPU time servicing hardware interrupts.', cpuTime('interrupt'))),
    shared(gauge('system.cpu.idle', 'percent', 'Idle CPU time.', cpuTime('idle'))),
    gauge('system.proc.queue_length', 'thread', 'Threads ready to run but waiting for a processor.', { prometheus: 'windows_system_processor_queue_length' }, true),
    shared(gauge('system.mem.total', 'byte', 'Physical memory (sum the series: the Collector reports it per state).', { otel: 'system.memory.usage', prometheus: 'windows_memory_physical_total_bytes' })),
    shared(gauge('system.mem.usable', 'byte', 'Memory available to processes without paging.', { otel: gg('system.memory.usage', 'state:free'), prometheus: 'windows_memory_available_bytes' }, true)),
    gauge('system.mem.committed', 'byte', 'Commit charge: virtual memory backed by RAM or the page file.', { prometheus: 'windows_memory_committed_bytes' }),
    gauge('system.mem.nonpaged', 'byte', 'Non-paged pool: kernel memory that can never be paged out (a classic driver leak).', { prometheus: 'windows_memory_pool_nonpaged_bytes' }),
    gauge('system.mem.pagefile.pct_free', 'fraction', 'Free share of the page file.'),
    shared(gauge('system.disk.total', 'byte', 'Volume size (sum the series: the Collector reports it per state).', { otel: 'system.filesystem.usage', prometheus: 'windows_logical_disk_size_bytes' })),
    shared(gauge('system.disk.free', 'byte', 'Free space on the volume.', { otel: gg('system.filesystem.usage', 'state:free'), prometheus: 'windows_logical_disk_free_bytes' }, true)),
    shared(gauge('system.io.r_s', 'operation/second', 'Disk reads.', { otel: ctr('system.disk.operations', 'direction:read'), prometheus: ctr('windows_logical_disk_reads_total') })),
    shared(gauge('system.io.w_s', 'operation/second', 'Disk writes.', { otel: ctr('system.disk.operations', 'direction:write'), prometheus: ctr('windows_logical_disk_writes_total') })),
    shared(rate('system.net.bytes_rcvd', 'byte/second', 'Network bytes received.', { otel: ctr('system.network.io', 'direction:receive'), prometheus: ctr('windows_net_bytes_received_total') })),
    shared(rate('system.net.bytes_sent', 'byte/second', 'Network bytes sent.', { otel: ctr('system.network.io', 'direction:transmit'), prometheus: ctr('windows_net_bytes_sent_total') })),
  ],
  sources: [
    {
      kind: 'vigil-agent',
      title: 'Opsvorn agent',
      scheme: 'datadog',
      steps: [
        {
          title: 'Create a location',
          body: 'The Opsvorn agent is the private-location runner. Create a location under Locations (/locations) and copy its runner token; a location that no monitor uses only reports the host.',
        },
        {
          title: 'Run the agent on the host',
          body: 'From a checkout of Opsvorn with Node.js installed, in PowerShell. It reports CPU, memory, disks and network every 15 seconds; tag the host so mixed fleets can be told apart.',
          snippet: {
            language: 'powershell',
            code: `$env:VIGIL_URL = "{{baseUrl}}"
$env:VIGIL_RUNNER_TOKEN = "<RUNNER_TOKEN>"
$env:VIGIL_HOST_TAGS = "env:prod,os:windows"
pnpm runner`,
          },
        },
      ],
    },
    ddGuide({
      check: 'win32_event_log',
      intro: 'System metrics are on by default. Collect the System, Application and Security channels as logs (logs_enabled: true in datadog.yaml).',
      config: `init_config:

instances:
  - path: System
    filters:
      type: [Error, Warning]`,
      logs: `- type: windows_event
  channel_path: System
  source: windows.events
- type: windows_event
  channel_path: Application
  source: windows.events
- type: windows_event
  channel_path: Security
  source: windows.events`,
    }),
    otelGuide({
      receiver: 'hostmetrics',
      intro: 'Run the contrib Collector as a Windows service. For event logs, add one windowseventlog receiver per channel to a logs pipeline and set the source with a resource processor (source: windows.events).',
      config: `collection_interval: 15s
scrapers:
  cpu: {}
  memory: {}
  paging: {}
  disk: {}
  filesystem: {}
  network: {}`,
    }),
    promGuide({
      exporter: 'windows_exporter',
      port: 9182,
      job: 'windows',
      host: 'win-1',
      run: `# PowerShell, as Administrator
msiexec /i windows_exporter-amd64.msi ENABLED_COLLECTORS="cpu,cs,logical_disk,memory,net,os,service,system"`,
    }),
  ],
  logs: [
    {
      source: 'windows.events',
      title: 'Windows Event Log',
      filter: EVENTS,
      processors: [
        { type: 'remap', name: 'Event ID', sources: ['EventID', 'event_id.id', 'event_id', 'Event.System.EventID.value', 'Event.System.EventID'], target: 'evt.id', targetFormat: 'integer' },
        { type: 'remap', name: 'Provider', sources: ['ProviderName', 'provider.name', 'Event.System.Provider.Name'], target: 'evt.provider' },
        { type: 'remap', name: 'Channel', sources: ['Channel', 'channel', 'Event.System.Channel'], target: 'evt.channel' },
        { type: 'remap', name: 'Level', sources: ['Level', 'level', 'Event.System.Level'], target: 'evt.level', targetFormat: 'string' },
        {
          type: 'lookup',
          name: 'Event',
          source: 'evt.id',
          target: 'windows.event',
          table: {
            '41': 'unexpected_reboot',
            '6008': 'unexpected_shutdown',
            '1074': 'shutdown',
            '7000': 'service_start_failed',
            '7023': 'service_crashed',
            '7031': 'service_crashed',
            '7034': 'service_crashed',
            '7036': 'service_state',
            '1000': 'app_crash',
            '1002': 'app_hang',
            '2004': 'low_memory',
            '7': 'disk_error',
            '51': 'disk_error',
            '153': 'disk_error',
            '4624': 'logon',
            '4625': 'logon_failed',
            '4740': 'account_locked',
            '4720': 'account_created',
            '4732': 'group_member_added',
            '1102': 'audit_log_cleared',
          },
        },
        {
          type: 'lookup',
          name: 'Level name',
          source: 'evt.level',
          target: 'level',
          caseInsensitive: true,
          table: { '0': 'info', '1': 'critical', '2': 'error', '3': 'warn', '4': 'info', '5': 'debug', critical: 'critical', error: 'error', warning: 'warn', information: 'info', verbose: 'debug' },
        },
        {
          type: 'category',
          name: 'Security events',
          target: 'level',
          rules: [
            { query: '@windows.event:(logon_failed OR account_locked OR audit_log_cleared)', value: 'warn' },
            { query: '@windows.event:(unexpected_reboot OR service_crashed OR disk_error)', value: 'error' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['Message', 'message', 'Event.RenderingInfo.Message'] },
        {
          type: 'grok',
          name: 'Details',
          partial: true,
          rules: [
            'The %{DATA:service.display_name} service terminated unexpectedly',
            'The %{DATA:service.display_name} service failed to start',
            'Faulting application name: %{NOTSPACE:process.name},',
            'Account Name:\\s+%{NOTSPACE:usr.name}\\s+Account Domain%{DATA}Source Network Address:\\s+%{IPORHOST:network.client.ip}',
            'Account Name:\\s+%{NOTSPACE:usr.name}\\s+Account Domain',
          ],
        },
      ],
      samples: [
        '{"ProviderName":"Service Control Manager","EventID":7031,"Level":2,"Channel":"System","Computer":"WIN-1","Message":"The Print Spooler service terminated unexpectedly.  It has done this 1 time(s).  The following corrective action will be taken in 60000 milliseconds: Restart the service."}',
        '{"Event":{"System":{"Provider":{"Name":"Microsoft-Windows-Kernel-Power"},"EventID":"41","Level":"1","Channel":"System","Computer":"WIN-1"},"RenderingInfo":{"Message":"The system has rebooted without cleanly shutting down first."}}}',
        '{"ProviderName":"Application Error","EventID":1000,"Level":2,"Channel":"Application","Message":"Faulting application name: w3wp.exe, version: 10.0.20348.1, time stamp: 0x8a1b2c3d"}',
        '{"ProviderName":"Microsoft-Windows-Security-Auditing","EventID":4625,"Level":0,"Channel":"Security","Message":"An account failed to log on. Subject: Security ID: NULL SID Account For Which Logon Failed: Account Name:  administrator  Account Domain:  WIN-1 Network Information: Source Network Address: 203.0.113.7 Source Port: 0"}',
        '{"provider":{"name":"Service Control Manager"},"event_id":{"id":7036},"level":"Information","channel":"System","message":"The Windows Update service entered the running state."}',
      ],
      expect: {
        '0': { status: 'error', '@windows.event': 'service_crashed', '@evt.id': 7031, '@evt.provider': 'Service Control Manager', '@service.display_name': 'Print Spooler' },
        '1': { status: 'error', '@windows.event': 'unexpected_reboot', '@evt.channel': 'System', message: 'The system has rebooted without cleanly shutting down first.' },
        '2': { status: 'error', '@windows.event': 'app_crash', '@process.name': 'w3wp.exe' },
        '3': { status: 'warn', '@windows.event': 'logon_failed', '@usr.name': 'administrator', '@network.client.ip': '203.0.113.7' },
        '4': { status: 'info', '@windows.event': 'service_state', '@evt.id': 7036, message: 'The Windows Update service entered the running state.' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Windows hosts overview',
      description: 'CPU, memory, volumes, disks and network per Windows host, with the Event Log errors behind them.',
      vars: ['host'],
      varMetric: 'system.mem.usable',
      rows: [
        row(
          3,
          qv('Hosts', `count:system.mem.usable${H}`, { unit: 'host' }),
          qv('CPU busy', `avg:system.cpu.idle${H}`, { formula: '100 - a', unit: 'percent', warn: 80, crit: 90 }),
          qv('Memory in use', [`sum:system.mem.usable${H}`, `sum:system.mem.total${H}`], { formula: '100 - a / b * 100', unit: 'percent', warn: 85, crit: 95 }),
          qv('Processor queue', `avg:system.proc.queue_length${H}`, { unit: 'thread', warn: 5, crit: 10 }),
        ),
        row(
          5,
          ts('CPU', [`avg:system.cpu.user${H}`, `avg:system.cpu.system${H}`, `avg:system.cpu.interrupt${H}`], { unit: 'percent', display: 'area', stacked: true }),
          ts('Commit charge and non-paged pool', [`sum:system.mem.committed${H}`, `sum:system.mem.nonpaged${H}`], { unit: 'byte' }),
        ),
        row(
          5,
          top('Fullest volumes', [`sum:system.disk.free${H} by {host,device}`, `sum:system.disk.total${H} by {host,device}`], { formula: '100 - a / b * 100', unit: 'percent' }),
          top('Busiest hosts', `avg:system.cpu.idle${H} by {host}`, { formula: '100 - a', unit: 'percent' }),
          top('Least free memory', [`sum:system.mem.usable${H} by {host}`, `sum:system.mem.total${H} by {host}`], { formula: '100 - a / b * 100', unit: 'percent' }),
        ),
        row(
          5,
          ts('Disk operations', [`sum:system.io.r_s${H}`, `sum:system.io.w_s${H}`], { unit: 'operation/second' }),
          ts('Network', [`sum:system.net.bytes_rcvd${H}`, `sum:system.net.bytes_sent${H}`], { unit: 'byte/second' }),
        ),
        row(6, logStream(`${EVENTS} status:(error OR critical OR warn)`, { title: 'Event Log errors and warnings', columns: ['host', 'status', 'windows.event', 'evt.provider', 'evt.id'], w: 8 }), monitorSummary('windows', { w: 4 })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('memory', 'Windows host is running out of memory', ['sum:system.mem.usable{*} by {host}', 'sum:system.mem.total{*} by {host}'], '100 - a / b * 100', {
      critical: 95,
      warning: 90,
      multiAlert: true,
      severity: 'high',
      description: 'Memory in use as a share of physical memory.',
      message: msg('{{group.host}} uses {{value}}% of its memory.', 'Open Resource Monitor or Get-Process | Sort-Object WS -Descending to find the largest processes.'),
    }),
    formulaMonitor('disk', 'Volume is almost full', ['sum:system.disk.free{*} by {host,device}', 'sum:system.disk.total{*} by {host,device}'], '100 - a / b * 100', {
      critical: 95,
      warning: 90,
      window: 900,
      multiAlert: true,
      severity: 'high',
      description: 'Space in use per volume.',
      message: msg('{{group.device}} on {{group.host}} is {{value}}% full.', 'Clean up C:\\Windows\\Temp, IIS logs and old updates (Disk Cleanup), or extend the volume.'),
    }),
    formulaMonitor('cpu', 'Windows host CPU is saturated', ['avg:system.cpu.idle{*} by {host}'], '100 - a', {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'CPU busy (100 - idle), averaged over 15 minutes.',
      message: msg('{{group.host}} has been {{value}}% busy for 15 minutes.'),
    }),
    metricMonitor('processor-queue', 'Threads are queuing for CPU', 'avg:system.proc.queue_length{*} by {host}', {
      critical: 10,
      warning: 5,
      window: 900,
      multiAlert: true,
      recommended: false,
      description: 'Sustained processor queue length; more than about two per core means CPU contention.',
      message: msg('{{value}} threads are waiting for a processor on {{group.host}}.'),
    }),
    logMonitor('service-crashed', 'A Windows service crashed', `${EVENTS} @windows.event:(service_crashed OR service_start_failed)`, {
      critical: 0,
      groupBy: ['host'],
      severity: 'high',
      description: 'Service Control Manager events 7000, 7023, 7031 and 7034.',
      message: msg('{{value}} service crash(es) on {{group.host}}.', 'The log lists the service (@service.display_name); check its own log and the recovery actions in services.msc.'),
    }),
    logMonitor('unexpected-reboot', 'Windows host rebooted unexpectedly', `${EVENTS} @windows.event:(unexpected_reboot OR unexpected_shutdown)`, {
      critical: 0,
      groupBy: ['host'],
      severity: 'high',
      description: 'Kernel-Power 41 or EventLog 6008: the host went down without a clean shutdown (power loss, bugcheck, hang).',
      message: msg('{{group.host}} rebooted without a clean shutdown.', 'Look for a bugcheck (minidump in C:\\Windows\\Minidump) and hypervisor events around the time.'),
    }),
    logMonitor('logon-failures', 'Repeated failed logons', `${EVENTS} @windows.event:(logon_failed OR account_locked)`, {
      critical: 50,
      warning: 20,
      groupBy: ['host'],
      recommended: false,
      description: 'Security events 4625 and 4740 per host over 5 minutes.',
      message: msg('{{value}} failed logons on {{group.host}}.', 'Check @usr.name and @network.client.ip for password spraying.'),
    }),
  ],
  detection: {
    byMetricNames: false,
    metricPrefixes: { prometheus: ['windows_'] },
    hostPlatforms: ['windows'],
    logSources: ['windows.events'],
  },
});
