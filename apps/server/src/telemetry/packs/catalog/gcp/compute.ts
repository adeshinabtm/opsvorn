import { board, cloudGuide, count, definePack, formulaMonitor, gauge, logMonitor, logStream, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{project_id:$project,zone:$zone,instance_name:$instance}';
const BY = 'by {instance_name}';
const M = 'gcp.gce.instance';

export default definePack({
  id: 'gcp-compute',
  name: 'Google Compute Engine',
  version: '1.0.0',
  category: 'gcp',
  description: 'CPU, memory, network, disk throughput and firewall drops for Compute Engine VM instances.',
  overview: `Every VM in your projects without an agent: CPU utilization, guest memory from the balloon driver, network and disk throughput and operations, and packets dropped by firewall rules.

Compute Engine instances also appear on the Infrastructure page as hosts. Install the Linux or Windows pack alongside for process, filesystem and OS-level detail from the Opsvorn agent or the Ops Agent.`,
  logo: { monogram: 'GCE', color: '#4285F4' },
  keywords: ['gcp', 'google cloud', 'compute engine', 'gce', 'vm', 'instance', 'cloud monitoring'],
  links: [{ label: 'Compute Engine metrics', url: 'https://cloud.google.com/monitoring/api/metrics_gcp_c#gcp-compute' }],
  metrics: [
    gauge(`${M}.cpu.utilization`, 'fraction', 'CPU in use as a share of the allocated vCPUs (0 to 1).', undefined, true),
    gauge(`${M}.memory.balloon.ram_used`, 'byte', 'Guest memory in use, from the balloon driver.'),
    gauge(`${M}.memory.balloon.ram_size`, 'byte', 'Guest memory size.'),
    count(`${M}.network.received_bytes_count`, 'byte', 'Bytes received from the network.'),
    count(`${M}.network.sent_bytes_count`, 'byte', 'Bytes sent over the network.'),
    count(`${M}.disk.read_bytes_count`, 'byte', 'Bytes read from disks.'),
    count(`${M}.disk.write_bytes_count`, 'byte', 'Bytes written to disks.'),
    count(`${M}.disk.read_ops_count`, 'operation', 'Disk read operations.'),
    count(`${M}.disk.write_ops_count`, 'operation', 'Disk write operations.'),
    count(`${M}.firewall.dropped_packets_count`, 'packet', 'Incoming packets dropped by the firewall.'),
  ],
  sources: [
    cloudGuide({
      provider: 'gcp',
      service: 'Compute Engine',
      namespace: 'compute.googleapis.com',
      extra: 'Route the VM logs (syslog, serial port, the Ops Agent) to the Pub/Sub log sink; they arrive with source gcp.gce_instance and the instance as host.',
    }),
  ],
  dashboards: [
    board({
      title: 'Google Compute Engine overview',
      description: 'CPU, memory, network and disk for Compute Engine instances.',
      vars: [{ name: 'project', tag: 'project_id' }, 'zone', { name: 'instance', tag: 'instance_name' }],
      varMetric: `${M}.cpu.utilization`,
      rows: [
        row(
          3,
          qv('Instances reporting', `count_not_null(avg:${M}.cpu.utilization${F} ${BY})`, { reducer: 'last', precision: 0 }),
          qv('Average CPU', `avg:${M}.cpu.utilization${F}`, { unit: 'fraction', warn: 0.8, crit: 0.9, sparkline: true }),
          qv('Network in', `sum:${M}.network.received_bytes_count${F}.as_rate()`, { unit: 'byte/second', sparkline: true }),
          qv('Dropped by the firewall', `sum:${M}.firewall.dropped_packets_count${F}`, { reducer: 'sum', precision: 0 }),
        ),
        row(
          5,
          ts('CPU by instance', `avg:${M}.cpu.utilization${F} ${BY}`, { unit: 'fraction', markers: [{ value: 0.9, label: '90%', color: 'red' }] }),
          ts('Memory used by instance', `avg:${M}.memory.balloon.ram_used${F} ${BY}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('Network throughput', [`sum:${M}.network.received_bytes_count${F}.as_rate()`, `sum:${M}.network.sent_bytes_count${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Disk throughput', [`sum:${M}.disk.read_bytes_count${F}.as_rate()`, `sum:${M}.disk.write_bytes_count${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Disk operations', [`sum:${M}.disk.read_ops_count${F}.as_rate()`, `sum:${M}.disk.write_ops_count${F}.as_rate()`], { unit: 'operation/second', w: 4 }),
        ),
        row(
          5,
          top('Busiest instances', `avg:${M}.cpu.utilization${F} ${BY}`, { unit: 'fraction' }),
          top('Most network traffic', `sum:${M}.network.sent_bytes_count${F} ${BY}.as_rate()`, { unit: 'byte/second' }),
          monitorSummary('gcp-compute', { w: 4 }),
        ),
        row(6, logStream('source:gcp.gce_instance', { title: 'Instance logs', columns: ['host'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('cpu-high', 'Compute Engine instance CPU is high', [`avg:${M}.cpu.utilization{*} ${BY}`], 'a * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average CPU utilization over 15 minutes.',
      message: msg('Instance {{group.instance_name}} has averaged {{value}}% CPU for 15 minutes.', 'Find the busy process, or move the VM to a larger machine type or a managed instance group that scales out.'),
    }),
    formulaMonitor('memory-high', 'Compute Engine instance memory is nearly full', [`avg:${M}.memory.balloon.ram_used{*} ${BY}`, `avg:${M}.memory.balloon.ram_size{*} ${BY}`], 'a / b * 100', {
      critical: 95,
      warning: 90,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Guest memory in use as a share of the VM memory, from the balloon driver.',
      message: msg('Instance {{group.instance_name}} uses {{value}}% of its memory.', 'The kernel OOM killer will stop processes soon: find the largest process or resize the VM.'),
    }),
    logMonitor('oom-kills', 'Out-of-memory kills on Compute Engine', 'source:gcp.gce_instance "Out of memory"', {
      critical: 0,
      window: 900,
      groupBy: ['host'],
      recommended: false,
      multiAlert: true,
      description: 'The kernel killed a process for lack of memory.',
      message: msg('The kernel on {{group.host}} killed {{value}} processes for lack of memory.', 'Find the process in the instance logs and resize the VM or cap the process memory.'),
    }),
  ],
  detection: {
    cloud: 'gcp',
    metricPrefixes: { datadog: ['gcp.gce.'] },
    hostSources: ['gcp'],
    logSources: ['gcp.gce_instance'],
  },
});
