import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, logStream, monitorSummary, msg, promGuide, qv, rate, row, top, ts } from '../../build';
import { logfmt } from './_logfmt';

const N = '{namespace:$namespace}';

export default definePack({
  id: 'containerd',
  name: 'containerd',
  version: '1.0.0',
  category: 'containers',
  description: 'CPU, memory against limits, PIDs, OOM events and image pulls for containers run by containerd, plus containerd daemon logs.',
  overview: `containerd is the runtime under most Kubernetes nodes. This pack reads its cgroup metrics per container (CPU, memory usage and limit, PIDs, OOM events) and parses the daemon's logfmt log, so runtime-level failures (sandbox creation, image pulls, shim crashes) show up next to the pods they break.`,
  logo: { monogram: 'ctd', color: '#575757' },
  keywords: ['containerd', 'cri', 'container runtime', 'kubernetes node', 'cncf'],
  links: [{ label: 'containerd metrics', url: 'https://github.com/containerd/containerd/blob/main/docs/ops.md' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    rate('containerd.cpu.total', 'nanosecond/second', 'CPU time used per container.', { prometheus: ctr('container_cpu_total_nanoseconds') }, true),
    gauge('containerd.mem.current.usage', 'byte', 'Memory used per container.', { prometheus: 'container_memory_usage_usage_bytes' }, true),
    gauge('containerd.mem.current.limit', 'byte', 'Memory limit per container.', { prometheus: 'container_memory_usage_limit_bytes' }),
    gauge('containerd.proc.pids', 'process', 'Processes per container.', { prometheus: 'container_pids_current' }),
    rate('containerd.oom_events', 'event/second', 'Out-of-memory events.', { prometheus: ctr('container_memory_oom_total') }),
    rate('containerd.image.pull', 'image/second', 'Image pulls.', {}),
  ],
  sources: [
    ddGuide({
      check: 'containerd',
      intro: 'Mount /var/run/containerd/containerd.sock into the Agent and enable the containerd check.',
      config: `init_config:

instances:
  - filters:
      - io.kubernetes.pod.namespace`,
    }),
    promGuide({
      exporter: "containerd's metrics endpoint",
      port: 1338,
      job: 'containerd',
      path: '/v1/metrics',
      intro: 'Set [metrics] address = "127.0.0.1:1338" in /etc/containerd/config.toml and restart containerd.',
    }),
    ...fileLogsGuides({ source: 'containerd', paths: ['/var/log/containerd.log'], service: 'containerd' }),
  ],
  logs: [
    {
      source: 'containerd',
      title: 'Daemon log',
      processors: logfmt('containerd'),
      samples: [
        'time="2024-05-01T12:00:01.000000000Z" level=info msg="PullImage \\"ghcr.io/acme/web:1.4.2\\" returns image reference \\"sha256:4f1c\\""',
        'time="2024-05-01T12:00:02.000000000Z" level=error msg="RunPodSandbox for &PodSandboxMetadata{Name:web-1,} failed" error="failed to setup network for sandbox"',
      ],
      expect: {
        '0': { status: 'info' },
        '1': { status: 'error', '@containerd.error': 'failed to setup network for sandbox' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'containerd overview',
      description: 'Container resource usage and runtime errors per namespace.',
      vars: ['namespace'],
      varMetric: 'containerd.mem.current.usage',
      rows: [
        row(
          3,
          qv('CPU used', `sum:containerd.cpu.total${N}`, { formula: 'a / 1000000000', unit: 'core', precision: 2 }),
          qv('Memory used', `sum:containerd.mem.current.usage${N}`, { unit: 'byte' }),
          qv('OOM events', `sum:containerd.oom_events${N}`, { unit: 'event/second', precision: 2, warn: 0.001, crit: 0.01 }),
          qv('Processes', `sum:containerd.proc.pids${N}`, { unit: 'process' }),
        ),
        row(
          5,
          ts('CPU by container', `sum:containerd.cpu.total${N} by {container_id}`, { formulas: 'a / 1000000000', unit: 'core' }),
          ts('Memory by container', `max:containerd.mem.current.usage${N} by {container_id}`, { unit: 'byte' }),
        ),
        row(
          5,
          top('Memory against limit', [`max:containerd.mem.current.usage${N} by {container_id}`, `max:containerd.mem.current.limit${N} by {container_id}`], { formula: 'a / b * 100', unit: 'percent' }),
          top('Most processes', `max:containerd.proc.pids${N} by {container_id}`, { unit: 'process' }),
          monitorSummary('containerd', { w: 4 }),
        ),
        row(6, logStream('source:containerd', { title: 'Daemon log', columns: ['host', 'status'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('memory-limit', 'Container is close to its memory limit', ['max:containerd.mem.current.usage{*} by {host,container_id}', 'max:containerd.mem.current.limit{*} by {host,container_id}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      multiAlert: true,
      description: 'Memory as a share of the cgroup limit.',
      message: msg('Container {{group.container_id}} on {{group.host}} uses {{value}}% of its memory limit.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['containerd.'] },
    logSources: ['containerd'],
  },
});
