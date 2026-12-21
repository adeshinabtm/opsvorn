import { agentGuide, board, count, ctr, ddGuide, definePack, fileLogsGuide, formulaMonitor, gauge, gg, logMonitor, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, shared, top, ts } from '../../build';

const H = '{host:$host}';
const cpuTime = (state: string, mode = state) => ({ otel: ctr('system.cpu.time', `state:${state}`, 100), prometheus: ctr('node_cpu_seconds_total', `mode:${mode}`, 100) });

export default definePack({
  id: 'linux',
  name: 'Linux',
  version: '1.0.0',
  category: 'os',
  description: 'CPU, load, memory, swap, disk space, disk I/O and network for every Linux host, plus kernel and syslog parsing (OOM kills, segfaults, SSH logins, sudo).',
  overview: `One view of every Linux host: CPU split by user, system, I/O wait and steal, load against the core count, memory and swap, the fullest filesystems, the busiest disks and network throughput. Kernel and syslog lines are parsed so OOM kills, segfaults, hung tasks, disk I/O errors, failed SSH logins and sudo commands become searchable events.

Metrics come from the Opsvorn agent or the Datadog Agent (system.* names), the OpenTelemetry Collector hostmetrics receiver or Prometheus node_exporter. CPU counters from the Collector and node_exporter are turned into percentages, so the same dashboard works with all three.`,
  logo: { monogram: 'Lx', color: '#E8A80C' },
  keywords: ['linux', 'host', 'server', 'vm', 'system', 'cpu', 'memory', 'disk', 'load', 'node_exporter', 'hostmetrics', 'syslog', 'kernel', 'oom', 'ubuntu', 'debian', 'rhel', 'amazon linux'],
  links: [
    { label: 'hostmetrics receiver', url: 'https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/receiver/hostmetricsreceiver' },
    { label: 'node_exporter', url: 'https://github.com/prometheus/node_exporter' },
  ],
  tagMap: { otel: { mount: 'mountpoint' }, prometheus: { host: 'instance', mount: 'mountpoint' } },
  metrics: [
    gauge('system.load.1', null, '1-minute load average.', { otel: 'system.cpu.load_average.1m', prometheus: 'node_load1' }, true),
    gauge('system.load.5', null, '5-minute load average.', { otel: 'system.cpu.load_average.5m', prometheus: 'node_load5' }),
    gauge('system.load.15', null, '15-minute load average.', { otel: 'system.cpu.load_average.15m', prometheus: 'node_load15' }),
    gauge('system.load.norm.5', null, '5-minute load average divided by the number of cores.'),
    shared(gauge('system.cpu.user', 'percent', 'CPU time in user space.', cpuTime('user'), true)),
    shared(gauge('system.cpu.system', 'percent', 'CPU time in the kernel.', cpuTime('system'))),
    shared(gauge('system.cpu.iowait', 'percent', 'CPU time waiting on disk I/O.', cpuTime('wait', 'iowait'))),
    shared(gauge('system.cpu.stolen', 'percent', 'CPU time taken by the hypervisor for other guests.', cpuTime('steal'))),
    shared(gauge('system.cpu.idle', 'percent', 'Idle CPU time.', cpuTime('idle'))),
    shared(gauge('system.mem.total', 'byte', 'Physical memory (sum the series: the Collector reports it per state).', { otel: 'system.memory.usage', prometheus: 'node_memory_MemTotal_bytes' })),
    shared(gauge('system.mem.usable', 'byte', 'Memory available to new processes: free memory plus reclaimable cache.', { otel: gg('system.memory.usage', 'state IN (free, buffered, cached, slab_reclaimable)'), prometheus: 'node_memory_MemAvailable_bytes' }, true)),
    shared(gauge('system.mem.used', 'byte', 'Memory in use by processes and the kernel.', { otel: gg('system.memory.usage', 'state:used') })),
    shared(gauge('system.mem.cached', 'byte', 'Page cache.', { otel: gg('system.memory.usage', 'state:cached'), prometheus: 'node_memory_Cached_bytes' })),
    shared(gauge('system.swap.used', 'byte', 'Swap in use.', { otel: gg('system.paging.usage', 'state:used') })),
    shared(gauge('system.swap.free', 'byte', 'Free swap.', { otel: gg('system.paging.usage', 'state:free'), prometheus: 'node_memory_SwapFree_bytes' })),
    shared(gauge('system.disk.total', 'byte', 'Filesystem size (sum the series: the Collector reports it per state).', { otel: 'system.filesystem.usage', prometheus: 'node_filesystem_size_bytes' })),
    shared(gauge('system.disk.free', 'byte', 'Filesystem space available to unprivileged users.', { otel: gg('system.filesystem.usage', 'state:free'), prometheus: 'node_filesystem_avail_bytes' }, true)),
    shared(gauge('system.io.util', 'percent', 'Share of time the device was busy.', { otel: ctr('system.disk.io_time', undefined, 100), prometheus: ctr('node_disk_io_time_seconds_total', undefined, 100) })),
    shared(gauge('system.io.rkb_s', 'kibibyte/second', 'Data read from the device.', { otel: ctr('system.disk.io', 'direction:read', 1 / 1024), prometheus: ctr('node_disk_read_bytes_total', undefined, 1 / 1024) })),
    shared(gauge('system.io.wkb_s', 'kibibyte/second', 'Data written to the device.', { otel: ctr('system.disk.io', 'direction:write', 1 / 1024), prometheus: ctr('node_disk_written_bytes_total', undefined, 1 / 1024) })),
    shared(rate('system.net.bytes_rcvd', 'byte/second', 'Network bytes received.', { otel: ctr('system.network.io', 'direction:receive'), prometheus: ctr('node_network_receive_bytes_total') })),
    shared(rate('system.net.bytes_sent', 'byte/second', 'Network bytes sent.', { otel: ctr('system.network.io', 'direction:transmit'), prometheus: ctr('node_network_transmit_bytes_total') })),
    shared(count('system.net.errors', 'error', 'Network receive and transmit errors.', { otel: ctr('system.network.errors'), prometheus: ctr('node_network_receive_errs_total') })),
    shared(gauge('system.processes.count', 'process', 'Processes on the host.', { otel: 'system.processes.count' })),
  ],
  sources: [
    agentGuide({ intro: 'The Opsvorn agent reports system.* metrics for the machine it runs on. Create a location under Locations (/locations) and copy its runner token; a location that no monitor uses only reports the host.' }),
    ddGuide({
      check: 'disk',
      intro: 'CPU, load, memory, I/O and network are on by default. Tune the disk check to skip pseudo filesystems, and tail the system logs.',
      config: `init_config:

instances:
  - use_mount: true
    file_system_exclude: [tmpfs, devtmpfs, overlay, squashfs]`,
      logs: `- type: file
  path: /var/log/syslog
  source: syslog
- type: file
  path: /var/log/auth.log
  source: auth
- type: file
  path: /var/log/kern.log
  source: kernel`,
    }),
    otelGuide({
      receiver: 'hostmetrics',
      intro: 'Run the contrib Collector on the host (or as a DaemonSet with the host root mounted and root_path set). Keep the default metrics: CPU time becomes percentages in Opsvorn.',
      config: `collection_interval: 15s
scrapers:
  cpu: {}
  load: {}
  memory: {}
  paging: {}
  disk: {}
  filesystem:
    exclude_fs_types: { fs_types: [tmpfs, devtmpfs, overlay, squashfs], match_type: strict }
  network: {}
  processes: {}`,
    }),
    promGuide({
      exporter: 'node_exporter',
      port: 9100,
      job: 'node',
      host: 'web-1',
      run: `docker run -d --name node-exporter --net=host --pid=host -v /:/host:ro,rslave \\
  quay.io/prometheus/node-exporter:latest --path.rootfs=/host`,
    }),
    fileLogsGuide({ source: 'syslog', paths: ['/var/log/syslog', '/var/log/auth.log', '/var/log/kern.log', '/var/log/messages', '/var/log/secure'] }),
  ],
  logs: [
    {
      source: 'syslog',
      title: 'System log',
      filter: 'source:(syslog OR kernel OR auth)',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: [
            '%{SYSLOGTIMESTAMP:syslog.timestamp} %{IPORHOST:syslog.hostname} %{DATA:syslog.appname}(?:\\[%{INT:syslog.pid:int}\\])?:\\s+(?:\\[\\s*%{NUMBER:kernel.uptime:float}\\]\\s+)?%{GREEDYDATA:msg}',
            '\\[\\s*%{NUMBER:kernel.uptime:float}\\]\\s+%{GREEDYDATA:msg}',
            '%{GREEDYDATA:msg}',
          ],
        },
        {
          type: 'grok',
          name: 'Details',
          source: 'msg',
          partial: true,
          rules: [
            'Killed process %{INT:process.pid:int} \\(%{DATA:process.name}\\)',
            '%{DATA:process.name}\\[%{INT:process.pid:int}\\]: segfault at',
            'task %{NOTSPACE:process.name}:%{INT:process.pid:int} blocked for more than %{INT:kernel.blocked_seconds:int} seconds',
            'I/O error, dev %{NOTSPACE:kernel.device},',
            'Failed password for (?:invalid user )?%{NOTSPACE:usr.name} from %{IPORHOST:network.client.ip} port %{INT:network.client.port:int}',
            'Invalid user %{NOTSPACE:usr.name} from %{IPORHOST:network.client.ip}',
            'Accepted %{WORD:ssh.method} for %{NOTSPACE:usr.name} from %{IPORHOST:network.client.ip} port %{INT:network.client.port:int}',
            '^%{NOTSPACE:usr.name} : .*COMMAND=%{GREEDYDATA:sudo.command}',
            '^\\(%{NOTSPACE:usr.name}\\) CMD \\(%{GREEDYDATA:cron.command}\\)',
          ],
        },
        {
          type: 'category',
          name: 'Event',
          target: 'linux.event',
          rules: [
            { query: '"Killed process"', value: 'oom_kill' },
            { query: '"out of memory"', value: 'oom_kill' },
            { query: 'segfault', value: 'segfault' },
            { query: '"blocked for more than"', value: 'hung_task' },
            { query: '"soft lockup"', value: 'soft_lockup' },
            { query: '"I/O error"', value: 'io_error' },
            { query: '"Link is Down"', value: 'link_down' },
            { query: '"Failed password"', value: 'ssh_failed' },
            { query: '"Invalid user"', value: 'ssh_failed' },
            { query: '@ssh.method:*', value: 'ssh_login' },
            { query: '@sudo.command:*', value: 'sudo' },
            { query: '@cron.command:*', value: 'cron' },
          ],
        },
        {
          type: 'category',
          name: 'Severity',
          target: 'level',
          rules: [
            { query: '@linux.event:(oom_kill OR segfault OR soft_lockup OR io_error)', value: 'error' },
            { query: '@linux.event:(hung_task OR link_down OR ssh_failed)', value: 'warn' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        'May  1 12:00:01 web-1 kernel: [1234567.890123] Out of memory: Killed process 4321 (java) total-vm:5321484kB, anon-rss:2061412kB, file-rss:21844kB, shmem-rss:0kB, UID:1000 pgtables:4560kB oom_score_adj:985',
        'Memory cgroup out of memory: Killed process 31337 (java) total-vm:5321484kB, anon-rss:2061412kB, file-rss:21844kB, shmem-rss:0kB, UID:1000 pgtables:4560kB oom_score_adj:985',
        '[1234569.100000] node[2211]: segfault at 0 ip 00007f3a2b1c4d5e sp 00007ffd1e2f3a40 error 4 in libc.so.6[7f3a2b000000+195000]',
        'May  1 12:00:04 web-1 kernel: [1234570.200000] INFO: task jbd2/nvme0n1p1-8:412 blocked for more than 120 seconds.',
        'May  1 12:00:05 web-1 sshd[2211]: Failed password for invalid user admin from 203.0.113.7 port 52222 ssh2',
        'May  1 12:00:06 web-1 sshd[2212]: Accepted publickey for deploy from 198.51.100.4 port 40022 ssh2: ED25519 SHA256:3f9a',
        'May  1 12:00:07 web-1 sudo:   deploy : TTY=pts/0 ; PWD=/home/deploy ; USER=root ; COMMAND=/usr/bin/systemctl restart nginx',
        'May  1 12:00:08 web-1 CRON[3001]: (root) CMD (/usr/local/bin/backup.sh --full)',
      ],
      expect: {
        '0': { status: 'error', '@linux.event': 'oom_kill', '@process.name': 'java', '@process.pid': 4321, '@syslog.appname': 'kernel', '@kernel.uptime': 1234567.890123 },
        '1': { status: 'error', '@linux.event': 'oom_kill', '@process.pid': 31337 },
        '2': { status: 'error', '@linux.event': 'segfault', '@process.name': 'node', '@process.pid': 2211 },
        '3': { status: 'warn', '@linux.event': 'hung_task', '@process.name': 'jbd2/nvme0n1p1-8', '@kernel.blocked_seconds': 120 },
        '4': { status: 'warn', '@linux.event': 'ssh_failed', '@usr.name': 'admin', '@network.client.ip': '203.0.113.7', '@syslog.appname': 'sshd', '@syslog.pid': 2211, message: 'Failed password for invalid user admin from 203.0.113.7 port 52222 ssh2' },
        '5': { '@linux.event': 'ssh_login', '@usr.name': 'deploy', '@ssh.method': 'publickey' },
        '6': { '@linux.event': 'sudo', '@usr.name': 'deploy', '@sudo.command': '/usr/bin/systemctl restart nginx' },
        '7': { '@linux.event': 'cron', '@usr.name': 'root', '@cron.command': '/usr/local/bin/backup.sh --full' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Linux hosts overview',
      description: 'CPU, load, memory, disks and network per host, with the kernel and auth events behind them.',
      vars: ['host'],
      varMetric: 'system.load.1',
      rows: [
        row(
          3,
          qv('Hosts', `count:system.load.1${H}`, { unit: 'host' }),
          qv('CPU busy', `avg:system.cpu.idle${H}`, { formula: '100 - a', unit: 'percent', warn: 80, crit: 90 }),
          qv('Memory in use', [`sum:system.mem.usable${H}`, `sum:system.mem.total${H}`], { formula: '100 - a / b * 100', unit: 'percent', warn: 85, crit: 95 }),
          qv('Load (1m)', `avg:system.load.1${H}`),
        ),
        row(
          5,
          ts('CPU', [`avg:system.cpu.user${H}`, `avg:system.cpu.system${H}`, `avg:system.cpu.iowait${H}`, `avg:system.cpu.stolen${H}`], { unit: 'percent', display: 'area', stacked: true }),
          ts('Load average', [`avg:system.load.1${H}`, `avg:system.load.5${H}`, `avg:system.load.15${H}`]),
        ),
        row(
          5,
          ts('Memory in use by host', [`sum:system.mem.usable${H} by {host}`, `sum:system.mem.total${H} by {host}`], { formulas: ['100 - a / b * 100'], unit: 'percent' }),
          ts('Swap used by host', `sum:system.swap.used${H} by {host}`, { unit: 'byte' }),
        ),
        row(
          5,
          top('Fullest filesystems', [`sum:system.disk.free${H} by {host,device}`, `sum:system.disk.total${H} by {host,device}`], { formula: '100 - a / b * 100', unit: 'percent' }),
          top('Busiest disks', `avg:system.io.util${H} by {host,device}`, { unit: 'percent' }),
          top('Busiest hosts', `avg:system.cpu.idle${H} by {host}`, { formula: '100 - a', unit: 'percent' }),
        ),
        row(
          5,
          ts('Disk throughput', [`sum:system.io.rkb_s${H}`, `sum:system.io.wkb_s${H}`], { unit: 'kibibyte/second' }),
          ts('Network', [`sum:system.net.bytes_rcvd${H}`, `sum:system.net.bytes_sent${H}`], { unit: 'byte/second' }),
        ),
        row(6, logStream('source:(syslog OR kernel OR auth) @linux.event:*', { title: 'Kernel and auth events', columns: ['host', 'status', 'linux.event', 'process.name', 'usr.name'], w: 8 }), monitorSummary('linux', { w: 4 })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('memory', 'Host is running out of memory', ['sum:system.mem.usable{*} by {host}', 'sum:system.mem.total{*} by {host}'], '100 - a / b * 100', {
      critical: 95,
      warning: 90,
      multiAlert: true,
      severity: 'high',
      description: 'Memory in use (everything but free memory and reclaimable cache) as a share of physical memory.',
      message: msg('{{group.host}} uses {{value}}% of its memory.', 'Find the largest processes (ps aux --sort=-rss | head) and look for OOM kills in the system log.'),
    }),
    formulaMonitor('disk', 'Filesystem is almost full', ['sum:system.disk.free{*} by {host,device}', 'sum:system.disk.total{*} by {host,device}'], '100 - a / b * 100', {
      critical: 95,
      warning: 90,
      window: 900,
      multiAlert: true,
      severity: 'high',
      description: 'Space in use per filesystem, from what unprivileged processes can still write.',
      message: msg('{{group.device}} on {{group.host}} is {{value}}% full.', 'Clean up logs and temporary files, or grow the volume before writes start to fail.'),
    }),
    formulaMonitor('cpu', 'Host CPU is saturated', ['avg:system.cpu.idle{*} by {host}'], '100 - a', {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'CPU busy (100 - idle), averaged over 15 minutes.',
      message: msg('{{group.host}} has been {{value}}% busy for 15 minutes.'),
    }),
    metricMonitor('load', 'Load is high for the core count', 'avg:system.load.norm.5{*} by {host}', {
      critical: 4,
      warning: 2,
      window: 900,
      multiAlert: true,
      recommended: false,
      description: '5-minute load average per core; above 1, processes queue for CPU or I/O.',
      message: msg('{{group.host}} has a load of {{value}} per core.'),
    }),
    logMonitor('oom', 'Processes are being killed for lack of memory', 'source:(syslog OR kernel) @linux.event:oom_kill', {
      critical: 0,
      groupBy: ['host'],
      severity: 'high',
      description: 'Any OOM kill in the kernel log, including memory cgroup (container) limits.',
      message: msg('{{group.host}} OOM-killed {{value}} process(es).', 'Check which process was killed (@process.name) and its memory limit.'),
    }),
    logMonitor('ssh-failures', 'Repeated failed SSH logins', 'source:(syslog OR auth) @linux.event:ssh_failed', {
      critical: 50,
      warning: 20,
      groupBy: ['host'],
      recommended: false,
      description: 'Failed password and invalid-user attempts per host over 5 minutes.',
      message: msg('{{value}} failed SSH logins on {{group.host}}.', 'Look at @network.client.ip for the source and consider fail2ban or key-only logins.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['node_'] },
    hostPlatforms: ['linux'],
    logSources: ['syslog', 'kernel', 'auth'],
  },
});
