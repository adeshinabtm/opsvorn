import { board, cloudGuide, definePack, dist, metricMonitor, monitorSummary, msg, qv, row, table, top, ts } from '../../build';

const F = '{region:$region,host:$host}';

export default definePack({
  id: 'aws-ec2',
  name: 'Amazon EC2',
  version: '1.0.0',
  category: 'aws',
  description: 'CPU, network, EBS throughput, status checks and CPU credits for every EC2 instance.',
  overview: `Every EC2 instance on one screen: CPU utilization, network in and out, EBS reads and writes, failed status checks and the CPU credit balance of burstable instances.

Metrics come from CloudWatch through the AWS integration. Each instance appears as a host named by its instance ID, so the Linux and Windows packs can add agent metrics to the same host.`,
  logo: { monogram: 'EC2', color: '#ED7100' },
  keywords: ['aws', 'amazon', 'ec2', 'instance', 'vm', 'cloudwatch', 'ebs', 'burstable'],
  links: [{ label: 'EC2 CloudWatch metrics', url: 'https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/viewing_metrics_with_cloudwatch.html' }],
  metrics: [
    dist('aws.ec2.cpuutilization', 'percent', 'CPU utilization of the instance.', undefined, true),
    dist('aws.ec2.network_in', 'byte', 'Bytes received on all network interfaces in the period.'),
    dist('aws.ec2.network_out', 'byte', 'Bytes sent on all network interfaces in the period.'),
    dist('aws.ec2.ebsread_bytes', 'byte', 'Bytes read from attached EBS volumes in the period.'),
    dist('aws.ec2.ebswrite_bytes', 'byte', 'Bytes written to attached EBS volumes in the period.'),
    dist('aws.ec2.ebsread_ops', 'operation', 'Read operations on attached EBS volumes in the period.'),
    dist('aws.ec2.ebswrite_ops', 'operation', 'Write operations on attached EBS volumes in the period.'),
    dist('aws.ec2.status_check_failed', null, '1 when either status check failed.'),
    dist('aws.ec2.status_check_failed_instance', null, '1 when the instance status check (the guest OS) failed.'),
    dist('aws.ec2.status_check_failed_system', null, '1 when the system status check (AWS hardware or network) failed.'),
    dist('aws.ec2.cpucredit_balance', 'credit', 'CPU credits banked by a burstable (T family) instance.'),
  ],
  sources: [
    cloudGuide({
      provider: 'aws',
      service: 'EC2',
      namespace: 'AWS/EC2',
      extra: 'Enable detailed monitoring on the instances you care about to get one-minute datapoints instead of five-minute ones. Install the Opsvorn Agent on an instance to add memory, disk and process metrics under the same host.',
    }),
  ],
  dashboards: [
    board({
      title: 'Amazon EC2 overview',
      description: 'CPU, network, EBS and status checks for every EC2 instance.',
      vars: ['region', 'host'],
      varMetric: 'aws.ec2.cpuutilization',
      rows: [
        row(
          3,
          qv('Instances reporting', `count_not_null(avg:aws.ec2.cpuutilization${F} by {host})`, { reducer: 'last', precision: 0 }),
          qv('Average CPU', `avg:aws.ec2.cpuutilization${F}`, { unit: 'percent', warn: 70, crit: 90, sparkline: true }),
          qv('Instances failing status checks', `count_nonzero(max:aws.ec2.status_check_failed${F} by {host})`, { reducer: 'last', precision: 0, crit: 1 }),
          qv('Lowest CPU credit balance', `min:aws.ec2.cpucredit_balance${F}`, { reducer: 'last', unit: 'credit', warn: 50, crit: 10, below: true }),
        ),
        row(
          5,
          ts('CPU utilization by instance', `avg:aws.ec2.cpuutilization${F} by {host}`, { unit: 'percent', w: 8, markers: [{ value: 90, label: 'hot', color: 'red' }] }),
          top('Busiest instances', `avg:aws.ec2.cpuutilization${F} by {host}`, { unit: 'percent', limit: 10 }),
        ),
        row(
          5,
          ts('Network', [`sum:aws.ec2.network_in${F}.as_rate()`, `sum:aws.ec2.network_out${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('EBS throughput', [`sum:aws.ec2.ebsread_bytes${F}.as_rate()`, `sum:aws.ec2.ebswrite_bytes${F}.as_rate()`], { unit: 'byte/second', w: 4 }),
          ts('EBS operations', [`sum:aws.ec2.ebsread_ops${F}.as_rate()`, `sum:aws.ec2.ebswrite_ops${F}.as_rate()`], { unit: 'operation/second', w: 4 }),
        ),
        row(
          5,
          ts('Failed status checks', [`max:aws.ec2.status_check_failed_system${F} by {host}`, `max:aws.ec2.status_check_failed_instance${F} by {host}`], { display: 'bars', w: 4 }),
          ts('CPU credit balance', `min:aws.ec2.cpucredit_balance${F} by {host}`, { unit: 'credit', w: 4 }),
          monitorSummary('aws-ec2', { w: 4 }),
        ),
        row(
          6,
          table('Instances', [`avg:aws.ec2.cpuutilization${F} by {host}`, `max:aws.ec2.cpuutilization${F} by {host}`, `min:aws.ec2.cpucredit_balance${F} by {host}`, `max:aws.ec2.status_check_failed${F} by {host}`], {
            aliases: ['CPU % (avg)', 'CPU % (peak)', 'CPU credits', 'Status check failed'],
            w: 12,
          }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('cpu-high', 'EC2 CPU utilization is high', 'avg:aws.ec2.cpuutilization{*} by {host}', {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average CPU over 15 minutes, per instance.',
      message: msg('EC2 instance {{group.host}} has averaged {{value}}% CPU for 15 minutes.', 'Find the busiest processes, scale out the group, or move to a larger instance type.'),
    }),
    metricMonitor('status-check', 'EC2 status check failed', 'max:aws.ec2.status_check_failed{*} by {host}', {
      critical: 0,
      window: 600,
      aggregation: 'max',
      severity: 'high',
      multiAlert: true,
      description: 'Any failed instance or system status check in the last 10 minutes.',
      message: msg(
        'EC2 instance {{group.host}} is failing its status checks.',
        'A failed system check means trouble with AWS hardware or networking: stop and start the instance to move it to a new host. A failed instance check points at the guest OS: read the console output.',
      ),
    }),
    metricMonitor('cpu-credits', 'EC2 CPU credits are running out', 'min:aws.ec2.cpucredit_balance{*} by {host}', {
      critical: 5,
      warning: 25,
      comparator: '<',
      window: 900,
      aggregation: 'min',
      recommended: false,
      multiAlert: true,
      description: 'Burstable instances are throttled to their baseline once the credit balance is gone.',
      message: msg('Burstable instance {{group.host}} has {{value}} CPU credits left.', 'Turn on unlimited mode or move to a non-burstable instance type.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: ['aws.ec2.'] },
    hostSources: ['aws'],
  },
});
