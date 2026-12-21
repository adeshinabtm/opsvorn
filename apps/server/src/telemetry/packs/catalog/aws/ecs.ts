import { board, cloudGuide, definePack, dist, formulaMonitor, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{region:$region,clustername:$cluster,servicename:$ecs_service}';
const C = '{region:$region,clustername:$cluster}';
const BY = 'by {clustername,servicename}';
const CI = 'aws.ecs.containerinsights';

export default definePack({
  id: 'aws-ecs',
  name: 'Amazon ECS',
  version: '1.0.0',
  category: 'aws',
  description: 'Service CPU and memory, running against desired tasks, pending tasks and cluster reservation for ECS on EC2 and Fargate.',
  overview: `Every ECS service at a glance: CPU and memory utilization, running tasks against the desired count, pending tasks and deployments, plus the CPU and memory reserved on each cluster.

Task counts come from Container Insights. The recommended monitor pages when a service keeps running fewer tasks than it should, which is how crash loops, failing health checks and capacity shortages show up.`,
  logo: { monogram: 'ECS', color: '#ED7100' },
  keywords: ['aws', 'amazon', 'ecs', 'fargate', 'container', 'task', 'service', 'container insights', 'cloudwatch'],
  links: [
    { label: 'ECS CloudWatch metrics', url: 'https://docs.aws.amazon.com/AmazonECS/latest/developerguide/available-metrics.html' },
    { label: 'Container Insights for ECS', url: 'https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Container-Insights-metrics-ECS.html' },
  ],
  metrics: [
    dist('aws.ecs.cpuutilization', 'percent', 'CPU used by the service as a share of what its tasks reserve.', undefined, true),
    dist('aws.ecs.memory_utilization', 'percent', 'Memory used by the service as a share of what its tasks reserve.'),
    dist('aws.ecs.cpureservation', 'percent', 'CPU reserved by tasks as a share of the cluster (EC2 launch type).'),
    dist('aws.ecs.memory_reservation', 'percent', 'Memory reserved by tasks as a share of the cluster (EC2 launch type).'),
    dist(`${CI}.running_task_count`, 'task', 'Tasks in the RUNNING state.'),
    dist(`${CI}.desired_task_count`, 'task', 'Tasks the service wants running.'),
    dist(`${CI}.pending_task_count`, 'task', 'Tasks in the PENDING state.'),
    dist(`${CI}.deployment_count`, 'deployment', 'Deployments of the service (2 or more while rolling out).'),
    dist(`${CI}.cpu_utilized`, 'cpu unit', 'CPU units used by the service tasks.'),
    dist(`${CI}.memory_utilized`, 'mebibyte', 'Memory used by the service tasks.'),
  ],
  sources: [
    cloudGuide({
      provider: 'aws',
      service: 'ECS',
      namespace: 'AWS/ECS and ECS/ContainerInsights',
      extra: 'Turn on Container Insights for the cluster (aws ecs update-cluster-settings --cluster <name> --settings name=containerInsights,value=enabled) to get task counts. Send container logs with the awslogs driver or FireLens to a log group subscribed to Opsvorn; they arrive with source ecs.',
    }),
  ],
  dashboards: [
    board({
      title: 'Amazon ECS overview',
      description: 'Utilization, task counts and reservation for ECS clusters and services.',
      vars: ['region', { name: 'cluster', tag: 'clustername' }, { name: 'ecs_service', tag: 'servicename' }],
      varMetric: 'aws.ecs.cpuutilization',
      rows: [
        row(
          3,
          qv('Average CPU', `avg:aws.ecs.cpuutilization${F}`, { unit: 'percent', warn: 80, crit: 95, sparkline: true }),
          qv('Average memory', `avg:aws.ecs.memory_utilization${F}`, { unit: 'percent', warn: 80, crit: 95, sparkline: true }),
          qv('Services below desired count', `count_nonzero(clamp_min(max:${CI}.desired_task_count${F} ${BY} - min:${CI}.running_task_count${F} ${BY}, 0))`, { reducer: 'last', precision: 0, crit: 1 }),
          qv('Most pending tasks', `max:${CI}.pending_task_count${F}`, { reducer: 'last', precision: 0, warn: 1, crit: 5 }),
        ),
        row(
          5,
          ts('CPU by service', `avg:aws.ecs.cpuutilization${F} by {servicename}`, { unit: 'percent' }),
          ts('Memory by service', `avg:aws.ecs.memory_utilization${F} by {servicename}`, { unit: 'percent' }),
        ),
        row(
          5,
          ts('Running vs desired tasks', [`max:${CI}.desired_task_count${F} by {servicename}`, `min:${CI}.running_task_count${F} by {servicename}`], { unit: 'task', w: 4 }),
          ts('Pending tasks', `max:${CI}.pending_task_count${F} by {servicename}`, { unit: 'task', display: 'bars', w: 4 }),
          ts('Cluster reservation', [`avg:aws.ecs.cpureservation${C} by {clustername}`, `avg:aws.ecs.memory_reservation${C} by {clustername}`], { unit: 'percent', w: 4 }),
        ),
        row(
          5,
          top('Busiest services (CPU)', `avg:aws.ecs.cpuutilization${F} by {servicename}`, { unit: 'percent' }),
          top('Largest memory users', `avg:${CI}.memory_utilized${F} by {servicename}`, { unit: 'mebibyte' }),
          monitorSummary('aws-ecs', { w: 4 }),
        ),
        row(6, logStream('source:ecs', { title: 'Container logs', columns: ['service', 'host'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('tasks-below-desired', 'ECS service is running fewer tasks than desired', [`max:${CI}.desired_task_count{*} ${BY}`, `min:${CI}.running_task_count{*} ${BY}`], 'a - b', {
      critical: 1,
      comparator: '>=',
      window: 900,
      aggregation: 'min',
      severity: 'high',
      multiAlert: true,
      description: 'The service has been short of its desired count for 15 minutes, longer than a normal deployment.',
      message: msg(
        'ECS service {{group.servicename}} in {{group.clustername}} is running {{value}} fewer tasks than desired.',
        'Tasks fail to start or keep stopping: read the service events and the stopped reasons (out of memory, failing health checks, image pull errors, no capacity).',
      ),
    }),
    metricMonitor('cpu-high', 'ECS service CPU is high', `avg:aws.ecs.cpuutilization{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'Average CPU against the reserved CPU over 15 minutes.',
      message: msg('ECS service {{group.servicename}} uses {{value}}% of its reserved CPU.', 'Scale the service out or give its tasks more CPU.'),
    }),
    metricMonitor('memory-high', 'ECS service memory is high', `avg:aws.ecs.memory_utilization{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      multiAlert: true,
      description: 'Average memory against the reserved memory over 15 minutes. Tasks over their hard limit are killed.',
      message: msg('ECS service {{group.servicename}} uses {{value}}% of its reserved memory.', 'Raise the task memory or look for a leak before tasks get OOM-killed.'),
    }),
  ],
  detection: {
    cloud: 'aws',
    metricPrefixes: { datadog: ['aws.ecs.'] },
    logSources: ['ecs'],
  },
});
