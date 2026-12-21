import { board, cloudGuide, definePack, dist, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{subscription_id:$subscription,resource_group:$resource_group,region:$region,name:$vm}';
const BY = 'by {name}';
const M = 'azure.vm';

export default definePack({
  id: 'azure-vm',
  name: 'Azure Virtual Machines',
  version: '1.0.0',
  category: 'azure',
  description: 'CPU, available memory, availability, network, disk throughput, IOPS and burst credits for Azure virtual machines.',
  overview: `Every virtual machine in the connected subscriptions on one board: CPU, available memory, the VM availability signal, network and disk throughput, disk operations and queue depth, how much of the provisioned disk IOPS is consumed, and the CPU credits left on burstable B-series sizes.

The VMs also show up as hosts (source azure) in the infrastructure list, so the metrics line up with agent data from the same machines. The log stream shows Activity Log operations on the VMs: starts, stops, resizes and deallocations.`,
  logo: { monogram: 'VM', color: '#0078D4' },
  keywords: ['azure', 'microsoft', 'virtual machine', 'vm', 'compute', 'iaas', 'azure monitor'],
  links: [
    { label: 'Supported metrics for virtual machines', url: 'https://learn.microsoft.com/azure/azure-monitor/reference/supported-metrics/microsoft-compute-virtualmachines-metrics' },
    { label: 'VM availability metric', url: 'https://learn.microsoft.com/azure/virtual-machines/monitor-vm-reference' },
  ],
  metrics: [
    dist(`${M}.percentage_cpu`, 'percent', 'Percentage of allocated compute units in use.', undefined, true),
    dist(`${M}.available_memory_bytes`, 'byte', 'Memory immediately available to processes.'),
    dist(`${M}.vm_availability_metric`, null, 'VM availability: 1 when the VM is available, 0 when it is not.'),
    dist(`${M}.network_in_total`, 'byte', 'Bytes received on all network interfaces.'),
    dist(`${M}.network_out_total`, 'byte', 'Bytes sent on all network interfaces.'),
    dist(`${M}.disk_read_bytes`, 'byte', 'Bytes read from all disks.'),
    dist(`${M}.disk_write_bytes`, 'byte', 'Bytes written to all disks.'),
    dist(`${M}.disk_read_operations_sec`, 'operation/second', 'Disk read operations per second.'),
    dist(`${M}.disk_write_operations_sec`, 'operation/second', 'Disk write operations per second.'),
    dist(`${M}.os_disk_queue_depth`, 'request', 'Outstanding I/O requests on the OS disk.'),
    dist(`${M}.os_disk_iops_consumed_percentage`, 'percent', 'Share of the OS disk provisioned IOPS in use.'),
    dist(`${M}.data_disk_iops_consumed_percentage`, 'percent', 'Share of the data disks provisioned IOPS in use.'),
    dist(`${M}.cpu_credits_remaining`, null, 'CPU credits left to burst (B-series sizes).'),
  ],
  sources: [
    cloudGuide({
      provider: 'azure',
      service: 'virtual machine',
      namespace: 'Microsoft.Compute/virtualMachines',
      extra: 'For guest-level metrics and logs, install the Opsvorn agent or the OpenTelemetry Collector on the VMs as well. To see VM operations, stream the subscription Activity Log to the Opsvorn Event Hub; it arrives with source azure.activity_log.',
    }),
  ],
  dashboards: [
    board({
      title: 'Azure Virtual Machines overview',
      description: 'CPU, memory, availability, network and disks of Azure VMs.',
      vars: [{ name: 'subscription', tag: 'subscription_id' }, 'resource_group', 'region', { name: 'vm', tag: 'name' }],
      varMetric: `${M}.percentage_cpu`,
      rows: [
        row(
          3,
          qv('Average CPU', `avg:${M}.percentage_cpu${F}`, { unit: 'percent', warn: 70, crit: 90, sparkline: true }),
          qv('VMs reporting', `count_not_null(avg:${M}.percentage_cpu${F} ${BY})`, { reducer: 'last', precision: 0 }),
          qv('VMs unavailable', `count_nonzero(1 - min:${M}.vm_availability_metric${F} ${BY})`, { reducer: 'last', precision: 0, crit: 1 }),
          qv('Least available memory', `min:${M}.available_memory_bytes${F}`, { reducer: 'min', unit: 'byte', warn: 1073741824, crit: 268435456, below: true }),
        ),
        row(
          5,
          ts('CPU by VM', `avg:${M}.percentage_cpu${F} ${BY}`, { unit: 'percent', markers: [{ value: 90, label: 'hot', color: 'red' }] }),
          ts('Available memory by VM', `min:${M}.available_memory_bytes${F} ${BY}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('Network in and out', [`sum:${M}.network_in_total${F}.as_rate()`, `sum:${M}.network_out_total${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Disk read and write throughput', [`sum:${M}.disk_read_bytes${F}.as_rate()`, `sum:${M}.disk_write_bytes${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('Disk IOPS by VM', [`avg:${M}.disk_read_operations_sec${F} ${BY}`, `avg:${M}.disk_write_operations_sec${F} ${BY}`], { unit: 'operation/second', formulas: 'a + b', w: 4 }),
        ),
        row(
          5,
          ts('OS disk queue depth', `avg:${M}.os_disk_queue_depth${F} ${BY}`, { w: 4 }),
          ts('Provisioned disk IOPS consumed', [`max:${M}.os_disk_iops_consumed_percentage${F}`, `max:${M}.data_disk_iops_consumed_percentage${F}`], { unit: 'percent', w: 4, markers: [{ value: 95, label: 'throttling', color: 'red' }] }),
          ts('CPU credits remaining (B-series)', `min:${M}.cpu_credits_remaining${F} ${BY}`, { w: 4 }),
        ),
        row(
          5,
          top('Busiest VMs', `avg:${M}.percentage_cpu${F} ${BY}`, { unit: 'percent' }),
          top('Least available memory', `min:${M}.available_memory_bytes${F} ${BY}`, { unit: 'byte', reducer: 'min', order: 'asc' }),
          monitorSummary('azure-vm', { w: 4 }),
        ),
        row(6, logStream('source:azure.activity_log resource_provider:microsoft.compute', { title: 'VM operations (Activity Log)', columns: ['service', 'azure.operation_name', 'azure.result_type'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('cpu-high', 'Azure VM CPU is high', `avg:${M}.percentage_cpu{*} ${BY}`, {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average CPU over 15 minutes, per VM.',
      message: msg('Azure VM {{group.name}} has averaged {{value}}% CPU for 15 minutes.', 'Find the busy process on the VM, scale out the scale set, or resize to a larger size.'),
    }),
    metricMonitor('unavailable', 'Azure VM is unavailable', `min:${M}.vm_availability_metric{*} ${BY}`, {
      critical: 1,
      comparator: '<',
      window: 300,
      aggregation: 'max',
      severity: 'critical',
      multiAlert: true,
      description: 'The VM availability metric stayed below 1 for five minutes: the platform reports the VM as down.',
      message: msg('Azure VM {{group.name}} has been unavailable for five minutes.', 'Check Resource Health for a platform event, and the boot diagnostics and serial console for a guest crash.'),
    }),
    metricMonitor('memory-low', 'Azure VM available memory is low', `min:${M}.available_memory_bytes{*} ${BY}`, {
      critical: 268435456,
      warning: 536870912,
      comparator: '<',
      window: 900,
      aggregation: 'avg',
      multiAlert: true,
      description: 'Less than 256 MiB of memory available on average over 15 minutes (512 MiB warns).',
      message: msg('Azure VM {{group.name}} has only {{value}} bytes of memory available.', 'Look for a memory leak or a runaway process, or resize the VM.'),
    }),
    metricMonitor('disk-iops-throttled', 'Azure VM OS disk IOPS is exhausted', `max:${M}.os_disk_iops_consumed_percentage{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      aggregation: 'avg',
      recommended: false,
      multiAlert: true,
      description: 'The OS disk uses nearly all of its provisioned IOPS; past 100% Azure throttles it.',
      message: msg('The OS disk of {{group.name}} is using {{value}}% of its provisioned IOPS.', 'Move I/O-heavy data to a data disk, pick a faster disk tier, or turn on disk bursting.'),
    }),
    metricMonitor('cpu-credits-low', 'Azure VM is running out of CPU credits', `min:${M}.cpu_credits_remaining{*} ${BY}`, {
      critical: 10,
      warning: 50,
      comparator: '<',
      window: 900,
      aggregation: 'avg',
      recommended: false,
      multiAlert: true,
      description: 'A burstable B-series VM is low on CPU credits; at zero it is held to its baseline CPU.',
      message: msg('Burstable VM {{group.name}} has {{value}} CPU credits left.', 'Lower the sustained CPU use or move to a non-burstable size.'),
    }),
  ],
  detection: {
    cloud: 'azure',
    metricPrefixes: { datadog: ['azure.vm.'] },
    hostSources: ['azure'],
  },
});
